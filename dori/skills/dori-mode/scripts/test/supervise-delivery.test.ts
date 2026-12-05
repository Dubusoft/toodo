import { expect, test } from "bun:test";
import { appendFileSync, utimesSync } from "node:fs";
import type { Runner } from "../src/run.ts";
import { eventPriority, Supervisor } from "../src/supervise.ts";
import { BUILT_IN } from "../src/tunables.ts";
import { readJournal } from "./fakes.ts";
import { readWakes } from "../src/store.ts";
import { eventClass, resolveEventPolicy } from "../src/event-policy.ts";
import { routeReports } from "../src/lane-reports.ts";
import { openLaneReports } from "../src/lane-report-store.ts";
import { POINTER_PREFIX } from "../src/supervise-push.ts";
import { cleanups, fixture, isLaunch, isTyped, restartStarts, TAKE_FIRST, taken, handed, launches, muted } from "./supervise-fixture.ts";

test("warm idle delivery appends once without restarting the lead", async () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("toodo:chat:1", "INBOUND warm");
  await supervisor.flush();
  supervisor.enqueue("toodo:chat:1", "INBOUND warm");
  await supervisor.flush();
  expect(f.log()).toEqual([{ id: "toodo:chat:1", line: "INBOUND warm" }]);
  expect(f.calls.some((call) => call[0] === "kill" || isLaunch(call))).toBe(false);
});

test("a lane's dori report question reaches the lead as an urgent LANE_REPORT within 10 s, with only a [dori] pointer typed", async () => {
  const f = fixture();
  // The lead is reached when the supervisor types its pointer.
  let pointedAt: number | undefined;
  const base = f.deps.run;
  const run: Runner = async (argv, options) => {
    if (isTyped(argv)) pointedAt ??= f.clock.now();
    return base(argv, options);
  };
  f.deps = { ...f.deps, run };
  await f.deps.registry.write({ key: "local-lane", title: "t", thread: "none", pane: "w:p7", brief: "b", done: "d", openedAt: new Date(f.clock.now()).toISOString() });
  const supervisor = new Supervisor(f.deps);
  const reports = openLaneReports(f.deps.config);
  cleanups.push(() => { reports.close(); });
  // The lane writes its rows (what `dori report` does); nothing is typed into the lead's pane.
  const written = f.clock.now();
  reports.append({ lane: "local-lane", generation: 0, kind: "milestone", text: "tests green", at: written });
  reports.append({ lane: "local-lane", generation: 0, kind: "question", text: "which\nbase branch?", at: written });
  // One polling pass routes the rows, one delivery pass hands them over.
  f.clock.at += 5_000;
  expect(await routeReports(f.deps, reports, (id, line) => supervisor.enqueue(id, line))).toEqual([
    "LANE_REPORT_ROUTED local-lane:0:1 milestone journal", "LANE_REPORT_ROUTED local-lane:0:2 question journal",
  ]);
  f.clock.at += 5_000;
  await supervisor.flush();
  expect((pointedAt ?? Number.POSITIVE_INFINITY) - written).toBeLessThanOrEqual(10_000);
  // The question wakes the lead; the milestone is digest by the policy table and waits for the next urgent delivery.
  const delivered = f.log();
  expect(delivered.some((event: { line: string }) => event.line === "LANE_REPORT local-lane question which base branch?")).toBe(true);
  expect(eventClass("LANE_REPORT local-lane question which base branch?", f.deps.tunables.eventPolicy)).toBe("lead-urgent");
  expect(eventClass("LANE_REPORT local-lane milestone tests green", f.deps.tunables.eventPolicy)).toBe("lead-digest");
  // Only the pointer is typed, never the report's text: the lead reads it with dori inbox take.
  const typedTexts = f.calls.filter((call) => isTyped(call)).map((call) => call[5] ?? "");
  expect(typedTexts).toHaveLength(1);
  expect(typedTexts[0]).toStartWith(POINTER_PREFIX);
  expect(typedTexts[0]).not.toContain("base branch");
  expect(taken(f)).toContain("lane-report:local-lane:0:2\tLANE_REPORT local-lane question which base branch?");
  // Consumed: the next pass routes nothing.
  expect(reports.pending()).toEqual([]);
  expect(await routeReports(f.deps, reports, (id, line) => supervisor.enqueue(id, line))).toEqual([]);
});

