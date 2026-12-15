// The agent's side of the chat: it takes people's messages, acknowledges them, replies, and
// marks them handled, each step a receipt the app shows on the message; it offers actions
// people choose among and attaches files; it keeps channels and the threads under them,
// which may follow a task; and it searches earlier messages.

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
import { FIRST_CHANNEL, chatMessageId, chatThreadId, type LatestMessage } from "../../domain/chat.ts";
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

export function pendingChat(storage: Storage, take: boolean): B.ChatMessage[] {
  const now = storage.now();
  return posts.pendingChatMessages(storage.db, take, now).map((m) => message(m, now));
}

/** The person's messages deleted since the agent last took the deletions, oldest first;
 * `take` marks them taken. */
export function deletedChat(storage: Storage, take: boolean): posts.ChatDeletion[] {
  return posts.pendingChatDeletions(storage.db, take, storage.now());
}

/** Posts the agent's reply and returns it with how its notification names where it is, or
 * `null` when that channel's notifications are off. */
export function replyInChat(
  storage: Storage,
  request: ReturnType<typeof R.replyInChat>,
): { message: B.ChatMessage; notice: ChatNotice | null } {
  const place = placeOf(request.channel_id, request.thread_id);
  const actions = chatActions(request.actions);
  const form = request.form === null ? null : chatForm(request.form);
  const attachments = attachmentIds(request.attachments);
  const body = bodyWithFiles(storage, request.body, attachments);
  const now = storage.now();
  const posted = posts.postAgentMessage(
    storage.db,
    {
      place,
      body,
      handles: request.handles.map(chatMessageId),
      actions,
      changeable: request.changeable,
      form,
      attachments,
    },
    now,
  );
  const notice = channels.chatNotice(storage.db, posted.channelId, posted.threadId);
  return { message: message(posted, now), notice };
}

/** Closes the actions of the agent's message, so people choose and answer its form no further. */
export function closeChatActions(storage: Storage, request: ReturnType<typeof R.closeChatActions>): B.ChatMessage {
  const now = storage.now();
  return message(posts.closeChatActions(storage.db, chatMessageId(request.id), now), now);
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

/** Opens the thread of a task in the first channel. A thread about a sticky note is opened
 * by `askAboutStickyNote` instead. */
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
 * answer: set when this edit started the wait and its channel's notifications are on. */
export function updateThread(
  storage: Storage,
  request: ReturnType<typeof R.updateThread>,
): { thread: B.ChatThread; awaiting: Awaiting | null } {
  const edit = threadEdit({
    title: request.title,
    status: request.status,
    taskId: request.task_id,
    unlinkTask: request.unlink_task,
  });
  const { awaiting } = request;
  const question = request.question === null ? undefined : awaitingQuestion(request.question, awaiting);
  const id = chatThreadId(request.id);
  const waited = storage.db
    .query<{ waited: number }, [number]>("SELECT awaiting_at IS NOT NULL AS waited FROM chat_threads WHERE id = ?1")
    .get(id)?.waited === 1;
  const updated = threads.updateChatThread(
    storage.db,
    id,
    awaiting === undefined ? edit : { ...edit, awaiting, ...(question === undefined ? {} : { question }) },
    storage.now(),
  );
  const notice = awaiting === true && !waited ? channels.chatNotice(storage.db, updated.channelId, id) : null;
  return {
    thread: thread(updated),
    awaiting: notice === null ? null : { notice, latest: channels.latestAgentMessage(storage.db, id) },
  };
}
