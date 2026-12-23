import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Runner } from "./run.ts";
import type { Lane } from "./registry.ts";
import { infoOf, sessionRuntime } from "./runtime/index.ts";

export type Proc = { readonly pid: number; readonly ppid: number; readonly cmd: string };
export type SessionHit = { readonly id: string; readonly via: "argv" | "child-env" | "start-time" | "none"; readonly pid?: number; readonly dir?: string };

const AGENT = /senpi\/dist\/bundle\/cli\.js|(^|\/)omo(\s|$)/;
const ENV_ID = /(?:^|\s)PI_SESSION_ID=([0-9a-f-]{36})(?:\s|$)/;
const ENV_FILE = /(?:^|\s)PI_SESSION_FILE=(\S+)/;
const SESSION_FILE = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z_([0-9a-f-]{36})\.jsonl$/;
const START_WINDOW_MS = 180_000;

export const procTable = async (run: Runner): Promise<Proc[]> =>
  (await run(["ps", "-A", "-o", "pid=,ppid=,command="])).out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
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
export type SessionFileFs = {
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
  const list = fs.listDir ?? ((d: string) => { try { return readdirSync(d); } catch { return []; } });
  const stat = fs.stat ?? ((p: string) => {
    try { const s = statSync(p); return s.isFile() ? s : undefined; } catch { return undefined; }
  });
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

export type SessionDeps = { readonly run: Runner; readonly sessionsDir: string; readonly listDir?: (dir: string) => readonly string[] };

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
  const shellPid = info?.shell_pid ?? 0;
  const agent = shellPid ? descendants(table, shellPid).find((p) => AGENT.test(p.cmd) && !/\bmcp\b/.test(p.cmd)) : undefined;
  if (!agent) return { id: "", via: "none" };
  const argv = agent.cmd.split(/\s+/);
  const flagDir = sessionDirFlag(argv);
  const fromFlag = sessionFlag(argv);
  if (fromFlag) return { id: fromFlag, via: "argv", pid: agent.pid, ...flagDir };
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
