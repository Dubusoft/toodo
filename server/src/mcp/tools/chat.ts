// The agent's side of the chat: it takes people's messages, acknowledges them, replies, and
// marks them handled, each step a receipt the app shows on the message; it offers actions
// people choose among and attaches files; it keeps channels and the threads under them,
// which may follow a task; and it searches earlier messages.

import { createHash } from "node:crypto";
import type * as B from "../../../../src/lib/api.ts";
import { bodyWithFiles } from "../../commands/chat.ts";
import { invalidInput } from "../../commands/errors.ts";
import {
  SEARCH_LIMIT,
  attachmentIds,
  channel,
  channelName,
  chatActions,
  chatForm,
  message,
  placeOf,
  searchHit,
  searchQuery,
  thread,
  threadEdit,
  threadFilter,
  threadTitle,
} from "../../commands/chat-types.ts";
import { type ChatMessage, type ChatPlace, FIRST_CHANNEL, chatMessageId, chatThreadId, type LatestMessage } from "../../domain/chat.ts";
import { taskId } from "../../domain/model.ts";
import * as channels from "../../storage/chat-channels.ts";
import type { ChatNotice } from "../../storage/chat-channels.ts";
import { CHAT_PAGE_LIMIT, listChatMessages } from "../../storage/chat-messages.ts";
import { searchChat as findMessages } from "../../storage/chat-search.ts";
import * as threads from "../../storage/chat-threads.ts";
import * as posts from "../../storage/chat.ts";
import type { Storage } from "../../storage/storage.ts";
import type * as R from "./requests.ts";

