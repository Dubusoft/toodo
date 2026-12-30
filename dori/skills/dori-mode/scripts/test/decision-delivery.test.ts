import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DECISION_DELIVERY_HANDOVER_MS, decisionAnswerText, decisionDeliveryTick, decisionQuestionAnswer, queueDecisionAnswer, reconcileDecisionDeliveries, reconcileDecisionsAtStart, recordAnswerRevision } from "../src/decision-delivery.ts";
import { routeFormSubmission } from "../src/decision-inbound.ts";
import { DECISION_TEXT_MAX, decisionTargetOf, markTimedOutInLane, pendingBlockingDecisions, readDecisions } from "../src/decision-store.ts";
import { closeOwnerDecision, type DecisionContext, openLaneDecision, openOwnerDecision } from "../src/owner-decisions.ts";
import {
  LANE_QUESTION_TOOL_DOC, serializeDecisionText, serializeQuestionsText, toolQuestionItems, type DecisionChoices,
} from "../src/runner/decision-text.ts";
import { ackLaneMessage, SqliteLaneMessages, updateLaneMessage } from "../src/lane-messages.ts";
import type { ToodoChat, ToodoPlace } from "../src/messenger/toodo-chat.ts";
import { fakeLaneTaskWriter, storePath } from "./fakes.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const stateDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "owner-decisions-"));
  dirs.push(dir);
  return dir;
};

const choices: DecisionChoices = {
  question: "Which path should we take?",
  options: ["Use the existing API", "Build a replacement"],
  recommend: 1,
  reason: "It is smaller and already supported.",
  waiting: "The implementation choice",
  blocking: true,
};

/** A Toodo chat that keeps what Dori posts; task 77's thread is thread 42. */
const fakeChat = () => {
  const posts: { place: ToodoPlace; body: string; buttons: string[] }[] = [];
  const chat: Pick<ToodoChat, "reply" | "taskThread" | "ensureOpen" | "awaiting"> = {
    reply: async (place, body, _handles, _attachments, actions = []) => {
      posts.push({ place, body, buttons: actions.map((a) => a.key) });
      return { id: 900 + posts.length, place, author: "agent", body, attachments: [] };
    },
    taskThread: async (task) => ({ kind: "thread", id: task === 77 ? 42 : 1 }),
    ensureOpen: async () => {}, awaiting: async () => {},
  };
  return { chat, posts };
};

const context = (dir: string, chat = fakeChat().chat): DecisionContext => ({
  config: { stateDir: dir, displayTimeZone: "UTC" }, toodo: () => chat, now: () => 1_800_000_000_000, home: "/home/test",
});

const open = (ctx: DecisionContext, extra: Partial<Parameters<typeof openOwnerDecision>[1]> = {}) =>
  openOwnerDecision(ctx, { ...choices, source: "lead", ...extra });

const laneOf = (key: string, extra: { runner?: string; lastRecoveryAt?: number; openedAt?: string } = {}) =>
  ({ key, task: 957, thread: "toodo:thread/22", runner: "mini", lastRecoveryAt: 5, openedAt: "2026-11-13T00:00:00.000Z", ...extra });

const openLane = async (ctx: DecisionContext, key: string) => {
  const opened = await openLaneDecision(ctx, laneOf(key), { id: `row-${key}`, text: serializeDecisionText(choices) });
  if (!opened) throw new Error("expected a decision card");
  return opened.decision.id;
};

const answer = (key: string, choice: number | undefined, edit = 0, message = "m1", extra: { lastRecoveryAt?: number } = {}) => ({
  channel: "toodo:thread/1", message, edit, content: choice === undefined ? "" : String(choice), ...(choice !== undefined ? { choice } : {}),
  target: decisionTargetOf(laneOf(key, extra)),
});

