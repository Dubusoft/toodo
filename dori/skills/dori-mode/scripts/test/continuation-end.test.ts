import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { LaneConversationEntry } from "../../../../../src/lib/lane-conversation.ts";
import { autoReportPoster } from "../src/auto-report.ts";
import { conversationPosts } from "../src/conversation-posts.ts";
import { claimDone, type FlowDeps, resultPending, settleContinuations, watchTick } from "../src/done-flow.ts";
import { withRecordedTexts } from "../src/lane-continue.ts";
import { laneOutputDir } from "../src/lane-files.ts";
import { publishPersonPost } from "../src/lane-state.ts";
import { appendOwnerPost } from "../src/lane-toodo.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { Supervisor } from "../src/supervise.ts";
import { taskFinisher, type TaskFinisherDeps } from "../src/task-finish.ts";
import { depsFor, fakeClock, fakePull, newWorld, readJournal, withState } from "./fakes.ts";

// What the lead hears of a lane that continues a closed one, from its done claim until hours after its close.

const MIN = 60_000;
const T0 = Date.parse("2026-12-03T09:00:00Z");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const KEY = "ap-7-1-c1";
const REPORT = "The export times out because every row opens its own database connection. Raising the pool size fixed it.\n";
const ANSWER = "Every row opened its own connection to the database, so the export ran into its timeout. I tested a larger pool size and that fixed it.";
const PREAMBLE = "Let me look at the logs first.";

const entry = (n: number, kind: "user" | "assistant", text: string): LaneConversationEntry => ({ kind, id: String(n).repeat(16), text, at: T0 + n * 1_000 });
const conversation = (...answers: string[]) => [entry(1, "user", "Why is the export slow?"), ...answers.map((text, i) => entry(i + 2, "assistant", text))];

