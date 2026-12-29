import { afterEach, expect, test } from "bun:test";

import { closeOwnerDecision, closeStaleDecisions, type DecisionContext, decisionListLine, openLaneDecision, openOwnerDecision } from "../src/owner-decisions.ts";
import type { LaneThreadRouting } from "../src/lane-thread-inbound.ts";
import { decisionDeliveryTick } from "../src/decision-delivery.ts";
import { parseAnswerForm } from "../src/decision-inbound.ts";
import { markTimedOutInLane, markWentAhead, patchOne, readDecisions, type TargetLane } from "../src/decision-store.ts";
import { ackLaneMessage, SqliteLaneMessages, updateLaneMessage } from "../src/lane-messages.ts";
import { ToodoChat, type ToodoChatMessage } from "../src/messenger/toodo-chat.ts";
import {
  interviewChoices, LANE_QUESTION_TOOL_DOC, serializeDecisionText, serializeInterviewText, serializeRequestText,
} from "../src/runner/decision-text.ts";
import { decodeFormValue } from "../src/runner/interview-form.ts";
import {
  OWNER_REMIND_MAX_WAIT_MS, ownerRemindDueAt, remindOwnerDecisions, routeToodoOwnerMessage, toodoAnswerReceipts, toodoDecisionTick,
} from "../src/decision-toodo-cards.ts";
import type { ToodoWrite } from "../src/toodo-client.ts";
import { storePath, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const choices = { question: "Which path?", options: ["Keep", "Replace", "Drop"], recommend: 2, reason: "smaller", waiting: "the choice", blocking: true };

type Posted = { id: number; threadId: number | null; body: string; actions: { key: string; label: string; style?: string }[]; handles: number[]; changeable: boolean; form?: unknown; attachments?: unknown };

/**
 * toodo-server's chat tools as Dori calls them, in memory: task threads, posts, the waiting marks with their questions,
 * receipts. `keepsQuestion: false` is a server older than the question, which lists none and refuses one; `decided`
 * is a server whose close_chat_actions takes what the lead decided on a card, `formNotice` one with set_form_notice.
 */
const fakeToodo = ({ keepsQuestion = true, decided = false, formNotice = false } = {}) => {
  const threads: { id: number; taskId: number; status: string; awaitingAt: number | null; title?: string; awaitingQuestion?: string | null }[] = [];
  const events: string[] = [];
  const fail = { mark: false, close: false, reply: false, notice: false };
  const notices: [unknown, unknown][] = [];
  const effectKeys: string[] = [];
  const closed: number[] = [];
  const closes: Record<string, unknown>[] = [];
  const posts: Posted[] = [];
  const awaiting = new Map<number, boolean>();
  const receipts: string[] = [];
  const pending: unknown[] = [];
  let ids = 100;
  const chat = new ToodoChat({
    call: async (name: string, args: Record<string, unknown> = {}) => {
      switch (name) {
        case "peek_pending": return pending;
        case "list_threads": return args.task_id === undefined ? threads : threads.filter((t) => t.taskId === args.task_id);
        case "create_thread": {
          const t = {
            id: threads.length + 1, taskId: args.task_id as number, status: "open", awaitingAt: null, title: args.title as string,
            ...(keepsQuestion ? { awaitingQuestion: null } : {}),
          };
          threads.push(t);
          return t;
        }
        case "reply_in_chat": {
          if (args.effect_key !== undefined) effectKeys.push(args.effect_key as string);
          if (fail.reply) throw new Error("post failed");
          const post: Posted = { id: ++ids, threadId: (args.thread_id as number | undefined) ?? null, body: args.body as string, actions: (args.actions as Posted["actions"] | undefined) ?? [], handles: args.handles as number[], changeable: args.changeable === true };
          if (args.form !== undefined) post.form = args.form;
          if (args.attachments !== undefined) post.attachments = args.attachments;
          posts.push(post);
          events.push("reply");
          return { id: post.id, channelId: 1, threadId: post.threadId, author: "agent", body: post.body, attachments: [] };
        }
        case "update_thread": {
          // As toodo-server does: a waiting thread is open, and marking one waiting reopens it.
          const t = threads.find((x) => x.id === args.id);
          if (args.status !== undefined) { events.push(`status ${String(args.status)}`); if (t) t.status = args.status as string; }
          if (args.question !== undefined && !keepsQuestion) throw new Error("unknown field `question`");
          if (args.awaiting !== undefined) {
            if (fail.mark) throw new Error("mark failed");
            events.push(`awaiting ${String(args.awaiting)}`);
            awaiting.set(args.id as number, args.awaiting as boolean);
            if (t) { t.awaitingAt = args.awaiting ? 1 : null; if (args.awaiting) t.status = "open"; }
            if (t && keepsQuestion) t.awaitingQuestion = args.awaiting ? (args.question as string | undefined) ?? t.awaitingQuestion ?? null : null;
          }
          return {};
        }
        case "close_chat_actions": if (fail.close) throw new Error("close failed"); closed.push(args.id as number); closes.push(args); return {};
        case "set_form_notice":
          if (fail.notice) throw new Error("notice failed");
          notices.push([args.id, args.notice]);
          return {};
        case "ack_chat": receipts.push(`ack ${String(args.ids)}`); return [];
        case "mark_chat_handled": receipts.push(`handled ${String(args.id)} reply ${String(args.reply_id)}`); return {};
        default: throw new Error(`unexpected tool ${name}`);
      }
    },
    uploadAttachment: async () => { throw new Error("unexpected upload"); },
    attachment: async () => { throw new Error("unexpected download"); },
    capabilities: async () => ({
      effectKey: false, statusLine: false, takeIds: false, decided, form: false, formNotice, taskDocuments: false, keyedDecisions: false,
    }),
  });
  return { chat, threads, posts, awaiting, receipts, events, fail, notices, closed, closes, pending, effectKeys };
};

/** Lane decisions opened as the supervisor opens them. */
const world = (server: { keepsQuestion?: boolean; decided?: boolean; formNotice?: boolean } = {}) => {
  const state = withState();
  cleanups.push(state.done);
  const toodo = fakeToodo(server);
  let report = 0;
  const ctx: DecisionContext = {
    config: { stateDir: state.dir, displayTimeZone: "UTC" }, toodo: () => toodo.chat, now: () => 1_000, home: "/home/test",
  };
  const lanes: (TargetLane & { readonly thread: string })[] = [];
  const ask = async (key: string, task: number, text = serializeDecisionText(choices)) => {
    const lane = { key, task, thread: "toodo:thread/99", runner: "mini", lastRecoveryAt: 5, openedAt: "2026-11-13T00:00:00.000Z" };
    if (!lanes.some((l) => l.key === key)) lanes.push(lane);
    const opened = await openLaneDecision(ctx, lane, { id: `row-${key}-${++report}`, text });
    if (!opened) throw new Error("not a decision text");
    return opened.decision;
  };
  const logs: string[] = [];
  /** Every lead event and supervisor log line of routing, the delivery tick and the card tick. */
  const trace: string[] = [];
  const tick = (language?: string) => toodoDecisionTick({
    stateDir: state.dir, chat: () => toodo.chat, home: "/home/test", ...(language ? { language } : {}),
    log: (line) => { logs.push(line); trace.push(line); },
  });
  const store = new SqliteLaneMessages(storePath(state.dir));
  const emitted: string[] = [];
  const routing: LaneThreadRouting = { stateDir: state.dir, store: () => store, lanes: async () => lanes, now: () => 2_000, withdrawForFiles: async () => {}, emit: async (_id, line) => { emitted.push(line); trace.push(line); }, log: (line) => { trace.push(line); } };
  let owner = 500;
  const say = (thread: number, body: string): ToodoChatMessage =>
    ({ id: ++owner, place: { kind: "thread", id: thread }, author: "user", body, attachments: [] });
  const submit = (post: Posted, choice: number): ToodoChatMessage => ({
    ...say(post.threadId ?? 0, "Form submitted"), formOf: { messageId: post.id, answers: [{ item: "D1", choice }] },
  });
  const route = (m: ToodoChatMessage) => routeToodoOwnerMessage(routing, () => toodo.chat, m);
  const decision = (id: string) => readDecisions(state.dir).decisions.find((d) => d.id === id);
  const deliveryTick = (extra: Partial<DecisionContext> = {}) =>
    decisionDeliveryTick({ ...ctx, ...extra, enqueue: (_id, line) => { trace.push(line); }, log: (line) => { trace.push(line); } }, store, async () => lanes);
  return { ctx, toodo, ask, tick, deliveryTick, logs, trace, store, emitted, say, submit, route, decision, lanes, dir: state.dir };
};

const interviewFixture = () => interviewChoices({
  path: "notes/cache plan.md",
  items: ["D1", "D2", "D3"].map((id) => ({ id, question: `Question ${id}?`, options: ["Keep", "Replace"], recommend: 1,
    details: [{ label: "근거", text: "Less work" }], allowText: true })),
}, { question: "How should we configure the cache?", waiting: "Implementation" });

test("a lane interview posts one titled MCP form without actions and names the form in the thread's waiting mark", async () => {
  const w = world();
  const fixture = interviewFixture();
  await openLaneDecision({ ...w.ctx, taskInfo: async () => ({ title: "Cache setup", status: "in_progress" }) },
    { key: "ap-1731-1", task: 1731, thread: "toodo:thread/99" }, { id: "form", text: serializeInterviewText(fixture) });
  expect(w.toodo.posts).toHaveLength(1);
  expect(w.toodo.posts[0]).toMatchObject({ actions: [], changeable: false, form: { title: "[인터뷰] Cache setup", items: [
    { id: "D1", question: "Question D1?", allow_text: true, options: ["Keep", "Replace"], recommend: 1,
      details: [{ label: "근거", text: "Less work" }] },
    { id: "D2", allow_text: true }, { id: "D3", allow_text: true },
  ] } });
  expect(w.toodo.posts[0]?.form).not.toHaveProperty("items.0.allowText");
  expect(w.toodo.posts[0]?.body).toStartWith("[인터뷰] Cache setup · cache plan.md · 결정 3개\n");
  expect(w.toodo.threads[0]?.awaitingQuestion).toBe("[인터뷰 d1] How should we configure the cache?");
});

const mcpFormSubmission = (id: number, messageId: number, text: string) => ({
  id, messageId, channelId: 1, threadId: 1, author: "user", body: "Form submitted", attachments: [],
  formOf: { messageId, answers: [
    { item: "D1", choice: 2, text: null }, { item: "D2", choice: 1, text: null }, { item: "D3", choice: null, text },
  ] },
});

test("formOf reaches the delegated lane, supersedes the delivered answer before ack, and locks on ack", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731, serializeInterviewText(interviewFixture()));
  const submit = async (id: number, text: string) => {
    w.toodo.pending.splice(0, 1, mcpFormSubmission(id, d.toodo?.message ?? 0, text));
    const [message] = await w.toodo.chat.pending(false);
    if (!message) throw new Error("missing submission");
    return w.route(message);
  };
  expect(await submit(501, "three days")).toBe("direct");
  const first = w.store.get("decision-d1-r1");
  expect(first?.text).toContain('- D3 Question D3?: 직접 입력 "three days"');
  if (!first) throw new Error("missing lane revision");
  updateLaneMessage(w.store, first, { state: "delivered" }, 2_001);
  expect(await submit(502, "one day")).toBe("direct");
  const corrected = w.store.get("decision-d1-r2");
  expect(corrected?.text).toContain("Revision r2 replaces r1");
  const command = corrected?.text.match(/dori report ap-1731-1 interview --doc 'notes\/cache plan.md' --answer d1=@([\w-]+)/);
  expect(decodeFormValue(command?.[1] ?? "")).toEqual([
    { item: "D1", choice: 2 }, { item: "D2", choice: 1 }, { item: "D3", text: "one day" },
  ]);
  if (!corrected) throw new Error("missing correction");
  updateLaneMessage(w.store, corrected, { state: "acked" }, 2_002);
  expect(await submit(503, "two days")).toBe("direct");
  expect(w.store.get("decision-d1-r3")).toBeUndefined();
  expect(w.toodo.posts.at(-1)?.handles).toEqual([503]);
  await w.deliveryTick();
  await w.tick();
  expect(w.decision(d.id)?.state).toBe("closed");
  expect(w.toodo.closed).toEqual([d.toodo?.message ?? 0]);
});