test("a lane decision pins its target; answer revisions count from r1, drop a repeat, and refuse what is no direct answer", async () => {
  const dir = stateDir();
  const ctx = context(dir);
  const id = await openLane(ctx, "ap-955-1");
  expect(readDecisions(dir).decisions[0]?.target).toEqual({ lane: "ap-955-1", runner: "mini", generation: 5, openedAt: "2026-11-13T00:00:00.000Z" });
  const r1 = recordAnswerRevision(dir, id, answer("ap-955-1", 1), 10);
  expect(r1).toMatchObject({ kind: "recorded", revision: { rev: 1, choice: 1, delivery: { id: "decision-d1-r1", state: "intended" } } });
  expect(recordAnswerRevision(dir, id, answer("ap-955-1", 1), 11).kind).toBe("duplicate");
  expect(recordAnswerRevision(dir, id, { ...answer("ap-955-1", 1, 1), content: " 1 " }, 11).kind).toBe("duplicate");
  expect(recordAnswerRevision(dir, id, answer("ap-955-1", 3, 2), 12)).toEqual({ kind: "refused", reason: "choice must be 1-2" });
  expect(recordAnswerRevision(dir, id, answer("ap-955-1", 2, 2, "m1", { lastRecoveryAt: 6 }), 12)).toEqual({ kind: "refused", reason: "target changed since the question was asked" });
  expect(recordAnswerRevision(dir, id, answer("ap-955-1", undefined, 0, "m9"), 12).kind).toBe("refused");
  const lead = (await open(ctx, { lane: "ap-955-1", origin: "toodo:thread/22" })).decision.id;
  expect(recordAnswerRevision(dir, lead, answer("ap-955-1", 1), 12)).toEqual({ kind: "refused", reason: "not a lane decision" });
  const r2 = recordAnswerRevision(dir, id, answer("ap-955-1", 2, 2), 13);
  expect(r2).toMatchObject({ kind: "recorded", revision: { rev: 2, choice: 2 }, replaced: { rev: 1 } });
  expect(readDecisions(dir).decisions[0]?.revisions?.map((r) => r.delivery.state)).toEqual(["superseded", "intended"]);
});

test("queueing an answer writes decision-d<ID>-r<n> once, replaces a queued older one, and corrects or withdraws one the lane may have", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const id = await openLane(context(dir), "ap-955-1");
  recordAnswerRevision(dir, id, answer("ap-955-1", 1), 10);
  const q1 = queueDecisionAnswer(dir, store, id, 20);
  expect(q1).toMatchObject({ kind: "queued", message: { id: "decision-d1-r1", lane: "ap-955-1", state: "queued" } });
  expect(q1.kind === "queued" && q1.message.text).toBe("[dori] Owner answered d1 (Which path should we take?): 1. Use the existing API. Revision r1. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1");
  // A lane on the lead's own runner acks with the dori on its PATH.
  const asked = readDecisions(dir).decisions[0]!;
  const r1 = asked.revisions![0]!;
  expect(decisionAnswerText(asked, { ...r1, target: { ...r1.target, runner: "local" } })).toEndWith("Confirm with: dori report ack decision-d1-r1");
  expect(queueDecisionAnswer(dir, store, id, 21).kind).toBe("none");
  recordAnswerRevision(dir, id, answer("ap-955-1", 2, 1), 30);
  const q2 = queueDecisionAnswer(dir, store, id, 31);
  expect(store.get("decision-d1-r1")?.state).toBe("superseded");
  expect(q2.kind === "queued" && q2.message.text).toStartWith("[dori] Owner answered d1 (Which path should we take?): 2. Build a replacement. Revision r2.");
  updateLaneMessage(store, store.get("decision-d1-r2")!, { state: "delivered", deliveredAt: 32 }, 32);
  recordAnswerRevision(dir, id, answer("ap-955-1", 1, 2), 40);
  const q3 = queueDecisionAnswer(dir, store, id, 41);
  expect(q3).toMatchObject({ kind: "queued", replaces: 2 });
  expect(q3.kind === "queued" && q3.message.text).toContain("1. Use the existing API. Revision r3 replaces r2; follow r3. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r3");
  expect(store.get("decision-d1-r2")?.state).toBe("delivered");
  recordAnswerRevision(dir, id, answer("ap-955-1", undefined, 3), 50);
  const q4 = queueDecisionAnswer(dir, store, id, 51);
  expect(q4.kind === "queued" && q4.message.text).toStartWith("[dori] Owner withdrew the answer to d1 (Which path should we take?). Revision r4 replaces r2:");
  expect(store.get("decision-d1-r3")?.state).toBe("superseded");
});

