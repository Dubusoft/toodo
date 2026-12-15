import { afterEach, expect, test } from "bun:test";

import { closeOwnerDecision, closeStaleDecisions, type DecisionContext, openLaneDecision, openOwnerDecision } from "../src/owner-decisions.ts";
import { type DirectRouting } from "../src/decision-inbound.ts";
import { patchOne, readDecisions, type TargetLane } from "../src/decision-store.ts";
import { SqliteLaneMessages } from "../src/lane-messages.ts";
import { ToodoChat, type ToodoChatMessage } from "../src/messenger/toodo-chat.ts";
import { serializeDecisionText, serializeRequestText } from "../src/runner/decision-text.ts";
import { routeToodoOwnerMessage, toodoAnswerReceipts, toodoDecisionTick } from "../src/decision-toodo-cards.ts";
import { storePath, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const choices = { question: "Which path?", options: ["Keep", "Replace", "Drop"], recommend: 2, reason: "smaller", waiting: "the choice", blocking: true };

type Posted = { id: number; threadId: number | null; body: string; actions: { key: string; label: string; style?: string }[]; handles: number[]; changeable: boolean };

/**
 * toodo-server's chat tools as Dori calls them, in memory: task threads, posts, the waiting marks with their questions,
 * receipts. `keepsQuestion: false` is a server older than the question, which lists none and refuses one.
 */
const fakeToodo = ({ keepsQuestion = true } = {}) => {
  const threads: { id: number; taskId: number; status: string; awaitingAt: number | null; title?: string; awaitingQuestion?: string | null }[] = [];
  const events: string[] = [];
  const fail = { mark: false, close: false };
  const closed: number[] = [];
  const posts: Posted[] = [];
  const awaiting = new Map<number, boolean>();
  const receipts: string[] = [];
  let ids = 100;
  const chat = new ToodoChat({
    call: async (name: string, args: Record<string, unknown> = {}) => {
      switch (name) {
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
          const post: Posted = { id: ++ids, threadId: (args.thread_id as number | undefined) ?? null, body: args.body as string, actions: (args.actions as Posted["actions"] | undefined) ?? [], handles: args.handles as number[], changeable: args.changeable === true };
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
        case "close_chat_actions": if (fail.close) throw new Error("close failed"); closed.push(args.id as number); return {};
        case "ack_chat": receipts.push(`ack ${String(args.ids)}`); return [];
        case "mark_chat_handled": receipts.push(`handled ${String(args.id)} reply ${String(args.reply_id)}`); return {};
        default: throw new Error(`unexpected tool ${name}`);
      }
    },
    uploadAttachment: async () => { throw new Error("unexpected upload"); },
    attachment: async () => { throw new Error("unexpected download"); },
  });
  return { chat, threads, posts, awaiting, receipts, events, fail, closed };
};

/** Lane decisions opened as the supervisor opens them. */
const world = (server: { keepsQuestion?: boolean } = {}) => {
  const state = withState();
  cleanups.push(state.done);
  const toodo = fakeToodo(server);
  let report = 0;
  const ctx: DecisionContext = {
    config: { stateDir: state.dir, displayTimeZone: "UTC" }, toodo: () => toodo.chat, now: () => 1_000, home: "/home/test",
  };
  const lanes: TargetLane[] = [];
  const ask = async (key: string, task: number, text = serializeDecisionText(choices)) => {
    const lane = { key, task, thread: "toodo:thread/99", runner: "mini", lastRecoveryAt: 5, openedAt: "2026-11-13T00:00:00.000Z" };
    if (!lanes.some((l) => l.key === key)) lanes.push(lane);
    const opened = await openLaneDecision(ctx, lane, { id: `row-${key}-${++report}`, text });
    if (!opened) throw new Error("not a decision text");
    return opened.decision;
  };
  const logs: string[] = [];
  const tick = () => toodoDecisionTick({ stateDir: state.dir, chat: () => toodo.chat, home: "/home/test", log: (line) => { logs.push(line); } });
  const store = new SqliteLaneMessages(storePath(state.dir));
  const emitted: string[] = [];
  const routing: DirectRouting = { stateDir: state.dir, store: () => store, lanes: async () => lanes, now: () => 2_000, emit: async (_id, line) => { emitted.push(line); }, log: () => {} };
  let owner = 500;
  const say = (thread: number, body: string, choiceOf?: ToodoChatMessage["choiceOf"]): ToodoChatMessage =>
    ({ id: ++owner, place: { kind: "thread", id: thread }, author: "user", body, attachments: [], ...(choiceOf ? { choiceOf } : {}) });
  const route = (m: ToodoChatMessage) => routeToodoOwnerMessage(routing, () => toodo.chat, m);
  const decision = (id: string) => readDecisions(state.dir).decisions.find((d) => d.id === id);
  return { ctx, toodo, ask, tick, logs, store, emitted, say, route, decision, dir: state.dir };
};

test("each open decision gets one card in its task's thread: a question's numbered buttons, a request's none; the thread is marked waiting", async () => {
  const w = world();
  const question = await w.ask("ap-1731-1", 1731);
  await w.ask("ap-1732-1", 1732, serializeRequestText({ need: "the 2FA code", reason: "login", waiting: "deploy", blocking: true }));
  await w.tick();
  await w.tick();
  expect(w.toodo.threads.map((t) => t.taskId)).toEqual([1731, 1732]);
  const [card, request] = w.toodo.posts;
  expect(w.toodo.posts).toHaveLength(2);
  expect(card?.threadId).toBe(1);
  expect(card?.actions).toEqual([
    { key: "d1:1", label: "1. Keep", style: "default" }, { key: "d1:2", label: "2. Replace", style: "primary" }, { key: "d1:3", label: "3. Drop", style: "default" },
  ]);
  expect(card?.body.split("\n\n").slice(0, 3)).toEqual(["[결정 d1] · Toodo #1731 · 레인 ap-1731-1", "질문: Which path?", "1. Keep\n2. Replace ← 추천\n3. Drop"]);
  expect(card?.changeable).toBe(true);
  expect(request?.actions).toEqual([]);
  expect(request?.changeable).toBe(false);
  expect(request?.body.split("\n\n")[1]).toBe("필요한 것: the 2FA code");
  expect(w.decision(question.id)?.toodo).toEqual({ place: "toodo:thread/1", message: card?.id ?? 0, awaiting: true });
  expect([...w.toodo.awaiting]).toEqual([[1, true], [2, true]]);
});

test("an interview item's card is headed [인터뷰 k/N] with its document and item, and \"나머지는 추천대로\" answers it with the rest option", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731, serializeDecisionText({
    ...choices, options: [...choices.options, "나머지는 추천대로 (이 항목 포함 남은 2개)"], doc: "plan.md D1",
    interview: { step: 1, total: 2, rest: 4, context: "배경: the old path is slow." },
  }));
  const body = w.toodo.posts[0]?.body.split("\n\n") ?? [];
  expect(body.slice(0, 3)).toEqual(["[인터뷰 1/2] Toodo #1731 · plan.md D1", "질문: Which path?", "배경: the old path is slow."]);
  expect(body.at(-1)).toEndWith(" 4번을 고르거나 \"나머지는 추천대로\"라고 답하시면 이 항목과 남은 항목을 모두 추천안으로 정합니다.");
  expect(w.toodo.threads[0]?.awaitingQuestion).toBe("[인터뷰 1/2 d1] Which path?");
  expect(await w.route(w.say(1, "나머지는 모두 추천대로 해 주세요"))).toBe("direct");
  expect(w.decision(d.id)?.revisions?.at(-1)?.choice).toBe(4);
  expect(w.store.get("decision-d1-r1")?.text).toStartWith("[dori] Owner answered d1 (Which path?): 4. 나머지는 추천대로");
  // Without an interview item waiting, the same words are an ordinary message for the lead.
  const plain = world();
  await plain.ask("ap-1732-1", 1732);
  expect(await plain.route(plain.say(1, "나머지는 추천대로"))).toBe("lead");
});

