import { afterEach, expect, test } from "bun:test";

import { ATTEMPT_IN_FLIGHT_MS, CiFollowUp, type CiReview, deliverLaneMessages, MERGE_VERIFY } from "../src/ci-follow.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import type { OpenPull } from "../src/github-events.ts";
import type { GitHubPull } from "../src/github-types.ts";
import { laneOps } from "../src/lane-ops.ts";
import { OUTCOME_KEEP_MS } from "../src/lane-outcomes.ts";
import { ackLaneMessage, openLaneMessages, queueLaneMessage } from "../src/lane-messages.ts";
import { openOperations, plan, settleOperation } from "../src/operations.ts";
import type { Lane } from "../src/registry.ts";
import type { ReviewReceipt } from "../src/review-receipt.ts";
import { RunnerCalls, type RunnerCall, RunnerUnavailable } from "../src/runner/call.ts";
import { COMMAND_RETENTION_MS, resolveInterrupted } from "../src/runner/durability.ts";
import { omoSendKey, sendMessageId } from "../src/runner/omo-send.ts";
import { DEFAULT_POLICY } from "../src/runner/policy.ts";
import { runnerEvent, type RunnerEventBodies } from "../src/runner/protocol.ts";
import { commandDispatcher } from "../src/runner/serve.ts";
import { type CommandRecord, RunnerState } from "../src/runner/state.ts";
import { RETENTION } from "../src/store.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

// B6: deliverLaneMessages through the REAL commandDispatcher. The runner stores a failed cmdId and replays it, so a
// retry of a definitively failed send needs a new attempt id (op:<operationId>:<attempt>) to reach the effect again.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const lane: Lane = { key: "demo-lane", title: "demo", thread: "discord:111/222", pane: "w:p1", brief: "/b.md", done: "x", cwd: "/repo", openedAt: new Date(T0).toISOString() };
const idle = { pane_id: "w:p1", workspace_id: "w", agent: "omo", agent_status: "idle" };

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

/** The dispatcher's command table in memory: the same recordIntent / recordResult contract as RunnerState. */
const memoryState = (): RunnerState => {
  const rows = new Map<string, CommandRecord>();
  return {
    recordIntent: (intent: Pick<CommandRecord, "cmdId" | "cmdSeq" | "type" | "key" | "epoch">) => {
      const existing = rows.get(intent.cmdId);
      if (existing) return { fresh: false as const, existing };
      rows.set(intent.cmdId, { ...intent, state: "intent", at: T0, updatedAt: T0 });
      return { fresh: true as const };
    },
    recordResult: (cmdId: string, state: "verified" | "failed" | "ambiguous", result: string, value?: CommandRecord["resultValue"]) => {
      const row = rows.get(cmdId);
      if (!row) throw new Error(`no intent for ${cmdId}`);
      rows.set(cmdId, { ...row, state, result, ...(value !== undefined ? { resultValue: value } : {}) });
    },
    observeEpoch: () => {},
    maxEpoch: () => 1,
  } as unknown as RunnerState;
};

type Refuse = "throw" | "verdict";