test("an ordinary decision's answer is refused while the lane shows a question, but the lane question tool's own is not", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const ctx = context(dir);
  const ordinary = await openLane(ctx, "ap-955-1");
  const asked = await openLaneDecision(ctx, laneOf("ap-955-2"), { id: "row-ap-955-2", text: serializeDecisionText({ ...choices, doc: LANE_QUESTION_TOOL_DOC }) });
  if (!asked) throw new Error("expected a decision card");
  expect(readDecisions(dir).decisions.find((d) => d.id === asked.decision.id)?.doc).toBe(LANE_QUESTION_TOOL_DOC);
  // The lane gave no recommendation: its form marks none, while an ordinary decision's form keeps its own.
  expect(readDecisions(dir).decisions.map((d) => [d.id, d.form?.items[0]?.recommend])).toEqual([[ordinary, 1], [asked.decision.id, null]]);
  recordAnswerRevision(dir, ordinary, answer("ap-955-1", 1), 10);
  recordAnswerRevision(dir, asked.decision.id, answer("ap-955-2", 1), 10);
  const q1 = queueDecisionAnswer(dir, store, ordinary, 20);
  const q2 = queueDecisionAnswer(dir, store, asked.decision.id, 20);
  expect(q1.kind === "queued" && q1.message.refuseWhileAsking).toBe(true);
  expect(q2.kind === "queued" && q2.message.refuseWhileAsking).toBeUndefined();
  expect(q2.kind === "queued" && q2.message.whileWorking).toBe(true);
});

test("a late answer waits behind another prompt and says to redo what the lane did meanwhile", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const lane = laneOf("ap-955-2");
  const text = serializeDecisionText({ ...choices, doc: LANE_QUESTION_TOOL_DOC });
  await openLaneDecision(context(dir), lane, { id: "row", text });
  markTimedOutInLane(dir, lane, [choices.question], LANE_QUESTION_TOOL_DOC, 5);
  recordAnswerRevision(dir, "d1", answer("ap-955-2", 2), 10);
  const late = queueDecisionAnswer(dir, store, "d1", 20);
  expect(late).toMatchObject({ kind: "queued", message: { refuseWhileAsking: true, whileWorking: true } });
  expect(late.kind === "queued" && late.message.text).toBe(
    "[dori] Owner answered d1 (Which path should we take?): 2. Build a replacement. Revision r1. "
    + "The question had timed out in the lane and this answer decides it now: follow it, and redo what the lane did "
    + "differently meanwhile. "
    + "Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1",
  );
  // Its call is gone: a call open now with the same text is another one, which this answer must not close.
  expect(decisionQuestionAnswer(dir, store, { id: "decision-d1-r1" })).toBeUndefined();
  updateLaneMessage(store, store.get("decision-d1-r1")!, { state: "delivered", deliveredAt: 21 }, 21);
  recordAnswerRevision(dir, "d1", answer("ap-955-2", undefined, 1), 30);
  const withdrawn = queueDecisionAnswer(dir, store, "d1", 31);
  expect(withdrawn.kind === "queued" && withdrawn.message.text).not.toContain("timed out");
});

/** An answer to d1 in the owner's own words, as decision-inbound.ts records a `d1: <text>` message. */
const ownWords = (key: string, text: string, message = "m1") => ({
  channel: "toodo:thread/1", message, edit: 0, content: `d1: ${text}`, text, target: decisionTargetOf(laneOf(key)),
});

