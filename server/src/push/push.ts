// Web Push notifications for the devices of `toodo-server`, so a phone or desktop hears
// about its tasks while Toodo is closed. Each device subscribes its browser with the
// server's VAPID public key (the `push-key` file the Rust server created, read as is); the
// server watches the changes it announces to the frontend (see `alerts.ts`) and posts an
// encrypted message to every subscription that wants it. Its HTTP routes are in
// `server/src/http/push.ts`.
//
// Messages the push service could not take for a while (no connection, 429, 5xx) are
// tried again after `RETRY_DELAYS_MS` first. Up to `CONCURRENT_DELIVERIES` devices get
// their messages at once, and a device's messages of one change get
// `DELIVERY_DEADLINE_MS`, so a slow push service holds up neither the other devices nor
// the next change.
//
// Push services are on the public internet, so the server posts only there: an endpoint
// with credentials, a fragment, or a host that is not a public address is refused when a
// device subscribes and before every message, and redirects are not followed.
//
// A device of the iOS or Android app gets the same notifications through the push gateway
// (`gateway.ts`) instead: the alert's JSON is sealed to the device's X25519 key
// (`src/lib/push-gateway/envelope.ts`) and posted for the gateway's handle of its token. It
// goes through the same settings, holds, retries, deadline, and failure records as a Web Push
// subscription; the gateway's 404 and 410 drop it as a push service's do.
//
// While the owner uses Toodo on one device (see `presence.ts`), a chat notification waits
// on their other devices: it is sent there once no other device is active or its
// `holdFor` time has passed, unless people read the message in the meantime. A device whose
// app shows the very channel or thread of a chat notification while in use gets none of it:
// the owner is reading that chat there already.

import type { Database } from "bun:sqlite";
import { join } from "node:path";

import { type ChatPlace, chatChannelId, chatMessageId, chatThreadId } from "../domain/chat.ts";
import type { DeviceId } from "../domain/device.ts";
import { sealEnvelope } from "../../../src/lib/push-gateway/envelope.ts";
import { MAX_ENVELOPE_BYTES, type PushMessage, toBase64Url } from "../../../src/lib/push-gateway/wire.ts";
import {
  type NativePushDevice,
  PushEndpoint,
  type PushKind,
  PushSubscriptionError,
  type PushTarget,
  allows,
  subscriptionKeys,
} from "../domain/push.ts";
import { isChatRead } from "../storage/chat-channels.ts";
import { isPublic, literalIp, publicAddresses } from "../net.ts";
import { StorageError } from "../storage/errors.ts";
import {
  type NewPushSubscription,
  activePushTargets,
  clearNativePushFailure,
  clearPushFailure,
  deleteNativeHandle,
  deletePushEndpoint,
  pushTarget,
  recordNativePushFailure,
  recordPushFailure,
} from "../storage/push.ts";
import { type Alert, type ChatTarget, type WatchedTask, Watch, alertPayload, testAlert } from "./alerts.ts";
import { VapidKey, base64url, encrypt, fromBase64url, isValidPublicKey } from "./crypto.ts";
import { GATEWAY_KEY_FILE, Gateway, GatewayKey } from "./gateway.ts";
import { Presence } from "./presence.ts";

/** The file in the data directory that holds the VAPID key. */
export const KEY_FILE = "push-key";

/** The contact push services see in every request, unless `TOODO_PUSH_SUBJECT` sets one. */
export const DEFAULT_SUBJECT = "https://github.com/Dubusoft/toodo";

/** How long a push service keeps a message for a device that is offline, in seconds. */
export const TIME_TO_LIVE = 24 * 60 * 60;

/** How long a VAPID token is valid, in seconds; push services accept at most 24 hours. */
const TOKEN_LIFETIME = 12 * 60 * 60;

/** How much of a refusal's body is kept to show the device, in bytes. */
const MAX_FAILURE_BODY = 1024;

/** How long to wait before each new try of a message that failed for a while, doubling. */
export const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];

/** How many subscriptions get their messages at the same time. */
export const CONCURRENT_DELIVERIES = 8;

/** How long one subscription's messages of a change may take, retries included; a push
 * service that has not taken them by then counts as unreachable. */
export const DELIVERY_DEADLINE_MS = 30_000;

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

