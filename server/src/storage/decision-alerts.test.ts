import { describe, expect, test } from "bun:test";

import { type ChatPlace, FIRST_CHANNEL } from "../domain/chat.ts";
import { type AgentPost, chooseChatAction, closeChatActions, dismissChatForm, postAgentMessage, submitChatForm } from "./chat.ts";
import { createChatChannel, deleteChatChannel } from "./chat-channels.ts";
import { createChatThread, updateChatThread } from "./chat-threads.ts";
import {
  type DecisionAlert,
  latestSettled,
  raiseDecisionAlert,
  settleDecisionAlerts,
  settledAmong,
} from "./decision-alerts.ts";
import { memoryStorage } from "./storage-fixtures.ts";
import type { Storage } from "./storage.ts";

const GENERAL: ChatPlace = { kind: "channel", id: FIRST_CHANNEL };
const CHOICE: Partial<AgentPost> = { actions: [{ key: "yes", label: "Yes", style: "primary" }] };
const FORM: Partial<AgentPost> = {
  form: {
    title: "Release",
    items: [{ id: "D1", question: "Which build?", details: [], options: ["Beta", "Stable"], recommend: null, allowText: true }],
  },
};
const DAY = 24 * 60 * 60;

function post(storage: Storage, fields: Partial<AgentPost>, place: ChatPlace = GENERAL) {
  const plain = { handles: [], actions: [], changeable: false, form: null, attachments: [] };
  return postAgentMessage(storage.db, { ...plain, place, body: "Ship?", ...fields }, 100).id;
}

function raise(storage: Storage, alert: Partial<DecisionAlert> & { tag: string }, at = 100): string {
  raiseDecisionAlert(storage.db, { message: null, thread: null, stickyNote: null, ...alert }, at);
  return alert.tag;
}

/** Raises the notification of the agent's message with `fields`. */
function ask(storage: Storage, fields: Partial<AgentPost>) {
  const id = post(storage, fields);
  return { id, tag: raise(storage, { tag: `chat-${id}`, message: id }) };
}

function askNote(storage: Storage, clientId: string) {
  const { id } = storage.createStickyNote({ workspaceId: null, body: "Ship", clientId });
  storage.db.run("UPDATE sticky_notes SET status = 'taken', held_until = NULL WHERE id = ?1", [id]);
  storage.askStickyNote(id, "Which build?");
  return { id, tag: raise(storage, { tag: `sticky-${id}-asking`, stickyNote: id }) };
}

describe("a decision's notification settles", () => {
  const endings: Record<string, (storage: Storage) => { tag: string; end: () => unknown }> = {
    "once a choice is made": (storage) => {
      const { id, tag } = ask(storage, CHOICE);
      return { tag, end: () => chooseChatAction(storage.db, { message: id, key: "yes", clientId: "c" }, 200) };
    },
    "once its form is submitted": (storage) => {
      const { id, tag } = ask(storage, FORM);
      const answers = [{ item: "D1", choice: 1, text: null }];
      return { tag, end: () => submitChatForm(storage.db, { message: id, answers, clientId: "c", note: null }, 200) };
    },
    "once its form is dismissed": (storage) => {
      const { id, tag } = ask(storage, FORM);
      return { tag, end: () => dismissChatForm(storage.db, { message: id, clientId: "c" }, 200) };
    },
    "once the agent closes its actions": (storage) => {
      const { id, tag } = ask(storage, CHOICE);
      return { tag, end: () => closeChatActions(storage.db, id, 200) };
    },
    "once its thread waits no more": (storage) => {
      const thread = createChatThread(storage.db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100).id;
      updateChatThread(storage.db, thread, { awaiting: true }, 100);
      // The message offers nothing itself, so the thread's wait is what counts.
      const message = post(storage, {}, { kind: "thread", id: thread });
      const tag = raise(storage, { tag: `chat-${message}`, message, thread });
      return { tag, end: () => updateChatThread(storage.db, thread, { awaiting: false }, 200) };
    },
    "once its channel is deleted": (storage) => {
      const channel = createChatChannel(storage.db, "work", 100).id;
      const message = post(storage, CHOICE, { kind: "channel", id: channel });
      return {
        tag: raise(storage, { tag: `chat-${message}`, message }),
        end: () => deleteChatChannel(storage.db, channel),
      };
    },
    "once its sticky note is answered": (storage) => {
      const { id, tag } = askNote(storage, "n");
      return { tag, end: () => storage.answerStickyNote(id, "Beta") };
    },
    "once its sticky note is closed": (storage) => {
      const { id, tag } = askNote(storage, "n");
      return { tag, end: () => storage.closeStickyNote(id, { tasks: [], note: "Not needed" }) };
    },
    "once its sticky note is removed": (storage) => {
      const { id, tag } = askNote(storage, "n");
      return { tag, end: () => storage.removeStickyNote(id) };
    },
  };

  for (const [when, start] of Object.entries(endings)) {
    test(`${when}, and the other open ones stay`, () => {
      const storage = memoryStorage();
      const others = [ask(storage, CHOICE).tag, ask(storage, FORM).tag, askNote(storage, "other").tag];
      const { tag, end } = start(storage);
      expect(settleDecisionAlerts(storage.db, 150)).toEqual([]);
      expect(settledAmong(storage.db, [tag, ...others])).toEqual([]);

      end();
      // Read live, before anything settled it.
      expect(settledAmong(storage.db, [tag, ...others, "test"])).toEqual([tag]);
      expect(settleDecisionAlerts(storage.db, 200)).toEqual([tag]);
      expect(settleDecisionAlerts(storage.db, 201)).toEqual([]);
      expect(settledAmong(storage.db, [tag, ...others])).toEqual([tag]);
    });
  }
});

