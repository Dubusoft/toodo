import { describe, expect, test } from "bun:test";

import type * as B from "../../../src/lib/api.ts";
import { chatThreadId } from "../domain/chat.ts";
import { updateChatThread } from "../storage/chat-threads.ts";
import { memoryStorage, newTask, workspace } from "../storage/storage-fixtures.ts";
import {
  ACTIVITY_FOR,
  ChatState,
  PAGE,
  TYPING_FOR,
  createChatChannel,
  createChatThread,
  getChatMessage,
  listChat,
  reorderChatChannels,
  deleteChatMessage,
  sendChatMessage,
  updateChatChannel,
} from "./chat.ts";
import { commandFailure as failure } from "./command-fixtures.ts";

const GENERAL: B.ChatPlace = { channel: 1 };

function state(): ChatState {
  return new ChatState({ name: "Agent", avatarUrl: null });
}

describe("chat commands", () => {
  test("a page tells whether earlier messages remain", () => {
    const storage = memoryStorage();
    const chat = state();
    for (let n = 0; n <= PAGE; n += 1) {
      sendChatMessage(storage, GENERAL, `m${n}`, `c${n}`, [], null);
    }
    const latest = listChat(storage, chat, GENERAL, null);
    expect([latest.messages.length, latest.hasEarlier]).toEqual([PAGE, true]);
    const earlier = listChat(storage, chat, GENERAL, latest.messages[0]?.id ?? null);
    expect([earlier.messages.length, earlier.hasEarlier]).toEqual([1, false]);
    expect(earlier.messages[0]?.body).toBe("m0");
  });

  test("a message is read by id with its channel and thread, and a missing id is not found", () => {
    const storage = memoryStorage();
    const task = storage.createTask(newTask(workspace(storage), "Ship"));
    const thread = createChatThread(storage, { title: "Ship", taskId: task.id });
    const inChannel = sendChatMessage(storage, GENERAL, "Hello", "c1", [], null);
    const inThread = sendChatMessage(storage, { thread: thread.id }, "Hi", "c2", [], null);

    const first = getChatMessage(storage, inChannel.id);
    expect([first.body, first.channelId, first.threadId]).toEqual(["Hello", 1, null]);
    const second = getChatMessage(storage, inThread.id);
    expect([second.channelId, second.threadId]).toEqual([thread.channelId, thread.id]);
    expect(failure(() => getChatMessage(storage, 9999)).code).toBe("chatMessageNotFound");
  });

  test("typing lasts until it runs out or is turned off", () => {
    const chat = state();
    expect(chat.setTyping(GENERAL, true, 100)).toBe(100 + TYPING_FOR);
    expect(chat.typingUntil(GENERAL, 100 + TYPING_FOR - 1)).toBe(100 + TYPING_FOR);
    expect(chat.typingUntil(GENERAL, 100 + TYPING_FOR)).toBeNull();
    chat.setTyping(GENERAL, true, 100);
    expect(chat.setTyping(GENERAL, false, 101)).toBeNull();
    expect(chat.typingUntil(GENERAL, 101)).toBeNull();
  });

  test("typing shows only in the place the agent writes in", () => {
    const storage = memoryStorage();
    const chat = state();
    const task = storage.createTask(newTask(workspace(storage), "Ship"));
    const thread = createChatThread(storage, { title: "Ship", taskId: task.id });
    const now = storage.now();
    chat.setTyping(GENERAL, true, now);

    expect(listChat(storage, chat, GENERAL, null).typingUntil).toBe(now + TYPING_FOR);
    expect(listChat(storage, chat, { thread: thread.id }, null).typingUntil).toBeNull();
    expect(listChat(storage, chat, { channel: 2 }, null).typingUntil).toBeNull();
    chat.setTyping({ thread: thread.id }, false, now);
    expect(chat.typingUntil(GENERAL, now)).toBe(now + TYPING_FOR);
  });

  test("what the agent is doing lasts until it runs out, is said again, or is unset", () => {
    const chat = state();
    const reading: B.ChatActivity = { doing: "reading", step: "Read the server routes" };
    expect(chat.activity(100)).toBeNull();
    chat.setActivity(reading, 100);
    expect(chat.activity(100 + ACTIVITY_FOR - 1)).toEqual(reading);
    expect(chat.activity(100 + ACTIVITY_FOR)).toBeNull();
    chat.setActivity({ doing: "thinking", step: null }, 150);
    expect(chat.activity(100 + ACTIVITY_FOR)).toEqual({ doing: "thinking", step: null });
    chat.setActivity(null, 151);
    expect(chat.activity(151)).toBeNull();
  });

  test("chat pages show what the agent is doing in every place", () => {
    const storage = memoryStorage();
    const chat = state();
    expect(listChat(storage, chat, GENERAL, null).activity).toBeNull();
    chat.setActivity({ doing: "editing", step: null }, storage.now());
    expect(listChat(storage, chat, GENERAL, null).activity).toEqual({ doing: "editing", step: null });
    expect(listChat(storage, chat, { channel: 2 }, null).activity).toEqual({ doing: "editing", step: null });
  });

  test("chat pages return the client id of a stored message", () => {
    const storage = memoryStorage();
    sendChatMessage(storage, GENERAL, "Hello", "owner-1", [], null);

    const page = listChat(storage, state(), GENERAL, null);

    expect(page.messages[0]).toHaveProperty("clientId", "owner-1");
  });

  test("a reply carries the message it answers, and outlives it", () => {
    const storage = memoryStorage();
    const asked = sendChatMessage(storage, GENERAL, "Which week?", "c1", [], null);
    const reply = sendChatMessage(storage, GENERAL, "This one", "c2", [], asked.id);
    expect(asked.replyTo).toBeNull();
    expect(reply.replyTo).toEqual({ messageId: asked.id, original: { author: "user", body: "Which week?" } });

    deleteChatMessage(storage, asked.id);
    const gone = { messageId: asked.id, original: null };
    expect(getChatMessage(storage, reply.id)).toMatchObject({ body: "This one", replyTo: gone });
    // One written while its original was being deleted is stored all the same.
    expect(sendChatMessage(storage, GENERAL, "Late", "c3", [], asked.id).replyTo).toEqual(gone);
  });

  test("a reply to a message of another place or to none yet is refused and stores nothing", () => {
    const storage = memoryStorage();
    const work = createChatChannel(storage, "work");
    const elsewhere = sendChatMessage(storage, { channel: work.id }, "Hello", "c1", [], null);
    expect(failure(() => sendChatMessage(storage, GENERAL, "Hi", "c2", [], elsewhere.id)).code).toBe("invalidInput");
    expect(failure(() => sendChatMessage(storage, GENERAL, "Hi", "c3", [], 9999)).code).toBe("chatMessageNotFound");
    expect(listChat(storage, state(), GENERAL, null).messages).toEqual([]);
  });

  test("blank messages and bad client ids are refused", () => {
    const storage = memoryStorage();
    expect(failure(() => sendChatMessage(storage, GENERAL, " ", "c1", [], null)).code).toBe("invalidInput");
    expect(failure(() => sendChatMessage(storage, GENERAL, "Hi", "", [], null)).code).toBe("invalidInput");
    expect(sendChatMessage(storage, GENERAL, " Hi ", "c1", [], null).body).toBe("Hi");
  });

  test("channels and threads are named on one line, a task's thread opens in the default room, and threads close", () => {
    const storage = memoryStorage();
    const work = createChatChannel(storage, "#work");
    expect(work.name).toBe("work");
    expect(failure(() => createChatChannel(storage, "a\nb")).code).toBe("invalidInput");
    const task = storage.createTask(newTask(workspace(storage), "Deploy"));
    const thread = createChatThread(storage, { title: " Deploy ", taskId: task.id });
    expect([thread.title, thread.channelId, thread.taskId]).toEqual(["Deploy", 1, task.id]);
    const closed = updateChatThread(storage.db, chatThreadId(thread.id), { status: "closed" }, storage.now());
    expect(closed.status).toBe("closed");
    const refused = failure(() => sendChatMessage(storage, { thread: thread.id }, "Hi", "c1", [], null));
    expect(refused.code).toBe("rejected");
    const quiet = updateChatChannel(storage, work.id, { name: null, push: false });
    expect(quiet.push).toBe(false);
  });

  test("an order that names a channel twice is refused", () => {
    const storage = memoryStorage();
    const work = createChatChannel(storage, "work");
    expect(failure(() => reorderChatChannels(storage, [work.id, 1, work.id])).code).toBe("invalidInput");
    expect(reorderChatChannels(storage, [work.id, 1]).map((c) => c.id)).toEqual([work.id, 1]);
  });
});
