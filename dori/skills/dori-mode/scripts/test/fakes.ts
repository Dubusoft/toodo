import { fakeGitHubApi } from "./fake-github.ts";
import type { GitHubPull, GitHubRollupItem } from "../src/github-types.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DoriConfig, defaultConfig } from "../src/config.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import type { LaneTaskWriter } from "../src/lane-toodo.ts";
import type { TaskLaunch } from "../src/launch.ts";
import type { ToodoWrite } from "../src/toodo-client.ts";
import { Registry } from "../src/registry.ts";
import { confirmTake, take, takeOutput } from "../src/inbox.ts";
import type { Clock, Ran, Runner } from "../src/run.ts";
import { Database } from "bun:sqlite";

import { loadGithub } from "../src/github-events.ts";
import { LaneOpsError, type Delivery, type LaneOps, type LaneRef, runnerOf, machineRunner } from "../src/lane-ops.ts";
import type { Pane } from "../src/panes.ts";
import { HC_PANE_PREFIX } from "../src/runtime/types.ts";
import { HC_MIN_VERSION } from "../src/runtime/hc.ts";
import type { CommandResults, LaneInspection, TurnEvidence, LaneOutputFiles } from "../src/runner/protocol.ts";
import { laneStatus } from "../src/runner/serve.ts";
import { checkDone } from "../src/signals.ts";
import { SQLITE_FILE, SqliteStore } from "../src/store.ts";
import type { Journal } from "../src/supervise.ts";
import type { Wake } from "../src/lead-wakes.ts";
import { BUILT_IN, builtInTunables, type Tunables } from "../src/tunables.ts";

/** A task lane launch as taskLaunch hands it to launchLane: the brief rendered in memory, the policy from the task's refs. */
export const taskInput = (fields: Pick<TaskLaunch, "key" | "done"> & Partial<Omit<TaskLaunch, "kind">>): TaskLaunch =>
  ({ kind: "task", title: fields.key, task: 1, briefText: "goal: do it\n", policy: { requiredReport: false }, ...fields });

/** `text` as the owner sees it: without the invisible appendMarker tags (thread-followup.ts). */
export const visible = (text: string): string => text.replace(/\u2060[\u200b\u200c]{32}\u2060/g, "");

/** The supervisor journal as stored. */
export const readJournal = (stateDir: string): any => {
  const store = new SqliteStore(join(stateDir, SQLITE_FILE));
  try { return store.read(false); } finally { store.close(); }
};

/** The GitHub poll state as stored. */
export const readGithub = (stateDir: string): any => {
  const db = new Database(join(stateDir, SQLITE_FILE), { readonly: true });
  try { return loadGithub(db); } finally { db.close(); }
};

/** Seeds the journal a supervisor will start from, replacing any stored one. */
export const writeJournal = (stateDir: string, journal: unknown): void => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(stateDir, `${SQLITE_FILE}${suffix}`), { force: true });
  const store = new SqliteStore(join(stateDir, SQLITE_FILE), { create: true });
  try { store.save(journal as Journal, "normal"); } finally { store.close(); }
};

/** Replaces the lead wakes stored in the state dir with `wakes`, in order (each closed one with its calls). */
export const writeWakes = (stateDir: string, wakes: readonly Wake[]): void => {
  const store = new SqliteStore(join(stateDir, SQLITE_FILE), { create: true });
  try {
    store.database.exec("DELETE FROM lead_wakes");
    for (const wake of wakes) {
      store.recordWake({ at: wake.at, session: wake.session, trigger: wake.trigger, kinds: wake.kinds });
      if (wake.closed) store.closeWake(wake.at, wake.calls);
    }
  } finally { store.close(); }
};

/** Every byte the journal store holds on disk: the database and its WAL. */
export const journalBytes = (stateDir: string): string => [SQLITE_FILE, `${SQLITE_FILE}-wal`]
  .filter((name) => existsSync(join(stateDir, name))).map((name) => readFileSync(join(stateDir, name), "latin1")).join("");

