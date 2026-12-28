/**
 * Which of the push notifications this device still shows are done with, so the platforms can take them out of the OS
 * tray: those of a chat place that was just read here, and those of decisions that are over. It imports nothing from
 * `@/platform`, which uses it.
 */
import type { ChatMessageId, ChatPlace } from "@/lib/bindings";

/**
 * A notification the OS still shows, as far as matching needs it: its tag and the keys it carried. The mobile app
 * carries `chat`, `channelId`, `threadId` and `tag` flat in `data`, ids as numbers on iOS and as strings in Android
 * extras; the service worker puts the ids in `data.chat` (see `vite-pwa.ts`), and older ones only `chat: true`.
 */
export interface DeliveredNotification {
  readonly tag?: string | null;
  readonly data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Picks, of the notifications the tray shows, those to take out of it. */
export type PickNotifications = <T extends DeliveredNotification>(shown: readonly T[]) => Promise<readonly T[]>;

/** The tags of notifications that may ask for a decision: a chat message, a waiting thread, a sticky note question. */
const decisionTag = /^(chat-\d+|thread-\d+-awaiting|sticky-\d+-asking)$/;

/** The most tags the server answers about at once (`POST /api/push/settled`). */
const maxSettledTags = 200;

/** The tag of `notification`; iOS carries it only in `data`. */
function notificationTag({ tag, data }: DeliveredNotification): string {
  return tag || (isRecord(data) && typeof data.tag === "string" ? data.tag : "");
}

/** Whether a carried thread id means "no thread", as a channel-level message carries it. */
function noThread(value: unknown): boolean {
  return value === undefined || value === null || value === "" || value === "null";
}

/**
 * Whether `notification` is a chat alert of `place` that reading it up to message `upTo` covers: its tag is
 * `chat-<message id>` with the id at most `upTo`, or `thread-<id>-awaiting` of the thread `place` is. A thread's
 * alerts carry its `threadId`; a channel's own alerts carry its `channelId` and no thread, so reading a channel leaves
 * the alerts of its threads alone. Anything else, such as a task's notification, does not match.
 */
export function readChatNotification(place: ChatPlace, upTo: ChatMessageId, notification: DeliveredNotification): boolean {
  const data = isRecord(notification.data) ? notification.data : {};
  const chat = data.chat;
  if (chat !== true && chat !== "true" && !isRecord(chat)) return false;
  const ids = isRecord(chat) ? chat : data;
  const tag = notificationTag(notification);

  if (place.thread !== undefined) {
    if (noThread(ids.threadId) || String(ids.threadId) !== String(place.thread)) return false;
    if (tag === `thread-${place.thread}-awaiting`) return true;
  } else if (noThread(ids.threadId) === false || String(ids.channelId) !== String(place.channel)) {
    return false;
  }
  const message = /^chat-(\d+)$/.exec(tag);
  return message !== null && Number(message[1]) <= upTo;
}

/** Picks the notifications that reading `place` up to message `upTo` covers (see `readChatNotification`). */
export function readChatNotifications(place: ChatPlace, upTo: ChatMessageId): PickNotifications {
  return async (shown) => shown.filter((notification) => readChatNotification(place, upTo, notification));
}

/**
 * Picks the notifications of decisions that are over: `settled` answers which of the shown decision tags are. It is
 * not asked while the tray shows none.
 */
export function settledNotifications(
  settled: (tags: readonly string[]) => Promise<readonly string[]>,
): PickNotifications {
  return async (shown) => {
    const tags = [...new Set(shown.map(notificationTag).filter((tag) => decisionTag.test(tag)))];
    if (tags.length === 0) return [];
    const over = new Set(await settled(tags.slice(0, maxSettledTags)));
    return shown.filter((notification) => over.has(notificationTag(notification)));
  };
}

/**
 * Closes the notifications the service worker shows that `pick` picks; the browser and the desktop app get Web Push.
 * Best effort: a page without a service worker or notifications has nothing to close, and a failure leaves the
 * notifications as they are without troubling the person.
 */
export async function closeShownNotifications(pick: PickNotifications): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const shown = (await registration?.getNotifications()) ?? [];
    for (const notification of await pick(shown)) notification.close();
  } catch {
    // Clearing the tray is a courtesy; what was read or decided is recorded on the server already.
  }
}