const MERGED_7 = "CI_MERGED acme/app#7 into dev lane=alpha head=abc merge=def https://x/7";

/** Enqueues each step's events, flushes, and returns how many pointers that flush sent and what the lead then takes. */
const finishSteps = async (steps: readonly (readonly (readonly [string, string])[])[], restartAt = -1) => {
  const f = fixture();
  const pointers = () => f.calls.filter((call) => isTyped(call) && (call[5] ?? "").startsWith(POINTER_PREFIX)).length;
  let supervisor = new Supervisor(f.deps);
  const seen: { pointers: number; taken: string[] }[] = [];
  for (const [i, step] of steps.entries()) {
    if (i === restartAt) supervisor = new Supervisor(f.deps);
    f.clock.at += 60_000;
    const before = pointers();
    for (const [id, line] of step) supervisor.enqueue(id, line);
    await supervisor.flush();
    seen.push({ pointers: pointers() - before, taken: taken(f).map((row) => row.split("\t")[0] ?? "") });
  }
  return seen;
};

test.each([-1, 1, 2])("one lane's claim, merge and close: the claim and the close wake the lead, the merge rides with the close (restart before step %i)", async (restartAt) => {
  expect(await finishSteps([
    [["done-claim:alpha:1", "LANE_DONE_CLAIMED alpha w:p1 proof"]],
    [["ci-merged:acme/app#7", MERGED_7]],
    [["lane-closed:alpha", "LANE_CLOSED alpha closed seen-claim https://x/7"]],
  ], restartAt)).toEqual([
    { pointers: 1, taken: ["done-claim:alpha:1"] },
    { pointers: 0, taken: ["INBOX_EMPTY"] },
    { pointers: 1, taken: ["ci-merged:acme/app#7", "lane-closed:alpha"] },
  ]);
});

test("a merge that brings something new still wakes the lead: before the claim, after an objection, at another PR head", async () => {
  const claim = ["done-claim:alpha:1", "LANE_DONE_CLAIMED alpha w:p1 proof"] as const;
  // Merge first: the merge is the lane's first finish news, and the later claim is one the lead may object to.
  expect((await finishSteps([[["ci-merged:acme/app#7", MERGED_7]], [claim]])).map((step) => step.pointers)).toEqual([1, 1]);
  // An objection drops the claim's record: a merge after it is news again.
  expect((await finishSteps([[claim], [["not-done:alpha", "LANE_NOT_DONE alpha checks red"]], [["ci-merged:acme/app#7", MERGED_7]]])).map((step) => step.pointers)).toEqual([1, 1, 1]);
  // A second PR merged at a head the record has not seen.
  expect((await finishSteps([[claim], [["ci-merged:acme/app#7", MERGED_7]],
    [["ci-merged:acme/app#8", "CI_MERGED acme/app#8 into dev lane=alpha head=fed merge=cba https://x/8"]]])).map((step) => step.pointers)).toEqual([1, 0, 1]);
});