test("a formOf message goes to the lead when the lane's session cannot take it", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731, serializeInterviewText(interviewFixture()));
  w.lanes.length = 0;
  w.toodo.pending.push(mcpFormSubmission(501, d.toodo?.message ?? 0, "one day"));
  const [message] = await w.toodo.chat.pending(false);
  if (!message) throw new Error("missing submission");
  expect(await w.route(message)).toBe("lead");
  expect(w.store.get("decision-d1-r1")).toBeUndefined();
  expect(w.decision(d.id)).toMatchObject({ state: "answered", answers: [{ message: "501", form: [{ item: "D1", choice: 2 },
    { item: "D2", choice: 1 }, { item: "D3", text: "one day" }] }] });
  expect(w.emitted[0]).toStartWith("OWNER_DECISION_ANSWERED ");
  expect(w.emitted[0]).toContain("dori decision interview --doc 'notes/cache plan.md' --task 1731 --answer d1=@");
});

test("a question posts a single form in its task thread and a request takes a reply; both mark the thread waiting", async () => {
  const w = world();
  const question = await w.ask("ap-1731-1", 1731);
  await w.ask("ap-1732-1", 1732, serializeRequestText({ need: "the 2FA code", reason: "login", waiting: "deploy", blocking: true }));
  await w.tick();
  await w.tick();
  expect(w.toodo.threads.map((t) => t.taskId)).toEqual([1731, 1732]);
  const [card, request] = w.toodo.posts;
  expect(w.toodo.posts).toHaveLength(2);
  expect(card?.threadId).toBe(1);
  expect(card?.actions).toEqual([]);
  expect(card?.form).toEqual({ title: "[결정] Toodo #1731", items: [
    { id: "D1", question: choices.question, options: choices.options, recommend: 2, allow_text: true,
      details: [{ label: "근거", text: choices.reason }, { label: "대기", text: choices.waiting }] },
  ] });
  expect(card?.body.split("\n\n").slice(0, 2)).toEqual(["[결정 d1] · Toodo #1731 · 레인 ap-1731-1", "질문: Which path?"]);
  expect(card?.body).not.toContain("1. Keep");
  expect(card?.changeable).toBe(false);
  expect(request?.form).toBeUndefined();
  expect(request?.actions).toEqual([]);
  expect(request?.changeable).toBe(false);
  expect(request?.body.split("\n\n")[1]).toBe("필요한 것: the 2FA code");
  expect(w.decision(question.id)?.toodo).toEqual({ place: "toodo:thread/1", message: card?.id ?? 0, awaiting: true });
  expect([...w.toodo.awaiting]).toEqual([[1, true], [2, true]]);
});

test("a question's option descriptions reach the posted form as option_descriptions", async () => {
  const w = world();
  await w.ask("ap-1731-1", 1731, serializeDecisionText({ ...choices, optionDescriptions: [null, "Rewrite the module.", "Remove it."] }));
  await w.tick();
  expect(w.toodo.posts[0]?.form).toEqual({ title: "[결정] Toodo #1731", items: [
    { id: "D1", question: choices.question, options: choices.options, option_descriptions: [null, "Rewrite the module.", "Remove it."],
      recommend: 2, allow_text: true, details: [{ label: "근거", text: choices.reason }, { label: "대기", text: choices.waiting }] },
  ] });
});

