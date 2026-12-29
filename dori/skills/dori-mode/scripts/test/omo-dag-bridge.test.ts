import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LANE_DAG_ENV, LANE_DAG_ERROR_CHARS, LANE_DAG_MAX_RUNS, LANE_DAG_MAX_TASKS, LANE_DAG_OUTPUT_CHARS, parseLaneDag } from "../src/lane-dag.ts";
import { LANE_SESSIONS_SUFFIX, parseLaneSessions } from "../src/lane-sessions.ts";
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
  const startSession = (id: string, path = `/home/u/.omo/sessions/${id}.jsonl`, event: Record<string, unknown> = { reason: "startup" }) =>
    emit("session_start", { type: "session_start", ...event }, { sessionManager: { getSessionId: () => id, getSessionFile: () => path } });
  const dagUpdated = (data: unknown) => emit("senpi:extension-rpc-event", { name: "omo.dag.updated", data });
  const taskUpdated = (data: unknown) => emit("senpi:extension-rpc-event", { name: "omo.task.updated", data });
  return { file, startSession, dagUpdated, taskUpdated };
};

const SESSION = "01a2532f-0000-4000-8000-000000000001";
const NEXT = "01a2532f-0000-4000-8000-000000000002";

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
      { id: "a", state: "completed", dependsOn: [], attempt: 1, createdAt: "2026-12-08T01:06:13.112Z", startedAt: "2026-12-08T01:06:13.741Z", completedAt: "2026-12-08T01:06:41.744Z" },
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

/** An `omo.task.updated` task in the shape omo sends; "st_01a2532f" is node a's task. */
const omoTask = (over: Record<string, unknown> = {}) => ({
  task_id: "st_01a2532f", status: "running", name: "a", category: "deep-low", agent_type: "task", model: "anthropic/claude-x",
  effective_model: { provider: "anthropic", model_id: "claude-x", display: "Claude X" },
  live_progress: {
    activity: "Probe · category:deep-low(Claude X:high) · turn 2 (5 tools) · running bash", current_tool: "bash",
    started_at: "2026-12-08T01:06:13.741Z", last_assistant_line: "  Checking\n the   build ", turns: 2, tool_calls: 5,
  },
  ...over,
});

test("a node whose task is in omo.task.updated gets its category, agent, model, output and creation time", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask(), omoTask({ task_id: "st_other" })] });
  const nodes = parseLaneDag(readFileSync(t.file, "utf8"))?.runs[0]?.nodes;
  expect(nodes?.[0]).toMatchObject({
    id: "a", createdAt: "2026-12-08T01:06:13.112Z", category: "deep-low", agent: "task", model: "Claude X", output: "Checking the build",
  });
  expect(nodes?.[1]?.category).toBeUndefined();

  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask({ effective_model: undefined, live_progress: { last_assistant_line: "y".repeat(400) } })] });
  const next = parseLaneDag(readFileSync(t.file, "utf8"))?.runs[0]?.nodes[0];
  expect(next).toMatchObject({ model: "anthropic/claude-x", output: "y".repeat(LANE_DAG_OUTPUT_CHARS) });
});

test("a node's output is the latest assistant line or current tool, never omo's composite activity line", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  const output = () => parseLaneDag(readFileSync(t.file, "utf8"))?.runs[0]?.nodes[0]?.output;
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask()] });
  expect(output()).toBe("Checking the build");
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask({ live_progress: { activity: "Probe · turn 3 · running eval js", current_tool: "eval js" } })] });
  expect(output()).toBe("eval js");
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask({ live_progress: { activity: "Probe · turn 3 · running eval js" } })] });
  expect(output()).toBeUndefined();
  expect(readFileSync(t.file, "utf8")).not.toContain("turn 3");
});

