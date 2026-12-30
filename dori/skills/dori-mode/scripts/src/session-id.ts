import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Runner } from "./run.ts";
import type { Lane } from "./registry.ts";
import { infoOf, sessionRuntime } from "./runtime/index.ts";

export type Proc = { readonly pid: number; readonly ppid: number; readonly cmd: string };
export type SessionHit = {
  readonly id: string; readonly via: "argv" | "child-env" | "start-time" | "session-file" | "lane-list" | "none"; readonly pid?: number; readonly dir?: string;
};

const AGENT = /senpi\/dist\/bundle\/cli\.js|(^|\/)omo(\s|$)/;
/** AGENT as a Windows command line spells it: `\` or `/` separators, an optional `.exe`, a quoted executable path. */
const WIN32_AGENT = /senpi[\\/]dist[\\/]bundle[\\/]cli\.js|(?:^"?|[\\/])omo(?:\.exe)?"?(?:\s|$)/i;
const ENV_ID = /(?:^|\s)PI_SESSION_ID=([0-9a-f-]{36})(?:\s|$)/;
const ENV_FILE = /(?:^|\s)PI_SESSION_FILE=(\S+)/;
const SESSION_FILE = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z_([0-9a-f-]{36})\.jsonl$/;
const START_WINDOW_MS = 180_000;

/** Every process of a Windows host as `<pid> <ppid> <command line>` lines, from Win32_Process: Windows has no `ps`. */
export const WIN32_PROC_TABLE = [
  "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }",
];

/**
 * This host's processes from `ps -A`, or, with `platform` win32, from Win32_Process (WIN32_PROC_TABLE). Only callers
 * that act on that table on Windows pass win32; the others keep `ps`, which lists nothing there.
 */
export const procTable = async (run: Runner, platform?: string): Promise<Proc[]> =>
  (await run(platform === "win32" ? WIN32_PROC_TABLE : ["ps", "-A", "-o", "pid=,ppid=,command="])).out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*?)\r?$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] ?? "" }] : [];
  });

/** The logical cwd inherited from the launching shell; ps prints its environment as space-separated assignments. */
export const processPwd = async (run: Runner, pid: number): Promise<string | undefined> => {
  const result = await run(["ps", "eww", "-o", "command=", "-p", String(pid)]);
  return result.code === 0 ? /(?:^|\s)PWD=(\/[^\r\n]*?)(?=\s+[A-Za-z_][A-Za-z0-9_]*=|\r?$)/.exec(result.out.trimEnd())?.[1] : undefined;
};

// procTable results are never mutated, so one parent index per table serves every walk.
const parentMaps = new WeakMap<readonly Proc[], Map<number, Proc[]>>();

const byParentOf = (table: readonly Proc[]): Map<number, Proc[]> => {
  const cached = parentMaps.get(table);
  if (cached) return cached;
  const byParent = new Map<number, Proc[]>();
  for (const p of table) {
    const siblings = byParent.get(p.ppid);
    if (siblings) siblings.push(p);
    else byParent.set(p.ppid, [p]);
  }
  parentMaps.set(table, byParent);
  return byParent;
};

/** Every process below `root` in `table`, breadth first; `root` itself is not included. */
export const descendants = (table: readonly Proc[], root: number): Proc[] => {
  const byParent = byParentOf(table);
  const out: Proc[] = [];
  const queue = [...(byParent.get(root) ?? [])];
  for (let p = queue.shift(); p; p = queue.shift()) {
    out.push(p);
    queue.push(...(byParent.get(p.pid) ?? []));
  }
  return out;
};

const sessionFlag = (argv: readonly string[]): string | undefined => {
  const at = argv.indexOf("--session") >= 0 ? argv.indexOf("--session") : argv.indexOf("--session-id");
  return at >= 0 ? argv[at + 1] : undefined;
};

const sessionDirFlag = (argv: readonly string[]): { readonly dir?: string } => {
  const at = argv.indexOf("--session-dir");
  const dir = at >= 0 ? argv[at + 1] : undefined;
  return dir ? { dir } : {};
};

/** omo's session directory for `cwd` (its sessionDirectoryName): a leading separator dropped, each `/`, `\` and `:` a `-`. */
export const sessionDirFor = (sessionsDir: string, cwd: string): string => join(sessionsDir, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);

/** The agent's session directory: its `--session-dir` when launched with one, else omo's directory for `cwd`. */
export const sessionDirOf = (hit: Pick<SessionHit, "dir">, sessionsDir: string, cwd: string): string => hit.dir ?? sessionDirFor(sessionsDir, cwd);

