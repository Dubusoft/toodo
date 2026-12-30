import { type Database, SQLiteError } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  ANSWER_WITHIN,
  type ChatAction,
  type ChatPlace,
  DISMISSED_FORM_BODY,
  FIRST_CHANNEL,
  chatAttachmentId,
  chatChannelId,
  chatMessageId,
  chatThreadId,
  isOverdue,
} from "../domain/chat.ts";
import { taskId } from "../domain/model.ts";
import {
  attachToTask,
  chatAttachment,
  createChatAttachment,
  removeStaleChatAttachments,
  removeTaskAttachment,
  taskAttachments,
} from "./chat-attachments.ts";
import {
  chatNotice,
  createChatChannel,
  deleteChatChannel,
  listChatChannels,
  markChatRead,
  reorderChatChannels,
  updateChatChannel,
} from "./chat-channels.ts";
import { listChatMessages } from "./chat-messages.ts";
import { createChatThread, findThread, listChatThreads, setThreadStatusLine, updateChatThread } from "./chat-threads.ts";
import {
  type AgentPost,
  ackChatMessages,
  chooseChatAction,
  closeChatActions,
  deleteUserMessage,
  dismissChatForm,
  markChatHandled,
  pendingChatDeletions,
  pendingChatMessages,
  postAgentMessage,
  postKeyedAgentMessage,
  postUserMessage,
  saveChatFormDraft,
  setChatFormNotice,
  submitChatForm,
} from "./chat.ts";
import { StorageError, type StorageFailure } from "./errors.ts";
import { insertTask, insertWorkspace, openMemoryDatabase } from "./testing.ts";

const GENERAL: ChatPlace = { kind: "channel", id: FIRST_CHANNEL };

function say(db: Database, place: ChatPlace, body: string, clientId: string, at = 100) {
  return postUserMessage(db, { place, body, clientId, attachments: [], replyTo: null }, at);
}

function reply(db: Database, post: Partial<AgentPost> & { body: string }, at = 100) {
  return postAgentMessage(db, { place: null, handles: [], actions: [], changeable: false, form: null, attachments: [], ...post }, at);
}

function allMessages(db: Database, place: ChatPlace | null = null) {
  return listChatMessages(db, { place, before: null, limit: 50 });
}

function failure(action: () => unknown): StorageFailure {
  try {
    action();
  } catch (error) {
    if (error instanceof StorageError) {
      return error.failure;
    }
    throw error;
  }
  throw new Error("expected a StorageError");
}

function yesNo(): ChatAction[] {
  return [
    { key: "yes", label: "Yes", style: "primary" },
    { key: "no", label: "No", style: "default" },
  ];
}

describe("chat messages", () => {
  test("a resent message is stored once and gets a due time", () => {
    const db = openMemoryDatabase();
    const first = say(db, GENERAL, "Hi", "c1");
    const again = say(db, GENERAL, "Hi", "c1");
    expect(again).toEqual(first);
    expect(first.author).toBe("user");
    expect([first.channelId, first.threadId]).toEqual([FIRST_CHANNEL, null]);
    expect(first.dueAt).toBe(100 + ANSWER_WITHIN);
    expect(allMessages(db)).toEqual([first]);
  });

  test("taking pending messages marks them received once", () => {
    const db = openMemoryDatabase();
    const hi = say(db, GENERAL, "Hi", "c1");
    reply(db, { body: "Hello" });
    const peeked = pendingChatMessages(db, false, 100);
    expect(peeked.map((m) => m.id)).toEqual([hi.id]);
    expect(peeked[0]?.deliveredAt).toBeNull();
    const taken = pendingChatMessages(db, true, 100);
    expect(taken[0]?.deliveredAt).toBe(100);
    expect(pendingChatMessages(db, true, 100)).toEqual([]);
  });

  test("a reply handles the messages it answers and acknowledges them", () => {
    const db = openMemoryDatabase();
    const hi = say(db, GENERAL, "Hi", "c1");
    const answer = reply(db, { body: "Hello", handles: [hi.id] });
    expect(answer.author).toBe("agent");
    expect(answer.dueAt).toBeNull();
    const [handled] = allMessages(db);
    if (handled === undefined) {
      throw new Error("the message is gone");
    }
    expect([handled.ackedAt, handled.handledAt, handled.handledReplyId]).toEqual([100, 100, answer.id]);
    expect(isOverdue(handled, 100 + ANSWER_WITHIN)).toBe(false);
  });

  test("receipts go only on existing messages of people", () => {
    const db = openMemoryDatabase();
    const hi = say(db, GENERAL, "Hi", "c1");
    const answer = reply(db, { body: "Hello" });
    expect(failure(() => ackChatMessages(db, [hi.id, answer.id], 100))).toEqual({
      kind: "not_a_persons_message",
      message: answer.id,
    });
    // The batch failed as a whole, so the first message stays unacknowledged.
    expect(allMessages(db)[0]?.ackedAt).toBeNull();
    expect(failure(() => markChatHandled(db, { message: chatMessageId(99), reply: null, task: null }, 100))).toEqual({
      kind: "chat_message_not_found",
      message: 99,
    });
    expect(failure(() => markChatHandled(db, { message: hi.id, reply: hi.id, task: null }, 100))).toEqual({
      kind: "not_an_agents_message",
      message: hi.id,
    });
    expect(failure(() => markChatHandled(db, { message: hi.id, reply: null, task: taskId(42) }, 100))).toEqual({
      kind: "task_not_found",
      task: 42,
    });
    expect(failure(() => reply(db, { body: "Hello", handles: [chatMessageId(99)] })).kind).toBe("chat_message_not_found");
    expect(allMessages(db)).toHaveLength(2);
  });

  test("acknowledging again keeps the first receipt", () => {
    const db = openMemoryDatabase();
    const hi = say(db, GENERAL, "Hi", "c1");
    ackChatMessages(db, [hi.id], 100);
    const [again] = ackChatMessages(db, [hi.id], 200);
    expect([again?.deliveredAt, again?.ackedAt]).toEqual([100, 100]);
    const handled = markChatHandled(db, { message: hi.id, reply: null, task: null }, 200);
    expect([handled.ackedAt, handled.handledAt]).toEqual([100, 200]);
  });

  test("pages hold the latest messages before a message, oldest first", () => {
    const db = openMemoryDatabase();
    const ids = [0, 1, 2, 3, 4].map((n) => say(db, GENERAL, `m${n}`, `c${n}`).id);
    const latest = listChatMessages(db, { place: GENERAL, before: null, limit: 2 });
    expect(latest.map((m) => m.id)).toEqual(ids.slice(3));
    const earlier = listChatMessages(db, { place: GENERAL, before: ids[3] ?? null, limit: 2 });
    expect(earlier.map((m) => m.id)).toEqual(ids.slice(1, 3));
  });

  test("messages of the earlier lead chat read as the agent and the system", () => {
    const db = openMemoryDatabase();
    db.run("INSERT INTO chat_messages (author, body, at) VALUES ('lead', 'Earlier', 1)");
    db.run("INSERT INTO chat_messages (author, body, at) VALUES ('system', 'Task #1 done', 2)");
    expect(allMessages(db, GENERAL).map((m) => m.author)).toEqual(["agent", "system"]);
  });
});