const setup = async (refuse: Refuse) => {
  const s = withState();
  cleanups.push(s.done);
  const world = newWorld();
  world.panes = [{ ...idle }];
  const base = depsFor(world, fakeClock(T0), s.dir, {});
  await base.registry.update(lane.key, () => lane);

  const effectCmdIds: string[] = [];
  const effectTexts: string[] = [];
  const control = { busy: true };
  const published: RunnerEventBodies["cmd.result"][] = [];
  const waiting = new Map<string, (body: RunnerEventBodies["cmd.result"]) => void>();
  const dispatch = commandDispatcher({
    state: memoryState(), policy: DEFAULT_POLICY, realpath: (p) => p, log: () => {},
    publish: (body) => { published.push(body); waiting.get(body.cmdId)?.(body); },
    effects: {
      "lane.send": async (command) => {
        effectCmdIds.push(command.body.cmdId);
        effectTexts.push(command.body.text);
        if (control.busy && refuse === "throw") throw new Error("input line busy");
        if (control.busy) return { detail: "refused", result: { delivery: "failed", refusal: "input line busy" } };
        return { detail: "typed", result: { delivery: "delivered" } };
      },
    },
  });
  let cmdSeq = 0;
  const call: RunnerCall = {
    connected: () => true,
    query: async () => { throw new Error("no query in this test"); },
    call: async (_label, type, body, opts) => {
      const cmdId = opts?.cmdId ?? `auto:${++cmdSeq}`;
      const answered = new Promise<RunnerEventBodies["cmd.result"]>((resolve) => { waiting.set(cmdId, resolve); });
      dispatch({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq: ++cmdSeq, type, body: { cmdId, ...body } });
      const r = await answered;
      return (r.state === "verified" ? r : { cmdId, state: r.state, detail: r.detail }) as never;
    },
  };
  const deps: FlowDeps = { ...base, ops: { ...base.ops, send: laneOps(call, { now: () => T0 }).send } };
  const ops = openOperations(deps.config);
  const messages = openLaneMessages(deps.config);
  cleanups.push(() => { ops.close(); messages.close(); });
  queueLaneMessage(messages, T0, { id: "ci-acme-app-7-abcdef1", lane: lane.key, subject: "acme/app#7@abcdef1", text: "[system] CI is failing" });
  return { deps, ops, messages, control, effectCmdIds, effectTexts, published };
};

// Gate 2 B6-R2: the runner typed the text and recorded it verified, but its cmd.result never reached the supervisor and
// the real RunnerCalls timeout fired. That is an uncertain send, not a refusal: no new attempt id, nothing typed twice.
test("a lane message whose send ran but whose result was lost is never typed again under a new attempt id", async () => {
  const t = await setup("verdict");
  t.control.busy = false;
  let fireTimeout: (() => void) | undefined;
  let dropReply = true;
  const calls: RunnerCalls = new RunnerCalls({
    accept: {
      connected: () => true,
      control: () => true,
      command: (_label: string, type: string, body: unknown) => {
        void dispatch({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq: t.published.length + 1, type, body } as never);
        return 1 as never;
      },
    } as never,
    proto: () => undefined,
    now: () => T0,
    timers: { set: (fn) => { fireTimeout = fn; return 1; }, clear: () => {} },
    log: () => {},
  });
  const dispatch = commandDispatcher({
    state: memoryState(), policy: DEFAULT_POLICY, realpath: (p) => p, log: () => {},
    publish: (body) => {
      t.published.push(body);
      if (dropReply) { dropReply = false; fireTimeout?.(); return; }
      calls.onEvent("local", { type: "cmd.result", body } as never);
    },
    effects: {
      "lane.send": async (command) => {
        t.effectCmdIds.push(command.body.cmdId);
        return { detail: "typed", result: { delivery: "delivered" } };
      },
    },
  });
  const deps: FlowDeps = { ...t.deps, ops: { ...t.deps.ops, send: laneOps(calls, { now: () => T0 }).send } };
  const emit = (): void => {};

  await deliverLaneMessages(deps, t.ops, t.messages, emit);
  expect(t.effectCmdIds).toHaveLength(1);
  expect(t.published[0]).toMatchObject({ state: "verified" });
  expect(t.messages.get("ci-acme-app-7-abcdef1")?.blocked ?? "").not.toContain("send failed");

  await deliverLaneMessages(deps, t.ops, t.messages, emit);
  expect(t.effectCmdIds).toHaveLength(1);
});

for (const refuse of ["throw", "verdict"] as const) {
  test(`a lane message refused while the input is busy is delivered on the next pass once it clears (${refuse}), under a new attempt id`, async () => {
    const t = await setup(refuse);
    const emit = (): void => {};
    await deliverLaneMessages(t.deps, t.ops, t.messages, emit);
    expect(t.messages.get("ci-acme-app-7-abcdef1")).toMatchObject({ state: "queued", blocked: expect.stringContaining("send failed") });
    expect(t.effectCmdIds).toHaveLength(1);

    t.control.busy = false;
    await deliverLaneMessages(t.deps, t.ops, t.messages, emit);
    expect(t.effectCmdIds).toHaveLength(2);
    expect(t.effectCmdIds[1]).not.toBe(t.effectCmdIds[0]);
    expect(t.effectCmdIds).toEqual([
      "op:demo-lane/lane-message/ci-acme-app-7-abcdef1:1",
      "op:demo-lane/lane-message/ci-acme-app-7-abcdef1:2",
    ]);
    expect(t.messages.get("ci-acme-app-7-abcdef1")).toMatchObject({ state: "delivered" });

    // Delivered: a further pass types nothing more.
    await deliverLaneMessages(t.deps, t.ops, t.messages, emit);
    expect(t.effectCmdIds).toHaveLength(2);
  });
}