/** The filesystem reads `findSessionFile` makes (default: node's `readdirSync`, and `statSync` of regular files). */
type SessionFileFs = {
  readonly listDir?: (dir: string) => readonly string[];
  readonly stat?: (path: string) => { readonly size: number; readonly mtimeMs: number } | undefined;
};

/**
 * A closed lane's omo session on disk, which outlives the lane's runner record and worktree: the newest non-empty
 * session file (by mtime, then by name) in omo's directory for the lane's `cwd`, or, without a cwd, in every directory
 * of `sessionsDir` whose name ends with lane `key` (a worktree named after it). Empty files are strays omo left
 * without a thread; with `since` (epoch ms), so are files last written before it. Undefined when none is found.
 */
export const findSessionFile = (
  sessionsDir: string, lane: { readonly key: string; readonly cwd?: string; readonly since?: number }, fs: SessionFileFs = {},
): { readonly id: string; readonly file: string } | undefined => {
  const { list, stat } = sessionFileFs(fs);
  const dirs = lane.cwd
    ? [sessionDirFor(sessionsDir, lane.cwd)]
    : list(sessionsDir).filter((name) => name.endsWith(`-${lane.key}--`)).map((name) => join(sessionsDir, name));
  let best: { readonly id: string; readonly file: string; readonly name: string; readonly mtimeMs: number } | undefined;
  for (const dir of dirs) {
    for (const name of list(dir)) {
      const id = SESSION_FILE.exec(name)?.[5];
      const file = join(dir, name);
      const s = id ? stat(file) : undefined;
      if (!id || !s || s.size === 0 || (lane.since !== undefined && s.mtimeMs < lane.since)) continue;
      if (!best || s.mtimeMs > best.mtimeMs || (s.mtimeMs === best.mtimeMs && name > best.name)) best = { id, file, name, mtimeMs: s.mtimeMs };
    }
  }
  return best && { id: best.id, file: best.file };
};

const sessionFileFs = (fs: SessionFileFs) => ({
  list: fs.listDir ?? ((d: string) => { try { return readdirSync(d); } catch { return []; } }),
  stat: fs.stat ?? ((p: string) => {
    try { const s = statSync(p); return s.isFile() ? s : undefined; } catch { return undefined; }
  }),
});

/** The directory under `sessionsDir` that holds session `id` as a non-empty file, undefined when none does. */
export const sessionDirHolding = (sessionsDir: string, id: string, fs: SessionFileFs = {}): string | undefined => {
  const { list, stat } = sessionFileFs(fs);
  return list(sessionsDir).map((name) => join(sessionsDir, name))
    .find((dir) => list(dir).some((name) => SESSION_FILE.exec(name)?.[5] === id && (stat(join(dir, name))?.size ?? 0) > 0));
};

/**
 * Where omo session `id` lies under `sessionsDir`, as a non-empty `<timestamp>_<id>.jsonl`: `cwd` when it is in omo's
 * directory for `cwd` (omo resumes it there with `--session`), `other` when only another directory holds it (omo only
 * forks it into `cwd`, `--fork`), undefined when no such file exists (nothing to resume).
 */
export const sessionFileHome = (sessionsDir: string, id: string, cwd: string, fs: SessionFileFs = {}): "cwd" | "other" | undefined => {
  const { list, stat } = sessionFileFs(fs);
  const holds = (dir: string) => list(dir).some((name) => SESSION_FILE.exec(name)?.[5] === id && (stat(join(dir, name))?.size ?? 0) > 0);
  const own = sessionDirFor(sessionsDir, cwd);
  if (holds(own)) return "cwd";
  return list(sessionsDir).some((name) => join(sessionsDir, name) !== own && holds(join(sessionsDir, name))) ? "other" : undefined;
};

/**
 * What `resolveSession` reads through. `platform` is the host OS of the process table; only win32 changes anything (a
 * Windows command line, and no `ps`), and callers that do not pass it are resolved as on POSIX.
 */
export type SessionDeps = {
  readonly run: Runner; readonly sessionsDir: string; readonly listDir?: (dir: string) => readonly string[]; readonly platform?: string;
};

