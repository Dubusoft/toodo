import { afterEach, beforeEach, expect, test } from "bun:test";

import type { ToodoTask } from "../src/autopilot.ts";
import type { Operation, OperationState } from "../src/operations.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { resumeRequestedTasks } from "../src/resume-requests.ts";
import { depsFor, fakeClock, fakeLaneTaskWriter, newWorld, withSqliteStore, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  withSqliteStore(state.dir);
  world = newWorld();
  world.panes = [{ pane_id: "hc:t7", workspace_id: "w", agent: "pi", agent_status: "idle" }];
});
afterEach(() => state.done());

const lane: Lane = { key: "ap-12-1", title: "t", thread: "none", pane: "hc:t7", brief: "/b.md", done: "merged acme/app#1", openedAt: new Date(T0).toISOString(), lastReplyAt: T0, task: 12 };
const asked = (over: Partial<ToodoTask> = {}): ToodoTask => ({
  id: 12, workspaceId: 1, title: "t", description: "", status: "planned", resolution: null, dependsOn: [], refs: ["lane:ap-12-1"], criteria: [],
  wait: null, autopilot: true, autopilotAt: 1, dueDate: null, pausedAt: T0 / 1000, waitSetAt: null, resumeRequestedAt: T0 / 1000 + 60, ...over,
});

/** Launch attempt 1 of the task, reserved at `at` (ms). */
const attempt = (state: OperationState, at: number, data: object = {}): Operation => ({
  id: "toodo:12/autopilot-launch/1", lane: "toodo:12", action: "autopilot-launch", target: "1", state, detail: "contract-changed",
  data: JSON.stringify({ laneKey: "ap-12-1", ...data }), attempts: 1, at, updatedAt: at,
});

/** One pass over `lanes` and the launch attempts `rows` with `task` read from Toodo. */
const pass = async (lanes: readonly Lane[], task: ToodoTask, dep?: ToodoTask, rows: readonly Operation[] = []) => {
  const { writer, calls } = fakeLaneTaskWriter();
  const deps = { ...depsFor(world, fakeClock(T0 + 120_000), state.dir), laneTaskWriter: writer };
  for (const l of lanes) await deps.registry.write(l);
  const log: string[] = [];
  await resumeRequestedTasks(deps, { flaggedTasks: async () => [task], tasksByIds: async () => (dep ? [dep] : []) }, rows, (line) => { log.push(line); });
  const statuses = await Promise.all(lanes.map(async (l) => statusOf((await deps.registry.read(l.key))!)));
  return { calls, log, statuses, resumes: world.ops.filter((e) => e.op === "resume").length };
};

test("a paused lane goes on and its task is in progress", async () => {
  world.resumeResult = { goal: "confirmed", execution: "running" };
  expect(await pass([{ ...lane, status: "paused", pausedFrom: "working" }], asked())).toMatchObject({
    calls: [["resume", 12, "Lane ap-12-1 resumed"]], statuses: ["working"], resumes: 1,
  });
});

test("a paused lane that cannot go on stays paused and its task keeps waiting", async () => {
  world.resumeResult = { goal: "unconfirmed" };
  expect(await pass([{ ...lane, status: "paused", pausedFrom: "working" }], asked())).toMatchObject({ calls: [], statuses: ["paused"], resumes: 1 });
});

test("a lane still at work puts its task in progress without being resumed", async () => {
  world.panes[0]!.agent_status = "working";
  expect(await pass([lane], asked())).toEqual({
    calls: [["resume", 12, "Lane ap-12-1 resumed"]], log: ["TASK_RESUMED ap-12-1 #12"], statuses: ["working"], resumes: 0,
  });
});

test("an idle lane is told once per request to continue", async () => {
  const told = () => world.ops.filter((e) => e.op === "send").length;
  expect((await pass([lane], asked())).calls).toEqual([["resume", 12, "Lane ap-12-1 resumed"]]);
  expect(told()).toBe(1);
  await pass([lane], asked());
  expect(told()).toBe(1);
});

test("nothing resumes without a request, before the prerequisites are done, or for a lane that is starting, finishing or another task's", async () => {
  const paused: Lane = { ...lane, status: "paused", pausedFrom: "working" };
  const untouched = { calls: [], log: [], resumes: 0 };
  expect(await pass([paused], asked({ resumeRequestedAt: undefined }))).toMatchObject(untouched);
  expect(await pass([paused], asked({ dependsOn: [11] }), asked({ id: 11 }))).toMatchObject(untouched);
  expect(await pass([{ ...lane, status: "done-claimed" }], asked())).toMatchObject(untouched);
  // It answers its owner after its task's result was handed over: the task runs again in a lane of its own.
  expect(await pass([{ ...lane, finished: { at: new Date(T0).toISOString(), claim: "c" } }], asked())).toMatchObject(untouched);
  expect(await pass([{ ...paused, task: 13 }], asked())).toMatchObject(untouched);
});

test("a request used up by an attempt that ended before the task started is withdrawn with why", async () => {
  for (const state of ["failed", "ambiguous"] as const) {
    expect(await pass([], asked(), undefined, [attempt(state, T0 + 90_000)])).toMatchObject({
      calls: [["withdrawResume", 12, "Autopilot ap-12-1 did not start: contract-changed"]],
      log: ["TASK_RESUME_WITHDRAWN ap-12-1 #12: contract-changed"],
    });
  }
});

test("a request keeps standing while an attempt runs, was released or came before it, or a lane of the task is open", async () => {
  const kept = { calls: [], log: [] };
  const later = T0 + 90_000;
  expect(await pass([], asked(), undefined, [attempt("planned", later)])).toMatchObject(kept);
  expect(await pass([], asked(), undefined, [attempt("failed", later, { released: "prerequisite-open" })])).toMatchObject(kept);
  expect(await pass([], asked(), undefined, [attempt("failed", T0)])).toMatchObject(kept);
  // A changed contract runs the task again by itself.
  expect(await pass([], asked(), undefined, [attempt("failed", later, { fingerprint: "before" })])).toMatchObject(kept);
  expect(await pass([{ ...lane, status: "done-claimed" }], asked(), undefined, [attempt("failed", later)])).toMatchObject(kept);
});
