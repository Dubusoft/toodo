import { expect, spyOn, test, onTestFinished } from "bun:test";

import { depsFor, fakeClock, newWorld, withState } from "../test/fakes.ts";
import { OutcomeTracking, pendingReported, publishedUnreported, unreported } from "./lane-outcomes.ts";
import { finalReportRefusal, messageMain } from "./message-cli.ts";
import { ToodoChat } from "./messenger/toodo-chat.ts";
import type { Lane } from "./registry.ts";
import { JournalCore } from "./supervise-journal.ts";

const fixture = async (claim?: Lane["claim"], effectKey = true) => {
  const state = withState();
  onTestFinished(state.done);
  const clock = fakeClock(1_800_000_000_000);
  const deps = depsFor(newWorld(), clock, state.dir);
  const lane = { key: "alpha", title: "Measure load time", thread: "none", task: 1, brief: "brief.md",
    done: "report report.md", openedAt: new Date(clock.now()).toISOString(), ...(claim ? { claim } : {}) } as const;
  await deps.registry.write(lane);
  const capabilities = spyOn(ToodoChat.prototype, "capabilities").mockResolvedValue({ effectKey, statusLine: false, takeIds: false });
  const taskThread = spyOn(ToodoChat.prototype, "taskThread").mockImplementation(async (taskId) => ({ kind: "thread", id: taskId }));
  const reply = spyOn(ToodoChat.prototype, "reply").mockImplementation(async (place, body) =>
    ({ place, body, id: place.id, author: "agent", attachments: [] }));
  onTestFinished(() => { capabilities.mockRestore(); taskThread.mockRestore(); reply.mockRestore(); });
  const report = async (extra: Record<string, string> = {}) => {
    const values: Record<string, string> = { text: "Load time measured", owner: "none", next: "none", ...extra };
    const opt = (name: string): string | undefined => values[name];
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

test("dori reported takes --what, --how and --result together: a part is a usage error, all three post the summary lines", async () => {
  const f = await fixture({ at: new Date(1_800_000_000_000).toISOString(), id: "claim-s", evidence: "Load time measured" });
  await expect(f.report({ what: "Measured the page load" })).rejects.toThrow(/^--what, --how and --result go together/);
  await expect(f.report({ what: "Measured the page load", how: "Timed ten loads" })).rejects.toThrow(/^--what, --how and --result go together/);
  expect(f.reply).not.toHaveBeenCalled();
  const posted = await f.report({ what: "Measured the page load", how: "Timed ten loads in a browser", result: "It loads in under two seconds" });
  expect(posted.code).toBe(0);
  expect(String(f.reply.mock.calls[0]?.[1]).split("\n").slice(1, 4))
    .toEqual(["What: Measured the page load", "How: Timed ten loads in a browser", "Result: It loads in under two seconds"]);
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
