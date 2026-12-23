import { afterEach, expect, test } from "bun:test";
import { storePath, withState } from "./fakes.ts";
import { routeFormSubmission, routeOwnerMessage } from "../src/decision-inbound.ts";
import { readDecisions } from "../src/decision-store.ts";
import { SqliteLaneMessages } from "../src/lane-messages.ts";
import type { ToodoChat } from "../src/messenger/toodo-chat.ts";
import { closeOwnerDecision, type DecisionContext, openLaneDecision, openOwnerDecision } from "../src/owner-decisions.ts";
import { applyInterviewAnswer, interviewForm, parseDecisionDoc, parseInterviewAnswer } from "../src/runner/decision-doc.ts";
import { decisionQuestionAnswer } from "../src/decision-delivery.ts";
import {
  LANE_QUESTION_TOOL_DOC, serializeDecisionText, serializeInterviewText, serializeQuestionsText, toolQuestionItems,
} from "../src/runner/decision-text.ts";
import type { FormAnswer } from "../src/runner/interview-form.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const done of cleanup.splice(0)) done(); });

const choices = {
  question: "Which path?", options: ["Keep", "Replace"], recommend: 1, reason: "Less work",
  waiting: "Migration", blocking: true, doc: "plan.md D3",
};
const lane = { key: "alpha", runner: "mini", thread: "toodo:thread/7" };

const setup = () => {
  const state = withState();
  const store = new SqliteLaneMessages(storePath(state.dir));
  cleanup.push(() => { store.close(); state.done(); });
  const posts: Parameters<ToodoChat["reply"]>[] = [];
  const ctx: DecisionContext = {
    config: { stateDir: state.dir, displayTimeZone: "UTC" }, now: () => 1000, home: "/home/test",
    toodo: () => ({
      taskThread: async () => ({ kind: "thread", id: 7 }), ensureOpen: async () => {}, awaiting: async () => {},
      reply: async (...args) => {
        posts.push(args);
        return { id: posts.length, place: args[0], body: args[1], author: "agent", attachments: [] };
      },
    }),
  };
  const events: string[] = [];
  const routing = {
    stateDir: state.dir, now: ctx.now, store: () => store, lanes: async () => [lane],
    emit: async (_id: string, line: string) => { events.push(line); }, log: () => {},
  };
  const submit = (answer: FormAnswer, id = "50") => routeFormSubmission(routing, lane.thread,
    { id, content: "Submitted", attachments: [] }, { messageId: 1, answers: [answer] });
  const item = () => {
    expect(posts[0]?.[4]).toEqual([]);
    expect(posts[0]?.[6]?.items).toHaveLength(1);
    return posts[0]?.[6]?.items[0];
  };
  return { ctx, events, submit, item, store, routing, decision: () => readDecisions(state.dir).decisions[0] };
};

test("one lead decision posts a form and a numbered submission supplies the close choice and receipt", async () => {
  const w = setup();
  await openOwnerDecision(w.ctx, { ...choices, source: "lead", origin: lane.thread });
  expect(w.item()).toMatchObject({ id: "D1", question: choices.question, options: choices.options, recommend: 1, allowText: true });
  expect(w.item()?.details.map((d) => d.text)).toEqual([choices.reason, choices.waiting, choices.doc]);
  expect((await w.submit({ item: "D1", choice: 2 })).side).toBe("lead");
  expect(w.decision()?.answers?.[0]).toMatchObject({ message: "50", choice: 2 });
  expect(w.decision()?.answers?.[0]?.form).toBeUndefined();
  expect(w.events[0]).toContain('OWNER_DECISION_ANSWERED - d1 blocking toodo:thread/7: Which path? choice=2 "Replace" via form; run dori decision close d1 --choice 2');
  const handled: string[] = [];
  await closeOwnerDecision({ ...w.ctx, receipts: {
    ack: async () => {}, handled: async (_, id) => { handled.push(id); },
  } }, "d1", { choice: 2, text: "Replace it." });
  expect(handled).toEqual(["50"]);
});

