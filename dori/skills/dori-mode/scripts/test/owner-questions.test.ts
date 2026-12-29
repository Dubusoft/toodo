import { afterEach, expect, test } from "bun:test";

import { queueLaneMessage, SqliteLaneMessages, ackLaneMessage } from "../src/lane-messages.ts";
import { ToodoChat } from "../src/messenger/toodo-chat.ts";
import { OwnerQuestions } from "../src/owner-questions.ts";
import { ToodoWriteFailed } from "../src/toodo-client.ts";
import { toodoChatMain } from "../src/toodo-chat-cli.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, storePath, withState } from "./fakes.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const done of cleanup.splice(0).reverse()) done(); });

const server = "test.invalid:8000";
const place = { kind: "thread", id: 19 } as const;
const working = { key: "work", fileRun: { id: "r1" } as NonNullable<Lane["fileRun"]> };
const lead = { kind: "lead" } as const;
const fixture = () => {
  const state = withState();
  const messages = new SqliteLaneMessages(storePath(state.dir));
  const otherMessages = new SqliteLaneMessages(storePath(state.dir));
  cleanup.push(state.done, () => messages.close(), () => otherMessages.close());
  const qs = new OwnerQuestions(messages);
  const other = new OwnerQuestions(otherMessages);
  const { question: q } = qs.assign({ server, thread: 19, id: 50, body: "Question?", lane: "work", run: "r1", now: 10, ackMs: 20 },
    (token) => queueLaneMessage(messages, 10, { id: "owner-q-50", lane: "work", subject: "q", text: token }));
  const lane = { kind: "lane", lane: q.lane, run: q.run, token: q.token } as const;
  const events = new Map<string, string>();
  const emit = (id: string, line: string) => { if (!events.has(id)) events.set(id, line); };
  return { messages, qs, other, q, lane, events, emit, stateDir: state.dir };
};

const mockChat = (before: (args: Record<string, unknown>) => unknown = () => {}, supported = true) => {
  const posts: Record<string, unknown>[] = [];
  const chat = new ToodoChat({
    capabilities: async () => ({
      effectKey: supported, takeIds: true, statusLine: true, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
    }),
    attachment: async () => { throw Error("unexpected attachment"); },
    uploadAttachment: async () => { throw Error("unexpected upload"); },
    call: async (tool, args) => {
      expect(tool).toBe("reply_in_chat");
      await before(args);
      posts.push(args);
      return { id: 99, author: "agent", channelId: 1, threadId: 19, body: args.body, attachments: [] };
    },
  });
  return { chat, posts };
};

test("a committed lane reservation beats handover during the post", async () => {
  const w = fixture();
  expect(() => w.other.reserve(server, 50, lead, "Lead", [], 12)).toThrow(/OWNER_QUESTION_HANDOVER/);
  const reserved = w.qs.reserve(server, 50, w.lane, "Lane", [], 12);
  const { chat, posts } = mockChat(() => {
    expect(w.other.get(server, 50)?.state).toBe("publishing");
    expect(w.other.handover(w.q, "owner took over", 13)).toBe(false);
  });
  expect(await w.qs.publish(reserved, chat, () => 14)).toMatchObject({ id: 99 });
  expect(w.qs.get(server, 50)).toMatchObject({ state: "answered", actor: "lane", answer_id: 99 });
  expect(posts).toEqual([{ thread_id: 19, handles: [50], body: "Lane", effect_key: "c-answer:test.invalid:8000:19:50:r1" }]);
});

test("handover beats the lane and only identical lead content receives the stored receipt", async () => {
  const w = fixture();
  expect(() => w.qs.leadTarget(server, place, [])).toThrow(/no unlinked send/);
  expect(w.qs.handover(w.q, "lane paused", 11)).toBe(true);
  expect(() => w.other.leadTarget(server, place, [])).toThrow(/--handles 50/);
  expect(() => w.other.leadTarget(server, { ...place, id: 22 }, [50])).toThrow(/toodo:thread\/19/);
  expect(() => w.other.leadTarget(server, place, [50, 51])).toThrow(/exactly one handle/);
  expect(() => w.other.reserve(server, 50, w.lane, "Lane", [], 12)).toThrow(/--handles 50/);
  const reserved = w.qs.reserve(server, 50, lead, "Lead", [], 12);
  expect(() => w.other.reserve(server, 50, lead, "Different", [], 12)).toThrow(/different content/);
  const { chat, posts } = mockChat();
  expect(await w.qs.publish(reserved, chat, () => 13)).toMatchObject({ id: 99 });
  expect(await w.other.publish(w.other.reserve(server, 50, lead, "Lead", [], 14), chat, () => 15)).toMatchObject({ id: 99, replayed: true });
  expect(() => w.other.reserve(server, 50, lead, "Different", [], 16)).toThrow(/answer 99/);
  expect(posts).toHaveLength(1);
});

