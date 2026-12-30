import { afterEach, beforeEach, expect, test } from "bun:test";

import type { TaskLanesRequest } from "../../../../../src/lib/api.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { moveTaskLanes } from "../src/task-lanes.ts";
import { depsFor, fakeClock, fakeLaneTaskWriter, newWorld, withSqliteStore, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  withSqliteStore(state.dir);
  world = newWorld();
  world.panes = ["hc:t7", "hc:t8"].map((pane_id) => ({ pane_id, workspace_id: "w", agent: "pi", agent_status: "working" }));
  world.onEscapeStatus = "idle";
});
afterEach(() => state.done());

const lane: Lane = { key: "ap-12-1", title: "t", thread: "none", pane: "hc:t7", brief: "/b.md", done: "merged acme/app#1", openedAt: new Date(T0).toISOString(), lastReplyAt: T0, task: 12 };
const manual: Lane = { ...lane, key: "wm-12-0123456789", pane: "hc:t8", done: "", webManual: true };

/** Asks `op` of task 12 with `lanes` registered (all of them, or as an earlier ask left them). */
const ask = async (op: TaskLanesRequest["op"], lanes: readonly Lane[] = []) => {
  const { writer, calls } = fakeLaneTaskWriter();
  const deps = { ...depsFor(world, fakeClock(T0 + 60_000), state.dir), laneTaskWriter: writer };
  for (const l of lanes) await deps.registry.write(l);
  const reply = await moveTaskLanes(deps, { op, task: 12 });
  return { reply, calls, statuses: Object.fromEntries((await deps.registry.open()).map((l) => [l.key, statusOf(l)])) };
};
const steps = () => world.ops.filter((e) => e.op === "pause").map((e) => [e.key, (e.args as { step?: string }).step]);

test("a pause stops the goal and turn of each of the task's lanes, keeps them open, and leaves the task to the core", async () => {
  expect(await ask("pause", [lane, manual, { ...lane, key: "ap-13-1", task: 13 }])).toEqual({
    reply: { outcome: "done" }, calls: [], statuses: { "ap-12-1": "paused", [manual.key]: "paused", "ap-13-1": "working" },
  });
  expect(steps()).toEqual([["ap-12-1", "goal"], ["ap-12-1", "stop"], [manual.key, "goal"], [manual.key, "stop"]]);
});

test("a paused lane goes on, whatever opened it, and its task is in progress again", async () => {
  for (const one of [lane, manual]) {
    expect(await ask("resume", [{ ...one, status: "paused", pausedFrom: "working" }])).toMatchObject({
      reply: { outcome: "done" }, calls: [["resume", 12, `Lane ${one.key} resumed`]], statuses: { [one.key]: "working" },
    });
  }
});

test("a lane whose machine is away is not paused, and one lost after its goal paused is paused by the retry", async () => {
  world.runnerDown = true;
  expect(await ask("pause", [lane])).toMatchObject({ reply: { outcome: "failed", cause: "unreachable", laneKey: "ap-12-1" }, statuses: { "ap-12-1": "working" } });
  world.runnerDown = false;
  world.onEscapeStatus = "working";
  world.pauseResult = { goal: "confirmed", stopped: false };
  expect((await ask("pause")).reply).toMatchObject({ outcome: "failed", cause: "unconfirmed" });
  // Its goal is paused, but nobody can tell whether its turn still runs.
  world.runnerDown = true;
  expect((await ask("pause")).reply).toMatchObject({ outcome: "failed", cause: "unreachable" });
  world.runnerDown = false;
  world.onEscapeStatus = "idle";
  world.pauseResult = undefined;
  expect(await ask("pause")).toMatchObject({ reply: { outcome: "done" }, statuses: { "ap-12-1": "paused" } });
});

test("a lane that only stays open for its owner after the task's result was handed over neither stops nor is paused with the task's next lane", async () => {
  const before: Lane = { ...lane, status: "done-claimed", finished: { at: new Date(T0).toISOString(), claim: "c" } };
  expect(await ask("pause", [before, { ...lane, key: "ap-12-2", pane: "hc:t8" }])).toMatchObject({
    reply: { outcome: "done" }, statuses: { "ap-12-1": "done-claimed", "ap-12-2": "paused" },
  });
});

test("a lane that claimed done is not paused, and one still starting is tried again", async () => {
  expect(await ask("pause", [{ ...lane, status: "done-claimed" }])).toMatchObject({ reply: { outcome: "finished", laneKey: "ap-12-1" }, statuses: { "ap-12-1": "done-claimed" } });
  expect((await ask("pause", [{ ...lane, status: "paused", launchReservation: "r" }])).reply).toMatchObject({ outcome: "failed", cause: "unconfirmed" });
  expect(steps()).toEqual([]);
});

test("a lane whose agent is gone pauses, so nothing relaunches it", async () => {
  world.pauseResult = { goal: "failed" };
  world.panes = [];
  expect(await ask("pause", [lane])).toMatchObject({ reply: { outcome: "done" }, statuses: { "ap-12-1": "paused" } });
});

test("a task without a lane, or whose lane still works at its resume, only changes its status", async () => {
  expect((await ask("pause")).reply).toEqual({ outcome: "none" });
  expect((await ask("resume", [lane])).reply).toEqual({ outcome: "none" });
  expect(world.ops.filter((e) => e.op === "resume")).toEqual([]);
});