test("a card for a 7000-character question keeps its body within the server's message limit and the form keeps the question", async () => {
  const w = world();
  const question = "q".repeat(7000);
  await w.ask("ap-1731-1", 1731, serializeDecisionText({ ...choices, question }));
  await w.tick();
  expect(w.toodo.posts[0]?.body.length).toBeLessThanOrEqual(8000);
  expect((w.toodo.posts[0]?.form as { items: { question: string }[] }).items[0]?.question).toBe(question);
});

test("an older runner's STEP report retains its source, context and options in a single form", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731, [
    "DECISION v2", "Q: Which path?", "DOC: plan.md D1", "STEP: 1/2 REST 4", "CONTEXT: The old path is slow.",
    "1) Keep", "2) Replace", "3) Drop", "4) Take remaining recommendations", "REC 2: smaller", "WAIT: the choice", "MODE: blocking",
  ].join("\n"));
  const post = w.toodo.posts[0]!;
  expect(post.actions).toEqual([]);
  expect(post.form).toMatchObject({ items: [{ options: [...choices.options, "Take remaining recommendations"],
    details: expect.arrayContaining([expect.objectContaining({ text: "plan.md D1" }), expect.objectContaining({ text: "The old path is slow." })]) }] });
  expect(w.toodo.threads[0]?.awaitingQuestion).toBe("[결정 d1] Which path?");
  expect(await w.route(w.submit(post, 4))).toBe("direct");
  expect(w.decision(d.id)?.revisions?.at(-1)?.choice).toBe(4);
  expect(w.store.get("decision-d1-r1")?.text).toStartWith("[dori] Owner answered d1 (Which path?): 4. Take remaining recommendations");
  const plain = world();
  await plain.ask("ap-1732-1", 1732);
  expect(await plain.route(plain.say(1, "나머지는 추천대로"))).toBe("lead");
});

test("a card names its task by title in its head and a new task thread takes that title; a failed lookup falls back to the number", async () => {
  const w = world();
  const titles = new Map([[1731, "Fix the\nlogin page"]]);
  const ctx: DecisionContext = {
    ...w.ctx,
    taskInfo: async (task) => {
      const title = titles.get(task);
      if (title === undefined) throw new Error("toodo-server unreachable");
      return { title, status: "in_progress" };
    },
  };
  await openOwnerDecision(ctx, { ...choices, source: "lane", task: 1731, lane: "ap-1731-1" });
  await openOwnerDecision(ctx, { ...choices, source: "lane", task: 1732, lane: "ap-1732-1" });
  expect(w.toodo.posts.map((p) => p.body.split("\n\n")[0])).toEqual([
    "[결정 d1] Fix the login page · 레인 ap-1731-1", "[결정 d2] · Toodo #1732 · 레인 ap-1732-1",
  ]);
  expect(w.toodo.threads.map((t) => [t.taskId, t.title])).toEqual([[1731, "Fix the\nlogin page"], [1732, "#1732"]]);
});

test("a request card names its file as written, outside the supervisor's home too, while a secret beside it stays masked", async () => {
  const w = world();
  const token = `ghp_${"a1B2".repeat(9)}`;
  const file = "/Users/mini/.config/android/release.jks";
  await w.ask("ap-1733-1", 1733, serializeRequestText({ need: "the signed release keystore", reason: `the old ${token} was revoked`, file, waiting: "deploy", blocking: true }));
  await w.tick();
  const body = w.toodo.posts[0]?.body ?? "";
  expect(body).toContain(`보내는 곳: 파일 '${file}'에 넣어 주세요.`);
  expect(body).not.toContain("chmod");
  expect(body).toContain("이유: the old [REDACTED] was revoked");
  expect(body).not.toContain(token);
});

test("a request card carries no captures and keeps its text, and a lead's form asks for none", async () => {
  const w = world();
  const text = serializeRequestText({ need: "the code shown in login.png", reason: "login", waiting: "deploy", blocking: true });
  await w.ask("ap-1734-1", 1734, text);
  const asked: string[] = [];
  const ctx: DecisionContext = { ...w.ctx, captures: async (d) => { asked.push(d.id); return { attachments: [41], missed: true }; } };
  await openLaneDecision(ctx, { key: "ap-1735-1", task: 1735, thread: "toodo:thread/99" }, { id: "request", text });
  await openOwnerDecision(ctx, { ...choices, source: "lead", task: 1736 });
  expect(asked).toEqual([]);
  const [plain, request, lead] = w.toodo.posts;
  expect(request?.body).toBe((plain?.body ?? "").replace("d1", "d2").replaceAll("1734", "1735"));
  expect(request).not.toHaveProperty("attachments");
  expect(request?.form).toBeUndefined();
  expect(lead).not.toHaveProperty("attachments");
});

test("a form with missed captures says so on its first item with room, never in the stored decision", async () => {
  const w = world();
  const ctx: DecisionContext = { ...w.ctx, captures: async () => ({ attachments: [41, 42], missed: true }) };
  const fixture = interviewFixture();
  const full = Array.from({ length: 6 }, (_, i) => ({ label: `L${i}`, text: "x" }));
  const items = fixture.form.items.map((item, i) => (i === 0 ? { ...item, details: full } : item));
  const opened = await openLaneDecision(ctx, { key: "ap-1731-1", task: 1731, thread: "toodo:thread/99" },
    { id: "form", text: serializeInterviewText({ ...fixture, form: { ...fixture.form, items } }) });
  const note = { label: "캡처", text: "일부 캡처를 첨부하지 못했습니다. 필요하시면 레인에 캡처를 다시 요청해 주세요." };
  const posted = w.toodo.posts[0]?.form as { items: { details: unknown[] }[] };
  expect(w.toodo.posts[0]?.attachments).toEqual([41, 42]);
  expect(posted.items.map((i) => i.details)).toEqual([full, [{ label: "근거", text: "Less work" }, note], [{ label: "근거", text: "Less work" }]]);
  expect(JSON.stringify(w.decision(opened?.decision.id ?? ""))).not.toContain("캡처");
});

test("a card posted before a crash is taken as the decision's card when its captures got other ids", async () => {
  const w = world();
  const ctx: DecisionContext = {
    ...w.ctx, captures: async () => ({ attachments: [41], missed: false }),
    toodo: () => ({
      taskThread: (task, title) => w.toodo.chat.taskThread(task, title), ensureOpen: (id) => w.toodo.chat.ensureOpen(id),
      awaiting: (thread, on, question) => w.toodo.chat.awaiting(thread, on, question),
      reply: async () => { throw new Error("effect_key \"k\" already posted chat message 77 with other content; resend the exact earlier content"); },
    }),
  };
  const opened = await openLaneDecision(ctx, { key: "ap-1731-1", task: 1731, thread: "toodo:thread/99" },
    { id: "form", text: serializeInterviewText(interviewFixture()) });
  expect(opened?.decision).toMatchObject({ state: "open", message: "77", toodo: { message: 77, awaiting: true } });
});

test("a decision without a task gets its card in the Toodo thread it was asked from, and only one with neither goes to the default room", async () => {
  const w = world();
  w.toodo.threads.push({ id: 7, taskId: 0, status: "open", awaitingAt: null });
  await openOwnerDecision(w.ctx, { ...choices, source: "lead", origin: "toodo:thread/7" });
  await openOwnerDecision(w.ctx, { ...choices, question: "Which name?", source: "lead" });
  await w.tick();
  expect(w.toodo.posts.map((p) => p.threadId)).toEqual([7, null]);
  expect(w.decision("d1")?.toodo?.place).toBe("toodo:thread/7");
  expect(w.decision("d2")?.toodo?.place).toBe("toodo:channel/1");
  expect(w.toodo.awaiting.get(7)).toBe(true);
});

