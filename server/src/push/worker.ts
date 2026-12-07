// The change worker: turns announced changes into notifications, and holds chat
// notifications for the owner's other devices while one is in use.

import type { Database } from "bun:sqlite";

import { type ChatPlace, chatChannelId, chatMessageId, chatThreadId } from "../domain/chat.ts";
import type { DeviceId } from "../domain/device.ts";
import type { PushKind, PushTarget } from "../domain/push.ts";
import { isChatRead } from "../storage/chat-channels.ts";
import { type Alert, type ChatTarget, type WatchedTask, Watch } from "./alerts.ts";
import { deliver } from "./deliver.ts";
import { Presence } from "./presence.ts";
import type { Push } from "./push.ts";
import { errorMessage } from "./transport.ts";

/** How long a notification of `kind` waits for a device while the owner uses another
 * one, in milliseconds; `null` for one that never waits. A chat message that waits on the
 * people waits less than another one; a task's notification, which has nothing to read,
 * and the test notification never wait. */
export function holdFor(kind: PushKind | null): number | null {
  switch (kind) {
    case "agent_message":
      return 3 * 60_000;
    case "important_message":
    case "awaiting_answer":
      return 60_000;
    case "completion":
    case "task_started":
    case "task_finished":
    case null:
      return null;
  }
}

/** A change the worker turns into notifications. */
type Change =
  | { readonly kind: "tasks" }
  /** The tasks changed through the app; the baseline moves without notifications. */
  | { readonly kind: "tasks_seen" }
  /** A notification to send as it is, such as the agent's chat message. */
  | { readonly kind: "alert"; readonly alert: Alert }
  /** Notifications that waited on `device` and are due there now. */
  | { readonly kind: "release"; readonly device: DeviceId; readonly alerts: readonly Alert[] };

/** A notification waiting on a device, and when it goes out regardless, in milliseconds. */
type Held = { readonly alert: Alert; readonly until: number };

export type PushWorkerOptions = {
  readonly presence?: Presence;
  /** The current time in milliseconds. */
  readonly now?: () => number;
};

/** Turns announced changes into notifications, one batch at a time. */
export class PushWorker {
  /** Which devices the owner is using, which holds chat notifications for the others. */
  readonly presence: Presence;
  readonly #db: Database;
  readonly #push: Push;
  readonly #listTasks: () => Iterable<WatchedTask>;
  readonly #now: () => number;
  readonly #watch = new Watch();
  readonly #held = new Map<DeviceId, Held[]>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #pending: Change[] = [];
  #running: Promise<void> | null = null;

  /** Starts watching: the tasks `listTasks` returns now are the baseline. */
  constructor(db: Database, push: Push, listTasks: () => Iterable<WatchedTask>, options: PushWorkerOptions = {}) {
    this.#db = db;
    this.#push = push;
    this.#listTasks = listTasks;
    this.presence = options.presence ?? new Presence();
    this.#now = options.now ?? Date.now;
    this.#watchTasks();
  }

  tasksChanged(): void {
    this.#changed({ kind: "tasks" });
  }

  tasksSeen(): void {
    this.#changed({ kind: "tasks_seen" });
  }

  alert(alert: Alert): void {
    this.#changed({ kind: "alert", alert });
  }

