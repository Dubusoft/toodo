import { describe, expect, test } from "bun:test";

import {
  type ActionStyle,
  type ChatAuthor,
  type ChatMessage,
  FIRST_CHANNEL,
  type ThreadStatus,
  chatAuthorAsStr,
  chatMessageId,
  checkFormNote,
  formSummary,
  isOverdue,
  parseActionStyle,
  parseChatAuthor,
  parseThreadStatus,
} from "./chat.ts";

describe("chat", () => {
  test("a form's summary ends with the note on the whole submission, when there is one", () => {
    const form = {
      title: "Plan",
      items: [
        { id: "D1", question: "Which?", details: [], options: ["A", "B"], recommend: 1, allowText: false },
        { id: "D2", question: "How?", details: [], options: [], recommend: null, allowText: true },
      ],
    };
    const answers = [{ item: "D1", choice: 2, text: null }, { item: "D2", choice: null, text: "Mine" }];
    expect(formSummary(form, answers, null)).toBe('Q1 → 2. B\nQ2 → "Mine"');
    expect(formSummary(form, answers, "Ship it")).toBe('Q1 → 2. B\nQ2 → "Mine"\nNote → "Ship it"');
  });

  test("a form's note is trimmed, blank means none, and more than 1000 characters are refused", () => {
    expect(checkFormNote(null)).toEqual({ note: null });
    expect(checkFormNote(" \n ")).toEqual({ note: null });
    expect(checkFormNote(" Ship it ")).toEqual({ note: "Ship it" });
    expect(checkFormNote(` ${"x".repeat(1000)} `)).toEqual({ note: "x".repeat(1000) });
    expect(checkFormNote("x".repeat(1001))).toEqual({
      problem: "the note has 1001 characters, more than the limit of 1000; shorten it",
    });
  });

  test("authors round trip their stored names", () => {
    for (const author of ["user", "agent", "system"] satisfies ChatAuthor[]) {
      expect(parseChatAuthor(chatAuthorAsStr(author))).toBe(author);
    }
    expect(chatAuthorAsStr("agent")).toBe("lead");
    expect(parseChatAuthor("agent")).toBeNull();
  });

  test("thread statuses round trip their stored names", () => {
    for (const status of ["open", "closed"] satisfies ThreadStatus[]) {
      expect(parseThreadStatus(status)).toBe(status);
    }
    expect(parseThreadStatus("archived")).toBeNull();
  });

  test("action styles round trip their stored names", () => {
    for (const style of ["default", "primary", "danger"] satisfies ActionStyle[]) {
      expect(parseActionStyle(style)).toBe(style);
    }
    expect(parseActionStyle("link")).toBeNull();
  });

  test("only unhandled messages past their due time are overdue", () => {
    const message: ChatMessage = {
      clientId: null,
      id: chatMessageId(1),
      channelId: FIRST_CHANNEL,
      threadId: null,
      author: "user",
      body: "Hi",
      at: 0,
      deliveredAt: null,
      ackedAt: null,
      handledAt: null,
      handledReplyId: null,
      handledTaskId: null,
      dueAt: 10,
      actions: [],
      chosen: null,
      choices: [],
      changeable: false,
      actionsClosed: null,
      decided: null,
      form: null,
      formOf: null,
      choiceOf: null,
      replyTo: null,
      attachments: [],
    };
    expect(isOverdue(message, 9)).toBe(false);
    expect(isOverdue(message, 10)).toBe(true);
    expect(isOverdue({ ...message, handledAt: 5, ackedAt: 5 }, 10)).toBe(false);
    expect(isOverdue({ ...message, dueAt: null }, 10)).toBe(false);
  });
});
