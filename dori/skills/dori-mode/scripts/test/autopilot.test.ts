import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AUTO_RETRY_LIMIT, autopilotLocalStateKey, candidatesJson, DEFAULT_AUTOPILOT, formatCandidates, type JudgeContext, judge, judgeAll, ledgerRows, ledgerState,
  markFollowedUp, markLaneToodo, markOwnerEnd, ownerMessageWhy, ownerRefTarget, parseAutopilotConfig, releaseAttempt, reservedTaskOf, singleHost, taskFingerprint, settleLaneOutcome, type ToodoTask, unfinishedAttempts, waitedTaskIds,
} from "../src/autopilot.ts";
import { SqliteOperations, type Operation, type OperationState } from "../src/operations.ts";
import type { Wait } from "../src/waits.ts";
import { storePath } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const HOUR = 3_600_000;
const WS = 7;

let dir: string;
let store: SqliteOperations;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dori-autopilot-"));
  store = new SqliteOperations(storePath(dir));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

/** A planned task marked for autopilot with an owner ref and one criterion: it launches unless a case changes it. */
const task = (id: number, over: Partial<ToodoTask> = {}): ToodoTask => ({
  id, workspaceId: WS, title: `task ${id}`, description: `do ${id}`, status: "planned", resolution: null, dependsOn: [],
  refs: ["owner:discord:c/m"], criteria: [{ id: 11, text: "tests pass", kind: "manual" }], wait: null, autopilot: true, dueDate: null, pausedAt: null, waitSetAt: null, ...over,
});
const merged = (id: number, over: Partial<ToodoTask> = {}): ToodoTask => task(id, { status: "done", resolution: "merged", ...over });

const ctx = (tasks: readonly ToodoTask[], over: Partial<JudgeContext> = {}): JudgeContext => ({
  tasks: new Map(tasks.map((t) => [t.id, t])), ledger: [], openLanes: new Set(), laneTasks: new Map(), quota: { readable: true, accounts: [{ name: "default", maxUsedPct: 10 }] },
  hosts: singleHost({ ok: true }), config: DEFAULT_AUTOPILOT, blockingDecisionTasks: new Set(), ownerRefFailures: new Map(), ...over,
});

const attempt = (taskId: number, n: number, state: OperationState, laneKey = `lane-${taskId}-${n}`): Operation => ({
  id: `toodo:${taskId}/autopilot-launch/${n}`, lane: `toodo:${taskId}`, action: "autopilot-launch", target: String(n), state,
  detail: state, data: JSON.stringify({ laneKey }), attempts: 1, at: T0, updatedAt: T0,
});

const outcome = (c: JudgeContext, taskId: number) => {
  const v = judge({ ...c, taskId });
  return [v.verdict, v.reasons];
};

// Flag, owner ref, criteria

test("a marked planned task with an owner ref, a criterion and a merged or completed prerequisite launches", () => {
  const t = task(13, { dependsOn: [5] });
  expect(outcome(ctx([merged(5), t]), 13)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([merged(5, { resolution: "completed" }), t]), 13)).toEqual(["LAUNCH", []]);
});

test("ownerRefTarget reads the Toodo chat forms; other toodo values are invalid and other owners cannot be checked", () => {
  expect(ownerRefTarget("owner:toodo:channel/1/42")).toEqual({ kind: "message", message: 42, channel: 1 });
  expect(ownerRefTarget("owner:toodo:thread/5/7")).toEqual({ kind: "message", message: 7, thread: 5 });
  expect(ownerRefTarget("owner:toodo/42")).toEqual({ kind: "message", message: 42 });
  expect(ownerRefTarget("owner:toodo:42")).toEqual({ kind: "message", message: 42 });
  expect(ownerRefTarget("owner:toodo:thread/5")).toEqual({ kind: "thread", thread: 5 });
  for (const ref of ["owner:toodo", "owner:toodo:channel/1", "owner:toodo:thread/0", "owner:toodo/abc", "owner:toodo:channel/1/2/3", "owner:toodo:99999999999999999999"]) {
    expect(ownerRefTarget(ref)).toEqual({ kind: "invalid" });
  }
  for (const ref of ["owner:discord:1/2", "owner:toodoist/1", "lane:toodo/1", "owner:"]) expect(ownerRefTarget(ref)).toBeUndefined();
});

test("ownerMessageWhy accepts only the owner's message in the named channel or thread", () => {
  const msg = { id: 7, channelId: 1, threadId: 5, author: "user" };
  expect(ownerMessageWhy({ kind: "message", message: 7, thread: 5 }, msg)).toBeUndefined();
  expect(ownerMessageWhy({ kind: "message", message: 7, channel: 1 }, msg)).toBeUndefined();
  expect(ownerMessageWhy({ kind: "message", message: 99 }, null)).toBe("message 99 does not exist");
  expect(ownerMessageWhy({ kind: "message", message: 7 }, { ...msg, author: "agent" })).toBe("message 7 is from the agent, not the owner");
  expect(ownerMessageWhy({ kind: "message", message: 7, channel: 2 }, msg)).toBe("message 7 is not in channel 2");
  expect(ownerMessageWhy({ kind: "message", message: 7, thread: 6 }, msg)).toBe("message 7 is not in thread 6");
});

test("a task whose owner refs all fail their check refuses owner-ref-unverified; one good or uncheckable ref is enough", () => {
  const bad = "owner:toodo:channel/1/99";
  const failures = new Map([[bad, "message 99 does not exist"], ["owner:toodo:thread/5", "thread 5 has no owner message"]]);
  expect(outcome(ctx([task(12, { refs: [bad] })], { ownerRefFailures: failures }), 12)).toEqual(["REFUSE", ["owner-ref-unverified"]]);
  expect(outcome(ctx([task(12, { refs: [bad, "owner:toodo:thread/5"] })], { ownerRefFailures: failures }), 12)).toEqual(["REFUSE", ["owner-ref-unverified"]]);
  expect(outcome(ctx([task(12, { refs: [bad, "owner:toodo:channel/1/42"] })], { ownerRefFailures: failures }), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12, { refs: [bad, "owner:discord:1/2"] })], { ownerRefFailures: failures }), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12, { refs: ["owner:discord:1/2"] })], { ownerRefFailures: failures }), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12, { refs: [] })], { ownerRefFailures: failures }), 12)).toEqual(["REFUSE", ["owner-ref-missing"]]);
});