test("a card names its task by title in its head and a new task thread takes that title; a failed lookup falls back to the number", async () => {
  const w = world();
  const titles = new Map([[1731, "Fix the\nlogin page"]]);
  const ctx: DecisionContext = {
    ...w.ctx,
    taskTitle: async (task) => { const title = titles.get(task); if (title === undefined) throw new Error("toodo-server unreachable"); return title; },
  };
  await openOwnerDecision(ctx, { ...choices, source: "lane", task: 1731, lane: "ap-1731-1" });
  await openOwnerDecision(ctx, { ...choices, source: "lead", task: 1732 });
  expect(w.toodo.posts.map((p) => p.body.split("\n\n")[0])).toEqual(["[결정 d1] Fix the login page · 레인 ap-1731-1", "[결정 d2] · Toodo #1732"]);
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

test("pressing button 2 on the card sends the answer straight to the lane and takes the waiting mark off", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  await w.tick();
  const card = w.toodo.posts[0]!;
  const press = w.say(1, "2. Replace", { message: card.id, key: "d1:2" });
  expect(await w.route(press)).toBe("direct");
  expect(w.store.get("decision-d1-r1")?.text).toBe("[dori] Owner answered d1 (Which path?): 2. Replace. Revision r1. Confirm with: ~/.toodo/runner/bin/dori report ack decision-d1-r1");
  expect(w.emitted).toEqual([`DECISION_ANSWER_DIRECT ap-1731-1 d1 r1 choice=2 "Replace" decision-d1-r1 from toodo:thread/1/click:toodo-${press.id} via button: queued for the lane, nothing to do`]);
  expect(w.toodo.posts.at(-1)).toMatchObject({ threadId: 1, body: "d1: 2번으로 기록했습니다. 레인 ap-1731-1에 전달하는 중입니다.", handles: [press.id] });
  // The same press seen again (a restart before the take) adds nothing.
  expect(await w.route(press)).toBe("direct");
  expect(w.toodo.posts).toHaveLength(2);
  await w.tick();
  expect(w.toodo.awaiting.get(1)).toBe(false);
  expect(w.decision(d.id)?.revisions?.map((r) => `r${r.rev}:${r.choice}`)).toEqual(["r1:2"]);
});

test("with two cards in one thread, a bare number answers the one still waiting on the owner once the other was answered by its button", async () => {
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
  expect(await v.route(v.say(1, "2. Replace", { message: card.id, key: "d1:2" }))).toBe("direct");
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
  expect(await v.route(v.say(1, "3"))).toBe("direct");
  expect(v.store.get("decision-d1-r1")?.text).toStartWith("[dori] Owner answered d1 (Which path?): 3. Drop. Revision r1.");
  expect(v.toodo.posts.at(-1)?.body).toBe("d1: 3번으로 기록했습니다. 레인 ap-1731-1에 전달하는 중입니다.");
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
  expect(w.toodo.posts.map((p) => p.threadId)).toEqual([1, 1]);
  expect(w.toodo.awaiting.get(1)).toBe(false);
});

test("a second Toodo card choice supersedes the queued answer until the lane acknowledges", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  const card = w.toodo.posts[0];
  if (!card) throw new Error("missing decision card");
  await w.route(w.say(1, "2. Replace", { message: card.id, key: `${d.id}:2` }));

  await w.route(w.say(1, "3. Drop", { message: card.id, key: `${d.id}:3` }));

  expect(w.store.get("decision-d1-r1")?.state).toBe("superseded");
  expect(w.store.get("decision-d1-r2")?.text).toContain("3. Drop. Revision r2.");
});

