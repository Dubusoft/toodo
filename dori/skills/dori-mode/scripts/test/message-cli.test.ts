import { expect, spyOn, test, onTestFinished } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { LANE_SUMMARY_NAME, laneOutputDir } from "../src/lane-files.ts";
import { OutcomeTracking, pendingReported, publishedUnreported, unreported } from "../src/lane-outcomes.ts";
import { appendOwnerPost, laneFollowUps } from "../src/lane-toodo.ts";
import { finalReportRefusal, messageMain, personPost, REPORTED_OPTIONS, REPORTED_USAGE } from "../src/message-cli.ts";
import { ToodoChat } from "../src/messenger/toodo-chat.ts";
import type { Lane } from "../src/registry.ts";
import { JournalCore } from "../src/supervise-journal.ts";
import { taskFinisher, type TaskFinisherDeps } from "../src/task-finish.ts";

const fixture = async (claim?: Lane["claim"], effectKey = true) => {
  // A private root: the lane's output directory (laneOutputDir) sits beside the state dir, never in a shared tmpdir.
  const root = mkdtempSync(join(tmpdir(), "message-cli-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const state = withState(root);
  const clock = fakeClock(1_800_000_000_000);
  const deps = depsFor(newWorld(), clock, state.dir);
  const lane = { key: "alpha", title: "Measure load time", thread: "none", task: 1, brief: "brief.md",
    done: "report report.md", openedAt: new Date(clock.now()).toISOString(), ...(claim ? { claim } : {}) } as const;
  await deps.registry.write(lane);
  const capabilities = spyOn(ToodoChat.prototype, "capabilities").mockResolvedValue({
    effectKey, statusLine: false, takeIds: false, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
  });
  const taskThread = spyOn(ToodoChat.prototype, "taskThread").mockImplementation(async (taskId) => ({ kind: "thread", id: taskId }));
  const reply = spyOn(ToodoChat.prototype, "reply").mockImplementation(async (place, body) =>
    ({ place, body, id: place.id, author: "agent", attachments: [] }));
  onTestFinished(() => { capabilities.mockRestore(); taskThread.mockRestore(); reply.mockRestore(); });
  const report = async (extra: Record<string, string | string[]> = {}) => {
    const values: Record<string, string | string[]> = { text: "Load time measured", owner: "none", next: "none", ...extra };
    const opt = (name: string): string | undefined => { const v = values[name]; return typeof v === "string" ? v : undefined; };
    const out = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = await messageMain(["reported"], {
        flow: deps, key: lane.key, flags: { values, positionals: [lane.key] }, opt,
        need: (name) => opt(name) ?? "", die: (message) => { throw new Error(message); },
      });
      return { code, lines: out.mock.calls.map(([line]) => String(line)) };
    } finally { out.mockRestore(); }
  };
  return { deps, stateDir: state.dir, clock, lane, reply, report };
};

test("reporting a PR-less done claim writes its receipt and stops UNREPORTED", async () => {
  const claim = { at: new Date(1_800_000_000_000).toISOString(), id: "claim-a", evidence: "Load time measured" };
  const f = await fixture(claim);
  const core = new JournalCore(f.deps);
  try {
    const enqueued: string[] = [];
    const outcomes = new OutcomeTracking(core, (_id, line) => enqueued.push(line));
    outcomes.track({ id: `done-claim:${f.lane.key}:${claim.id}`, line: `LANE_DONE_CLAIMED ${f.lane.key}` });
    outcomes.publish();
    expect(publishedUnreported(f.stateDir)).toMatchObject([{ lane: f.lane.key }]);

    const posted = await f.report();
    expect(posted.code).toBe(0);
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(pendingReported(f.stateDir)).toMatchObject([{ lane: f.lane.key, claim: claim.id, at: f.clock.now() }]);
    expect(posted.lines).toEqual([expect.stringMatching(/^REPORTED_RECORDED alpha /)]);
    outcomes.consumeReceipts(new Map([[f.lane.key, claim.id]]));
    expect(pendingReported(f.stateDir)).toEqual([]);
    expect(unreported(core.journal)).toEqual([]);
    expect(publishedUnreported(f.stateDir)).toEqual([]);
    expect(core.journal.outcomes).toMatchObject([{ reportedClaim: claim.id, reportedAt: f.clock.now() }]);
    f.clock.at += f.deps.tunables.reportTimeoutMin * 60_000;
    await outcomes.tick(f.deps.registry);
    expect(enqueued).toEqual([]);

    expect((await f.report()).lines).toEqual([expect.stringMatching(/^REPORTED_ALREADY_RECORDED alpha /)]);
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(pendingReported(f.stateDir)).toEqual([]);

    const laterClaim = { ...claim, id: "claim-b", at: new Date(f.clock.now()).toISOString() };
    await f.deps.registry.patch(f.lane.key, { claim: laterClaim });
    outcomes.track({ id: `done-claim:${f.lane.key}:${laterClaim.id}`, line: `LANE_DONE_CLAIMED ${f.lane.key}` });
    await outcomes.tick(f.deps.registry);
    expect(unreported(core.journal)).toMatchObject([{ lane: f.lane.key }]);
    expect((await f.report()).lines).toEqual([expect.stringMatching(/^REPORTED_RECORDED alpha /)]);
    expect(f.reply).toHaveBeenCalledTimes(2);
    expect(pendingReported(f.stateDir)).toMatchObject([{ claim: laterClaim.id }]);
  } finally { core.close(); }
});

test("dori reported refuses --what, --how and --result as usage errors, and personPost never returns a summary", async () => {
  const f = await fixture({ at: new Date(1_800_000_000_000).toISOString(), id: "claim-s", evidence: "Load time measured" });
  for (const flag of ["what", "how", "result"]) {
    await expect(f.report({ [flag]: "x" })).rejects.toThrow(/^usage: dori reported/);
    expect(REPORTED_OPTIONS).not.toContain(flag);
  }
  expect(f.reply).not.toHaveBeenCalled();
  const values = { what: "a", how: "b", result: "c" };
  const opt = (name: string): string | undefined => (values as Record<string, string>)[name];
  expect("summary" in personPost(values, opt, (message) => { throw new Error(message); }, REPORTED_USAGE)).toBe(false);
});

test("dori reported is refused for an open claim whose result the supervisor posts once its PR merges, and allowed once released", async () => {
  const claim = { at: new Date(1_800_000_000_000).toISOString(), id: "claim-f", evidence: "PR opened", finalReport: "owed" as const };
  const f = await fixture(claim);
  await f.deps.registry.patch(f.lane.key, { status: "done-claimed" });
  await expect(f.report()).rejects.toThrow(finalReportRefusal(f.lane.key));
  expect(finalReportRefusal(f.lane.key)).toStartWith("REPORT_REFUSED alpha: the supervisor posts this lane's result once its PR merges");
  expect(f.reply).not.toHaveBeenCalled();
  expect(pendingReported(f.stateDir)).toEqual([]);
  await f.deps.registry.patch(f.lane.key, { claim: { ...claim, finalReport: "released" } });
  expect((await f.report()).lines).toEqual([expect.stringMatching(/^REPORTED_RECORDED alpha /)]);
  expect(pendingReported(f.stateDir)).toMatchObject([{ lane: f.lane.key, claim: claim.id }]);
});

for (const effectKey of [true, false]) {
  test(`a working-stage post does not print REPORTED_RECORDED (effectKey=${effectKey})`, async () => {
    const f = await fixture(undefined, effectKey);
    const posted = await f.report();
    expect(posted.code).toBe(0);
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(pendingReported(f.stateDir)).toEqual([]);
    expect(posted.lines.join("\n")).not.toContain("REPORTED_RECORDED");
    expect(posted.lines).toEqual([expect.stringMatching(/^REPORTED_POSTED_NO_RECEIPT alpha .*: stage working settles no report obligation; .*dori reported alpha/)]);
  });
}

test("dori reported takes repeated --follow-up WHAT | WHY, or none alone, and refuses a value without the bar", async () => {
  const f = await fixture({ at: new Date(1_800_000_000_000).toISOString(), id: "claim-u", evidence: "Load time measured" });
  await expect(f.report({ "follow-up": ["Measure the mobile page too"] })).rejects.toThrow(/^--follow-up takes "WHAT \| WHY"/);
  await expect(f.report({ "follow-up": ["none", "Measure mobile | Phones are slower"] })).rejects.toThrow(/^--follow-up takes "WHAT \| WHY"/);
  expect(f.reply).not.toHaveBeenCalled();
  const posted = await f.report({ "follow-up": ["Measure the mobile page too | Phones load it slower", "Cache the fonts | They block the first paint"] });
  expect(posted.code).toBe(0);
  expect(String(f.reply.mock.calls[0]?.[1]).split("\n").slice(-3)).toEqual([
    "Here is follow-up work worth doing next.", "1. Measure the mobile page too. Phones load it slower.", "2. Cache the fonts. They block the first paint.",
  ]);
  expect(posted.lines.at(-1)).toBe("FOLLOW_UPS_OFFERED alpha 2: ask the owner in a plain chat message with dori send whether to create each one (source task 1), and create nothing before the owner says so");
});

test("dori reported --follow-up none posts no suggestions even when the lane wrote some", async () => {
  const f = await fixture({ at: new Date(1_800_000_000_000).toISOString(), id: "claim-n", evidence: "Load time measured" });
  mkdirSync(laneOutputDir(f.stateDir, f.lane.key), { recursive: true });
  writeFileSync(join(laneOutputDir(f.stateDir, f.lane.key), LANE_SUMMARY_NAME), "follow-up: Cache the fonts | They block the first paint\n");
  const posted = await f.report({ "follow-up": ["none"] });
  expect(String(f.reply.mock.calls[0]?.[1])).not.toContain("Suggested follow-up work");
  expect(posted.lines.join("\n")).not.toContain("FOLLOW_UPS_OFFERED");
});

test("the same dori reported again is only a replay when its post offered the lane's follow-ups", async () => {
  const f = await fixture({ at: new Date(1_800_000_000_000).toISOString(), id: "claim-r", evidence: "Load time measured" });
  mkdirSync(laneOutputDir(f.stateDir, f.lane.key), { recursive: true });
  writeFileSync(join(laneOutputDir(f.stateDir, f.lane.key), LANE_SUMMARY_NAME), "follow-up: Cache the fonts | They block the first paint\n");
  await f.report();
  expect((await f.report()).lines).toContainEqual(expect.stringMatching(/^REPORTED_ALREADY_RECORDED alpha /));
  expect(new Set(f.reply.mock.calls.map(([, body]) => body)).size).toBe(1);
});

const REPORTS: readonly { readonly name: string; readonly reports: readonly Record<string, string | string[]>[]; readonly offered: boolean }[] = [
  { name: "after the lead declined them", reports: [{ "follow-up": ["none"] }], offered: false },
  { name: "after the lead offered one of them", reports: [{ "follow-up": ["Cache the fonts | They block the first paint"] }], offered: false },
  { name: "after the lead's report offered them all", reports: [{}], offered: false },
  { name: "with no report from the lead", reports: [], offered: true },
];
for (const { name, reports, offered } of REPORTS) {
  test(`the merge follow-up of a restarted supervisor ${offered ? "offers" : "does not offer"} the lane's follow-ups ${name}`, async () => {
    const f = await fixture({ at: new Date(1_800_000_000_000).toISOString(), id: "claim-m", evidence: "Load time measured" });
    mkdirSync(laneOutputDir(f.stateDir, f.lane.key), { recursive: true });
    writeFileSync(join(laneOutputDir(f.stateDir, f.lane.key), LANE_SUMMARY_NAME),
      "follow-up: Cache the fonts | They block the first paint\nfollow-up: Measure the mobile page too | Phones load it slower\n");
    for (const values of reports) await f.report(values);
    f.reply.mockClear();

    const deps = depsFor(newWorld(), f.clock, f.stateDir);
    const closed = await deps.registry.patch(f.lane.key, { status: "closed" });
    if (!closed) throw new Error("the lane is registered");
    const finish = taskFinisher({
      writer: { read: async () => ({ id: 1, status: "done", resolution: "completed", criteria: [] }) } as unknown as TaskFinisherDeps["writer"],
      append: (lane, post, anchor) => appendOwnerPost(deps, lane, post, anchor),
      followUps: (lane) => laneFollowUps(f.stateDir, lane, "English"),
    });
    const { lines } = await finish(closed, 1, {
      merges: [{ repo: "acme/app", number: 1, url: "https://github.com/acme/app/pull/1", base: "main", sha: "a".repeat(40) }],
    });
    expect(f.reply).toHaveBeenCalledTimes(1);
    const body = String(f.reply.mock.calls[0]?.[1]);
    expect(body.includes("Cache the fonts")).toBe(offered);
    expect(body.includes("Measure the mobile page too")).toBe(offered);
    expect(lines.join("\n").includes(" follow-ups=2")).toBe(offered);
  });
}
