// The chat between the people using Toodo and an agent connected over MCP: its channels and
// the threads under them, who wrote a message, the receipts of the agent's work on a
// person's message, the actions the agent offers on its messages with the one a person
// chose, and the files attached to messages.

import type { TaskId } from "./model.ts";
import { charCount, trim } from "./rust.ts";

export type ChatMessageId = number & { readonly __brand: "ChatMessageId" };
export type ChatChannelId = number & { readonly __brand: "ChatChannelId" };
export type ChatThreadId = number & { readonly __brand: "ChatThreadId" };
export type ChatAttachmentId = number & { readonly __brand: "ChatAttachmentId" };

/** The agent's latest message in a thread. */
export type LatestMessage = { readonly id: number; readonly body: string };

export function chatMessageId(id: number): ChatMessageId {
  return id as ChatMessageId;
}

export function chatChannelId(id: number): ChatChannelId {
  return id as ChatChannelId;
}

export function chatThreadId(id: number): ChatThreadId {
  return id as ChatThreadId;
}

export function chatAttachmentId(id: number): ChatAttachmentId {
  return id as ChatAttachmentId;
}

/** How the button of an action looks: plain, the suggested choice, or a destructive one. */
export type ActionStyle = "default" | "primary" | "danger";

const ACTION_STYLES: readonly ActionStyle[] = ["default", "primary", "danger"];

export function parseActionStyle(stored: string): ActionStyle | null {
  return ACTION_STYLES.find((style) => style === stored) ?? null;
}

/** A choice the agent offers on its message, shown as a button: `key` is what the agent gets
 * back when a person picks it, `label` what the button says. */
export type ChatAction = {
  readonly key: string;
  readonly label: string;
  readonly style: ActionStyle;
};

/** An action a person chose on the agent's message. A message takes one choice unless it is
 * changeable, which takes a new one until the agent closes its actions. */
export type ChatChoice = {
  readonly key: string;
  readonly at: number;
  /** The person's message that records the choice, which the agent receives. */
  readonly choiceId: ChatMessageId;
};

/** The agent's message and action a person's message chose. */
export type ChoiceOf = {
  readonly messageId: ChatMessageId;
  readonly key: string;
};

/** A labelled paragraph that explains a form item, such as its background or impact. */
export type ChatFormDetail = {
  readonly label: string;
  readonly text: string;
};

/** One question of a form: numbered options, the suggested one (1-based), and whether a free-text answer is
 * taken in place of an option. */
export type ChatFormItem = {
  /** Unique in the form, such as `D1`. */
  readonly id: string;
  readonly question: string;
  readonly details: readonly ChatFormDetail[];
  readonly options: readonly string[];
  /** The description of each option, or `null` for one without; as long as `options`, and absent when no
   * option has one. */
  readonly optionDescriptions?: readonly (string | null)[];
  readonly recommend: number | null;
  readonly allowText: boolean;
  /** The text answer is a one-time value, such as a login code: it is in no draft or message body, and its
   * submission holds it only until the form closes. Only on an item without options; absent when it is not. */
  readonly oneTime?: boolean;
};

/** Questions the agent asks together on its message, answered in one dialog. */
export type ChatForm = {
  readonly title: string;
  readonly items: readonly ChatFormItem[];
};

/** One answer on a form: the 1-based `choice` of an option, or the free `text`; never both. */
export type ChatFormAnswer = {
  readonly item: string;
  readonly choice: number | null;
  readonly text: string | null;
};

/** The form on the agent's message, with the draft people saved, their newest submission, and the agent's notice. */
export type ChatFormState = {
  readonly form: ChatForm;
  readonly draft: readonly ChatFormAnswer[];
  readonly draftAt: number | null;
  readonly submitted: {
    readonly at: number;
    /** The person's message that records the submission. */
    readonly answerId: ChatMessageId;
    readonly answers: readonly ChatFormAnswer[];
    /** What the person added to the whole submission, or `null` when nothing. */
    readonly note: string | null;
  } | null;
  /** What the agent tells people while the form takes answers, or `null` when nothing. */
  readonly notice: string | null;
};

/** The agent's message a person's message submitted a form on, the answers, and what the person added to the whole
 * submission, or `null` when nothing. */
export type ChatFormOf = {
  readonly messageId: ChatMessageId;
  readonly answers: readonly ChatFormAnswer[];
  readonly note: string | null;
};

/** The most characters the note on a form's submission may have, after trimming, as a text answer may. */
export const FORM_NOTE_LIMIT = 1000;

/**
 * What is wrong with the note a person adds to the whole submission of a form, or the note trimmed when nothing
 * is: `null` for none, and an empty or blank note is none too.
 */
export function checkFormNote(note: string | null): { problem: string } | { note: string | null } {
  if (note === null) return { note: null };
  const trimmed = trim(note);
  if (trimmed === "") return { note: null };
  const length = charCount(trimmed);
  if (length > FORM_NOTE_LIMIT) {
    return { problem: `the note has ${length} characters, more than the limit of ${FORM_NOTE_LIMIT}; shorten it` };
  }
  return { note: trimmed };
}