/** How many messages `search_chat` returns without a limit. */
const DEFAULT_SEARCH = 20;
/** How many messages `list_chat` returns without a limit. */
const DEFAULT_LIST = 50;
/** The longest `question` a waiting thread keeps, in characters. */
const QUESTION_MAX = 500;
/** What an `effect_key` is made of: 1 to 200 letters, digits, and `:._/#-`. */
const EFFECT_KEY = /^[A-Za-z0-9:._/#-]{1,200}$/;
/** The longest status line a thread keeps, and the longest source naming who wrote it, in characters. */
const STATUS_LINE_MAX = 200;
const STATUS_SOURCE_MAX = 200;

/** `key` as `reply_in_chat` names a post with it, refused unless it is 1 to 200 of `[A-Za-z0-9:._/#-]`. */
function effectKey(key: string): string {
  if (!EFFECT_KEY.test(key)) {
    throw invalidInput(
      `effect_key must be 1 to 200 characters, each a letter, digit, or one of : . _ / # -, such as c-answer:host:12:34:r1; got ${key.length} characters`,
    );
  }
  return key;
}

/**
 * The digest a keyed post is stored with: SHA-256 (hex) of the JSON of a fixed array, version `v1`, of the
 * normalized content and where it goes, so a resend with the same content matches whatever order the
 * caller wrote its fields in.
 */
function effectDigest(place: ChatPlace, post: posts.AgentPost): string {
  const form =
    post.form === null
      ? null
      : [
          post.form.title,
          // Option descriptions join the digest only when given, so the digests of earlier posts still match.
          post.form.items.map((item) => [
            item.id,
            item.question,
            item.details.map((detail) => [detail.label, detail.text]),
            item.options,
            item.recommend,
            item.allowText,
            ...(item.optionDescriptions === undefined ? [] : [item.optionDescriptions]),
          ]),
        ];
  const canonical = [
    "v1",
    place.kind,
    place.id,
    post.body,
    [...new Set(post.handles)].sort((a, b) => a - b),
    post.changeable,
    post.actions.map((action) => [action.key, action.label, action.style]),
    form,
    post.attachments,
  ];
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** The status line `update_thread` writes, or `null` without one: `status_line` on one line (blank clears it)
 * with the `status_source` and `status_version` it is ordered by; refused when one goes without the others. */
function statusLineWrite(request: ReturnType<typeof R.updateThread>): threads.StatusLineWrite | null {
  const { status_line: given, status_source: source, status_version: version } = request;
  if (given === null && source === null && version === null) return null;
  if (given === null || source === null || version === null) {
    throw invalidInput(
      "status_line goes with status_source and status_version: send all three, e.g. status_line \"Working\", status_source \"lane-1\", status_version 12",
    );
  }
  const line = given.replace(/\s+/g, " ").trim();
  if (line.length > STATUS_LINE_MAX) {
    throw invalidInput(`status_line is ${line.length} characters; shorten it to ${STATUS_LINE_MAX} or fewer`);
  }
  if (source.trim() === "" || source.length > STATUS_SOURCE_MAX) {
    throw invalidInput(`status_source names who writes the status line, in 1 to ${STATUS_SOURCE_MAX} characters, such as a lane key`);
  }
  return { line: line === "" ? null : line, source, version };
}

/** `question` on one line, refused when it does not go with `awaiting: true`, is blank, or
 * is longer than `QUESTION_MAX`. */
function awaitingQuestion(question: string, awaiting: boolean | undefined): string {
  if (awaiting !== true) {
    throw invalidInput("question names what a waiting thread waits on; send it with awaiting true");
  }
  const line = question.replace(/\s+/g, " ").trim();
  if (line === "") {
    throw invalidInput("question is blank; send the question the thread waits on, or leave question out");
  }
  if (line.length > QUESTION_MAX) {
    throw invalidInput(`question is ${line.length} characters; shorten it to ${QUESTION_MAX} or fewer, such as its first sentence`);
  }
  return line;
}

/** The person's messages the agent has not received yet, oldest first; `take` marks them received, only
 * those `ids` names when given. */
export function pendingChat(storage: Storage, take: boolean, ids: readonly number[] | null = null): B.ChatMessage[] {
  const now = storage.now();
  const only = ids === null ? null : ids.map(chatMessageId);
  return posts.pendingChatMessages(storage.db, take, now, only).map((m) => message(m, now));
}

/** The person's messages deleted since the agent last took the deletions, oldest first;
 * `take` marks them taken, only those `ids` names when given. */
export function deletedChat(storage: Storage, take: boolean, ids: readonly number[] | null = null): posts.ChatDeletion[] {
  const only = ids === null ? null : ids.map(chatMessageId);
  return posts.pendingChatDeletions(storage.db, take, storage.now(), only);
}

/** Posts the agent's reply and returns it with how its notification names where it is, or
 * `null` when that channel's notifications are off. With `effect_key` it returns the message the key
 * posted before as `replayed`, with no notice, when the content is the same. */
export function replyInChat(
  storage: Storage,
  request: ReturnType<typeof R.replyInChat>,
): { message: B.ChatMessage; notice: ChatNotice | null; replayed: boolean } {
  const place = placeOf(request.channel_id, request.thread_id);
  const key = request.effect_key === null ? null : effectKey(request.effect_key);
  if (key !== null && place === null) {
    throw invalidInput("a reply with effect_key must say where it goes: add thread_id, or channel_id for a channel");
  }
  const actions = chatActions(request.actions);
  const form = request.form === null ? null : chatForm(request.form);
  const attachments = attachmentIds(request.attachments);
  const body = bodyWithFiles(storage, request.body, attachments);
  const post: posts.AgentPost = {
    place,
    body,
    handles: request.handles.map(chatMessageId),
    actions,
    changeable: request.changeable,
    form,
    attachments,
  };
  const now = storage.now();
  if (key !== null && place !== null) {
    const keyed = posts.postKeyedAgentMessage(storage.db, { ...post, place }, { key, digest: effectDigest(place, post) }, now);
    if (keyed.replayed) return { message: message(keyed.message, now), notice: null, replayed: true };
    return { message: message(keyed.message, now), notice: noticeOf(storage, keyed.message), replayed: false };
  }
  const posted = posts.postAgentMessage(storage.db, post, now);
  return { message: message(posted, now), notice: noticeOf(storage, posted), replayed: false };
}

function noticeOf(storage: Storage, posted: ChatMessage): ChatNotice | null {
  return channels.chatNotice(storage.db, posted.channelId, posted.threadId);
}

/** Closes the actions of the agent's message, so people choose and answer its form no further, recording what
 * the agent decided itself when it names the action it chose or the answer it sent. */
export function closeChatActions(storage: Storage, request: ReturnType<typeof R.closeChatActions>): B.ChatMessage {
  const now = storage.now();
  const key = request.decided_key ?? null;
  const note = request.decided_note ?? null;
  const decided = key === null && note === null ? null : { key, note };
  return message(posts.closeChatActions(storage.db, chatMessageId(request.id), now, decided), now);
}

/** Sets or clears what the form on the agent's message tells people while it takes answers. */
export function setFormNotice(storage: Storage, request: ReturnType<typeof R.setFormNotice>): B.ChatMessage {
  return message(posts.setChatFormNotice(storage.db, chatMessageId(request.id), request.notice), storage.now());
}

/** Where the agent says it is writing: `channel_id` or `thread_id`, else the first channel. */
export function typingPlace(request: ReturnType<typeof R.setTyping>): B.ChatPlace {
  const place = placeOf(request.channel_id, request.thread_id);
  if (place === null) return { channel: FIRST_CHANNEL };
  return place.kind === "channel" ? { channel: place.id } : { thread: place.id };
}

export function ackChat(storage: Storage, request: ReturnType<typeof R.ackChat>): B.ChatMessage[] {
  const now = storage.now();
  return posts.ackChatMessages(storage.db, request.ids.map(chatMessageId), now).map((m) => message(m, now));
}

export function markChatHandled(storage: Storage, request: ReturnType<typeof R.markChatHandled>): B.ChatMessage {
  const now = storage.now();
  const handled = posts.markChatHandled(
    storage.db,
    {
      message: chatMessageId(request.id),
      reply: request.reply_id === null ? null : chatMessageId(request.reply_id),
      task: request.task_id === null ? null : taskId(request.task_id),
    },
    now,
  );
  return message(handled, now);
}

export function listChat(storage: Storage, request: ReturnType<typeof R.listChat>): B.ChatMessage[] {
  const limit = Math.min(request.limit ?? DEFAULT_LIST, CHAT_PAGE_LIMIT);
  const place = placeOf(request.channel_id, request.thread_id);
  const now = storage.now();
  const page = { place, before: request.before === null ? null : chatMessageId(request.before), limit };
  return listChatMessages(storage.db, page).map((m) => message(m, now));
}

export function searchChat(storage: Storage, request: ReturnType<typeof R.searchChat>): B.ChatSearchHit[] {
  const query = searchQuery(request.query);
  const place = placeOf(request.channel_id, request.thread_id);
  const limit = Math.min(Math.max(request.limit ?? DEFAULT_SEARCH, 1), SEARCH_LIMIT);
  const now = storage.now();
  return findMessages(storage.db, { query, place, limit }).map((hit) => searchHit(hit, now));
}

export function listChannels(storage: Storage): B.ChatChannel[] {
  return channels.listChatChannels(storage.db).map(channel);
}

export function createChannel(storage: Storage, request: ReturnType<typeof R.createChannel>): B.ChatChannel {
  const name = channelName(request.name);
  return channel(channels.createChatChannel(storage.db, name, storage.now()));
}

export function listThreads(storage: Storage, request: ReturnType<typeof R.listThreads>): B.ChatThread[] {
  const filter = threadFilter({ channelId: request.channel_id, taskId: request.task_id });
  return threads.listChatThreads(storage.db, filter).map(thread);
}

/** Opens the thread of a task in the first channel. The lead asks about a sticky note on the board with
 * `askStickyNote` instead, without a thread. */
export function createThread(storage: Storage, task: number, title: string): B.ChatThread {
  const created = threads.createChatThread(
    storage.db,
    { channel: FIRST_CHANNEL, title: threadTitle(title), task: taskId(task) },
    storage.now(),
  );
  return thread(created);
}

/** A thread that started waiting on the people's answer: how its notification names it
 * and the agent's latest message there. */
export type Awaiting = { notice: ChatNotice; latest: LatestMessage | null };

/** Edits the thread and returns it with what notifies of its waiting on the people's
 * answer: set when this edit started the wait and its channel's notifications are on; and whether it
 * changed the thread. A call that only sets the status line changes nothing else, and nothing when an equal
 * or newer status line is stored. */
export function updateThread(
  storage: Storage,
  request: ReturnType<typeof R.updateThread>,
): { thread: B.ChatThread; awaiting: Awaiting | null; changed: boolean } {
  const edit = threadEdit({
    title: request.title,
    status: request.status,
    taskId: request.task_id,
    unlinkTask: request.unlink_task,
  });
  const { awaiting } = request;
  const question = request.question === null ? undefined : awaitingQuestion(request.question, awaiting);
  const statusLine = statusLineWrite(request);
  const id = chatThreadId(request.id);
  const edits =
    request.title !== null ||
    request.status !== null ||
    request.task_id !== null ||
    request.unlink_task ||
    awaiting !== undefined ||
    question !== undefined;
  if (statusLine !== null && !edits) {
    const wrote = threads.setThreadStatusLine(storage.db, id, statusLine, storage.now());
    return { thread: thread(threads.findThread(storage.db, id)), awaiting: null, changed: wrote };
  }
  const waited = storage.db
    .query<{ waited: number }, [number]>("SELECT awaiting_at IS NOT NULL AS waited FROM chat_threads WHERE id = ?1")
    .get(id)?.waited === 1;
  const updated = threads.updateChatThread(
    storage.db,
    id,
    awaiting === undefined ? edit : { ...edit, awaiting, ...(question === undefined ? {} : { question }) },
    storage.now(),
  );
  // The status line goes after the other edits, so one they refuse leaves it as it was.
  if (statusLine !== null) threads.setThreadStatusLine(storage.db, id, statusLine, storage.now());
  const notice = awaiting === true && !waited ? channels.chatNotice(storage.db, updated.channelId, id) : null;
  return {
    thread: thread(statusLine === null ? updated : threads.findThread(storage.db, id)),
    awaiting: notice === null ? null : { notice, latest: channels.latestAgentMessage(storage.db, id) },
    changed: true,
  };
}
