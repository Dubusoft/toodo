import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { ATTEMPT_IN_FLIGHT_MS, deliverDecisionAnswerNow, deliverLaneMessages, OWNER_TAKEOVER_REFUSAL, queueSteering } from "../src/ci-follow.ts";
import { claimDone, type FlowDeps, objectDone } from "../src/done-flow.ts";
import { answerLane } from "../src/lane-answer.ts";
import { laneOps, LaneOpsError } from "../src/lane-ops.ts";
import { ackLaneMessage, openLaneMessages } from "../src/lane-messages.ts";
import { openOperations, operationId, plan } from "../src/operations.ts";
import {
  decisionTargetOf, type OwnerDecision, patchOne, readDecisions, updateDecisions,
} from "../src/decision-store.ts";
import { DECISION_DELIVERY_HANDOVER_MS, decisionDeliveryTick, queueDecisionAnswer } from "../src/decision-delivery.ts";
import { routeOwnerMessage } from "../src/decision-inbound.ts";
import { closeDismissedDecisions, relayDecisionClose, relayLine, relayText, retryDecisionRelays } from "../src/decision-relay.ts";
import { laneSendText, sendToLane } from "../src/lane-send.ts";
import { answeredLine, closeOwnerDecision, ownerDecisionTick, type TickDeps } from "../src/owner-decisions.ts";
import { sendVerified } from "../src/panes.ts";
import { type Lane, takeoverReleased } from "../src/registry.ts";
import type { RunnerCall } from "../src/runner/call.ts";
import { LANE_QUESTION_TOOL_DOC } from "../src/runner/decision-text.ts";
import { DEFAULT_POLICY } from "../src/runner/policy.ts";
import type { RunnerEventBodies } from "../src/runner/protocol.ts";
import { commandDispatcher } from "../src/runner/serve.ts";
import type { CommandRecord, RunnerState } from "../src/runner/state.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

// Lead steering messages (done-claim notice, objection) through the durable lane message queue, with the REAL
// commandDispatcher and laneOps between the queue and a scripted runner effect.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const lane: Lane = { key: "demo-lane", title: "demo", thread: "discord:111/222", pane: "hc:t1", brief: "/b.md", done: "x", cwd: "/repo", openedAt: new Date(T0).toISOString() };
const idle = { pane_id: "hc:t1", workspace_id: "w", agent: "omo", agent_status: "idle" };
const REFUSAL = "pane hc:t1 input line holds other text (or shows no prompt)";
const ID = "not-done-demo-lane-1";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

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

/**
 * The pane as the runner's send sees it: `refuse` throws as runner/lanes.ts does for a pane that did not take the text;
 * `asking` shows a question prompt (runner/lanes.ts refuses a send with refuseWhileAsking and types any other);
 * `unconfirmed` takes the text without the pane confirming it;
 * `onScreen` keys the owner's choice into the lane's question prompt instead of typing the text (`answeredOnScreen`).
 */
type Pane = "refuse" | "take" | "down" | "asking" | "unconfirmed" | "onScreen";

const setup = async () => {
  const s = withState();
  cleanups.push(s.done);
  const world = newWorld();
  world.panes = [{ ...idle }];
  const clock = fakeClock(T0);
  const base = depsFor(world, clock, s.dir, {});
  await base.registry.update(lane.key, () => lane);
  const control: { pane: Pane } = { pane: "refuse" };
  const typed: string[] = [];
  const answers: unknown[] = [];
  const cmdIds: string[] = [];
  const labels: string[] = [];
  const waiting = new Map<string, (body: RunnerEventBodies["cmd.result"]) => void>();
  const dispatch = commandDispatcher({
    state: memoryState(), policy: DEFAULT_POLICY, realpath: (p) => p, log: () => {},
    publish: (body) => { waiting.get(body.cmdId)?.(body); },
    effects: {
      "lane.send": async (command) => {
        cmdIds.push(command.body.cmdId);
        if (control.pane === "refuse") throw new Error(`RUNNER_LANE_SEND_FAILED ${lane.key}: ${REFUSAL}`);
        if (control.pane === "asking" && command.body.refuseWhileAsking) {
          return { detail: "refused asking", result: { delivery: "failed", refusal: `RUNNER_LANE_ASKING ${command.body.key} shows a question prompt; not typed` } };
        }
        if (control.pane === "onScreen") {
          if (command.body.answer) answers.push(command.body.answer);
          return { detail: "answered on screen", result: { delivery: "delivered", answeredOnScreen: true } };
        }
        typed.push(command.body.text);
        if (command.body.answer) answers.push(command.body.answer);
        return { detail: "typed", result: { delivery: control.pane === "unconfirmed" ? "unconfirmed" : "delivered" } };
      },
    },
  });
  let cmdSeq = 0;
  const call: RunnerCall = {
    connected: () => control.pane !== "down",
    query: async () => { throw new Error("no query in this test"); },
    call: async (label, type, body, opts) => {
      labels.push(label);
      if (control.pane === "down") throw Object.assign(new Error("RUNNER_UNAVAILABLE runner=local disconnected"), { code: "RUNNER_UNAVAILABLE", label: "local", why: "disconnected" });
      const cmdId = opts?.cmdId ?? `auto:${++cmdSeq}`;
      const answered = new Promise<RunnerEventBodies["cmd.result"]>((resolve) => { waiting.set(cmdId, resolve); });
      dispatch({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq: ++cmdSeq, type, body: { cmdId, ...body } });
      const r = await answered;
      return (r.state === "verified" ? r : { cmdId, state: r.state, detail: r.detail }) as never;
    },
  };
  const deps: FlowDeps = { ...base, ops: { ...base.ops, send: laneOps(call, { now: clock.now }).send } };
  const ops = openOperations(deps.config);
  const messages = openLaneMessages(deps.config);
  cleanups.push(() => { ops.close(); messages.close(); });
  const events: string[] = [];
  const pass = (): Promise<void> => deliverLaneMessages(deps, ops, messages, (_id, line) => { events.push(line); });
  return { world, clock, deps, ops, messages, control, typed, answers, cmdIds, labels, events, pass };
};

