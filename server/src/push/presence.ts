// Which devices the owner is using right now, so a chat notification waits on the other
// devices while one of them shows the web app (see `PushWorker`). Each open web app reports
// itself under a client id of its own: active while it is shown, focused, and in use, and
// again every `ACTIVE_WINDOW_MS` or so while it stays that way. A client that stops
// reporting counts as gone once its last report is older than that window, so a closed or
// crashed page holds nothing for long. Kept in memory: after a restart no device counts as
// active, and every device gets its notifications until the apps report again.
//
// An active client also tells which chat channel or thread it shows, if any: its device gets
// no notification of a message there, which the owner is reading already.

import type { DeviceId } from "../domain/device.ts";
import type { ChatTarget } from "./alerts.ts";

/** How long a client's report of being active lasts, in milliseconds; the web app reports
 * more often than this while it stays active. */
export const ACTIVE_WINDOW_MS = 75_000;

/** How many clients are remembered; the one that reported longest ago is forgotten first. */
export const MAX_CLIENTS = 64;

/** The latest report of an active client: its device (`null` for a browser signed in
 * without one), the chat it shows (`null`: none), and when it came, in milliseconds. */
type Report = { readonly device: DeviceId | null; readonly chat: ChatTarget | null; readonly at: number };

export class Presence {
  /** Active clients by id, the one that reported longest ago first. */
  readonly #active = new Map<string, Report>();

  /** Records that `client`, on `device`, is active or not at `at` (milliseconds), showing
   * `chat` (`null`: no chat). */
  report(client: string, device: DeviceId | null, active: boolean, at: number, chat: ChatTarget | null = null): void {
    this.#active.delete(client);
    if (active) {
      this.#active.set(client, { device, chat, at });
      for (const oldest of this.#active.keys()) {
        if (this.#active.size <= MAX_CLIENTS) break;
        this.#active.delete(oldest);
      }
    }
  }

  /** Whether a client on a device other than `device` was active at `at`. A browser signed
   * in without a device counts as another device for every device. */
  activeElsewhere(device: DeviceId, at: number): boolean {
    return this.quietAt(device, at) !== null;
  }

  /** Whether a client on `device` was active at `at` showing exactly `chat`: the same channel
   * and the same thread, or the channel itself when `chat` has no thread. A browser signed in
   * without a device shows nothing to any device. */
  viewing(device: DeviceId, chat: ChatTarget, at: number): boolean {
    for (const report of this.#active.values()) {
      if (
        report.device === device &&
        report.at + ACTIVE_WINDOW_MS > at &&
        report.chat?.channelId === chat.channelId &&
        report.chat.threadId === chat.threadId
      ) {
        return true;
      }
    }
    return false;
  }

  /** When the clients active elsewhere at `at` will have gone quiet unless they report
   * again, in milliseconds; `null` when none is active elsewhere. */
  quietAt(device: DeviceId, at: number): number | null {
    let latest: number | null = null;
    for (const [client, report] of this.#active) {
      const until = report.at + ACTIVE_WINDOW_MS;
      if (until <= at) {
        this.#active.delete(client);
      } else if (report.device !== device && (latest === null || until > latest)) {
        latest = until;
      }
    }
    return latest;
  }
}