  /** Records that `client` of `device` (`null`: a browser signed in without one) is
   * active or not, showing `chat` (`null`: no chat), and sends what that makes due. */
  activity(client: string, device: DeviceId | null, active: boolean, chat: ChatTarget | null = null): void {
    this.presence.report(client, device, active, this.#now(), chat);
    this.release();
  }

  /** Sends the held notifications that are due: those of a device no other one is active
   * beside, and those whose time is up. A message people read meanwhile is dropped. */
  release(): void {
    this.#release(false);
  }

  /** Resolves once every change announced so far is delivered. */
  async idle(): Promise<void> {
    while (this.#running !== null) await this.#running;
  }

  /** Sends every held notification still unread, then resolves once everything announced
   * is delivered; the server is stopping. */
  async close(): Promise<void> {
    this.#release(true);
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.idle();
  }

  #changed(change: Change): void {
    this.#pending.push(change);
    if (this.#running === null) {
      this.#running = this.#drain().finally(() => {
        this.#running = null;
      });
    }
  }

  // The changes announced while the last ones were delivered are read once. A batch
  // notifies when any of its changes did not come from the app, so an agent's change is
  // never folded into the baseline unannounced. A batch without a task change reads no
  // tasks: a change it saw would be one whose announcement is still on its way, and
  // reading it here would fold it into the baseline before the batch that notifies.
  async #drain(): Promise<void> {
    while (this.#pending.length > 0) {
      const batch = this.#pending;
      this.#pending = [];
      let notify = false;
      let watch = false;
      const sent: Alert[] = [];
      const released: Extract<Change, { kind: "release" }>[] = [];
      for (const change of batch) {
        if (change.kind === "tasks") notify = watch = true;
        else if (change.kind === "tasks_seen") watch = true;
        else if (change.kind === "alert") sent.push(change.alert);
        else if (change.kind === "release") released.push(change);
      }
      const alerts = watch ? this.#watchTasks() : [];
      await deliver(this.#db, this.#push, [...(notify ? alerts : []), ...sent], {
        hold: (target, alert) => this.#hold(target, alert),
      });
      // Each device's released notifications go out beside the others', so one slow push
      // service holds up no other device.
      await Promise.all(
        released.map((release) => deliver(this.#db, this.#push, release.alerts, { device: release.device })),
      );
    }
  }

  /** Drops a chat `alert` for `target` while a client of that device shows its channel or
   * thread, and holds it while a client on another device is active. A held notification
   * with the same tag is replaced, as the device would replace it. */
  #hold(target: PushTarget, alert: Alert): boolean {
    const now = this.#now();
    if (alert.chat !== null && this.presence.viewing(target.device, alert.chat, now)) return true;
    const wait = holdFor(alert.kind);
    if (wait === null) return false;
    if (!this.presence.activeElsewhere(target.device, now)) return false;
    const held = (this.#held.get(target.device) ?? []).filter((waiting) => waiting.alert.tag !== alert.tag);
    held.push({ alert, until: now + wait });
    this.#held.set(target.device, held);
    this.#schedule();
    return true;
  }

  #release(all: boolean): void {
    const now = this.#now();
    for (const [device, held] of this.#held) {
      const free = all || !this.presence.activeElsewhere(device, now);
      const due = held.filter((waiting) => free || waiting.until <= now);
      if (due.length === 0) continue;
      const kept = held.filter((waiting) => !due.includes(waiting));
      if (kept.length === 0) this.#held.delete(device);
      else this.#held.set(device, kept);
      const alerts = due.map((waiting) => waiting.alert).filter((alert) => !this.#read(alert));
      if (alerts.length > 0) this.#changed({ kind: "release", device, alerts });
    }
    this.#schedule();
  }

  /** Whether people read the chat message `alert` tells of; a notification that cannot
   * tell is sent. */
  #read(alert: Alert): boolean {
    if (alert.message === null || alert.chat === null) return false;
    const place: ChatPlace =
      alert.chat.threadId === null
        ? { kind: "channel", id: chatChannelId(alert.chat.channelId) }
        : { kind: "thread", id: chatThreadId(alert.chat.threadId) };
    try {
      return isChatRead(this.#db, place, chatMessageId(alert.message));
    } catch (error) {
      console.error(`toodo-server: cannot read whether a held notification was read: ${errorMessage(error)}`);
      return false;
    }
  }

  /** Wakes up when the next held notification's time is up or the clients holding one go
   * quiet, whichever comes first. */
  #schedule(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const now = this.#now();
    let next: number | null = null;
    for (const [device, held] of this.#held) {
      for (const waiting of held) next = next === null ? waiting.until : Math.min(next, waiting.until);
      const quiet = this.presence.quietAt(device, now);
      if (quiet !== null) next = next === null ? quiet : Math.min(next, quiet);
    }
    if (next === null) return;
    this.#timer = setTimeout(() => this.release(), Math.max(0, next - now));
    this.#timer.unref();
  }

  #watchTasks(): Alert[] {
    try {
      return this.#watch.tasks(this.#listTasks());
    } catch (error) {
      console.error(`toodo-server: cannot read tasks for notifications: ${errorMessage(error)}`);
      return [];
    }
  }
}