test("a steering message refused while the lane's input line is busy stays queued and is typed once it clears; the ack closes it", async () => {
  const t = await setup();
  queueSteering(t.messages, T0, lane, { id: ID, subject: "demo-lane done status", text: "[system] not done: read dori lane status demo-lane" });
  await t.pass();
  expect(t.messages.get(ID)).toMatchObject({ state: "queued", blocked: `send failed (pane hc:t1 idle): RUNNER_CMD_FAILED RUNNER_LANE_SEND_FAILED demo-lane: ${REFUSAL}` });
  expect(t.typed).toEqual([]);

  t.control.pane = "take";
  t.clock.at += MIN;
  await t.pass();
  expect(t.messages.get(ID)?.state).toBe("delivered");
  expect(t.typed).toEqual([`[system] not done: read dori lane status demo-lane. Confirm you got this message: dori report ack ${ID}`]);

  ackLaneMessage(t.messages, lane.key, ID, t.clock.now());
  t.clock.at += 30 * MIN;
  await t.pass();
  expect(t.typed).toHaveLength(1);
  expect(t.events).toEqual([]);
});

test("a steering message sent while the lane's runner is disconnected is typed after it reconnects, under a new attempt id", async () => {
  const t = await setup();
  t.control.pane = "down";
  queueSteering(t.messages, T0, lane, { id: ID, subject: "demo-lane done status", text: "[system] not done" });
  await t.pass();
  expect(t.messages.get(ID)?.state).toBe("queued");
  expect(t.messages.get(ID)?.blocked).toContain("RUNNER_UNAVAILABLE");

  t.control.pane = "take";
  t.clock.at += MIN;
  await t.pass();
  expect(t.messages.get(ID)?.state).toBe("delivered");
  expect(t.typed).toHaveLength(1);
  expect(t.cmdIds).toEqual([`op:demo-lane/lane-message/${ID}:2`]);
});

test("a send a crash interrupted is left alone while in flight, then sent again once under its own cmdId", async () => {
  const t = await setup();
  t.control.pane = "take";
  queueSteering(t.messages, T0, lane, { id: ID, subject: "demo-lane done status", text: "[system] not done" });
  const spec = { lane: lane.key, action: "lane-message", target: ID };
  t.ops.put({ ...plan(t.ops, T0, spec), state: "attempted", attempts: 1 });

  // Another process's attempt still within ATTEMPT_IN_FLIGHT_MS: not reconciled under it, nothing typed.
  await t.pass();
  expect(t.ops.get(operationId(spec))?.state).toBe("attempted");
  expect(t.cmdIds).toEqual([]);

  // Past it the attempt was interrupted: this runner has no record of its cmdId, so it types the text now, once.
  t.clock.at += ATTEMPT_IN_FLIGHT_MS;
  await t.pass();
  await t.pass();
  expect(t.ops.get(operationId(spec))?.state).toBe("verified");
  expect(t.messages.get(ID)?.state).toBe("delivered");
  expect(t.cmdIds).toEqual([`op:demo-lane/lane-message/${ID}:1`]);
  expect(t.typed).toHaveLength(1);
});

test("a pane that never shows a prompt gets one LANE_MESSAGE_UNCONFIRMED naming the message, the pane and the refusal; the message stays queued", async () => {
  const t = await setup();
  queueSteering(t.messages, T0, lane, { id: ID, subject: "demo-lane done status", text: "[system] not done" });
  for (let i = 0; i < 6; i++) {
    await t.pass();
    t.clock.at += 10 * MIN;
  }
  expect(t.typed).toEqual([]);
  expect(t.cmdIds.length).toBeGreaterThan(1);
  expect(t.events).toEqual([
    `LANE_MESSAGE_UNCONFIRMED demo-lane ${ID} not delivered: send failed (pane hc:t1 idle): RUNNER_CMD_FAILED RUNNER_LANE_SEND_FAILED demo-lane: ${REFUSAL} after 20 min; about demo-lane done status`,
  ]);
  expect(t.messages.get(ID)).toMatchObject({ state: "queued", escalatedAt: expect.any(Number) });
  expect(t.ops.get(operationId({ lane: lane.key, action: "lane-message", target: ID }))?.state).toBe("failed");
});

test("an objection refused by the pane is kept and delivered by a later pass; it replaces the claim notice still open", async () => {
  const t = await setup();
  await claimDone(t.deps, lane, "merged acme/app#1");
  const notice = `claim-demo-lane-${T0}`;
  expect(t.messages.get(notice)).toMatchObject({ state: "queued", whileWorking: true });

  t.clock.at += MIN;
  await objectDone(t.deps, (await t.deps.registry.read(lane.key)) ?? lane, ["tests red"]);
  const objection = `not-done-demo-lane-${T0 + MIN}`;
  expect(t.messages.get(notice)).toMatchObject({ state: "superseded", blocked: `replaced by ${objection}` });
  expect(t.messages.get(objection)?.state).toBe("queued");
  expect(t.typed).toEqual([]);

  t.control.pane = "take";
  t.clock.at += MIN;
  await t.pass();
  expect(t.messages.get(objection)?.state).toBe("delivered");
  expect(t.typed).toHaveLength(1);
  expect(t.typed[0]).toStartWith("[system] not done: the Done check of demo-lane did not pass.");
});

