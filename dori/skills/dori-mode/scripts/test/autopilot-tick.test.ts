import { expect, test } from "bun:test";

import type { CandidatesReport, Verdict } from "../src/autopilot.ts";
import type { UnfinishedAttempt } from "../src/autopilot.ts";
import { AUTOPILOT_KICK_MAX_MS, AUTOPILOT_KICK_QUIET_MS, AUTOPILOT_RENOTIFY_MS, AutopilotTick, contractLine } from "../src/autopilot-tick.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const AUTOPILOT_TICK_MS = 300_000;


const launch = (taskId: number): Verdict => ({ taskId, verdict: "LAUNCH", reasons: [] });
const hold = (taskId: number): Verdict => ({ taskId, verdict: "HOLD", reasons: ["no-slot"] });
const report = (verdicts: readonly Verdict[], slots: number | null = 1, paused = false): CandidatesReport =>
  ({ paused, slots, verdicts });

/** A tick over a settable clock and report; `lines` are the journaled events (an id already journaled is dropped, as the journal does), `judged` counts judgments. */
const harness = (initial: CandidatesReport | Error, tickMs = AUTOPILOT_TICK_MS, localState?: () => Promise<string>, executor?: { on: boolean; execute: (ids: readonly number[]) => Promise<readonly { taskId: number; kind: string }[]> }) => {
  let now = T0;
  let next: CandidatesReport | Error = initial;
  const lines: string[] = [];
  const logs: string[] = [];
  const ids = new Set<string>();
  let judged = 0;
  const tick = new AutopilotTick({
    tickMs: () => tickMs,
    judge: async () => { judged++; if (next instanceof Error) throw next; return next; },
    localState, executorOn: executor && (() => executor.on), execute: executor?.execute, enqueue: (id, line) => { if (!ids.has(id)) { ids.add(id); lines.push(line); } }, now: () => now, log: (line) => { logs.push(line); },
  });
  return {
    tick, lines, logs, judged: () => judged,
    clock: (ms: number) => { now = T0 + ms; },
    at: async (ms: number) => { now = T0 + ms; await tick.tick(); },
    set: (r: CandidatesReport | Error) => { next = r; },
  };
};

test("a LAUNCH set is announced once, a set with a new id again, and an unchanged set only after 30 minutes", async () => {
  const h = harness(report([launch(15), launch(12), hold(13)]));
  await h.at(0);
  expect(h.lines).toEqual(["AUTOPILOT_READY #12,#15 slots=1"]);
  await h.at(AUTOPILOT_TICK_MS);
  await h.at(2 * AUTOPILOT_TICK_MS);
  expect(h.lines).toHaveLength(1);
  h.set(report([launch(12), launch(15)], 2));
  await h.at(3 * AUTOPILOT_TICK_MS - 1);
  expect(h.lines).toHaveLength(1);
  h.set(report([launch(12), launch(15), launch(16)], 2));
  await h.at(3 * AUTOPILOT_TICK_MS);
  expect(h.lines.at(-1)).toBe("AUTOPILOT_READY #12,#15,#16 slots=2");
  const announced = 3 * AUTOPILOT_TICK_MS;
  for (let ms = announced + AUTOPILOT_TICK_MS; ms < announced + AUTOPILOT_RENOTIFY_MS; ms += AUTOPILOT_TICK_MS) await h.at(ms);
  expect(h.lines).toHaveLength(2);
  await h.at(announced + AUTOPILOT_RENOTIFY_MS);
  expect(h.lines.at(-1)).toBe("AUTOPILOT_READY #12,#15,#16 slots=2 again");
  await h.at(announced + AUTOPILOT_RENOTIFY_MS + AUTOPILOT_TICK_MS);
  expect(h.lines).toHaveLength(3);
});

