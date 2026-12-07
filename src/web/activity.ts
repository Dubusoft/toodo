/**
 * Tells the server whether the owner is using Toodo in this page: shown, focused, and touched
 * within `idleMs`. While a page of one device is in use, the server holds chat notifications
 * for the owner's other devices and sends them once it is not, or after a while if the
 * message is still unread (see `server/src/push/presence.ts`). An active page reports again
 * every `reportMs`, so a page that closes without saying so stops counting soon. It also tells
 * which chat channel or thread it shows (see `showChat`): while it is in use, the server sends
 * this device no notification of a message there, which the owner is reading already.
 */
import { randomId } from "@/lib/random-id";
import { apiRequest, isSignedIn } from "@/web/session";

/** How long after the last input the page still counts as in use. */
const idleMs = 3 * 60_000;

/** How often an active page reports that it still is; under the server's `ACTIVE_WINDOW_MS`. */
const reportMs = 30_000;

/** The input that counts as using the page. */
const inputEvents = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

/** This page's id on the server. */
const client = randomId();

/** A chat channel and thread (`null`: the channel itself) a page shows. */
export type ShownChat = { readonly channel: number; readonly thread: number | null };

let lastInput = Date.now();
/** The chat this page shows; `null` when it shows none. */
let shown: ShownChat | null = null;
/** What the server last heard from this page; `null` before the first report or after a failed one. */
let reported: boolean | null = null;

function inUse(): boolean {
  return document.visibilityState === "visible" && document.hasFocus() && Date.now() - lastInput < idleMs;
}

/** Reports a change, and that an active page still is. */
function report(): void {
  if (!isSignedIn()) return;
  const active = inUse();
  if (active === reported && !active) return;
  reported = active;
  apiRequest("/api/push/activity", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(shown === null ? { client, active } : { client, active, place: shown }),
    // A page that is being hidden or closed still gets its last report out.
    keepalive: true,
  }).catch(() => {
    // The server did not hear it (unreachable, or from before this report): the next
    // change or `reportMs` tick sends it again.
    reported = null;
  });
}

function onInput(): void {
  lastInput = Date.now();
  if (reported !== true) report();
}

/** Sets the chat this page shows (`null`: none), and tells the server at once when it changed. */
export function showChat(place: ShownChat | null): void {
  if (place?.channel === shown?.channel && place?.thread === shown?.thread) return;
  shown = place;
  report();
}

/** Starts reporting this page's use to the server. */
export function watchActivity(): void {
  document.addEventListener("visibilitychange", report);
  addEventListener("focus", report);
  addEventListener("blur", report);
  addEventListener("pagehide", report);
  for (const name of inputEvents) addEventListener(name, onInput, { capture: true, passive: true });
  setInterval(report, reportMs);
  report();
}