test("a Toodo card choice on a lead decision raises the answer without queueing a lane message", async () => {
  const w = world();
  const { decision } = await openOwnerDecision(w.ctx, { ...choices, source: "lead", task: 7 });
  const card = w.toodo.posts[0];
  if (!card) throw new Error("missing decision card");

  await w.route(w.say(1, "2. Replace", { message: card.id, key: `${decision.id}:2` }));

  expect(w.store.list()).toEqual([]);
  expect(w.emitted).toHaveLength(1);
  expect(w.emitted[0]).toContain('choice=2 "Replace" via button');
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
  const d = await w.ask("ap-1731-1", 1731);
  const card = w.toodo.posts[0];
  if (!card) throw new Error("missing decision card");
  await w.route(w.say(1, "2. Replace", { message: card.id, key: `${d.id}:2` }));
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

test("a card stays changeable until the lane acks the answer, then the tick locks it once", async () => {
  const w = world();
  const d = await w.ask("ap-1731-1", 1731);
  const card = w.toodo.posts[0]!;
  await w.route(w.say(1, "2. Replace", { message: card.id, key: `${d.id}:2` }));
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
  const [first, second] = w.toodo.posts;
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

test("a waiting card of a lane that closed is closed by the supervisor: its buttons lock and its thread stops waiting", async () => {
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