test("sendVerified names why a pane did not take the text: other text in its input line, or no prompt", async () => {
  const t = await setup();
  for (const screen of ["\u276f the owner's half-typed line", "vim: some file"]) {
    t.world.screen = screen;
    const why: string[] = [];
    expect(await sendVerified(t.deps.run, t.clock, "hc:t1", "[LEAD] hello", true, (w) => { why.push(w); })).toBe("failed");
    expect(why).toEqual([REFUSAL]);
  }
  expect(t.world.calls.filter((c) => c[2] === "send-text")).toEqual([]);
});

/** Stores `record` as the only decision, d1. */
const seedDecision = (stateDir: string, record: Record<string, unknown>): void =>
  updateDecisions(stateDir, () => ({ file: { nextSeq: 2, decisions: [record as OwnerDecision] }, result: undefined }));

/** The store holding lane decision d1 of `key`, closed by the lead with choice 2, and an optional direct answer r1. */
const closedDecision = (stateDir: string, key: string, extra: Record<string, unknown> = {}): void => {
  seedDecision(stateDir, {
    id: "d1", state: "closed", source: "lane", lane: key, channel: "555", thread: "1000", question: "Which store?", options: ["sqlite", "json"], recommend: 1,
    reason: "r", waiting: "w", blocking: true, openedAt: T0, closedAt: T0, choice: 2, closeText: "Use json; keep the old file", ...extra,
  });
};

const tickDeps = (t: Awaited<ReturnType<typeof setup>>, enqueued: string[]): TickDeps => ({
  config: t.deps.config, now: t.clock.now, home: "/home/x", enqueue: (_id, line) => { enqueued.push(line); },
  toodo: () => { throw new Error("unexpected chat post during lane relay"); },
});

test("closing a lane's decision types the close text into that lane once and prints DECISION_RELAYED", async () => {
  const t = await setup();
  t.control.pane = "take";
  closedDecision(t.deps.config.stateDir, lane.key);
  const d = await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  expect(t.typed).toEqual(["[LEAD] Answer to your question d1 (Which store?). Choice 2. json. Use json; keep the old file. Confirm you got this message: dori report ack decision-close-d1"]);
  expect(t.labels).toEqual(["local"]);
  expect(relayLine(d)).toStartWith("DECISION_RELAYED demo-lane d1 decision-close-d1");
  expect(await relayDecisionClose(t.deps, d)).toBe(d);
  expect(t.typed).toHaveLength(1);
});

test("a lane question the owner dismissed closes cancelled once without a post in its thread, and its close dismisses the lane's question call and says why", async () => {
  const t = await setup();
  t.control.pane = "take";
  seedDecision(t.deps.config.stateDir, {
    id: "d1", state: "open", source: "lane", lane: lane.key, channel: "555", thread: "1000", question: "Which store?", options: ["sqlite", "json"],
    recommend: 1, reason: "r", waiting: "w", blocking: true, openedAt: T0, target: decisionTargetOf(lane), doc: LANE_QUESTION_TOOL_DOC,
    toodo: { place: "toodo:thread/7", message: 5 }, dismissed: { channel: "toodo:thread/7", message: "60", at: T0 },
  });
  const posts: string[] = [];
  const ctx = {
    config: t.deps.config, now: t.clock.now, home: "/home/x",
    toodo: () => ({ reply: async (_place: unknown, body: string) => { posts.push(body); return { id: 6 }; } }) as never,
  };
  const logs: string[] = [];
  const [d] = await closeDismissedDecisions(t.deps, ctx, (line) => { logs.push(line); });
  expect(d).toMatchObject({ state: "closed", cancelled: true, relay: { state: "relayed", message: "decision-close-d1" } });
  // The owner closed the form themselves: a confirmation post would push a notification about their own action.
  expect(posts).toEqual([]);
  expect(t.typed).toEqual(["[LEAD] Your question d1 (Which store?) was cancelled. The owner closed it without answering; go on with your own judgment. "
    + "Confirm you got this message: dori report ack decision-close-d1"]);
  expect(t.answers).toEqual([{ questions: ["Which store?"], answers: [], cancelled: true }]);
  expect(logs).toEqual(["DECISION_CLOSED_DISMISSED d1 lane=demo-lane"]);
  expect(await closeDismissedDecisions(t.deps, ctx, () => {})).toEqual([]);
  expect(t.typed).toHaveLength(1);
});

test("a remote lane gets the close text through its machine's runner, with the runner's dori in the ack line", async () => {
  const t = await setup();
  t.control.pane = "take";
  const remote: Lane = { ...lane, key: "mac-lane", machine: "mac-mini" };
  await t.deps.registry.update(remote.key, () => remote);
  closedDecision(t.deps.config.stateDir, remote.key, { kind: "request", options: [], choice: undefined, closeText: "The code is in ~/in/code.txt" });
  const d = await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  expect(t.labels).toEqual(["mac-mini"]);
  expect(t.typed).toEqual(["[LEAD] Answer to your request d1 (Which store?). The code is in ~/in/code.txt. Confirm you got this message: ~/.toodo/runner/bin/dori report ack decision-close-d1"]);
  expect(d.relay?.state).toBe("relayed");
});