test("submitting option 2 sends the answer straight to the lane and takes the waiting mark off", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  await w.tick();
  const card = w.toodo.posts[0]!;
  const submission = w.submit(card, 2);
  expect(await w.route(submission)).toBe("direct");
  expect(w.store.get("decision-d1-r1")?.text).toBe("[dori] Owner answered d1 (Which path?): 2. Replace. Revision r1. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1");
  expect(w.emitted).toEqual([`DECISION_ANSWER_DIRECT ap-1731-1 d1 r1 choice=2 "Replace" decision-d1-r1 from toodo:thread/1/${submission.id} via form: queued for the lane, nothing to do`]);
  // No receipt post: the submission is marked handled against the card.
  expect(w.toodo.posts).toHaveLength(1);
  expect(w.toodo.receipts).toEqual([`handled ${submission.id} reply ${card.id}`]);
  // A restart before the take must not record the submission twice.
  expect(await w.route(submission)).toBe("direct");
  expect(w.toodo.posts).toHaveLength(1);
  expect(w.toodo.receipts).toEqual([`handled ${submission.id} reply ${card.id}`]);
  await w.tick();
  expect(w.toodo.awaiting.get(1)).toBe(false);
  expect(w.decision(d.id)?.revisions?.map((r) => `r${r.rev}:${r.choice}`)).toEqual(["r1:2"]);
});

test("with two questions in one thread, a bare number answers the one still waiting after the other form was submitted", async () => {
  const w = world();
  await w.ask("ap-1731-1", 1731);
  await w.ask("ap-1731-1", 1731, serializeDecisionText({ ...choices, question: "Which name?" }));
  await w.tick();
  const [first, second] = w.toodo.posts;
  expect([first?.threadId, second?.threadId]).toEqual([1, 1]);
  // Both wait on the owner: a bare number names neither.
  expect(await w.route(w.say(1, "3"))).toBe("lead");

  const v = world();
  await v.ask("ap-1731-1", 1731);
  await v.ask("ap-1731-1", 1731, serializeDecisionText({ ...choices, question: "Which name?" }));
  await v.tick();
  const card = v.toodo.posts[0]!;
  expect(await v.route(v.submit(card, 2))).toBe("direct");
  expect(await v.route(v.say(1, "1"))).toBe("direct");
  expect(v.store.get("decision-d2-r1")?.text).toStartWith("[dori] Owner answered d2 (Which name?): 1. Keep. Revision r1.");
  expect(v.decision("d1")?.revisions?.map((r) => `r${r.rev}:${r.choice}`)).toEqual(["r1:2"]);
  expect(v.emitted.filter((l) => l.startsWith("OWNER_DECISION_ANSWERED"))).toEqual([]);
});

test("a reply on the card: a bare number answers the lane directly, any other text is the lead's answer and stays INBOUND", async () => {
  const w = world();
  await w.ask("ap-1731-1", 1731);
  await w.tick();
  const text = w.say(1, "let me think about it");
  expect(await w.route(text)).toBe("lead");
  expect(w.emitted).toHaveLength(1);
  expect(w.emitted[0]).toStartWith("OWNER_DECISION_ANSWERED ap-1731-1 d1 blocking toodo:thread/1: Which path?; run dori decision close d1 --text");
  expect(w.decision("d1")?.answers).toEqual([{ channel: "toodo:thread/1", message: String(text.id), at: 2_000 }]);
  await w.tick();
  expect(w.toodo.awaiting.get(1)).toBe(false);

  const v = world();
  await v.ask("ap-1731-1", 1731);
  await v.tick();
  const three = v.say(1, "3");
  expect(await v.route(three)).toBe("direct");
  expect(v.store.get("decision-d1-r1")?.text).toStartWith("[dori] Owner answered d1 (Which path?): 3. Drop. Revision r1.");
  expect(v.toodo.posts).toHaveLength(1);
  expect(v.toodo.receipts).toEqual([`handled ${three.id} reply ${v.toodo.posts[0]?.id}`]);
});

test("`d<ID>: <text>` is a direct answer in the owner's own words; it must name its decision and carry no attachment", async () => {
  const w = world();
  await w.ask("ap-1731-1", 1731);
  await w.tick();
  const reply = w.say(1, "  D1:  Use the existing SQLite store ");
  expect(await w.route(reply)).toBe("direct");
  expect(w.store.get("decision-d1-r1")?.text).toBe('[dori] Owner answered d1 (Which path?) in their own words: "Use the existing SQLite store". Revision r1. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1');
  expect(w.emitted).toEqual([`DECISION_ANSWER_DIRECT ap-1731-1 d1 r1 text "Use the existing SQLite store" decision-d1-r1 from toodo:thread/1/${reply.id}: queued for the lane, nothing to do`]);
  expect(w.toodo.posts).toHaveLength(1);
  expect(w.toodo.receipts).toEqual([`handled ${reply.id} reply ${w.toodo.posts[0]?.id}`]);
  expect(w.decision("d1")?.answers).toBeUndefined();
  expect(parseAnswerForm({ content: "d1: Keep it", attachments: [{}] })).toBeUndefined();
  expect(parseAnswerForm({ content: "Use the existing SQLite store", attachments: [] })).toBeUndefined();
  expect(parseAnswerForm({ content: "d1:   ", attachments: [] })).toBeUndefined();
  expect(parseAnswerForm({ content: `d1: ${"x".repeat(2001)}`, attachments: [] })).toBeUndefined();
  expect(parseAnswerForm({ content: `d01:\n${"x".repeat(2000)}`, attachments: [] })).toEqual({ id: "d1", text: "x".repeat(2000) });
});

test("`d<ID>: <text>` on an interview form or an unknown decision goes to the lead", async () => {
  const form = world();
  await form.ask("ap-1731-1", 1731, serializeInterviewText(interviewFixture()));
  expect(await form.route(form.say(1, "d1: one day"))).toBe("lead");
  expect(form.store.list()).toEqual([]);

  const unknown = world();
  await unknown.ask("ap-1731-1", 1731);
  expect(await unknown.route(unknown.say(1, "d9: Use the existing SQLite store"))).toBe("lead");
  expect(unknown.store.list()).toEqual([]);
  expect(unknown.decision("d1")?.revisions).toBeUndefined();
});

const codeRequest = serializeRequestText({ need: "the 2FA code", reason: "login", waiting: "deploy", blocking: true });

test("`d<ID>: <text>` on a lane's request goes straight to the lane, which acks it closed; the value shows in no lead line, log, post or note", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731, codeRequest);
  await w.tick();
  expect(w.toodo.awaiting.get(1)).toBe(true);
  const reply = w.say(1, "d1: 482913");
  expect(await w.route(reply)).toBe("direct");
  expect(w.store.get("decision-d1-r1")?.text).toBe('[dori] Owner answered d1 (the 2FA code) in their own words: "482913". Use it only for this request and keep it out of reports, task notes, the repo and other threads. Revision r1. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1');
  expect(w.emitted).toEqual([`DECISION_ANSWER_DIRECT ap-1731-1 d1 r1 text decision-d1-r1 from toodo:thread/1/${reply.id}: queued for the lane, nothing to do`]);
  expect(w.toodo.receipts).toEqual([`handled ${reply.id} reply ${w.toodo.posts[0]?.id}`]);
  await w.tick();
  expect(w.toodo.awaiting.get(1)).toBe(false);

  updateLaneMessage(w.store, w.store.get("decision-d1-r1")!, { state: "delivered" }, 2_001);
  const second = w.say(1, "d1: 571204");
  expect(await w.route(second)).toBe("direct");
  expect(w.store.get("decision-d1-r2")?.text).toBe('[dori] Owner changed the answer to d1 (the 2FA code) to their own words: "571204". Use it only for this request and keep it out of reports, task notes, the repo and other threads. Revision r2 replaces r1; follow r2. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r2');
  expect(w.emitted.at(-1)).toStartWith(`DECISION_ANSWER_CORRECTED ap-1731-1 d1 r2 text decision-d1-r2 replaces r1 from toodo:thread/1/${second.id}:`);

  ackLaneMessage(w.store, "ap-1731-1", "decision-d1-r2", 2_002);
  const notes: string[] = [];
  await w.deliveryTick({ taskNotes: { addProgressNote: async (_task, note) => { notes.push(note); return { wrote: true } as ToodoWrite; } } });
  await w.tick();
  expect(w.decision(d.id)).toMatchObject({ state: "closed", closeText: "레인 ap-1731-1이 직접 쓴 답을 받았습니다" });
  expect(w.trace).toContain("DECISION_ANSWER_ACKED ap-1731-1 d1 r2 text decision-d1-r2: the lane confirmed it received the answer; the decision closes, nothing to do");
  expect(notes).toEqual([]);
  expect(w.toodo.posts).toHaveLength(1);
  const lines = [...w.trace, decisionListLine(w.decision(d.id)!, 3_000)].join("\n");
  expect(lines).not.toContain("OWNER_DECISION_ANSWERED");
  expect(lines).not.toMatch(/482913|571204/);
});

