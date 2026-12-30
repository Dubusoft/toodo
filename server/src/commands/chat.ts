// Commands for the chat with the agent connected over MCP: the app keeps its channels and
// threads, reads the latest messages of one, marks them read, and sends a person's
// messages.

import type * as B from "../../../src/lib/api.ts";
import { type ChatAttachmentId, FIRST_CHANNEL, chatChannelId, chatMessageId } from "../domain/chat.ts";
import { taskId } from "../domain/model.ts";
import { trim } from "../domain/rust.ts";
import { chatAttachment } from "../storage/chat-attachments.ts";
import * as channels from "../storage/chat-channels.ts";
import { findMessage, listChatMessages } from "../storage/chat-messages.ts";
import { messagePlace } from "../storage/chat-places.ts";
import * as chatSearch from "../storage/chat-search.ts";
import * as threads from "../storage/chat-threads.ts";
import * as posts from "../storage/chat.ts";
import { StorageError } from "../storage/errors.ts";
import type { Storage } from "../storage/storage.ts";
import {
  SEARCH_LIMIT,
  attachmentIds,
  channel,
  channelEdit,
  channelName,
  channelOrder,
  chatBody,
  clientId,
  formAnswers,
  message,
  place,
  searchHit,
  searchQuery,
  thread,
  threadFilter,
  threadTitle,
} from "./chat-types.ts";
import { command, invalidInput } from "./errors.ts";
import type { Args, Command, Reply } from "./types.ts";

/** How many messages the app loads at a time. */
export const PAGE = 50;

/** How long the agent counts as writing after it says so, in seconds, unless it says so
 * again or posts. */
export const TYPING_FOR = 30;

/** How long what the agent is doing counts after Dori's supervisor says it, in seconds, unless it says again; the
 * supervisor says it again while the agent works, so a supervisor that stopped saying leaves no stale line. */
export const ACTIVITY_FOR = 90;

/** The key of `at` among the places the agent writes in. */
function placeKey(at: B.ChatPlace): string {
  return at.thread !== undefined ? `thread/${at.thread}` : `channel/${at.channel}`;
}

/** What the server keeps about the chat besides its messages: how the app shows the agent,
 * until when the agent said it is writing in each place, and what it is doing, the same in every place. */
export class ChatState {
  readonly agent: B.ChatAgent;
  readonly #typingUntil = new Map<string, number>();
  #activity: { activity: B.ChatActivity; until: number } | null = null;

  constructor(agent: B.ChatAgent) {
    this.agent = agent;
  }

  /** Records whether the agent is writing in `at`, as of `now`, and returns until when. */
  setTyping(at: B.ChatPlace, typing: boolean, now: number): number | null {
    if (!typing) {
      this.#typingUntil.delete(placeKey(at));
      return null;
    }
    const until = now + TYPING_FOR;
    this.#typingUntil.set(placeKey(at), until);
    return until;
  }

  typingUntil(at: B.ChatPlace, now: number): number | null {
    const until = this.#typingUntil.get(placeKey(at));
    return until !== undefined && until > now ? until : null;
  }

  /** Records what the agent is doing as of `now`, for `ACTIVITY_FOR` seconds; `null` when it stopped. */
  setActivity(activity: B.ChatActivity | null, now: number): void {
    this.#activity = activity === null ? null : { activity, until: now + ACTIVITY_FOR };
  }

  /** What the agent is doing as of `now`; `null` when it stopped or nobody said so lately. */
  activity(now: number): B.ChatActivity | null {
    const kept = this.#activity;
    return kept !== null && kept.until > now ? kept.activity : null;
  }
}

/** The latest messages of `place` before `before` (the latest of all without it), and what
 * the agent is doing. */