const MESSAGE = "ci-acme-app-7-abcdef1";
const OPERATION = `demo-lane/lane-message/${MESSAGE}`;
const CMD = `op:${OPERATION}:1`;

for (const both of [false, true]) for (const [cut, fenced] of [
  ["before intent", false], ["before omo", false], ["after omo", false], ["before omo", true], ["after omo", true],
] as const) {
  const when = `${both ? "both processes" : "runner"} restart ${cut}${fenced ? " with the retry fenced off" : ""}`;
  test(`${when}: one RPC delivery and no stale alert`, async () => {
    const s = withState();
    cleanups.push(s.done);
    const clock = fakeClock(T0);
    const world = newWorld();
    world.panes = [{ ...idle }];
    const base = depsFor(world, clock, s.dir, {});
    await base.registry.update(lane.key, () => lane);
    const events: string[] = [];
    const sent: string[] = [];
    const taken = new Map<string, string>();
    const reached = Promise.withResolvers<void>();
    const never = new Promise<never>(() => {});
    const resumed = Promise.withResolvers<void>();
    let rebooted = false;
    let state = new RunnerState(s.dir, clock);
    cleanups.push(() => state.close());
    const head = { runner: "local", gen: 1, epoch: 1 };
    let calls: RunnerCalls;
    const publish = (body: RunnerEventBodies["cmd.result"]) =>
      calls.onEvent("local", runnerEvent(head, 1, "cmd.result", body));
    const dispatcher = () => commandDispatcher({
      rpcSend: () => true,
      state, policy: DEFAULT_POLICY, realpath: (p) => p, log: () => {}, publish,
      effects: {
        "lane.send": async ({ body }) => {
          if (!rebooted && cut === "before omo") return never;
          if (rebooted) await resumed.promise;
          const key = omoSendKey(body.key, body.text, sendMessageId(body.cmdId));
          if (!taken.has(key)) taken.set(key, body.text);
          if (!rebooted) return never;
          return { detail: "sent rpc", result: { delivery: "delivered" } };
        },
      },
    });
    let dispatch = dispatcher();
    const boot = () => {
      let timeout: () => void;
      calls = new RunnerCalls({
        now: clock.now, log: () => {}, proto: () => undefined,
        timers: { set: (fn) => { timeout = fn; }, clear: () => {} },
        accept: {
          connected: () => true, control: () => true,
          command: (_, type, body) => {
            if (!("cmdId" in body) || typeof body.cmdId !== "string") throw new Error("missing command id");
            sent.push(body.cmdId);
            if (rebooted || cut !== "before intent") {
              dispatch({ v: 1, ...head, cmdSeq: sent.length, type, body });
            }
            if (!rebooted) reached.resolve();
            if (sent.length > 2) resumed.resolve();
            else if (rebooted || !both) timeout();
            return sent.length;
          },
        },
      });
      const deps = { ...base, ops: { ...base.ops, send: laneOps(calls, clock).send } };
      const ops = openOperations(deps.config);
      const messages = openLaneMessages(deps.config);
      cleanups.push(() => { ops.close(); messages.close(); });
      return { ops, messages, pass: () => deliverLaneMessages(deps, ops, messages, (_, line) => events.push(line)) };
    };
    const first = boot();
    queueLaneMessage(first.messages, T0, { id: MESSAGE, lane: lane.key, subject: "checks", text: "CI failed" });
    const attempt = first.pass();
    await (both ? reached.promise : attempt);
    expect(first.ops.get(OPERATION)?.state).toBe("attempted");
    expect(first.messages.get(MESSAGE)?.state).toBe("queued");
    state.close();
    rebooted = true;
    state = new RunnerState(s.dir, clock);
    dispatch = dispatcher();
    const next = both ? boot() : first;
    // The new supervisor's first command can reach the runner before the retry runs.
    if (fenced) state.observeEpoch(head.epoch = 2);
    await resolveInterrupted({
      state, now: clock.now, retry: dispatch.retry, publish, sendReady: () => "ready", waiting: new Set(),
      recorded: () => undefined, started: () => {}, observeLane: async () => ({ seen: "unknown" }),
    });
    if (!fenced) {
      clock.at += ATTEMPT_IN_FLIGHT_MS;
      await next.pass();
      expect(next.ops.get(OPERATION)?.state).toBe("attempted");
      expect(next.messages.get(MESSAGE)?.state).toBe("queued");
    }
    clock.at += ATTEMPT_IN_FLIGHT_MS;
    await next.pass();
    expect(sent).toEqual([CMD, CMD, fenced ? `op:${OPERATION}:2` : CMD]);
    expect([...taken.values()]).toEqual(["CI failed"]);
    expect(next.ops.get(OPERATION)?.state).toBe("verified");
    const message = next.messages.get(MESSAGE)!;
    expect(message.state).toBe("delivered");
    expect(message.unconfirmed).toBeUndefined();
    ackLaneMessage(next.messages, lane.key, MESSAGE, clock.at);
    clock.at += 30 * 60_000;
    await next.pass();
    expect(events).toEqual([]);
  });
}

