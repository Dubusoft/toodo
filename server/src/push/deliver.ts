// Delivering alerts to the push targets of every device, side by side within a deadline,
// recording each target's outcome, and the test notification.

import type { Database } from "bun:sqlite";

import type { DeviceId } from "../domain/device.ts";
import { type PushTarget, allows } from "../domain/push.ts";
import { latestSettled } from "../storage/decision-alerts.ts";
import { StorageError } from "../storage/errors.ts";
import {
  activePushTargets,
  clearNativePushFailure,
  clearPushFailure,
  deleteNativeHandle,
  deletePushEndpoint,
  pushTarget,
  recordNativePushFailure,
  recordPushFailure,
} from "../storage/push.ts";
import { type Alert, type Signal, testAlert } from "./alerts.ts";
import type { Push } from "./push.ts";
import { type SendError, describeSendError, errorMessage, isTransient } from "./transport.ts";

/** How many subscriptions get their messages at the same time. */
const CONCURRENT_DELIVERIES = 8;

/** How many settled tags an alert to an iOS app carries: enough for the decisions that end between two
 * notifications, and few enough to leave the text its room in the envelope. */
const SETTLED_TAGS = 20;

/** Keeps the outcome of the latest message to `target`: a failure is shown to the device
 * until a message reaches it again. */
function recordOutcome(db: Database, target: PushTarget, error: SendError | null, at: number): void {
  try {
    if (error === null) {
      if (target.lastFailure === null) return;
      if (target.kind === "web") clearPushFailure(db, target.endpoint);
      else clearNativePushFailure(db, target.handle);
    } else if (target.kind === "web") {
      recordPushFailure(db, { endpoint: target.endpoint, message: describeSendError(error) }, at);
    } else {
      recordNativePushFailure(db, target.handle, describeSendError(error), at);
    }
  } catch (failure) {
    console.error(`toodo-server: cannot record a push delivery outcome: ${errorMessage(failure)}`);
  }
}

/** Forgets `target`, which its push service or the gateway reported gone. */
function dropGone(db: Database, target: PushTarget): void {
  if (target.kind === "web") deletePushEndpoint(db, target.endpoint);
  else deleteNativeHandle(db, target.handle);
}

/** Whether `target` is an iOS app, which clears finished decisions by the tags its next alert carries. */
function takesSettled(target: PushTarget): boolean {
  return target.kind === "native" && target.platform === "apns";
}

/** The tags of the decisions settled last; none when they cannot be read, so the alerts still go out. */
function readSettled(db: Database): string[] {
  try {
    return latestSettled(db, SETTLED_TAGS);
  } catch (error) {
    console.error(`toodo-server: cannot read the settled decision notifications: ${errorMessage(error)}`);
    return [];
  }
}

/** What one target's messages of a change came to. */
type Delivery = {
  readonly target: PushTarget;
  sent: number;
  /** The outcome of its latest message (`null`: delivered); `undefined` when none was
   * sent or it is gone. */
  latest: SendError | null | undefined;
  gone: boolean;
};

/** Which targets get alerts, and which of them wait. */
export type DeliverOptions = {
  /** Only this device's target gets them. */
  readonly device?: DeviceId;
  /** Takes an alert `target` would get now, to send it later or not at all; `true` when it did. */
  readonly hold?: (target: PushTarget, alert: Alert) => boolean;
};

/** Sends the alerts `target` allows and `hold` does not take, and the clear signals when it
 * handles them, one after another, within the deadline. Alerts to an iOS app carry `settled`. */