describe("deleting chat messages", () => {
  test("a person deletes their own message with its attachments, and the deletion is recorded", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const file = createChatAttachment(db, { fileKey: "k-shot", uploader: "user", name: "shot.png", contentType: "image/png", size: 3 }, 100);
    const shot = postUserMessage(db, { place: { kind: "thread", id: thread.id }, body: "Look", clientId: "c1", attachments: [file.id], replyTo: null }, 100);
    const asked = say(db, GENERAL, "Status?", "c2");
    const answer = reply(db, { body: "Fine", handles: [asked.id] });

    expect(deleteUserMessage(db, shot.id, 300)).toEqual(["k-shot"]);
    expect(deleteUserMessage(db, asked.id, 200)).toEqual([]);

    expect(allMessages(db).map((m) => m.id)).toEqual([answer.id]);
    expect(chatAttachment(db, file.id)).toBeNull();
    expect(db.query("SELECT rowid FROM chat_search WHERE chat_search MATCH 'Look'").all()).toEqual([]);
    expect(failure(() => deleteUserMessage(db, shot.id, 400))).toEqual({ kind: "chat_message_not_found", message: shot.id });
    // Oldest deletion first; peeking leaves them, taking marks them so only newer ones follow.
    const recorded = [
      { id: asked.id, channelId: FIRST_CHANNEL, threadId: null, deletedAt: 200 },
      { id: shot.id, channelId: FIRST_CHANNEL, threadId: thread.id, deletedAt: 300 },
    ];
    expect(pendingChatDeletions(db, false, 500)).toEqual(recorded);
    expect(pendingChatDeletions(db, true, 500)).toEqual(recorded);
    expect(pendingChatDeletions(db, true, 500)).toEqual([]);
    const later = say(db, GENERAL, "Again", "c3");
    deleteUserMessage(db, later.id, 600);
    expect(pendingChatDeletions(db, false, 700).map((d) => d.id)).toEqual([later.id]);
  });

  test("the agent's and the system's messages and a choice stay", () => {
    const db = openMemoryDatabase();
    const asked = reply(db, { place: GENERAL, body: "Deploy now?", actions: yesNo() });
    const { choice } = chooseChatAction(db, { message: asked.id, key: "yes", clientId: "k1" }, 100);
    const system = chatMessageId(Number(db.run("INSERT INTO chat_messages (author, body, at) VALUES ('system', 'Done', 100)").lastInsertRowid));

    expect(failure(() => deleteUserMessage(db, asked.id, 200))).toEqual({ kind: "chat_message_not_deletable", message: asked.id, why: "agent" });
    expect(failure(() => deleteUserMessage(db, choice.id, 200))).toEqual({ kind: "chat_message_not_deletable", message: choice.id, why: "choice" });
    expect(failure(() => deleteUserMessage(db, system, 200))).toEqual({ kind: "chat_message_not_deletable", message: system, why: "system" });
    expect(allMessages(db).map((m) => m.id)).toEqual([asked.id, choice.id, system]);
    expect(pendingChatDeletions(db, false, 200)).toEqual([]);
  });
});