test("a marked task refused for its contract is told once per reason set; other refusals and a pause tell nothing", async () => {
  const refuse = (taskId: number, ...reasons: Verdict["reasons"]): Verdict => ({ taskId, verdict: "REFUSE", reasons });
  const h = harness(report([refuse(12, "owner-ref-missing"), refuse(13, "not-flagged", "owner-ref-missing"), refuse(14, "already-attempted")], 1, true));
  await h.at(0);
  expect(h.lines).toEqual([]);
  h.set(report([refuse(12, "owner-ref-missing"), refuse(13, "not-flagged", "owner-ref-missing"), refuse(14, "already-attempted")]));
  await h.at(AUTOPILOT_TICK_MS);
  await h.at(2 * AUTOPILOT_TICK_MS);
  expect(h.lines).toEqual([
    "AUTOPILOT_CONTRACT_MISSING #12 owner-ref-missing: marked for autopilot but refused; add the owner's word as an owner:<ref> ref and the criteria, fill the task's \"## 기준 구현\" section (implementation, inputs, comparison) or add an oracle:none ref, or clear the mark",
  ]);
  h.set(report([refuse(12, "owner-ref-missing", "criteria-missing", "prerequisite-open")]));
  await h.at(3 * AUTOPILOT_TICK_MS);
  expect(h.lines.at(-1)).toStartWith("AUTOPILOT_CONTRACT_MISSING #12 owner-ref-missing, criteria-missing: ");
  expect(h.lines).toHaveLength(2);
});

test("a marked task refused for an empty oracle slot is told as a missing contract", async () => {
  const h = harness(report([{ taskId: 12, verdict: "REFUSE", reasons: ["oracle-missing"] }]));
  await h.at(0);
  expect(h.lines).toHaveLength(1);
  expect(h.lines[0]).toStartWith("AUTOPILOT_CONTRACT_MISSING #12 oracle-missing: ");
});

test("a blog task missing its experience record is told the 겪은 일 fix, not the 기준 구현 one", () => {
  const line = contractLine(12, ["experience-missing"]);
  expect(line).toStartWith("AUTOPILOT_CONTRACT_MISSING #12 experience-missing: ");
  expect(line).toContain('a "## 겪은 일" section');
  expect(line).not.toContain("기준 구현");
});

test("a held marked task whose launch would refuse a contract ref or a missing lead file is told on the first pass, once per finding set", async () => {
  const contracts = [{ taskId: 12, findings: ["ref-invalid"] }, { taskId: 13, findings: ["files-missing: /home/u/research/gone.md"] }];
  const h = harness({ ...report([hold(12), hold(13)]), contracts });
  await h.at(0);
  expect(h.lines).toHaveLength(2);
  expect(h.lines[0]).toStartWith("AUTOPILOT_CONTRACT_MISSING #12 ref-invalid: ");
  expect(h.lines[0]).toContain("with update_task");
  expect(h.lines[1]).toStartWith("AUTOPILOT_CONTRACT_MISSING #13 files-missing: /home/u/research/gone.md: ");
  expect(h.lines[1]).toContain("with update_task");
  await h.at(AUTOPILOT_TICK_MS);
  expect(h.lines).toHaveLength(2);
  h.set({ ...report([{ taskId: 12, verdict: "REFUSE", reasons: ["owner-ref-missing"] }, hold(13)]), contracts: [{ taskId: 12, findings: ["ref-conflict"] }, contracts[1]!] });
  await h.at(2 * AUTOPILOT_TICK_MS);
  expect(h.lines).toHaveLength(3);
  expect(h.lines[2]).toStartWith("AUTOPILOT_CONTRACT_MISSING #12 owner-ref-missing, ref-conflict: ");
  h.set({ ...report([hold(12)], 1, true), contracts: [{ taskId: 12, findings: ["repo-mismatch"] }] });
  await h.at(3 * AUTOPILOT_TICK_MS);
  expect(h.lines).toHaveLength(3);
});

test("a marked task refused owner-ref-unverified is told with each ref's why and how to point the ref at the owner's message", async () => {
  const why = "owner-ref-unverified: owner:toodo/99 (message 99 does not exist)";
  const h = harness({ ...report([{ taskId: 12, verdict: "REFUSE", reasons: ["owner-ref-unverified"] }]), contracts: [{ taskId: 12, findings: [why] }] });
  await h.at(0);
  expect(h.lines).toEqual([
    `AUTOPILOT_CONTRACT_MISSING #12 ${why}: marked for autopilot but refused; point the owner: ref at the owner's message with update_task, e.g. owner:toodo:channel/1/42 for the line \`INBOUND toodo:channel/1 42 owner ...\`, or clear the mark`,
  ]);
  h.set(report([{ taskId: 13, verdict: "REFUSE", reasons: ["owner-ref-unverified"] }]));
  await h.at(AUTOPILOT_TICK_MS);
  expect(h.lines[1]).toStartWith("AUTOPILOT_CONTRACT_MISSING #13 owner-ref-unverified: marked for autopilot but refused; point the owner: ref");
});