test("one lane result wakes the lead once: a finished close and the autopilot outcome ride with the wake the merge or claim made", async () => {
  const claim = ["done-claim:alpha:1", "LANE_DONE_CLAIMED alpha w:p1 proof"] as const;
  const autopilotDone = ["autopilot-outcome:alpha", "AUTOPILOT_LANE_DONE #12 lane=alpha attempt=1: complete toodo task #12"] as const;
  // An unclaimed lane: the merge wakes, the close whose task the supervisor finished does not.
  expect((await finishSteps([[["ci-merged:acme/app#7", MERGED_7]], [["lane-closed:alpha", "LANE_CLOSED alpha closed toodo=done https://x/7"]]], 1))
    .map((step) => step.pointers)).toEqual([1, 0]);
  // A claimed autopilot lane: the claim wakes; the merge, the finished close and the autopilot outcome do not.
  expect((await finishSteps([[claim], [["ci-merged:acme/app#7", MERGED_7]],
    [["lane-closed:alpha", "LANE_CLOSED alpha closed seen-claim toodo=done https://x/7"], autopilotDone]], 2)).map((step) => step.pointers)).toEqual([1, 0, 0]);
  // Claim and close pending together are one wake.
  expect((await finishSteps([[claim, ["lane-closed:alpha", "LANE_CLOSED alpha closed toodo=done https://x/7"], autopilotDone]])).map((step) => step.pointers)).toEqual([1]);
  // A lane with no Toodo task: after the claim's wake its close is news only; after a merge's wake too.
  expect((await finishSteps([[claim], [["lane-closed:alpha", "LANE_CLOSED alpha closed seen-claim toodo=no-task https://x/7"]]])).map((step) => step.pointers)).toEqual([1, 0]);
  expect((await finishSteps([[["ci-merged:acme/app#7", MERGED_7]], [["lane-closed:alpha", "LANE_CLOSED alpha closed toodo=no-task https://x/7"]]])).map((step) => step.pointers)).toEqual([1, 0]);
  // With no earlier wake, a no-task close is the lane's first result and wakes the lead.
  expect((await finishSteps([[["lane-closed:alpha", "LANE_CLOSED alpha closed toodo=no-task https://x/7"]]])).map((step) => step.pointers)).toEqual([1]);
});

test("a lane result the lead still has work on wakes it again: an unfinished task, a failed autopilot lane, an outcome with no earlier wake", async () => {
  const claim = ["done-claim:alpha:1", "LANE_DONE_CLAIMED alpha w:p1 proof"] as const;
  expect((await finishSteps([[claim], [["lane-closed:alpha", "LANE_CLOSED alpha closed seen-claim toodo=failed https://x/7"],
    ["task-finish:alpha", "TOODO_TASK_NOT_COMPLETED alpha #12 toodo: refused; finish it yourself"]]])).map((step) => step.pointers)).toEqual([1, 1]);
  expect((await finishSteps([[["ci-merged:acme/app#7", MERGED_7]], [["autopilot-outcome:alpha", "AUTOPILOT_LANE_FAILED #12 lane=alpha attempt=1 cancelled: gave up: tell the owner"]]]))
    .map((step) => step.pointers)).toEqual([1, 1]);
  expect((await finishSteps([[["autopilot-outcome:alpha", "AUTOPILOT_LANE_DONE #12 lane=alpha attempt=1: complete toodo task #12"]]])).map((step) => step.pointers)).toEqual([1]);
});