test("an answer in the owner's own words reaches the lane quoted in full, a blank or too long one is refused, and a later one corrects it", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const id = await openLane(context(dir), "ap-955-1");
  const refused = { kind: "refused" as const, reason: `text must be 1-${DECISION_TEXT_MAX} characters` };
  expect(recordAnswerRevision(dir, id, ownWords("ap-955-1", " "), 10)).toEqual(refused);
  expect(recordAnswerRevision(dir, id, ownWords("ap-955-1", "x".repeat(DECISION_TEXT_MAX + 1)), 10)).toEqual(refused);
  const long = `Use the existing SQLite store${" and keep its schema".repeat(10)}`;
  expect(recordAnswerRevision(dir, id, ownWords("ap-955-1", long), 10)).toMatchObject({ kind: "recorded", revision: { rev: 1, text: long } });
  const q1 = queueDecisionAnswer(dir, store, id, 11);
  expect(q1.kind === "queued" && q1.message.text).toBe(
    `[dori] Owner answered d1 (Which path should we take?) in their own words: "${long}". Revision r1. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1`,
  );
  updateLaneMessage(store, store.get("decision-d1-r1")!, { state: "delivered", deliveredAt: 12 }, 12);
  recordAnswerRevision(dir, id, ownWords("ap-955-1", "Build a new store", "m2"), 20);
  const q2 = queueDecisionAnswer(dir, store, id, 21);
  expect(q2.kind === "queued" && q2.message.text).toBe(
    '[dori] Owner changed the answer to d1 (Which path should we take?) to their own words: "Build a new store". Revision r2 replaces r1; follow r2. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r2',
  );
});

test("an answer to the lane's question tool carries the chosen label or own words, never a correction or another decision", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const ctx = context(dir);
  const ordinary = await openLane(ctx, "ap-955-1");
  const asked = await openLaneDecision(ctx, laneOf("ap-955-2"), { id: "row-ap-955-2", text: serializeDecisionText({ ...choices, doc: LANE_QUESTION_TOOL_DOC }) });
  if (!asked) throw new Error("expected a decision card");
  const id = asked.decision.id;
  recordAnswerRevision(dir, ordinary, answer("ap-955-1", 1), 10);
  recordAnswerRevision(dir, id, answer("ap-955-2", 2), 10);
  queueDecisionAnswer(dir, store, ordinary, 11);
  queueDecisionAnswer(dir, store, id, 11);
  const question = ["Which path should we take?"];
  expect(decisionQuestionAnswer(dir, store, { id: `decision-${ordinary}-r1` })).toBeUndefined();
  expect(decisionQuestionAnswer(dir, store, { id: "op:ci-1" })).toBeUndefined();
  expect(decisionQuestionAnswer(dir, store, { id: `decision-${id}-r1` })).toEqual({ questions: question, answers: { q1: { selected: ["Build a replacement"] } } });
  // r1 never reached the lane, so r2 replaces nothing the lane has: its own words close the call with no label.
  recordAnswerRevision(dir, id, { ...ownWords("ap-955-2", "Neither, wait"), edit: 1 }, 20);
  queueDecisionAnswer(dir, store, id, 21);
  expect(decisionQuestionAnswer(dir, store, { id: `decision-${id}-r1` })).toBeUndefined();
  expect(decisionQuestionAnswer(dir, store, { id: `decision-${id}-r2` })).toEqual({ questions: question, answers: {} });
  updateLaneMessage(store, store.get(`decision-${id}-r2`)!, { state: "delivered", deliveredAt: 22 }, 22);
  recordAnswerRevision(dir, id, answer("ap-955-2", 1, 2), 30);
  queueDecisionAnswer(dir, store, id, 31);
  expect(decisionQuestionAnswer(dir, store, { id: `decision-${id}-r3` })).toBeUndefined();
});