export const listChat: (storage: Storage, chat: ChatState, ...args: Args<"listChat">) => Reply<"listChat"> = command(
  (storage, chat, at, before) => {
    const now = storage.now();
    // One more than a page tells whether earlier messages remain.
    const messages = listChatMessages(storage.db, {
      place: place(at),
      before: before === null ? null : chatMessageId(before),
      limit: PAGE + 1,
    });
    const hasEarlier = messages.length > PAGE;
    if (hasEarlier) messages.shift();
    return {
      agent: chat.agent,
      messages: messages.map((m) => message(m, now)),
      hasEarlier,
      typingUntil: chat.typingUntil(at, now),
      activity: chat.activity(now),
    };
  },
);

/** The message `id`, with the channel and thread it was written in; a missing one fails
 * with `chatMessageNotFound`. */
export const getChatMessage: Command<"getChatMessage"> = command((storage, id) => {
  const messageId = chatMessageId(id);
  const found = findMessage(storage.db, messageId);
  if (found === null) throw new StorageError({ kind: "chat_message_not_found", message: messageId });
  return message(found, storage.now());
});

/** The body of a message sent with `attachments`: `body` as given, or the names of the files
 * when it is blank, so a message of files alone reads (and is found) by them. */
export function bodyWithFiles(storage: Storage, body: string, attachments: readonly ChatAttachmentId[]): string {
  if (trim(body) !== "" || attachments.length === 0) return chatBody(body);
  const names = attachments.map((id) => {
    const stored = chatAttachment(storage.db, id);
    if (stored === null) throw new StorageError({ kind: "chat_attachment_not_found", attachment: id });
    return stored.attachment.name;
  });
  return chatBody(names.join(", "));
}

/** Sends a person's message to the agent in `place`, a channel or an open thread, with the
 * files uploaded for it (`POST /api/chat/attachments`); `body` may be blank when there are
 * files. `clientId` names it, so sending it again after a lost answer stores it once.
 * `replyTo` names the message in the same place it replies to; one deleted by now is no
 * reason to refuse the reply. */
export const sendChatMessage: Command<"sendChatMessage"> = command((storage, at, body, client, files, replyTo) => {
  const id = clientId(client);
  const attachments = attachmentIds(files);
  const text = bodyWithFiles(storage, body, attachments);
  const to = place(at);
  const original = replyTo === null ? null : findMessage(storage.db, chatMessageId(replyTo));
  if (original !== null) {
    const where = messagePlace(original);
    if (where.kind !== to.kind || where.id !== to.id) {
      throw invalidInput(`message ${original.id} is in ${where.kind} ${where.id}; a reply goes where the message it replies to is`);
    }
  }
  const sent = posts.postUserMessage(
    storage.db,
    { place: to, body: text, clientId: id, attachments, replyTo: replyTo === null ? null : chatMessageId(replyTo) },
    storage.now(),
  );
  return message(sent, storage.now());
});

/** Chooses the action `key` on the agent's message `messageId`: the agent gets the choice as
 * a person's message with the action's label. A message takes one choice. `clientId` names
 * the click, so sending it again stores it once. Returns the person's message. */
export const chooseChatAction: Command<"chooseChatAction"> = command((storage, messageId, key, client) => {
  const id = clientId(client);
  const { choice } = posts.chooseChatAction(
    storage.db,
    { message: chatMessageId(messageId), key, clientId: id },
    storage.now(),
  );
  return message(choice, storage.now());
});

/** Saves `answers` as the draft of the form on the agent's message `messageId`, replacing the earlier draft,
 * so every device reopens the form with them. Fails once the agent closed the message's actions. Returns the
 * agent's message. */
export const saveChatFormDraft: Command<"saveChatFormDraft"> = command((storage, messageId, answers) => {
  const saved = posts.saveChatFormDraft(storage.db, chatMessageId(messageId), formAnswers(answers), storage.now());
  return message(saved, storage.now());
});

/** Submits `answers`, one for every item, to the form on the agent's message `messageId`: the agent gets them
 * as a person's message with `formOf`. A new submission replaces the earlier one until the agent closes the
 * message's actions. `clientId` names the submission, so sending it again stores it once. `note` is what the
 * person adds to the whole submission, or `null` for nothing. Returns the person's message. */