test("a message that offers a choice waits on it alone, whatever its thread waits on", () => {
  const storage = memoryStorage();
  const thread = createChatThread(storage.db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100).id;
  updateChatThread(storage.db, thread, { awaiting: true }, 100);
  const message = post(storage, CHOICE, { kind: "thread", id: thread });
  const tag = raise(storage, { tag: `chat-${message}`, message, thread });
  chooseChatAction(storage.db, { message, key: "yes", clientId: "c" }, 200);
  expect(settleDecisionAlerts(storage.db, 200)).toEqual([tag]);

  // Raised again under the answered message's tag, it waits on the thread.
  raise(storage, { tag, message, thread }, 300);
  expect(settledAmong(storage.db, [tag])).toEqual([]);
  updateChatThread(storage.db, thread, { awaiting: false }, 400);
  expect(settleDecisionAlerts(storage.db, 400)).toEqual([tag]);
});

test("the tags settled last come newest first, up to the limit, without one raised anew", () => {
  const storage = memoryStorage();
  const asked = [ask(storage, CHOICE), ask(storage, CHOICE), ask(storage, CHOICE)] as const;
  const [first, second, third] = asked;
  const note = askNote(storage, "n");
  expect(latestSettled(storage.db, 10)).toEqual([]);

  // The last one asked settles first, and the other two at the same time.
  closeChatActions(storage.db, third.id, 200);
  settleDecisionAlerts(storage.db, 200);
  closeChatActions(storage.db, second.id, 300);
  closeChatActions(storage.db, first.id, 300);
  settleDecisionAlerts(storage.db, 300);
  storage.answerStickyNote(note.id, "Beta");
  settleDecisionAlerts(storage.db, 400);
  expect(latestSettled(storage.db, 10)).toEqual([note.tag, first.tag, second.tag, third.tag]);
  expect(latestSettled(storage.db, 2)).toEqual([note.tag, first.tag]);

  storage.db.run("UPDATE sticky_notes SET status = 'taken', held_until = NULL WHERE id = ?1", [note.id]);
  storage.askStickyNote(note.id, "Which build?");
  raise(storage, { tag: note.tag, stickyNote: note.id }, 500);
  expect(latestSettled(storage.db, 10)).toEqual([first.tag, second.tag, third.tag]);
});

test("raising forgets the notifications settled more than 30 days ago", () => {
  const storage = memoryStorage();
  const { id, tag } = ask(storage, CHOICE);
  closeChatActions(storage.db, id, 200);
  settleDecisionAlerts(storage.db, 200);
  const open = ask(storage, CHOICE).tag;

  raise(storage, { tag: open, message: id + 1 }, 200 + 30 * DAY);
  expect(settledAmong(storage.db, [tag])).toEqual([tag]);
  raise(storage, { tag: open, message: id + 1 }, 201 + 30 * DAY);
  expect(settledAmong(storage.db, [tag, open])).toEqual([]);
});
