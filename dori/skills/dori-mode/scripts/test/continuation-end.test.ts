import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { LaneConversationEntry } from "../../../../../src/lib/lane-conversation.ts";
import { claimDone, type FlowDeps, settleContinuations, watchTick } from "../src/done-flow.ts";
import { laneOutputDir } from "../src/lane-files.ts";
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
    finishTask: taskFinisher({ writer, append: async () => ({ appended: false, why: "no report message" }) }),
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
  const run = async (minutes: number, admitted = true) => {
    for (let i = 0; i < minutes; i++) {
      await watchTick(deps, emit, true, async () => admitted);
      await settleContinuations(deps, emit, async () => admitted);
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

test("a continuing lane with a merged pull request and a lane of its own task are still owed a report", async () => {
  const merged = await setup();
  merged.world.prList = [fakePull({ headRefName: `lane/${KEY}`, headRefOid: "abc1234567890", state: "MERGED", mergeCommit: { oid: "def1234567890" } })];
  await merged.deps.registry.patch(KEY, () => ({
    status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "PR", pulls: [{ repo: "acme/app", number: 7, sha: "abc1234567890" }] },
  }));
  const own = await setup({ continues: undefined, parentTask: undefined, task: 7 });
  own.leave("report.md");
  await claimDone(own.deps, own.lane, "report written");
  for (const h of [merged, own]) {
    await h.run(30);
    expect(await h.status()).toBe("closed");
    expect(h.kinds()).toEqual(expect.arrayContaining(["LANE_DONE_CLAIMED", "LANE_CLOSED", "UNREPORTED"]));
    expect(h.owed()).toBe(1);
  }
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