test.each([
  ["INBOUND 123 1 Owner hello", "urgent"],
  // A claim wakes the lead, and so does every close, the one after the lead received the claim (seen-claim) included.
  ["LANE_DONE_CLAIMED lane proof", "urgent"],
  ["LANE_CLOSED lane closed seen-claim", "urgent"],
  ["LANE_NOT_DONE lane reason", "urgent"],
  ["LANE_CLOSED lane", "urgent"],
  ["LANE_AUTO_CLOSED lane {}", "urgent"],
  ["CI_MERGED acme/app#7 into dev lane=lane head=abc merge=def https://github.com/acme/app/pull/7", "urgent"],
  ["DEAD_PANE scratch:p1", "urgent"],
  ["HOST_GUARD ALERT low disk", "urgent"],
  ["WORKING-WHILE-PAUSED lane detail", "urgent"],
  ["WAIT_DONE release tell owner", "urgent"],
  ["WAIT_TIMEOUT release check manually", "urgent"],
  ["UNRECOGNISED_PANE scratch:p1 dead-panes: no alive status", "urgent"],
  ["NO-PROGRESS lane 16 min without a thread update while working", "urgent"],
  ["HOST_GUARD CLEAR load 40, memory free 50%", "urgent"],
  ["LAUNCH_READY the host has room again", "urgent"],
  ["LANE_REPORT remote-lane question which base branch?", "urgent"],
  // CI follow-up messages the lane about its failing checks first, so for the lead they are digest.
  ["GH_PR acme/app#7 checks_failing sha=abc https://github.com/acme/app/pull/7", "digest"],
  // A merged lane PR is read back by the supervisor (MERGE_VERIFIED); only a merge it cannot confirm wakes the lead.
  ["GH_PR acme/app#7 merged sha=abc https://github.com/acme/app/pull/7", "digest"],
  ["MERGE_VERIFIED acme/app#7 into dev lane=lane merge=abc https://github.com/acme/app/pull/7", "digest"],
  ["MERGE_UNVERIFIED acme/app#7 lane=lane GitHub reads it OPEN https://github.com/acme/app/pull/7", "urgent"],
  ["GH_PR acme/app#7 closed sha=abc https://github.com/acme/app/pull/7", "urgent"],
  ["GH_PR acme/app#7 comment by=human https://github.com/acme/app/pull/7", "urgent"],
  ["GH_PR acme/app#7 checks_green sha=abc https://github.com/acme/app/pull/7", "digest"],
  ["GH_PR acme/app#7 opened sha=abc https://github.com/acme/app/pull/7", "digest"],
  ["GH_PR acme/app#7 checks_failing_extra sha=abc url", "digest"],
  ["HOST_GITHUB acme/app poll_failed gh api HTTP 401 exit=1", "digest"],
  ["WAIT_DONE_EXTRA not a matching token", "digest"],
  ["NUDGED lane detail", "digest"],
  ["PENDING-REPORT lane detail", "digest"],
  ["STALE-REPORT lane detail", "digest"],
  ["PROGRESS-FAILED lane thread hook failed: 500", "digest"],
  ["LANE_WATCH_WARN lane hc ls failed", "digest"],
  ["SWEEP_WARN dead-panes hc ls failed", "digest"],
  ["WORKTREE_CLEANED lane /data/repos/worktrees/x", "digest"],
  ["HOST_GUARD COMPUTE_READY load 1", "digest"],
  ["HOST_GUARD COMPUTE_BUSY load 100", "digest"],
  ["POSTED lane freshness reply", "digest"],
  ["INBOUND_ERROR offline", "digest"],
  ["LANE_CLOSED_EXTRA not a matching token", "digest"],
] as const)("classifies %s as %s", (line, expected) => {
  expect(eventPriority(line)).toBe(expected);
});

test("digest-only events survive restart without appending or touching a cold lead", async () => {
  const f = fixture();
  f.cold();
  const before = new Supervisor(f.deps);
  before.enqueue("digest", "HOST_GUARD COMPUTE_READY load 1");
  await before.flush();
  const after = new Supervisor(f.deps);
  await after.flush();
  expect(f.log()).toEqual([]);
  expect(f.calls).toEqual([]);
  expect(readJournal(f.state.dir).events).toHaveLength(1);
});

