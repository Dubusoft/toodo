import type { ChatChannelId, ChatMessageId, ChatThreadId, TaskId } from "@/lib/bindings";
import { chatTargetAt } from "@/web/push";

/** A task number found in text: its id and the `#N` it was written as. */
export interface TaskNumber {
  id: TaskId;
  text: string;
}

/**
 * A chat message referred to in text: by its `msg:<id>` token, whose channel and thread are looked up when it is
 * opened, or by this app's own address of it (see `messageLinkAt`), which names them.
 */
export interface MessageRef {
  message: ChatMessageId;
  /** The channel and thread the address names; null for a token. */
  place: { channel: ChatChannelId; thread: ChatThreadId | null } | null;
  /** The reference as written. */
  text: string;
}

export type TaskTextPart = string | TaskNumber | MessageRef;

// `#` and 1-9 digits, standing alone: not after a word character, `&` (an HTML entity like `&#12;`),
// `/` (a path or URL fragment), or another `#`, and not running on into a word. Word characters are
// ASCII, so a number followed by Hangul (a counter word after it) still counts.
const taskNumber = /(?<![A-Za-z0-9_&/#])#(\d{1,9})(?![A-Za-z0-9_])/;

// `msg:` and a chat message's id of 1-9 digits, standing alone the same way: not after a word character, `/`,
// `:`, or `&`, and not running on into a word, so `msg:1485에서` (a particle after it) still counts.
const messageToken = /(?<![A-Za-z0-9_&/:])msg:(\d{1,9})(?![A-Za-z0-9_])/;

const reference = new RegExp(`${taskNumber.source}|${messageToken.source}`, "g");

// Web addresses in plain text, whose `#fragment` is never a task number.
const url = /https?:\/\/\S+/g;

/** `text` split into its runs of text and the task numbers and message tokens between them. */
export function taskTextParts(text: string): TaskTextPart[] {
  const parts: TaskTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(reference)) {
    const [written, task, message] = match;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(task !== undefined ? { id: Number(task), text: written } : { message: Number(message), place: null, text: written });
    last = match.index + written.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/**
 * The message `href` links to when it is this app's own address of one, as links copied from the chat were: the page's
 * address, whatever its hash (where the relay app names its host), with a query naming a chat message (see
 * `chatTargetAt`). Null for any other address. Scheme and host are compared rather than `origin`, which is
 * opaque for the native shells' own schemes.
 */
export function messageLinkAt(href: string): MessageRef | null {
  if (!URL.canParse(href)) return null;
  const address = new URL(href);
  if (address.protocol !== location.protocol || address.host !== location.host || address.pathname !== location.pathname) {
    return null;
  }
  const target = chatTargetAt(address.search);
  if (target?.message == null) return null;
  return { message: target.message, place: { channel: target.channel, thread: target.thread }, text: href };
}

/**
 * Like `taskTextParts`, for plain text that may hold web addresses: those stay text, but for this app's own
 * addresses of chat messages, which refer to them (see `messageLinkAt`).
 */
export function plainTaskTextParts(text: string): TaskTextPart[] {
  const parts: TaskTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(url)) {
    parts.push(...taskTextParts(text.slice(last, match.index)), messageLinkAt(match[0]) ?? match[0]);
    last = match.index + match[0].length;
  }
  parts.push(...taskTextParts(text.slice(last)));
  return parts;
}

/** Whether `part` refers to a chat message. */
export function isMessageRef(part: TaskTextPart): part is MessageRef {
  return typeof part !== "string" && "message" in part;
}

/** The distinct task ids among `parts`. */
export function taskIdsOf(parts: readonly TaskTextPart[]): TaskId[] {
  return [...new Set(parts.flatMap((part) => (typeof part === "string" || isMessageRef(part) ? [] : [part.id])))];
}
