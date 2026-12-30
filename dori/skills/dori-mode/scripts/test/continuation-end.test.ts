import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { LaneConversationEntry } from "../../../../../src/lib/lane-conversation.ts";
import { conversationPosts } from "../src/conversation-posts.ts";
import { claimDone, type FlowDeps, postLateResults, resultPending, watchTick } from "../src/done-flow.ts";
import { withRecordedTexts } from "../src/lane-continue.ts";
import { laneOutputDir } from "../src/lane-files.ts";
import { postInConversation } from "../src/lane-toodo.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { stalledClaim } from "../src/stalled-claim.ts";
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
    finishTask: taskFinisher({ writer, showOutcome: async () => {}, postInConversation: (posted, post, anchor) => { postInConversation(base, posted, post, anchor); } }),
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
  /** The supervisor's watch sweep and journal tick, once a minute for `minutes`. */
  const run = async (minutes: number, sweep = deps) => {
    for (let i = 0; i < minutes; i++) {
      await watchTick(sweep, emit, true, async () => true);
      await postLateResults(sweep, emit);
      await supervisor.journalTick();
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
  const status = async () => statusOf((await deps.registry.read(KEY))!);
  return { state, world, clock, deps, lane, said, taskCalls, supervisor, emit, run, leave, kinds, status };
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
    expect(h.taskCalls).toEqual([]);
  });
}

test("an answer that is not in the conversation reaches the lead once", async () => {
  const forked = [{ ...entry(0, "assistant", ANSWER), at: T0 - MIN }, ...conversation(PREAMBLE)];
  for (const entries of [conversation(), conversation(PREAMBLE), forked, new Error("the runner is not connected")]) {
    const h = await setup();
    h.said.entries = entries;
    h.leave("report.md");
    await claimDone(h.deps, h.lane, "answered");
    await h.run(180);
    expect(await h.status()).toBe("closed");
    expect(h.kinds()).toEqual(["LANE_ANSWER_MISSING"]);
  }
});

/** The lane's pull request, merged, and the claim that bound it. */
const merge = async (h: Awaited<ReturnType<typeof setup>>) => {
  h.world.prList = [fakePull({ headRefName: `lane/${KEY}`, headRefOid: "abc1234567890", state: "MERGED", mergeCommit: { oid: "def1234567890" } })];
  await h.deps.registry.patch(KEY, () => ({
    status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "PR", pulls: [{ repo: "acme/app", number: 7, sha: "abc1234567890" }] },
  }));
};

test("a continuing lane that merged its pull request shows the result once in its conversation", async () => {
  const h = await setup();
  await merge(h);
  await h.run(180);
  expect(await h.status()).toBe("closed");
  expect(h.kinds()).toEqual(["LANE_DONE_CLAIMED", "LANE_CLOSED", "MERGE_FACT"]);
  const lane = (await h.deps.registry.read(KEY))!;
  expect(conversationPosts(h.state.dir, KEY)).toHaveLength(1);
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
    const deps: FlowDeps = { ...h.deps, stalledClaim: stalledClaim(h.deps) };
    await merge(h);
    const merged = { ...h.world.prList![0]!, baseRefName: base, statusCheckRollup: [green] };
    h.world.prList = [{ ...merged, state: "OPEN", mergeCommit: null }];
    await h.run(10, deps);
    expect(await h.status()).toBe(base === "dev" ? "done-claimed" : "closed");
    expect(h.kinds()[0]).toBe(base === "dev" ? "LANE_DONE_VERIFIED" : "LANE_DONE_CLAIMED");
    expect(conversationPosts(h.state.dir, KEY)).toEqual([]);
    h.world.prList = [merged];
    await h.run(180, deps);
    expect(await h.status()).toBe("closed");
    if (base === "dev") expect(h.kinds()).toEqual(["LANE_DONE_VERIFIED", "LANE_CLOSED", "MERGE_FACT"]);
    expect(conversationPosts(h.state.dir, KEY)).toHaveLength(1);
  }
});

test("a merge result the conversation did not take reaches the lead once, and is awaited in the app until then", async () => {
  const h = await setup();
  await merge(h);
  mkdirSync(join(h.state.dir, "conversation-posts", `${KEY}.json`), { recursive: true });
  await h.run(180);
  expect(await h.status()).toBe("closed");
  expect(h.kinds()).toEqual(["LANE_DONE_CLAIMED", "LANE_CLOSED", "MERGE_FACT", "LANE_RESULT_NOT_POSTED"]);
});

test("the app waits for a merged result for a while after the close, and no longer once it is posted", async () => {
  const h = await setup();
  await merge(h);
  const closedAt = h.clock.now();
  await h.deps.registry.patch(KEY, () => ({ status: "closed", closedAt: new Date(closedAt).toISOString() }));
  const lane = (await h.deps.registry.read(KEY))!;
  expect(resultPending(h.state.dir, lane, closedAt)).toBe(true);
  expect(resultPending(h.state.dir, lane, closedAt + 5 * MIN)).toBe(false);
  postInConversation(h.deps, lane, { subject: "Export", stage: "merged", links: [] }, "merge-1");
  expect(resultPending(h.state.dir, lane, closedAt)).toBe(false);
});

test("a lane of its own task that closed is told to the lead at its close and never again", async () => {
  const h = await setup({ continues: undefined, parentTask: undefined, task: 7 });
  h.leave("report.md");
  await claimDone(h.deps, h.lane, "report written");
  await h.run(10);
  expect(await h.status()).toBe("closed");
  const told = h.kinds();
  expect(told).toEqual(expect.arrayContaining(["LANE_DONE_CLAIMED", "LANE_CLOSED"]));
  await h.run(180);
  expect(h.kinds()).toEqual(told);
});

test("the follow-up work a closed lane suggested reaches the lead once, with its text", async () => {
  for (const patch of [{}, { continues: undefined, parentTask: undefined, task: 7 }]) {
    const h = await setup(patch);
    h.leave("report.md");
    h.leave("summary.md", "follow-up: Cache the fonts | They block the first paint\nfollow-up: Measure the mobile page | Phones load it slower\n");
    await merge(h);
    await h.run(180);
    expect(await h.status()).toBe("closed");
    const lines = (readJournal(h.state.dir).events as { line: string }[]).map(({ line }) => line).filter((line) => line.startsWith("LANE_FOLLOW_UPS "));
    expect(lines).toEqual([expect.stringContaining(` ${patch.task ? "#7 " : ""}1. Cache the fonts (They block the first paint) 2. Measure the mobile page (Phones load it slower): ask the owner`)]);
  }
});