test("a kind's class comes from config: engine-only stays journaled and never reaches the lead, lead-digest rides the next urgent delivery, nothing is posted to the owner", async () => {
  const f = fixture({ eventPolicy: resolveEventPolicy({ kinds: { "GH_PR * opened": "lead-urgent", NUDGED: "engine-only", LANE_REPORT: "lead-digest" } }) });
  const posted: string[] = [];
  const supervisor = new Supervisor(f.deps, { announce: async (text) => { posted.push(text); } });
  supervisor.enqueue("nudged", "NUDGED lane silent");
  supervisor.enqueue("report", "LANE_REPORT lane question which base?");
  await supervisor.flush();
  expect(f.log()).toEqual([]);
  supervisor.enqueue("pr", "GH_PR acme/app#7 opened sha=1 https://github.com/acme/app/pull/7");
  await supervisor.flush();
  await supervisor.announcementsSettled();
  expect(f.log().map((event) => event.id)).toEqual(["report", "pr"]);
  expect(posted).toEqual([]);
  f.clock.at += 2 * 60 * 60_000;
  await supervisor.flush();
  expect(f.log().map((event) => event.id)).toEqual(["report", "pr"]);
  expect(readJournal(f.state.dir).events.map((event: { id: string }) => event.id)).toEqual(["nudged", "report", "pr"]);
  supervisor.close();
});

test("a warm wake records its trigger kinds and is closed with the lead's model calls when the next wake starts", async () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("nudged", "OWNER_DECISION_OPENED d1 lane question");
  supervisor.enqueue("owner", "INBOUND 1 1 hello");
  const woke = f.clock.now();
  await supervisor.flush();
  // Typing the pointer moves the fake clock; the wake itself is stamped when the batch was handed over.
  const typed = f.clock.now();
  const record = (role: string, ms: number) => JSON.stringify({ type: "message", timestamp: new Date(ms).toISOString(), message: { role } });
  appendFileSync(f.file, `${[record("assistant", woke - 1_000), record("user", woke + 500), record("assistant", woke + 1_000), record("assistant", woke + 2_000)].join("\n")}\n`);
  f.clock.at += 3_000;
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  supervisor.enqueue("closed", "GH_PR acme/app#7 closed sha=1 https://github.com/acme/app/pull/7");
  await supervisor.flush();
  supervisor.close();
  expect(readWakes(f.state.dir, 0)).toEqual([
    { at: woke, session: f.file, trigger: ["INBOUND"], kinds: { OWNER_DECISION_OPENED: 1, INBOUND: 1 }, calls: 2, closed: true },
    { at: typed + 3_000, session: f.file, trigger: ["GH_PR * closed"], kinds: { "GH_PR * closed": 1 } },
  ]);
  expect(readWakes(f.state.dir, woke + 1)).toHaveLength(1);
});

test("a cold start is a wake on the new session; a digest-only batch past digestMaxDelayMin is triggered by its overdue kinds", async () => {
  const f = fixture({ digestMaxDelayMin: 60 });
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("nudged", "OWNER_DECISION_OPENED d1 lane question");
  f.clock.at += 61 * 60_000;
  const start = f.clock.now();
  await supervisor.flush();
  supervisor.close();
  const session = f.session();
  expect(session).not.toBe("");
  const wakes = readWakes(f.state.dir, 0);
  expect(wakes).toMatchObject([{ session, trigger: ["OWNER_DECISION_OPENED"], kinds: { OWNER_DECISION_OPENED: 1 } }]);
  // Stamped during the soft restart, which now waits for the new session to start.
  expect(wakes[0]?.at).toBeGreaterThanOrEqual(start);
  expect(wakes[0]?.at).toBeLessThanOrEqual(f.clock.now());
});

test("digest waits for an urgent event, but no longer than digestMaxDelayMin", async () => {
  const f = fixture({ digestMaxDelayMin: 60 });
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("digest", "OWNER_DECISION_OPENED d1 lane question");
  f.clock.at += 59 * 60_000;
  await supervisor.flush();
  expect(f.log()).toEqual([]);
  f.clock.at += 60_000;
  await supervisor.flush();
  expect(f.log()).toEqual([{ id: "digest", line: "OWNER_DECISION_OPENED d1 lane question" }]);
});

test("a sweep warning alone never forces a delivery, however old it gets", async () => {
  const f = fixture({ digestMaxDelayMin: 60 });
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("warn", "LANE_WATCH_WARN lane worktree /x not removed: locked");
  f.clock.at += 6 * 60 * 60_000;
  await supervisor.flush();
  expect(f.log()).toEqual([]);
  expect(f.calls).toEqual([]);
});