test("dori lane send types the lead's text once into a local and a remote lane through their runners and prints LANE_SEND_DELIVERED", async () => {
  const t = await setup();
  t.control.pane = "take";
  const local = await sendToLane(t.deps, lane, "rebase onto dev,\n then push");
  const id = `lane-send-demo-lane-${T0}`;
  expect(local).toEqual({ ok: true, delivery: "delivered", line: `LANE_SEND_DELIVERED demo-lane ${id}: the lane confirms with dori report ack ${id}` });
  expect(t.messages.get(id)).toMatchObject({ state: "delivered", refuseWhileAsking: true });

  const remote: Lane = { ...lane, key: "mac-lane", machine: "mac-mini" };
  await t.deps.registry.update(remote.key, () => remote);
  t.clock.at += MIN;
  expect((await sendToLane(t.deps, remote, "[LEAD] stop and wait")).line).toStartWith("LANE_SEND_DELIVERED mac-lane");
  expect(t.labels).toEqual(["local", "mac-mini"]);
  expect(t.typed).toEqual([
    `[LEAD] rebase onto dev,\n then push. Confirm you got this message: dori report ack ${id}`,
    `[LEAD] stop and wait. Confirm you got this message: ~/.toodo/runner/bin/dori report ack lane-send-mac-lane-${T0 + MIN}`,
  ]);
});

test("dori lane send to a lane showing a question prompt is refused, types nothing and is never typed by a later pass; other steering still is", async () => {
  const t = await setup();
  t.control.pane = "asking";
  const sent = await sendToLane(t.deps, lane, "hello");
  const id = `lane-send-demo-lane-${T0}`;
  expect(sent.ok).toBe(false);
  expect(sent.refusal).toBe("asking");
  expect(sent.line).toStartWith(`LANE_SEND_REFUSED demo-lane ${id}: send failed (pane hc:t1 idle): `);
  expect(sent.line).toContain("RUNNER_LANE_ASKING demo-lane shows a question prompt");
  expect(t.messages.get(id)?.state).toBe("superseded");
  queueSteering(t.messages, T0, lane, { id: ID, subject: "demo-lane done status", text: "[system] not done" });
  t.control.pane = "take";
  t.clock.at += 30 * MIN;
  await t.pass();
  expect(t.typed).toEqual([`[system] not done. Confirm you got this message: dori report ack ${ID}`]);
});

test("a lane the owner took over keeps its steering queued and gets it after the release; dori lane send to it is refused and types nothing", async () => {
  const t = await setup();
  t.control.pane = "take";
  await t.deps.registry.patch(lane.key, { ownerTakeover: { since: new Date(T0).toISOString(), lease: "lease-1" } });
  queueSteering(t.messages, T0, lane, { id: ID, subject: "demo-lane done status", text: "[system] not done" });
  await t.pass();
  expect(t.messages.get(ID)).toMatchObject({ state: "queued", blocked: OWNER_TAKEOVER_REFUSAL });
  const id = `lane-send-demo-lane-${T0}`;
  expect(await sendToLane(t.deps, lane, "hello")).toEqual({
    ok: false,
    refusal: "takeover",
    line: `LANE_SEND_REFUSED demo-lane ${id}: the owner took over this lane in the web terminal; nothing was typed; send again after the owner releases it (dori status shows takeover)`,
  });
  expect(t.messages.get(id)).toBeUndefined();
  expect(t.typed).toEqual([]);

  await t.deps.registry.patch(lane.key, (current) => takeoverReleased(current, T0 + MIN));
  t.clock.at += MIN;
  await t.pass();
  expect(t.messages.get(ID)?.state).toBe("delivered");
  expect(t.typed).toEqual([`[system] not done. Confirm you got this message: dori report ack ${ID}`]);
});

test("dori lane answer hands the answer to the lane's runner and words each outcome for the lead", async () => {
  const t = await setup();
  expect(await answerLane(t.deps, lane, { question: "k1", option: 1 })).toEqual({ ok: true, line: "LANE_ANSWERED demo-lane: option 2 was given and the prompt left the screen" });
  expect(await answerLane(t.deps, lane, { question: "k1", text: "  busan " }, "owner")).toEqual({
    ok: true, line: "LANE_ANSWERED demo-lane: an own answer (the owner's) was given and the prompt left the screen",
  });
  expect(t.world.ops.filter((o) => o.op === "answer").map((o) => o.args)).toEqual([{ question: "k1", option: 1 }, { question: "k1", text: "busan" }]);
  t.world.answer = { outcome: "stale", detail: "the lane's screen shows another prompt" };
  expect(await answerLane(t.deps, lane, { option: 0 })).toEqual({
    ok: false, refusal: "stale", line: "LANE_ANSWER_REFUSED demo-lane: the prompt is no longer on the lane's screen: the lane's screen shows another prompt; nothing was pressed",
  });
  t.world.answer = { outcome: "invalid", detail: "option 5 is not one of the prompt's 2 options" };
  expect((await answerLane(t.deps, lane, { option: 4 })).refusal).toBe("invalid");
  t.world.answer = { outcome: "failed", detail: "the prompt still shows after the keys" };
  expect(await answerLane(t.deps, lane, { option: 0 })).toEqual({ ok: false, line: "LANE_ANSWER_FAILED demo-lane: the prompt still shows after the keys; read the pane" });
  t.world.answer = new LaneOpsError("RUNNER_OUTDATED", "local", "the runner does not announce lane-prompt-answer-v1");
  expect((await answerLane(t.deps, lane, { option: 0 })).refusal).toBe("unsupported");
  t.world.answer = new LaneOpsError("RUNNER_UNAVAILABLE", "local", "the runner is not connected");
  const away = await answerLane(t.deps, lane, { option: 0 });
  expect([away.ok, away.refusal, away.line]).toEqual([false, undefined, expect.stringMatching(/^LANE_ANSWER_FAILED demo-lane: RUNNER_UNAVAILABLE /)]);
});