/**
 * What is wrong with `answers` to `form`, or `null` when nothing is: each must name an item of the form at
 * most once, choose one of its options or, where the item takes it, give text; `complete` asks for an answer
 * to every item. Returns the answers in the form's order otherwise.
 */
export function checkFormAnswers(
  form: ChatForm,
  answers: readonly ChatFormAnswer[],
  complete: boolean,
): { problem: string } | { answers: ChatFormAnswer[] } {
  const byItem = new Map<string, ChatFormAnswer>();
  for (const answer of answers) {
    const item = form.items.find((candidate) => candidate.id === answer.item);
    if (item === undefined) return { problem: `the form has no item ${JSON.stringify(answer.item)}` };
    if (byItem.has(item.id)) return { problem: `item ${item.id} is answered twice; give one answer per item` };
    if (answer.choice !== null && (answer.choice < 1 || answer.choice > item.options.length)) {
      return { problem: `item ${item.id} has options 1 to ${item.options.length}, not ${answer.choice}` };
    }
    if (answer.text !== null && !item.allowText) {
      return { problem: `item ${item.id} takes one of its options, not text` };
    }
    byItem.set(item.id, answer);
  }
  if (complete) {
    const missing = form.items.filter((item) => !byItem.has(item.id)).map((item) => item.id);
    if (missing.length > 0) return { problem: `every item needs an answer; ${missing.join(", ")} has none` };
  }
  return { answers: form.items.flatMap((item) => byItem.get(item.id) ?? []) };
}

/** `answers` to `form` without those that give a one-time value, as a draft keeps them. */
export function withoutOneTimeAnswers(form: ChatForm, answers: readonly ChatFormAnswer[]): ChatFormAnswer[] {
  return answers.filter((answer) => !isOneTime(form, answer));
}

/** `answers` to `form` with the text of each one-time value emptied, as a closed form keeps them. */
export function eraseOneTimeAnswers(form: ChatForm, answers: readonly ChatFormAnswer[]): ChatFormAnswer[] {
  return answers.map((answer) => (isOneTime(form, answer) ? { ...answer, text: "" } : answer));
}

function isOneTime(form: ChatForm, answer: ChatFormAnswer): boolean {
  return form.items.some((item) => item.id === answer.item && item.oneTime === true);
}

/** The body of a person's message that submits `answers` to `form`, in the form's order: one line per item,
 * `Q1 → 2. <option>` for a choice, `Q3 → "<text>"` for text, or `Q4 → ***` for a one-time value, so it reads in any
 * language. Items are named
 * Q1, Q2 by their place in the form, as the form dialog names them; the item ids stay in the answers. A `note` on
 * the whole submission follows on a last line, `Note → "<note>"`. */
export function formSummary(form: ChatForm, answers: readonly ChatFormAnswer[], note: string | null): string {
  const lines = answers.map((answer) => {
    const position = form.items.findIndex((candidate) => candidate.id === answer.item);
    const item = form.items[position];
    const given =
      answer.choice !== null
        ? `${answer.choice}. ${item?.options[answer.choice - 1] ?? ""}`
        : item?.oneTime
          ? "***"
          : `"${answer.text}"`;
    return `Q${position + 1} → ${given}`;
  });
  if (note !== null) lines.push(`Note → "${note}"`);
  return lines.join("\n");
}

/** The body of a person's message that closes a form without answering it, which records no answers. */
export const DISMISSED_FORM_BODY = "Closed the form without answering.";

/** A file uploaded to the chat, attached to a message once it is sent with one. */
export type ChatAttachment = {
  readonly id: ChatAttachmentId;
  /** Whose upload it is: a person's goes only on a person's message, the agent's only on the
   * agent's. */
  readonly uploader: ChatAuthor;
  readonly name: string;
  readonly contentType: string;
  /** Bytes. */
  readonly size: number;
  readonly messageId: ChatMessageId | null;
  readonly createdAt: number;
};

/** The channel every chat has: the one chat of earlier versions, which cannot be removed. */
export const FIRST_CHANNEL = chatChannelId(1);

/** Where a message is: in a channel itself, or in one of its threads. */
export type ChatPlace =
  | { readonly kind: "channel"; readonly id: ChatChannelId }
  | { readonly kind: "thread"; readonly id: ChatThreadId };

/** A channel of the chat. */
export type ChatChannel = {
  readonly id: ChatChannelId;
  readonly name: string;
  /** Whether the agent's messages in the channel and its threads notify devices. */
  readonly push: boolean;
  readonly createdAt: number;
  /** Messages of the agent and Toodo not read yet, in the channel and its threads that follow
   * no task. */
  readonly unread: number;
};

/** Whether a thread takes messages: `open` takes them; `closed` means its conversation is
 * over, and it takes messages again once reopened. */
export type ThreadStatus = "open" | "closed";

const THREAD_STATUSES: readonly ThreadStatus[] = ["open", "closed"];