test("the next warm urgent delivery includes held digest once", async () => {
  const f = fixture();
  const before = new Supervisor(f.deps);
  before.enqueue("digest", "OWNER_DECISION_OPENED d1 lane question");
  await before.flush();
  const after = new Supervisor(f.deps);
  after.enqueue("urgent", "INBOUND 123 1 Owner hello");
  await after.flush();
  await after.flush();
  expect(f.log().map((event) => event.id)).toEqual(["digest", "urgent"]);
  expect(f.calls.some((call) => call[0] === "kill" || isLaunch(call))).toBe(false);
});

test("GitHub digest survives restart then joins an actionable PR event exactly once", async () => {
  const f = fixture();
  const before = new Supervisor(f.deps);
  before.enqueue("github:failing", "GH_PR acme/app#7 checks_failing sha=abc url");
  await before.flush();
  expect(f.calls).toEqual([]);
  expect(f.log()).toEqual([]);
  const after = new Supervisor(f.deps);
  after.enqueue("github:closed", "GH_PR acme/app#7 closed sha=abc url");
  await after.flush();
  const restarted = new Supervisor(f.deps);
  restarted.enqueue("github:closed", "GH_PR acme/app#7 closed sha=abc url");
  await restarted.flush();
  expect(f.log().map((event) => event.id)).toEqual(["github:failing", "github:closed"]);
  expect(f.calls.some((call) => call[0] === "kill" || isLaunch(call))).toBe(false);
});

test("the next cold urgent delivery includes held digest in the new session prompt", async () => {
  const f = fixture();
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("digest", "OWNER_DECISION_OPENED d1 lane question");
  await supervisor.flush();
  supervisor.enqueue("urgent", "LANE_NOT_DONE lane reason");
  await supervisor.flush();
  expect(f.prompt()).toContain(TAKE_FIRST);
  expect(f.log().map((event) => event.id)).toEqual(["digest", "urgent"]);
  expect(restartStarts(f)).toHaveLength(1);
  expect(taken(f)).toEqual(["digest\tOWNER_DECISION_OPENED d1 lane question", "urgent\tLANE_NOT_DONE lane reason"]);
});

test("a claim reads delivered to the lead only once a cold start carrying it confirmed", async () => {
  const f = fixture();
  f.cold();
  f.noAgent(); // Exercise process-launch confirmation rather than the reusable-process path.
  f.setConfirm(false);
  const before = new Supervisor(f.deps);
  before.enqueue("done-claim:lane:t", "LANE_DONE_CLAIMED lane - proof");
  expect(before.leadDelivered("done-claim:lane:t")).toBe(false);
  await expect(before.flush()).rejects.toThrow("STARTUP_UNCONFIRMED");
  // Logged into the cold batch, but the new lead has not confirmed: not received yet.
  expect(f.log().map((event) => event.id)).toEqual(["done-claim:lane:t"]);
  expect(before.leadDelivered("done-claim:lane:t")).toBe(false);
  f.setConfirm(true);
  const after = new Supervisor(f.deps);
  await after.flush();
  expect(after.leadDelivered("done-claim:lane:t")).toBe(true);
  expect(after.leadDelivered("done-claim:lane:other")).toBe(false);
});

test("a claim delivered warm reads delivered at once", async () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("done-claim:lane:t", "LANE_DONE_CLAIMED lane - proof");
  await supervisor.flush();
  expect(supervisor.leadDelivered("done-claim:lane:t")).toBe(true);
});

test("a machine-closed lane's claim is digest and wakes no lead; its close is urgent", async () => {
  const f = fixture();
  expect(eventPriority("LANE_AUTO_CLAIMED lane w:p1 merged acme/app#1")).toBe("digest");
  expect(eventPriority("LANE_AUTO_CLOSED lane {}")).toBe("urgent");
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("sweep:1", "LANE_AUTO_CLAIMED lane w:p1 merged acme/app#1");
  await supervisor.flush();
  expect(f.log()).toEqual([]);
  expect(f.calls).toEqual([]);
});

