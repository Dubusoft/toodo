import { afterEach, beforeEach, expect, test } from "bun:test";

import type { DoriConfig } from "../src/config.ts";
import { type OwnerDecision, updateDecisions } from "../src/decision-store.ts";
import { eventClass } from "../src/event-policy.ts";
import { freshnessTick, nextNudgeMin, sweepActLine, type SweepAct } from "../src/freshness.ts";
import type { SendOptions } from "../src/lane-ops.ts";
import { UNFENCED_GENERATION, SqliteLaneReports } from "../src/lane-report-store.ts";
import { type Lane, takeoverReleased } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, sent, storePath, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
});
afterEach(() => state.done());

const lane: Lane = { key: "quiet-lane", title: "quiet", thread: "chat:team/9", pane: "w:p7", brief: "/b.md", done: "merged acme/app#1", openedAt: new Date(T0).toISOString(), lastReplyAt: T0 };
const deps = (ms: number, patch: Partial<DoriConfig> = {}) => depsFor(world, fakeClock(ms), state.dir, patch);
const paneStatus = (agent_status: "idle" | "working") => { world.panes = [{ pane_id: "w:p7", workspace_id: "w", agent: "omo", agent_status }]; };
const kinds = (acts: readonly SweepAct[]) => acts.map((a) => a.kind);
/** Ticks at each minute after T0 and returns the minutes whose tick produced an act of `kind`. */
const minutesWith = async (kind: SweepAct["kind"], minutes: readonly number[]): Promise<number[]> => {
  const hit: number[] = [];
  for (const min of minutes) if (kinds(await freshnessTick(deps(T0 + min * MIN))).includes(kind)) hit.push(min);
  return hit;
};
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
/** Ticks at each minute after T0 and returns every act as `<minute> <kind>`, in order. */
const timeline = async (minutes: readonly number[], patch: Partial<DoriConfig> = {}): Promise<string[]> => {
  const acts: string[] = [];
  for (const min of minutes) for (const act of await freshnessTick(deps(T0 + min * MIN, patch))) acts.push(`${min} ${act.kind}`);
  return acts;
};
/** The options of every send the facade took, in order. */
const sendOpts = () => world.ops.filter((e) => e.op === "send").map((e) => (e.args as { opts?: SendOptions }).opts);

test("nextNudgeMin: the first nudge at nudgeAfterMin, then each multiple of nudgeEveryMin past the last one", () => {
  const t = { nudgeAfterMin: 10, nudgeEveryMin: 20 };
  expect(nextNudgeMin(undefined, t)).toBe(10);
  expect([10, 20, 40, 60].map((m) => nextNudgeMin(m, t))).toEqual([20, 40, 60, 80]);
  // A late nudge (a missed tick, a failed delivery retried) is followed by the next multiple, not a fixed period.
  expect(nextNudgeMin(23.5, t)).toBe(40);
  expect(nextNudgeMin(39.99, t)).toBe(40);
  // A nudge before nudgeAfterMin (a working lane's NO-PROGRESS counts as one) still waits for a multiple past it.
  expect(nextNudgeMin(0, t)).toBe(20);
  const slow = { nudgeAfterMin: 15, nudgeEveryMin: 30 };
  const schedule = [nextNudgeMin(undefined, slow)];
  for (let i = 0; i < 3; i++) schedule.push(nextNudgeMin(schedule.at(-1), slow));
  expect(schedule).toEqual([15, 30, 60, 90]);
  // nudgeAfterMin past the first multiple: the repeats start at the multiple after it.
  expect(nextNudgeMin(25, { nudgeAfterMin: 25, nudgeEveryMin: 20 })).toBe(40);
});

test("an idle silent lane is nudged at 10, 20, 40, 60 and 80 minutes of silence, never in between", async () => {
  await deps(T0).registry.write(lane);
  paneStatus("idle");
  expect(await minutesWith("nudged", range(1, 85))).toEqual([10, 20, 40, 60, 80]);
  expect(sent(world)).toHaveLength(5);
});