test("one lane question posts a form and delivers the same revisions as numbered and own-words replies", async () => {
  const w = setup();
  await openLaneDecision(w.ctx, lane, { id: "row", text: serializeDecisionText(choices) });
  expect(w.item()).toMatchObject({ id: "D1", options: choices.options, allowText: true });
  expect((await w.submit({ item: "D1", choice: 2 })).side).toBe("direct");
  expect(w.store.get("decision-d1-r1")?.text).toStartWith("[dori] Owner answered d1 (Which path?): 2. Replace. Revision r1.");
  expect((await w.submit({ item: "D1", text: "Try both" }, "51")).side).toBe("direct");
  expect(w.decision()?.revisions?.at(-1)?.text).toBe("Try both");
  for (const content of ["d1=1", "d1: Something else"]) {
    expect(await routeOwnerMessage(w.routing, lane.thread, { id: content, content, attachments: [] })).toBe("direct");
  }
  expect(w.decision()?.revisions?.map((r) => r.choice ?? r.text)).toEqual([2, "Try both", 1, "Something else"]);
});

test("a single-item choice submitted with a note delivers the note on its own line and keeps the selected label", async () => {
  const w = setup();
  await openLaneDecision(w.ctx, lane, { id: "row", text: serializeDecisionText({ ...choices, doc: LANE_QUESTION_TOOL_DOC }) });
  const submitted = await routeFormSubmission(w.routing, lane.thread, { id: "50", content: "Submitted", attachments: [] },
    { messageId: 1, answers: [{ item: "D1", choice: 2 }], note: "Keep the old table\nuntil Friday" });
  expect(submitted.side).toBe("direct");
  expect(w.decision()?.revisions?.at(-1)).toMatchObject({ choice: 2, submitted: true, note: "Keep the old table\nuntil Friday" });
  expect(w.store.get("decision-d1-r1")?.text).toBe("[dori] Owner answered d1 (Which path?): 2. Replace.\n"
    + '덧붙인 말: "Keep the old table until Friday"\nRevision r1. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1');
  expect(decisionQuestionAnswer(w.routing.stateDir, w.store, { id: "decision-d1-r1" })?.answers).toEqual({ q1: { selected: ["Replace"] } });
});

test("a form of several questions submitted with a note delivers the note after the answers; without one it is unchanged", async () => {
  const ask = async () => {
    const w = setup();
    const items = toolQuestionItems([
      { question: "Which region?", options: ["West", "East"], truncated: false },
      { question: "What name?", options: [], truncated: false },
    ]);
    if (!items) throw new Error("expected form items");
    await openLaneDecision(w.ctx, lane, { id: "row", text: serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items }) });
    return w;
  };
  const answers: FormAnswer[] = [{ item: "Q1", choice: 1 }, { item: "Q2", text: "Aurora" }];
  const head = "[dori] Owner answered interview d1 (질문 2개에 답해 주세요). Revision r1.\n- Q1 Which region?: 1번 West\n- Q2 What name?: 직접 입력 \"Aurora\"";
  const ack = "Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1";

  const noted = await ask();
  expect((await routeFormSubmission(noted.routing, lane.thread, { id: "50", content: "Submitted", attachments: [] },
    { messageId: 1, answers, note: "Ship it first" })).side).toBe("direct");
  expect(noted.decision()?.revisions?.at(-1)).toMatchObject({ form: answers, note: "Ship it first" });
  expect(noted.store.get("decision-d1-r1")?.text).toBe(`${head}\n덧붙인 말: "Ship it first"\n${ack}`);
  expect(decisionQuestionAnswer(noted.routing.stateDir, noted.store, { id: "decision-d1-r1" })?.answers).toEqual({ q1: { selected: ["West"] } });

  const plain = await ask();
  expect((await routeFormSubmission(plain.routing, lane.thread, { id: "50", content: "Submitted", attachments: [] },
    { messageId: 1, answers })).side).toBe("direct");
  expect(plain.decision()?.revisions?.at(-1)?.note).toBeUndefined();
  expect(plain.store.get("decision-d1-r1")?.text).toBe(`${head}\n${ack}`);
});

