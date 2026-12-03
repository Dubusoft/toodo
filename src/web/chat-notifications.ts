/**
 * Which of the push notifications this device still shows belong to a chat place that was just read here, so the
 * platforms can take them out of the OS tray. It imports nothing from `@/platform`, which uses it.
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
  const tag = notification.tag || (typeof data.tag === "string" ? data.tag : "");

  if (place.thread !== undefined) {
    if (noThread(ids.threadId) || String(ids.threadId) !== String(place.thread)) return false;
    if (tag === `thread-${place.thread}-awaiting`) return true;
  } else if (noThread(ids.threadId) === false || String(ids.channelId) !== String(place.channel)) {
    return false;
  }
  const message = /^chat-(\d+)$/.exec(tag);
  return message !== null && Number(message[1]) <= upTo;
}

/**
 * Closes the notifications the service worker shows that reading `place` up to `upTo` covers; the browser and the
 * desktop app get Web Push. Best effort: a page without a service worker or notifications has nothing to close, and
 * a failure leaves the notifications as they are without troubling the person.
 */
export async function closeReadChatNotifications(place: ChatPlace, upTo: ChatMessageId): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const shown = (await registration?.getNotifications()) ?? [];
    for (const notification of shown) {
      if (readChatNotification(place, upTo, notification)) notification.close();
    }
  } catch {
    // Clearing the tray is a courtesy; the read itself is already recorded.
  }
}
