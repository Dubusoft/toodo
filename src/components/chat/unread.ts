import type { ChatChannel, ChatPlace } from "@/lib/bindings";

/** The unread messages a chat list section lists and the places they are in. */
export type SectionUnread = { count: number; places: readonly ChatPlace[] };

/**
 * The unread messages the chat lists, which the floating button shows: every channel's. The chat lists no threads,
 * so theirs are left out; a thread waiting on an answer shows as a decision instead. Reading a channel clears its
 * share.
 */
export function totalUnread(channels: readonly ChatChannel[]): number {
  return channels.reduce((total, channel) => total + channel.unread, 0);
}