test("an ambiguous write keeps its payload for retry; a definite refusal rolls back once", async () => {
  const w = fixture();
  const reserved = w.qs.reserve(server, 50, w.lane, "Original", [], 12);
  const lost = mockChat(() => { throw new ToodoWriteFailed("network reply lost"); });
  await expect(w.qs.publish(reserved, lost.chat, () => 13)).rejects.toThrow("network reply lost");
  expect(w.qs.get(server, 50)?.state).toBe("publishing");
  const refused = mockChat(() => { throw new ToodoWriteFailed("invalid body", "invalidInput"); });
  await w.other.retryPublications(server, refused.chat, () => 14, w.emit);
  expect(w.qs.get(server, 50)).toMatchObject({ state: "assigned", reason: "invalid body" });
  expect(w.events.size).toBe(1);
});

test("capability loss keeps the reservation and raises a stable stuck event without posting", async () => {
  const w = fixture();
  const reserved = w.qs.reserve(server, 50, w.lane, "Original", [], 12);
  const unavailable = mockChat(undefined, false);
  expect(await w.qs.publish(reserved, unavailable.chat, () => 13, w.emit)).toBeUndefined();
  await w.other.retryPublications(server, unavailable.chat, () => 14, w.emit);
  expect(w.qs.get(server, 50)?.state).toBe("publishing");
  expect(w.events.size).toBe(1);
  expect(unavailable.posts).toEqual([]);
});

test("only explicit ack starts the answer timer at the receipt time", async () => {
  const w = fixture();
  ackLaneMessage(w.messages, "work", "owner-q-50", 25);
  await w.qs.tick(async () => [working], 31, 100, w.emit);
  expect(w.qs.get(server, 50)).toMatchObject({ state: "assigned", acked_at: 25, deadline_at: 125 });
  await w.qs.tick(async () => [working], 125, 100, w.emit);
  expect(w.qs.get(server, 50)?.reason).toBe("lane did not answer it in time");
});

test("an unconfirmed runner delivery does not count as ack", async () => {
  const w = fixture();
  w.messages.put({ ...w.messages.get("owner-q-50")!, state: "delivered", deliveredAt: 24, unconfirmed: true });
  await w.qs.tick(async () => [working], 30, 100, w.emit);
  expect(w.qs.get(server, 50)).toMatchObject({ state: "handed", acked_at: null, reason: "lane did not acknowledge it in time" });
});

test("the real lead CLI refuses an unlinked --force send both before and after handover", async () => {
  const w = fixture();
  const deps = depsFor(newWorld(), fakeClock(2_000), w.stateDir, {});
  const flow = { ...deps, tunables: { ...deps.tunables, toodoWriter: { ...deps.tunables.toodoWriter, url: `http://${server}` } } };
  const send = (to: string, handles?: string) => toodoChatMain(["send", "--force"], {
    flow,
    opt: (name) => ({ to, handles, text: "Lead" })[name as "to"],
    need: (name) => { throw Error(`unexpected option ${name}`); },
    die: (message) => { throw Error(message); },
  });
  await expect(send("toodo:thread/19")).rejects.toThrow(/even with --force.*OWNER_QUESTION_HANDOVER/);
  w.qs.handover(w.q, "lane paused", 11);
  await expect(send("toodo:thread/19")).rejects.toThrow(/even with --force.*--handles 50/);
  await expect(send("toodo:thread/20", "50")).rejects.toThrow(/--to toodo:thread\/19 --handles 50/);
});

test("recovery hands over immediately and restart reconciles one missing event", async () => {
  const w = fixture();
  const replaced = { ...working, fileRun: { ...working.fileRun, id: "r2" } };
  await expect(w.qs.tick(async () => [replaced], 11, 100, () => { throw Error("crash before journal"); })).rejects.toThrow("crash before journal");
  expect(w.other.get(server, 50)).toMatchObject({ state: "handed", reason: "lane run was replaced" });
  expect(w.messages.get("owner-q-50")?.state).toBe("superseded");
  await w.other.reconcileHandovers(w.emit);
  await w.other.reconcileHandovers(w.emit);
  expect([...w.events.keys()]).toEqual(["owner-question-handover:50"]);
});

test.each([false, true])("deletion withdraws the question (handed=%s)", (handed) => {
  const w = fixture();
  if (handed) w.qs.handover(w.q, "lane paused", 11);
  w.qs.withdraw(server, place, 50, 12);
  expect(w.qs.get(server, 50)?.state).toBe("withdrawn");
  expect(w.qs.openInThread(server, place.id)).toBeUndefined();
  expect(() => w.other.reserve(server, 50, handed ? lead : w.lane, "No", [], 13)).toThrow(/deleted question/);
});