test("nodes and subagents carry their turns, tool calls and cost, kept after live progress ends", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  const plain = (over: Record<string, unknown> = {}) => omoTask({ task_id: "st_plain", created_at: "2026-12-08T01:00:00.000Z", ...over });
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask({ run_stats: { turns: 9, tool_calls: 9, cost_usd: 0.25 } }), plain()] });
  const read = () => parseLaneDag(readFileSync(t.file, "utf8"));
  // Live progress wins for the counts; the cost comes from the run stats; a task without them omits them.
  expect(read()?.runs[0]?.nodes[0]).toMatchObject({ turns: 2, toolCalls: 5, costUsd: 0.25 });
  expect(read()?.runs[0]?.nodes[1]).not.toHaveProperty("turns");
  expect(read()?.tasks?.[0]).toMatchObject({ id: "st_plain", turns: 2, toolCalls: 5 });
  expect(read()?.tasks?.[0]).not.toHaveProperty("costUsd");

  // Without live progress the run stats count, and a bad number is dropped.
  t.taskUpdated({ parent_session_id: SESSION, tasks: [
    omoTask({ status: "completed", live_progress: undefined, run_stats: { turns: 12, tool_calls: -1, cost_usd: 0.5 } }),
    plain({ status: "completed", live_progress: undefined, run_stats: { turns: 1.5, cost_usd: Number.NaN } }),
  ] });
  expect(read()?.runs[0]?.nodes[0]).toMatchObject({ turns: 12, toolCalls: 5, costUsd: 0.5 });
  expect(read()?.tasks?.[0]).toMatchObject({ turns: 2, toolCalls: 5 });
  expect(read()?.tasks?.[0]).not.toHaveProperty("costUsd");

  // With neither, the last totals stay.
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask({ status: "completed", live_progress: undefined })] });
  expect(read()?.runs[0]?.nodes[0]).toMatchObject({ turns: 12, toolCalls: 5, costUsd: 0.5 });
});

test("a node keeps its last output line after its task's update stops carrying live progress", async () => {
  const t = await startBridge();
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask()] });
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  t.startSession(SESSION);
  expect(parseLaneDag(readFileSync(t.file, "utf8"))?.runs[0]?.nodes[0]?.output).toBe("Checking the build");
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask({ status: "completed", live_progress: undefined })] });
  expect(parseLaneDag(readFileSync(t.file, "utf8"))?.runs[0]?.nodes[0]).toMatchObject({ category: "deep-low", output: "Checking the build" });
});

const visited = (file: string) => parseLaneSessions(readFileSync(`${file}${LANE_SESSIONS_SUFFIX}`, "utf8"));

test("every session the lane opens is listed with its time, and a child session or one without a file is not", async () => {
  const t = await startBridge();
  const before = Date.now();
  t.startSession(SESSION);
  t.startSession("01a2532f-0000-4000-8000-000000000003", "/home/u/.omo/senpi-task/children/x/sessions/c.jsonl");
  t.startSession("01a2532f-0000-4000-8000-000000000004", null as never);
  t.startSession(NEXT, undefined, { reason: "new", previousSessionFile: `/s/2026-12-08T01-00-00-000Z_${SESSION}.jsonl` });
  const visits = visited(t.file);
  expect(visits.map((v) => v.session)).toEqual([SESSION, NEXT]);
  expect(visits[0]!.at).toBeGreaterThanOrEqual(before);
  expect(visits[1]!.at).toBeGreaterThanOrEqual(visits[0]!.at);
});

test("a lane whose omo began before sessions were listed has its open session counted from the start", async () => {
  const moved = await startBridge();
  moved.startSession(NEXT, undefined, { reason: "new", previousSessionFile: `/s/2026-12-08T01-00-00-000Z_${SESSION}.jsonl` });
  expect(visited(moved.file)).toEqual([{ session: SESSION, at: 0 }, { session: NEXT, at: expect.any(Number) }]);
  expect(visited(moved.file)[1]!.at).toBeGreaterThan(0);
  const reloaded = await startBridge();
  reloaded.startSession(SESSION, undefined, { reason: "reload" });
  expect(visited(reloaded.file)).toEqual([{ session: SESSION, at: 0 }]);
});

test("an omo.task.updated of another parent session is ignored", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  t.taskUpdated({ parent_session_id: "another-session", tasks: [omoTask()] });
  const node = parseLaneDag(readFileSync(t.file, "utf8"))?.runs[0]?.nodes[0];
  expect(node?.category).toBeUndefined();
  expect(node?.output).toBeUndefined();
});