/** Where the restart cuts the first send: before the runner has it, while it types, or once its verdict is recorded. */
type Cut = "unsent" | "typing" | "refused" | "typed";

/**
 * A supervisor killed inside the message's first send, over the real commandDispatcher, whose records outlive it.
 * `pass` runs the restarted supervisor's delivery pass on the same state dir; `runner.down` has no runner connected.
 */
const interruptedSend = async (cut: Cut) => {
  const s = withState();
  cleanups.push(s.done);
  const world = newWorld();
  world.panes = [{ ...idle }];
  const clock = fakeClock(T0);
  const base = depsFor(world, clock, s.dir, {});
  await base.registry.update(lane.key, () => lane);
  const runner = { killed: false, down: false };
  const sent: string[] = [];
  const typed: string[] = [];
  const events: string[] = [];
  const waiting = new Map<string, (body: RunnerEventBodies["cmd.result"]) => void>();
  const reached = Promise.withResolvers<void>();
  const never = new Promise<never>(() => {});
  const state = memoryState();
  const dispatch = commandDispatcher({
    state, policy: DEFAULT_POLICY, realpath: (p) => p, log: () => {},
    publish: (body) => { waiting.get(body.cmdId)?.(body); },
    effects: {
      "lane.send": async (command) => {
        if (cut === "refused" && !runner.killed) throw new Error("input line busy");
        typed.push(command.body.cmdId);
        if (cut === "typing") { reached.resolve(); return never; }
        return { detail: "typed", result: { delivery: "delivered" } };
      },
    },
  });
  let cmdSeq = 0;
  const call: RunnerCall = {
    connected: () => !runner.down,
    query: async () => { throw new Error("no query in this test"); },
    call: async (label, type, body, opts) => {
      if (runner.down) throw new RunnerUnavailable(label, "disconnected", `no admitted connection for ${type}`);
      const cmdId = opts?.cmdId ?? "no cmdId";
      sent.push(cmdId);
      if (cut === "unsent" && !runner.killed) { reached.resolve(); return never; }
      const answered = new Promise<RunnerEventBodies["cmd.result"]>((resolve) => { waiting.set(cmdId, resolve); });
      dispatch({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq: ++cmdSeq, type, body: { cmdId, ...body } });
      const r = await answered;
      if (!runner.killed) { reached.resolve(); return never; }
      return (r.state === "verified" ? r : { cmdId, state: r.state, detail: r.detail }) as never;
    },
  };
  const boot = () => {
    const deps: FlowDeps = { ...base, ops: { ...base.ops, send: laneOps(call, { now: clock.now }).send } };
    const ops = openOperations(deps.config);
    const messages = openLaneMessages(deps.config);
    cleanups.push(() => { ops.close(); messages.close(); });
    return { ops, messages, pass: () => deliverLaneMessages(deps, ops, messages, (_id, line) => { events.push(line); }) };
  };
  const first = boot();
  queueLaneMessage(first.messages, T0, { id: MESSAGE, lane: lane.key, subject: "acme/app#7@abcdef1", text: "[system] CI is failing" });
  void first.pass();
  await reached.promise;
  runner.killed = true;
  // The runner's own boot settles a send its restart cut short (durability.ts resolveInterrupted).
  if (cut === "typing") state.recordResult(CMD, "ambiguous", "interrupted lane.send; nothing to observe");
  clock.at += ATTEMPT_IN_FLIGHT_MS;
  return { ...boot(), clock, runner, sent, typed, events };
};

