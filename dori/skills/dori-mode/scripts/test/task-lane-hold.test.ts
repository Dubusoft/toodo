import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { LAUNCH_ACTION, laneRuns, ledgerRows } from "../src/autopilot.ts";
import { defaultConfig } from "../src/config.ts";
import { conversationPosts } from "../src/conversation-posts.ts";
import { cancellationOf, closeLane } from "../src/done-close.ts";
import { claimDone, closesAt, type FlowDeps, postLateResults, watchTick } from "../src/done-flow.ts";
import { eventClass } from "../src/event-policy.ts";
import { sendOwnerText } from "../src/lane-continue.ts";
import { endLane } from "../src/lane-end.ts";
import { laneOutputDir } from "../src/lane-files.ts";
import type { LaneOps } from "../src/lane-ops.ts";
import { postInConversation } from "../src/lane-toodo.ts";
import { admitLaunch, hostSummary, placeLaunch } from "../src/launch-service.ts";
import { openOperations, plan, settleOperation } from "../src/operations.ts";
import { checkMachine } from "../src/placement.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { closedLanesOf } from "../src/runner/cleanup.ts";
import { Supervisor } from "../src/supervise.ts";
import { taskFinisher, type TaskFinisherDeps } from "../src/task-finish.ts";
import { depsFor, fakeClock, fakePull, newWorld, readJournal, storePath, taskInput, withState } from "./fakes.ts";

// A lane run for a task, from its done claim on: its task finishes as the claim settles, and the lane stays open for
// its owner's next message.

