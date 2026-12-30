// The chat's shapes in `src/lib/api.ts` and the checks on what callers send, as the Rust
// server defined them, with the Rust messages.

import type * as B from "../../../src/lib/api.ts";
import {
  type ChatAction,
  type ChatAttachment,
  type ChatAttachmentId,
  type ChatChannel,
  type ChatChannelId,
  type ChatForm,
  type ChatFormAnswer,
  type ChatMessage,
  type ChatPlace,
  type ChatThread,
  chatAttachmentId,
  chatChannelId,
  chatThreadId,
  isOverdue,
} from "../domain/chat.ts";
import { taskId } from "../domain/model.ts";
import { asciiLowercase, charCount, debugString, isControl, trim, trimStart } from "../domain/rust.ts";
import type { ChannelEdit } from "../storage/chat-channels.ts";
import type { ChatHit } from "../storage/chat-search.ts";
import type { ThreadEdit, ThreadFilter } from "../storage/chat-threads.ts";
import { invalidInput } from "./errors.ts";

/** The most characters a chat message may have, after trimming. */
export const CHAT_BODY_LIMIT = 8000;
const CHANNEL_NAME_LIMIT = 50;
const THREAD_TITLE_LIMIT = 200;
const CLIENT_ID_LIMIT = 100;
/** The most actions one message offers. */
export const ACTION_LIMIT = 10;
const ACTION_KEY_LIMIT = 100;
const ACTION_LABEL_LIMIT = 80;
/** The most files one message carries. */
const ATTACHMENT_LIMIT = 10;
const FILE_NAME_LIMIT = 200;
/** The most messages one search returns. */
export const SEARCH_LIMIT = 100;
const FORM_TITLE_LIMIT = 200;
/** The most items one form asks. */
const FORM_ITEM_LIMIT = 30;
const FORM_ITEM_ID = /^[A-Za-z0-9_-]{1,16}$/;
/** Forms show an agent's question, options, and descriptions as written, so they take as much as a message. */
const FORM_QUESTION_LIMIT = CHAT_BODY_LIMIT;
const FORM_DETAIL_LIMIT = 6;
const FORM_DETAIL_LABEL_LIMIT = 40;
const FORM_DETAIL_TEXT_LIMIT = 1000;
const FORM_OPTION_LIMIT = 9;
const FORM_OPTION_TEXT_LIMIT = CHAT_BODY_LIMIT;
const FORM_OPTION_DESCRIPTION_LIMIT = CHAT_BODY_LIMIT;
const FORM_ANSWER_TEXT_LIMIT = 1000;

function hasControl(text: string): boolean {
  for (const char of text) {
    if (isControl(char)) return true;
  }
  return false;
}

/** One line of text, trimmed and without a leading `#` when `hash` is set: non-empty and at
 * most `limit` characters. */