for (const [cut, sent, typed] of [
  ["unsent", [CMD, CMD], [CMD]],
  ["typed", [CMD, CMD], [CMD]],
  ["refused", [CMD, CMD, `op:${OPERATION}:2`], [`op:${OPERATION}:2`]],
] as const) {
  test(`a lane message whose send a restart interrupted (${cut}) is sent again under its cmdId and typed once`, async () => {
    const t = await interruptedSend(cut);
    await t.pass();
    expect(t.messages.get(MESSAGE)).toMatchObject({ state: "delivered" });
    expect(t.ops.get(OPERATION)?.state).toBe("verified");
    await t.pass();
    expect({ sent: t.sent, typed: t.typed }).toEqual({ sent: [...sent], typed: [...typed] });
  });
}

test("a send the runner's own restart cut short is never typed again and reaches the lead", async () => {
  const t = await interruptedSend("typing");
  await t.pass();
  expect(t.ops.get(OPERATION)?.state).toBe("ambiguous");
  t.clock.at += 30 * 60_000;
  await t.pass();
  await t.pass();
  expect({ sent: t.sent, typed: t.typed }).toEqual({ sent: [CMD, CMD], typed: [CMD] });
  expect(t.messages.get(MESSAGE)?.state).toBe("queued");
  expect(t.events).toEqual([expect.stringContaining(`LANE_MESSAGE_UNCONFIRMED demo-lane ${MESSAGE} not delivered: an interrupted delivery`)]);
});

test("an interrupted send waits for its runner to connect again: an unreachable runner proves nothing about it", async () => {
  const t = await interruptedSend("typed");
  t.runner.down = true;
  await t.pass();
  await t.pass();
  expect(t.ops.get(OPERATION)).toMatchObject({ state: "attempted", attempts: 1 });
  expect(t.messages.get(MESSAGE)).toMatchObject({ state: "queued", blocked: expect.stringContaining("RUNNER_UNAVAILABLE") });
  t.runner.down = false;
  await t.pass();
  expect(t.messages.get(MESSAGE)?.state).toBe("delivered");
  expect({ sent: t.sent, typed: t.typed }).toEqual({ sent: [CMD, CMD], typed: [CMD] });
});

test("an interrupted send older than the runner's command records is not sent again", async () => {
  const t = await interruptedSend("typed");
  t.clock.at = T0 + COMMAND_RETENTION_MS;
  await t.pass();
  expect(t.ops.get(OPERATION)?.state).toBe("ambiguous");
  expect(t.sent).toEqual([CMD]);
});

const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const BASE = "b".repeat(40);
const TARGET = `acme/app#7@${SHA}`;
const openPull: OpenPull = {
  repo: "acme/app", number: 7, sha: SHA, branch: "feat", headRepo: "acme/app", url: "https://github.com/acme/app/pull/7",
  conflicting: false, checks: "green",
};