for (const via of ["reply", "report row"] as const) {
  test(`a lane ${via} restarts the schedule: the next nudge comes 10 min after it`, async () => {
    const store = new SqliteLaneReports(storePath(state.dir));
    const tick = (min: number) => freshnessTick(deps(T0 + min * MIN), undefined, store);
    await deps(T0).registry.write(lane);
    paneStatus("idle");
    expect(kinds(await tick(10))).toEqual(["nudged"]);
    expect(kinds(await tick(20))).toEqual(["nudged"]);
    if (via === "reply") await deps(T0).registry.patch(lane.key, { lastReplyAt: T0 + 25 * MIN });
    else store.append({ lane: lane.key, generation: UNFENCED_GENERATION, kind: "progress", text: "still going", at: T0 + 25 * MIN });
    for (const min of [26, 34]) expect(await tick(min)).toEqual([]);
    const first = await tick(35);
    expect(kinds(first)).toEqual(["nudged"]);
    expect(first[0]?.detail).toStartWith("10 min silent");
    expect(await tick(44)).toEqual([]);
    expect(kinds(await tick(45))).toEqual(["nudged"]);
    expect(sent(world)).toHaveLength(4);
  });
}

test("IDLE-ESCALATE comes 30 min after the first nudge and then 60 min after that one, while the nudges go on", async () => {
  await deps(T0).registry.write(lane);
  paneStatus("idle");
  const at = async (min: number) => (await freshnessTick(deps(T0 + min * MIN))).map((a) => `${a.kind} ${a.detail}`);
  expect(await at(10)).toEqual([expect.stringMatching(/^nudged 10 min silent/)]);
  expect(await at(20)).toEqual([expect.stringMatching(/^nudged 20 min silent/)]);
  expect(await at(39)).toEqual([]);
  // The 40-min nudge goes out first; the escalation due at the same time follows on the next tick.
  expect(await at(40)).toEqual([expect.stringMatching(/^nudged 40 min silent/)]);
  expect(await at(41)).toEqual(["idle-escalate 41 min silent and idle despite repeated nudges (escalation 1); read its pane, steer it, or dori close quiet-lane"]);
  expect(await at(42)).toEqual([]);
  expect(await at(60)).toEqual([expect.stringMatching(/^nudged 60 min silent/)]);
  expect(await at(80)).toEqual([expect.stringMatching(/^nudged 80 min silent/)]);
  expect(await at(100)).toEqual([expect.stringMatching(/^nudged 100 min silent/)]);
  expect(await at(101)).toEqual([expect.stringMatching(/^idle-escalate 101 min silent .*\(escalation 2\)/)]);
  expect(await at(160)).toEqual([expect.stringMatching(/^nudged 160 min silent/)]);
  expect(await at(220)).toEqual([expect.stringMatching(/^nudged 220 min silent/)]);
  expect(await at(221)).toEqual([expect.stringMatching(/^idle-escalate .*\(escalation 3\)/)]);
  expect(sent(world)).toHaveLength(8);
});

for (const thread of ["chat:team/9", "none"] as const) {
  test(`a working silent lane (thread ${thread}) gets rpc-only nudges on the schedule and NO-PROGRESS at 10 and 40 min; idle later, the schedule goes on`, async () => {
    await deps(T0).registry.write({ ...lane, thread });
    paneStatus("working");
    expect(await timeline(range(1, 60))).toEqual(["10 no-progress", "10 nudged", "20 nudged", "40 nudged", "40 no-progress", "60 nudged"]);
    expect(sendOpts().map((o) => o?.rpcOnly)).toEqual([true, true, true, true]);
    // Idle in the same silence: the schedule and the escalation the working lane started go on (the next waits twice as long).
    paneStatus("idle");
    expect(await timeline(range(61, 101))).toEqual(["80 nudged", "100 nudged", "101 idle-escalate"]);
    expect(sendOpts().slice(4).map((o) => o?.rpcOnly)).toEqual([undefined, undefined]);
  });
}

test("a not-done lane, objected to and working again, gets NO-PROGRESS and an rpc-only nudge too", async () => {
  await deps(T0).registry.write({ ...lane, thread: "none", status: "not-done", objection: { at: new Date(T0).toISOString(), reasons: ["CI red"] } });
  paneStatus("working");
  expect(await timeline(range(1, 10))).toEqual(["10 no-progress", "10 nudged"]);
  expect(sendOpts().map((o) => o?.rpcOnly)).toEqual([true]);
});