function line(text: string, what: string, limit: number, hash: boolean): string {
  let trimmed = trim(text);
  if (hash) trimmed = trimStart(trimmed.replace(/^#+/, ""));
  if (trimmed === "" || charCount(trimmed) > limit || hasControl(trimmed)) {
    throw invalidInput(`${what} must be one line of 1 to ${limit} characters`);
  }
  return trimmed;
}

/** Text that may span lines, trimmed: non-empty and at most `limit` characters. */
function paragraph(text: string, what: string, limit: number): string {
  const trimmed = trim(text);
  if (trimmed === "" || charCount(trimmed) > limit) {
    throw invalidInput(`${what} must have 1 to ${limit} characters`);
  }
  return trimmed;
}

/** A form to ask on a message: a one-line title and 1 to `FORM_ITEM_LIMIT` items, each with a unique ID of
 * letters, digits, `_`, or `-`, a question, at most 6 labelled details, up to 9 one-line options, and the
 * suggested option among them. An item with no options takes only a text answer: it must allow text and suggest
 * nothing. */
export function chatForm(form: B.ChatForm): ChatForm {
  const title = line(form.title, "form title", FORM_TITLE_LIMIT, false);
  if (form.items.length === 0 || form.items.length > FORM_ITEM_LIMIT) {
    throw invalidInput(`a form asks 1 to ${FORM_ITEM_LIMIT} items, not ${form.items.length}`);
  }
  const items: ChatForm["items"][number][] = [];
  for (const item of form.items) {
    if (!FORM_ITEM_ID.test(item.id)) {
      throw invalidInput(`form item id ${debugString(item.id)} must be 1 to 16 letters, digits, _, or -`);
    }
    if (items.some((other) => other.id === item.id)) {
      throw invalidInput(`form item id ${debugString(item.id)} is given twice; each item of a form needs its own id`);
    }
    const what = `form item ${item.id}`;
    if (item.details.length > FORM_DETAIL_LIMIT) {
      throw invalidInput(`${what} has ${item.details.length} details, more than ${FORM_DETAIL_LIMIT}`);
    }
    if (item.options.length > FORM_OPTION_LIMIT) {
      throw invalidInput(`${what} needs 1 to ${FORM_OPTION_LIMIT} options, not ${item.options.length}`);
    }
    if (item.options.length === 0 && (!item.allowText || item.recommend !== null)) {
      throw invalidInput(
        `${what} has no options, so it must take a text answer: set allow_text to true and recommend to null`,
      );
    }
    if (item.oneTime && item.options.length > 0) {
      throw invalidInput(`${what} asks for a one-time value, which is a text answer: give it no options`);
    }
    if (item.recommend !== null && (item.recommend < 1 || item.recommend > item.options.length)) {
      throw invalidInput(`${what} recommends option ${item.recommend}, but its options are 1 to ${item.options.length}`);
    }
    const descriptions = optionDescriptions(item, what);
    items.push({
      id: item.id,
      question: paragraph(item.question, `the question of ${what}`, FORM_QUESTION_LIMIT),
      details: item.details.map((detail) => ({
        label: line(detail.label, `a detail label of ${what}`, FORM_DETAIL_LABEL_LIMIT, false),
        text: paragraph(detail.text, `a detail of ${what}`, FORM_DETAIL_TEXT_LIMIT),
      })),
      options: item.options.map((option) => line(option, `an option of ${what}`, FORM_OPTION_TEXT_LIMIT, false)),
      ...(descriptions === null ? {} : { optionDescriptions: descriptions }),
      recommend: item.recommend,
      allowText: item.allowText,
      ...(item.oneTime ? { oneTime: true } : {}),
    });
  }
  return { title, items };
}

/** The descriptions of `item`'s options, each trimmed text of at most `FORM_OPTION_DESCRIPTION_LIMIT`
 * characters or `null`; `null` when none is given or every one is `null`. */
function optionDescriptions(item: B.ChatFormItem, what: string): (string | null)[] | null {
  const given = item.optionDescriptions;
  if (given === undefined) return null;
  if (given.length !== item.options.length) {
    throw invalidInput(
      `${what} has ${item.options.length} options but ${given.length} option descriptions; give one description per option, or null for an option without one`,
    );
  }
  const descriptions = given.map((description, index) =>
    description === null
      ? null
      : paragraph(description, `the description of option ${index + 1} of ${what}`, FORM_OPTION_DESCRIPTION_LIMIT),
  );
  return descriptions.every((description) => description === null) ? null : descriptions;
}

/** Answers to a form: each the 1-based choice of an option or text of at most 1000 characters, trimmed,
 * never both. Whether they fit the form is checked against it where it is stored. */
export function formAnswers(answers: readonly B.ChatFormAnswer[]): ChatFormAnswer[] {
  return answers.map((answer) => {
    if ((answer.choice === null) === (answer.text === null)) {
      throw invalidInput(`the answer to ${debugString(answer.item)} needs either choice or text, not both or neither`);
    }
    const what = `the text answer to ${debugString(answer.item)}`;
    const text = answer.text === null ? null : paragraph(answer.text, what, FORM_ANSWER_TEXT_LIMIT);
    return { item: answer.item, choice: answer.choice, text };
  });
}

function answer(a: ChatFormAnswer): B.ChatFormAnswer {
  return { item: a.item, choice: a.choice, text: a.text };
}

/** A chat message body, trimmed: non-empty and at most `CHAT_BODY_LIMIT` characters. */
export function chatBody(body: string): string {
  const trimmed = trim(body);
  if (trimmed === "") {
    throw invalidInput("chat message body must not be empty; send the message as text in body");
  }
  const length = charCount(trimmed);
  if (length > CHAT_BODY_LIMIT) {
    throw invalidInput(
      `chat message has ${length} characters, more than the limit of ${CHAT_BODY_LIMIT}; split it into several messages`,
    );
  }
  return trimmed;
}

/** A channel name, without the `#` it is shown with. */
export function channelName(name: string): string {
  return line(name, "channel name", CHANNEL_NAME_LIMIT, true);
}

export function threadTitle(title: string): string {
  return line(title, "thread title", THREAD_TITLE_LIMIT, false);
}

/** The ID a client gives a message it sends: one line of at most 100 characters. */
export function clientId(id: string): string {
  if (trim(id) === "" || charCount(id) > CLIENT_ID_LIMIT || hasControl(id)) {
    throw invalidInput(`clientId must be one line of 1 to ${CLIENT_ID_LIMIT} characters`);
  }
  return id;
}

/** A search query: some words, at most 200 characters. */
export function searchQuery(query: string): string {
  if (trim(query) === "" || charCount(query) > 200) {
    throw invalidInput("the search query must have 1 to 200 characters");
  }
  return query;
}

/** The actions of a message to post: at most `ACTION_LIMIT`, each key and label one line,
 * keys unique. */
export function chatActions(actions: readonly B.ChatAction[]): ChatAction[] {
  if (actions.length > ACTION_LIMIT) {
    throw invalidInput(`a message offers at most ${ACTION_LIMIT} actions, not ${actions.length}`);
  }
  const parsed: ChatAction[] = [];
  for (const action of actions) {
    const key = line(action.key, "action key", ACTION_KEY_LIMIT, false);
    if (parsed.some((other) => other.key === key)) {
      throw invalidInput(
        `action key ${debugString(key)} is given twice; each action of a message needs its own key`,
      );
    }
    parsed.push({
      key,
      label: line(action.label, "action label", ACTION_LABEL_LIMIT, false),
      style: action.style ?? "default",
    });
  }
  return parsed;
}

/** The files of a message to post: at most `ATTACHMENT_LIMIT`. */
export function attachmentIds(ids: readonly number[]): ChatAttachmentId[] {
  if (ids.length > ATTACHMENT_LIMIT) {
    throw invalidInput(`a message carries at most ${ATTACHMENT_LIMIT} files, not ${ids.length}`);
  }
  return ids.map(chatAttachmentId);
}

/** The name an upload is kept under: the last part of `name` as a path, one line of at most
 * `FILE_NAME_LIMIT` characters. */
export function fileName(name: string): string {
  return line(name.split(/[/\\]/).pop() ?? "", "file name", FILE_NAME_LIMIT, false);
}

const TOKEN = /^[A-Za-z0-9!#$&\-^_.+]{1,100}$/;

/** The media type an upload is served with: the `type/subtype` of `declared` in lower case,
 * or `application/octet-stream` when it is missing or malformed. */
export function contentType(declared: string | null): string {
  const essence = asciiLowercase(trim((declared ?? "").split(";")[0] ?? ""));
  const slash = essence.indexOf("/");
  if (slash >= 0 && TOKEN.test(essence.slice(0, slash)) && TOKEN.test(essence.slice(slash + 1))) {
    return essence;
  }
  return "application/octet-stream";
}

export function place(place: B.ChatPlace): ChatPlace {
  return "channel" in place && place.channel !== undefined
    ? { kind: "channel", id: chatChannelId(place.channel) }
    : { kind: "thread", id: chatThreadId(place.thread as number) };
}

/** The place an agent names with an optional `channel_id` and `thread_id`: at most one of
 * them, and neither for every place or the default one. */
export function placeOf(channel: number | null, thread: number | null): ChatPlace | null {
  if (channel !== null && thread !== null) {
    throw invalidInput("give channel_id or thread_id, not both; a thread_id already names its channel");
  }
  if (channel !== null) return { kind: "channel", id: chatChannelId(channel) };
  if (thread !== null) return { kind: "thread", id: chatThreadId(thread) };
  return null;
}

export function channelEdit(edit: B.ChatChannelEdit): ChannelEdit {
  const parsed: ChannelEdit = {};
  if (edit.name !== undefined && edit.name !== null) parsed.name = channelName(edit.name);
  if (edit.push !== undefined && edit.push !== null) parsed.push = edit.push;
  return parsed;
}

/** The channels in the order people set, each named once. */
export function channelOrder(ids: readonly number[]): ChatChannelId[] {
  if (new Set(ids).size !== ids.length) {
    throw invalidInput("the channel order must name each channel once");
  }
  return ids.map(chatChannelId);
}

/** What changes on a thread; `unlinkTask` drops its task and cannot go with `taskId`. */
export function threadEdit(edit: B.ChatThreadEdit): ThreadEdit {
  const linked = edit.taskId !== undefined && edit.taskId !== null;
  const unlink = edit.unlinkTask ?? false;
  if (linked && unlink) {
    throw invalidInput("give taskId to link a task or unlinkTask to drop it, not both");
  }
  const parsed: ThreadEdit = {};
  if (edit.title !== undefined && edit.title !== null) parsed.title = threadTitle(edit.title);
  if (edit.status !== undefined && edit.status !== null) parsed.status = edit.status;
  if (linked) parsed.task = taskId(edit.taskId as number);
  else if (unlink) parsed.task = null;
  return parsed;
}

export function threadFilter(filter: B.ChatThreadFilter): ThreadFilter {
  const parsed: ThreadFilter = {};
  if (filter.channelId !== undefined && filter.channelId !== null) parsed.channel = chatChannelId(filter.channelId);
  if (filter.taskId !== undefined && filter.taskId !== null) parsed.task = taskId(filter.taskId);
  return parsed;
}

export function attachment(a: ChatAttachment): B.ChatAttachment {
  return { id: a.id, name: a.name, contentType: a.contentType, size: a.size };
}

/** The message as it stands at `now`, which decides whether it is overdue. */
export function message(m: ChatMessage, now: number): B.ChatMessage {
  return {
    id: m.id,
    ...(m.clientId === null ? {} : { clientId: m.clientId }),
    channelId: m.channelId,
    threadId: m.threadId,
    author: m.author,
    body: m.body,
    at: m.at,
    deliveredAt: m.deliveredAt,
    ackedAt: m.ackedAt,
    handledAt: m.handledAt,
    handledReplyId: m.handledReplyId,
    handledTaskId: m.handledTaskId,
    overdue: isOverdue(m, now),
    actions: m.actions.map((a) => ({ key: a.key, label: a.label, style: a.style })),
    chosen: m.chosen === null ? null : { key: m.chosen.key, at: m.chosen.at, choiceId: m.chosen.choiceId },
    choices: m.choices.map((c) => ({ key: c.key, at: c.at, choiceId: c.choiceId })),
    changeable: m.changeable,
    actionsClosed: m.actionsClosed === null ? null : { at: m.actionsClosed.at },
    decided: m.decided === null ? null : { key: m.decided.key, note: m.decided.note },
    form: m.form === null ? null : {
      form: {
        title: m.form.form.title,
        items: m.form.form.items.map((item) => ({
          id: item.id,
          question: item.question,
          details: item.details.map((detail) => ({ label: detail.label, text: detail.text })),
          options: [...item.options],
          ...(item.optionDescriptions === undefined ? {} : { optionDescriptions: [...item.optionDescriptions] }),
          recommend: item.recommend,
          allowText: item.allowText,
          ...(item.oneTime ? { oneTime: true } : {}),
        })),
      },
      draft: m.form.draft.map(answer),
      draftAt: m.form.draftAt,
      submitted: m.form.submitted === null ? null : {
        at: m.form.submitted.at,
        answerId: m.form.submitted.answerId,
        answers: m.form.submitted.answers.map(answer),
        note: m.form.submitted.note,
      },
      notice: m.form.notice,
    },
    formOf: m.formOf === null ? null : {
      messageId: m.formOf.messageId,
      answers: m.formOf.answers.map(answer),
      note: m.formOf.note,
    },
    choiceOf: m.choiceOf === null ? null : { messageId: m.choiceOf.messageId, key: m.choiceOf.key },
    replyTo: m.replyTo === null ? null : {
      messageId: m.replyTo.messageId,
      original: m.replyTo.original === null ? null : { author: m.replyTo.original.author, body: m.replyTo.original.body },
    },
    attachments: m.attachments.map(attachment),
  };
}

export function searchHit(hit: ChatHit, now: number): B.ChatSearchHit {
  return { message: message(hit.message, now), channelName: hit.channel, threadTitle: hit.thread };
}

export function channel(c: ChatChannel): B.ChatChannel {
  return { id: c.id, name: c.name, push: c.push, createdAt: c.createdAt, unread: c.unread };
}

export function thread(t: ChatThread): B.ChatThread {
  return {
    id: t.id,
    channelId: t.channelId,
    title: t.title,
    taskId: t.taskId,
    status: t.status,
    createdAt: t.createdAt,
    closedAt: t.closedAt,
    awaitingAt: t.awaitingAt,
    awaitingQuestion: t.awaitingQuestion,
    statusLine: t.statusLine,
    statusLineAt: t.statusLineAt,
    unread: t.unread,
    lastMessageAt: t.lastMessageAt,
    lastMessage: t.lastMessage,
  };
}