/** A claimed lane's green PR in a reviewed repo; `kill` leaves the merge call unanswered after GitHub merged. */
const mergeSetup = async (kill: boolean) => {
  const s = withState();
  cleanups.push(s.done);
  const clock = fakeClock(T0);
  const base = depsFor(newWorld(), clock, s.dir, {});
  const at = new Date(T0).toISOString();
  const pulls = [{ repo: "acme/app", number: 7, sha: SHA }];
  await base.registry.update(lane.key, () => ({
    ...lane, done: "merged acme/app#7", status: "done-claimed", claim: { at, evidence: "green", emitted: true, pulls },
  }));
  const gh = { down: false, merges: 0 };
  let view: GitHubPull = {
    number: 7, url: openPull.url, title: "", body: "", createdAt: "", headRefName: "feat", headRefOid: SHA, baseRefName: "dev",
    state: "OPEN", isCrossRepository: false, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", mergeCommit: null,
  };
  const statusCheckRollup = [{
    __typename: "CheckRun", name: "ci", workflowName: "ci", startedAt: "", completedAt: "", status: "COMPLETED", conclusion: "SUCCESS",
  }] as const;
  const setView = (patch: Partial<GitHubPull>): void => { view = { ...view, ...patch }; };
  const calledMerge = Promise.withResolvers<void>();
  const github = fakeGitHubApi({
    pull: async () => (gh.down ? { ok: false, code: 1, status: 502, error: "Bad Gateway" } : { ok: true, value: { ...view, statusCheckRollup } }),
    mergePull: async () => {
      gh.merges++;
      setView({ state: "MERGED", mergeCommit: { oid: "m3rge5ha" } });
      calledMerge.resolve();
      return kill ? new Promise<never>(() => {}) : { ok: true, value: { merged: true, sha: "m3rge5ha", message: "" } };
    },
  });
  /** Everything a merge leaves behind, in order: event lines, hook calls and review records. */
  const followed: unknown[] = [];
  const review: CiReview = {
    observeSnapshot: async (p) => ({
      snapshot: {
        repo: p.repo, prNumber: p.number, headSha: SHA, baseRef: "dev", baseSha: BASE, mergeBaseSha: BASE, policyVersion: "t4-1", criteriaSha256: "c",
      },
      criteria: "", title: "", body: "", url: "",
    }),
    approval: async () => ({ approved: true, jobId: "rv-stub", receipt: { baseSha: BASE, mergeBaseSha: BASE } as ReviewReceipt }),
    ensureJob: async () => ({ kind: "refused", why: "stub" }),
    recordMerge: (l, p, sha) => { followed.push(["review", l.key, p.repo, p.number, p.sha, sha]); },
    recordBaseRace: async (l, p, sha) => { followed.push(["base-race", l.key, p.sha, sha]); return { raced: false, why: "stub" }; },
  };
  const deps: FlowDeps = { ...base, github, config: { ...base.config, review: { repos: ["acme/app"] } } };
  const boot = (): CiFollowUp => {
    const ci = new CiFollowUp(deps, review, {
      launch: async () => ({ ok: false, detail: "" }),
      merged: async (p, into) => { followed.push(["hook", p.repo, p.number, into]); },
    });
    cleanups.push(() => ci.close());
    return ci;
  };
  const emit = (id: string, line: string): void => { followed.push([id, line]); };
  return { deps, clock, gh, setView, calledMerge, followed, boot, emit };
};

for (const closed of [false, true]) {
  const when = closed ? "its lane closed meanwhile" : "its lane still open";
  test(`a merge GitHub made while the supervisor was killed is followed up as any other merge, once, ${when}`, async () => {
    const normal = await mergeSetup(false);
    await normal.boot().tick([openPull], normal.emit);
    expect(normal.followed.map((f) => (f as string[])[0])).toEqual([`ci-merged:${TARGET}`, "hook", "review", "base-race"]);

    const t = await mergeSetup(true);
    void t.boot().tick([openPull], t.emit);
    await t.calledMerge.promise;
    if (closed) await t.deps.registry.patch(lane.key, { status: "closed" });
    // The startup sync no longer lists the PR as open. A read that fails is tried again, and tells nobody anything.
    const restarted = t.boot();
    t.gh.down = true;
    await restarted.tick([], t.emit, [openPull]);
    expect(t.followed).toEqual([]);
    t.gh.down = false;
    await restarted.tick([], t.emit, [openPull]);
    await restarted.tick([], t.emit, [openPull]);
    await t.boot().tick([], t.emit, [openPull]);
    expect(t.followed).toEqual(normal.followed);
    expect(t.gh.merges).toBe(1);
    expect(restarted.ops.get(`demo-lane/merge/${TARGET}`)?.state).toBe("verified");
  });
}