test("dori lane answer refuses a lane the owner took over, and an empty or negative answer, before the runner", async () => {
  const t = await setup();
  expect((await answerLane(t.deps, lane, { text: "  " })).refusal).toBe("invalid");
  expect((await answerLane(t.deps, lane, { option: -1 })).refusal).toBe("invalid");
  await t.deps.registry.patch(lane.key, { ownerTakeover: { since: new Date(T0).toISOString(), lease: "lease-1" } });
  expect((await answerLane(t.deps, lane, { option: 0 })).refusal).toBe("takeover");
  expect(t.world.ops.filter((o) => o.op === "answer")).toEqual([]);
});

test("dori lane send prints LANE_SEND_UNCONFIRMED when the pane does not confirm it took the text, and LANE_SEND_FAILED when the runner is away", async () => {
  const t = await setup();
  t.control.pane = "unconfirmed";
  const unconfirmed = await sendToLane(t.deps, lane, "hi");
  expect(unconfirmed.line).toStartWith(`LANE_SEND_UNCONFIRMED demo-lane lane-send-demo-lane-${T0}: typed`);
  expect(unconfirmed.delivery).toBe("unconfirmed");
  t.control.pane = "down";
  t.clock.at += MIN;
  const failed = await sendToLane(t.deps, lane, "hi");
  expect(failed.ok).toBe(false);
  expect(failed.refusal).toBeUndefined();
  expect(failed.line).toStartWith(`LANE_SEND_FAILED demo-lane lane-send-demo-lane-${T0 + MIN}: `);
  expect(t.typed).toHaveLength(1);
});

test("the owner's message from the lane panel is typed as written with no marker or ack line and is closed on delivery", async () => {
  const t = await setup();
  t.control.pane = "take";
  const id = `lane-send-demo-lane-${T0}`;
  expect(await sendToLane(t.deps, lane, "  check the logs,\r\n then stop ", "owner")).toEqual({
    ok: true, delivery: "delivered", line: `LANE_SEND_DELIVERED demo-lane ${id}: typed as the owner's message`,
  });
  expect(t.typed).toEqual(["check the logs,\n then stop"]);
  expect(t.messages.get(id)).toMatchObject({ state: "acked", ackedAt: T0 });
  t.clock.at += 30 * MIN;
  await t.pass();
  expect(t.events).toEqual([]);
  expect(t.typed).toHaveLength(1);
});

test("a close text the pane keeps refusing is retried, never typed by the general pass, and wakes the lead once after the last attempt", async () => {
  const t = await setup();
  closedDecision(t.deps.config.stateDir, lane.key);
  const d = await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  expect(t.typed).toEqual([]);
  expect(relayLine(d)).toStartWith(`DECISION_RELAY_RETRYING demo-lane d1: send failed (pane hc:t1 idle): RUNNER_CMD_FAILED RUNNER_LANE_SEND_FAILED demo-lane: ${REFUSAL}; the supervisor tries again (attempt 1 of 3)`);
  expect(t.messages.get("decision-close-d1")?.state).toBe("superseded");
  const enqueued: string[] = [];
  await ownerDecisionTick(tickDeps(t, enqueued));
  expect(enqueued).toEqual([]);
  // Between attempts the message stays superseded, so the lane message pass does not type it on its own.
  t.control.pane = "take";
  t.clock.at += 30 * MIN;
  await t.pass();
  expect(t.typed).toEqual([]);

  t.control.pane = "refuse";
  const sends = t.cmdIds.length;
  expect(await retryDecisionRelays(t.deps)).toHaveLength(1);
  expect(await retryDecisionRelays(t.deps)).toEqual([]);
  t.clock.at += MIN;
  const [last] = await retryDecisionRelays(t.deps);
  expect(last?.relay).toMatchObject({ state: "failed", attempts: 3 });
  expect(t.cmdIds.length - sends).toBe(2);
  t.clock.at += 30 * MIN;
  expect(await retryDecisionRelays(t.deps)).toEqual([]);
  await ownerDecisionTick(tickDeps(t, enqueued));
  await ownerDecisionTick(tickDeps(t, enqueued));
  expect(enqueued).toEqual([String(relayLine(last as never))]);
  expect(enqueued[0]).toStartWith("DECISION_RELAY_FAILED demo-lane d1: send failed");
  expect(enqueued[0]).toContain("after 3 attempts");
  expect(t.typed).toEqual([]);
});

test("the close text of a question that timed out in its lane waits behind another prompt without using up its attempts", async () => {
  const t = await setup();
  t.control.pane = "asking";
  closedDecision(t.deps.config.stateDir, lane.key, { timedOutInLane: T0 });
  await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  for (let i = 0; i < 5; i++) {
    t.clock.at += MIN;
    expect((await retryDecisionRelays(t.deps))[0]?.relay).toMatchObject({ state: "failed", attempts: 0 });
  }
  const enqueued: string[] = [];
  await ownerDecisionTick(tickDeps(t, enqueued));
  expect(enqueued).toEqual([]);
  expect(t.typed).toEqual([]);
  t.control.pane = "take";
  t.clock.at += MIN;
  expect((await retryDecisionRelays(t.deps))[0]?.relay).toMatchObject({ state: "relayed" });
  expect(t.typed).toHaveLength(1);
});

test("a close text the pane refused once is typed once by the supervisor's retry, and no DECISION_RELAY_FAILED is raised", async () => {
  const t = await setup();
  closedDecision(t.deps.config.stateDir, lane.key);
  await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  t.control.pane = "take";
  t.clock.at += MIN;
  const [d] = await retryDecisionRelays(t.deps);
  expect(d?.relay).toMatchObject({ state: "relayed", attempts: 2, message: "decision-close-d1" });
  expect(relayLine(d as never)).toStartWith("DECISION_RELAYED demo-lane d1 decision-close-d1");
  expect(t.messages.get("decision-close-d1")?.state).toBe("delivered");
  t.clock.at += 30 * MIN;
  expect(await retryDecisionRelays(t.deps)).toEqual([]);
  await t.pass();
  const enqueued: string[] = [];
  await ownerDecisionTick(tickDeps(t, enqueued));
  expect(enqueued.filter((line) => line.startsWith("DECISION_RELAY"))).toEqual([]);
  expect(t.typed).toEqual(["[LEAD] Answer to your question d1 (Which store?). Choice 2. json. Use json; keep the old file. Confirm you got this message: dori report ack decision-close-d1"]);
});