test("formatCandidates and candidatesJson carry a task's contract findings, the owner ref's why among them", () => {
  const report = {
    paused: false, slots: 1, verdicts: [{ taskId: 12, verdict: "REFUSE" as const, reasons: ["owner-ref-unverified" as const] }],
    contracts: [{ taskId: 12, findings: ["owner-ref-unverified: owner:toodo/99 (message 99 does not exist)"] }],
  };
  expect(formatCandidates(report)[1]).toBe("AUTOPILOT_CANDIDATE #12 REFUSE owner-ref-unverified - owner-ref-unverified: owner:toodo/99 (message 99 does not exist)");
  expect(candidatesJson(report).candidates).toEqual([{ taskId: 12, verdict: "REFUSE", reasons: ["owner-ref-unverified"], findings: report.contracts[0]!.findings }]);
});

test("a task not marked for autopilot refuses not-flagged", () => {
  expect(outcome(ctx([task(12, { autopilot: false })]), 12)).toEqual(["REFUSE", ["not-flagged"]]);
});

test("a marked task without an owner: ref refuses owner-ref-missing; other refs or a bare prefix do not count", () => {
  expect(outcome(ctx([task(12, { refs: [] })]), 12)).toEqual(["REFUSE", ["owner-ref-missing"]]);
  expect(outcome(ctx([task(12, { refs: ["discord:c/m", "lane:x", "owner:"] })]), 12)).toEqual(["REFUSE", ["owner-ref-missing"]]);
  expect(outcome(ctx([task(12, { refs: ["lane:x", "owner:discord:c/m"] })]), 12)).toEqual(["LAUNCH", []]);
});

test("a marked task without criteria refuses criteria-missing", () => {
  expect(outcome(ctx([task(12, { criteria: [] })]), 12)).toEqual(["REFUSE", ["criteria-missing"]]);
});

test("a marked task asking to regenerate an output refuses oracle-missing until its oracle slot is filled", () => {
  const description = "Regenerate the monthly report.";
  expect(outcome(ctx([task(12, { description })]), 12)).toEqual(["REFUSE", ["oracle-missing"]]);
  const filled = `${description}\n\n## 기준 구현\n- 구현: src/report/build.ts#buildReport\n- 입력: data/input.csv\n- 대조: diff against the previous output`;
  expect(outcome(ctx([task(12, { description: filled })]), 12)).toEqual(["LAUNCH", []]);
});

test("a marked blog-post task refuses experience-missing until a linked experience section is added", () => {
  expect(outcome(ctx([task(12, { title: "블로그 글: 배포 회고" })]), 12)).toEqual(["REFUSE", ["experience-missing"]]);
  const description = "## 겪은 일\n- 배포가 멈춘 날의 기록: notes/history/2026-11-24.md:24";
  expect(outcome(ctx([task(12, { title: "블로그 글: 배포 회고", description })]), 12)).toEqual(["LAUNCH", []]);
});

// Dependencies

test("an unfinished prerequisite refuses prerequisite-open, whatever its status", () => {
  for (const status of ["planned", "in_progress", "in_review"] as const) {
    expect(outcome(ctx([task(5, { status }), task(13, { dependsOn: [5] })]), 13)).toEqual(["REFUSE", ["prerequisite-open"]]);
  }
});

test("an open prerequisite sharing the task's owner: ref is flagged as a sibling chain without changing the verdict", () => {
  const sibling = task(5);
  const chained = task(13, { dependsOn: [5] });
  const v = judge({ ...ctx([sibling, chained]), taskId: 13 });
  expect([v.verdict, v.reasons, v.siblingChain]).toEqual(["REFUSE", ["prerequisite-open"], [5]]);
  const other = judge({ ...ctx([task(5, { refs: ["owner:discord:c/other"] }), chained]), taskId: 13 });
  expect([other.verdict, other.reasons, other.siblingChain]).toEqual(["REFUSE", ["prerequisite-open"], undefined]);
  expect(judge({ ...ctx([merged(5), chained]), taskId: 13 }).siblingChain).toBeUndefined();
  expect(formatCandidates({ paused: false, slots: 1, verdicts: [v] })[1]).toContain("sibling-chain: #5");
  expect(candidatesJson({ paused: false, slots: 1, verdicts: [v] }).candidates[0]?.siblingChain).toEqual([5]);
});

test("a missing prerequisite refuses prerequisite-missing; a not_adopted one counts as done", () => {
  const t = task(13, { dependsOn: [5] });
  expect(outcome(ctx([t]), 13)).toEqual(["REFUSE", ["prerequisite-missing"]]);
  expect(outcome(ctx([t, merged(5, { resolution: "not_adopted" })]), 13)).toEqual(["LAUNCH", []]);
});

test("a prerequisite in another workspace refuses cross-workspace-prerequisite", () => {
  expect(outcome(ctx([merged(5, { workspaceId: 8 }), task(13, { dependsOn: [5] })]), 13)).toEqual(["REFUSE", ["cross-workspace-prerequisite"]]);
});

test("a task in any workspace is judged: no workspace allow list", () => {
  expect(outcome(ctx([task(12, { workspaceId: 99 })]), 12)).toEqual(["LAUNCH", []]);
});

// Status, ledger, quota, host

test("a missing task refuses task-missing; a task neither planned nor waiting refuses not-planned", () => {
  expect(outcome(ctx([]), 12)).toEqual(["REFUSE", ["task-missing"]]);
  expect(outcome(ctx([task(12, { status: "in_review" })]), 12)).toEqual(["REFUSE", ["not-planned"]]);
});

test("a waiting task holds waiting; with a live lane ref also lane-live", () => {
  const wait = { until: T0 / 1000 + 3600, status: "in_progress" };
  expect(outcome(ctx([task(12, { wait })]), 12)).toEqual(["HOLD", ["waiting"]]);
  expect(outcome(ctx([task(12, { wait, refs: ["owner:discord:c/m", "lane:fix-12"] })], { openLanes: new Set(["fix-12"]) }), 12))
    .toEqual(["HOLD", ["waiting", "lane-live"]]);
});

test("a lane: ref holds lane-live only while that open lane works on this task or names none", () => {
  const refs = ["owner:discord:c/m", "lane:ap-11-1"];
  const open = new Set(["ap-11-1"]);
  // Another task's autopilot lane, known by its reservation or by the registry's task.
  expect(outcome(ctx([task(12, { refs })], { openLanes: open, ledger: [attempt(11, 1, "verified", "ap-11-1")] }), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12, { refs })], { openLanes: open, laneTasks: new Map([["ap-11-1", 11]]) }), 12)).toEqual(["LAUNCH", []]);
  // The task's own lane, and an open lane that names no task, still hold.
  expect(outcome(ctx([task(12, { refs })], { openLanes: open, laneTasks: new Map([["ap-11-1", 12]]) }), 12)).toEqual(["HOLD", ["lane-live"]]);
  expect(outcome(ctx([task(12, { refs })], { openLanes: open }), 12)).toEqual(["HOLD", ["lane-live"]]);
  // A closed lane holds nothing.
  expect(outcome(ctx([task(12, { refs })], { laneTasks: new Map([["ap-11-1", 12]]) }), 12)).toEqual(["LAUNCH", []]);
});

