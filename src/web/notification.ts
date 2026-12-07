/** Browser notifications for the alerts the page shows. */
import { pageShows, type PushSettings } from "@/web/push";

export async function isPermissionGranted(): Promise<boolean> {
  return "Notification" in window && Notification.permission === "granted";
}

export async function requestPermission(): Promise<NotificationPermission> {
  return "Notification" in window ? Notification.requestPermission() : "denied";
}

/**
 * Shows a notification when this device shows the alert from the page (see `pageShows`): never
 * while notifications are off for this device, and not when the server pushes the same alert to
 * it, which would then show twice. `pushedAs` is the setting under which the server pushes it,
 * null or absent for an alert it never pushes.
 */
export function sendNotification(options: { title: string; body?: string; pushedAs?: keyof PushSettings | null }): void {
  if (!pageShows(options.pushedAs ?? null)) {
    return;
  }
  new Notification(options.title, { body: options.body });
}