test("nudgeWorking off sends a working lane nothing, and the lead still hears NO-PROGRESS at 10 and 40 min", async () => {
  await deps(T0).registry.write({ ...lane, thread: "none" });
  paneStatus("working");
  expect(await timeline(range(1, 60), { nudgeWorking: "off" })).toEqual(["10 no-progress", "40 no-progress"]);
  expect(sent(world)).toEqual([]);
});

test("a working lane's nudge its runner refuses is recorded as not sent with the reason, never wakes the lead, and waits for the next due minute", async () => {
  await deps(T0).registry.write({ ...lane, thread: "none" });
  paneStatus("working");
  world.sendDelivery = "failed";
  world.sendRefusal = "RUNNER_OUTDATED runner=local outdated: an rpc-only lane.send needs proto 16, the runner speaks 15";
  const at10 = await freshnessTick(deps(T0 + 10 * MIN));
  expect(at10.map(sweepActLine)).toEqual([
    "NO-PROGRESS quiet-lane 10 min without a thread update while working",
    `NUDGED quiet-lane 10 min silent while working, not sent: ${world.sendRefusal}`,
  ]);
  const policy = deps(T0).tunables.eventPolicy;
  expect(at10.map((a) => eventClass(sweepActLine(a), policy))).toEqual(["lead-urgent", "engine-only"]);
  expect(await timeline(range(11, 39))).toEqual(["20 nudged"]);
});

test("a released takeover counts the silence from the release: no nudge or IDLE-ESCALATE at once, the first nudge 10 min later", async () => {
  // Nudged and escalation-anchored before the owner took it over, then silent for an hour while taken over.
  await deps(T0).registry.write({ ...lane, lastNudgeAt: T0 + 10 * MIN, idleEscalations: 0, lastIdleEscalateAt: T0 + 10 * MIN, ownerTakeover: { since: new Date(T0 + 11 * MIN).toISOString(), lease: "lease-1" } });
  paneStatus("idle");
  for (const min of [20, 41, 60]) expect(await freshnessTick(deps(T0 + min * MIN))).toEqual([]);
  await deps(T0).registry.patch(lane.key, (current) => takeoverReleased(current, T0 + 61 * MIN));
  const acts: string[] = [];
  for (const min of range(61, 95)) for (const act of await freshnessTick(deps(T0 + min * MIN))) acts.push(`${min} ${act.kind}`);
  // The schedule restarts at the release: 10 and 20 min after it, and IDLE-ESCALATE 30 min after that first nudge.
  expect(acts).toEqual(["71 nudged", "81 nudged"]);
  expect(sent(world)).toHaveLength(2);
});

const decision = (patch: Partial<OwnerDecision> = {}): OwnerDecision => ({
  id: "d1", state: "open", source: "lane", lane: lane.key, blocking: true, channel: "decisions", openedAt: T0 + MIN,
  question: "which way", options: ["a", "b"], recommend: 1, reason: "r", ...patch,
} as OwnerDecision);

for (const [name, record, setup] of [
  ["a paused lane", { ...lane, status: "paused", history: [{ at: new Date(T0).toISOString(), status: "paused", note: "wait" }] }, () => {}],
  ["a web-manual lane", { ...lane, webManual: true }, () => {}],
  ["a lane the owner took over", { ...lane, ownerTakeover: { since: new Date(T0).toISOString(), lease: "lease-1" } }, () => {}],
  ["a done-claimed lane", { ...lane, status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "PR green", emitted: true, pulls: [] } }, () => {}],
  ["a lane waiting on its blocking owner question", lane, () => {
    updateDecisions(state.dir, () => ({ file: { nextSeq: 2, decisions: [decision()] }, result: undefined }));
  }],
] as const satisfies readonly (readonly [string, Lane, () => void])[]) {
  test(`${name} gets no nudge at 10, 20 or 40 min of silence`, async () => {
    await deps(T0).registry.write(record);
    paneStatus("idle");
    setup();
    for (const min of [10, 20, 40]) expect(await freshnessTick(deps(T0 + min * MIN))).toEqual([]);
    expect(sent(world)).toEqual([]);
  });
}