test("an answer that already reached the lane directly is not relayed again; a lead decision relays only with --relay-to", async () => {
  const t = await setup();
  t.control.pane = "take";
  const revision = { rev: 1, channel: "1000", message: "m1", edit: 0, hash: "h", choice: 2, target: decisionTargetOf(lane), at: T0, delivery: { id: "decision-d1-r1", state: "queued", updatedAt: T0 } };
  closedDecision(t.deps.config.stateDir, lane.key, { revisions: [revision] });
  t.messages.put({ id: "decision-d1-r1", lane: lane.key, subject: "decision:d1", text: "[dori] Owner answered d1", state: "delivered", at: T0, updatedAt: T0 });
  const d = await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  expect(relayLine(d)).toBe("DECISION_RELAY_SKIPPED demo-lane d1: the owner's answer r1 already reached the lane directly");
  expect(t.typed).toEqual([]);

  // The lead settled on another option (a button press it took over): the lane gets that one.
  closedDecision(t.deps.config.stateDir, lane.key, { revisions: [{ ...revision, choice: 1 }] });
  const other = await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  expect(other.relay?.state).toBe("relayed");
  expect(t.typed).toEqual(["[LEAD] Answer to your question d1 (Which store?). Choice 2. json. Use json; keep the old file. Confirm you got this message: dori report ack decision-close-d1"]);
  t.typed.length = 0;

  closedDecision(t.deps.config.stateDir, lane.key, { source: "lead" });
  const lead = await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  expect(relayLine(lead)).toStartWith("DECISION_RELAY_SKIPPED demo-lane d1: the lead opened this decision without --relay-to");
  expect(t.typed).toEqual([]);

  // Another decision: d1's close message is already delivered, and the same id is never typed again.
  closedDecision(t.deps.config.stateDir, lane.key, { id: "d2", source: "lead", relayTo: lane.key });
  const relayTo = await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  expect(relayLine(relayTo)).toStartWith("DECISION_RELAYED demo-lane d2 decision-close-d2");
  expect(t.typed).toEqual(["[LEAD] Answer to your question d2 (Which store?). Choice 2. json. Use json; keep the old file. Confirm you got this message: dori report ack decision-close-d2"]);
});

test("an answer typed into a session relaunched before its ack does not count as reached: the lead's close relays into the relaunched lane", async () => {
  const t = await setup();
  t.control.pane = "take";
  const { stateDir } = t.deps.config;
  const target = decisionTargetOf(lane);
  seedDecision(stateDir, {
    id: "d1", kind: "request", state: "open", source: "lane", lane: lane.key, channel: "555", thread: "1000", question: "the 2FA code", options: [], recommend: 0,
    reason: "r", waiting: "w", blocking: true, openedAt: T0, target,
    revisions: [{ rev: 1, channel: "1000", message: "m1", edit: 0, hash: "h", text: "482913", target, at: T0, delivery: { id: "decision-d1-r1", state: "queued", updatedAt: T0 } }],
  });
  t.messages.put({ id: "decision-d1-r1", lane: lane.key, subject: "decision:d1", text: "[dori] Owner answered d1", state: "delivered", at: T0, updatedAt: T0 });
  const relaunched: Lane = { ...lane, lastRecoveryAt: T0 + MIN };
  await t.deps.registry.update(lane.key, () => relaunched);
  const enqueued: string[] = [];
  const deps = tickDeps(t, enqueued);
  await decisionDeliveryTick(deps, t.messages, async () => [relaunched]);
  expect(enqueued).toEqual(["DECISION_ANSWER_UNDELIVERED demo-lane d1 r1 decision-d1-r1: lane demo-lane was relaunched, replaced or moved; take the answer over with dori decision close d1; the owner's reply is message 1000/m1, read it with get_chat_message"]);
  expect(t.messages.get("decision-d1-r1")?.state).toBe("delivered");
  const { decision } = await closeOwnerDecision(deps, "d1", { text: "482913" });
  expect(relayLine(await relayDecisionClose(t.deps, decision))).toStartWith("DECISION_RELAYED demo-lane d1 decision-close-d1");
  expect(t.typed).toEqual(["[LEAD] Answer to your request d1 (the 2FA code). 482913. Confirm you got this message: dori report ack decision-close-d1"]);
});

/** A text with every character a shell would act on, and a line break. */
const SHELLY = "run `make test` with 'single' \"double\" $HOME $(id)\nthen push.";

test("relayText and laneSendText keep the text as written, line breaks included; only the ends are trimmed and CRLF becomes LF", () => {
  const d = { id: "d1", question: "Which store?", options: ["sqlite", "json"], choice: 2 } as unknown as OwnerDecision;
  expect(relayText(d, `  ${SHELLY.replace("\n", "\r\n")}\n`)).toBe(`[LEAD] Answer to your question d1 (Which store?). Choice 2. json. ${SHELLY}`);
  expect(laneSendText(`\n${SHELLY}  `)).toBe(`[LEAD] ${SHELLY}`);
  expect(laneSendText(`[LEAD] a\nb`)).toBe("[LEAD] a\nb");
});

