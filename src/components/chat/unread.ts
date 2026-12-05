import type { ChatChannel, ChatPlace, ChatThread } from "@/lib/bindings";
import type { TaskChats } from "@/lib/task-chats";

/** The unread messages of a thread. */
export function threadUnread(thread: ChatThread | null): number {
  return thread === null ? 0 : thread.unread;
}

/** The unread messages a chat list section lists and the places they are in. */
export type SectionUnread = { count: number; places: readonly ChatPlace[] };

/** The unread messages of `threads` and the threads they are in. */
export function threadsUnread(threads: readonly (ChatThread | null)[]): SectionUnread {
  const unread = threads.filter((thread): thread is ChatThread => threadUnread(thread) > 0);
  return {
    count: unread.reduce((total, thread) => total + thread.unread, 0),
    places: unread.map((thread) => ({ thread: thread.id })),
  };
}

/**
 * The unread messages the chat lists, which the floating button shows: every channel's, and
 * those of the threads of the tasks it lists. Reading each listed place clears its share.
 */
export function totalUnread(channels: readonly ChatChannel[], tasks: TaskChats): number {
  const threads = [...tasks.needsAnswer, ...tasks.inProgress].map((chat) => threadUnread(chat.thread));
  return [...channels.map((channel) => channel.unread), ...threads].reduce((total, count) => total + count, 0);
}