export type World = {
  files?: LaneOutputFiles;
  prState: GitHubPull["state"];
  prList?: TestPull[];
  githubReads: string[];
  issueState: "OPEN" | "CLOSED";
  aheadCount: string;
  dirty: string;
  screen: string;
  panes: { pane_id: string; workspace_id: string; tab_id?: string; agent?: string; agent_status?: string; title?: string; label?: string; terminal_title?: string; cwd?: string }[];
  /** agent_status the target pane moves to when Enter is pressed (models a lane picking up the message). */
  onEnterStatus?: string;
  /** agent_status the target pane moves to when Escape is pressed (models a running turn stopping). */
  onEscapeStatus?: string;
  /** Screens returned by successive reads; falls back to `screen` when empty. */
  screens?: string[];
  /** Worktrees a successful `git worktree remove` took away: no longer listed, and `exists` reads them gone. */
  removed: string[];
  calls: string[][];
  /** Every LaneOps call fakeLaneOps(w) took, in order. */
  ops: OpsEntry[];
  /** What a send answers (default "delivered"). */
  sendDelivery?: Delivery;
  /** Handed to a failed send's `onFailed`, as the facade hands it the runner's refusal. */
  sendRefusal?: string;
  pauseResult?: CommandResults["lane.pause"];
  /** What a resume answers (default: goal confirmed, turn running). */
  resumeResult?: CommandResults["lane.resume"];
  /** What `ops.turn` answers (the runner's last stopped turn of an idle lane). */
  turn?: TurnEvidence;
  /** Merged over the inspection fakeLaneOps derives from the World. */
  inspection?: Partial<LaneInspection>;
  startResult?: CommandResults["lane.start"];
  /** What `lane-sandbox --check` answers (default exit 0: the local sandbox works). */
  sandboxCheck?: Ran;
  /** Every runner is down: reads and effects throw RUNNER_UNAVAILABLE, send answers "failed", status an error. */
  runnerDown?: boolean;
  /** What every `answer` of a lane's prompt returns (absent: answered), or the LaneOpsError it throws. */
  answer?: CommandResults["lane.answer"] | LaneOpsError;
  /** The runners' live hellos announce lane-answer-v1 (a launch may make a conversation lane); absent: none does. */
  laneAnswer?: boolean;
  /** The runners' live hellos announce lane-session-fork-v1 (a launch may continue a closed lane); absent: none. */
  sessionFork?: boolean;
};

export type OpsEntry = { readonly op: keyof LaneOps; readonly key?: string; readonly args: unknown };

export const WT = "/repo/.wt/demo-lane";

type TestPull = GitHubPull & { readonly statusCheckRollup?: readonly GitHubRollupItem[] };

export const fakePull = (p: Partial<TestPull> = {}): TestPull => ({
  number: 7, url: "https://github.com/acme/app/pull/7", state: "OPEN", isDraft: false, title: "t", body: "",
  createdAt: "2026-11-01T00:00:00Z", headRefName: "", headRefOid: "", baseRefName: "", isCrossRepository: false,
  mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", mergeCommit: null, ...p,
});

export const newWorld = (): World => ({ githubReads: [], prState: "MERGED", issueState: "CLOSED", aheadCount: "0", dirty: "", screen: "❯ ", panes: [], removed: [], calls: [], ops: [] });

/**
 * The hc CLI over `w.panes` (runtime/hc.ts calls it as `hc --json <verb> ...`): `ls` lists every `hc:` pane as a live
 * terminal and `get` answers its row (agent and status as the OSC status, label as the name); `read` answers the next
 * screen; `keys` moves the pane to onEnterStatus / onEscapeStatus; `run` opens `hc:t<n>`; `kill` removes the pane.
 */