test("a multi-line close text with shell characters is typed into the lane verbatim, its ack line after the last line", async () => {
  const t = await setup();
  t.control.pane = "take";
  closedDecision(t.deps.config.stateDir, lane.key, { closeText: SHELLY });
  await relayDecisionClose(t.deps, readDecisions(t.deps.config.stateDir).decisions[0] as never);
  expect(t.typed).toEqual([`[LEAD] Answer to your question d1 (Which store?). Choice 2. json. ${SHELLY} Confirm you got this message: dori report ack decision-close-d1`]);
});

test("OWNER_DECISION_ANSWERED says the same thing for a lane's decision and request: the close types --text into the lane", () => {
  const base = { id: "d1", state: "answered", source: "lane", lane: "demo-lane", channel: "555", thread: "1000", question: "q", options: ["a", "b"], recommend: 1,
    reason: "r", waiting: "w", blocking: true, openedAt: T0, answers: [{ channel: "1000", message: "m1", at: T0 }] } as const;
  const tail = (line: string): string => line.slice(line.indexOf("; run dori decision close"));
  const decision = answeredLine(base);
  const request = answeredLine({ ...base, kind: "request", options: [] });
  expect(tail(decision)).toBe(tail(request));
  expect(tail(decision)).toContain("types --text into lane demo-lane");
  expect(tail(decision)).toStartWith("; run dori decision close d1 --text - <<'EOF'");
});

/** The store holding lane decision d1 whose answer r1 (decision-d1-r1) is queued (or only intended) for `target`. */
const queuedAnswer = (stateDir: string, target: ReturnType<typeof decisionTargetOf>, state: "queued" | "intended" = "queued"): void => {
  const revision = { rev: 1, channel: "1000", message: "m1", edit: 0, hash: "h", choice: 1, target, at: T0, delivery: { id: "decision-d1-r1", state, updatedAt: T0 } };
  seedDecision(stateDir, {
    id: "d1", state: "open", source: "lane", lane: lane.key, channel: "555", thread: "1000", question: "Which?", options: ["a", "b"], recommend: 1,
    reason: "r", waiting: "w", blocking: true, openedAt: T0, target, revisions: [revision],
  });
};

test("a direct decision answer reaches a lane that kept working after it asked, but never while the lane shows a question prompt", async () => {
  const t = await setup();
  t.world.panes = [{ ...idle, agent_status: "working" }];
  queuedAnswer(t.deps.config.stateDir, decisionTargetOf(lane), "intended");
  expect(queueDecisionAnswer(t.deps.config.stateDir, t.messages, "d1", T0).kind).toBe("queued");
  t.control.pane = "asking";
  await t.pass();
  expect(t.messages.get("decision-d1-r1")?.state).toBe("queued");
  expect(t.typed).toEqual([]);

  t.control.pane = "take";
  t.clock.at += MIN;
  await t.pass();
  expect(t.messages.get("decision-d1-r1")?.state).toBe("delivered");
  expect(t.typed).toEqual(["[dori] Owner answered d1 (Which?): 1. a. Revision r1. Confirm with: dori report ack decision-d1-r1"]);
});

test("a late answer refused by another prompt is never handed over, and is typed once it is gone", async () => {
  const t = await setup();
  const { stateDir } = t.deps.config;
  queuedAnswer(stateDir, decisionTargetOf(lane), "intended");
  patchOne(stateDir, "d1", (d) => ({ ...d, doc: LANE_QUESTION_TOOL_DOC, timedOutInLane: T0 }));
  queueDecisionAnswer(stateDir, t.messages, "d1", T0);
  const enqueued: string[] = [];
  const reconcile = () => decisionDeliveryTick(tickDeps(t, enqueued), t.messages, async () => [lane]);
  // A failure before the prompt does not count on: the runner answered since.
  await t.pass();
  expect(t.messages.get("decision-d1-r1")?.failingSince).toBe(T0);
  t.control.pane = "asking";
  t.clock.at += MIN;
  await t.pass();
  t.clock.at += DECISION_DELIVERY_HANDOVER_MS + MIN;
  await t.pass();
  await reconcile();
  expect(t.messages.get("decision-d1-r1")?.state).toBe("queued");
  expect(t.messages.get("decision-d1-r1")?.blocked).toContain("RUNNER_LANE_ASKING");
  expect(t.messages.get("decision-d1-r1")?.failingSince).toBeUndefined();
  expect(enqueued).toEqual([]);

  t.control.pane = "take";
  t.clock.at += MIN;
  await t.pass();
  expect(t.typed).toHaveLength(1);
  expect(t.answers).toEqual([]);
  ackLaneMessage(t.messages, lane.key, "decision-d1-r1", t.clock.now());
  await reconcile();
  expect(readDecisions(stateDir).decisions[0]).toMatchObject({ state: "closed", choice: 1 });
});

test("a late answer still queued when the lane asks its question again answers that call", async () => {
  const t = await setup();
  const { stateDir } = t.deps.config;
  queuedAnswer(stateDir, decisionTargetOf(lane), "intended");
  patchOne(stateDir, "d1", (d) => ({ ...d, doc: LANE_QUESTION_TOOL_DOC, timedOutInLane: T0 }));
  queueDecisionAnswer(stateDir, t.messages, "d1", T0);
  t.control.pane = "asking";
  await t.pass();
  expect(t.messages.get("decision-d1-r1")?.state).toBe("queued");
  // As openOwnerDecision leaves the decision the repeated question reuses.
  patchOne(stateDir, "d1", ({ timedOutInLane: _, ...d }) => d);
  t.clock.at += MIN;
  await t.pass();
  expect(t.messages.get("decision-d1-r1")?.state).toBe("delivered");
  expect(t.answers).toEqual([{ questions: ["Which?"], answers: [{ id: "q1", selected: ["a"] }] }]);
});