test("tasks held on quota are told once per hold episode, naming the spent accounts, and never while paused", async () => {
  const held = (taskId: number, reason: Verdict["reasons"][number]): Verdict => ({ taskId, verdict: "HOLD", reasons: [reason] });
  const over = (paused = false): CandidatesReport => ({ ...report([held(15, "quota-over-threshold"), held(12, "quota-over-threshold")], 1, paused), quotaOver: ["default", "account-2"], quotaRoom: [] });
  const h = harness(over(true));
  await h.at(0);
  expect(h.lines).toEqual([]);
  h.set(over());
  await h.at(AUTOPILOT_TICK_MS);
  await h.at(2 * AUTOPILOT_TICK_MS);
  expect(h.lines).toEqual(["AUTOPILOT_QUOTA_HOLD #12,#15 quota-over-threshold: every account is spent (default, account-2); launches resume on their own once an account has room - tell the owner"]);
  h.set(report([hold(12)]));
  await h.at(3 * AUTOPILOT_TICK_MS);
  h.set(over());
  await h.at(4 * AUTOPILOT_TICK_MS);
  expect(h.lines).toHaveLength(2);
  h.set({ ...report([held(12, "quota-unreadable")]), quotaSkipped: ["default: stale-read"] });
  await h.at(5 * AUTOPILOT_TICK_MS);
  expect(h.lines).toHaveLength(3);
  expect(h.lines[2]).toStartWith("AUTOPILOT_QUOTA_HOLD #12 quota-unreadable: no account has a usable quota read (default: stale-read);");
});

test("no LAUNCH journals nothing, and a set that comes back after an empty tick is news again", async () => {
  const h = harness(report([hold(12)]));
  await h.at(0);
  expect(h.lines).toEqual([]);
  h.set(report([launch(12)]));
  await h.at(AUTOPILOT_TICK_MS);
  h.set(report([]));
  await h.at(2 * AUTOPILOT_TICK_MS);
  h.set(report([launch(12)]));
  await h.at(3 * AUTOPILOT_TICK_MS);
  expect(h.lines).toEqual(["AUTOPILOT_READY #12 slots=1", "AUTOPILOT_READY #12 slots=1"]);
});

test("a pass before the tick is due judges nothing; a kick brings it forward once kicks are quiet for AUTOPILOT_KICK_QUIET_MS", async () => {
  const h = harness(report([]));
  await h.at(0);
  await h.at(60_000);
  expect(h.judged()).toBe(1);
  h.clock(60_000);
  h.tick.kick();
  await h.at(60_000);
  expect(h.judged()).toBe(1);
  await h.at(60_000 + AUTOPILOT_KICK_QUIET_MS - 1);
  expect(h.judged()).toBe(1);
  await h.at(60_000 + AUTOPILOT_KICK_QUIET_MS);
  expect(h.judged()).toBe(2);
  await h.at(60_000 + AUTOPILOT_KICK_QUIET_MS + 1_000);
  expect(h.judged()).toBe(2);
});

test("a five-task burst straddling a pass boundary yields one AUTOPILOT_READY with all five ids", async () => {
  const h = harness(report([]));
  await h.at(0);
  const ids: Verdict[] = [];
  for (let s = 1; s <= 5; s++) {
    ids.push(launch(s));
    h.set(report(ids, 5));
    h.clock(s * 1_000);
    h.tick.kick();
    await h.at(s * 1_000);
  }
  for (let ms = 6_000; ms <= 5_000 + AUTOPILOT_KICK_QUIET_MS + 5_000; ms += 1_000) await h.at(ms);
  expect(h.judged()).toBe(2);
  expect(h.lines).toEqual(["AUTOPILOT_READY #1,#2,#3,#4,#5 slots=5"]);
});

test("a continuous kick stream every 5 s is judged at most once per AUTOPILOT_KICK_MAX_MS", async () => {
  const h = harness(report([]));
  await h.at(0);
  const stepMs = 5_000;
  for (let ms = stepMs; ms < 5_000 + 2 * AUTOPILOT_KICK_MAX_MS; ms += stepMs) {
    h.clock(ms);
    h.tick.kick();
    await h.at(ms);
  }
  // First kick at 5 s judges at 65 s; the window restarts with the kick at 70 s, so 130 s is not reached.
  expect(h.judged()).toBe(2);
  h.clock(130_000);
  h.tick.kick();
  await h.at(130_000);
  expect(h.judged()).toBe(3);
});