const MIN = 60_000;
const T0 = Date.parse("2026-12-03T09:00:00Z");
const KEY = "ap-7-1";
const green = {
  __typename: "CheckRun", name: "ci", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS",
  startedAt: new Date(T0).toISOString(), completedAt: new Date(T0).toISOString(),
} as const;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const setup = async (cap = 20) => {
  const root = withState(), state = withState(root.dir);
  cleanups.push(root.done);
  storePath(state.dir);
  const world = newWorld(), clock = fakeClock(T0);
  world.prList = [];
  const base = depsFor(world, clock, state.dir, {
    guard: { ...defaultConfig("/home/test").guard, panesMax: cap },
    placement: { defaultMachine: "local", fallback: ["big"], maxLanes: { local: cap } },
  });
  /** Task 7 as Toodo keeps it, and every write to it in order. */
  const task = { id: 7, status: "in_progress", resolution: null as string | null, note: "", refs: [] as string[], notes: [], criteria: [] };
  const writes: string[] = [];
  const move = (name: string, status: string) => async () => { writes.push(name); task.status = status; return task; };
  const writer = {
    read: async () => structuredClone(task),
    completeTask: async (_id: number, { note }: { note: string }) => { writes.push("complete"); Object.assign(task, { status: "done", resolution: "completed", note }); return { task }; },
    concludeNotAdopted: async (_id: number, note: string) => { writes.push("conclude"); Object.assign(task, { status: "done", resolution: "not_adopted", note }); },
  } as unknown as TaskFinisherDeps["writer"];
  const laneTaskWriter = {
    review: move("review", "in_review"), pause: move("pause", "planned"), resume: move("resume", "in_progress"), backToInProgress: move("back", "in_progress"),
  } as unknown as NonNullable<FlowDeps["laneTaskWriter"]>;
  const revision = { at: 0 };
  /** The deps of a supervisor that just started: it remembers no claim check. */
  const boot = (): FlowDeps => ({
    ...base, claimChecks: new Map(), claimRevision: () => String(revision.at), laneTaskWriter,
    finishTask: taskFinisher({ writer, showOutcome: async () => {}, postInConversation: (posted, post, anchor) => { postInConversation(base, posted, post, anchor); } }),
  });
  const h = { deps: boot() };
  /** Open lane `key` at work on task `id`. */
  const lane = async (key: string, id: number, patch: Partial<Lane> = {}, agent_status = "idle") => {
    world.panes.push({ pane_id: `${key}:p1`, workspace_id: "w", agent: "omo", agent_status });
    await base.registry.write({
      key, title: "Export", thread: "none", brief: join(state.dir, "brief.md"), done: `pr acme/app autopilot/${id}`, pane: `${key}:p1`,
      cwd: `/wt/app-${key}`, openedAt: new Date(T0 - 10_000).toISOString(), status: "working", task: id, runner: "local", omoSession: `ses-${key}`, reportVia: "cli", ...patch,
    });
  };
  await lane(KEY, 7);
  const store = openOperations(base.config);
  const row = plan(store, T0, { lane: "toodo:7", action: LAUNCH_ACTION, target: "1", data: JSON.stringify({ laneKey: KEY }) });
  settleOperation(store, T0, row.id, "verified", `launched ${KEY}`);
  store.close();
  const supervisor = new Supervisor(h.deps);
  cleanups.unshift(() => { supervisor.close(); });
  let n = 0;
  const emit = async (line: string, id?: string, meta?: Parameters<Supervisor["enqueue"]>[2]) => { supervisor.enqueue(id ?? `event-${++n}`, line, meta); };
  const run = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      clock.at += MIN;
      await watchTick(h.deps, emit);
      await postLateResults(h.deps, emit);
      await supervisor.journalTick();
    }
  };
  const read = async (key = KEY) => (await base.registry.read(key))!;
  const output = (name: string, text: string) => {
    const file = join(laneOutputDir(state.dir, KEY), name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const lines = () => (readJournal(state.dir).events as { line: string }[]).map(({ line }) => line);
  const pull = (number: number, patch: object = {}) =>
    fakePull({ number, headRefName: "autopilot/7", headRefOid: String(number).repeat(40), baseRefName: "dev", state: "OPEN", mergeable: "MERGEABLE", mergeCommit: null,
      createdAt: new Date(T0 + number).toISOString(), statusCheckRollup: [green], url: `https://github.com/acme/app/pull/${number}`, ...patch });
  return Object.assign(h, {
    state, world, clock, base, task, writes, boot, lane, run, read, output, lines, pull,
    merged: (number: number) => pull(number, { state: "MERGED", mergeCommit: { oid: `${number}f`.repeat(20) } }),
    github: (...pulls: ReturnType<typeof pull>[]) => { world.prList = pulls; revision.at++; },
    claim: async (evidence: string) => claimDone(h.deps, await read(), evidence),
    ask: async (text: string, id: string) => sendOwnerText(h.deps, await read(), text, id, () => {}),
    attempt: () => {
      const ops = openOperations(base.config);
      try { return JSON.parse(ledgerRows(ops)[0]?.data ?? "{}") as Record<string, unknown>; } finally { ops.close(); }
    },
    urgent: () => lines().filter((line) => eventClass(line) === "lead-urgent"),
  });
};
type World = Awaited<ReturnType<typeof setup>>;

/** The lane claims done on PR 3, which merges a minute later. */
const finish = async (h: World) => {
  h.github(h.pull(3));
  await h.claim("PR 3");
  await h.run(1);
  h.github(h.merged(3));
  await h.run(1);
};

test("a task finishes on the pass after its merge while its lane stays open, and the lane closes 30 minutes after the claim", async () => {
  const h = await setup();
  h.output("summary.md", "what: The export opens one connection.\nhow: The pool is shared.\nresult: The export finishes.\nfollow-up: Share the import's pool | It opens as many connections\n");
  h.github(h.pull(3));
  await h.claim("PR 3");
  await h.run(1);
  expect([h.task.status, closesAt(h.deps, await h.read())]).toEqual(["in_review", undefined]);
  h.github(h.merged(3));
  await h.run(1);
  expect(h.task).toMatchObject({ status: "done", resolution: "completed" });
  expect(h.attempt()).toMatchObject({ outcome: "done", toodo: "done" });
  expect(h.lines().map((line) => line.split(" ", 1)[0])).toEqual([
    "LANE_DONE_VERIFIED", "LANE_FINISHED", "TOODO_TASK_COMPLETED", "LANE_FOLLOW_UPS", "AUTOPILOT_LANE_DONE",
  ]);
  const open = await h.read();
  expect([statusOf(open), closesAt(h.deps, open)]).toEqual(["done-claimed", T0 + 30 * MIN]);
  // Its task may run again at once: the open lane holds nothing back.
  expect(laneRuns([open])).toEqual(new Set());
  await h.run(27);
  expect(statusOf(await h.read())).toBe("done-claimed");
  await h.run(1);
  const closed = await h.read();
  expect(statusOf(closed)).toBe("closed");
  expect(closedLanesOf([closed], undefined).map(({ key }) => key)).toEqual([KEY]);
  expect(h.lines().at(-1)).toStartWith(`LANE_CLOSED ${KEY} closed seen-claim toodo=handed-over`);
  expect(h.writes).toEqual(["review", "complete"]);
  expect(h.urgent().map((line) => line.split(" ", 1)[0])).toEqual(["LANE_FOLLOW_UPS"]);
});

test("a lane with no pull request finishes its task on its report and stays open the same way", async () => {
  const h = await setup();
  h.output("report.md", "# Report\nThe export needs no change.\n");
  await h.claim("reported");
  await h.run(6);
  expect(h.task).toMatchObject({ status: "done", resolution: "completed" });
  expect(statusOf(await h.read())).toBe("done-claimed");
  await h.run(24);
  expect(statusOf(await h.read())).toBe("closed");
  expect(h.writes).toEqual(["review", "complete"]);
});

test("the same lane answers and fixes after its task is finished, over restarts, and neither the task nor the lead hears of it", async () => {
  const h = await setup();
  await finish(h);
  const { task: { note }, writes } = h, wrote = [...writes], heard = h.lines();
  h.deps = h.boot();
  await h.run(10);
  expect(h.lines()).toEqual(heard);

  expect(await h.ask("Does the import do that too?", "t1")).toMatchObject({ ok: true, delivery: "delivered" });
  expect([statusOf(await h.read()), closesAt(h.deps, await h.read())]).toEqual(["working", undefined]);
  await h.run(40);
  await h.claim("answered");
  const answered = h.clock.at;
  await h.run(1);
  expect(closesAt(h.deps, await h.read())).toBe(answered + 30 * MIN);
  h.deps = h.boot();
  await h.run(20);
  expect(h.lines()).toEqual(heard);

  await h.ask("Then fix it there", "t2");
  await h.run(1);
  h.github(h.merged(3), h.pull(4));
  await h.claim("PR 4");
  await h.run(45);
  expect([statusOf(await h.read()), closesAt(h.deps, await h.read())]).toEqual(["done-claimed", undefined]);
  h.github(h.merged(3), h.merged(4));
  await h.run(1);
  expect(statusOf(await h.read())).toBe("closed");
  await h.run(60);

  expect(conversationPosts(h.state.dir, KEY).map(({ text }) => text)).toEqual([expect.stringContaining("/pull/4")]);
  expect(conversationPosts(h.state.dir, KEY)[0]?.text).not.toContain("/pull/3");
  expect(h.writes).toEqual(wrote);
  expect(h.task).toMatchObject({ status: "done", resolution: "completed", note });
  expect(h.urgent()).toEqual([]);
  expect(h.world.ops.filter((o) => o.op === "start")).toEqual([]);
});

test("the owner's end of a waiting task lane closes it as done; an answer it is still working on is given up without touching the task", async () => {
  for (const asked of [false, true]) {
    const h = await setup();
    await finish(h);
    const wrote = [...h.writes];
    if (asked) await h.ask("One more thing", "t1");
    expect(await endLane(h.deps, KEY, "owner")).toEqual({ outcome: "ended" });
    const lane = await h.read();
    expect(statusOf(lane)).toBe("closed");
    expect(cancellationOf(lane)?.by).toBe(asked ? "owner" : undefined);
    await h.run(5);
    if (!asked) expect(h.lines().at(-1)).toStartWith(`LANE_CLOSED ${KEY} closed seen-claim toodo=handed-over`);
    expect([h.task.status, h.writes]).toEqual(["done", wrote]);
    expect(h.urgent()).toEqual([]);
  }
});

test("a failed check after the claim is objected to and a cancelled lane fails its attempt, as for a lane that does not wait", async () => {
  const h = await setup();
  h.github(h.pull(3));
  await h.claim("PR 3");
  await h.run(1);
  h.github(h.pull(3, { statusCheckRollup: [{ ...green, conclusion: "FAILURE" }] }));
  await h.run(1);
  expect(await h.read()).toMatchObject({ status: "not-done" });
  expect((await h.read()).finished).toBeUndefined();
  expect([h.task.status, h.writes]).toEqual(["in_progress", ["review", "back"]]);
  expect(h.urgent().map((line) => line.split(" ", 1)[0])).toEqual(["LANE_NOT_DONE"]);
  const cancelled = await closeLane(h.deps, await h.read(), "given up", { cancelled: { reason: "given up" } });
  expect(cancelled.lines.some((line) => line.startsWith("AUTOPILOT_LANE_FAILED "))).toBe(true);
  expect([statusOf(await h.read()), h.attempt().outcome]).toEqual(["closed", "failed"]);

  // Cancelled while it waits, its finished task and attempt stay as they are.
  const waiting = await setup();
  await finish(waiting);
  const late = await closeLane(waiting.deps, await waiting.read(), "given up", { cancelled: { reason: "given up" } });
  expect(late).toMatchObject({ closed: true });
  expect(late.lines.some((line) => line.startsWith("AUTOPILOT_LANE_FAILED "))).toBe(false);
  expect([waiting.task.status, waiting.attempt().outcome]).toEqual(["done", "done"]);
});

/** Lane KEY and lanes `ids` wait for their owner, KEY the shortest, beside `busy` lanes at work, on `cap` slots. */
const crowded = async (cap: number, ids: readonly number[], busy: number) => {
  const h = await setup(cap);
  await finish(h);
  const { claim } = await h.read();
  for (const [i, id] of ids.entries()) {
    const key = `ap-${id}-1`;
    await h.lane(key, id, {
      done: "pr acme/app autopilot/7", status: "done-claimed", finished: { at: new Date(T0).toISOString(), claim: key },
      claim: { ...claim!, id: key, at: new Date(T0 - (20 - i) * MIN).toISOString() },
    });
  }
  for (let i = 0; i < busy; i++) await h.lane(`ap-5${i}-1`, 50 + i, {}, "working");
  const launch = async (id: number, ops: Partial<LaneOps> = {}) => {
    const deps: FlowDeps = { ...h.deps, ops: { ...h.deps.ops, ...ops } };
    const input = taskInput({ key: `ap-${id}-1`, title: "Next", task: id, done: "closed acme/app#1", briefText: "Do the task.\n" });
    return (await admitLaunch(deps, input, await placeLaunch({ ...deps, workspaceLookup: async () => undefined }, input), () => {})).kind;
  };
  const waiting = async () => (await h.base.registry.open()).filter((lane) => lane.finished).map(({ key }) => key).sort();
  return { h, launch, waiting };
};

test("a launch does not close a lane for the terminal of another start that is not recorded yet", async () => {
  const { h, launch, waiting } = await crowded(6, [31, 32], 2);
  const { start } = h.deps.ops;
  let during: Promise<string> | undefined;
  await launch(41, { start: async (...args) => {
    const started = await start(...args);
    Object.assign(h.world.panes.at(-1)!, { label: args[0].key });
    during = launch(42);
    await during;
    return started;
  } });
  expect(await during).toBe("launched");
  expect(await waiting()).toEqual(["ap-32-1", KEY]);
});

test("a launch that finds the last waiting lane closing for another start waits for it", async () => {
  const { h, launch, waiting } = await crowded(5, [31], 3);
  const { close, observeMachine } = h.deps.ops;
  const looked = Promise.withResolvers<void>();
  let second: Promise<string> | undefined;
  const first = await launch(41, { close: async (...args) => {
    second ??= launch(42, { observeMachine: async (...asked) => {
      const seen = await observeMachine(...asked);
      looked.resolve();
      return seen;
    } });
    await looked.promise;
    return close(...args);
  } });
  expect([first, await second]).toEqual(["launched", "launched"]);
  expect(await waiting()).toEqual([]);
});

test("launches at once close as many of the longest waiting lanes as they need, and none goes to another machine", async () => {
  const h = await setup(6);
  h.world.inspection = { git: undefined };
  await finish(h);
  const { claim } = await h.read();
  const waiting = async (key: string, id: number, minutes: number) =>
    h.lane(key, id, { done: "pr acme/app autopilot/7", status: "done-claimed", claim: { ...claim!, id: key, at: new Date(T0 - minutes * MIN).toISOString() }, finished: { at: new Date(T0).toISOString(), claim: key } });
  await waiting("ap-11-1", 11, 20);
  await waiting("ap-12-1", 12, 10);
  // Lanes with something left to do: one its owner just wrote to, one whose pull request is still open, one at work.
  await waiting("ap-13-1", 13, 25);
  h.world.panes.at(-1)!.agent_status = "working";
  await h.lane("ap-14-1", 14, { status: "done-claimed", claim: { ...claim!, id: "ap-14-1", settled: undefined, at: new Date(T0 - 29 * MIN).toISOString() } });
  await h.lane("ap-15-1", 15, {}, "working");
  h.github(h.merged(3));

  const summary = async () => hostSummary(await checkMachine(h.deps.ops, h.deps.config, "local"), h.state.dir, h.clock.at);
  expect(await summary()).toMatchObject({ ok: true, slots: 4 });
  const inputs = [21, 22].map((id) => taskInput({ key: `ap-${id}-1`, title: "Next", task: id, done: "closed acme/app#1", briefText: "Do the task.\n" }));
  const lookup = { ...h.deps, workspaceLookup: async () => undefined };
  const placed = await Promise.all(inputs.map((input) => placeLaunch(lookup, input)));
  expect(placed.map(({ target }) => target)).toEqual(["local", "local"]);
  const outcomes = await Promise.all(inputs.map((input, i) => admitLaunch(h.deps, input, placed[i]!, () => {})));
  expect(outcomes.map(({ kind }) => kind)).toEqual(["launched", "launched"]);
  const open = async () => (await h.base.registry.open()).map(({ key }) => key).sort();
  expect(await open()).toEqual(["ap-13-1", "ap-14-1", "ap-15-1", "ap-21-1", "ap-22-1", KEY]);
  expect(cancellationOf(await h.read("ap-11-1"))).toBeUndefined();
  expect(h.world.panes).toHaveLength(6);
});