test("a direct decision answer is typed only into the lane session that asked; a relaunched lane's copy is superseded untyped", async () => {
  const t = await setup();
  t.control.pane = "take";
  queuedAnswer(t.deps.config.stateDir, decisionTargetOf(lane));
  t.messages.put({ id: "decision-d1-r1", lane: lane.key, subject: "decision:d1", text: "[dori] Owner answered d1", state: "queued", at: T0, updatedAt: T0 });
  await t.pass();
  expect(t.messages.get("decision-d1-r1")?.state).toBe("delivered");
  expect(t.typed).toEqual(["[dori] Owner answered d1"]);

  queuedAnswer(t.deps.config.stateDir, { ...decisionTargetOf(lane), generation: 7 });
  t.messages.put({ id: "decision-d1-r1", lane: lane.key, subject: "decision:d1", text: "[dori] Owner answered d1", state: "queued", at: T0, updatedAt: T0 });
  await t.pass();
  expect(t.messages.get("decision-d1-r1")).toMatchObject({ state: "superseded", blocked: "lane demo-lane was relaunched, replaced or moved" });
  expect(t.typed).toHaveLength(1);
});

test("a decision answer the runner keyed into the lane's question prompt ends acked and is never typed", async () => {
  const t = await setup();
  t.control.pane = "onScreen";
  queuedAnswer(t.deps.config.stateDir, decisionTargetOf(lane));
  t.messages.put({ id: "decision-d1-r1", lane: lane.key, subject: "decision:d1", text: "[dori] Owner answered d1", state: "queued", at: T0, updatedAt: T0 });
  await t.pass();
  expect(t.messages.get("decision-d1-r1")).toMatchObject({ state: "acked", ackedAt: T0, deliveredAt: T0 });
  expect(t.messages.get("decision-d1-r1")?.blocked).toBeUndefined();
  expect(t.typed).toEqual([]);
});

test("a decision answer the runner typed stays delivered until the lane acks it", async () => {
  const t = await setup();
  t.control.pane = "take";
  queuedAnswer(t.deps.config.stateDir, decisionTargetOf(lane));
  t.messages.put({ id: "decision-d1-r1", lane: lane.key, subject: "decision:d1", text: "[dori] Owner answered d1", state: "queued", at: T0, updatedAt: T0 });
  await t.pass();
  expect(t.messages.get("decision-d1-r1")).toMatchObject({ state: "delivered", deliveredAt: T0 });
  expect(t.messages.get("decision-d1-r1")?.ackedAt).toBeUndefined();
});

/** Routing's owner message "1" to lane decision d1 asked by `lane`, with the immediate attempt wired as the supervisor does. */
const routeDirectAnswer = async (t: Awaited<ReturnType<typeof setup>>, attempts: string[]) => {
  let finished!: () => void;
  const settled = new Promise<void>((resolve) => { finished = resolve; });
  const target = decisionTargetOf(lane);
  seedDecision(t.deps.config.stateDir, {
    id: "d1", state: "open", source: "lane", lane: lane.key, channel: "555", thread: "1000", question: "Which?", options: ["a", "b"], recommend: 1,
    reason: "r", waiting: "w", blocking: true, openedAt: T0, target,
  });
  const routing = {
    stateDir: t.deps.config.stateDir, store: () => t.messages, lanes: async () => [lane], now: () => T0, emit: async () => {}, log: () => {},
    attempt: async (message: { readonly id: string }) => {
      attempts.push(message.id);
      try { await deliverDecisionAnswerNow(t.deps, t.ops, t.messages, t.messages.get(message.id)!); } finally { finished(); }
    },
  };
  return { side: await routeOwnerMessage(routing, "1000", { id: "m1", content: "1", attachments: [] }), settled };
};

test("recording a direct decision answer makes one immediate delivery attempt, typed without waiting for a pass", async () => {
  const t = await setup();
  t.control.pane = "take";
  const attempts: string[] = [];
  const routed = await routeDirectAnswer(t, attempts);
  expect(routed.side).toBe("direct");
  await routed.settled;
  expect(t.messages.get("decision-d1-r1")?.state).toBe("delivered");
  expect(attempts).toEqual(["decision-d1-r1"]);
  expect(t.typed).toHaveLength(1);
  await t.pass();
  expect(t.typed).toHaveLength(1);
});

test("a refused immediate attempt leaves the direct answer queued for the pass, and a superseded revision is never typed", async () => {
  const t = await setup();
  t.control.pane = "refuse";
  const attempts: string[] = [];
  const routed = await routeDirectAnswer(t, attempts);
  expect(routed.side).toBe("direct");
  await routed.settled;
  expect(attempts).toEqual(["decision-d1-r1"]);
  expect(t.messages.get("decision-d1-r1")?.blocked).toContain("send failed");
  expect(t.messages.get("decision-d1-r1")?.state).toBe("queued");
  expect(t.typed).toEqual([]);

  // The decision closes before another attempt: the guard refuses, nothing is typed, the message stays for the pass to supersede.
  updateDecisions(t.deps.config.stateDir, (file) => ({ file: { ...file, decisions: file.decisions.map((x) => ({ ...x, state: "closed" as const })) }, result: undefined }));
  t.control.pane = "take";
  await deliverDecisionAnswerNow(t.deps, t.ops, t.messages, t.messages.get("decision-d1-r1")!);
  expect(t.typed).toEqual([]);
  expect(t.messages.get("decision-d1-r1")?.state).toBe("queued");
  await t.pass();
  expect(t.messages.get("decision-d1-r1")).toMatchObject({ state: "superseded", blocked: "decision closed" });
});