test("a shrinking set or a slots change wakes no one, a new id announces, and the reminder names the current set", async () => {
  const h = harness(report([launch(1), launch(2), launch(3)], 3));
  await h.at(0);
  h.set(report([launch(2), launch(3)], 2));
  await h.at(AUTOPILOT_TICK_MS);
  h.set(report([launch(3)], 1));
  await h.at(2 * AUTOPILOT_TICK_MS);
  expect(h.lines).toEqual(["AUTOPILOT_READY #1,#2,#3 slots=3"]);
  await h.at(AUTOPILOT_RENOTIFY_MS);
  expect(h.lines.at(-1)).toBe("AUTOPILOT_READY #3 slots=1 again");
  h.set(report([launch(3), launch(4)], 1));
  await h.at(AUTOPILOT_RENOTIFY_MS + AUTOPILOT_TICK_MS);
  expect(h.lines.at(-1)).toBe("AUTOPILOT_READY #3,#4 slots=1");
  expect(h.lines).toHaveLength(3);
});

test("localState: the first value never kicks, a change kicks, and a throwing localState is logged once", async () => {
  let key: string | Error = "a";
  const h = harness(report([]), AUTOPILOT_TICK_MS, async () => { if (key instanceof Error) throw key; return key; });
  await h.at(0);
  await h.at(AUTOPILOT_KICK_QUIET_MS + 1_000);
  expect(h.judged()).toBe(1);
  key = "b";
  await h.at(20_000);
  expect(h.judged()).toBe(1);
  await h.at(20_000 + AUTOPILOT_KICK_QUIET_MS);
  expect(h.judged()).toBe(2);
  key = new Error("boom");
  await h.at(40_000);
  await h.at(50_000);
  expect(h.logs).toEqual(["AUTOPILOT_LOCAL_STATE_ERROR boom"]);
  expect(h.judged()).toBe(2);
  await h.at(20_000 + AUTOPILOT_KICK_QUIET_MS + AUTOPILOT_TICK_MS);
  expect(h.judged()).toBe(3);
});

test("an unreadable toodo is logged once and keeps the announced set", async () => {
  const h = harness(report([launch(12), hold(13)]));
  await h.at(0);
  h.set(new Error("toodo-server list_tasks answered HTTP 401"));
  await h.at(AUTOPILOT_TICK_MS);
  await h.at(2 * AUTOPILOT_TICK_MS);
  expect(h.logs).toEqual(["AUTOPILOT_TICK_ERROR toodo-server list_tasks answered HTTP 401"]);
  h.set(report([launch(12), hold(13)]));
  await h.at(3 * AUTOPILOT_TICK_MS);
  expect(h.logs.at(-1)).toBe("AUTOPILOT_TICK_OK");
  expect(h.lines).toEqual(["AUTOPILOT_READY #12 slots=1"]);
});

test("a pause judges but wakes no one, and lifting the pause announces the set", async () => {
  const paused = harness(report([launch(12)], 1, true));
  await paused.at(0);
  await paused.at(AUTOPILOT_RENOTIFY_MS);
  expect([paused.judged(), paused.lines]).toEqual([2, []]);
  paused.set(report([launch(12)]));
  await paused.at(AUTOPILOT_RENOTIFY_MS + AUTOPILOT_TICK_MS);
  expect(paused.lines).toEqual(["AUTOPILOT_READY #12 slots=1"]);
});

test("switch off: the lead is woken as before and execute is never called", async () => {
  const calls: (readonly number[])[] = [];
  const h = harness(report([launch(12), launch(15)]), AUTOPILOT_TICK_MS, undefined, { on: false, execute: async (ids) => { calls.push(ids); return []; } });
  await h.at(0);
  expect(h.lines).toEqual(["AUTOPILOT_READY #12,#15 slots=1"]);
  expect(calls).toEqual([]);
});

test("switch on: execute gets the LAUNCH ids, and only ids it left to the lead are announced", async () => {
  const calls: (readonly number[])[] = [];
  const h = harness(report([launch(15), launch(12), launch(16), launch(17), launch(18), launch(19), hold(13)]), AUTOPILOT_TICK_MS, undefined, {
    on: true,
    execute: async (ids) => {
      calls.push(ids);
      return [{ taskId: 12, kind: "launched" }, { taskId: 15, kind: "review" }, { taskId: 16, kind: "failed" }, { taskId: 18, kind: "error" }, { taskId: 19, kind: "interrupted" }];
    },
  });
  await h.at(0);
  expect(calls).toEqual([[12, 15, 16, 17, 18, 19]]);
  expect(h.lines).toEqual(["AUTOPILOT_READY #15,#17,#18 slots=1"]);
  h.set(report([launch(12)]));
  await h.at(AUTOPILOT_TICK_MS);
  expect(h.lines).toHaveLength(1);
});