describe("chat channels and threads", () => {
  test("channels have unique names in any case and keep their own messages", () => {
    const db = openMemoryDatabase();
    const work = createChatChannel(db, "work", 100);
    expect(failure(() => createChatChannel(db, "WORK", 100))).toEqual({
      kind: "chat_channel_name_taken",
      name: "WORK",
    });
    expect(failure(() => updateChatChannel(db, work.id, { name: "General" })).kind).toBe(
      "chat_channel_name_taken",
    );
    // Renaming a channel to another case of its own name is fine.
    expect(updateChatChannel(db, work.id, { name: "Work" }).name).toBe("Work");
    const here: ChatPlace = { kind: "channel", id: work.id };
    const hi = say(db, here, "Hi", "c1");
    say(db, GENERAL, "Elsewhere", "c2");
    expect(hi.channelId).toBe(work.id);
    expect(allMessages(db, here)).toEqual([hi]);
    // A reply without a place goes where the message it answers is.
    const answer = reply(db, { body: "Hello", handles: [hi.id] });
    expect([answer.channelId, answer.threadId]).toEqual([work.id, null]);
    expect(listChatChannels(db).map((c) => [c.name, c.unread])).toEqual([
      ["general", 0],
      ["Work", 1],
    ]);
    expect(failure(() => say(db, { kind: "channel", id: chatChannelId(9) }, "Hi", "c3"))).toEqual({
      kind: "chat_channel_not_found",
      channel: 9,
    });
  });

  test("channels keep the order people set, with new ones last and unnamed ones after the named", () => {
    const db = openMemoryDatabase();
    const work = createChatChannel(db, "work", 100);
    const ops = createChatChannel(db, "ops", 100);
    const names = () => listChatChannels(db).map((c) => c.name);
    expect(names()).toEqual(["general", "work", "ops"]);

    expect(reorderChatChannels(db, [ops.id, FIRST_CHANNEL, work.id]).map((c) => c.name)).toEqual(["ops", "general", "work"]);
    expect(names()).toEqual(["ops", "general", "work"]);
    createChatChannel(db, "docs", 100);
    expect(names()).toEqual(["ops", "general", "work", "docs"]);
    // A channel made on another device after the order was read keeps its place after the others.
    reorderChatChannels(db, [work.id, ops.id]);
    expect(names()).toEqual(["work", "ops", "general", "docs"]);

    expect(failure(() => reorderChatChannels(db, [work.id, chatChannelId(9)]))).toEqual({
      kind: "chat_channel_not_found",
      channel: 9,
    });
    expect(names()).toEqual(["work", "ops", "general", "docs"]);
  });

  test("deleting a channel deletes its threads and messages with it", () => {
    const db = openMemoryDatabase();
    const ship = taskId(insertTask(db, insertWorkspace(db, "toodo"), "Ship"));
    const work = createChatChannel(db, "work", 100);
    const here: ChatPlace = { kind: "channel", id: work.id };
    const file = createChatAttachment(db, { fileKey: "k-shot", uploader: "user", name: "shot.png", contentType: "image/png", size: 3 }, 100);
    const own = postUserMessage(db, { place: here, body: "Own", clientId: "c1", attachments: [file.id], replyTo: null }, 100);
    const thread = createChatThread(db, { channel: work.id, title: "Deploy", task: ship }, 100);
    const inThread = reply(db, { place: { kind: "thread", id: thread.id }, body: "In thread", actions: yesNo() });
    chooseChatAction(db, { message: inThread.id, key: "yes", clientId: "c2" }, 100);
    // A person's message in the default room that the agent answered in the deleted channel.
    const asked = say(db, GENERAL, "Status?", "c3");
    ackChatMessages(db, [asked.id], 100);
    const answer = reply(db, { place: here, body: "Answered" });
    markChatHandled(db, { message: asked.id, reply: answer.id, task: null }, 100);
    const stays = createChatThread(db, { channel: FIRST_CHANNEL, title: "Stays", task: null }, 100);
    const count = (table: string) => (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

    expect(deleteChatChannel(db, work.id)).toEqual(["k-shot"]);

    expect(listChatChannels(db).map((c) => c.name)).toEqual(["general"]);
    expect(listChatThreads(db, {}).map((t) => t.id)).toEqual([stays.id]);
    expect(allMessages(db).map((m) => m.id)).toEqual([asked.id]);
    expect([own.id, inThread.id, answer.id].filter((id) => allMessages(db).some((m) => m.id === id))).toEqual([]);
    expect([count("chat_attachments"), count("chat_actions"), count("chat_choices")]).toEqual([0, 0, 0]);
    expect(db.query("SELECT rowid FROM chat_search WHERE chat_search MATCH 'Own'").all()).toEqual([]);
    expect(db.query("SELECT handled_reply_id FROM chat_messages WHERE id = ?1").get(asked.id)).toEqual({ handled_reply_id: null });
    // The task no longer has a thread, so it can open a new one.
    expect(createChatThread(db, { channel: FIRST_CHANNEL, title: "Ship", task: ship }, 200).taskId).toBe(ship);

    expect(failure(() => deleteChatChannel(db, FIRST_CHANNEL))).toEqual({
      kind: "chat_channel_permanent",
      channel: FIRST_CHANNEL,
    });
    expect(failure(() => deleteChatChannel(db, work.id))).toEqual({
      kind: "chat_channel_not_found",
      channel: work.id,
    });
  });

  test("threads keep their messages out of the channel and follow a task", () => {
    const db = openMemoryDatabase();
    const ship = taskId(insertTask(db, insertWorkspace(db, "toodo"), "Ship"));
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: ship }, 100);
    expect([thread.status, thread.taskId, thread.closedAt, thread.lastMessageAt]).toEqual([
      "open",
      ship,
      null,
      null,
    ]);
    const place: ChatPlace = { kind: "thread", id: thread.id };
    const hi = say(db, place, "Ready?", "c1");
    expect([hi.channelId, hi.threadId]).toEqual([FIRST_CHANNEL, thread.id]);
    expect(allMessages(db, GENERAL)).toEqual([]);
    expect(allMessages(db, place)).toEqual([hi]);
    const linked = listChatThreads(db, { task: ship });
    expect(linked.map((t) => t.id)).toEqual([thread.id]);
    expect(linked[0]?.lastMessageAt).toBe(100);
    expect(
      failure(() => createChatThread(db, { channel: FIRST_CHANNEL, title: "Again", task: ship }, 100)),
    ).toEqual({ kind: "chat_thread_task_taken", task: ship, thread: thread.id });
    const loose = createChatThread(db, { channel: FIRST_CHANNEL, title: "Loose", task: null }, 100);
    expect(failure(() => updateChatThread(db, loose.id, { task: ship }, 100))).toEqual({
      kind: "chat_thread_task_taken",
      task: ship,
      thread: thread.id,
    });
    expect(updateChatThread(db, thread.id, { task: ship }, 100).taskId).toBe(ship);
    expect(
      failure(() => createChatThread(db, { channel: FIRST_CHANNEL, title: "Other", task: taskId(99) }, 100)),
    ).toEqual({ kind: "task_not_found", task: 99 });
    expect(updateChatThread(db, thread.id, { task: null }, 100).taskId).toBeNull();
  });

  test("a thread shows its latest message on one line", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const place: ChatPlace = { kind: "thread", id: thread.id };
    const shown = () => listChatThreads(db, {})[0];
    expect(shown()?.lastMessage).toBeNull();
    reply(db, { place, body: "[progress] lane-1\nTests  pass" });
    expect(shown()?.lastMessage).toBe("[progress] lane-1 Tests pass");
    reply(db, { place, body: "x".repeat(300) });
    expect(shown()?.lastMessage).toBe(`${"x".repeat(197)}...`);
    const question = reply(db, { place, body: "Ship it?", actions: yesNo() });
    chooseChatAction(db, { message: question.id, key: "yes", clientId: "c1" }, 200);
    expect(shown()?.lastMessage).toBe("Yes");
  });

  test("waiting threads lead by their first waiting time until cleared", () => {
    using db = openMemoryDatabase();
    const older = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const other = createChatThread(db, { channel: FIRST_CHANNEL, title: "Review", task: null }, 200);
    const recent = createChatThread(db, { channel: FIRST_CHANNEL, title: "Release", task: null }, 300);
    const listed = () => listChatThreads(db, {}).map(({ id, awaitingAt }) => [id, awaitingAt]);

    updateChatThread(db, other.id, { awaiting: true }, 400);
    updateChatThread(db, older.id, { awaiting: true }, 500);
    updateChatThread(db, other.id, { awaiting: true }, 600);
    expect(listed()).toEqual([[older.id, 500], [other.id, 400], [recent.id, null]]);

    updateChatThread(db, older.id, { awaiting: false }, 700);
    updateChatThread(db, other.id, { awaiting: false }, 800);
    expect(listed()).toEqual([[recent.id, null], [other.id, null], [older.id, null]]);
  });

  test("closed threads stay listed and refuse messages until reopened", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const place: ChatPlace = { kind: "thread", id: thread.id };
    const closed = updateChatThread(db, thread.id, { status: "closed" }, 200);
    expect([closed.status, closed.closedAt]).toEqual(["closed", 200]);
    expect(failure(() => say(db, place, "Hi", "c1"))).toMatchObject({
      kind: "chat_thread_not_open",
      status: "closed",
    });
    expect(failure(() => reply(db, { place, body: "Hi" }))).toMatchObject({
      kind: "chat_thread_not_open",
      status: "closed",
    });
    // Closing again keeps the first closed time.
    expect(updateChatThread(db, thread.id, { status: "closed" }, 300).closedAt).toBe(200);
    expect(listChatThreads(db, {}).map((t) => [t.id, t.status])).toEqual([[thread.id, "closed"]]);
    const reopened = updateChatThread(db, thread.id, { status: "open" }, 300);
    expect(reopened.closedAt).toBeNull();
    say(db, place, "Hi", "c1");
  });

  test("a waiting thread stays open: closing it is refused and marking a closed thread reopens it", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const place: ChatPlace = { kind: "thread", id: thread.id };
    updateChatThread(db, thread.id, { awaiting: true }, 150);
    const kept = updateChatThread(db, thread.id, { title: "Ship", status: "closed" }, 200);
    expect([kept.status, kept.closedAt, kept.awaitingAt, kept.title]).toEqual(["open", null, 150, "Ship"]);
    say(db, place, "Still here", "c1");
    // The same edit that clears the wait closes the thread.
    const closed = updateChatThread(db, thread.id, { status: "closed", awaiting: false }, 300);
    expect([closed.status, closed.closedAt, closed.awaitingAt]).toEqual(["closed", 300, null]);
    expect(failure(() => say(db, place, "Late", "c2"))).toMatchObject({ kind: "chat_thread_not_open" });
    // Marking the closed thread as waiting reopens it.
    const reopened = updateChatThread(db, thread.id, { awaiting: true }, 400);
    expect([reopened.status, reopened.closedAt, reopened.awaitingAt]).toEqual(["open", null, 400]);
    say(db, place, "Back", "c3");
  });

  test("a waiting thread keeps its question past later messages until the wait is cleared", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const place: ChatPlace = { kind: "thread", id: thread.id };
    const question = () => listChatThreads(db, {}).map((t) => [t.awaitingQuestion, t.lastMessage]);
    updateChatThread(db, thread.id, { awaiting: true, question: "Which path?" }, 150);
    say(db, place, "Still working on the rest", "c1");
    expect(question()).toEqual([["Which path?", "Still working on the rest"]]);
    // Marking it waiting again without a question keeps it; a new question replaces it.
    updateChatThread(db, thread.id, { awaiting: true }, 160);
    expect(question()).toEqual([["Which path?", "Still working on the rest"]]);
    updateChatThread(db, thread.id, { awaiting: true, question: "Which name?" }, 170);
    expect(question()).toEqual([["Which name?", "Still working on the rest"]]);
    // Clearing the wait clears the question, and a later wait without one names nothing.
    updateChatThread(db, thread.id, { awaiting: false }, 180);
    expect(question()).toEqual([[null, "Still working on the rest"]]);
    updateChatThread(db, thread.id, { awaiting: true }, 190);
    expect(question()).toEqual([[null, "Still working on the rest"]]);
  });

  test("unread counts the agent's messages after the last read one", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const place: ChatPlace = { kind: "thread", id: thread.id };
    say(db, GENERAL, "Mine", "c1");
    const first = reply(db, { place: GENERAL, body: "One" });
    reply(db, { place: GENERAL, body: "Two" });
    const inThread = reply(db, { place, body: "Three" });
    // A channel counts its own messages; each thread counts on its own, not toward its channel.
    const unread = () => listChatChannels(db)[0]?.unread;
    const threadUnread = () => listChatThreads(db, {})[0]?.unread;
    expect([unread(), threadUnread()]).toEqual([2, 1]);
    markChatRead(db, GENERAL, first.id);
    expect(unread()).toBe(1);
    markChatRead(db, place, inThread.id);
    // Reading back never lowers the mark.
    markChatRead(db, place, chatMessageId(1));
    expect([unread(), threadUnread()]).toEqual([1, 0]);
    reply(db, { place, body: "Four" });
    expect([unread(), threadUnread()]).toEqual([1, 1]);
    const ship = taskId(insertTask(db, insertWorkspace(db, "toodo"), "Ship"));
    const followed = createChatThread(db, { channel: FIRST_CHANNEL, title: "#1 Ship", task: ship }, 100);
    reply(db, { place: { kind: "thread", id: followed.id }, body: "Five" });
    expect(unread()).toBe(1);
    expect(listChatThreads(db, { task: ship })[0]?.unread).toBe(1);
    expect(failure(() => markChatRead(db, { kind: "thread", id: chatThreadId(9) }, first.id))).toEqual({
      kind: "chat_thread_not_found",
      thread: 9,
    });
  });

  test("a notice names the channel and thread unless the channel is quiet", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    expect(chatNotice(db, FIRST_CHANNEL, thread.id)).toEqual({
      channelId: FIRST_CHANNEL,
      channel: "general",
      threadId: thread.id,
      thread: "Deploy",
      taskId: null,
      awaiting: false,
    });
    updateChatThread(db, thread.id, { awaiting: true }, 101);
    expect(chatNotice(db, FIRST_CHANNEL, thread.id)?.awaiting).toBe(true);
    expect(chatNotice(db, FIRST_CHANNEL, null)).toEqual({
      channelId: FIRST_CHANNEL,
      channel: "general",
      threadId: null,
      thread: null,
      taskId: null,
      awaiting: false,
    });
    const ship = taskId(insertTask(db, insertWorkspace(db, "toodo"), "Ship"));
    const followed = createChatThread(db, { channel: FIRST_CHANNEL, title: "#1 Ship", task: ship }, 102);
    expect(chatNotice(db, FIRST_CHANNEL, followed.id)?.taskId).toBe(ship);
    updateChatChannel(db, FIRST_CHANNEL, { push: false });
    expect(chatNotice(db, FIRST_CHANNEL, thread.id)).toBeNull();
    expect(listChatChannels(db)[0]?.push).toBe(false);
  });
});