const fakeHc = (w: World, argv: readonly string[]): Ran => {
  const ok = (out: unknown = {}): Ran => ({ code: 0, out: typeof out === "string" ? out : JSON.stringify(out), err: "" });
  if (argv[0] === "--version") return ok(`hc ${HC_MIN_VERSION}`);
  const [verb, addr] = argv.slice(1);
  const pane = w.panes.find((p) => p.pane_id === `${HC_PANE_PREFIX}${addr}`);
  const terminal = (p: World["panes"][number]) => ({
    address: p.pane_id.slice(HC_PANE_PREFIX.length), state: "live", created_ms: 1, pid: 10,
    ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.title ? { title: p.title } : {}), ...(p.label ? { name: p.label } : {}),
    status: p.agent ? { app: p.agent, ...(p.agent_status ? { state: p.agent_status } : {}) } : null,
  });
  if (verb === "ls") return ok({ terminals: w.panes.filter((p) => p.pane_id.startsWith(HC_PANE_PREFIX)).map(terminal) });
  if (verb === "get") return pane ? ok(terminal(pane)) : { code: 1, out: "", err: `no terminal ${addr}` };
  if (verb === "read") return ok({ text: w.screens?.length ? (w.screens.shift() ?? w.screen) : w.screen });
  // `send` pastes the text and presses Enter; `keys` presses Enter or Escape.
  if (verb === "keys" || verb === "send") {
    const status = argv[3] === "esc" ? w.onEscapeStatus : w.onEnterStatus;
    if (pane && status) pane.agent_status = status;
    return ok();
  }
  if (verb === "run") {
    // Numbered apart from the panes a test lists itself (hc:t1 ...), so a new terminal never reuses a vanished one's id.
    const made = `t${100 + w.calls.filter((c) => c[0] === "hc" && c[2] === "run").length}`;
    const cwd = argv[argv.indexOf("--cwd") + 1];
    w.panes.push({ pane_id: `${HC_PANE_PREFIX}${made}`, workspace_id: "", ...(cwd ? { cwd } : {}) });
    return ok({ address: made });
  }
  // A killed terminal leaves the list, so a close's read-back sees it gone.
  if (verb === "kill") w.panes = w.panes.filter((p) => p !== pane);
  if (verb === "server") return ok({ core: { id: "core-1" } });
  return ok();
};

export const fakeRunner = (w: World): Runner => async (argv) => {
  w.calls.push([...argv]);
  const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
  const [cmd, a1] = argv;
  if (cmd === "hc") return fakeHc(w, argv.slice(1));
  if (cmd === "git" && argv.includes("worktree") && argv.includes("remove")) {
    const wt = argv.at(-1) ?? "";
    if (!w.removed.includes(wt)) w.removed.push(wt);
    return ok();
  }
  if (cmd === "git" && argv.includes("worktree") && argv.includes("list")) {
    return ok(`worktree /repo\nbranch refs/heads/main${w.removed.includes(WT) ? "" : `\n\nworktree ${WT}\nbranch refs/heads/demo-lane`}`);
  }
  if (cmd === "git" && argv.includes("status")) return ok(w.dirty);
  if (cmd === "git" && argv.includes("rev-list")) return ok(w.aheadCount);
  if (cmd === "git") return ok();
  if (cmd === "gh") throw new Error("unexpected gh invocation");
  if (cmd === "notify") return ok();
  if (cmd === "lane-sandbox" && a1 === "--check") return w.sandboxCheck ?? ok();
  return { code: 1, out: "", err: `unexpected ${argv.join(" ")}` };
};

export const fakeClock = (start: number): Clock & { at: number } => {
  const c = { at: start, now: () => c.at, sleep: async () => {} };
  return c;
};

/**
 * An injected supervise() pause that waits for the test instead of real time: each loop parks until `tick()` (or its
 * abort), so a test moves the fake clock first and then lets every parked loop take its next pass.
 */
export const manualPause = (): { pause: (ms: number, signal: AbortSignal) => Promise<void>; tick: () => void; parked: () => number } => {
  const waiting = new Set<() => void>();
  return {
    pause: (_ms, signal) => new Promise<void>((resolve) => {
      const done = () => { waiting.delete(done); signal.removeEventListener("abort", done); resolve(); };
      waiting.add(done);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    }),
    tick: () => { for (const done of [...waiting]) done(); },
    parked: () => waiting.size,
  };
};

/**
 * Creates the state dir's database as the supervisor's first start does on a real host: closes, the watcher and
 * recovery keep their operation rows there and refuse a state dir without it (STORE_MISSING).
 */
export const withSqliteStore = (stateDir: string): void => {
  if (!existsSync(join(stateDir, SQLITE_FILE))) new SqliteStore(join(stateDir, SQLITE_FILE), { create: true }).close();
};

/** The state dir's supervisor.sqlite, created first when missing (the Sqlite* stores refuse a state dir without it). */
export const storePath = (stateDir: string): string => {
  withSqliteStore(stateDir);
  return join(stateDir, SQLITE_FILE);
};