const setup = async (patch: Partial<Lane> = {}) => {
  const root = withState();
  const state = withState(root.dir); // The installed report lies beside state/, inside this private root.
  cleanups.push(root.done);
  const world = newWorld(), clock = fakeClock(T0 + MIN);
  world.prList = [];
  const base = depsFor(world, clock, state.dir);
  const said: { entries: LaneConversationEntry[] | Error } = { entries: conversation(PREAMBLE, ANSWER) };
  const taskCalls: string[] = [];
  const writer = new Proxy({}, { get: (_, name) => async () => { taskCalls.push(String(name)); throw new Error("no task call expected"); } }) as TaskFinisherDeps["writer"];
  const deps: FlowDeps = {
    ...base,
    ops: {
      ...base.ops, sessions: async () => [],
      conversation: async () => {
        if (said.entries instanceof Error) throw said.entries;
        return { entries: said.entries, more: false, state: null };
      },
    },
    finishTask: taskFinisher({ writer, append: (posted, post, anchor) => appendOwnerPost(base, posted, post, anchor) }),
  };
  const lane: Lane = {
    key: KEY, title: "Export", thread: "none", brief: "/brief.md", done: `pr acme/app lane/${KEY}`, openedAt: new Date(T0).toISOString(),
    runner: "local", continues: "ap-7-1", parentTask: 7, ...patch,
  };
  await deps.registry.write(lane);
  const supervisor = new Supervisor(deps);
  cleanups.unshift(() => { supervisor.close(); });
  let n = 0;
  const emit = async (line: string, id?: string, meta?: Parameters<Supervisor["enqueue"]>[2]) => { supervisor.enqueue(id ?? `event-${++n}`, line, meta); };
  /** The supervisor's watch sweep and report check, once a minute for `minutes`. */
  const run = async (minutes: number, admitted = true, sweep = deps) => {
    for (let i = 0; i < minutes; i++) {
      await watchTick(sweep, emit, true, async () => admitted);
      await settleContinuations(sweep, emit, async () => admitted);
      await supervisor.reportTick();
      clock.at += MIN;
    }
  };
  const leave = (name: string, text = REPORT) => {
    const file = join(laneOutputDir(state.dir, KEY), name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const kinds = () => (readJournal(state.dir).events as { line: string }[]).map(({ line }) => line.split(" ", 1)[0]);
  const owed = () => (readJournal(state.dir).outcomes as { reportedAt?: number }[] | undefined ?? []).filter((o) => o.reportedAt === undefined).length;
  const status = async () => statusOf((await deps.registry.read(KEY))!);
  return { state, world, clock, deps, lane, said, taskCalls, supervisor, emit, run, leave, kinds, owed, status };
};

for (const [name, file, repo] of [["its report", "report.md", true], ["its report, with no repository", "report.md", false], ["not-adopted.md", "not-adopted.md", true]] as const) {
  test(`a continuing lane that answered and closed on ${name} never reaches the lead`, async () => {
    const h = await setup();
    const path = h.leave(file);
    const lane = repo ? h.lane : { ...h.lane, done: `file ${JSON.stringify(path)}` };
    await h.deps.registry.write(lane);
    await claimDone(h.deps, lane, "answered");
    await h.run(1);
    expect(await h.status()).toBe("closed");
    await h.run(180);
    expect(h.kinds()).toEqual([]);
    expect(h.owed()).toBe(0);
    expect(h.taskCalls).toEqual([]);
  });
}

test("an answer that is not in the conversation reaches the lead once and leaves no report owed", async () => {
  const forked = [{ ...entry(0, "assistant", ANSWER), at: T0 - MIN }, ...conversation(PREAMBLE)];
  for (const entries of [conversation(), conversation(PREAMBLE), forked, new Error("the runner is not connected")]) {
    const h = await setup();
    h.said.entries = entries;
    h.leave("report.md");
    await claimDone(h.deps, h.lane, "answered");
    await h.run(180);
    expect(await h.status()).toBe("closed");
    expect(h.kinds()).toEqual(["LANE_ANSWER_MISSING"]);
    expect(h.owed()).toBe(0);
  }
});

/** The lane's pull request, merged, and the claim that bound it. */
const merge = async (h: Awaited<ReturnType<typeof setup>>) => {
  h.world.prList = [fakePull({ headRefName: `lane/${KEY}`, headRefOid: "abc1234567890", state: "MERGED", mergeCommit: { oid: "def1234567890" } })];
  await h.deps.registry.patch(KEY, () => ({
    status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "PR", pulls: [{ repo: "acme/app", number: 7, sha: "abc1234567890" }] },
  }));
};
const report = { subject: "The export no longer times out", title: false, links: [], owner: null, next: null };

test("a continuing lane that merged its pull request shows the result once in its conversation and owes no report", async () => {
  const h = await setup();
  await merge(h);
  await h.run(180);
  expect(await h.status()).toBe("closed");
  expect(h.kinds()).toEqual(["LANE_DONE_CLAIMED", "LANE_CLOSED", "MERGE_FACT"]);
  expect(h.owed()).toBe(0);
  const lane = (await h.deps.registry.read(KEY))!;
  expect(await publishPersonPost(h.deps, lane, report)).toMatchObject({ kind: "duplicate" });
  const shown = withRecordedTexts(h.state.dir, lane, { entries: conversation(ANSWER), more: false, state: null }).entries;
  expect(shown.slice(0, -1)).toEqual(conversation(ANSWER));
  expect(shown.at(-1)).toMatchObject({ kind: "assistant", text: expect.stringContaining("https://github.com/acme/app/pull/7") });
  expect(h.taskCalls).toEqual([]);
});

test("a continuing lane whose close waits for the merge never wakes the lead, and one whose close does not keeps the lead's window", async () => {
  const green = {
    __typename: "CheckRun", name: "ci", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: new Date(T0).toISOString(), completedAt: new Date(T0).toISOString(),
  } as const;
  for (const base of ["dev", "release"]) {
    const h = await setup();
    const deps: FlowDeps = { ...h.deps, autoReport: autoReportPoster(h.deps) };
    await merge(h);
    const merged = { ...h.world.prList![0]!, baseRefName: base, statusCheckRollup: [green] };
    h.world.prList = [{ ...merged, state: "OPEN", mergeCommit: null }];
    await h.run(10, true, deps);
    expect(await h.status()).toBe(base === "dev" ? "done-claimed" : "closed");
    expect(h.kinds()[0]).toBe(base === "dev" ? "LANE_DONE_AUTO_REPORTED" : "LANE_DONE_CLAIMED");
    expect(conversationPosts(h.state.dir, KEY)).toEqual([]);
    h.world.prList = [merged];
    await h.run(180, true, deps);
    expect(await h.status()).toBe("closed");
    if (base === "dev") expect(h.kinds()).toEqual(["LANE_DONE_AUTO_REPORTED", "LANE_CLOSED", "MERGE_FACT"]);
    expect(h.owed()).toBe(0);
    expect(conversationPosts(h.state.dir, KEY)).toHaveLength(1);
  }
});

test("a merge owed since before an update is reported once in the conversation, by the lead or the watch sweep", async () => {
  for (const reports of [true, false]) {
    const h = await setup();
    await merge(h);
    const closedAt = new Date(h.clock.now()).toISOString();
    await h.deps.registry.patch(KEY, () => ({ status: "closed", closedAt }));
    await h.emit(`LANE_CLOSED ${KEY} closed seen-claim toodo=no-task`);
    await h.supervisor.reportTick();
    expect(h.owed()).toBe(1);
    const lane = (await h.deps.registry.read(KEY))!;
    expect(resultPending(h.state.dir, lane, h.clock.now())).toBe(true);
    if (reports) expect(await publishPersonPost(h.deps, lane, report)).toMatchObject({ kind: "posted", stage: "merged", receipt: "written" });
    await h.run(180);
    expect(h.kinds()).toEqual(["LANE_CLOSED"]);
    expect(h.owed()).toBe(0);
    expect(conversationPosts(h.state.dir, KEY)).toHaveLength(1);
    expect(resultPending(h.state.dir, lane, Date.parse(closedAt))).toBe(false);
  }
});

test("a lane of its own task that closed on its report is still owed a report", async () => {
  const h = await setup({ continues: undefined, parentTask: undefined, task: 7 });
  h.leave("report.md");
  await claimDone(h.deps, h.lane, "report written");
  await h.run(30);
  expect(await h.status()).toBe("closed");
  expect(h.kinds()).toEqual(expect.arrayContaining(["LANE_DONE_CLAIMED", "LANE_CLOSED", "UNREPORTED"]));
  expect(h.owed()).toBe(1);
});

test("a report owed since before an update is settled once the lane's machine is back, or after a day without it", async () => {
  for (const back of [true, false]) {
    const h = await setup();
    const report = h.leave("report.md");
    const at = new Date(h.clock.now()).toISOString();
    await h.deps.registry.patch(KEY, () => ({ status: "closed", closedAt: at, receipt: { reported: { report } } }));
    await h.emit(`LANE_DONE_CLAIMED ${KEY} - answered`);
    await h.emit(`LANE_CLOSED ${KEY} closed seen-claim toodo=no-task`);
    await h.run(10, false);
    expect(h.owed()).toBe(1);
    const reminded = h.kinds().filter((kind) => kind === "UNREPORTED").length;
    expect(reminded).toBeGreaterThan(0);
    if (!back) h.clock.at += 24 * 60 * MIN;
    await h.run(1, back);
    const settled = h.kinds();
    await h.run(180, back);
    expect(h.owed()).toBe(0);
    expect(h.kinds()).toEqual(settled);
    expect(settled).not.toContain("LANE_ANSWER_MISSING");
  }
});