test("a form answer to a lane question call with several questions carries a label per question, in the call's order", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const items = toolQuestionItems([
    { question: "Where?", options: ["East", "West"], truncated: false },
    { question: "Who pays?", options: ["Free", "Team", "Owner"], truncated: false },
    { question: "When?", options: ["Now", "Later"], truncated: false },
  ]);
  if (!items) throw new Error("expected form items");
  const asked = await openLaneDecision(context(dir), laneOf("ap-955-2"), { id: "row-ap-955-2", text: serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items }) });
  if (!asked) throw new Error("expected a decision card");
  const form = [{ item: "Q3", choice: 2 }, { item: "Q1", choice: 2 }, { item: "Q2", text: "Split it" }] as const;
  expect(recordAnswerRevision(dir, asked.decision.id, {
    channel: "toodo:thread/1", message: "m1", edit: 0, content: "form", form, submitted: true, target: decisionTargetOf(laneOf("ap-955-2")),
  }, 10).kind).toBe("recorded");
  queueDecisionAnswer(dir, store, asked.decision.id, 11);
  expect(decisionQuestionAnswer(dir, store, { id: `decision-${asked.decision.id}-r1` })).toEqual({
    questions: ["Where?", "Who pays?", "When?"], answers: { q1: { selected: ["West"] }, q3: { selected: ["Later"] } },
  });
});

test("a withdrawal before anything reached the lane cancels the queued answer and sends nothing", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const id = await openLane(context(dir), "ap-955-1");
  recordAnswerRevision(dir, id, answer("ap-955-1", 2), 10);
  queueDecisionAnswer(dir, store, id, 11);
  recordAnswerRevision(dir, id, answer("ap-955-1", undefined, 1), 12);
  expect(queueDecisionAnswer(dir, store, id, 13)).toEqual({ kind: "cancelled", reason: "withdrawn before anything reached the lane" });
  expect(store.list().map((m) => [m.id, m.state])).toEqual([["decision-d1-r1", "superseded"]]);
  expect(readDecisions(dir).decisions[0]?.revisions?.map((r) => r.delivery.state)).toEqual(["superseded", "cancelled"]);
});

test("after a restart the intents are reconciled with the queue: queued once, acked, closed, and undelivered when the lane session is gone", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const ctx = context(dir);
  const [a, b, c, d, e] = [await openLane(ctx, "ap-1-1"), await openLane(ctx, "ap-2-1"), await openLane(ctx, "ap-3-1"), await openLane(ctx, "ap-4-1"), await openLane(ctx, "ap-5-1")];
  // A crash after the intent, before the queue write (a, b, d); c and e got their message queued.
  for (const [id, key] of [[a, "ap-1-1"], [b, "ap-2-1"], [c, "ap-3-1"], [d, "ap-4-1"], [e, "ap-5-1"]] as const) recordAnswerRevision(dir, id, answer(key, 1), 10);
  queueDecisionAnswer(dir, store, c, 11);
  queueDecisionAnswer(dir, store, e, 11);
  await closeOwnerDecision(ctx, c, { text: "Closed by the lead", choice: 1 });
  // The queue lost e's message (a damaged or switched store): it is never queued again.
  const db = new Database(storePath(dir));
  try { db.query("DELETE FROM lane_messages WHERE id <> ?").run("decision-d3-r1"); } finally { db.close(); }
  const lanes = new Map([
    ["ap-1-1", decisionTargetOf(laneOf("ap-1-1"))],
    ["ap-3-1", decisionTargetOf(laneOf("ap-3-1"))],
    ["ap-4-1", decisionTargetOf(laneOf("ap-4-1", { lastRecoveryAt: 9 }))],
    ["ap-5-1", decisionTargetOf(laneOf("ap-5-1"))],
  ]);
  const first = reconcileDecisionDeliveries(dir, store, lanes, 100);
  expect(first.map((x) => [x.decision, x.action, x.reason])).toEqual([
    [a, "queued", undefined],
    [b, "undelivered", "lane ap-2-1 is closed"],
    [c, "closed", "decision closed"],
    [d, "undelivered", "lane ap-4-1 was relaunched, replaced or moved"],
    [e, "undelivered", "its lane message is missing from the queue"],
  ]);
  expect(store.list().map((m) => [m.id, m.state])).toEqual([["decision-d3-r1", "superseded"], ["decision-d1-r1", "queued"]]);
  expect(reconcileDecisionDeliveries(dir, store, lanes, 101)).toEqual([]);
  expect(store.list()).toHaveLength(2);
  ackLaneMessage(store, "ap-1-1", "decision-d1-r1", 102);
  expect(reconcileDecisionDeliveries(dir, store, lanes, 103).map((x) => [x.decision, x.action])).toEqual([[a, "acked"]]);
  expect(readDecisions(dir).decisions.map((x) => x.revisions?.[0]?.delivery.state)).toEqual(["acked", "undelivered", "superseded", "undelivered", "undelivered"]);
  const events: [string, string][] = [];
  await reconcileDecisionsAtStart(dir, store, [laneOf("ap-1-1")], 104, (id, line) => { events.push([id, line]); }, () => {});
  expect(events.map(([id]) => id)).toEqual(["decision-undelivered:d2:r1", "decision-undelivered:d4:r1", "decision-undelivered:d5:r1"]);
  expect(events[0]?.[1]).toBe("DECISION_ANSWER_UNDELIVERED ap-2-1 d2 r1 decision-d2-r1: lane ap-2-1 is closed; the decision closes by itself, hand the answer to lane ap-2-1 yourself with dori lane send naming d2; the owner chose choice=1 \"Use the existing API\"");
});

