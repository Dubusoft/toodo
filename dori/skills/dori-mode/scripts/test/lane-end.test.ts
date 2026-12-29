import { afterEach, beforeEach, expect, test } from "bun:test";

import type { LaneEndCause, LaneEnded } from "../../../../../src/lib/api.ts";
import { ledgerRows, ledgerState } from "../src/autopilot.ts";
import { closedWorktreeSweep } from "../src/closed-cleanup.ts";
import { CLOSE_ACTION, type FlowDeps, resumeOperations } from "../src/done-flow.ts";
import { withOperations } from "../src/flow-io.ts";
import { endLane, sweepManualLanes } from "../src/lane-end.ts";
import { LaneOpsError } from "../src/lane-ops.ts";
import { LAUNCH_ACTION, plan, settleOperation } from "../src/operations.ts";
import { claimHold } from "../src/owner-withdrawal.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { closedLanesOf } from "../src/runner/cleanup.ts";
import { depsFor, fakeClock, newWorld, storePath, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const SHA = "a".repeat(40);
const lane = (key: string, patch: Partial<Lane> = {}): Lane => ({
  key, title: key, thread: "none", pane: `${key}:p1`, brief: "/b.md", done: `pr acme/app ${key}`, openedAt: new Date(T0).toISOString(),
  status: "working", reportVia: "cli", ...patch,
});
const claimed = (key: string, patch: Partial<Lane> = {}): Lane => lane(key, {
  status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "PR open", pulls: [{ repo: "acme/app", number: 7, sha: SHA }] }, ...patch,
});

let state: ReturnType<typeof withState>;
let world: World;
let ended: (LaneEnded & { cause: LaneEndCause })[];
let deps: FlowDeps & { ops: ReturnType<typeof depsFor>["ops"] };

beforeEach(() => {
  state = withState();
  storePath(state.dir);
  world = newWorld();
  world.prState = "OPEN";
  ended = [];
  deps = { ...depsFor(world, fakeClock(T0), state.dir), laneEnded: (lane, cause) => { ended.push({ ...lane, cause }); } };
});
afterEach(() => state.done());

const add = async (...lanes: Lane[]): Promise<void> => {
  for (const l of lanes) await deps.registry.write(l);
  world.panes = lanes.map((l) => ({ pane_id: l.pane!, workspace_id: "w", agent: "omo", agent_status: "idle" }));
};
const read = async (key: string): Promise<Lane> => (await deps.registry.read(key))!;
const closes = () => world.ops.filter((op) => op.op === "close");
/** Records `key` as the lane of launch attempt 1 of `task`. */
const attempt = (key: string, task: number) => withOperations(deps, async (store) => {
  const op = plan(store, T0, { lane: `toodo:${task}`, action: LAUNCH_ACTION, target: "1", data: JSON.stringify({ laneKey: key, fingerprint: "old" }) });
  settleOperation(store, T0, op.id, "verified", "launched");
});

test("the owner ends a lane of any kind and status, keeping its worktree and output, and the core hears of its task", async () => {
  const kept = `${deps.config.worktreeRoot}/kept`;
  await add(
    lane("plain-1", { task: 1, worktrees: [kept] }), lane("wm-2-0123456789", { task: 2, webManual: true, done: "" }),
    lane("ap-3-1", { task: 3, status: "paused" }), claimed("ap-4-1", { task: 4 }), lane("no-task", { status: "not-done" }),
  );
  for (const { key } of await deps.registry.open()) expect(await endLane(deps, key, "owner")).toEqual({ outcome: "ended" });
  expect(await deps.registry.open()).toEqual([]);
  expect(closes().map((op) => (op.args as { opts: { keepOutput?: true } }).opts.keepOutput)).toEqual([true, true, true, true, true]);
  expect(ended.map(({ laneKey, task, cause }) => [laneKey, task, cause]).sort()).toEqual([
    ["ap-3-1", 3, "owner"], ["ap-4-1", 4, "owner"], ["no-task", null, "owner"], ["plain-1", 1, "owner"], ["wm-2-0123456789", 2, "owner"],
  ]);
  const archived = await deps.registry.archived();
  expect(closedLanesOf(archived, undefined)).toEqual([]);
  for (const closed of archived) expect(await closedWorktreeSweep(deps, closed)).toEqual([]);
  expect(await endLane(deps, "plain-1", "owner")).toEqual({ outcome: "ended" });
  expect(ended).toHaveLength(5);
});

