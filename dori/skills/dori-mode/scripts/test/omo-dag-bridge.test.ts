import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LANE_DAG_ENV, LANE_DAG_ERROR_CHARS, LANE_DAG_MAX_RUNS, parseLaneDag } from "../src/lane-dag.ts";
import { installOmoDagBridge, OMO_DAG_BRIDGE_SOURCE } from "../src/omo-dag-bridge.ts";
import { omoBridgeArgv } from "../src/runner/lane-launch.ts";

const dirs: string[] = [];
const savedEnv = process.env[LANE_DAG_ENV];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env[LANE_DAG_ENV];
  else process.env[LANE_DAG_ENV] = savedEnv;
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omo-dag-bridge-"));
  dirs.push(dir);
  return dir;
};

type Handler = (...args: unknown[]) => void;

/** Loads the bridge source as omo would and starts it on a fake `pi`; returns the DAG file and an emitter of pi events. */
const startBridge = async () => {
  const dir = tempDir();
  const file = join(dir, "cache", "lane-a.json");
  process.env[LANE_DAG_ENV] = file;
  const handlers = new Map<string, Handler[]>();
  const on = (name: string, handler: Handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); };
  const emit = (name: string, ...args: unknown[]) => { for (const handler of handlers.get(name) ?? []) handler(...args); };
  const module = join(dir, "omo-dag-bridge.js");
  writeFileSync(module, OMO_DAG_BRIDGE_SOURCE);
  const bridge = (await import(module)) as { default: (pi: unknown) => void };
  bridge.default({ on, events: { on } });
  const startSession = (id: string, path = `/home/u/.omo/sessions/${id}.jsonl`) =>
    emit("session_start", { type: "session_start" }, { sessionManager: { getSessionId: () => id, getSessionFile: () => path } });
  const dagUpdated = (data: unknown) => emit("senpi:extension-rpc-event", { name: "omo.dag.updated", data });
  return { file, startSession, dagUpdated };
};

const SESSION = "01a2532f-0000-4000-8000-000000000001";

/** omo 5.1.92's `omo.dag.updated` run, as measured. */
const omoRun = (over: Record<string, unknown> = {}) => ({
  run_id: "dag_bbc65f3f", run_key: "ap2512-probe-1796691973106", name: "ap2512 probe", status: "completed",
  created_at: "2026-12-08T01:06:13.112Z", updated_at: "2026-12-08T01:06:43.464Z", completed_at: "2026-12-08T01:06:43.464Z",
  counts: { total: 2, pending: 0, blocked: 0, scheduled: 0, running: 0, completed: 2, failed: 0, cancelled: 0, skipped: 0 },
  nodes: [
    { id: "a", prompt: "Run the shell command ...", depends_on: [], state: "completed", attempt: 1, created_at: "2026-12-08T01:06:13.112Z",
      task_id: "st_01a2532f", started_at: "2026-12-08T01:06:13.741Z", completed_at: "2026-12-08T01:06:41.744Z" },
    { id: "b", prompt: "Reply OK.", depends_on: ["a"], state: "completed", attempt: 1, task_id: "st_01a25330",
      started_at: "2026-12-08T01:06:41.800Z", completed_at: "2026-12-08T01:06:43.400Z" },
  ],
  edges: [{ from: "a", to: "b" }],
  waves: [{ index: 0, node_ids: ["a"] }, { index: 1, node_ids: ["b"] }],
  ...over,
});

test("the bridge writes the lane session's runs as the panel reads them, without prompts or task ids", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  const text = readFileSync(t.file, "utf8");
  expect(text).not.toContain("prompt");
  expect(text).not.toContain("st_01a2532f");
  expect(JSON.parse(text)).toMatchObject({ v: 1, session: SESSION });
  expect(parseLaneDag(text)?.runs).toEqual([{
    runId: "dag_bbc65f3f", name: "ap2512 probe", status: "completed",
    createdAt: "2026-12-08T01:06:13.112Z", updatedAt: "2026-12-08T01:06:43.464Z", completedAt: "2026-12-08T01:06:43.464Z",
    counts: { total: 2, pending: 0, blocked: 0, scheduled: 0, running: 0, completed: 2, failed: 0, cancelled: 0, skipped: 0 },
    nodes: [
      { id: "a", state: "completed", dependsOn: [], attempt: 1, startedAt: "2026-12-08T01:06:13.741Z", completedAt: "2026-12-08T01:06:41.744Z" },
      { id: "b", state: "completed", dependsOn: ["a"], attempt: 1, startedAt: "2026-12-08T01:06:41.800Z", completedAt: "2026-12-08T01:06:43.400Z" },
    ],
    waves: [["a"], ["b"]],
  }]);
});