/**
 * A lead's `dori inbox take` followed by the `dori confirm take-<hex>` its last line names, so the receipt is published:
 * the printed lines without the token (no INBOX_END line, INBOX_MORE without its token field).
 */
export const leadTake = (stateDir: string, options: Parameters<typeof take>[1]): string[] => {
  const result = take(stateDir, options);
  const { token } = result;
  if (!token) return takeOutput(result);
  confirmTake(stateDir, token);
  return takeOutput(result).flatMap((line) => (line === `INBOX_END ${token}` ? [] : [line.replace(new RegExp(`^(INBOX_MORE \\d+ \\d+) ${token}$`), "$1")]));
};

export const withState = (root = tmpdir()): { dir: string; done: () => void } => {
  const dir = mkdtempSync(join(root, "dori-test-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};

/** How LaneOps.webTerminal fails once the lane's runner found its terminal gone. */
export const terminalGone = (key: string): LaneOpsError =>
  new LaneOpsError("LANE_OP_FAILED", "local", `RUNNER_QUERY_FAILED q.lane.web-terminal RUNNER_WEB_TERMINAL_GONE ${key}`);

/**
 * A LaneOps over the World: panes from w.panes, screens from w.screens/w.screen, send applies w.onEnterStatus and logs,
 * close drops the pane, git worktree-remove pushes w.removed, inspect derives git facts from w.dirty/w.aheadCount/w.removed
 * and runs Done checks through fakeRunner(w); w.runnerDown makes every call throw LaneOpsError RUNNER_UNAVAILABLE (send
 * answers "failed", notify and status never throw, as the real facade). Every call is recorded in w.ops.
 */
export const fakeLaneOps = (w: World): LaneOps => {
  const record = (op: keyof LaneOps, key: string | undefined, args: unknown): void => { w.ops.push({ op, ...(key !== undefined ? { key } : {}), args }); };
  const down = (label: string): void => { if (w.runnerDown) throw new LaneOpsError("RUNNER_UNAVAILABLE", label, "disconnected: the fake World's runner is down"); };
  const paneOf = (id: string | undefined): World["panes"][number] | undefined => w.panes.find((p) => p.pane_id === id);
  const setStatus = (id: string | undefined, status: string | undefined): void => {
    const p = paneOf(id);
    if (p && status) p.agent_status = status;
  };
  const statusOf = (lane: LaneRef) => laneStatus(paneOf(lane.pane) as Pane | undefined);
  return {
    files: async (lane) => { record("files", lane.key, {}); down(runnerOf(lane)); return w.files; },
    worktreeJob: (lane) => async (_argv, opts) => { record("worktreeJob", lane.key, { cwd: opts?.cwd }); down(runnerOf(lane)); return { code: 0, out: "", err: "" }; },
    dag: async (lane) => { record("dag", lane.key, {}); down(runnerOf(lane)); return undefined; },
    sessions: async () => [],
    outputs: async () => ({ files: [], more: false }),
    output: async (lane, path) => { throw new LaneOpsError("LANE_OP_FAILED", runnerOf(lane), `no output ${path}`); },
    conversation: async (lane) => { record("conversation", lane.key, {}); down(runnerOf(lane)); return { entries: [], more: false, state: null }; },
    toolOutput: async (lane, entry, line) => { record("toolOutput", lane.key, { entry, line }); down(runnerOf(lane)); return { output: null }; },
    dir: async (lane, path) => { record("dir", lane.key, { path }); down(runnerOf(lane)); return { entries: [], more: false }; },
    commands: async (lane) => { record("commands", lane.key, {}); down(runnerOf(lane)); return []; },
    commandRun: async (lane, messageId) => { record("commandRun", lane.key, { messageId }); down(runnerOf(lane)); return { outcome: "running" }; },
    answer: async (lane, answer) => {
      record("answer", lane.key, answer); down(runnerOf(lane));
      if (w.answer instanceof LaneOpsError) throw w.answer;
      return w.answer ?? { outcome: "answered" };
    },
    webTerminal: async (lane) => { record("webTerminal", lane.key, {}); down(runnerOf(lane)); throw new LaneOpsError("LANE_OP_FAILED", runnerOf(lane), "no web terminal in the fake World"); },
    panes: async (machine) => { record("panes", undefined, { machine }); down(machineRunner(machine)); return w.panes.map((p) => ({ ...p })); },
    screen: async (ref, lines) => {
      record("screen", undefined, { ...ref, lines }); down(machineRunner(ref.machine));
      return w.screens?.length ? (w.screens.shift() ?? w.screen) : w.screen;
    },
    styledScreen: async (ref, lines) => {
      record("screen", undefined, { ...ref, lines }); down(machineRunner(ref.machine));
      return { text: w.screens?.length ? (w.screens.shift() ?? w.screen) : w.screen };
    },
    processInfo: async (ref) => {
      record("processInfo", undefined, { ...ref }); down(machineRunner(ref.machine));
      const info = w.inspection?.process;
      return info ? { code: 0, out: JSON.stringify({ result: { process_info: info } }), err: "" } : { code: 1, out: "", err: "no process info in the fake World" };
    },
    status: async (ref) => {
      record("status", undefined, { ...ref });
      if (w.runnerDown) return { error: `RUNNER_UNAVAILABLE runner=${machineRunner(ref.machine)} disconnected` };
      return { status: paneOf(ref.pane)?.agent_status };
    },
    exists: async (machine, paths) => { record("exists", undefined, { machine, paths }); down(machineRunner(machine)); return paths.map((p) => !w.removed.includes(p)); },
    inspect: async (lane, want) => {
      record("inspect", lane.key, { lane, want }); down(runnerOf(lane));
      const cwd = want.cwd ?? (lane.machine ? lane.remoteCwd : lane.cwd) ?? "/repo";
      const dirty = w.dirty !== "";
      const ahead = Number(w.aheadCount) || 0;
      const worktrees = [
        { path: "/repo", branch: "main", dirty, ahead, exists: true },
        ...(w.removed.includes(WT) ? [] : [{ path: WT, branch: "demo-lane", dirty, ahead, exists: true }]),
      ];
      const pane = paneOf(lane.pane) as Pane | undefined;
      const done = want.done !== undefined
        ? { cwd: lane.machine ? (want.doneCwd ?? "/repo") : cwd, fallback: false, checks: await checkDone(want.done, fakeRunner(w), { cwd }) }
        : undefined;
      const derived: LaneInspection = {
        status: statusOf(lane), ...(pane ? { pane } : {}), cwd, cwdExists: !w.removed.includes(cwd),
        ...(want.git ? {
          git: {
            toplevel: "/repo", branch: "main", worktrees,
            ...(want.branches ? { branches: Object.fromEntries(want.branches.map((b) => [b, { local: true, remote: false }])) } : {}),
          },
        } : {}),
        ...(done ? { done } : {}),
      };
      return { ...derived, ...w.inspection };
    },
    observeMachine: async (machine) => {
      record("observeMachine", undefined, { machine }); down(machineRunner(machine));
      const panes = w.panes.map((p) => ({ ...p }));
      return { os: "linux", sampledAt: 0, sample: { load1: 0, memFreePct: 100, diskFreeGb: 100, swapFreeGb: 0, swapTotalGb: 0, panes: panes.length }, panes };
    },
    toolJobState: async (machine, job) => { record("toolJobState", undefined, { machine, job }); down(machine); throw new LaneOpsError("LANE_OP_FAILED", machine, "no tool jobs in the fake World"); },
    toolJob: async (machine, body) => { record("toolJob", undefined, { machine, body }); down(machine); throw new LaneOpsError("LANE_OP_FAILED", machine, "no tool jobs in the fake World"); },
    runnerUpgrade: async (machine) => { record("runnerUpgrade", undefined, { machine }); down(machine); throw new LaneOpsError("LANE_OP_FAILED", machine, "no runner upgrades in the fake World"); },
    toolAnswer: async (machine, job) => { record("toolAnswer", undefined, { machine, job }); down(machine); throw new LaneOpsError("LANE_OP_FAILED", machine, "no tool jobs in the fake World"); },
    toolCancel: async (machine, job) => { record("toolCancel", undefined, { machine, job }); down(machine); throw new LaneOpsError("LANE_OP_FAILED", machine, "no tool jobs in the fake World"); },
    omoConfig: async (machine) => { record("omoConfig", undefined, { machine }); down(machine); throw new LaneOpsError("LANE_OP_FAILED", machine, "no omo config in the fake World"); },
    omoConfigSet: async (machine, body) => { record("omoConfigSet", undefined, { machine, body }); down(machine); throw new LaneOpsError("LANE_OP_FAILED", machine, "no omo config in the fake World"); },
    send: async (lane, text, opts) => {
      record("send", lane.key, { text, ...(opts ? { opts } : {}) });
      if (w.runnerDown) return "failed";
      setStatus(lane.pane, w.onEnterStatus);
      if (w.sendDelivery === "failed" && w.sendRefusal !== undefined) opts?.onFailed?.(w.sendRefusal);
      return w.sendDelivery ?? "delivered";
    },
    pause: async (lane, step) => {
      record("pause", lane.key, { step }); down(runnerOf(lane));
      if (step !== "goal") setStatus(lane.pane, w.onEscapeStatus);
      return w.pauseResult ?? { goal: "confirmed", working: false, stopped: true };
    },
    resume: async (lane) => { record("resume", lane.key, {}); down(runnerOf(lane)); return w.resumeResult ?? { goal: "confirmed", execution: "running" }; },
    start: async (input) => {
      record("start", input.key, input); down(machineRunner(input.machine));
      if (w.startResult) return w.startResult;
      const pane = `w-${input.key}:p1`;
      w.panes.push({ pane_id: pane, workspace_id: `w-${input.key}`, tab_id: `w-${input.key}:t1`, agent: "omo", agent_status: "working", cwd: input.cwd });
      return { pane, tab: `w-${input.key}:t1`, startup: { verdict: "ok", detail: "" } };
    },
    adopt: async (input) => {
      record("adopt", input.key, input); down(machineRunner(input.machine));
      return { pane: input.pane, tab: paneOf(input.pane)?.tab_id ?? "", tokenFile: `/home/test/.dori/runner/briefs/${input.key}.token` };
    },
    recover: async (lane, opts) => {
      record("recover", lane.key, { ...(opts ? { opts } : {}) }); down(runnerOf(lane));
      return { pane: lane.pane ?? "", tab: lane.tab ?? "", relaunched: true, resumed: opts?.session !== undefined };
    },
    close: async (lane, opts) => {
      record("close", lane.key, { ...(opts ? { opts } : {}) }); down(runnerOf(lane));
      const had = paneOf(lane.pane) !== undefined;
      w.panes = w.panes.filter((p) => p.pane_id !== lane.pane);
      return { closed: lane.tab ? "tab" : had ? "pane" : "none", gone: true };
    },
    git: async (lane, op, opts) => {
      record("git", lane.key, { ...op, ...(opts ? { opts } : {}) }); down(runnerOf(lane));
      if ((op.op === "worktree-remove" || op.op === "leftover-remove") && !w.removed.includes(op.path)) w.removed.push(op.path);
      return { code: 0, out: "", err: "" };
    },
    notify: async (lane, notice) => { record("notify", lane.key, notice); },
    attach: async (lane, tree) => { record("attach", lane.key, tree); down(runnerOf(lane)); return { dir: `/runner/briefs/${lane.key}.files/a0001` }; },
    kill: async (machine, keys) => { record("kill", undefined, { machine, keys }); down(machineRunner(machine)); return []; },
    observe: async (lane) => { record("observe", lane.key, {}); down(runnerOf(lane)); return statusOf(lane); },
    turn: async (lane) => { record("turn", lane.key, {}); down(runnerOf(lane)); return w.turn; },
    connected: async () => !w.runnerDown,
    laneAnswerSupported: async () => !w.runnerDown && w.laneAnswer === true,
    sessionForkSupported: async () => !w.runnerDown && w.sessionFork === true,
  };
};

/** FlowDeps over the World, plus `ops` (a fakeLaneOps over the same World) for modules that reach lanes through the facade. */
const fileRunCounters = new WeakMap<World, number>();
// Built once: resolving the Toodo root of a home that does not exist costs many failed lookups, and each one under
// macOS's automounted /home takes milliseconds.
const TEST_TUNABLES = builtInTunables("/home/test");
const TEST_CONFIG = defaultConfig("/home/test");
/** BUILT_IN for a /home/test home, with the toodo event stream off. */
export const testTunables = (patch: Partial<Tunables> = {}): Tunables =>
  ({ ...TEST_TUNABLES, toodoEvents: { ...TEST_TUNABLES.toodoEvents, enabled: false }, ...patch });

/**
 * A LaneTaskWriter (FlowDeps.laneTaskWriter) that records each call as `[method, ...args]`; with `fail`, every call
 * throws that error after it is recorded.
 */
export const fakeLaneTaskWriter = (fail?: Error): { readonly writer: LaneTaskWriter; readonly calls: unknown[][] } => {
  const calls: unknown[][] = [];
  const call = (method: string) => async (...args: unknown[]): Promise<ToodoWrite> => {
    calls.push([method, ...args]);
    if (fail) throw fail;
    return { wrote: true, task: { id: args[0] as number, status: "in_progress", resolution: null, refs: [], notes: [], criteria: [] } };
  };
  return { writer: { review: call("review"), pause: call("pause"), resume: call("resume"), withdrawResume: call("withdrawResume"), backToInProgress: call("backToInProgress"), addProgressNote: call("addProgressNote") }, calls };
};

/** A fixture patch split into its config part and its tunables part (keys of BUILT_IN). */
export const splitTunables = (patch: Partial<DoriConfig & Tunables>): { readonly config: Partial<DoriConfig>; readonly tunables: Partial<Tunables> } => {
  const keys = Object.keys(BUILT_IN);
  const entries = Object.entries(patch);
  return {
    config: Object.fromEntries(entries.filter(([key]) => !keys.includes(key))) as Partial<DoriConfig>,
    tunables: Object.fromEntries(entries.filter(([key]) => keys.includes(key))) as Partial<Tunables>,
  };
};

export const depsFor = (w: World, clock: Clock, stateDir: string, patch: Partial<DoriConfig & Tunables> = {}): FlowDeps & { readonly ops: LaneOps } => {
  const split = splitTunables(patch);
  const config: DoriConfig = { ...TEST_CONFIG, stateDir, leadCwd: "/repo", worktreeRoot: "/data/repos/worktrees", leadPane: "hc:t1", ...split.config };
  const tunables = testTunables(split.tunables);
  // The local sandbox wrapper is installed unless a test says otherwise (override `which`).
  const github = fakeGitHubApi({
    pull: async (repo, number) => {
      w.githubReads.push(`pull ${repo} ${number}`);
      return { ok: true, value: w.prList?.find((p) => p.number === number) ?? fakePull({ number, url: `https://github.com/${repo}/pull/${number}`, state: w.prState,
        mergeCommit: w.prState === "MERGED" ? { oid: "abc1234567890" } : null }) };
    },
    pullsByHead: async (repo, branch, state) => {
      w.githubReads.push(`head ${repo} ${branch} ${state}`);
      return { ok: true, value: (w.prList ?? []).filter((p) => p.headRefName === branch &&
        (state === "all" || (state === "open") === (p.state === "OPEN"))) };
    },
    issueState: async (repo, number) => {
      w.githubReads.push(`issue ${repo} ${number}`);
      return { ok: true, value: { state: w.issueState } };
    },
  });
  return { github, run: fakeRunner(w), clock, registry: new Registry(stateDir), config, tunables, exists: (path) => !w.removed.includes(path), ops: fakeLaneOps(w),
    newFileRunId: () => {
      const n = (fileRunCounters.get(w) ?? 0) + 1; fileRunCounters.set(w, n);
      return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    },
    which: (cmd) => (cmd === "lane-sandbox" ? "/usr/local/bin/lane-sandbox" : null) };
};

/** The texts sent to panes: through the facade (`w.ops` sends), and typed into an hc terminal (`hc send`, the lead's). */
export const sent = (w: World): string[] => [
  ...w.calls.filter((c) => c[0] === "hc" && c[2] === "send").map((c) => c[5] ?? ""),
  ...w.ops.filter((e) => e.op === "send").map((e) => (e.args as { text: string }).text),
];
