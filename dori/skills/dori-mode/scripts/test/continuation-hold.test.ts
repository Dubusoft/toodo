import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { autoReportPoster } from "../src/auto-report.ts";
import { conversationPosts } from "../src/conversation-posts.ts";
import { claimDone, type FlowDeps, heldUntil, settleContinuations, watchTick } from "../src/done-flow.ts";
import { laneLinks, runContinuation, sendOwnerText, sendToClosedLane } from "../src/lane-continue.ts";
import { endLane } from "../src/lane-end.ts";
import { laneOutputDir } from "../src/lane-files.ts";
import { type LaneOps, LaneOpsError, type StartInput } from "../src/lane-ops.ts";
import { appendOwnerPost } from "../src/lane-toodo.ts";
import { cancellationOf } from "../src/done-close.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { closedLanesOf } from "../src/runner/cleanup.ts";
import { HUB_FILE } from "../src/runner/hub.ts";
import { Supervisor } from "../src/supervise.ts";
import { taskFinisher, type TaskFinisherDeps } from "../src/task-finish.ts";
import { depsFor, fakeClock, fakePull, newWorld, readJournal, storePath, withState } from "./fakes.ts";
import { enrollRunners } from "./runner-guard-world.ts";

// A lane that continues a closed one, from its done claim on: how long it waits for its owner's next message.

const MIN = 60_000;
const T0 = Date.parse("2026-12-03T09:00:00Z");
const CLOSED = "ap-7-1", KEY = "ap-7-1-c1", NEXT = "ap-7-1-c2";
const ANSWER = "Every row opened its own connection to the database, so the export ran into its timeout.\n";
const green = {
  __typename: "CheckRun", name: "ci", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS",
  startedAt: new Date(T0).toISOString(), completedAt: new Date(T0).toISOString(),
} as const;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