const tickOf = (dir: string, chat: ReturnType<typeof fakeChat>["chat"]) => {
  const events: [string, string][] = [];
  return { events, deps: { ...context(dir, chat), enqueue: (id: string, line: string) => { events.push([id, line]); }, log: () => {} } };
};

test("a queued direct answer stays open and the lane acknowledgement closes it once, without a chat post", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const fake = fakeChat();
  const { events, deps } = tickOf(dir, fake.chat);
  const lanes = async () => [laneOf("ap-957-1")];
  const id = await openLane(deps, "ap-957-1");
  recordAnswerRevision(dir, id, answer("ap-957-1", 2), 10);
  queueDecisionAnswer(dir, store, id, 11);
  await decisionDeliveryTick(deps, store, lanes);
  expect(readDecisions(dir).decisions[0]?.state).toBe("open");
  expect(fake.posts).toHaveLength(1);
  ackLaneMessage(store, "ap-957-1", "decision-d1-r1", 20);
  await decisionDeliveryTick(deps, store, lanes);
  await decisionDeliveryTick(deps, store, lanes);
  expect(readDecisions(dir).decisions[0]).toMatchObject({
    state: "closed", choice: 2, closeText: "레인 ap-957-1이 2번을 받았습니다", revisions: [{ delivery: { state: "acked" } }],
  });
  expect(fake.posts.slice(1)).toEqual([]);
  expect(events.map(([id]) => id)).toEqual(["decision-acked:d1:r1"]);
});

test("the lane's acknowledgement of an answer in the owner's own words closes the decision with the own-words close text", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const fake = fakeChat();
  const { events, deps } = tickOf(dir, fake.chat);
  const lanes = async () => [laneOf("ap-957-1")];
  const id = await openLane(deps, "ap-957-1");
  recordAnswerRevision(dir, id, ownWords("ap-957-1", "Use the existing SQLite store"), 10);
  queueDecisionAnswer(dir, store, id, 11);
  ackLaneMessage(store, "ap-957-1", "decision-d1-r1", 20);
  await decisionDeliveryTick(deps, store, lanes);
  await decisionDeliveryTick(deps, store, lanes);
  expect(readDecisions(dir).decisions[0]).toMatchObject({ state: "closed", closeText: "레인 ap-957-1이 직접 쓴 답을 받았습니다" });
  expect(readDecisions(dir).decisions[0]?.choice).toBeUndefined();
  expect(fake.posts.slice(1)).toEqual([]);
  expect(events).toEqual([["decision-acked:d1:r1", 'DECISION_ANSWER_ACKED ap-957-1 d1 r1 text "Use the existing SQLite store" decision-d1-r1: the lane confirmed it received the answer; the decision closes, nothing to do']]);
});