test("a bare number, `d<ID>=<N>`, unnamed text or a message with a file on a lane's request is the lead's answer, with nothing queued", async () => {
  const file = { id: 9, name: "code.txt", contentType: "text/plain", size: 6 };
  for (const [body, attachments] of [["482", []], ["d1=482", []], ["the code is 482913", []], ["d1: 482913", [file]]] as const) {
    const w = world();
    await w.ask("ap-1731-1", 1731, codeRequest);
    const reply = { ...w.say(1, body), attachments: [...attachments] };
    expect(await w.route(reply)).toBe("lead");
    expect(w.store.list()).toEqual([]);
    expect(w.decision("d1")?.revisions).toBeUndefined();
    expect(w.decision("d1")).toMatchObject({ state: "answered", answers: [{ channel: "toodo:thread/1", message: String(reply.id) }] });
    expect(w.emitted).toHaveLength(1);
    expect(w.emitted[0]).toStartWith(`OWNER_DECISION_ANSWERED ap-1731-1 d1 blocking toodo:thread/1: [request] the 2FA code; the owner's reply is message toodo:thread/1/${reply.id}`);
    // The lead holds an answer now, so a later named one is the lead's too.
    expect(await w.route(w.say(1, "d1: 571204"))).toBe("lead");
    expect(w.store.list()).toEqual([]);
  }
});

test("a request's answer queued for a lane that then closes or is relaunched is handed to the lead, and the stale close leaves it open", async () => {
  for (const [now, reason] of [
    [{ closedAt: "2026-12-01T00:00:00.000Z" }, "lane ap-1731-1 is closed"],
    [{ lastRecoveryAt: 9 }, "lane ap-1731-1 was relaunched, replaced or moved"],
  ] as const) {
    const w = world();
    await w.ask("ap-1731-1", 1731, codeRequest);
    await w.tick();
    const reply = w.say(1, "d1: 482913");
    expect(await w.route(reply)).toBe("direct");
    const lane = { ...w.lanes[0]!, ...now };
    w.lanes.splice(0, 1, ...("closedAt" in now ? [] : [lane]));
    await w.deliveryTick();
    await closeStaleDecisions({ ...w.ctx, log: (line) => { w.trace.push(line); }, lanes: async () => [lane], tasks: async () => [] });
    await w.tick();
    expect(w.trace).toContain(`DECISION_ANSWER_UNDELIVERED ap-1731-1 d1 r1 decision-d1-r1: ${reason}; take the answer over with dori decision close d1; the owner's reply is message toodo:thread/1/${reply.id}, read it with get_chat_message`);
    expect(w.trace.join("\n")).not.toContain("482913");
    expect(w.decision("d1")).toMatchObject({ state: "open", revisions: [{ delivery: { state: "undelivered" } }] });
    expect(w.toodo.awaiting.get(1)).toBe(false);
    expect(w.toodo.posts).toHaveLength(1);
  }
});

test("an answer in the owner's own words corrects an earlier form answer the lane may have", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  const card = w.toodo.posts[0]!;
  await w.route(w.submit(card, 2));
  updateLaneMessage(w.store, w.store.get("decision-d1-r1")!, { state: "delivered" }, 2_001);
  const reply = w.say(1, "d1: Keep both for now");
  expect(await w.route(reply)).toBe("direct");
  expect(w.store.get("decision-d1-r2")?.text).toBe('[dori] Owner changed the answer to d1 (Which path?) to their own words: "Keep both for now". Revision r2 replaces r1; follow r2. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r2');
  expect(w.emitted.at(-1)).toStartWith(`DECISION_ANSWER_CORRECTED ap-1731-1 d1 r2 text "Keep both for now" decision-d1-r2 replaces r1 from toodo:thread/1/${reply.id}:`);
  expect(w.toodo.posts).toHaveLength(1);
  expect(w.toodo.receipts.at(-1)).toBe(`handled ${reply.id} reply ${card.id}`);
  expect(w.decision(d.id)?.revisions?.map((r) => `r${r.rev}:${r.choice ?? r.text}`)).toEqual(["r1:2", "r2:Keep both for now"]);
});

test("a request answered by a reply reaches the lead with its value; the close settles the reply in Toodo and posts one close line under the card", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731, serializeRequestText({ need: "the 2FA code", reason: "login", waiting: "deploy", blocking: true }));
  await w.tick();
  const value = w.say(1, "482913");
  expect(await w.route(value)).toBe("lead");
  expect(w.emitted[0]).toStartWith(`OWNER_DECISION_ANSWERED ap-1731-1 d1 blocking toodo:thread/1: [request] the 2FA code; the owner's reply is message toodo:thread/1/${value.id}`);
  const toodo = toodoAnswerReceipts(w.dir, () => w.toodo.chat);
  await closeOwnerDecision({
    ...w.ctx,
    receipts: { ack: async (_c, m) => { await toodo.ack(m); }, handled: async (c, m) => { await toodo.handled(c, m); } },
  }, d.id, { text: "code 482913" });
  expect(w.toodo.receipts).toEqual([`ack ${value.id}`, `handled ${value.id} reply ${w.toodo.posts[0]?.id}`]);
  await w.tick();
  await w.tick();
  expect(w.toodo.posts.slice(1).map((p) => p.body)).toEqual(["d1 요청 처리. 레인 ap-1731-1에 전달합니다."]);
});

test("a close's --from can name an owner reply in the Toodo chat that no decision recorded: it is acked and handled, and the close does not say the lead decided", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  await w.tick();
  const reply = w.say(1, "1");
  const toodo = toodoAnswerReceipts(w.dir, () => w.toodo.chat);
  await closeOwnerDecision({
    ...w.ctx,
    receipts: { ack: async (_c, m) => { await toodo.ack(m); }, handled: async (c, m) => { await toodo.handled(c, m); } },
  }, d.id, { text: "Keep.", choice: 1, from: `toodo:thread/1/${reply.id}` });
  expect(w.toodo.receipts).toEqual([`ack ${reply.id}`, `handled ${reply.id} reply ${w.toodo.posts[0]?.id}`]);
  await w.tick();
  await w.tick();
  expect(w.toodo.posts.slice(1).map((p) => p.body)).toEqual(["d1 결정 반영: 1번(Keep). 레인 ap-1731-1에 전달합니다."]);
});

