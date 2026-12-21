import { afterEach, expect, test } from "bun:test";
import { storePath, withState } from "../test/fakes.ts";
import { routeFormSubmission, routeOwnerMessage } from "./decision-inbound.ts";
import { readDecisions } from "./decision-store.ts";
import { SqliteLaneMessages } from "./lane-messages.ts";
import type { ToodoChat } from "./messenger/toodo-chat.ts";
import { closeOwnerDecision, type DecisionContext, openLaneDecision, openOwnerDecision } from "./owner-decisions.ts";
import { applyInterviewAnswer, interviewForm, parseDecisionDoc, parseInterviewAnswer } from "./runner/decision-doc.ts";
import { LEAD_QUESTION_TOOL_DOC, serializeDecisionText, serializeInterviewText } from "./runner/decision-text.ts";
import type { FormAnswer } from "./runner/interview-form.ts";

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

test("a lead question tool decision posts a form item with no recommended option", async () => {
  const w = setup();
  await openOwnerDecision(w.ctx, { ...choices, doc: LEAD_QUESTION_TOOL_DOC, source: "lead", origin: lane.thread });
  expect(w.item()).toMatchObject({ id: "D1", options: choices.options, recommend: null, allowText: true });
  expect(w.decision()?.recommend).toBe(1);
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
