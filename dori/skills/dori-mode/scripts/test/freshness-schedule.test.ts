import { afterEach, beforeEach, expect, test } from "bun:test";

import { type OwnerDecision, updateDecisions } from "../src/decision-store.ts";
import { freshnessTick, type SweepAct } from "../src/freshness.ts";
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
const deps = (ms: number) => depsFor(world, fakeClock(ms), state.dir);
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
const timeline = async (minutes: readonly number[]): Promise<string[]> => {
  const acts: string[] = [];
  for (const min of minutes) for (const act of await freshnessTick(deps(T0 + min * MIN))) acts.push(`${min} ${act.kind}`);
  return acts;
};

test("an idle silent lane is never typed into; the lead hears IDLE-ESCALATE at 30, 90 and 210 minutes of silence", async () => {
  await deps(T0).registry.write(lane);
  paneStatus("idle");
  const at = async (min: number) => (await freshnessTick(deps(T0 + min * MIN))).map((a) => `${a.kind} ${a.detail}`);
  for (const min of [10, 20, 29]) expect(await at(min)).toEqual([]);
  expect(await at(30)).toEqual(["idle-escalate 30 min silent and idle (escalation 1); read its pane, message it, or dori close quiet-lane --cancelled --reason TEXT"]);
  expect(await minutesWith("idle-escalate", range(31, 215))).toEqual([90, 210]);
  expect(sent(world)).toEqual([]);
});

for (const via of ["reply", "report row"] as const) {
  test(`a lane ${via} restarts the count: the next IDLE-ESCALATE is the first one again, 30 min after it`, async () => {
    const store = new SqliteLaneReports(storePath(state.dir));
    const tick = (min: number) => freshnessTick(deps(T0 + min * MIN), undefined, store);
    await deps(T0).registry.write(lane);
    paneStatus("idle");
    expect(kinds(await tick(30))).toEqual(["idle-escalate"]);
    if (via === "reply") await deps(T0).registry.patch(lane.key, { lastReplyAt: T0 + 35 * MIN });
    else store.append({ lane: lane.key, generation: UNFENCED_GENERATION, kind: "progress", text: "still going", at: T0 + 35 * MIN });
    for (const min of [36, 64]) expect(await tick(min)).toEqual([]);
    const again = await tick(65);
    expect(again.map((a) => a.detail)).toEqual([expect.stringMatching(/^30 min silent and idle \(escalation 1\)/)]);
    expect(sent(world)).toEqual([]);
  });
}

for (const thread of ["chat:team/9", "none"] as const) {
  test(`a working silent lane (thread ${thread}) gets nothing for an hour; idle later in the same silence, the lead hears at once`, async () => {
    await deps(T0).registry.write({ ...lane, thread });
    paneStatus("working");
    expect(await timeline(range(1, 60))).toEqual([]);
    // Idle in the same silence: the first IDLE-ESCALATE is due at once, the next one twice idleEscalateMin later.
    paneStatus("idle");
    expect(await timeline(range(61, 125))).toEqual(["61 idle-escalate", "121 idle-escalate"]);
    expect(sent(world)).toEqual([]);
  });
}

test("a not-done lane, objected to and working again, gets nothing while it works either", async () => {
  await deps(T0).registry.write({ ...lane, thread: "none", status: "not-done", objection: { at: new Date(T0).toISOString(), reasons: ["CI red"] } });
  paneStatus("working");
  expect(await timeline(range(1, 60))).toEqual([]);
  expect(sent(world)).toEqual([]);
});

test("a released takeover counts the silence from the release: no IDLE-ESCALATE at once, the first one 30 min later", async () => {
  // Escalated before the owner took it over, then silent for an hour while taken over.
  await deps(T0).registry.write({ ...lane, idleEscalations: 1, lastIdleEscalateAt: T0 + 30 * MIN, ownerTakeover: { since: new Date(T0 + 31 * MIN).toISOString(), lease: "lease-1" } });
  paneStatus("idle");
  for (const min of [40, 60]) expect(await freshnessTick(deps(T0 + min * MIN))).toEqual([]);
  await deps(T0).registry.patch(lane.key, (current) => takeoverReleased(current, T0 + 61 * MIN));
  expect(await timeline(range(61, 125))).toEqual(["91 idle-escalate"]);
  expect(sent(world)).toEqual([]);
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
  test(`${name} gets no IDLE-ESCALATE at 30, 90 or 210 min of silence`, async () => {
    await deps(T0).registry.write(record);
    paneStatus("idle");
    setup();
    for (const min of [30, 90, 210]) expect(await freshnessTick(deps(T0 + min * MIN))).toEqual([]);
    expect(sent(world)).toEqual([]);
  });
}