test("a task another open lane works on goes on", async () => {
  await add(lane("ap-5-1", { task: 5 }), lane("ap-5-1-c1", { parentTask: 5, continues: "ap-5-1" }));
  expect(await endLane(deps, "ap-5-1", "owner")).toEqual({ outcome: "ended" });
  expect(ended).toEqual([{ laneKey: "ap-5-1", task: null, cause: "owner" }]);
});

test("an ended autopilot lane settles its attempt failed with no reminder for the lead", async () => {
  await add(lane("ap-3-1", { task: 3 }));
  await attempt("ap-3-1", 3);
  await endLane(deps, "ap-3-1", "owner");
  const [row] = await withOperations(deps, async (store) => ledgerRows(store));
  expect(row).toMatchObject({ state: "failed", detail: "lane ap-3-1 closed without finishing: ended by its owner" });
  expect(JSON.parse(row!.data!)).toEqual({ laneKey: "ap-3-1", fingerprint: "old", outcome: "failed", ownerEndedAt: T0 });
  expect(ledgerState([row!], 3, new Set())).toMatchObject({ attempts: 1, live: false });
});

test("the owner's end of a manual lane is recorded on the task's latest attempt; an exited agent's is not", async () => {
  await add(lane("wm-3-0123456789", { task: 3, webManual: true, done: "" }), lane("wm-4-0123456789", { task: 4, webManual: true, done: "" }));
  await attempt("ap-3-1", 3);
  await withOperations(deps, async (store) => { plan(store, T0, { lane: "toodo:4", action: LAUNCH_ACTION, target: "1", data: JSON.stringify({ laneKey: "ap-4-1" }) }); });
  await endLane(deps, "wm-3-0123456789", "owner");
  const gone: FlowDeps = { ...deps, ops: { ...deps.ops, webTerminal: async (l) => { throw new LaneOpsError("LANE_OP_FAILED", "local", `RUNNER_WEB_TERMINAL_GONE ${l.key}`); } } };
  await endLane(gone, "wm-4-0123456789", "exited");
  const rows = await withOperations(deps, async (store) => ledgerRows(store));
  expect(rows.map((op) => [op.lane, JSON.parse(op.data!)]).sort()).toEqual([
    ["toodo:3", { laneKey: "ap-3-1", fingerprint: "old", ownerEndedAt: T0 }], ["toodo:4", { laneKey: "ap-4-1" }],
  ]);
});

test("an agent that is gone does not keep its lane open; one that may still run does", async () => {
  await add(lane("gone"), lane("listed"), lane("away"));
  world.panes = world.panes.filter((p) => p.pane_id !== "gone:p1");
  const lost: FlowDeps = { ...deps, ops: { ...deps.ops, close: async (l) => { throw new LaneOpsError("LANE_OP_FAILED", "local", `${l.key} is not a lane of this runner`); } } };
  expect(await endLane(lost, "gone", "owner")).toEqual({ outcome: "ended" });
  expect(await endLane(lost, "listed", "owner")).toMatchObject({ outcome: "unconfirmed", detail: expect.stringContaining("not a lane of this runner") });
  world.runnerDown = true;
  expect((await endLane(deps, "away", "owner")).outcome).toBe("unconfirmed");
  expect((await deps.registry.open()).map((l) => l.key).sort()).toEqual(["away", "listed"]);
  expect(ended.map((e) => e.laneKey)).toEqual(["gone"]);
});