/** Closed lane `ap-7-1` and its open continuation `ap-7-1-c1`, started by the owner's first text. */
const setup = async (maxLanes = 20) => {
  const root = withState(), state = withState(root.dir);
  cleanups.push(root.done);
  storePath(state.dir);
  enrollRunners(state.dir, "local");
  const db = new Database(join(state.dir, HUB_FILE));
  db.query("UPDATE runners SET workspaces = ? WHERE label = ?")
    .run(JSON.stringify({ declared: [{ repo: "acme/app", path: "/repos/app" }], detected: [], worktreeRoot: "/wt" }), "local");
  db.close();
  const world = newWorld(), clock = fakeClock(T0);
  world.sessionFork = true;
  world.prList = [];
  const base = depsFor(world, clock, state.dir, { placement: { defaultMachine: "local", fallback: [], maxLanes: { local: maxLanes } }, autoReport: "final" });
  const ops: LaneOps = {
    ...base.ops, exists: async (_machine, paths) => paths.map(() => false), connected: async () => true, sessions: async () => [],
    conversation: async () => ({
      entries: [{ kind: "user", id: "1".repeat(16), text: "Why?", at: clock.at }, { kind: "assistant", id: "2".repeat(16), text: ANSWER, at: clock.at }],
      more: false, state: null, fork: { session: "ses-1", tokens: 90_000 },
    }),
  };
  const writer = new Proxy({}, { get: () => async () => { throw new Error("no task call expected"); } }) as TaskFinisherDeps["writer"];
  const revision = { at: 0 };
  /** The deps of a supervisor that just started: it remembers no claim check. */
  const boot = (): FlowDeps => ({
    ...base, ops, claimChecks: new Map(), claimRevision: () => String(revision.at), autoReport: autoReportPoster(base),
    finishTask: taskFinisher({ writer, append: (posted, post, anchor) => appendOwnerPost(base, posted, post, anchor) }),
  });
  const h = { deps: boot() };
  const closed: Lane = {
    key: CLOSED, title: "Export", thread: "none", brief: join(state.dir, "old-brief.md"), done: "pr acme/app autopilot/7",
    openedAt: new Date(T0 - 10_000).toISOString(), closedAt: new Date(T0 - 5_000).toISOString(), status: "closed", task: 7, runner: "local",
    omoSession: "ses-1", reportVia: "cli",
  };
  writeFileSync(closed.brief, "The original work.\n");
  await base.registry.write(closed);
  await sendToClosedLane(h.deps, closed, "Why is it slow?", "t1", () => {});
  await runContinuation(h.deps, CLOSED);
  // Its report is written straight to where a managed lane's runner would ship it.
  await base.registry.patch(KEY, { fileRun: undefined });
  const idle = (key = KEY) => base.registry.read(key).then((lane) => { world.panes.find((p) => p.pane_id === lane?.pane)!.agent_status = "idle"; });
  await idle();
  const supervisor = new Supervisor(h.deps);
  cleanups.unshift(() => { supervisor.close(); });
  let n = 0;
  const emit = async (line: string, id?: string, meta?: Parameters<Supervisor["enqueue"]>[2]) => { supervisor.enqueue(id ?? `event-${++n}`, line, meta); };
  const sweep = async () => {
    await watchTick(h.deps, emit);
    await settleContinuations(h.deps, emit, async () => true);
    await supervisor.reportTick();
  };
  /** The owner's text; a lane that is to continue it is only recorded, as `runContinuation` starts it. */
  const send = (to: Lane, text: string, id: string, deps = h.deps) => sendOwnerText(deps, to, text, id, () => {});
  /** One sweep a minute for `minutes`. */
  const run = async (minutes: number) => { for (let i = 0; i < minutes; i++) { clock.at += MIN; await sweep(); } };
  const read = async (key = KEY) => (await base.registry.read(key))!;
  /** The lane answers and claims done, as it does on every text. */
  const answer = async (evidence: string) => {
    const file = join(laneOutputDir(state.dir, KEY), "report.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ANSWER);
    await claimDone(h.deps, await read(), evidence);
    await idle();
  };
  const kinds = () => (readJournal(state.dir).events as { line: string }[]).map(({ line }) => line.split(" ", 1)[0]);
  const owed = () => (readJournal(state.dir).outcomes as { reportedAt?: number }[] | undefined ?? []).filter((o) => o.reportedAt === undefined).length;
  const starts = () => world.ops.filter((o) => o.op === "start").map((o) => (o.args as StartInput).key);
  const typed = (text: string) => world.ops.filter((o) => o.op === "send" && (o.args as { text: string }).text === text).length;
  const pull = (number: number, patch: object = {}) =>
    fakePull({ number, headRefName: `lane/${KEY}`, headRefOid: String(number).repeat(40), baseRefName: "dev", state: "OPEN", mergeable: "MERGEABLE", mergeCommit: null,
      createdAt: new Date(T0 + number).toISOString(), statusCheckRollup: [green], url: `https://github.com/acme/app/pull/${number}`, ...patch });
  const merged = (number: number) => pull(number, { state: "MERGED", mergeCommit: { oid: `${number}f`.repeat(20) } });
  /** Shows GitHub's PRs as `pulls`, as the supervisor's PR follow hears of a change. */
  const github = (...pulls: ReturnType<typeof pull>[]) => { world.prList = pulls; revision.at++; };
  return Object.assign(h, { state, world, clock, closed, boot, idle, send, run, read, answer, kinds, owed, starts, typed, pull, merged, github });
};

test("one lane answers every text until its owner has written nothing for 30 minutes after its last claim, also over a restart", async () => {
  const h = await setup();
  await h.answer("answer 1");
  await h.run(29);
  expect(heldUntil(h.deps, await h.read())).toBe(T0 + 30 * MIN);
  expect(await h.send(await h.read(), "And the import?", "t2")).toMatchObject({ ok: true, delivery: "delivered" });
  expect(statusOf(await h.read())).toBe("working");
  await h.run(5);
  expect(heldUntil(h.deps, await h.read())).toBeUndefined();
  await h.answer("answer 2");
  h.deps = h.boot();
  await h.run(20);
  // A text sent from the page of the closed lane goes to the same lane.
  expect(await h.send(h.closed, "And now?", "t3")).toMatchObject({ ok: true, laneKey: KEY });
  await h.run(1);
  await h.answer("answer 3");
  h.deps = h.boot();
  await h.run(29);
  expect(statusOf(await h.read())).toBe("done-claimed");
  await h.run(1);
  expect(statusOf(await h.read())).toBe("closed");
  expect(h.starts()).toEqual([KEY]);
  expect([h.typed("And the import?"), h.typed("And now?")]).toEqual([1, 1]);
  await h.run(180);
  expect(h.kinds()).toEqual([]);
});

test("a waiting lane's pull requests merge as before, its answers in between stay quiet, and it never closes on an open one", async () => {
  const h = await setup();
  h.github(h.pull(3));
  await h.answer("PR 3");
  await h.run(2);
  expect(conversationPosts(h.state.dir, KEY)).toEqual([]);
  h.github(h.merged(3));
  await h.run(1);
  expect(statusOf(await h.read())).toBe("done-claimed");
  expect(conversationPosts(h.state.dir, KEY).map(({ text }) => text)).toEqual([expect.stringContaining("/pull/3")]);
  expect(h.owed()).toBe(0);
  const heard = h.kinds();
  expect(heard).toEqual(["LANE_DONE_AUTO_REPORTED"]);

  await h.send(await h.read(), "What changed?", "t2");
  await h.run(1);
  await h.answer("answered after the merge");
  await h.run(10);
  expect(h.kinds()).toEqual(heard);

  await h.send(await h.read(), "Fix the import too", "t3");
  await h.run(1);
  h.github(h.merged(3), h.pull(4));
  await h.answer("PR 4");
  await h.run(45);
  expect(statusOf(await h.read())).toBe("done-claimed");
  h.github(h.merged(3), h.merged(4));
  await h.run(1);
  expect(statusOf(await h.read())).toBe("closed");
  await h.run(180);
  expect(h.kinds().filter((kind) => kind === "LANE_DONE_CLAIMED" || kind === "LANE_NOT_DONE" || kind === "UNREPORTED")).toEqual([]);
  expect(h.owed()).toBe(0);
  expect(conversationPosts(h.state.dir, KEY).at(-1)?.text).toContain("/pull/4");
});

test("an answer after the lane's pull request merged ends the wait without a word to the lead", async () => {
  const h = await setup();
  h.github(h.pull(3));
  await h.answer("PR 3");
  await h.run(1);
  h.github(h.merged(3));
  await h.run(1);
  const heard = h.kinds();
  await h.send(await h.read(), "What changed?", "t2");
  await h.run(1);
  await h.answer("answered after the merge");
  await h.run(31);
  expect(statusOf(await h.read())).toBe("closed");
  await h.run(180);
  expect(h.kinds().filter((kind) => kind !== "MERGE_FACT")).toEqual(heard);
  expect(conversationPosts(h.state.dir, KEY)).toHaveLength(1);
});

test("a machine with no free slot closes only the lane that has waited longest, never one at work or with a pull request to merge", async () => {
  const h = await setup(4);
  await h.answer("answer");
  const first = await h.read();
  const lane = async (key: string, minutes: number, patch: Partial<Lane> = {}, agent_status = "idle") => {
    h.world.panes.push({ pane_id: `${key}:p1`, workspace_id: "w", agent: "omo", agent_status });
    const { tab: _tab, ...rest } = first;
    await h.deps.registry.write({ ...rest, key, pane: `${key}:p1`, done: `pr acme/app lane/${key}`, claim: { ...first.claim!, id: key, at: new Date(T0 + minutes * MIN).toISOString() }, ...patch });
    const file = join(laneOutputDir(h.state.dir, key), "report.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ANSWER);
  };
  const pulls = [{ repo: "acme/app", number: 3, sha: "3".repeat(40) }];
  await lane("ap-8-1-c1", -4, {}, "working");
  await lane("ap-8-2-c1", -3, { claim: { ...first.claim!, id: "pr", at: new Date(T0 - 3 * MIN).toISOString(), pulls } });
  h.github(h.pull(3, { headRefName: "lane/ap-8-2-c1" }));
  await h.run(1);
  const open = async () => (await h.deps.registry.open()).map(({ key }) => key).sort();
  expect(await open()).toEqual([KEY, "ap-8-1-c1", "ap-8-2-c1"]);
  await lane("ap-8-3-c1", 1);
  await h.run(1);
  expect(await open()).toEqual(["ap-8-1-c1", "ap-8-2-c1", "ap-8-3-c1"]);
  await h.run(3);
  expect(await open()).toEqual(["ap-8-1-c1", "ap-8-2-c1", "ap-8-3-c1"]);
});

test("a text sent while the lane closes starts the lane that continues it, once", async () => {
  const h = await setup();
  await h.answer("answer");
  await h.run(29);
  const lane = await h.read();
  const late: Promise<unknown>[] = [];
  const { close } = h.deps.ops;
  h.deps = { ...h.deps, ops: { ...h.deps.ops, close: async (...args: Parameters<LaneOps["close"]>) => {
    late.push(h.send(lane, "One more thing", "t2"));
    return close(...args);
  } } };
  await h.run(1);
  expect(await Promise.all(late)).toEqual([{ ok: true, delivery: "starting", laneKey: NEXT }]);
  await runContinuation(h.deps, KEY);
  // The app asks again under the same id.
  expect(await h.send(lane, "One more thing", "t2").then(() => h.starts())).toEqual([KEY, NEXT]);
  expect(h.typed("One more thing")).toBe(0);
});

test("a text already on its way when the wait ends keeps the lane open for it", async () => {
  const h = await setup();
  await h.answer("answer");
  await h.run(29);
  const { send } = h.deps.ops;
  let swept = false;
  const ops: LaneOps = { ...h.deps.ops, send: async (...args) => {
    if (!swept) { swept = true; await h.run(2); }
    return send(...args);
  } };
  expect(await h.send(await h.read(), "One more thing", "t2", { ...h.deps, ops })).toMatchObject({ ok: true, delivery: "delivered" });
  expect(statusOf(await h.read())).toBe("working");
  expect([h.typed("One more thing"), h.starts()]).toEqual([1, [KEY]]);
});

test("a text that may have reached a lane before it closed is never sent to another, and says so", async () => {
  for (const outcome of ["no answer", "timed out"]) {
    const h = await setup();
    const lane = await h.read();
    const send: LaneOps["send"] = async (_lane, _text, opts) => {
      if (outcome === "no answer") { opts?.onPending?.(); return "unconfirmed"; }
      opts?.onFailed?.("RUNNER_LANE_RPC_ONLY not typed: rpc unavailable: omo thread send timed out after 20000 ms");
      return "failed";
    };
    await h.send(lane, "Is it done?", "t2", { ...h.deps, ops: { ...h.deps.ops, send } });
    await h.deps.registry.patch(KEY, { status: "closed", closedAt: new Date(T0).toISOString() });
    expect(await h.send(await h.read(), "Is it done?", "t2")).toEqual({ ok: true, delivery: "unconfirmed" });
    expect(await h.send(h.closed, "Is it done?", "t2")).toEqual({ ok: true, delivery: "unconfirmed" });
    expect(laneLinks(h.state.dir, lane)?.continuedIn).toBeUndefined();
  }
});

test("a lane whose terminal is gone does not wait, and a text before the sweep finds that out goes to a new lane", async () => {
  for (const swept of [true, false]) {
    const h = await setup();
    await h.answer("answer");
    await h.run(5);
    const lane = await h.read();
    h.world.panes = [];
    if (swept) {
      await h.run(1);
      expect(statusOf(await h.read())).toBe("closed");
    }
    const send: LaneOps["send"] = async (_lane, _text, opts) => { opts?.onFailed?.(`RUNNER_LANE_ABSENT ${KEY} pane is gone`); return "failed"; };
    const deps = { ...h.deps, ops: { ...h.deps.ops, send } };
    expect(await h.send(lane, "Still there?", "t2", deps)).toEqual({ ok: true, delivery: "starting", laneKey: NEXT });
    expect(statusOf(await h.read())).toBe("closed");
    expect(cancellationOf(await h.read())).toBeUndefined();
  }
});

test("a pane list its runner cannot give does not end the wait", async () => {
  const h = await setup();
  await h.answer("answer");
  h.deps = { ...h.deps, ops: { ...h.deps.ops, panes: async () => { throw new LaneOpsError("RUNNER_UNAVAILABLE", "local", "away"); } } };
  await h.run(5);
  expect(statusOf(await h.read())).toBe("done-claimed");
});

test("the owner's end of a waiting lane closes it as done and leaves its worktree to the cleanup; one with an open pull request is given up", async () => {
  for (const open of [undefined, "dev", "release"]) {
    const h = await setup();
    if (open) h.github(h.pull(3, { baseRefName: open }));
    await h.answer("answer");
    await h.run(1);
    expect(await endLane(h.deps, KEY, "owner")).toEqual({ outcome: "ended" });
    const lane = await h.read();
    expect(statusOf(lane)).toBe("closed");
    if (open) {
      expect(cancellationOf(lane)).toMatchObject({ by: "owner" });
      expect(closedLanesOf([lane], undefined)).toEqual([]);
    } else {
      expect(cancellationOf(lane)).toBeUndefined();
      expect(closedLanesOf([lane], undefined).map(({ key }) => key)).toEqual([KEY]);
      await h.run(5);
      expect(h.kinds()).toEqual([]);
    }
  }
});