test("an acked answer closes on the first round even while the chat is down: its quiet close posts nothing", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const fake = fakeChat();
  let down = true;
  const chat = { ...fake.chat, reply: async (...args: Parameters<typeof fake.chat.reply>) => {
    if (down && args[1].includes(" 결정 반영:")) throw new Error("chat unavailable");
    return fake.chat.reply(...args);
  } };
  const { events, deps } = tickOf(dir, chat);
  const lanes = async () => [laneOf("ap-957-1")];
  const id = await openLane(deps, "ap-957-1");
  recordAnswerRevision(dir, id, answer("ap-957-1", 1), 10);
  queueDecisionAnswer(dir, store, id, 11);
  ackLaneMessage(store, "ap-957-1", "decision-d1-r1", 12);
  await decisionDeliveryTick(deps, store, lanes);
  expect(readDecisions(dir).decisions[0]).toMatchObject({ state: "closed", choice: 1 });
  expect(readDecisions(dir).decisions[0]?.revisions?.[0]?.delivery.state).toBe("acked");
  down = false;
  await decisionDeliveryTick(deps, store, lanes);
  expect(fake.posts).toHaveLength(1);
  expect(events.map(([eventId]) => eventId)).toEqual(["decision-acked:d1:r1"]);
});

test("an answer whose lane was relaunched is never delivered: the lead is woken once and its decision closes", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const fake = fakeChat();
  const { events, deps } = tickOf(dir, fake.chat);
  const id = await openLane(deps, "ap-957-1");
  expect(pendingBlockingDecisions(readDecisions(dir).decisions, { task: 957 })).toHaveLength(1);
  recordAnswerRevision(dir, id, answer("ap-957-1", 2), 10);
  queueDecisionAnswer(dir, store, id, 11);
  const relaunched = async () => [laneOf("ap-957-1", { lastRecoveryAt: 9 })];
  await decisionDeliveryTick(deps, store, relaunched);
  await decisionDeliveryTick(deps, store, relaunched);
  expect(store.get("decision-d1-r1")?.state).toBe("superseded");
  expect(readDecisions(dir).decisions[0]).toMatchObject({
    state: "closed", choice: 2, relay: { state: "failed", reportedAt: 1_800_000_000_000 }, revisions: [{ delivery: { state: "undelivered" } }],
  });
  expect(pendingBlockingDecisions(readDecisions(dir).decisions, { task: 957 })).toEqual([]);
  expect(events).toEqual([["decision-undelivered:d1:r1", 'DECISION_ANSWER_UNDELIVERED ap-957-1 d1 r1 decision-d1-r1: lane ap-957-1 was relaunched, replaced or moved; the decision closes by itself, hand the answer to lane ap-957-1 yourself with dori lane send naming d1; the owner chose choice=2 "Build a replacement"']]);
});

/** A queued answer to d1 on lane ap-957-1 whose message the delivery pass last left blocked by `patch`. */
const blockedAnswer = async (patch: { blocked: string; failingSince?: number }) => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const { events, deps } = tickOf(dir, fakeChat().chat);
  const id = await openLane(deps, "ap-957-1");
  recordAnswerRevision(dir, id, answer("ap-957-1", 2), 10);
  queueDecisionAnswer(dir, store, id, 11);
  updateLaneMessage(store, store.get("decision-d1-r1")!, patch, 12);
  const tick = () => decisionDeliveryTick(deps, store, async () => [laneOf("ap-957-1")]);
  return { dir, store, events, tick };
};

const sendFailed = "send failed (pane %1 idle): omo refused the question answer and the text steer";