export const submitChatForm: Command<"submitChatForm"> = command((storage, messageId, answers, client, note) => {
  const id = clientId(client);
  const { answer } = posts.submitChatForm(
    storage.db,
    { message: chatMessageId(messageId), answers: formAnswers(answers), clientId: id, note },
    storage.now(),
  );
  return message(answer, storage.now());
});

/** Closes the form on the agent's message `messageId` without answering it: the agent gets a person's message with
 * `formOf` and no answers, and the message's actions close, so the form takes no further answers. `clientId` names
 * the closing, so sending it again stores it once. Returns the person's message. */
export const dismissChatForm: Command<"dismissChatForm"> = command((storage, messageId, client) => {
  const { answer } = posts.dismissChatForm(
    storage.db,
    { message: chatMessageId(messageId), clientId: clientId(client) },
    storage.now(),
  );
  return message(answer, storage.now());
});

/** Deletes a person's own message for good with its attachments; the agent learns of it
 * from `take_deleted_chat`. Returns the keys of the deleted attachments' bytes, which the
 * caller removes. */
export const deleteChatMessage: (storage: Storage, ...args: Args<"deleteChatMessage">) => string[] = command(
  (storage, id) => posts.deleteUserMessage(storage.db, chatMessageId(id), storage.now()),
);

/** The messages matching `query` (every word, as a case-insensitive substring), best match
 * first; `place` keeps to a channel with its threads, or one thread. */
export const searchChat: Command<"searchChat"> = command((storage, query, at) => {
  const hits = chatSearch.searchChat(storage.db, {
    query: searchQuery(query),
    place: at === null ? null : place(at),
    limit: SEARCH_LIMIT,
  });
  const now = storage.now();
  return hits.map((hit) => searchHit(hit, now));
});

/** Records that people read `place` up to message `upTo`, which clears its unread count. */
export const markChatRead: Command<"markChatRead"> = command((storage, at, upTo) => {
  channels.markChatRead(storage.db, place(at), chatMessageId(upTo));
  return null;
});

/** Every channel, in the order people set, with its unread count. */
export const listChatChannels: Command<"listChatChannels"> = command((storage) =>
  channels.listChatChannels(storage.db).map(channel));

/** Makes a channel; its name is shown after `#`, which it may start with. */
export const createChatChannel: Command<"createChatChannel"> = command((storage, name) =>
  channel(channels.createChatChannel(storage.db, channelName(name), storage.now())));

/** Renames a channel or turns its notifications on or off. */
export const updateChatChannel: Command<"updateChatChannel"> = command((storage, id, edit) =>
  channel(channels.updateChatChannel(storage.db, chatChannelId(id), channelEdit(edit))));

/** Puts the channels in the order `ids` names; a channel it leaves out keeps its place after
 * them. Returns every channel in the new order. */
export const reorderChatChannels: Command<"reorderChatChannels"> = command((storage, ids) =>
  channels.reorderChatChannels(storage.db, channelOrder(ids)).map(channel));

/** Deletes a channel other than the default room with its threads and messages. Returns the
 * keys of the deleted attachments' bytes, which the caller removes. */
export const deleteChatChannel: (storage: Storage, ...args: Args<"deleteChatChannel">) => string[] = command(
  (storage, id) => channels.deleteChatChannel(storage.db, chatChannelId(id)),
);

/** The threads `filter` selects, the latest active first. */
export const listChatThreads: Command<"listChatThreads"> = command((storage, filter) =>
  threads.listChatThreads(storage.db, threadFilter(filter)).map(thread));

/** Opens the thread of a task that has none yet, in the default room. */
export const createChatThread: Command<"createChatThread"> = command((storage, created) =>
  thread(threads.createChatThread(
    storage.db,
    { channel: FIRST_CHANNEL, title: threadTitle(created.title), task: taskId(created.taskId) },
    storage.now(),
  )));