const typed = (f: ReturnType<typeof fixture>): string[] => f.calls.filter((call) => isTyped(call)).map((call) => call[5] ?? "");

// The footer omo showed on a lead the owner stopped with Esc during `gh pr checks --watch` (2026-10-23).
const PAUSED_SCREEN = "❯ \n(😺 OmO Native by Q Kim) ◉ watching lead events (5m) Paused · 4 updates held · type to continue, /resume to resume";

test("an idle lead paused by Esc gets /resume typed before its pointer; still untaken after push.escalateMin it is restarted in push-only mode", async () => {
  const f = fixture({ delivery: { ...BUILT_IN.delivery, tailMonitor: false } });
  f.world.screen = PAUSED_SCREEN;
  // hc reports an Esc-paused omo as done.
  f.pane.agent_status = "done";
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("toodo:chat:1", "INBOUND 1 1 hi");
  await muted(() => supervisor.flush());
  expect(f.log().map((event) => event.id)).toEqual(["toodo:chat:1"]);
  const [resume, pointer, ...rest] = typed(f);
  expect(resume).toBe("/resume");
  expect(pointer).toStartWith(POINTER_PREFIX);
  expect(rest).toEqual([]);
  expect(launches(f)).toEqual([]);
  f.clock.at += 60_000;
  await muted(() => supervisor.flush());
  expect(launches(f)).toEqual([]);
  f.clock.at += (f.deps.tunables.delivery.push.escalateMin - 1) * 60_000;
  await muted(() => supervisor.flush());
  expect(launches(f)).toHaveLength(1);
  expect(f.prompt()).toContain("it did not take pushed events");
  expect(handed(f)).toContain("toodo:chat:1\t");
});

test("a paused lead with the owner's text in its input is not typed into, and a lead that is not paused is not resumed", async () => {
  for (const screen of [PAUSED_SCREEN.replace("❯ ", "❯ half a sentence"), "❯ \n(😺 OmO Native by Q Kim) ◉ watching lead events (5m)"]) {
    const f = fixture();
    f.world.screen = screen;
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("toodo:chat:1", "INBOUND 1 1 hi");
    await muted(() => supervisor.flush());
    f.clock.at += 2 * 60_000;
    await muted(() => supervisor.flush());
    // Never /resume; the owner's text gets nothing typed at all, an empty input only the [dori] pointer.
    const texts = typed(f);
    expect(texts).not.toContain("/resume");
    if (screen.includes("half a sentence")) expect(texts).toEqual([]);
    else expect(texts.length > 0 && texts.every((text) => text.startsWith(POINTER_PREFIX))).toBe(true);
    expect(launches(f)).toEqual([]);
  }
});

test("safety-work events reach an idle lead at once, without waiting for the digest delay", async () => {
  const f = fixture({ digestMaxDelayMin: 60 });
  const supervisor = new Supervisor(f.deps);
  const lines = [
    "WAIT_FAILED release ci green (30 checks in a row failed; no --timeout set)",
    "WAITS_CORRUPT waits.json did not parse and was moved to /x; every wait in it is dropped, register them again",
    "LANE_RECOVERY_EXHAUSTED k w:p1 dead after 3 recovery attempts",
  ];
  for (const [i, line] of lines.entries()) {
    supervisor.enqueue(`urgent:${i}`, line);
    await supervisor.flush();
    expect(f.log().map((event) => event.id)).toContain(`urgent:${i}`);
  }
  // Control: a digest line alone still waits.
  supervisor.enqueue("digest", "OWNER_DECISION_OPENED d1 lane question");
  await supervisor.flush();
  expect(f.log().map((event) => event.id)).not.toContain("digest");
});