test("an answer whose sends kept failing for ten minutes is handed over to the lead once", async () => {
  const now = 1_800_000_000_000;
  const failingSince = now - DECISION_DELIVERY_HANDOVER_MS;
  const { dir, store, events, tick } = await blockedAnswer({ blocked: sendFailed, failingSince });
  await tick();
  await tick();
  const reason = `delivery kept failing for 10 min: ${sendFailed}`;
  expect(store.get("decision-d1-r1")).toMatchObject({ state: "superseded", blocked: reason });
  expect(readDecisions(dir).decisions[0]).toMatchObject({ state: "closed", choice: 2, revisions: [{ delivery: { state: "undelivered", reason } }] });
  expect(events).toEqual([["decision-undelivered:d1:r1", `DECISION_ANSWER_UNDELIVERED ap-957-1 d1 r1 decision-d1-r1: ${reason}; the decision closes by itself, hand the answer to lane ap-957-1 yourself with dori lane send naming d1; the owner chose choice=2 "Build a replacement"`]]);
});

test("an answer failing for less than ten minutes stays queued and its revision shows why", async () => {
  const now = 1_800_000_000_000;
  const failingSince = now - DECISION_DELIVERY_HANDOVER_MS + 1;
  const { dir, store, events, tick } = await blockedAnswer({ blocked: sendFailed, failingSince });
  await tick();
  expect(store.get("decision-d1-r1")?.state).toBe("queued");
  expect(readDecisions(dir).decisions[0]?.revisions?.[0]?.delivery).toMatchObject({ state: "queued", reason: sendFailed });
  expect(events).toEqual([]);
});

test("an answer held only by a paused lane is never handed over, however long it waits", async () => {
  const { dir, store, events, tick } = await blockedAnswer({ blocked: "lane paused" });
  await tick();
  await tick();
  expect(store.get("decision-d1-r1")?.state).toBe("queued");
  expect(readDecisions(dir).decisions[0]?.revisions?.[0]?.delivery).toMatchObject({ state: "queued", reason: "lane paused" });
  expect(events).toEqual([]);
});

test("a one-time value reaches the lane as typed, is in no event or note, and is erased once the ack closes it", async () => {
  const dir = stateDir();
  const store = new SqliteLaneMessages(storePath(dir));
  const fake = fakeChat();
  const { writer, calls: notes } = fakeLaneTaskWriter();
  const { events, deps } = tickOf(dir, fake.chat);
  const ctx = { ...deps, taskNotes: writer };
  const lanes = async () => [laneOf("ap-957-1")];
  const items = toolQuestionItems([{ question: "Login code?", options: [], truncated: false, oneTime: true }]);
  if (!items) throw new Error("expected form items");
  const text = serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items });
  await openLaneDecision(ctx, laneOf("ap-957-1"), { id: "row", text });
  const value = 'zq7"w\\x9-482913';
  const emit = async (id: string, line: string) => { events.push([id, line]); };
  const routing = { stateDir: dir, now: ctx.now, store: () => store, lanes, emit, log: () => {} };
  expect((await routeFormSubmission(routing, "toodo:thread/1", { id: "50", content: "Submitted", attachments: [] },
    { messageId: 901, answers: [{ item: "Q1", text: value }] })).side).toBe("direct");
  expect(store.get("decision-d1-r1")?.text).toContain(`한 번 쓰는 값: ${value}\n`);
  ackLaneMessage(store, "ap-957-1", "decision-d1-r1", 20);
  await decisionDeliveryTick(ctx, store, lanes);
  const closed = readDecisions(dir).decisions[0]!;
  expect(closed.state).toBe("closed");
  expect(closed.revisions?.map((r) => r.form)).toEqual([[{ item: "Q1", text: "" }]]);
  expect(JSON.stringify(closed)).not.toContain("482913");
  expect(store.get("decision-d1-r1")?.text).not.toContain("482913");
  expect(events.length).toBeGreaterThan(0);
  expect(notes).toHaveLength(1);
  expect(JSON.stringify([events, notes, fake.posts])).not.toContain("482913");
});