export type PushRequest = {
  readonly endpoint: string;
  readonly authorization: string;
  readonly urgency: "high" | "normal";
  readonly ttl: number;
  readonly body: Uint8Array;
};

export type PushResponse = {
  readonly status: number;
  readonly body: string;
};

/** Posts messages to push services; faked in tests. */
export interface Transport {
  /** Posts `request`; rejects with the reason when the push service cannot be reached.
   * `signal` aborts a post whose delivery ran out of time. */
  post(request: PushRequest, signal: AbortSignal): Promise<PushResponse>;
  /** Resolves when the host name `host` resolves to a public address; rejects otherwise. */
  admit(host: string): Promise<void>;
}

/** The URL of `endpoint` when its form lets the server post to it: no credentials, no
 * fragment, and no address outside the public internet. A host name is checked when it
 * is resolved. Returns the reason otherwise. */
function publicUrl(endpoint: PushEndpoint): URL | string {
  let url: URL;
  try {
    url = new URL(endpoint.url);
  } catch {
    return "push endpoint is not a valid URL";
  }
  if (url.username !== "" || url.password !== "" || endpoint.url.includes("#")) {
    return "push endpoint must not carry credentials or a fragment";
  }
  const literal = literalIp(url);
  if (literal !== null && !isPublic(literal)) {
    return "push endpoint must be on a public address";
  }
  return url;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Posts over HTTPS to public addresses only, without following redirects. */
export class Http implements Transport {
  async post(request: PushRequest, signal: AbortSignal): Promise<PushResponse> {
    const url = new URL(request.endpoint);
    if (literalIp(url) === null) await this.admit(url.hostname);
    let response: Response;
    try {
      response = await fetch(request.endpoint, {
        method: "POST",
        headers: {
          Authorization: request.authorization,
          TTL: String(request.ttl),
          Urgency: request.urgency,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
        },
        body: request.body,
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
    } catch (error) {
      throw new Error(errorMessage(error));
    }
    return { status: response.status, body: response.ok ? "" : await failureBody(response) };
  }

  async admit(host: string): Promise<void> {
    try {
      await publicAddresses(host);
    } catch {
      throw new Error(`push endpoint host ${host} has no public address`);
    }
  }
}

/** The first `MAX_FAILURE_BODY` bytes of a refusal's body, as text. */
async function failureBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < MAX_FAILURE_BODY) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      length += value.length;
    }
  } catch {
    // A body cut off midway still tells what arrived.
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, MAX_FAILURE_BODY).toString("utf8");
}

/** Why a message did not reach a device. A native device's gateway answers like a push
 * service: 404 and 410 are `gone`, 429 and 5xx `refused` but transient, any other
 * refusal (400, 401) final. */
export type SendError =
  /** The push service no longer knows the subscription (404 or 410); it is dropped. */
  | { readonly kind: "gone" }
  /** The push service refused the message. */
  | { readonly kind: "refused"; readonly response: PushResponse }
  /** The push service could not be reached. */
  | { readonly kind: "unreachable"; readonly message: string }
  /** The message could not be built. */
  | { readonly kind: "failed"; readonly message: string };

/** Whether the same message may get through when tried again a little later. */
export function isTransient(error: SendError): boolean {
  switch (error.kind) {
    case "unreachable":
      return true;
    case "refused":
      return error.response.status === 429 || error.response.status >= 500;
    case "gone":
    case "failed":
      return false;
  }
}

export function describeSendError(error: SendError): string {
  switch (error.kind) {
    case "gone":
      return "the push service no longer knows this subscription";
    case "refused":
      return `the push service refused the notification (${error.response.status}): ${error.response.body.trim()}`;
    case "unreachable":
      return `cannot reach the push service: ${error.message}`;
    case "failed":
      return error.message;
  }
}