describe("chat actions and attachments", () => {
  test("a choice is recorded once as a person's message where the question is", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const place: ChatPlace = { kind: "thread", id: thread.id };
    const asked = reply(db, { place, body: "Deploy now?", actions: yesNo() });
    expect(asked.actions.map((a) => a.key)).toEqual(["yes", "no"]);
    const { choice, offered } = chooseChatAction(db, { message: asked.id, key: "no", clientId: "k1" }, 200);
    expect([choice.author, choice.body, choice.threadId]).toEqual(["user", "No", thread.id]);
    expect(choice.choiceOf).toEqual({ messageId: asked.id, key: "no" });
    expect(choice.dueAt).toBe(200 + ANSWER_WITHIN);
    expect(offered.chosen).toEqual({ key: "no", at: 200, choiceId: choice.id });
    // The agent receives the choice like any other message of a person.
    const taken = pendingChatMessages(db, true, 200);
    expect(taken.map((m) => [m.id, m.choiceOf])).toEqual([[choice.id, choice.choiceOf]]);
    // Sending the same click again returns it; another click is refused.
    expect(chooseChatAction(db, { message: asked.id, key: "no", clientId: "k1" }, 200).choice.id).toBe(choice.id);
    expect(failure(() => chooseChatAction(db, { message: asked.id, key: "yes", clientId: "k2" }, 200))).toEqual({
      kind: "chat_action_chosen",
      message: asked.id,
      key: "no",
    });
    const other = reply(db, { place, body: "And?", actions: yesNo() });
    expect(failure(() => chooseChatAction(db, { message: other.id, key: "maybe", clientId: "k3" }, 200)).kind).toBe(
      "chat_action_not_found",
    );
    expect(failure(() => chooseChatAction(db, { message: choice.id, key: "no", clientId: "k4" }, 200)).kind).toBe(
      "not_an_agents_message",
    );
    updateChatThread(db, thread.id, { status: "closed" }, 200);
    expect(failure(() => chooseChatAction(db, { message: other.id, key: "yes", clientId: "k5" }, 200)).kind).toBe(
      "chat_thread_not_open",
    );
    const [yes] = yesNo();
    if (yes === undefined) {
      throw new Error("yesNo offers no actions");
    }
    expect(() => reply(db, { place: GENERAL, body: "Twice", actions: [yes, yes] })).toThrow(SQLiteError);
  });

  test("a changeable message takes new choices until its actions are closed", () => {
    const db = openMemoryDatabase();
    const asked = reply(db, { place: GENERAL, body: "Deploy now?", actions: yesNo(), changeable: true });
    expect([asked.changeable, asked.choices, asked.actionsClosed]).toEqual([true, [], null]);
    const first = chooseChatAction(db, { message: asked.id, key: "yes", clientId: "k1" }, 200).choice;
    // Choosing the current choice again is no new choice.
    const again = chooseChatAction(db, { message: asked.id, key: "yes", clientId: "k2" }, 250);
    expect(again.choice.id).toBe(first.id);
    expect(again.offered.choices).toHaveLength(1);
    const { choice: second, offered } = chooseChatAction(db, { message: asked.id, key: "no", clientId: "k3" }, 300);
    expect([second.body, second.choiceOf]).toEqual(["No", { messageId: asked.id, key: "no" }]);
    expect(offered.choices).toEqual([
      { key: "yes", at: 200, choiceId: first.id },
      { key: "no", at: 300, choiceId: second.id },
    ]);
    expect(offered.chosen).toEqual({ key: "no", at: 300, choiceId: second.id });
    // Each choice reaches the agent as a person's message.
    expect(pendingChatMessages(db, true, 300).map((m) => m.id)).toEqual([first.id, second.id]);
    // Replaying an earlier click returns its own choice.
    expect(chooseChatAction(db, { message: asked.id, key: "yes", clientId: "k1" }, 400).choice.id).toBe(first.id);

    expect(closeChatActions(db, asked.id, 400).actionsClosed).toEqual({ at: 400 });
    expect(closeChatActions(db, asked.id, 500).actionsClosed).toEqual({ at: 400 });
    expect(failure(() => chooseChatAction(db, { message: asked.id, key: "yes", clientId: "k4" }, 500))).toEqual({
      kind: "chat_actions_closed",
      message: asked.id,
      at: 400,
    });
    // A message that is not changeable is closed too once the agent says so.
    const plain = reply(db, { place: GENERAL, body: "And?", actions: yesNo() });
    expect(plain.changeable).toBe(false);
    closeChatActions(db, plain.id, 500);
    expect(failure(() => chooseChatAction(db, { message: plain.id, key: "yes", clientId: "k5" }, 500)).kind).toBe(
      "chat_actions_closed",
    );
    expect(failure(() => closeChatActions(db, first.id, 500)).kind).toBe("not_an_agents_message");
  });

  test("closing actions records what the agent decided only on the first close", () => {
    const db = openMemoryDatabase();
    const asked = reply(db, { place: GENERAL, body: "Deploy now?", actions: yesNo() });
    expect(asked.decided).toBeNull();
    const closed = closeChatActions(db, asked.id, 400, { key: "no", note: "  Wait for the fix.  " });
    expect([closed.actionsClosed, closed.decided]).toEqual([{ at: 400 }, { key: "no", note: "Wait for the fix." }]);
    // Closing again keeps the first close and its decision.
    const again = closeChatActions(db, asked.id, 500, { key: "yes", note: "Go" });
    expect([again.actionsClosed, again.decided]).toEqual([{ at: 400 }, { key: "no", note: "Wait for the fix." }]);
    expect(closeChatActions(db, asked.id, 600).decided).toEqual({ key: "no", note: "Wait for the fix." });

    // Either may be given alone, and a plain close records none.
    const keyOnly = reply(db, { place: GENERAL, body: "A?", actions: yesNo() });
    expect(closeChatActions(db, keyOnly.id, 400, { key: "yes", note: null }).decided).toEqual({ key: "yes", note: null });
    const noteOnly = reply(db, { place: GENERAL, body: "B?", actions: yesNo() });
    expect(closeChatActions(db, noteOnly.id, 400, { key: null, note: "Mine" }).decided).toEqual({ key: null, note: "Mine" });
    const plain = reply(db, { place: GENERAL, body: "C?", actions: yesNo() });
    expect(closeChatActions(db, plain.id, 400).decided).toBeNull();
  });

  test("closing actions refuses a decision that does not fit the message", () => {
    const db = openMemoryDatabase();
    const asked = reply(db, { place: GENERAL, body: "Deploy now?", actions: yesNo() });
    const refused = (key: string | null, note: string | null) =>
      failure(() => closeChatActions(db, asked.id, 400, { key, note }));
    expect(refused("maybe", null)).toEqual({
      kind: "chat_decided_invalid",
      message: asked.id,
      problem: 'the message offers no action "maybe"',
    });
    expect(refused(null, "   ").kind).toBe("chat_decided_invalid");
    expect(refused(null, "").kind).toBe("chat_decided_invalid");
    expect(refused(null, "x".repeat(4001)).kind).toBe("chat_decided_invalid");
    // A refused close leaves the actions open, so the next close is the first.
    const closed = closeChatActions(db, asked.id, 450, { key: null, note: "x".repeat(4000) });
    expect([closed.actionsClosed, closed.decided?.note?.length]).toEqual([{ at: 450 }, 4000]);
  });

  test("a form keeps a draft and takes submissions until its actions are closed", () => {
    const db = openMemoryDatabase();
    const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Plan", task: null }, 100);
    const place: ChatPlace = { kind: "thread", id: thread.id };
    const form = {
      title: "Plan",
      items: [
        { id: "D1", question: "Which?", details: [{ label: "Why", text: "Because" }], options: ["A", "B"], recommend: 1, allowText: false },
        { id: "D2", question: "How?", details: [], options: ["Fast"], recommend: null, allowText: true },
      ],
    };
    const asked = reply(db, { place, body: "Questions", form });
    expect([asked.actions, asked.form]).toEqual([
      [],
      { form, draft: [], draftAt: null, submitted: null, notice: null },
    ]);

    const mine = { item: "D2", choice: null, text: "Mine" };
    const saved = saveChatFormDraft(db, asked.id, [mine], 150);
    expect([saved.form?.draft, saved.form?.draftAt]).toEqual([[mine], 150]);
    const invalid = (answers: { item: string; choice: number | null; text: string | null }[]) =>
      failure(() => saveChatFormDraft(db, asked.id, answers, 150));
    expect(invalid([{ item: "D9", choice: 1, text: null }])).toEqual({
      kind: "chat_form_answers_invalid",
      message: asked.id,
      problem: 'the form has no item "D9"',
    });
    expect(invalid([{ item: "D1", choice: 3, text: null }]).kind).toBe("chat_form_answers_invalid");
    expect(invalid([{ item: "D1", choice: null, text: "Free" }]).kind).toBe("chat_form_answers_invalid");
    expect(invalid([mine, mine]).kind).toBe("chat_form_answers_invalid");
    const submit = (
      answers: { item: string; choice: number | null; text: string | null }[],
      clientId: string,
      at: number,
      note: string | null = null,
    ) => submitChatForm(db, { message: asked.id, answers, clientId, note }, at);
    expect(failure(() => submit([mine], "c0", 200))).toEqual({
      kind: "chat_form_answers_invalid",
      message: asked.id,
      problem: "every item needs an answer; D1 has none",
    });

    // The answers come back in the form's order, summed up as a person's message where the form is.
    const { answer, offered } = submit([mine, { item: "D1", choice: 2, text: null }], "c1", 200);
    const answers = [{ item: "D1", choice: 2, text: null }, mine];
    expect([answer.author, answer.body, answer.threadId]).toEqual(["user", 'Q1 → 2. B\nQ2 → "Mine"', thread.id]);
    expect(answer.formOf).toEqual({ messageId: asked.id, answers, note: null });
    expect(offered.form?.submitted).toEqual({ at: 200, answerId: answer.id, answers, note: null });
    expect([offered.form?.draft, offered.form?.draftAt]).toEqual([answers, 200]);
    expect(pendingChatMessages(db, true, 200).map((m) => [m.id, m.formOf])).toEqual([[answer.id, answer.formOf]]);
    // Sending it again, or the same answers again, returns it; other answers are a correction.
    expect(submit(answers, "c1", 250).answer.id).toBe(answer.id);
    expect(submit(answers, "c2", 250).answer.id).toBe(answer.id);
    expect(submit(answers, "c2b", 250, "   ").answer.id).toBe(answer.id);
    // The same answers with a note are a new submission; the note is trimmed and closes the summary.
    const noted = submit(answers, "n1", 260, "  Ship it Friday ");
    expect(noted.answer.id).not.toBe(answer.id);
    expect([noted.answer.body, noted.answer.formOf?.note]).toEqual([
      'Q1 → 2. B\nQ2 → "Mine"\nNote → "Ship it Friday"',
      "Ship it Friday",
    ]);
    expect(noted.offered.form?.submitted).toEqual({ at: 260, answerId: noted.answer.id, answers, note: "Ship it Friday" });
    expect(submit(answers, "n2", 270, "Ship it Friday").answer.id).toBe(noted.answer.id);
    expect(failure(() => submit(answers, "n3", 270, "x".repeat(1001)))).toEqual({
      kind: "chat_form_answers_invalid",
      message: asked.id,
      problem: "the note has 1001 characters, more than the limit of 1000; shorten it",
    });
    expect(submit(answers, "n4", 280, "x".repeat(1000)).answer.formOf?.note?.length).toBe(1000);
    const corrected = submit([{ item: "D1", choice: 1, text: null }, mine], "c3", 300);
    expect(corrected.answer.id).not.toBe(answer.id);
    expect(corrected.offered.form?.submitted?.answerId).toBe(corrected.answer.id);
    expect(failure(() => deleteUserMessage(db, answer.id, 300))).toEqual({
      kind: "chat_message_not_deletable",
      message: answer.id,
      why: "form",
    });

    const plain = reply(db, { place, body: "No form" });
    expect(failure(() => saveChatFormDraft(db, plain.id, [], 300))).toEqual({ kind: "chat_form_not_found", message: plain.id });
    expect(failure(() => submitChatForm(db, { message: answer.id, answers, clientId: "c4", note: null }, 300)).kind).toBe(
      "not_an_agents_message",
    );
    expect(closeChatActions(db, asked.id, 400).actionsClosed).toEqual({ at: 400 });
    expect(failure(() => saveChatFormDraft(db, asked.id, [mine], 500))).toEqual({
      kind: "chat_actions_closed",
      message: asked.id,
      at: 400,
    });
    expect(failure(() => submit(answers, "c5", 500)).kind).toBe("chat_actions_closed");
  });

  test("a one-time value is in no draft or message body, and its submissions lose it once the form closes", () => {
    const db = openMemoryDatabase();
    const form = {
      title: "Sign in",
      items: [
        { id: "Q1", question: "Which code?", details: [], options: [], recommend: null, allowText: true, oneTime: true },
        { id: "Q2", question: "Which site?", details: [], options: [], recommend: null, allowText: true },
      ],
    };
    const asked = reply(db, { place: GENERAL, body: "Questions", form });
    const site = { item: "Q2", choice: null, text: "The store" };
    const answers = (code: string) => [{ item: "Q1", choice: null, text: code }, site];
    expect(saveChatFormDraft(db, asked.id, answers("493027"), 150).form?.draft).toEqual([site]);
    const submit = (code: string, clientId: string, at: number) =>
      submitChatForm(db, { message: asked.id, answers: answers(code), clientId, note: null }, at).answer;
    submit("493027", "c1", 200);
    const corrected = submit("581640", "c2", 210);
    expect([corrected.body, corrected.formOf?.answers]).toEqual(['Q1 → ***\nQ2 → "The store"', answers("581640")]);

    const closed = closeChatActions(db, asked.id, 300);
    expect([closed.form?.draft, closed.form?.submitted?.answers]).toEqual([[site], answers("")]);
    const stored = JSON.stringify([allMessages(db), db.query("SELECT * FROM chat_form_answers").all(), db.query("SELECT * FROM chat_forms").all()]);
    expect(stored).not.toMatch(/493027|581640/);
  });

  test("a form closed without answering records a message with no answers and closes its actions", () => {
    const db = openMemoryDatabase();
    const form = {
      title: "Plan",
      items: [{ id: "D1", question: "Which?", details: [], options: ["A", "B"], recommend: 1, allowText: false }],
    };
    const asked = reply(db, { place: GENERAL, body: "Questions", form });
    const answers = [{ item: "D1", choice: 2, text: null }];
    const submitted = submitChatForm(db, { message: asked.id, answers, clientId: "c1", note: "Later" }, 200).answer;

    // The closing reaches the agent where the form is, as a submission without answers that replaces the earlier one.
    const { answer, offered } = dismissChatForm(db, { message: asked.id, clientId: "c2" }, 300);
    expect([answer.author, answer.body, answer.channelId]).toEqual(["user", DISMISSED_FORM_BODY, FIRST_CHANNEL]);
    expect(answer.formOf).toEqual({ messageId: asked.id, answers: [], note: null });
    expect(offered.form?.submitted).toEqual({ at: 300, answerId: answer.id, answers: [], note: null });
    expect([offered.actionsClosed, offered.decided]).toEqual([{ at: 300 }, null]);
    expect(pendingChatMessages(db, true, 300).map((m) => [m.id, m.formOf])).toEqual([
      [submitted.id, { messageId: asked.id, answers, note: "Later" }],
      [answer.id, answer.formOf],
    ]);

    // Sending it again returns it though the form is closed now; a new closing or submission is refused.
    expect(dismissChatForm(db, { message: asked.id, clientId: "c2" }, 400).answer.id).toBe(answer.id);
    expect(failure(() => dismissChatForm(db, { message: asked.id, clientId: "c3" }, 400))).toEqual({
      kind: "chat_actions_closed",
      message: asked.id,
      at: 300,
    });
    expect(failure(() => submitChatForm(db, { message: asked.id, answers, clientId: "c4", note: null }, 400)).kind).toBe(
      "chat_actions_closed",
    );
    const plain = reply(db, { place: GENERAL, body: "Deploy now?", actions: yesNo() });
    expect(failure(() => dismissChatForm(db, { message: plain.id, clientId: "c5" }, 400))).toEqual({
      kind: "chat_form_not_found",
      message: plain.id,
    });
    // Neither the resent closing nor a refused one stores a message, and a refused one leaves the actions open.
    expect(allMessages(db).map((m) => [m.id, m.actionsClosed])).toEqual([
      [asked.id, { at: 300 }],
      [submitted.id, null],
      [answer.id, null],
      [plain.id, null],
    ]);
  });

  test("a form carries the agent's notice, set and cleared only while it takes answers", () => {
    const db = openMemoryDatabase();
    const form = {
      title: "Plan",
      items: [{ id: "D1", question: "Which?", details: [], options: ["A", "B"], recommend: 1, allowText: false }],
    };
    const asked = reply(db, { place: GENERAL, body: "Questions", form });
    const noticed = setChatFormNotice(db, asked.id, "  Still waiting.  ");
    expect(noticed.form).toEqual({ form, draft: [], draftAt: null, submitted: null, notice: "Still waiting." });
    expect(noticed.actionsClosed).toBeNull();
    expect(setChatFormNotice(db, asked.id, "Still waiting.")).toEqual(noticed);
    expect(allMessages(db)).toEqual([noticed]);

    // A refused notice keeps the earlier one.
    expect(failure(() => setChatFormNotice(db, asked.id, "   "))).toEqual({
      kind: "chat_form_notice_invalid",
      message: asked.id,
      problem: "it must be 1 to 500 characters, not 0",
    });
    expect(failure(() => setChatFormNotice(db, asked.id, "x".repeat(501))).kind).toBe("chat_form_notice_invalid");
    expect(allMessages(db)[0]?.form?.notice).toBe("Still waiting.");
    expect(setChatFormNotice(db, asked.id, ` ${"x".repeat(500)} `).form?.notice?.length).toBe(500);
    expect(setChatFormNotice(db, asked.id, null).form?.notice).toBeNull();

    // A submission leaves the form open, so it keeps its notice and takes another.
    setChatFormNotice(db, asked.id, "Went on without it.");
    const answers = [{ item: "D1", choice: 2, text: null }];
    const { answer, offered } = submitChatForm(db, { message: asked.id, answers, clientId: "c1", note: null }, 200);
    expect(offered.form?.notice).toBe("Went on without it.");
    expect(setChatFormNotice(db, asked.id, "Taken.").form?.submitted?.answerId).toBe(answer.id);

    const plain = reply(db, { place: GENERAL, body: "No form" });
    expect(failure(() => setChatFormNotice(db, plain.id, "Hi"))).toEqual({
      kind: "chat_form_not_found",
      message: plain.id,
    });
    expect(failure(() => setChatFormNotice(db, answer.id, "Hi")).kind).toBe("not_an_agents_message");
    closeChatActions(db, asked.id, 400);
    for (const notice of ["Late", null]) {
      expect(failure(() => setChatFormNotice(db, asked.id, notice))).toEqual({
        kind: "chat_actions_closed",
        message: asked.id,
        at: 400,
      });
    }
  });

  test("uploads go once on a message of their own side and stale ones are dropped", () => {
    const db = openMemoryDatabase();
    const upload = (fileKey: string, uploader: "user" | "agent", name: string, at: number) =>
      createChatAttachment(db, { fileKey, uploader, name, contentType: "text/plain", size: 3 }, at);
    const mine = upload("k-mine", "user", "shot.png", 100);
    const agents = upload("k-agent", "agent", "log.txt", 100);
    expect(failure(() => reply(db, { body: "Here", attachments: [mine.id] }))).toEqual({
      kind: "chat_attachment_not_free",
      attachment: mine.id,
    });
    const sent = postUserMessage(db, { place: GENERAL, body: "See", clientId: "c1", attachments: [mine.id], replyTo: null }, 100);
    expect(sent.attachments.map((a) => [a.name, a.messageId])).toEqual([["shot.png", sent.id]]);
    expect(allMessages(db, GENERAL)[0]?.attachments).toEqual(sent.attachments);
    expect(
      failure(() => postUserMessage(db, { place: GENERAL, body: "Again", clientId: "c2", attachments: [mine.id], replyTo: null }, 100))
        .kind,
    ).toBe("chat_attachment_not_free");
    expect(
      failure(() => postUserMessage(db, { place: GENERAL, body: "None", clientId: "c3", attachments: [chatAttachmentId(99)], replyTo: null }, 100)),
    ).toEqual({ kind: "chat_attachment_not_found", attachment: 99 });
    // The failed messages were not stored.
    expect(allMessages(db)).toHaveLength(1);
    const found = chatAttachment(db, mine.id);
    expect([found?.attachment.uploader, found?.fileKey]).toEqual(["user", "k-mine"]);
    upload("k-new", "user", "new.txt", 200);
    // Only the free upload made before the cutoff goes; the new one and the sent one stay.
    expect(removeStaleChatAttachments(db, 101)).toEqual(["k-agent"]);
    expect(chatAttachment(db, agents.id)).toBeNull();
    expect(chatAttachment(db, mine.id)).not.toBeNull();
  });

  test("a task keeps the uploads it takes apart from the chat until they are removed", () => {
    const db = openMemoryDatabase();
    const task = taskId(insertTask(db, insertWorkspace(db, "Work"), "Ship"));
    const upload = (fileKey: string, name: string) =>
      createChatAttachment(db, { fileKey, uploader: "agent", name, contentType: "text/markdown", size: 3 }, 100);
    const report = upload("k-report", "report.md");
    const shot = upload("k-shot", "shot.png");
    expect(attachToTask(db, task, "agent", [report.id, shot.id]).map((a) => a.name)).toEqual(["report.md", "shot.png"]);
    // A task's file is no longer free: neither a message nor another task takes it.
    expect(failure(() => reply(db, { body: "Here", attachments: [report.id] })).kind).toBe("chat_attachment_not_free");
    const other = taskId(insertTask(db, insertWorkspace(db, "Other"), "Other"));
    expect(failure(() => attachToTask(db, other, "agent", [report.id])).kind).toBe("chat_attachment_not_free");
    expect(failure(() => attachToTask(db, taskId(999), "agent", [])).kind).toBe("task_not_found");
    // The sweep of unsent uploads leaves a task's files alone.
    expect(removeStaleChatAttachments(db, 1000)).toEqual([]);
    expect(failure(() => removeTaskAttachment(db, other, shot.id))).toEqual({
      kind: "task_attachment_not_found",
      task: other,
      attachment: shot.id,
    });
    expect(removeTaskAttachment(db, task, shot.id)).toBe("k-shot");
    expect(taskAttachments(db, task).map((a) => a.name)).toEqual(["report.md"]);
    // A purged task lets its files go to the sweep.
    db.run("DELETE FROM tasks WHERE id = ?", [task]);
    expect(removeStaleChatAttachments(db, 1000)).toEqual(["k-report"]);
  });
});