export const resolveSession = async (pane: string, cwd: string, table: readonly Proc[], deps: SessionDeps, lane: Pick<Lane, "machine"> = {}): Promise<SessionHit> => {
  const info = infoOf(await sessionRuntime(deps.run).processInfo(pane));
  if (lane.machine) {
    // Remote PIDs and session files must never be resolved against the lead host.
    for (const process of info?.foreground_processes ?? []) {
      const argv = process.argv ?? [];
      if (!argv.some((arg) => AGENT.test(arg))) continue;
      const id = sessionFlag(argv);
      if (id) return { id, via: "argv", ...(process.pid ? { pid: process.pid } : {}), ...sessionDirFlag(argv) };
    }
    return { id: "", via: "none" };
  }
  const windows = deps.platform === "win32";
  const agentCmd = windows ? WIN32_AGENT : AGENT;
  const shellPid = info?.shell_pid ?? 0;
  // A web-manual lane's shell replaced itself with the agent (runner/lanes.ts buildLaunchCommand), so the pane's own
  // process comes first, unless it is a shell whose command line only names one.
  const own = shellPid ? table.filter((p) => p.pid === shellPid && !/^\S*?(?:^|\/|-)(?:ba|z|da|fi)?sh(?:\s|$)/.test(p.cmd)) : [];
  const agent = shellPid ? [...own, ...descendants(table, shellPid)].find((p) => agentCmd.test(p.cmd) && !/\bmcp\b/.test(p.cmd)) : undefined;
  if (!agent) return { id: "", via: "none" };
  const argv = agent.cmd.split(/\s+/);
  const flagDir = sessionDirFlag(argv);
  const fromFlag = sessionFlag(argv);
  if (fromFlag) return { id: fromFlag, via: "argv", pid: agent.pid, ...flagDir };
  // Windows has no `ps` for a child's environment or the agent's start time; supervisor launches carry --session-id.
  if (windows) return { id: "", via: "none", pid: agent.pid, ...flagDir };
  const children = descendants(table, agent.pid).slice(0, 40);
  if (children.length > 0) {
    // One ps for every child; exited pids make ps exit nonzero but the rest still print.
    const env = await deps.run(["ps", "eww", "-o", "pid=,command=", "-p", children.map((c) => c.pid).join(",")]);
    // A tool shell of a subagent (task child, workflow node) is a direct child of the agent but carries the child's
    // session id; child task sessions live under /senpi-task/children/ and are never the agent's own thread.
    const idByPid = new Map<number, string>();
    for (const line of env.out.split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      const id = m ? ENV_ID.exec(m[2] ?? "")?.[1] : undefined;
      if (m && id && !ENV_FILE.exec(m[2] ?? "")?.[1]?.includes("/senpi-task/children/")) idByPid.set(Number(m[1]), id);
    }
    for (const child of children) {
      const id = idByPid.get(child.pid);
      if (id) return { id, via: "child-env", pid: agent.pid, ...flagDir };
    }
  }
  // ps prints lstart with locale-specific day and month names that Date.parse cannot read, so run it under the C locale.
  const started = Date.parse((await deps.run(["env", "LC_ALL=C", "ps", "-o", "lstart=", "-p", String(agent.pid)])).out);
  if (Number.isNaN(started)) return { id: "", via: "none", pid: agent.pid, ...flagDir };
  const list = deps.listDir ?? ((d: string) => { try { return readdirSync(d); } catch { return []; } });
  const near = list(sessionDirOf(flagDir, deps.sessionsDir, cwd)).flatMap((name) => {
    const m = SESSION_FILE.exec(name);
    const at = m ? Date.parse(`${m[1]}:${m[2]}:${m[3]}.${m[4]}Z`) : Number.NaN;
    return m?.[5] && at >= started - 5_000 && at <= started + START_WINDOW_MS ? [{ id: m[5], at }] : [];
  }).sort((a, b) => a.at - b.at);
  return near[0] ? { id: near[0].id, via: "start-time", pid: agent.pid, ...flagDir } : { id: "", via: "none", pid: agent.pid, ...flagDir };
};

/**
 * A pane's agent session on this host: `resolveSession`, and on win32 (`platform`, default this host's), where no `ps`
 * lists the pane's process tree, the newest session file in omo's directory for `cwd` written since `since` (epoch
 * ms; `findSessionFile`), as via "session-file". A file of an earlier launch is never taken when `since` is given; no
 * file is looked for without a cwd.
 */
export const resolvePaneSession = async (
  pane: string, cwd: string, table: readonly Proc[], deps: SessionDeps, since?: number,
): Promise<SessionHit> => {
  const hit = await resolveSession(pane, cwd, table, deps);
  if (hit.id || (deps.platform ?? process.platform) !== "win32" || !cwd) return hit;
  const file = findSessionFile(deps.sessionsDir, { key: "", cwd, ...(since !== undefined ? { since } : {}) });
  return file ? { id: file.id, via: "session-file" } : hit;
};