export type PushOptions = {
  /** The push gateway of native devices; none turns native notifications off. */
  readonly gateway?: Gateway | null;
  readonly retryDelaysMs?: readonly number[];
  readonly deliveryDeadlineMs?: number;
  /** The current time in Unix seconds. */
  readonly now?: () => number;
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms === 0 || signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

const NEVER = new AbortController().signal;

/** The server's push identity: its key, contact, and the way it posts, and the push gateway
 * of native devices unless native notifications are off. */
export class Push {
  readonly #key: VapidKey;
  readonly #subject: string;
  readonly #transport: Transport;
  readonly gateway: Gateway | null;
  readonly retryDelaysMs: readonly number[];
  readonly deliveryDeadlineMs: number;
  readonly now: () => number;

  constructor(key: VapidKey, subject: string, transport: Transport, options: PushOptions = {}) {
    this.#key = key;
    this.#subject = subject;
    this.#transport = transport;
    this.gateway = options.gateway ?? null;
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.deliveryDeadlineMs = options.deliveryDeadlineMs ?? DELIVERY_DEADLINE_MS;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Loads (or creates) the key in `dataDir` and posts over HTTP; native devices get their
   * notifications through `gateway` (an origin) with the gateway key in `dataDir`, unless it is
   * `null`. */
  static async load(dataDir: string, subject: string, gateway: string | null): Promise<Push> {
    return new Push(await VapidKey.loadOrCreate(join(dataDir, KEY_FILE)), subject, new Http(), {
      gateway:
        gateway === null ? null : new Gateway(gateway, await GatewayKey.loadOrCreate(join(dataDir, GATEWAY_KEY_FILE))),
    });
  }

  /** The `applicationServerKey` browsers subscribe with, as base64url. */
  publicKey(): string {
    return base64url(this.#key.publicKey);
  }

  /** Checks that the server may post to `endpoint`: its form, then where its host name
   * resolves. Returns the reason when it may not. */
  async admit(endpoint: PushEndpoint): Promise<string | null> {
    const url = publicUrl(endpoint);
    if (typeof url === "string") return url;
    if (literalIp(url) !== null) return null;
    try {
      await this.#transport.admit(url.hostname);
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  }

  /** Encrypts `alert` for `target` and posts it: to its push service, unless its endpoint is
   * not one the server posts to, or to the gateway for a native device. `null` when the push
   * service or gateway took it. */
  async send(target: PushTarget, alert: Alert, signal: AbortSignal = NEVER): Promise<SendError | null> {
    if (target.kind === "native") return this.#sendNative(target, alert, signal);
    const subscription = target;
    const url = publicUrl(subscription.endpoint);
    if (typeof url === "string") return { kind: "failed", message: url };
    let body: Uint8Array;
    try {
      const payload = new TextEncoder().encode(JSON.stringify(alertPayload(alert)));
      body = await encrypt(subscription.keys.p256dh, subscription.keys.auth, payload);
    } catch {
      return { kind: "failed", message: "cannot encrypt for this subscription's key" };
    }
    const request: PushRequest = {
      endpoint: subscription.endpoint.url,
      authorization: await this.#key.authorization(
        subscription.endpoint.origin(),
        this.#subject,
        this.now() + TOKEN_LIFETIME,
      ),
      urgency: alert.urgent ? "high" : "normal",
      ttl: TIME_TO_LIVE,
      body,
    };
    let response: PushResponse;
    try {
      response = await this.#transport.post(request, signal);
    } catch (error) {
      return { kind: "unreachable", message: errorMessage(error) };
    }
    if (response.status >= 200 && response.status <= 299) return null;
    if (response.status === 404 || response.status === 410) return { kind: "gone" };
    return { kind: "refused", response };
  }

  /** Seals `alert` to the native device's key and posts it to the gateway for its handle. */
  async #sendNative(device: NativePushDevice, alert: Alert, signal: AbortSignal): Promise<SendError | null> {
    if (this.gateway === null) return { kind: "failed", message: "native notifications are off on this server" };
    let envelope: Uint8Array;
    try {
      envelope = await sealEnvelope(device.publicKey, new TextEncoder().encode(JSON.stringify(alertPayload(alert))));
    } catch {
      return { kind: "failed", message: "cannot seal for this device's key" };
    }
    if (envelope.byteLength > MAX_ENVELOPE_BYTES) {
      return { kind: "failed", message: `the sealed notification is longer than ${MAX_ENVELOPE_BYTES} bytes` };
    }
    const message: PushMessage = {
      handle: device.handle,
      id: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
      urgency: alert.urgent ? "high" : "normal",
      ttl: TIME_TO_LIVE,
      collapse: await this.gateway.key.collapse(alert.tag),
      envelope: toBase64Url(envelope),
    };
    let response: PushResponse;
    try {
      response = await this.gateway.push(message, signal);
    } catch (error) {
      return { kind: "unreachable", message: errorMessage(error) };
    }
    if (response.status >= 200 && response.status <= 299) return null;
    if (response.status === 404 || response.status === 410) return { kind: "gone" };
    return { kind: "refused", response };
  }

  /** Sends like `send`, trying a transient failure again after each retry delay. */
  async sendWithRetry(
    target: PushTarget,
    alert: Alert,
    signal: AbortSignal = NEVER,
  ): Promise<SendError | null> {
    for (let attempt = 0; ; attempt += 1) {
      const error = await this.send(target, alert, signal);
      const delay = this.retryDelaysMs[attempt];
      if (error === null || !isTransient(error) || delay === undefined || signal.aborted) return error;
      await sleep(delay, signal);
      if (signal.aborted) return error;
    }
  }
}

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

/** Sends the alerts `target` allows and `hold` does not take, one after another, within
 * the deadline. */
async function deliverTo(
  push: Push,
  target: PushTarget,
  alerts: readonly Alert[],
  hold: DeliverOptions["hold"],
): Promise<Delivery> {
  const delivery: Delivery = { target, sent: 0, latest: undefined, gone: false };
  const deadline = new AbortController();
  const sending = (async () => {
    for (const alert of alerts) {
      if (alert.kind !== null && !allows(target.settings, alert.kind)) continue;
      if (hold?.(target, alert) === true) continue;
      const error = await push.sendWithRetry(target, alert, deadline.signal);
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
 * it, unless `options.hold` takes it, records the outcome of each target's latest message,
 * and drops the targets their push service or the gateway reports gone. Native devices get
 * nothing while native notifications are off. Targets get their alerts side by side,
 * `CONCURRENT_DELIVERIES` at a time; a target whose push service stays unreachable or
 * misses the deadline gets no further alerts this time. Returns how many messages were sent.
 */
export async function deliver(
  db: Database,
  push: Push,
  alerts: readonly Alert[],
  options: DeliverOptions = {},
): Promise<number> {
  if (alerts.length === 0) return 0;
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
  const deliveries = await eachLimited(targets, CONCURRENT_DELIVERIES, (target) =>
    deliverTo(push, target, alerts, options.hold),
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
  // never folded into the baseline unannounced.
  async #drain(): Promise<void> {
    while (this.#pending.length > 0) {
      const batch = this.#pending;
      this.#pending = [];
      let notify = false;
      const sent: Alert[] = [];
      const released: Extract<Change, { kind: "release" }>[] = [];
      for (const change of batch) {
        if (change.kind === "tasks") notify = true;
        else if (change.kind === "alert") sent.push(change.alert);
        else if (change.kind === "release") released.push(change);
      }
      const alerts = this.#watchTasks();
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

/** The JSON of a browser's `PushSubscription`; `expirationTime` is ignored. */
export type SubscriptionInput = {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
};

/** A subscription a device sent that cannot be stored. */
export class PushInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushInputError";
  }
}

/** Checks a browser's subscription: an https endpoint, base64url keys of the right
 * shape, and a public key on P-256. Whether the server may post to the endpoint is
 * `Push.admit`. */
export async function parseSubscription(input: SubscriptionInput): Promise<NewPushSubscription> {
  const decode = (name: string, text: string) => {
    const bytes = fromBase64url(text);
    if (bytes === null) throw new PushInputError(`push subscription key ${name} is not base64url`);
    return bytes;
  };
  let created: NewPushSubscription;
  try {
    const endpoint = PushEndpoint.parse(input.endpoint);
    created = { endpoint, keys: subscriptionKeys(decode("p256dh", input.keys.p256dh), decode("auth", input.keys.auth)) };
  } catch (error) {
    if (error instanceof PushSubscriptionError) throw new PushInputError(error.message);
    throw error;
  }
  if (!(await isValidPublicKey(created.keys.p256dh))) {
    throw new PushInputError("push subscription key p256dh is not a point on P-256");
  }
  return created;
}