test("an attempted merge is not claimed when the PR merged at another head or was already told to the lead", async () => {
  const t = await mergeSetup(false);
  t.setView({ state: "MERGED", mergeCommit: { oid: "0ther" }, headRefOid: "c".repeat(40) });
  const ci = t.boot();
  const row = plan(ci.ops, T0, { lane: lane.key, action: "merge", target: TARGET });
  settleOperation(ci.ops, T0, row.id, "attempted", "attempted");
  await ci.tick([], t.emit, [openPull]);
  expect(t.followed).toEqual([["merge-verified:acme/app#7", expect.stringContaining("MERGE_VERIFIED acme/app#7 into dev")]]);
  expect(ci.ops.get(`demo-lane/${MERGE_VERIFY}/acme/app#7`)?.state).toBe("verified");

  t.setView({ headRefOid: SHA });
  settleOperation(ci.ops, T0, row.id, "attempted", "attempted");
  await ci.tick([], t.emit, [openPull]);
  expect(t.followed).toHaveLength(1);
});

/** A supervisor killed in its merge, `age` ago by now, whose lane is closed or still open. */
const interruptedMerge = async (closed: boolean, age: number) => {
  const t = await mergeSetup(true);
  void t.boot().tick([openPull], t.emit);
  await t.calledMerge.promise;
  if (closed) await t.deps.registry.patch(lane.key, { status: "closed" });
  t.clock.at += age;
  return t;
};

test("an interrupted merge of a lane closed for as long as reports are kept is settled without a word", async () => {
  const t = await interruptedMerge(true, OUTCOME_KEEP_MS);
  const restarted = t.boot();
  await restarted.tick([], t.emit, [openPull]);
  expect(restarted.ops.get(`demo-lane/merge/${TARGET}`)?.state).toBe("verified");
  await restarted.tick([], t.emit, [openPull]);
  await t.boot().tick([], t.emit, [openPull]);
  expect(t.followed).toEqual([]);
});

for (const [when, closed, age] of [
  ["a lane closed just within the time finish records are kept", true, OUTCOME_KEEP_MS - 1],
  ["a lane still open three weeks later", false, 3 * OUTCOME_KEEP_MS],
] as const) {
  test(`an interrupted merge of ${when} is announced like any merge`, async () => {
    const normal = await mergeSetup(false);
    await normal.boot().tick([openPull], normal.emit);
    const t = await interruptedMerge(closed, age);
    await t.boot().tick([], t.emit, [openPull]);
    expect(t.followed).toEqual(normal.followed);
  });
}

test("an attempted merge already told to the lead is settled quietly and stays so once that telling is pruned", async () => {
  const t = await mergeSetup(false);
  t.setView({ state: "MERGED", mergeCommit: { oid: "m3rge5ha" } });
  const ci = t.boot();
  const row = plan(ci.ops, T0, { lane: lane.key, action: "merge", target: TARGET });
  settleOperation(ci.ops, T0, row.id, "attempted", "attempted");
  const told = plan(ci.ops, T0, { lane: lane.key, action: MERGE_VERIFY, target: "acme/app#7" });
  settleOperation(ci.ops, T0, told.id, "verified", "merge m3rge5ha");
  await t.deps.registry.patch(lane.key, { status: "closed" });
  await ci.tick([], t.emit, [openPull]);
  expect(ci.ops.get(row.id)?.state).toBe("verified");
  expect(t.followed).toEqual([]);

  t.clock.at = T0 + RETENTION.statusHistoryMs + 24 * 60 * 60_000;
  ci.ops.prune(t.clock.at);
  expect(ci.ops.get(told.id)).toBeUndefined();
  await t.boot().tick([], t.emit, [openPull]);
  expect(t.followed).toEqual([]);
});