test("a claim whose pull request is merged closes for the supervisor to finish its task", async () => {
  await add(claimed("ap-4-1", { task: 4 }));
  world.prState = "MERGED";
  expect(await endLane(deps, "ap-4-1", "owner")).toEqual({ outcome: "ended" });
  expect(ended).toEqual([{ laneKey: "ap-4-1", task: null, cause: "owner" }]);
  const finished: number[] = [];
  const supervisor: FlowDeps = { ...deps, finishTask: async (_lane, task) => { finished.push(task!); return { tag: "done", lines: [] }; } };
  const lines: string[] = [];
  await resumeOperations(supervisor, async (line) => { lines.push(line); });
  expect(finished).toEqual([4]);
  expect(lines).toEqual([expect.stringContaining("LANE_CLOSED ap-4-1 closed")]);
  expect(lines[0]).toContain("toodo=done");
});

test("nothing merges on a claim while its owner ends the lane, and an end waits for a merge under way", async () => {
  await add(claimed("ap-4-1", { task: 4 }));
  const holds: unknown[] = [];
  const watched: FlowDeps = { ...deps, ops: { ...deps.ops, close: async (l, opts) => { holds.push(await claimHold(deps, await read(l.key))); return deps.ops.close(l, opts); } } };
  const merge = await withOperations(deps, async (store) => plan(store, T0, { lane: "ap-4-1", action: "merge", target: `acme/app#7@${SHA}` }));
  expect(await endLane(watched, "ap-4-1", "owner")).toMatchObject({ outcome: "unconfirmed", detail: expect.stringContaining("being merged") });
  expect(await claimHold(deps, await read("ap-4-1"))).toBeUndefined();
  await withOperations(deps, async (store) => settleOperation(store, T0, merge.id, "failed", "refused"));
  expect(await endLane(watched, "ap-4-1", "owner")).toEqual({ outcome: "ended" });
  expect(holds).toEqual(["owner ending the lane"]);
});

test("a lane's merge lane, which would still merge its pull request, ends with it", async () => {
  await add(claimed("ap-4-1", { task: 4 }), lane("merge-app-7", { parentTask: 4 }), lane("merge-app-8", { parentTask: 9 }));
  expect(await endLane(deps, "ap-4-1", "owner")).toEqual({ outcome: "ended" });
  expect((await deps.registry.open()).map((l) => l.key)).toEqual(["merge-app-8"]);
});

test("an end a restart cut short finishes on the next sweep, telling the core and not the lead", async () => {
  await add(lane("ap-3-1", { task: 3 }), lane("ap-6-1", { task: 6 }));
  await attempt("ap-3-1", 3);
  await attempt("ap-6-1", 6);
  const data = JSON.stringify({ note: "lane ended by its owner", force: true, preserveWork: true, cancelled: { reason: "ended by its owner", by: "owner" } });
  await withOperations(deps, async (store) => {
    for (const key of ["ap-3-1", "ap-6-1"]) plan(store, T0, { lane: key, action: CLOSE_ACTION, target: key, data });
  });
  await deps.registry.patch("ap-6-1", { status: "closed", closedAt: new Date(T0).toISOString(), receipt: JSON.parse(data) });
  const lines: string[] = [];
  await resumeOperations(deps, async (line) => { lines.push(line); });
  expect(statusOf(await read("ap-3-1"))).toBe("closed");
  expect(ended.map(({ laneKey, task }) => [laneKey, task]).sort()).toEqual([["ap-3-1", 3], ["ap-6-1", 6]]);
  expect(lines).toEqual([]);
  const rows = await withOperations(deps, async (store) => ledgerRows(store));
  expect(rows.map((op) => JSON.parse(op.data!).ownerEndedAt)).toEqual([T0, T0]);
});

test("the viewer-independent sweep ends a web-manual lane only on confirmed pane absence", async () => {
  await add(lane("wm-2-0123456789", { task: 2, webManual: true, done: "" }), lane("plain-1", { task: 1 }));
  await sweepManualLanes(deps);
  expect(closes()).toEqual([]);
  const gone: FlowDeps = { ...deps, ops: { ...deps.ops, webTerminal: async (l) => { throw new LaneOpsError("LANE_OP_FAILED", "local", `RUNNER_WEB_TERMINAL_GONE ${l.key}`); } } };
  await sweepManualLanes(gone);
  expect((await deps.registry.open()).map((l) => l.key)).toEqual(["plain-1"]);
  expect(ended).toEqual([{ laneKey: "wm-2-0123456789", task: 2, cause: "exited" }]);
});