test("a lane question tool call without options posts a text-only form whose typed answer goes back to the call", async () => {
  const w = setup();
  const question = "What should the release be called?";
  const items = toolQuestionItems([{ question, options: [], truncated: false }]);
  if (!items) throw new Error("expected form items");
  await openLaneDecision(w.ctx, lane, { id: "row", text: serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items }) });
  // The decision reads as the question itself, and its one item offers no options, only the owner's own words.
  expect(w.decision()).toMatchObject({ question, options: [], doc: LANE_QUESTION_TOOL_DOC, blocking: true });
  expect(w.item()).toMatchObject({ id: "Q1", question, options: [], recommend: null, allowText: true });
  expect((await w.submit({ item: "Q1", text: "Call it Aurora" })).side).toBe("direct");
  expect(w.decision()?.revisions?.at(-1)?.form).toEqual([{ item: "Q1", text: "Call it Aurora" }]);
  const delivery = w.store.get("decision-d1-r1");
  expect(delivery?.text).toContain("Call it Aurora");
  // The waiting omo question closes with the call's question and no selected label: the delivery text is the answer.
  expect(decisionQuestionAnswer(w.routing.stateDir, w.store, { id: "decision-d1-r1" })).toEqual({ questions: [question], answers: {} });
});

test("closing a lane question's form without answering marks it dismissed once; closing a lead's form goes to the lead", async () => {
  const w = setup();
  await openLaneDecision(w.ctx, lane, { id: "row", text: serializeDecisionText({ ...choices, doc: LANE_QUESTION_TOOL_DOC }) });
  const dismiss = (id: string) => routeFormSubmission(w.routing, lane.thread, { id, content: "Closed", attachments: [] }, { messageId: 1, answers: [] });
  expect(await dismiss("60")).toEqual({ side: "direct" });
  expect(await dismiss("60")).toEqual({ side: "direct" });
  expect(w.decision()).toMatchObject({ state: "open", dismissed: { channel: lane.thread, message: "60", at: 1000 } });
  expect(w.decision()?.revisions).toBeUndefined();

  const lead = setup();
  await openOwnerDecision(lead.ctx, { ...choices, source: "lead", origin: lane.thread });
  expect((await routeFormSubmission(lead.routing, lane.thread, { id: "61", content: "Closed", attachments: [] }, { messageId: 1, answers: [] })).side).toBe("lead");
  expect(lead.decision()?.dismissed).toBeUndefined();
});

test("a single document item posts a form and keeps its recording token", async () => {
  const w = setup();
  const text = "## Decisions\n### D3. Which path?\n1. Keep\n2. Replace\nRecommend: 1\nReason: Less work";
  const parsed = parseDecisionDoc(text);
  expect(parsed.problems).toEqual([]);
  const interview = interviewForm(parsed, "plan.md");
  if (!interview || "problem" in interview) throw new Error("Expected an interview");
  await openLaneDecision(w.ctx, lane, { id: "row", text: serializeInterviewText(interview) });
  expect(w.item()?.id).toBe("D3");
  expect((await w.submit({ item: "D3", choice: 2 })).side).toBe("direct");
  const token = w.store.get("decision-d1-r1")?.text.match(/--answer (d1=@[\w-]+)/)?.[1];
  const answer = parseInterviewAnswer(token ?? "", 1000);
  if (!answer) throw new Error("Missing recording token");
  const applied = applyInterviewAnswer(text, answer);
  if ("problem" in applied) throw new Error(applied.problem);
  expect(parseDecisionDoc(applied.text).items[0]?.decided).toMatchObject({ choice: 2, by: "d1" });
});
