import { afterEach, expect, test } from "bun:test";

import { OUTCOME_KEEP_MS } from "../src/lane-outcomes.ts";
import type { Lane } from "../src/registry.ts";
import { Supervisor } from "../src/supervise.ts";
import { depsFor, fakeClock, newWorld, readJournal, withState, writeJournal } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const MIN = 60_000;
const T0 = 1_800_000_000_000;

const fixture = () => {
  const state = withState();
  cleanups.push(state.done);
  const clock = fakeClock(T0);
  const deps = depsFor(newWorld(), clock, state.dir);
  return { state, clock, deps, records: () => readJournal(state.dir).outcomes ?? [], lines: () => (readJournal(state.dir).events as { line: string }[]).map(({ line }) => line) };
};

const lane = (key: string, extra: Partial<Lane> = {}): Lane => ({
  key, title: key, thread: "none", pane: undefined, brief: "/tmp/brief.md", done: "merged acme/app#1", openedAt: new Date(T0).toISOString(), ...extra,
} as Lane);

const CLAIM = "LANE_DONE_CLAIMED alpha w:p1 merged acme/app#1";
const VERIFIED = "LANE_DONE_VERIFIED alpha w:p1 merged acme/app#1 | verified: pr=#1 head=abc1234 checks=green conflict=no sig=ok";
const MERGE = "CI_MERGED acme/app#1 lane=alpha head=abc1234 merge=def5678";
const CLOSE = "LANE_CLOSED alpha closed seen-claim toodo=done Done: merged acme/app#1";

for (const claim of [CLAIM, VERIFIED]) {
  test(`${claim.split(" ")[0]}: the merge of its head and its finished close join the claim's record and wake no one`, () => {
    const f = fixture();
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("claim:alpha", claim);
    supervisor.enqueue("merged:1", MERGE);
    supervisor.enqueue("closed:alpha", CLOSE);
    supervisor.enqueue("autopilot:alpha", "AUTOPILOT_LANE_DONE #7 lane=alpha attempt=1 toodo=done: toodo task #7 completed and read back by the supervisor");
    expect(f.records()).toHaveLength(1);
    expect(f.records()[0]).toMatchObject({ lane: "alpha", quiet: ["merged:1", "closed:alpha", "autopilot:alpha"] });
  });
}

test("a merge at another head, and a close with work left for the lead, are not quiet", () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("claim:alpha", CLAIM);
  supervisor.enqueue("merged:1", MERGE);
  supervisor.enqueue("merged:2", "CI_MERGED acme/app#2 lane=alpha head=fff9999 merge=eee5678");
  supervisor.enqueue("closed:alpha", "LANE_CLOSED alpha closed seen-claim toodo=failed Done: merged acme/app#1");
  expect(f.records()[0].quiet).toEqual(["merged:1"]);
});

test("a finished lane is never asked about again, however long the lead says nothing", async () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("claim:alpha", CLAIM);
  supervisor.enqueue("merged:1", MERGE);
  supervisor.enqueue("closed:alpha", CLOSE);
  for (let pass = 0; pass < 36; pass++) {
    f.clock.at += 5 * MIN;
    await supervisor.journalTick();
    supervisor.resolveTick();
  }
  expect(f.lines()).toEqual([CLAIM, MERGE, CLOSE]);
});

test("LANE_NOT_DONE drops a claim's record, so the merge after it wakes the lead; a record a merge joined stays", () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("claim:alpha", CLAIM);
  supervisor.enqueue("rejected:alpha", "LANE_NOT_DONE alpha w:p1 checks failed");
  expect(f.records()).toEqual([]);
  supervisor.enqueue("merged:1", MERGE);
  expect(f.records()[0].quiet).toBeUndefined();
  supervisor.enqueue("rejected:again", "LANE_NOT_DONE alpha w:p1 checks failed");
  expect(f.records()).toHaveLength(1);
});

test("an objection in the registry drops the claim's record at the next tick; an older one does not", async () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  const objection = (at: number) => ({ at: new Date(at).toISOString(), reasons: ["not yet"] });
  await f.deps.registry.write(lane("alpha", { objection: objection(T0 - MIN) }));
  supervisor.enqueue("claim:alpha", CLAIM);
  await supervisor.journalTick();
  expect(f.records()).toHaveLength(1);
  await f.deps.registry.patch("alpha", { objection: objection(T0 + MIN) });
  await supervisor.journalTick();
  expect(f.records()).toEqual([]);
});

test("a machine lane's claim and other lines open no record", () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("auto:alpha", "LANE_AUTO_CLAIMED alpha w:p1 merged acme/app#1");
  supervisor.enqueue("bad:key", "LANE_CLOSED ../alpha closed");
  supervisor.enqueue("autopilot:alpha", "AUTOPILOT_LANE_DONE #7 lane=alpha attempt=1: complete toodo task #7");
  expect(f.records()).toEqual([]);
});

test("a record is kept until OUTCOME_KEEP_MS after its last event, also one an older dori wrote", async () => {
  const f = fixture();
  writeJournal(f.state.dir, { events: [], outcomes: [{ lane: "old", since: T0 - OUTCOME_KEEP_MS + 2 * MIN, line: "LANE_CLOSED old closed", events: ["closed:old"], reminders: 3, remindedAt: T0, final: true }] });
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("claim:alpha", CLAIM);
  f.clock.at += MIN;
  supervisor.enqueue("merged:1", MERGE);
  await supervisor.journalTick();
  expect(f.records().map((r: { lane: string }) => r.lane)).toEqual(["old", "alpha"]);
  f.clock.at += MIN;
  await supervisor.journalTick();
  expect(f.records().map((r: { lane: string }) => r.lane)).toEqual(["alpha"]);
  f.clock.at = T0 + OUTCOME_KEEP_MS;
  await supervisor.journalTick();
  expect(f.records()).toHaveLength(1);
  f.clock.at += MIN;
  await supervisor.journalTick();
  expect(f.records()).toEqual([]);
});