test("closing a card clears its thread's waiting mark and the tick does not repost the close", async () => {
  const w = world();
  const { decision } = await openOwnerDecision(w.ctx, { ...choices, source: "lead", task: 7 });
  await w.tick();
  expect(w.toodo.awaiting.get(1)).toBe(true);
  await closeOwnerDecision(w.ctx, decision.id, { text: "Go with the replacement.", choice: 2 });
  await w.tick();
  await w.tick();
  expect(w.toodo.posts.map((p) => p.threadId)).toEqual([1, null, 1]);
  expect(w.toodo.awaiting.get(1)).toBe(false);
});

test("a second form submission supersedes the queued answer until the lane acknowledges", async () => {
  const w = world();
  await w.ask("ap-1731-1", 1731);
  const card = w.toodo.posts[0];
  if (!card) throw new Error("missing decision card");
  await w.route(w.submit(card, 2));
  await w.route(w.submit(card, 3));

  expect(w.store.get("decision-d1-r1")?.state).toBe("superseded");
  expect(w.store.get("decision-d1-r2")?.text).toContain("3. Drop. Revision r2.");
});

test("a form choice on a lead decision raises the answer without queueing a lane message", async () => {
  const w = world();
  const { decision } = await openOwnerDecision(w.ctx, { ...choices, source: "lead", task: 7 });
  const card = w.toodo.posts[0];
  if (!card) throw new Error("missing decision card");

  expect(await w.route(w.submit(card, 2))).toBe("lead");

  expect(w.store.list()).toEqual([]);
  expect(w.emitted).toHaveLength(1);
  expect(w.emitted[0]).toContain('choice=2 "Replace" via form');
  expect(w.emitted[0]).toContain(`dori decision close ${decision.id} --choice 2`);
});

test("a card for a closed origin thread reopens it first and marks it waiting right after the post", async () => {
  const w = world();
  w.toodo.threads.push({ id: 7, taskId: 0, status: "closed", awaitingAt: null });
  const { decision } = await openOwnerDecision(w.ctx, { ...choices, source: "lead", origin: "toodo:thread/7" });
  expect(w.toodo.events).toEqual(["status open", "reply", "awaiting true"]);
  expect(w.toodo.threads[0]).toMatchObject({ status: "open", awaitingAt: 1 });
  expect(w.decision(decision.id)?.toodo?.awaiting).toBe(true);
});

test("a failed waiting mark after the post keeps the decision and the next tick sets the mark", async () => {
  const w = world();
  w.toodo.fail.mark = true;
  const d = await w.ask("ap-1731-1", 1731);
  expect(w.decision(d.id)).toMatchObject({ state: "open", toodo: { place: "toodo:thread/1" } });
  expect(w.decision(d.id)?.toodo?.awaiting).toBeUndefined();
  await w.tick();
  expect(w.logs.some((l) => l.startsWith("TOODO_DECISION_AWAITING_FAILED"))).toBe(true);
  w.toodo.fail.mark = false;
  await w.tick();
  expect(w.toodo.threads[0]?.awaitingAt).toBe(1);
  expect(w.decision(d.id)?.toodo?.awaiting).toBe(true);
});

test("the tick sets a waiting mark the server lost even though the cache says it is on", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  expect(w.decision(d.id)?.toodo?.awaiting).toBe(true);
  const thread = w.toodo.threads[0];
  if (!thread) throw new Error("missing thread");
  thread.awaitingAt = null;
  await w.tick();
  expect(w.toodo.threads[0]?.awaitingAt).toBe(1);
  expect(w.logs).toContain("TOODO_DECISION_AWAITING toodo:thread/1 on");
});

test("the tick reopens a waiting thread that was closed", async () => {
  const w = world();
  await w.ask("ap-1731-1", 1731);
  const thread = w.toodo.threads[0];
  if (!thread) throw new Error("missing thread");
  thread.status = "closed";
  await w.tick();
  expect(thread).toMatchObject({ status: "open", awaitingAt: 1 });
});

test("the tick clears a server mark when no decision in the thread waits any more", async () => {
  const w = world();
  await w.ask("ap-1731-1", 1731);
  const card = w.toodo.posts[0];
  if (!card) throw new Error("missing decision card");
  await w.route(w.submit(card, 2));
  const thread = w.toodo.threads[0];
  if (!thread) throw new Error("missing thread");
  // The cache already says off after one tick; a mark set again on the server is still cleared.
  await w.tick();
  thread.awaitingAt = 1;
  await w.tick();
  expect(thread.awaitingAt).toBeNull();
});

test("a waiting thread names its newest open question, moves to the one left when it is answered, and clears with the last", async () => {
  const w = world();
  const first = await w.ask("ap-1731-1", 1731);
  await w.ask("ap-1731-1", 1731, serializeDecisionText({ ...choices, question: "Which name?" }));
  const thread = w.toodo.threads[0];
  if (!thread) throw new Error("missing thread");
  expect(thread.awaitingQuestion).toBe("[결정 d2] Which name?");
  // A progress message after the card leaves the question the thread waits on.
  await w.ctx.toodo().reply({ kind: "thread", id: thread.id }, "[progress] still building");
  await w.tick();
  expect(thread.awaitingQuestion).toBe("[결정 d2] Which name?");
  await closeOwnerDecision(w.ctx, "d2", { text: "Keep the old name.", choice: 1 });
  await w.tick();
  expect(thread).toMatchObject({ awaitingAt: 1, awaitingQuestion: "[결정 d1] Which path?" });
  await closeOwnerDecision(w.ctx, first.id, { text: "Go with the replacement.", choice: 2 });
  await w.tick();
  expect(thread).toMatchObject({ awaitingAt: null, awaitingQuestion: null });
});

test("a server that keeps no question still gets its waiting mark, without one", async () => {
  const w = world({ keepsQuestion: false });
  const d = await w.ask("ap-1731-1", 1731);
  // The card's mark carried the question and was refused; the tick sets the mark as this server takes it.
  expect(w.decision(d.id)?.toodo?.awaiting).toBeUndefined();
  await w.tick();
  await w.tick();
  expect(w.toodo.threads[0]).toEqual({ id: 1, taskId: 1731, status: "open", awaitingAt: 1, title: expect.any(String) });
  expect(w.logs.filter((line) => line.startsWith("TOODO_DECISION_AWAITING"))).toEqual(["TOODO_DECISION_AWAITING toodo:thread/1 on"]);
});

/** Marks `id`'s newest revision acked by its lane, as the delivery round records the lane's ack. */
const ackNewest = (dir: string, id: string) => patchOne(dir, id, (x) => ({
  ...x, revisions: x.revisions?.map((r, i, all) => (i === all.length - 1 ? { ...r, delivery: { ...r.delivery, state: "acked" as const } } : r)),
}));

test("a form stays open until the lane acks the answer, then the tick locks it once", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  const card = w.toodo.posts[0]!;
  await w.route(w.submit(card, 2));
  await w.tick();
  expect(w.toodo.closed).toEqual([]);
  ackNewest(w.dir, d.id);
  await w.tick();
  await w.tick();
  expect(w.toodo.closed).toEqual([card.id]);
  expect(w.decision(d.id)?.toodo?.actionsClosed).toBe(true);
});

test("closing or cancelling a decision locks its card once; a request card has no buttons to lock", async () => {
  const w = world();
  const { decision } = await openOwnerDecision(w.ctx, { ...choices, source: "lead", task: 7 });
  const cancelled = await w.ask("ap-1731-1", 1731);
  await w.ask("ap-1732-1", 1732, serializeRequestText({ need: "the 2FA code", reason: "login", waiting: "deploy", blocking: true }));
  const [first, , second] = w.toodo.posts;
  await closeOwnerDecision(w.ctx, decision.id, { text: "Go with the replacement.", choice: 2 });
  await closeOwnerDecision(w.ctx, cancelled.id, { text: "Not needed.", cancel: true });
  await closeOwnerDecision(w.ctx, "d3", { text: "Got it." });
  await w.tick();
  await w.tick();
  expect(w.toodo.closed.sort()).toEqual([first!.id, second!.id].sort());
});

