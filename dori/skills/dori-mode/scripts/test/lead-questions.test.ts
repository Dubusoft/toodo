import { afterEach, expect, test } from "bun:test";
import { Socket } from "node:net";
import { readDecisions } from "../src/decision-store.ts";
import { routeToodoOwnerMessage } from "../src/decision-toodo-cards.ts";
import { LeadQuestions } from "../src/lead-questions.ts";
import { ToodoChat, type ToodoChatMessage } from "../src/messenger/toodo-chat.ts";
import { type OmoAnswer, type OmoResponse, OmoWatch } from "../src/runner/omo-watch.ts";
import { withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const calls = (question = "Which region?", options = ["East", "West"]) =>
  new Map([["call", [{ question, options, truncated: false }]]]);

const fixture = () => {
  const { dir, done } = withState();
  cleanups.push(done);
  const created: Record<string, unknown>[] = [];
  const posts: unknown[] = [];
  const threads = new Map<number, { id: number; status: string; awaiting: boolean }>();
  const chat = new ToodoChat({
    call: async (name, args) => {
      switch (name) {
        case "create_thread": {
          created.push(args);
          const thread = { id: 40 + created.length, status: "open", awaiting: false };
          threads.set(thread.id, thread);
          return thread;
        }
        case "list_threads": return [...threads.values()];
        case "update_thread": {
          const thread = threads.get(Number(args.id));
          if (!thread) throw new Error("unknown thread");
          if (args.status === "open") thread.status = "open";
          if (args.awaiting === true) thread.awaiting = true;
          return thread;
        }
        case "reply_in_chat": {
          if (threads.get(Number(args.thread_id))?.status !== "open") throw new Error("not an open thread");
          posts.push(args.thread_id);
          return { id: posts.length, body: args.body, channelId: 1, threadId: args.thread_id, author: "agent" };
        }
        default: throw new Error(name);
      }
    },
    uploadAttachment: async () => { throw new Error("unexpected upload"); },
    attachment: async () => { throw new Error("unexpected attachment"); },
  });
  const ctx = { config: { stateDir: dir, displayTimeZone: "UTC" }, toodo: () => chat, now: () => 1, home: "" };
  const steers: { text: string; key: string }[] = [];
  const events: string[] = [];
  const lead = new LeadQuestions(async (text, key, current) => {
    if (!current("lead")) return false;
    steers.push({ text, key });
    return true;
  });
  const route = (message: ToodoChatMessage) => routeToodoOwnerMessage({
    stateDir: dir, leadQuestions: lead, now: () => 2, lanes: async () => [],
    store: () => { throw new Error("unexpected lane"); }, log: (line) => { throw new Error(line); },
    emit: async (_, line) => { events.push(line); },
  }, ctx.toodo, message);
  const responses: { id: string; call: string; response: OmoAnswer }[] = [];
  const responder = (result: OmoResponse) => ({
    respond: async (id: string, call: string, response: OmoAnswer) => { responses.push({ id, call, response }); return result; },
  });
  return { ctx, lead, created, threads, posts, events, steers, route, responses, responder, cards: () => readDecisions(dir).decisions };
};

const reply: ToodoChatMessage = { id: 10, body: "2", author: "user", attachments: [], place: { kind: "thread", id: 41 } };

test("a fresh lead reuses the open decision and its answer reaches the new call", async () => {
  const w = fixture();
  await w.lead.sample(w.ctx, "old", calls());
  await w.lead.sample(w.ctx, "lead", calls());
  expect(w.cards()).toMatchObject([{ id: "d1", source: "lead", doc: "lead question tool", blocking: true,
    recommend: 1, thread: "toodo:thread/41", question: "Which region?", options: ["East", "West"] }]);
  expect(w.posts).toEqual([41]);
  expect(w.threads.get(41)?.awaiting).toBe(true);
  await w.route(reply);
  await w.route(reply);
  expect(w.events).toHaveLength(1);
  expect(w.events[0]).toStartWith("OWNER_DECISION_ANSWERED - d1 ");
  expect(w.steers.map((s) => s.key)).toEqual(["decision-d1-r1"]);
  expect(w.steers[0]?.text).toContain('choice=2 "West"');
});

test("the saved thread reopens before posting and is replaced only when missing", async () => {
  const w = fixture();
  await w.lead.sample(w.ctx, "lead", calls());
  const thread = w.threads.get(41);
  if (!thread) throw new Error("missing thread");
  thread.status = "closed";
  const restarted = new LeadQuestions(async () => false);
  await restarted.sample(w.ctx, "next", calls("Which backup?"));
  w.threads.clear();
  await restarted.sample(w.ctx, "last", calls("Which target?"));
  expect(w.created).toEqual(Array(2).fill({ lead_questions: true, title: "Dori 질문" }));
  expect(w.posts).toEqual([41, 41, 42]);
});

const twoQuestions = () => new Map([["call", [
  { question: "Which region?", options: ["East", "West"], truncated: false },
  { question: "Which tier?", options: ["Free", "Pro", "Team"], truncated: false },
]]]);

test("a call with two questions opens one decision with one form and steers one answer", async () => {
  const w = fixture();
  await w.lead.sample(w.ctx, "lead", twoQuestions());
  const [card, ...rest] = w.cards();
  expect(rest).toEqual([]);
  expect(card).toMatchObject({ id: "d1", source: "lead", doc: "lead question tool", blocking: true,
    thread: "toodo:thread/41", options: [] });
  expect(card?.form?.items).toMatchObject([
    { id: "Q1", question: "Which region?", recommend: null, options: ["East", "West"] },
    { id: "Q2", question: "Which tier?", recommend: null, options: ["Free", "Pro", "Team"] },
  ]);
  expect(w.posts).toEqual([41]);
  const submission = { ...reply, formOf: { messageId: 1, answers: [{ item: "Q1", choice: 2 }, { item: "Q2", choice: 3 }] } };
  expect(await w.route(submission)).toBe("lead");
  await w.route(submission);
  expect(w.steers.map((s) => s.key)).toEqual(["decision-d1-r1"]);
  expect(w.steers[0]?.text).toStartWith("[dori] Owner answered OWNER_DECISION_ANSWERED - d1 ");
  expect(w.steers[0]?.text).toContain("West");
  expect(w.steers[0]?.text).toContain("Team");
});

test("a replayed call with two questions does not open a second decision", async () => {
  const w = fixture();
  await w.lead.sample(w.ctx, "lead", twoQuestions());
  const restarted = new LeadQuestions(async () => false);
  await restarted.sample(w.ctx, "lead", twoQuestions());
  expect(w.cards().map((d) => d.id)).toEqual(["d1"]);
  expect(w.posts).toEqual([41]);
});

test("two open calls with the same number of questions each open their own form", async () => {
  const w = fixture();
  const [questions] = twoQuestions().values();
  await w.lead.sample(w.ctx, "lead", new Map([["first", questions!], ["second", questions!]]));
  expect(w.cards().map((d) => d.id)).toEqual(["d1", "d2"]);
});

test("a call with a question lacking options is refused whole, without a partial form", async () => {
  const w = fixture();
  const mixed = new Map([["call", [
    { question: "Which region?", options: ["East", "West"], truncated: false },
    { question: "What now?", options: ["Wait"], truncated: false },
  ]]]);
  await w.lead.sample(w.ctx, "lead", mixed);
  await w.lead.sample(w.ctx, "lead", mixed);
  expect(w.created).toEqual([]);
  expect(w.cards()).toEqual([]);
  expect(w.steers).toHaveLength(1);
});

test("too few options steer a refusal once without creating a thread or decision", async () => {
  const w = fixture();
  const live = calls("What now?", ["Wait"]);
  await w.lead.sample(w.ctx, "lead", live);
  await w.lead.sample(w.ctx, "lead", live);
  expect(w.created).toEqual([]);
  expect(w.cards()).toEqual([]);
  expect(w.steers.map((s) => s.text)).toEqual([
    "[dori] Not sent to the owner: a question needs 2-9 options. Ask again with options, or use dori decision open.",
  ]);
});

test.each([true, false])("the form answer is journaled once and steered only before timeout (live: %s)", async (live) => {
  const w = fixture();
  const open = calls();
  await w.lead.sample(w.ctx, "lead", open);
  if (!live) open.clear();
  expect(w.lead.asking).toBe(live);
  expect(w.cards()[0]?.state).toBe("open");
  const submission = { ...reply, formOf: { messageId: 1, answers: [{ item: "D1", choice: 2 }] } };
  expect(await w.route(submission)).toBe("lead");
  await w.route(submission);
  expect(w.events).toHaveLength(1);
  expect(w.events[0]).toStartWith("OWNER_DECISION_ANSWERED - d1 ");
  expect(w.events[0]).toContain("dori decision close d1 --choice 2");
  expect(w.steers).toEqual(live ? [{ key: "decision-d1-r1", text: `[dori] Owner answered ${w.events[0]}` }] : []);
  expect(w.cards()[0]?.state).toBe("answered");
});

test("a form answer closes the lead's omo question itself and is not steered", async () => {
  const w = fixture();
  await w.lead.sample(w.ctx, "lead", calls(), w.responder({ ok: true }));
  expect(await w.route({ ...reply, formOf: { messageId: 1, answers: [{ item: "D1", choice: 2 }] } })).toBe("lead");
  expect(w.responses).toMatchObject([{ id: "lead", call: "call", response: { answers: { q1: { selected: ["West"] } } } }]);
  expect(w.responses[0]?.response.comment).toStartWith("[dori] Owner answered OWNER_DECISION_ANSWERED - d1 ");
  expect(w.steers).toEqual([]);
});

test("an answer omo refuses is steered as before", async () => {
  const w = fixture();
  await w.lead.sample(w.ctx, "lead", calls(), w.responder({ ok: false, reason: "unknown_request" }));
  await w.route({ ...reply, formOf: { messageId: 1, answers: [{ item: "D1", choice: 2 }] } });
  expect(w.responses).toHaveLength(1);
  expect(w.steers.map((s) => s.key)).toEqual(["decision-d1-r1"]);
  expect(w.steers[0]?.text).toBe(w.responses[0]?.response.comment);
});

test("a two-question form answers q1 and q2 in order, own words in the comment", async () => {
  const w = fixture();
  await w.lead.sample(w.ctx, "lead", twoQuestions(), w.responder({ ok: true }));
  await w.route({ ...reply, formOf: { messageId: 1, answers: [{ item: "Q1", choice: 2 }, { item: "Q2", choice: 3 }] } });
  expect(w.responses.map((r) => r.response.answers)).toEqual([{ q1: { selected: ["West"] }, q2: { selected: ["Team"] } }]);
  const later = fixture();
  await later.lead.sample(later.ctx, "lead", twoQuestions(), later.responder({ ok: true }));
  await later.route({ ...reply, formOf: { messageId: 1, answers: [{ item: "Q1", text: "North" }, { item: "Q2", choice: 1 }] } });
  expect(later.responses[0]?.response.answers).toEqual({ q2: { selected: ["Free"] } });
  expect(later.responses[0]?.response.comment).toContain("North");
  expect(later.steers).toEqual([]);
});

/** Feed observer frames in memory; no timer, terminal or listening socket participates. */
class Peer extends Socket {
  override write(): boolean { return true; }
  frame(row: object): void { this.emit("data", JSON.stringify({ sessionId: "lead", ...row }) + "\n"); }
  reply(id: string, data: object): void { this.frame({ type: "response", id, success: true, data }); }
}

test("confirmation alone wakes a held observer even with identical session status", async () => {
  let next = Promise.withResolvers<Peer>();
  const watch = new OmoWatch({
    agentDir: "/fake", list: async (path) => path.endsWith("/tui") ? ["fake.sock"] : [],
    read: async () => Buffer.alloc(32), timers: { set: (fn) => fn, clear: () => {} },
    connect: () => {
      const peer = new Peer();
      queueMicrotask(() => {
        peer.emit("connect");
        next.resolve(peer);
        next = Promise.withResolvers<Peer>();
      });
      return peer;
    },
  });
  cleanups.push(() => watch.close());
  const first = watch.wait("lead");
  const observer = await next.promise;
  observer.reply("p", { mode: "tui", capabilities: ["tui_observer"] });
  observer.reply("l", { sessions: [{ sessionId: "lead" }] });
  observer.reply("s", { snapshot: [{ sessionId: "lead" }] });
  const initial = watch.wait("lead", (await first)?.version);
  (await next.promise).reply("st", { sessionId: "lead" });
  await initial;
  observer.frame({ type: "tool_execution_start", toolName: "ask_user_question", toolCallId: "call",
    args: { waitForAnswer: true, questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] } });
  const status = next.promise;
  const before = await watch.wait("lead");
  const held = watch.wait("lead", before?.version);
  const open = watch.questions("lead");
  expect(open.size).toBe(0);
  (await status).reply("st", { sessionId: "lead", lifecycle: { waitingOn: { human: [{ kind: "question", requestId: "call" }] } } });
  expect((await held)?.version).not.toBe(before?.version);
  expect(open.get("call")?.[0]?.options).toEqual(["A", "B"]);
  observer.frame({ type: "tool_execution_end", toolCallId: "call", result: { timedOut: true } });
  expect(open.size).toBe(0);
});