test("a task no workflow node runs is written as a plain subagent with its state, label, times, error and output", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask(), omoTask({
    task_id: "st_plain", status: "error", name: "probe", task_summary: "  Probe\n the  relay ", created_at: "2026-12-08T01:00:00.000Z",
    updated_at: "2026-12-08T01:02:00.000Z", error_message: "e".repeat(LANE_DAG_ERROR_CHARS + 20),
  })] });
  const dag = parseLaneDag(readFileSync(t.file, "utf8"));
  expect(dag?.tasks).toEqual([{
    id: "st_plain", label: "Probe the relay", state: "error", createdAt: "2026-12-08T01:00:00.000Z",
    startedAt: "2026-12-08T01:06:13.741Z", completedAt: "2026-12-08T01:02:00.000Z", error: "e".repeat(LANE_DAG_ERROR_CHARS),
    category: "deep-low", agent: "task", model: "Claude X", output: "Checking the build", turns: 2, toolCalls: 5,
  }]);
  expect(dag?.runs[0]?.nodes[0]).toMatchObject({ category: "deep-low", output: "Checking the build" });

  t.taskUpdated({ parent_session_id: SESSION, tasks: [omoTask()] });
  const text = readFileSync(t.file, "utf8");
  expect(JSON.parse(text)).not.toHaveProperty("tasks");
  expect(parseLaneDag(text)?.tasks).toBeUndefined();
});

test("plain subagents are written before any workflow run, the newest kept oldest first", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  const plain = Array.from({ length: LANE_DAG_MAX_TASKS + 3 }, (_, i) =>
    omoTask({ task_id: `st_${i}`, status: "running", created_at: `2026-12-08T01:${String(i).padStart(2, "0")}:00.000Z`, updated_at: "2026-12-08T02:00:00.000Z" }));
  t.taskUpdated({ parent_session_id: SESSION, tasks: plain.slice().reverse() });
  const dag = parseLaneDag(readFileSync(t.file, "utf8"));
  expect(dag?.runs).toEqual([]);
  expect(dag?.tasks?.map((task) => task.id)).toEqual(plain.slice(3).map((task) => task.task_id));
  expect(dag?.tasks?.[0]).not.toHaveProperty("completedAt");

  // A task a node of any run of the session runs, even one past the kept runs, is no plain subagent.
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun({ nodes: [{ id: "a", depends_on: [], state: "running", attempt: 1, task_id: "st_14" }] })] });
  expect(parseLaneDag(readFileSync(t.file, "utf8"))?.tasks?.map((task) => task.id)).toEqual(plain.slice(2, -1).map((task) => task.task_id));
});

test("parseLaneDag rejects a tasks list that is too long or holds a task without a state", () => {
  const task = { id: "st_1", state: "running" };
  const file = (tasks: unknown) => JSON.stringify({ v: 1, session: SESSION, at: 1, runs: [], tasks });
  expect(parseLaneDag(file([task]))?.tasks).toEqual([task]);
  expect(parseLaneDag(file(Array.from({ length: LANE_DAG_MAX_TASKS + 1 }, () => task)))).toBeUndefined();
  expect(parseLaneDag(file([{ id: "st_1" }]))).toBeUndefined();
  expect(parseLaneDag(file([{ ...task, model: 7 }]))).toBeUndefined();
  expect(parseLaneDag(file([{ ...task, turns: 3, toolCalls: 0, costUsd: 0.1 }]))?.tasks).toHaveLength(1);
  for (const bad of [{ turns: "3" }, { toolCalls: 1.5 }, { turns: -1 }, { costUsd: -0.1 }, { costUsd: "1" }]) {
    expect(parseLaneDag(file([{ ...task, ...bad }]))).toBeUndefined();
  }
});

test("parseLaneDag rejects a node whose model is not text", async () => {
  const t = await startBridge();
  t.startSession(SESSION);
  t.dagUpdated({ parent_session_id: SESSION, runs: [omoRun()] });
  const file = JSON.parse(readFileSync(t.file, "utf8"));
  expect(parseLaneDag(JSON.stringify(file))).toBeDefined();
  file.runs[0].nodes[0].model = 7;
  expect(parseLaneDag(JSON.stringify(file))).toBeUndefined();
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