test("a failed lock is logged and retried next round", async () => {
  const w = world();
  const { decision } = await openOwnerDecision(w.ctx, { ...choices, source: "lead", task: 7 });
  await closeOwnerDecision(w.ctx, decision.id, { text: "Go with the replacement.", choice: 2 });
  w.toodo.fail.close = true;
  await w.tick();
  expect(w.logs.some((l) => l.startsWith(`TOODO_DECISION_LOCK_FAILED ${decision.id}`))).toBe(true);
  expect(w.decision(decision.id)?.toodo?.actionsClosed).toBeUndefined();
  w.toodo.fail.close = false;
  await w.tick();
  await w.tick();
  expect(w.toodo.closed).toEqual([w.toodo.posts[0]!.id]);
  expect(w.decision(decision.id)?.toodo?.actionsClosed).toBe(true);
});

test("the supervisor locks a closed lane's waiting form and its thread stops waiting", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731, serializeDecisionText({ ...choices, blocking: false }));
  await w.tick();
  expect(w.toodo.awaiting.get(1)).toBe(true);
  await closeStaleDecisions({
    ...w.ctx, log: (line) => { w.logs.push(line); }, lanes: async () => [{ key: "ap-1731-1", closedAt: "2026-12-01T00:00:00.000Z" }],
    tasks: async () => [],
  });
  await w.tick();
  expect(w.decision(d.id)?.state).toBe("closed");
  expect(w.toodo.closed).toEqual([w.toodo.posts[0]?.id ?? 0]);
  expect(w.toodo.awaiting.get(1)).toBe(false);
});

test("a stored legacy card the lead settled before any owner answer locks with the lead's choice and answer", async () => {
  const w = world({ decided: true });
  const d = await w.ask("ap-1731-1", 1731);
  patchOne(w.dir, d.id, (x) => ({ ...x, form: undefined }));
  await closeOwnerDecision(w.ctx, d.id, { text: `  Go with the replacement. ${"x".repeat(5000)}  `, choice: 2 });
  await w.tick();
  await w.tick();
  const close = w.toodo.closes[0]!;
  expect(w.toodo.closes).toHaveLength(1);
  expect(close).toMatchObject({ id: w.toodo.posts[0]!.id, decided_key: `${d.id}:2` });
  expect(close.decided_note).toBe(`Go with the replacement. ${"x".repeat(5000)}`.slice(0, 4000));
});

test("a lead's lane answer without a choice records only its answer on a legacy card", async () => {
  const w = world({ decided: true });
  const d = await w.ask("ap-1731-1", 1731);
  patchOne(w.dir, d.id, (x) => ({ ...x, form: undefined }));
  await closeOwnerDecision(w.ctx, d.id, { text: "Keep both for now." });
  await w.tick();
  expect(w.toodo.closes).toEqual([{ id: w.toodo.posts[0]!.id, decided_note: "Keep both for now." }]);
});

test("no decided values for an owner's answer, a cancel, a lead decision, or the recommendation the work went on", async () => {
  const w = world({ decided: true });
  const answered = await w.ask("ap-1731-1", 1731);
  const cancelled = await w.ask("ap-1732-1", 1732);
  const { decision: own } = await openOwnerDecision(w.ctx, { ...choices, source: "lead", task: 7 });
  const stale = await w.ask("ap-1733-1", 1733);
  await w.route(w.submit(w.toodo.posts[0]!, 2));
  await closeOwnerDecision(w.ctx, answered.id, { text: "Go with the replacement.", choice: 2 });
  await closeOwnerDecision(w.ctx, cancelled.id, { text: "Not needed.", cancel: true });
  await closeOwnerDecision(w.ctx, own.id, { text: "Go with the replacement.", choice: 2 });
  // As closeStaleDecisions closes a nonblocking question whose lane ended: on the recommendation the work went on.
  await closeOwnerDecision(w.ctx, stale.id, { text: "The lane ended.", choice: 2, proceeded: true });
  expect(w.decision(stale.id)?.proceeded).toBe(true);
  await w.tick();
  expect(w.toodo.closes).toHaveLength(4);
  for (const close of w.toodo.closes) expect(Object.keys(close)).toEqual(["id"]);
});