export function parseThreadStatus(stored: string): ThreadStatus | null {
  return THREAD_STATUSES.find((status) => status === stored) ?? null;
}

/** A thread under a channel, which may follow a task. */
export type ChatThread = {
  readonly id: ChatThreadId;
  readonly channelId: ChatChannelId;
  readonly title: string;
  readonly taskId: TaskId | null;
  readonly status: ThreadStatus;
  readonly createdAt: number;
  /** Set while it is closed. */
  readonly closedAt: number | null;
  /** Set while the agent waits on the people's answer in it, such as a decision or a
   * request; it is listed first then, and its task needs an answer. */
  readonly awaitingAt: number | null;
  /** What the agent waits on there, on one line, such as the question of a decision; unset
   * unless it waits and said what on. Later messages leave it, so it keeps naming the wait. */
  readonly awaitingQuestion: string | null;
  /** What the agent working on it is doing, on one line, as it last said with `update_thread`; posts leave it. */
  readonly statusLine: string | null;
  /** When the status line was set; unset with it. */
  readonly statusLineAt: number | null;
  /** Messages of the agent and Toodo in it not read yet. */
  readonly unread: number;
  /** When its latest message was posted. */
  readonly lastMessageAt: number | null;
  /** Its latest message on one line, cut short; e.g. the latest status a lane reported. */
  readonly lastMessage: string | null;
};

/** Who wrote a message: a person in the web app (`user`), the agent connected over MCP
 * (`agent`), or Toodo itself (`system`), e.g. the report of a finished task. */
export type ChatAuthor = "user" | "agent" | "system";

const CHAT_AUTHORS: readonly ChatAuthor[] = ["user", "agent", "system"];

/** The stored name. The agent's messages keep the name of the earlier lead chat, so its
 * conversation reads on. */
export function chatAuthorAsStr(author: ChatAuthor): string {
  switch (author) {
    case "user":
      return "user";
    case "agent":
      return "lead";
    case "system":
      return "system";
  }
}

export function parseChatAuthor(stored: string): ChatAuthor | null {
  return CHAT_AUTHORS.find((author) => chatAuthorAsStr(author) === stored) ?? null;
}

/** What the agent decided on its own message: the key of the action it chose and the answer it sent, either
 * of which may be unset. */
export type ChatDecided = {
  readonly key: string | null;
  readonly note: string | null;
};

/** The message a person's message replies to, with what it says; `original` is `null` once it was deleted. */
export type ChatReplyTo = {
  readonly messageId: ChatMessageId;
  readonly original: { readonly author: ChatAuthor; readonly body: string } | null;
};

/** How long the agent has to acknowledge or handle a person's message before it is overdue,
 * in seconds. */
export const ANSWER_WITHIN = 10 * 60;

/** A message of the chat. The receipts are set only on a person's messages. */
export type ChatMessage = {
  readonly clientId: string | null;
  readonly id: ChatMessageId;
  readonly channelId: ChatChannelId;
  readonly threadId: ChatThreadId | null;
  readonly author: ChatAuthor;
  readonly body: string;
  /** Unix seconds, as are the receipts. */
  readonly at: number;
  /** When the agent received the message. */
  readonly deliveredAt: number | null;
  /** When the agent acknowledged it. */
  readonly ackedAt: number | null;
  /** When the agent handled it, with its reply or the task made for it. */
  readonly handledAt: number | null;
  readonly handledReplyId: ChatMessageId | null;
  readonly handledTaskId: TaskId | null;
  /** When the message becomes overdue unless it is handled; `null` for messages stored
   * before receipts existed. */
  readonly dueAt: number | null;
  /** The choices the agent offers on its message, in order. */
  readonly actions: readonly ChatAction[];
  /** The action a person chose among them: the newest of `choices`. */
  readonly chosen: ChatChoice | null;
  /** Every choice made on the agent's message, oldest first. */
  readonly choices: readonly ChatChoice[];
  /** Whether a person may change the choice until the agent closes the actions. */
  readonly changeable: boolean;
  /** When the agent closed the actions; a closed message takes no choice. */
  readonly actionsClosed: { readonly at: number } | null;
  /** What the agent decided itself on its message when no person answered, recorded as it closed the actions. */
  readonly decided: ChatDecided | null;
  /** The form the agent asks on its message; it takes answers until the actions are closed. */
  readonly form: ChatFormState | null;
  /** On a person's message that submits a form: the agent's message and the answers. */
  readonly formOf: ChatFormOf | null;
  /** On a person's message that records a choice: what it chose. */
  readonly choiceOf: ChoiceOf | null;
  /** On a person's message that replies to another: that message. */
  readonly replyTo: ChatReplyTo | null;
  readonly attachments: readonly ChatAttachment[];
};

/** Whether the agent let a person's message wait past its due time. */
export function isOverdue(message: ChatMessage, now: number): boolean {
  return message.handledAt === null && message.dueAt !== null && message.dueAt <= now;
}