test("switch on: a pause and an empty set still call execute with no ids, and a throwing execute is logged once and wakes the lead", async () => {
  const calls: (readonly number[])[] = [];
  let fail = false;
  const h = harness(report([launch(12)], 1, true), AUTOPILOT_TICK_MS, undefined, {
    on: true, execute: async (ids) => { calls.push(ids); if (fail) throw new Error("toodo down"); return []; },
  });
  await h.at(0);
  expect([calls, h.lines]).toEqual([[[]], []]);
  fail = true;
  h.set(report([launch(12)]));
  await h.at(AUTOPILOT_TICK_MS);
  await h.at(2 * AUTOPILOT_TICK_MS);
  expect(h.logs).toEqual(["AUTOPILOT_EXECUTOR_ERROR toodo down"]);
  expect(h.lines).toEqual(["AUTOPILOT_READY #12 slots=1"]);
});

test("resumeLanes runs on every due pass, even paused or with the executor off, and a throw is logged once", async () => {
  let resumed = 0;
  let fail = false;
  const logs: string[] = [];
  let now = T0;
  const tick = new AutopilotTick({
    tickMs: () => AUTOPILOT_TICK_MS, judge: async () => report([launch(12)], 1, true), enqueue: () => {}, now: () => now,
    executorOn: () => false, resumeLanes: async () => { resumed++; if (fail) throw new Error("toodo down"); },
    log: (line) => { logs.push(line); },
  });
  await tick.tick();
  now = T0 + 1_000;
  await tick.tick();
  expect(resumed).toBe(1);
  fail = true;
  now = T0 + AUTOPILOT_TICK_MS;
  await tick.tick();
  now = T0 + 2 * AUTOPILOT_TICK_MS;
  await tick.tick();
  expect(resumed).toBe(3);
  expect(logs).toEqual(["AUTOPILOT_RESUME_LANES_ERROR toodo down"]);
});

test("an unfinished task is journaled AUTOPILOT_TASK_UNFINISHED once per lane, even paused, and a throwing unfinished dep is logged once and judging goes on", async () => {
  const failed: UnfinishedAttempt = { taskId: 12, laneKey: "ap-12-1", attempt: 1, outcome: "failed", mark: "blocked", status: "planned" };
  const done: UnfinishedAttempt = { taskId: 13, laneKey: "ap-13-2", attempt: 2, outcome: "done", mark: undefined, status: "in_review" };
  let next: readonly UnfinishedAttempt[] | Error = [failed, done];
  const journal = new Map<string, string>();
  const logs: string[] = [];
  let judged = 0;
  let now = T0;
  const tick = new AutopilotTick({
    tickMs: () => AUTOPILOT_TICK_MS, judge: async () => { judged++; return report([], 1, true); }, now: () => now,
    enqueue: (id, line) => { if (!journal.has(id)) journal.set(id, line); }, log: (line) => { logs.push(line); },
    unfinished: async () => { if (next instanceof Error) throw next; return next; },
  });
  await tick.tick();
  expect([...journal]).toEqual([
    ["autopilot-unfinished:ap-12-1", "AUTOPILOT_TASK_UNFINISHED #12 lane=ap-12-1 attempt=1 outcome=failed toodo=blocked status=planned: tell the owner what failed and leave the task to them; re-arm only on the owner's word (dori autopilot rearm 12), or conclude it (conclude_task) if the owner drops it"],
    ["autopilot-unfinished:ap-13-2", "AUTOPILOT_TASK_UNFINISHED #13 lane=ap-13-2 attempt=2 outcome=done toodo=none status=in_review: complete toodo task #13 with the PR and merge SHA (complete_task), or tell the owner why it stays open"],
  ]);
  next = new Error("toodo down");
  now = T0 + AUTOPILOT_TICK_MS;
  await tick.tick();
  now = T0 + 2 * AUTOPILOT_TICK_MS;
  await tick.tick();
  expect(judged).toBe(3);
  expect(logs).toEqual(["AUTOPILOT_UNFINISHED_ERROR toodo down"]);
});

test("the tick period is the configured tickMs", async () => {
  const h = harness(report([]), 60_000);
  await h.at(0);
  await h.at(59_999);
  expect(h.judged()).toBe(1);
  await h.at(60_000);
  expect(h.judged()).toBe(2);
});