test("a server without decided gets the lead's lane answer locked with the id only", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  await closeOwnerDecision(w.ctx, d.id, { text: "Go with the replacement.", choice: 2 });
  await w.tick();
  expect(w.toodo.closes).toEqual([{ id: w.toodo.posts[0]!.id }]);
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** 12:00 in Asia/Seoul (03:00 UTC). */
const T0 = Date.UTC(2026, 11, 15, 3);

/** Two cards in task 7's thread and one in task 8's, all opened at T0, and the reminder step at a given time. */
const remindWorld = async () => {
  const w = world();
  const d1 = await w.ask("ap-7-1", 7);
  const d2 = await w.ask("ap-7-1", 7, serializeDecisionText({ ...choices, question: "Which cache?" }));
  const d3 = await w.ask("ap-8-1", 8);
  for (const d of [d1, d2, d3]) patchOne(w.dir, d.id, (x) => ({ ...x, openedAt: T0 }));
  const cards = w.toodo.posts.length;
  const remind = (now: number, extra: Partial<Parameters<typeof remindOwnerDecisions>[0]> = {}) => remindOwnerDecisions({
    stateDir: w.dir, chat: () => w.toodo.chat, log: (line) => { w.logs.push(line); }, now, afterMin: 1440, timeZone: "Asia/Seoul", ...extra,
  });
  const reminders = () => w.toodo.posts.slice(cards);
  return { ...w, d1, d2, d3, remind, reminders, place: (id: string) => w.decision(id)?.toodo?.place ?? "" };
};

test("an owner reminder waits ownerRemindAfterMin, then doubles its wait up to 7 days; remindAt holds the first one", () => {
  expect(ownerRemindDueAt({ openedAt: 0 }, DAY)).toBe(DAY);
  expect(ownerRemindDueAt({ openedAt: 0, remindAt: 5 * DAY }, DAY)).toBe(5 * DAY);
  expect(ownerRemindDueAt({ openedAt: 0, remindAt: HOUR }, DAY)).toBe(DAY);
  expect(ownerRemindDueAt({ openedAt: 0, remindedAt: DAY, reminders: 1 }, DAY)).toBe(3 * DAY);
  expect(ownerRemindDueAt({ openedAt: 0, remindedAt: 3 * DAY, reminders: 2 }, DAY)).toBe(7 * DAY);
  expect(ownerRemindDueAt({ openedAt: 0, remindedAt: 7 * DAY, reminders: 3 }, DAY)).toBe(14 * DAY);
  expect(ownerRemindDueAt({ openedAt: 0, remindedAt: 14 * DAY, reminders: 9 }, DAY)).toBe(14 * DAY + OWNER_REMIND_MAX_WAIT_MS);
});

test("due cards are reminded in one post per chat place, recorded on each, and not again before the doubled wait", async () => {
  const w = await remindWorld();
  await w.remind(T0 + DAY - 1);
  expect(w.reminders()).toEqual([]);
  await w.remind(T0 + DAY);
  expect(w.reminders().map((p) => p.body)).toEqual([
    "Still waiting for your answer:\n- Which path? (1 day)\n- Which cache? (1 day)",
    "Still waiting for your answer:\n- Which path? (1 day)",
  ]);
  expect(w.reminders().map((p) => [p.actions, p.handles])).toEqual([[[], []], [[], []]]);
  expect(w.logs).toContain(`TOODO_DECISION_REMINDED ${w.place(w.d1.id)} ${w.d1.id},${w.d2.id}`);
  expect(w.decision(w.d1.id)).toMatchObject({ remindedAt: T0 + DAY, reminders: 1 });
  await w.remind(T0 + 3 * DAY - 1);
  expect(w.reminders()).toHaveLength(2);
  await w.remind(T0 + 3 * DAY);
  expect(w.reminders()).toHaveLength(4);
  expect(w.reminders()[2]?.body).toBe("Still waiting for your answer:\n- Which path? (3 days)\n- Which cache? (3 days)");
  expect(w.decision(w.d3.id)).toMatchObject({ remindedAt: T0 + 3 * DAY, reminders: 2 });
});

test("a card's remindAt holds its first reminder, and a card no longer waiting on the owner gets none", async () => {
  const w = await remindWorld();
  patchOne(w.dir, w.d1.id, (x) => ({ ...x, remindAt: T0 + 2 * DAY }));
  patchOne(w.dir, w.d3.id, (x) => ({ ...x, state: "answered" }));
  await w.remind(T0 + DAY);
  expect(w.reminders().map((p) => p.body)).toEqual(["Still waiting for your answer:\n- Which cache? (1 day)"]);
  await w.remind(T0 + 2 * DAY);
  expect(w.reminders().map((p) => p.body).at(-1)).toBe("Still waiting for your answer:\n- Which path? (2 days)");
  expect(w.decision(w.d1.id)).toMatchObject({ remindedAt: T0 + 2 * DAY, reminders: 1 });
  expect(w.decision(w.d3.id)?.remindedAt).toBeUndefined();
});

test("reminders go out only from 09:00 to before 21:00 in displayTimeZone, and ownerRemindAfterMin 0 sends none", async () => {
  const w = await remindWorld();
  // Every card is due an hour after T0; 03:00 UTC, 21:00 KST and 08:59 KST are outside the window.
  await w.remind(T0 + DAY, { afterMin: 60, timeZone: "UTC" });
  await w.remind(Date.UTC(2026, 11, 15, 12), { afterMin: 60 });
  await w.remind(Date.UTC(2026, 11, 15, 23, 59), { afterMin: 60 });
  await w.remind(T0 + DAY, { afterMin: 0 });
  expect(w.reminders()).toEqual([]);
  await w.remind(Date.UTC(2026, 11, 15, 11, 59), { afterMin: 60 });
  expect(w.reminders()).toHaveLength(2);
});

test("a failed reminder post records nothing and is retried next round under the same effect key", async () => {
  const w = await remindWorld();
  w.toodo.fail.reply = true;
  await w.remind(T0 + DAY);
  expect(w.reminders()).toEqual([]);
  expect(w.decision(w.d1.id)?.remindedAt).toBeUndefined();
  expect(w.logs).toContain(`TOODO_DECISION_REMIND_FAILED ${w.place(w.d1.id)}: post failed; retried next round`);
  const tried = [...w.toodo.effectKeys];
  w.toodo.fail.reply = false;
  w.toodo.effectKeys.length = 0;
  await w.remind(T0 + DAY + HOUR);
  expect(w.toodo.effectKeys).toEqual(tried);
  expect(tried[0]).toBe(`decision-remind:${w.d1.id},${w.d2.id}:0,0`);
  w.toodo.effectKeys.length = 0;
  await w.remind(T0 + 3 * DAY + HOUR);
  expect(w.toodo.effectKeys[0]).toBe(`decision-remind:${w.d1.id},${w.d2.id}:1,1`);
});

test("the reminder is written in Korean for a Korean owner, and a request reads as one", async () => {
  const w = await remindWorld();
  patchOne(w.dir, w.d2.id, (x) => ({ ...x, kind: "request", question: "The signed APK" }));
  await w.remind(T0 + DAY + 5 * HOUR, { language: "Korean" });
  expect(w.reminders()[0]?.body).toBe("아직 답을 기다리는 질문이 있어요.\n- Which path? (1일째)\n- 요청: The signed APK (1일째)");
});

const toolText = serializeDecisionText({ ...choices, doc: LANE_QUESTION_TOOL_DOC });
const TIMED_OUT_KO = "레인이 답을 기다리는 시간이 지났습니다. 지금 답해도 레인에 전달됩니다.";
const WENT_AHEAD_KO = "레인이 답을 기다리는 시간이 지나, 답 없이 작업을 이어가고 있습니다. 지금 답하면 레인에 전달되어 그 답을 따릅니다.";

test("a timed-out form gets each notice once, and none after the lane asks again", async () => {
  const w = world({ formNotice: true });
  await w.ask("ap-1731-1", 1731, toolText);
  const card = w.toodo.posts[0]!.id;
  await w.tick("ko");
  expect(w.toodo.notices).toEqual([]);
  markTimedOutInLane(w.dir, w.lanes[0]!, [choices.question], LANE_QUESTION_TOOL_DOC, 5);
  w.toodo.fail.notice = true;
  await w.tick("ko");
  expect(w.logs.at(-1))
    .toBe(`TOODO_DECISION_NOTICE_FAILED d1 toodo:thread/1 ${card}: notice failed; retried next round`);
  w.toodo.fail.notice = false;
  await w.tick("ko");
  await w.tick("ko");
  expect(w.toodo.notices).toEqual([[card, TIMED_OUT_KO]]);
  await markWentAhead(w.dir, async () => new Map([["ap-1731-1", { at: 60 * 60_000 }]]));
  await w.tick("ko");
  await w.tick("ko");
  expect(w.toodo.notices.slice(1)).toEqual([[card, WENT_AHEAD_KO]]);
  await w.ask("ap-1731-1", 1731, toolText);
  await w.tick("ko");
  await w.tick("ko");
  expect(w.toodo.notices.slice(2)).toEqual([[card, null]]);
  expect(w.toodo.posts).toHaveLength(1);
});

test("a form notice follows the owner's language; a closed form or an older server gets none", async () => {
  const w = world({ formNotice: true });
  const d = await w.ask("ap-1731-1", 1731, toolText);
  markTimedOutInLane(w.dir, w.lanes[0]!, [choices.question], LANE_QUESTION_TOOL_DOC, 5);
  await w.tick("en");
  expect(w.toodo.notices.map(([, notice]) => notice))
    .toEqual(["The lane's wait for this answer timed out. An answer now still reaches the lane."]);
  patchOne(w.dir, d.id, (x) => ({ ...x, wentAheadAt: 6 }));
  await closeOwnerDecision(w.ctx, d.id, { text: "Go", choice: 1 });
  await w.tick("en");
  await w.tick("en");
  expect(w.toodo.notices).toHaveLength(1);

  const older = world();
  await older.ask("ap-1731-1", 1731, toolText);
  markTimedOutInLane(older.dir, older.lanes[0]!, [choices.question], LANE_QUESTION_TOOL_DOC, 5);
  await older.tick("ko");
  expect(older.toodo.notices).toEqual([]);
  expect(older.decision("d1")?.toodo?.notice).toBeUndefined();
  expect(older.logs.filter((line) => line.includes("NOTICE"))).toEqual([]);
});

test("a form submitted after its question timed out goes to the lane, and its ack closes the decision", async () => {
  const w = world();
  await w.ask("ap-1731-1", 1731, toolText);
  markTimedOutInLane(w.dir, w.lanes[0]!, [choices.question], LANE_QUESTION_TOOL_DOC, 5);
  expect(await w.route(w.submit(w.toodo.posts[0]!, 2))).toBe("direct");
  const message = w.store.get("decision-d1-r1");
  expect(message).toMatchObject({ state: "queued", refuseWhileAsking: true });
  expect(message?.text).toContain("this answer decides it now");
  ackLaneMessage(w.store, "ap-1731-1", "decision-d1-r1", 3_000);
  await w.deliveryTick();
  await w.tick();
  expect(w.decision("d1")).toMatchObject({ state: "closed", choice: 2, toodo: { actionsClosed: true } });
});