test("any earlier attempt refuses already-attempted: no automatic retry", () => {
  for (const state of ["failed", "verified"] as const) {
    expect(outcome(ctx([task(12)], { ledger: [attempt(12, 1, state)] }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
  }
});

test("a live attempt holds lane-live instead; an ambiguous row refuses ledger-ambiguous", () => {
  const live = [attempt(12, 1, "verified", "lane-12")];
  expect(outcome(ctx([task(12)], { ledger: live, openLanes: new Set(["lane-12"]) }), 12)).toEqual(["HOLD", ["lane-live"]]);
  expect(outcome(ctx([task(12)], { ledger: [attempt(12, 1, "attempted")] }), 12)).toEqual(["HOLD", ["lane-live"]]);
  expect(ledgerState(live, 12, new Set(["lane-12"]))).toEqual({ attempts: 1, last: 1, through: 0, ambiguous: false, live: true });
  expect(outcome(ctx([task(12)], { ledger: [attempt(12, 1, "ambiguous")] }), 12)).toEqual(["REFUSE", ["already-attempted", "ledger-ambiguous"]]);
});

const rearmed = (taskId: number, through: number): Operation => ({
  id: `toodo:${taskId}/autopilot-rearm/${through}`, lane: `toodo:${taskId}`, action: "autopilot-rearm", target: String(through), state: "verified",
  detail: "re-armed", data: "{}", attempts: 0, at: T0, updatedAt: T0,
});

test("a re-arm forgives the attempts it covers: the task judges afresh and its next attempt is n+1", () => {
  for (const state of ["failed", "verified", "ambiguous"] as const) {
    const ledger = [attempt(12, 1, state), rearmed(12, 1)];
    expect(outcome(ctx([task(12)], { ledger }), 12)).toEqual(["LAUNCH", []]);
    expect(ledgerState(ledger, 12, new Set())).toEqual({ attempts: 0, last: 1, through: 1, ambiguous: false, live: false });
  }
  const wait = { until: Date.parse("2026-11-26T00:00:00Z") / 1000, status: "planned" };
  expect(outcome(ctx([task(12, { wait })], { ledger: [attempt(12, 1, "failed"), rearmed(12, 1)] }), 12)).toEqual(["HOLD", ["waiting"]]);
  // An attempt after the re-arm counts again; another task's re-arm forgives nothing here.
  expect(outcome(ctx([task(12)], { ledger: [attempt(12, 1, "failed"), rearmed(12, 1), attempt(12, 2, "failed")] }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
  expect(outcome(ctx([task(12)], { ledger: [attempt(12, 1, "failed"), rearmed(13, 1)] }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
  // A covered attempt whose lane is still open holds.
  expect(outcome(ctx([task(12)], { ledger: [attempt(12, 1, "verified", "lane-12"), rearmed(12, 1)], openLanes: new Set(["lane-12"]) }), 12)).toEqual(["HOLD", ["lane-live"]]);
});

// The owner's word through Toodo: the attempt ran at T0; a pause after it holds, and a wait set after the pause releases
// the attempt once it ends.
const SEC = T0 / 1000;
const UNTIL = { until: SEC + 7 * 24 * 3600, status: "planned" };

test("a task paused after its attempt with no wait holds paused, not already-attempted, and never launches", () => {
  const ledger = [attempt(12, 1, "failed")];
  expect(outcome(ctx([task(12, { pausedAt: SEC + 3600 })], { ledger }), 12)).toEqual(["HOLD", ["paused"]]);
  // A wait set before the pause (e.g. before the attempt) is not the owner's word on this attempt.
  expect(outcome(ctx([task(12, { pausedAt: SEC + 3600, waitSetAt: SEC - 3600 })], { ledger }), 12)).toEqual(["HOLD", ["paused"]]);
  expect(ledgerState(ledger, 12, new Set(), task(12, { pausedAt: SEC + 3600 }))).toEqual({ attempts: 1, last: 1, through: 0, ambiguous: false, live: false, signal: "paused" });
});

test("a pause and then a wait hold waiting while it runs; once it ends the task launches as attempt n+1 without a re-arm", () => {
  const ledger = [attempt(12, 1, "verified")];
  const paused = { pausedAt: SEC + 3600, waitSetAt: SEC + 3600 };
  expect(outcome(ctx([task(12, { ...paused, wait: UNTIL })], { ledger }), 12)).toEqual(["HOLD", ["waiting"]]);
  expect(outcome(ctx([task(12, paused)], { ledger }), 12)).toEqual(["LAUNCH", []]);
  expect(ledgerState(ledger, 12, new Set(), task(12, paused))).toEqual({ attempts: 0, last: 1, through: 1, ambiguous: false, live: false, signal: "released" });
  // The wait may also come later than the pause.
  expect(outcome(ctx([task(12, { pausedAt: SEC + 3600, waitSetAt: SEC + 7200 })], { ledger }), 12)).toEqual(["LAUNCH", []]);
  // Attempt n+1 counts again: once it ran (after the pause), it refuses as any other attempt.
  const second = { ...attempt(12, 2, "failed"), at: T0 + 2 * HOUR };
  expect(outcome(ctx([task(12, paused)], { ledger: [...ledger, second] }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
});

test("a resume the owner asked for after the attempt launches attempt n+1 once, past the retry limit, and other holds still apply", () => {
  const ledger = [1, 2, 3].map((n) => attempt(12, n, n === 3 ? "ambiguous" : "failed"));
  const asked = { pausedAt: SEC + 3600, resumeRequestedAt: SEC + 7200 };
  expect(outcome(ctx([task(12, asked)], { ledger }), 12)).toEqual(["LAUNCH", []]);
  expect(ledgerState(ledger, 12, new Set(), task(12, asked))).toEqual({ attempts: 0, last: 3, through: 3, ambiguous: false, live: false, signal: "released" });
  // The launch it asked for counts again, though the task still carries the request.
  const next = { ...attempt(12, 4, "failed"), at: T0 + 3 * HOUR };
  expect(outcome(ctx([task(12, asked)], { ledger: [...ledger, next] }), 12)).toEqual(["REFUSE", ["already-attempted", "ledger-ambiguous"]]);
  expect(outcome(ctx([task(12, asked)], { ledger: [attempt(12, 1, "attempted")] }), 12)).toEqual(["HOLD", ["lane-live"]]);
  expect(outcome(ctx([task(12, { ...asked, dependsOn: [11] }), task(11)], { ledger }), 12)).toEqual(["REFUSE", ["prerequisite-open"]]);
  expect(outcome(ctx([task(12, { ...asked, autopilot: false })], { ledger }), 12)).toEqual(["REFUSE", ["not-flagged"]]);
});

test("a task paused before autopilot ever ran it holds paused until Resume, a wait that ends, or a new mark or re-arm", () => {
  const paused = { autopilotAt: SEC, pausedAt: SEC + 60 };
  expect(outcome(ctx([task(12, paused)]), 12)).toEqual(["HOLD", ["paused"]]);
  expect(outcome(ctx([task(12, { ...paused, resumeRequestedAt: SEC + 120 })]), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12, { ...paused, waitSetAt: SEC + 90, wait: UNTIL })]), 12)).toEqual(["HOLD", ["waiting"]]);
  expect(outcome(ctx([task(12, { ...paused, waitSetAt: SEC + 90 })]), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12, { ...paused, autopilotAt: SEC + 120 })]), 12)).toEqual(["LAUNCH", []]);
  // A re-arm covers the attempt before it; a pause holds only when it came after the re-arm.
  const ledger = [attempt(12, 1, "failed"), { ...rearmed(12, 1), at: T0 + 120_000 }];
  expect(outcome(ctx([task(12, paused)], { ledger }), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12, { ...paused, pausedAt: SEC + 180 })], { ledger }), 12)).toEqual(["HOLD", ["paused"]]);
});

test("a pause that only waited for a prerequisite does not hold a task autopilot never ran", () => {
  const added = {
    autopilotAt: SEC, pausedAt: SEC + 60, pausedReason: "Waiting on #5 task 5 (in_progress)", dependsOn: [5],
    notes: [{ kind: "blocker", body: "Paused: waiting on #5 task 5 (in_progress)" }],
  };
  expect(outcome(ctx([task(12, added), task(5)]), 12)).toEqual(["REFUSE", ["prerequisite-open"]]);
  expect(outcome(ctx([task(12, added), merged(5)]), 12)).toEqual(["LAUNCH", []]);
  // A person's reason that reads alike has no such blocker note.
  expect(outcome(ctx([task(12, { ...added, notes: [] }), merged(5)]), 12)).toEqual(["HOLD", ["paused"]]);
  // The executor's own pause of an attempt it released; a later pause by the owner still holds.
  const released = attempt(12, 1, "failed", "ap-12-1");
  const ledger = [{ ...released, data: releaseAttempt(released) }];
  const stopped = { ...added, notes: [], pausedReason: "Autopilot ap-12-1 did not start: prerequisite-open:5" };
  expect(outcome(ctx([task(12, stopped), merged(5)], { ledger }), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12, { ...stopped, pausedReason: "not now" }), merged(5)], { ledger }), 12)).toEqual(["HOLD", ["paused"]]);
});