test("a workflow child session and another session's runs write nothing", async () => {
  const child = await startBridge();
  child.startSession(SESSION, `/home/u/.omo/agent/senpi-task/children/st_1/${SESSION}.jsonl`);
  child.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  expect(existsSync(child.file)).toBe(false);

  const foreign = await startBridge();
  foreign.startSession(SESSION);
  foreign.dagUpdated({ parent_session_id: "another-session", runs: [omoRun()] });
  expect(existsSync(foreign.file)).toBe(false);
});

test("a resumed session's recovered runs, published before session_start names the session, are written once it does", async () => {
  const t = await startBridge();
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  expect(existsSync(t.file)).toBe(false);
  t.startSession(SESSION);
  expect(parseLaneDag(readFileSync(t.file, "utf8"))?.runs.map((run) => run.runId)).toEqual(["dag_bbc65f3f"]);
});

test("the bridge keeps the newest runs oldest first, with labels, paused nodes and cut errors", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  const runs = Array.from({ length: LANE_DAG_MAX_RUNS + 2 }, (_, i) => omoRun({ run_id: `r${i}`, name: null, created_at: `2026-12-08T01:0${i}:00.000Z` }));
  t.dagUpdated({ parent_session_id: SESSION, runs: runs.slice().reverse() });
  t.dagUpdated({ parent_session_id: SESSION, runs: [...runs.slice(0, -1), omoRun({
    run_id: "r6", status: "paused", created_at: "2026-12-08T01:06:00.000Z",
    nodes: [{ id: "a", label: "Build", depends_on: [], state: "failed", attempt: 2, paused: true, last_error: { message: "x".repeat(LANE_DAG_ERROR_CHARS + 50) } }],
    waves: [{ index: 0, node_ids: ["a", "gone"] }],
  })] });
  const dag = parseLaneDag(readFileSync(t.file, "utf8"));
  expect(dag?.runs.map((run) => run.runId)).toEqual(["r2", "r3", "r4", "r5", "r6"]);
  expect(dag?.runs[4]).toMatchObject({
    status: "paused", name: "ap2512 probe", waves: [["a"]],
    nodes: [{ id: "a", label: "Build", state: "failed", dependsOn: [], attempt: 2, paused: true, error: "x".repeat(LANE_DAG_ERROR_CHARS) }],
  });
  expect(dag?.runs[0]?.name).toBeNull();

  t.dagUpdated({ parent_session_id: SESSION, runs: [runs[0]] });
  expect(parseLaneDag(readFileSync(t.file, "utf8"))?.runs.map((run) => run.runId)).toEqual(["r0"]);
});

test("installOmoDagBridge writes the bridge into the runner's bin directory and restores a changed copy", () => {
  const runnerDir = tempDir();
  const path = installOmoDagBridge(runnerDir);
  expect(path).toBe(join(runnerDir, "bin", "omo-dag-bridge.js"));
  expect(readFileSync(path, "utf8")).toBe(OMO_DAG_BRIDGE_SOURCE);
  writeFileSync(path, "stale");
  expect(installOmoDagBridge(runnerDir)).toBe(path);
  expect(readFileSync(path, "utf8")).toBe(OMO_DAG_BRIDGE_SOURCE);
});

test("omoBridgeArgv adds the bridge only to an argv whose command chain runs omo, right after omo", () => {
  const bridge = "/r/bin/omo-dag-bridge.js";
  expect(omoBridgeArgv(["omo", "--model", "m1", "go"], bridge)).toEqual(["omo", "--extension", bridge, "--model", "m1", "go"]);
  expect(omoBridgeArgv(["/usr/local/bin/omo", "go"], bridge)).toEqual(["/usr/local/bin/omo", "--extension", bridge, "go"]);
  expect(omoBridgeArgv(["C:\\tools\\omo.cmd", "go"], bridge)).toEqual(["C:\\tools\\omo.cmd", "--extension", bridge, "go"]);
  expect(omoBridgeArgv(["omo.exe"], bridge)).toEqual(["omo.exe", "--extension", bridge]);
  expect(omoBridgeArgv(["env", "V=1", "lane-sandbox", "omo", "--model", "m1"], bridge)).toEqual(["env", "V=1", "lane-sandbox", "omo", "--extension", bridge, "--model", "m1"]);
  for (const argv of [["claude", "go"], ["claude", "--model", "m1", "omo"], ["omo-dev", "go"], []]) expect(omoBridgeArgv(argv, bridge)).toEqual(argv);
});