async function deliverTo(
  push: Push,
  target: PushTarget,
  signals: readonly Signal[],
  settled: readonly string[],
  hold: DeliverOptions["hold"],
): Promise<Delivery> {
  const delivery: Delivery = { target, sent: 0, latest: undefined, gone: false };
  const deadline = new AbortController();
  const sending = (async () => {
    for (const signal of signals) {
      let sent = signal;
      if (signal.kind === "clear") {
        if (target.kind === "web" || !target.clears) continue;
      } else {
        if (signal.kind !== null && !allows(target.settings, signal.kind)) continue;
        if (hold?.(target, signal) === true) continue;
        if (takesSettled(target)) sent = { ...signal, settled };
      }
      const error = await push.sendWithRetry(target, sent, deadline.signal);
      if (deadline.signal.aborted) return;
      if (error === null) {
        delivery.sent += 1;
        delivery.latest = null;
      } else if (error.kind === "gone") {
        delivery.gone = true;
        delivery.latest = undefined;
        return;
      } else {
        console.error(`toodo-server: push to device ${target.device} failed: ${describeSendError(error)}`);
        delivery.latest = error;
        if (isTransient(error)) return;
      }
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    sending.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), push.deliveryDeadlineMs);
    }),
  ]);
  clearTimeout(timer);
  if (timedOut) {
    deadline.abort();
    const error: SendError = {
      kind: "unreachable",
      message: `no answer within ${push.deliveryDeadlineMs / 1000} seconds`,
    };
    console.error(`toodo-server: push to device ${target.device} failed: ${describeSendError(error)}`);
    delivery.latest = error;
  }
  return delivery;
}

/** Runs `work` over `items`, at most `limit` at a time, keeping the input order. */
async function eachLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

/**
 * Sends every alert to every target (or the one of `options.device`) whose settings allow
 * it, unless `options.hold` takes it, and every clear signal to the apps that handle it,
 * whatever their settings. An alert to an iOS app, which cannot get a silent signal, carries the
 * tags of the decisions settled last instead. Records the outcome of each target's latest message, and drops the
 * targets their push service or the gateway reports gone. Native devices get nothing while
 * native notifications are off. Targets get their messages side by side,
 * `CONCURRENT_DELIVERIES` at a time; a target whose push service stays unreachable or
 * misses the deadline gets no further ones this time. Returns how many messages were sent.
 */
export async function deliver(
  db: Database,
  push: Push,
  signals: readonly Signal[],
  options: DeliverOptions = {},
): Promise<number> {
  if (signals.length === 0) return 0;
  let targets: PushTarget[];
  try {
    targets = activePushTargets(db, push.now());
  } catch (error) {
    console.error(`toodo-server: cannot read push subscriptions: ${errorMessage(error)}`);
    return 0;
  }
  targets = targets.filter(
    (target) =>
      (target.kind === "web" || push.gateway !== null) &&
      (options.device === undefined || target.device === options.device),
  );
  const settled = targets.some(takesSettled) ? readSettled(db) : [];
  const deliveries = await eachLimited(targets, CONCURRENT_DELIVERIES, (target) =>
    deliverTo(push, target, signals, settled, options.hold),
  );
  let sent = 0;
  for (const delivery of deliveries) {
    sent += delivery.sent;
    if (delivery.gone) {
      try {
        dropGone(db, delivery.target);
      } catch (error) {
        console.error(`toodo-server: cannot drop a gone push subscription: ${errorMessage(error)}`);
      }
    } else if (delivery.latest !== undefined) {
      recordOutcome(db, delivery.target, delivery.latest, push.now());
    }
  }
  return sent;
}

/** Why a test notification did not reach the asking device. */
export class PushTestError extends Error {
  /** `not_found`: the push service forgot the subscription, which is dropped;
   * `external`: the push service refused it or could not be reached. */
  readonly kind: "not_found" | "external";

  constructor(kind: "not_found" | "external", message: string) {
    super(message);
    this.name = "PushTestError";
    this.kind = kind;
  }
}

/** Sends the test notification to `device` and records the outcome as a delivery would.
 * Throws a `StorageError` when the device has no subscription or app registration, or only
 * an app registration while native notifications are off. */
export async function sendTest(db: Database, push: Push, device: DeviceId): Promise<void> {
  const target = pushTarget(db, device);
  if (target === null || (target.kind === "native" && push.gateway === null)) {
    throw new StorageError({ kind: "push_subscription_not_found", device });
  }
  const error = await push.sendWithRetry(target, testAlert());
  if (error === null) {
    recordOutcome(db, target, null, push.now());
    return;
  }
  if (error.kind === "gone") {
    dropGone(db, target);
    throw new PushTestError(
      "not_found",
      target.kind === "web"
        ? "the push service no longer knows this device's subscription; turn notifications on again"
        : "the push gateway no longer knows this device; turn notifications on again in the app",
    );
  }
  recordOutcome(db, target, error, push.now());
  throw new PushTestError(
    "external",
    `${describeSendError(error)}; send a test notification again later, or disable and enable notifications on this device to subscribe it anew`,
  );
}