test("without a pause after the attempt, a failed attempt still refuses already-attempted", () => {
  const ledger = [attempt(12, 1, "failed")];
  // Paused and waited before the attempt ran: the owner said nothing about it since.
  expect(outcome(ctx([task(12, { pausedAt: SEC - 7200, waitSetAt: SEC - 7200 })], { ledger }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
  // A wait with no pause (a planned task) is not the owner sending the attempt back.
  expect(outcome(ctx([task(12, { waitSetAt: SEC + 3600 })], { ledger }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
  // A live attempt holds lane-live whatever the task shows.
  expect(outcome(ctx([task(12, { pausedAt: SEC + 3600 })], { ledger: [attempt(12, 1, "attempted")] }), 12)).toEqual(["HOLD", ["lane-live"]]);
});

// A cancelled lane's attempt settles failed and the supervisor pauses its task (pausedAt after the attempt); the row keeps
// the task's fingerprint as reserved.
const reservedAs = (of: ToodoTask, n: number, state: OperationState): Operation => ({
  ...attempt(of.id, n, state), data: JSON.stringify({ laneKey: `ap-${of.id}-${n}`, fingerprint: taskFingerprint(of) }),
});
const supervisorPaused = { pausedAt: SEC + 3600 };

test("the fingerprint covers description, refs other than lane: and criteria, and nothing else", () => {
  const base = task(12);
  expect(taskFingerprint(task(12, { refs: ["lane:ap-12-1", ...base.refs], status: "in_progress", title: "renamed", pausedAt: SEC }))).toBe(taskFingerprint(base));
  expect(taskFingerprint(task(12, { description: `  ${base.description}\n` }))).toBe(taskFingerprint(base));
  expect(taskFingerprint(task(12, { refs: ["z:1", "owner:discord:c/m"] }))).toBe(taskFingerprint(task(12, { refs: ["owner:discord:c/m", "z:1"] })));
  for (const over of [{ description: "do it elsewhere" }, { refs: [...base.refs, "machine:mac-mini"] }, { criteria: [{ id: 11, text: "tests pass", kind: "url", target: "http://x" }] }]) {
    expect(taskFingerprint(task(12, over))).not.toBe(taskFingerprint(base));
  }
});

test("a failed attempt whose task's contract changed launches as attempt n+1 without a re-arm, over the supervisor's pause", () => {
  const ledger = [reservedAs(task(12), 1, "failed")];
  const fixed = task(12, { ...supervisorPaused, refs: [...task(12).refs, "machine:mac-mini"] });
  expect(outcome(ctx([fixed], { ledger }), 12)).toEqual(["LAUNCH", []]);
  expect(ledgerState(ledger, 12, new Set(), fixed)).toEqual({ attempts: 0, last: 1, through: 1, ambiguous: false, live: false, changed: true });
  // Still in progress (the pause did not land): not-planned refuses it as before.
  expect(outcome(ctx([{ ...fixed, status: "in_progress", pausedAt: null }], { ledger }), 12)).toEqual(["REFUSE", ["not-planned"]]);
});

test("a failed attempt whose task's contract did not change stays paused or already-attempted", () => {
  const ledger = [reservedAs(task(12), 1, "failed")];
  const same = task(12, { ...supervisorPaused, refs: [...task(12).refs, "lane:ap-12-1"] });
  expect(outcome(ctx([same], { ledger }), 12)).toEqual(["HOLD", ["paused"]]);
  expect(ledgerState(ledger, 12, new Set(), same)).toEqual({ attempts: 1, last: 1, through: 0, ambiguous: false, live: false, signal: "paused" });
  expect(outcome(ctx([task(12)], { ledger }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
});

test("ambiguous, verified and fingerprint-less attempts are never released by a contract change", () => {
  const changed = task(12, { description: "do it elsewhere" });
  expect(outcome(ctx([changed], { ledger: [reservedAs(task(12), 1, "ambiguous")] }), 12)).toEqual(["REFUSE", ["already-attempted", "ledger-ambiguous"]]);
  expect(outcome(ctx([changed], { ledger: [reservedAs(task(12), 1, "verified")] }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
  expect(outcome(ctx([changed], { ledger: [attempt(12, 1, "failed")] }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
  expect(ledgerState([attempt(12, 1, "failed")], 12, new Set(), changed).changed).toBeUndefined();
});

test("a contract change after AUTO_RETRY_LIMIT attempts since the last re-arm refuses retry-limit; a re-arm resets the count", () => {
  expect(AUTO_RETRY_LIMIT).toBe(3);
  const t = task(12);
  const fixed = task(12, { ...supervisorPaused, description: "do it elsewhere" });
  const below = [reservedAs(t, 1, "failed"), reservedAs(t, 2, "failed")];
  expect(outcome(ctx([fixed], { ledger: below }), 12)).toEqual(["LAUNCH", []]);
  const at = [...below, reservedAs(t, 3, "failed")];
  expect(outcome(ctx([fixed], { ledger: at }), 12)).toEqual(["REFUSE", ["retry-limit", "paused"]]);
  expect(outcome(ctx([{ ...fixed, pausedAt: null }], { ledger: at }), 12)).toEqual(["REFUSE", ["already-attempted", "retry-limit"]]);
  expect(ledgerState(at, 12, new Set(), fixed)).toEqual({ attempts: 3, last: 3, through: 0, ambiguous: false, live: false, signal: "paused", retryLimit: true });
  // The owner's Resume after the last attempt runs it past the limit.
  expect(outcome(ctx([{ ...fixed, resumeRequestedAt: SEC + 7200 }], { ledger: at }), 12)).toEqual(["LAUNCH", []]);
  // Unchanged at the limit: no retry-limit, the task holds paused as before.
  expect(outcome(ctx([task(12, supervisorPaused)], { ledger: at }), 12)).toEqual(["HOLD", ["paused"]]);
  // After the owner's re-arm of 1-3, attempt 4 failed: a contract change releases it again.
  const rearmedLedger = [...at, rearmed(12, 3), reservedAs(t, 4, "failed")];
  expect(outcome(ctx([fixed], { ledger: rearmedLedger }), 12)).toEqual(["LAUNCH", []]);
  expect(ledgerState(rearmedLedger, 12, new Set(), fixed)).toMatchObject({ attempts: 0, last: 4, through: 4, changed: true });
});

// The owner ended the lane an hour after the attempt: the core paused the task and took it off autopilot.
const endedAttempt = (n = 1): Operation => {
  const row = reservedAs(task(12), n, "failed");
  return { ...row, data: JSON.stringify({ ...JSON.parse(row.data!) as object, ownerEndedAt: T0 + HOUR + 900 }) };
};
const ENDED = SEC + 3600;

test("marking a task for autopilot again after its owner ended its lane launches attempt n+1, from the second of the end on", () => {
  for (const autopilotAt of [ENDED, ENDED + 60]) {
    const again = task(12, { pausedAt: ENDED, autopilotAt });
    expect(outcome(ctx([again], { ledger: [endedAttempt()] }), 12)).toEqual(["LAUNCH", []]);
    expect(ledgerState([endedAttempt()], 12, new Set(), again)).toMatchObject({ attempts: 0, last: 1, through: 1 });
  }
  // Paused before its lane ended, marked again past the retry limit, or marked again with a changed contract: the same.
  expect(outcome(ctx([task(12, { pausedAt: SEC + 60, autopilotAt: ENDED })], { ledger: [endedAttempt()] }), 12)).toEqual(["LAUNCH", []]);
  const changed = task(12, { pausedAt: ENDED, autopilotAt: ENDED, description: "do it elsewhere" });
  expect(outcome(ctx([changed], { ledger: [endedAttempt(1), endedAttempt(2), endedAttempt(3)] }), 12)).toEqual(["LAUNCH", []]);
  // A wait still holds it.
  expect(outcome(ctx([task(12, { pausedAt: ENDED, autopilotAt: ENDED, wait: UNTIL })], { ledger: [endedAttempt()] }), 12)).toEqual(["HOLD", ["waiting"]]);
});

test("a task whose lane its owner ended stays held until it is marked again, even once its contract changes", () => {
  const description = "do it elsewhere";
  expect(outcome(ctx([task(12, { pausedAt: ENDED, autopilot: false, description })], { ledger: [endedAttempt()] }), 12)).toEqual(["REFUSE", ["not-flagged", "paused"]]);
  // The mark from before the end, read before the core took it off.
  expect(outcome(ctx([task(12, { pausedAt: SEC + 60, autopilotAt: SEC - 60, description })], { ledger: [endedAttempt()] }), 12)).toEqual(["HOLD", ["paused"]]);
  // Paused by hand after it was marked again.
  expect(outcome(ctx([task(12, { pausedAt: ENDED + 120, autopilotAt: ENDED + 60 })], { ledger: [endedAttempt()] }), 12)).toEqual(["HOLD", ["paused"]]);
});

test("marking a task again does not release an attempt whose lane its owner did not end", () => {
  const again = task(12, { pausedAt: ENDED, autopilotAt: ENDED + 60 });
  for (const state of ["failed", "verified"] as const) {
    expect(outcome(ctx([again], { ledger: [reservedAs(task(12), 1, state)] }), 12)).toEqual(["HOLD", ["paused"]]);
  }
  expect(outcome(ctx([{ ...again, pausedAt: null }], { ledger: [reservedAs(task(12), 1, "failed")] }), 12)).toEqual(["REFUSE", ["already-attempted"]]);
  // An attempt that failed after the owner's end answers for itself.
  expect(outcome(ctx([again], { ledger: [endedAttempt(1), reservedAs(task(12), 2, "failed")] }), 12)).toEqual(["HOLD", ["paused"]]);
});

test("another task's live lane never holds this one: no autopilot WIP cap", () => {
  const ledger = [attempt(40, 1, "attempted"), attempt(41, 1, "attempted")];
  expect(outcome(ctx([task(12)], { ledger }), 12)).toEqual(["LAUNCH", []]);
});

test("one account with room launches; every account spent holds quota-over-threshold; none readable holds quota-unreadable", () => {
  const spent = { name: "default", maxUsedPct: 100 };
  expect(outcome(ctx([task(12)], { quota: { readable: true, accounts: [spent, { name: "account-2", maxUsedPct: 99 }] } }), 12)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([task(12)], { quota: { readable: true, accounts: [spent, { name: "account-2", maxUsedPct: 100 }] } }), 12))
    .toEqual(["HOLD", ["quota-over-threshold"]]);
  expect(outcome(ctx([task(12)], { quota: { readable: false, skipped: ["default (token-expired)"] } }), 12)).toEqual(["HOLD", ["quota-unreadable"]]);
});

test("a host HOLD holds host-hold", () => {
  expect(outcome(ctx([task(12)], { hosts: singleHost({ ok: false, reason: "load high" }) }), 12)).toEqual(["HOLD", ["host-hold"]]);
});

test("every failing reason is collected, refusals first", () => {
  const t = task(12, { autopilot: false, refs: [], criteria: [], wait: { until: 1, status: "planned" }, dependsOn: [5] });
  expect(outcome(ctx([t, task(5)], { quota: { readable: false }, hosts: singleHost({ ok: false }) }), 12))
    .toEqual(["REFUSE", ["not-flagged", "owner-ref-missing", "criteria-missing", "prerequisite-open", "waiting", "quota-unreadable", "host-hold"]]);
});

// Slots

test("judgeAll keeps only host.slots LAUNCH verdicts, due date first then id; the rest hold no-slot", () => {
  const tasks = [task(12), task(13, { dueDate: "2026-02-01" }), task(14), task(15, { dueDate: "2026-01-15" }), task(16, { autopilot: false })];
  const judged = (slots?: number) =>
    judgeAll(ctx(tasks, { hosts: singleHost(slots === undefined ? { ok: true } : { ok: true, slots }) }), [16, 14, 15, 13, 12]).map((v) => [v.taskId, v.verdict, v.reasons]);
  expect(judged(2)).toEqual([
    [12, "HOLD", ["no-slot"]], [13, "LAUNCH", []], [14, "HOLD", ["no-slot"]], [15, "LAUNCH", []], [16, "REFUSE", ["not-flagged"]],
  ]);
  expect(judged(3).filter((v) => v[1] === "LAUNCH").map((v) => v[0])).toEqual([12, 13, 15]);
  expect(judged(0).filter((v) => v[1] === "LAUNCH")).toEqual([]);
  expect(judged(undefined).filter((v) => v[1] === "LAUNCH").map((v) => v[0])).toEqual([12, 13, 14, 15]);
});

test("a HOLD or REFUSE task takes no slot", () => {
  const tasks = [task(12, { criteria: [] }), task(13, { wait: { until: 1, status: "planned" } }), task(14)];
  expect(judgeAll(ctx(tasks, { hosts: singleHost({ ok: true, slots: 1 }) }), [12, 13, 14]).map((v) => [v.taskId, v.verdict]))
    .toEqual([[12, "REFUSE"], [13, "HOLD"], [14, "LAUNCH"]]);
});

// Rows and output

/** A judgment row an older dori wrote (shadow mode is gone); autopilot ignores it. */
const oldShadowRow = (taskId: number): Operation => ({
  id: `autopilot/autopilot-shadow/${taskId}@2026-01-01T12:00:00.000Z`, lane: "autopilot", action: "autopilot-shadow",
  target: `${taskId}@2026-01-01T12:00:00.000Z`, state: "verified", detail: "LAUNCH", attempts: 1, at: T0, updatedAt: T0,
});

test("ledgerRows reads only launch-attempt rows", () => {
  store.put(attempt(12, 1, "failed"));
  store.put(oldShadowRow(12));
  expect(ledgerRows(store).map((op) => op.id)).toEqual(["toodo:12/autopilot-launch/1"]);
});

test("reservedTaskOf names the task whose launch attempt reserved the lane key, and none for any other lane", () => {
  store.put(attempt(12, 1, "failed", "ap-12-1"));
  store.put(attempt(949, 1, "planned", "ap-949-1"));
  store.put(oldShadowRow(77));
  expect(reservedTaskOf(ledgerRows(store), "ap-949-1")).toBe(949);
  expect(reservedTaskOf(ledgerRows(store), "ap-12-1")).toBe(12);
  expect(reservedTaskOf(ledgerRows(store), "ap-949-2")).toBeUndefined();
  expect(reservedTaskOf(ledgerRows(store), "ops")).toBeUndefined();
});

test("autopilotLocalStateKey tracks open lanes and open launch rows, ignoring an older dori's shadow rows", () => {
  const empty = autopilotLocalStateKey(store, new Set());
  store.put(oldShadowRow(12));
  expect(autopilotLocalStateKey(store, new Set())).toBe(empty);
  store.put(attempt(12, 1, "planned"));
  const planned = autopilotLocalStateKey(store, new Set());
  expect(planned).not.toBe(empty);
  store.put(attempt(12, 1, "verified"));
  expect(autopilotLocalStateKey(store, new Set())).toBe(empty);
  expect(autopilotLocalStateKey(store, new Set(["lane-a"]))).not.toBe(empty);
});

test("formatCandidates prints the header and one line per verdict; none prints AUTOPILOT_NO_CANDIDATES", () => {
  const report = {
    paused: false, slots: 1,
    verdicts: [
      { taskId: 12, verdict: "LAUNCH" as const, reasons: [] },
      { taskId: 13, verdict: "HOLD" as const, reasons: ["no-slot" as const] },
      { taskId: 30, verdict: "REFUSE" as const, reasons: ["not-flagged" as const, "criteria-missing" as const] },
    ],
  };
  expect(formatCandidates(report)).toEqual([
    "AUTOPILOT slots=1 candidates=3",
    "AUTOPILOT_CANDIDATE #12 LAUNCH would-launch",
    "AUTOPILOT_CANDIDATE #13 HOLD no-slot",
    "AUTOPILOT_CANDIDATE #30 REFUSE not-flagged, criteria-missing",
  ]);
  expect(formatCandidates({ ...report, slots: null })[0]).toBe("AUTOPILOT slots=unlimited candidates=3");
  expect(formatCandidates({ ...report, verdicts: [] })).toEqual(["AUTOPILOT_NO_CANDIDATES"]);
  // Autopilot is always on: only a pause keeps it from launching.
  expect(formatCandidates({ ...report, paused: true })[0]).toBe("AUTOPILOT paused: nothing launches slots=1 candidates=3");
  expect(candidatesJson(report)).toEqual({
    paused: false, slots: 1,
    candidates: [
      { taskId: 12, verdict: "LAUNCH", reasons: [] },
      { taskId: 13, verdict: "HOLD", reasons: ["no-slot"] },
      { taskId: 30, verdict: "REFUSE", reasons: ["not-flagged", "criteria-missing"] },
    ],
  });
});

// Config

test("the executor is opt-in and only accepts booleans", () => {
  expect(DEFAULT_AUTOPILOT.executor).toBe(false);
  expect(parseAutopilotConfig({}).executor).toBe(false);
  expect(parseAutopilotConfig({ executor: true }).executor).toBe(true);
  expect(parseAutopilotConfig({ executor: false }).executor).toBe(false);
  for (const executor of ["true", 1, null, {}]) expect(() => parseAutopilotConfig({ executor })).toThrow("autopilot.executor must be a boolean");
});

test("parseAutopilotConfig defaults every key", () => {
  expect(parseAutopilotConfig(undefined)).toEqual(DEFAULT_AUTOPILOT);
  expect(parseAutopilotConfig({})).toEqual(DEFAULT_AUTOPILOT);
  expect(parseAutopilotConfig({ mergeBase: "develop" })).toEqual({ ...DEFAULT_AUTOPILOT, mergeBase: "develop" });
  expect(DEFAULT_AUTOPILOT.tickSec).toBe(300);
  expect(parseAutopilotConfig({ tickSec: 30 }).tickSec).toBe(30);
  expect(parseAutopilotConfig({ tickSec: 3600 }).tickSec).toBe(3600);
});

test("parseAutopilotConfig ignores the removed bundle keys, quotaMaxUsedPct, threadChannel and mode (any value) with one warning", () => {
  const warnings: string[] = [];
  expect(parseAutopilotConfig({ workspaces: [7], wip: 5, attemptCap: 3, quotaMaxUsedPct: 90, threadChannel: "900" }, (line) => warnings.push(line)))
    .toEqual(DEFAULT_AUTOPILOT);
  expect(warnings).toEqual(["autopilot.workspaces, autopilot.wip, autopilot.attemptCap, autopilot.quotaMaxUsedPct, autopilot.threadChannel no longer apply and are ignored"]);
  for (const mode of ["off", "shadow", "on", "live", 7]) {
    const seen: string[] = [];
    expect(parseAutopilotConfig({ mode }, (line) => seen.push(line))).toEqual(DEFAULT_AUTOPILOT);
    expect(seen).toEqual(["autopilot.mode no longer apply and are ignored"]);
  }
});

test("parseAutopilotConfig keeps a known quotaProvider and ignores any other value with a warning", () => {
  expect(parseAutopilotConfig({ quotaProvider: "openai-codex" })).toEqual({ ...DEFAULT_AUTOPILOT, quotaProvider: "openai-codex" });
  for (const quotaProvider of ["anthropic-subscription", "", 7]) {
    const seen: string[] = [];
    const parsed = parseAutopilotConfig({ quotaProvider }, (line) => seen.push(line));
    expect("quotaProvider" in parsed).toBe(false);
    expect(seen).toEqual([`autopilot.quotaProvider ${JSON.stringify(quotaProvider)} is not one of claude-sdk-oauth, anthropic, openai-codex and is ignored`]);
  }
  const both: string[] = [];
  parseAutopilotConfig({ mode: "on", quotaProvider: "x" }, (line) => both.push(line));
  expect(both).toHaveLength(1);
  expect(both[0]).toStartWith("autopilot.mode no longer apply and are ignored; autopilot.quotaProvider \"x\"");
});

test("parseAutopilotConfig throws TypeError naming the key on an invalid value or an unknown key", () => {
  const cases: [unknown, RegExp][] = [
    [[], /^autopilot must be an object/],
    [{ mergeBase: "" }, /^autopilot\.mergeBase /],
    [{ tickSec: 29 }, /^autopilot\.tickSec /],
    [{ tickSec: 3601 }, /^autopilot\.tickSec /],
    [{ tickSec: 60.5 }, /^autopilot\.tickSec /],
    [{ tickSec: "300" }, /^autopilot\.tickSec /],
    [{ wipcap: 2 }, /^autopilot\.wipcap is not a known key/],
  ];
  for (const [raw, message] of cases) {
    expect(() => parseAutopilotConfig(raw)).toThrow(TypeError);
    expect(() => parseAutopilotConfig(raw)).toThrow(message);
  }
});

// Pending blocking owner decisions

test("a task with a pending blocking owner decision holds decision-open, and launches once none is left", () => {
  const t = task(13);
  expect(outcome(ctx([t], { blockingDecisionTasks: new Set([13]) }), 13)).toEqual(["HOLD", ["decision-open"]]);
  expect(outcome(ctx([t], { blockingDecisionTasks: new Set([14]) }), 13)).toEqual(["LAUNCH", []]);
  expect(outcome(ctx([t]), 13)).toEqual(["LAUNCH", []]);
});

// Follow-up of closed lanes whose task is still unfinished

const FOLLOWUP = 30 * 60_000;
const NONE: ReadonlySet<number> = new Set();
/** A launch attempt whose lane closed at T0 with `outcome` and a due follow-up, and the Toodo mark the supervisor recorded, if any. */
const closed = (taskId: number, n: number, result: "done" | "failed", mark?: string, followUp: string | null = "due"): Operation => ({
  ...attempt(taskId, n, result === "done" ? "verified" : "failed"),
  data: JSON.stringify({ laneKey: `lane-${taskId}-${n}`, outcome: result, ...(followUp ? { followUp } : {}), ...(mark ? { toodo: mark } : {}) }),
});
const tasksOf = (...tasks: ToodoTask[]): Map<number, ToodoTask> => new Map(tasks.map((t) => [t.id, t]));
const dataOf = (laneKey: string): unknown => JSON.parse(ledgerRows(store).find((op) => op.data?.includes(`"${laneKey}"`))!.data!);

test("unfinishedAttempts reports a failed lane's planned task and a done lane's task left in progress once 30 minutes passed", () => {
  const rows = [closed(12, 1, "failed", "blocked"), closed(13, 1, "done")];
  expect(unfinishedAttempts(rows, tasksOf(task(12), task(13, { status: "in_progress" })), new Set(), T0 + FOLLOWUP, FOLLOWUP, NONE)).toEqual([
    { taskId: 12, laneKey: "lane-12-1", attempt: 1, outcome: "failed", mark: "blocked", status: "planned" },
    { taskId: 13, laneKey: "lane-13-1", attempt: 1, outcome: "done", mark: undefined, status: "in_progress" },
  ]);
});

test("unfinishedAttempts skips a done task, a task on a wait, a missing task, and a lane closed less than 30 minutes ago", () => {
  const rows = [closed(12, 1, "done", "done")];
  expect(unfinishedAttempts(rows, tasksOf(merged(12)), new Set(), T0 + FOLLOWUP, FOLLOWUP, NONE)).toEqual([]);
  expect(unfinishedAttempts(rows, tasksOf(task(12, { wait: { until: 1, status: "in_progress" } })), new Set(), T0 + FOLLOWUP, FOLLOWUP, NONE)).toEqual([]);
  expect(unfinishedAttempts(rows, new Map(), new Set(), T0 + FOLLOWUP, FOLLOWUP, NONE)).toEqual([]);
  expect(unfinishedAttempts(rows, tasksOf(task(12)), new Set(), T0 + FOLLOWUP - 1, FOLLOWUP, NONE)).toEqual([]);
});

test("unfinishedAttempts skips an open lane, an attempt without an outcome, a re-armed attempt and one a newer attempt replaced", () => {
  const at = T0 + FOLLOWUP;
  const tasks = tasksOf(task(12));
  expect(unfinishedAttempts([closed(12, 1, "failed")], tasks, new Set(["lane-12-1"]), at, FOLLOWUP, NONE)).toEqual([]);
  expect(unfinishedAttempts([attempt(12, 1, "verified")], tasks, new Set(), at, FOLLOWUP, NONE)).toEqual([]);
  expect(unfinishedAttempts([closed(12, 1, "failed"), rearmed(12, 1)], tasks, new Set(), at, FOLLOWUP, NONE)).toEqual([]);
  expect(unfinishedAttempts([closed(12, 1, "failed"), attempt(12, 2, "verified")], tasks, new Set(), at, FOLLOWUP, NONE)).toEqual([]);
});

test("unfinishedAttempts skips a task the owner paused after the lane closed, and one the owner paused and set a wait for", () => {
  const at = T0 + FOLLOWUP;
  const after = T0 / 1000 + 60;
  const rows = [closed(12, 1, "failed", "blocked")];
  expect(unfinishedAttempts(rows, tasksOf(task(12, { pausedAt: after })), new Set(), at, FOLLOWUP, NONE)).toEqual([]);
  expect(unfinishedAttempts(rows, tasksOf(task(12, { pausedAt: after, waitSetAt: after + 1, wait: { until: 1, status: "planned" } })), new Set(), at, FOLLOWUP, NONE)).toEqual([]);
  // The wait the owner set after that pause has already ended: still the owner's hold, not a forgotten task.
  expect(unfinishedAttempts(rows, tasksOf(task(12, { pausedAt: after, waitSetAt: after + 1 })), new Set(), at, FOLLOWUP, NONE)).toEqual([]);
});

test("unfinishedAttempts still reports a failed attempt whose task the supervisor paused at the close", () => {
  const rows = [closed(12, 1, "failed", "blocked")];
  expect(unfinishedAttempts(rows, tasksOf(task(12, { pausedAt: T0 / 1000 })), new Set(), T0 + FOLLOWUP, FOLLOWUP, NONE)).toEqual([
    { taskId: 12, laneKey: "lane-12-1", attempt: 1, outcome: "failed", mark: "blocked", status: "planned" },
  ]);
});

test("unfinishedAttempts skips a task an open dori wait names", () => {
  const rows = [closed(12, 1, "failed"), closed(13, 1, "done")];
  expect(unfinishedAttempts(rows, tasksOf(task(12), task(13)), new Set(), T0 + FOLLOWUP, FOLLOWUP, new Set([12])).map((u) => u.taskId)).toEqual([13]);
});

test("unfinishedAttempts skips a closed attempt whose follow-up is not due: settled before the reminder existed, or already sent", () => {
  const at = T0 + FOLLOWUP;
  const tasks = tasksOf(task(12));
  expect(unfinishedAttempts([closed(12, 1, "failed", undefined, null)], tasks, new Set(), at, FOLLOWUP, NONE)).toEqual([]);
  expect(unfinishedAttempts([closed(12, 1, "failed", undefined, "sent")], tasks, new Set(), at, FOLLOWUP, NONE)).toEqual([]);
});

test("markFollowedUp marks a due attempt sent once, keeping its data, so unfinishedAttempts no longer names it", () => {
  store.put(closed(12, 1, "failed", "blocked"));
  const at = T0 + FOLLOWUP;
  expect(unfinishedAttempts(ledgerRows(store), tasksOf(task(12)), new Set(), at, FOLLOWUP, NONE)).toHaveLength(1);
  expect(markFollowedUp(store, at, "lane-12-1")).toBe(true);
  expect(dataOf("lane-12-1")).toEqual({ laneKey: "lane-12-1", outcome: "failed", followUp: "sent", toodo: "blocked" });
  expect(unfinishedAttempts(ledgerRows(store), tasksOf(task(12)), new Set(), at + FOLLOWUP, FOLLOWUP, NONE)).toEqual([]);
  expect(markFollowedUp(store, at, "lane-12-1")).toBe(false);
  expect(markFollowedUp(store, at, "lane-99-1")).toBe(false);
});

test("settleLaneOutcome makes the follow-up due for a done and a failed close, and markLaneToodo keeps it", () => {
  store.put(attempt(12, 1, "verified"));
  store.put(attempt(13, 1, "verified"));
  settleLaneOutcome(store, T0, "lane-12-1");
  settleLaneOutcome(store, T0, "lane-13-1", "cancelled");
  expect(dataOf("lane-12-1")).toEqual({ laneKey: "lane-12-1", outcome: "done", followUp: "due" });
  expect(dataOf("lane-13-1")).toEqual({ laneKey: "lane-13-1", outcome: "failed", followUp: "due" });
  expect(markLaneToodo(store, T0, "lane-13-1", "blocked")).toBe(true);
  expect(dataOf("lane-13-1")).toEqual({ laneKey: "lane-13-1", outcome: "failed", followUp: "due", toodo: "blocked" });
});

test("waitedTaskIds collects the tasks open waits name as #n, toodo:n or an autopilot lane key, at token boundaries", () => {
  const wait = (key: string, note = "", outcome?: Wait["outcome"]) => ({ key, note, ...(outcome ? { outcome } : {}) });
  expect(waitedTaskIds([wait("pr-merge", "hold #12 until the release")])).toEqual(new Set([12]));
  expect(waitedTaskIds([wait("pr-merge", "see #123")])).toEqual(new Set([123]));
  expect(waitedTaskIds([wait("ap-12-1")])).toEqual(new Set([12]));
  expect(waitedTaskIds([wait("x", "toodo:12 and toodo:45")])).toEqual(new Set([12, 45]));
  expect(waitedTaskIds([wait("map-12-1", "a#12 xtoodo:13 issue12")])).toEqual(new Set());
  expect(waitedTaskIds([wait("ap-12-1", "#14", "WAIT_DONE")])).toEqual(new Set());
});