describe("keyed agent posts", () => {
  function keyed(db: Database, place: ChatPlace, body: string, key: string, digest: string, handles: number[] = [], at = 200) {
    return postKeyedAgentMessage(
      db,
      { place, body, handles: handles.map(chatMessageId), actions: [], changeable: false, form: null, attachments: [] },
      { key, digest },
      at,
    );
  }

  function inThread(db: Database): ChatPlace {
    return { kind: "thread", id: createChatThread(db, { channel: FIRST_CHANNEL, title: "Ship", task: null }, 100).id };
  }

  /** `db` whose first lookup of an effect key finds nothing, as when another connection commits the key
   * between the lookup and the insert. */
  function missingFirstLookup(db: Database): Database {
    let hidden = false;
    return new Proxy(db, {
      get(target, property) {
        if (property === "query") {
          return (sql: string) => {
            if (!hidden && sql.includes("WHERE effect_key = ?1")) {
              hidden = true;
              return { get: () => null };
            }
            return target.query(sql);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  test("the same key and content returns the stored message as a replay, and stores one", () => {
    const db = openMemoryDatabase();
    const place = inThread(db);
    const asked = say(db, place, "Which path?", "c1");
    const first = keyed(db, place, "Path A", "c-answer:1", "d1", [asked.id]);
    expect(first.replayed).toBe(false);
    const again = keyed(db, place, "Path A", "c-answer:1", "d1", [asked.id], 300);
    expect(again).toEqual({ message: first.message, replayed: true });
    expect(allMessages(db, place).map((m) => m.id)).toEqual([asked.id, first.message.id]);
    expect(allMessages(db, place)[0]?.handledReplyId).toBe(first.message.id);
  });

  test("the same key with other content is refused, naming the earlier message", () => {
    const db = openMemoryDatabase();
    const place = inThread(db);
    const first = keyed(db, place, "Path A", "k", "d1");
    expect(failure(() => keyed(db, place, "Path B", "k", "d2"))).toEqual({
      kind: "chat_effect_conflict",
      key: "k",
      message: first.message.id,
    });
    expect(allMessages(db, place).map((m) => m.id)).toEqual([first.message.id]);
  });

  test("a post that loses the race for its key to another connection returns the winner as a replay", () => {
    const db = openMemoryDatabase();
    const place = inThread(db);
    const winner = keyed(db, place, "Path A", "k", "d1");
    const loser = keyed(missingFirstLookup(db), place, "Path A", "k", "d1", [], 300);
    expect(loser).toEqual({ message: winner.message, replayed: true });
    expect(allMessages(db, place).map((m) => m.id)).toEqual([winner.message.id]);
    // With other content the loser is refused, and stores nothing either.
    expect(failure(() => keyed(missingFirstLookup(db), place, "Path B", "k", "d2")).kind).toBe("chat_effect_conflict");
    expect(allMessages(db, place)).toHaveLength(1);
  });

  test("a keyed post answers only a person's unhandled message in the place it posts to", () => {
    const db = openMemoryDatabase();
    const place = inThread(db);
    const asked = say(db, place, "Which path?", "c1");
    const answer = reply(db, { body: "Path A", handles: [asked.id] });
    expect(failure(() => keyed(db, place, "Path B", "k", "d", [asked.id]))).toEqual({
      kind: "chat_handle_refused",
      message: asked.id,
      why: { answeredBy: answer.id },
    });
    const elsewhere = say(db, GENERAL, "Hi", "c2");
    expect(failure(() => keyed(db, place, "Hello", "k", "d", [elsewhere.id]))).toEqual({
      kind: "chat_handle_refused",
      message: elsewhere.id,
      why: { elsewhere: `channel ${FIRST_CHANNEL}` },
    });
    expect(failure(() => keyed(db, place, "Hello", "k", "d", [answer.id])).kind).toBe("not_a_persons_message");
    expect(allMessages(db, place).map((m) => m.id)).toEqual([asked.id, answer.id]);
  });

  test("a replay still answers after its thread closed and the message it handled was deleted", () => {
    const db = openMemoryDatabase();
    const place = inThread(db);
    const asked = say(db, place, "Which path?", "c1");
    const first = keyed(db, place, "Path A", "k", "d1", [asked.id]);
    deleteUserMessage(db, asked.id, 250);
    if (place.kind !== "thread") throw new Error("expected a thread");
    updateChatThread(db, place.id, { status: "closed" }, 260);
    expect(keyed(db, place, "Path A", "k", "d1", [asked.id], 300)).toEqual({ message: first.message, replayed: true });
    expect(failure(() => keyed(db, place, "Path A", "k2", "d1")).kind).toBe("chat_thread_not_open");
  });
});

describe("taking named messages", () => {
  test("taking ids leaves a message that arrived later pending", () => {
    const db = openMemoryDatabase();
    const first = say(db, GENERAL, "One", "c1");
    const peeked = pendingChatMessages(db, false, 100).map((m) => m.id);
    const later = say(db, GENERAL, "Two", "c2");
    expect(pendingChatMessages(db, true, 110, peeked).map((m) => m.id)).toEqual([first.id]);
    expect(pendingChatMessages(db, false, 120).map((m) => m.id)).toEqual([later.id]);
    // Taking the same ids again, after a lost answer, takes nothing more.
    expect(pendingChatMessages(db, true, 130, peeked)).toEqual([]);
    expect(pendingChatMessages(db, true, 140).map((m) => m.id)).toEqual([later.id]);
  });

  test("taking deletions by id leaves a later deletion pending", () => {
    const db = openMemoryDatabase();
    const first = say(db, GENERAL, "One", "c1");
    const later = say(db, GENERAL, "Two", "c2");
    deleteUserMessage(db, first.id, 200);
    const peeked = pendingChatDeletions(db, false, 210).map((d) => d.id);
    deleteUserMessage(db, later.id, 220);
    expect(pendingChatDeletions(db, true, 230, peeked).map((d) => d.id)).toEqual([first.id]);
    expect(pendingChatDeletions(db, false, 240).map((d) => d.id)).toEqual([later.id]);
  });
});

describe("thread status line", () => {
  test("a newer version or another source wins, an equal or older version is dropped, and clearing keeps the version", () => {
    const db = openMemoryDatabase();
    const created = createChatThread(db, { channel: FIRST_CHANNEL, title: "Ship", task: null }, 100);
    updateChatThread(db, created.id, { awaiting: true, question: "Which path?" }, 110);
    const before = findThread(db, created.id);
    const line = () => {
      const t = findThread(db, created.id);
      return [t.statusLine, t.statusLineAt];
    };
    expect(line()).toEqual([null, null]);
    expect(setThreadStatusLine(db, created.id, { line: "Working", source: "lane-1", version: 5 }, 200)).toBe(true);
    expect(line()).toEqual(["Working", 200]);
    expect(setThreadStatusLine(db, created.id, { line: "Stale", source: "lane-1", version: 5 }, 210)).toBe(false);
    expect(setThreadStatusLine(db, created.id, { line: "Older", source: "lane-1", version: 4 }, 220)).toBe(false);
    expect(line()).toEqual(["Working", 200]);
    expect(setThreadStatusLine(db, created.id, { line: "Milestone", source: "lane-1", version: 6 }, 230)).toBe(true);
    expect(line()).toEqual(["Milestone", 230]);
    // Clearing keeps version 7, so version 6 cannot bring the line back.
    expect(setThreadStatusLine(db, created.id, { line: null, source: "lane-1", version: 7 }, 240)).toBe(true);
    expect(line()).toEqual([null, null]);
    expect(setThreadStatusLine(db, created.id, { line: "Late", source: "lane-1", version: 6 }, 250)).toBe(false);
    expect(line()).toEqual([null, null]);
    // Another source writes over it at any version.
    expect(setThreadStatusLine(db, created.id, { line: "Lead", source: "lane-2", version: 1 }, 260)).toBe(true);
    expect(line()).toEqual(["Lead", 260]);
    // Nothing else of the thread changed.
    expect(findThread(db, created.id)).toEqual({ ...before, statusLine: "Lead", statusLineAt: 260 });
    expect(failure(() => setThreadStatusLine(db, chatThreadId(999), { line: "x", source: "s", version: 1 }, 270)).kind).toBe(
      "chat_thread_not_found",
    );
  });
});
