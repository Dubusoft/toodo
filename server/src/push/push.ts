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
// on their other devices: it is sent there once no other device is active, unless people
// read the message in the meantime. A device whose app shows the very channel or thread of
// a chat notification while in use gets none of it: the owner is reading that chat there
// already.
//
// A notification about a decision (an agent's question waiting on the person) leaves the
// other devices once the decision is over (`server/src/storage/decision-alerts.ts`): an app
// registered with `clears` gets a silent signal under the notification's tag, sealed and sent
// like a notification. The iOS app cannot get one, so each notification to it carries the tags of the
// decisions settled last, and its extension removes theirs. Web Push subscriptions never get the
// signal, since Safari ends those whose pushes show nothing; they and the apps ask
// `POST /api/push/settled` when they are open.
//
// This module holds the push identity and sending (`Push`); posting and send errors are in
// `transport.ts`, delivery to every device and the test notification in `deliver.ts`, the
// change worker and its holds in `worker.ts`, and checking a browser's subscription in
// `subscription.ts`.

import { join } from "node:path";

import { sealEnvelope } from "../../../src/lib/push-gateway/envelope.ts";
import { MAX_ENVELOPE_BYTES, type PushMessage, toBase64Url } from "../../../src/lib/push-gateway/wire.ts";
import type { NativePushDevice, PushEndpoint, PushTarget } from "../domain/push.ts";
import { literalIp } from "../net.ts";
import { type Signal, signalPayload } from "./alerts.ts";
import { VapidKey, base64url, encrypt } from "./crypto.ts";
import { GATEWAY_KEY_FILE, Gateway, GatewayKey } from "./gateway.ts";
import {
  Http,
  type PushRequest,
  type PushResponse,
  type SendError,
  type Transport,
  errorMessage,
  isTransient,
  publicUrl,
} from "./transport.ts";

/** The file in the data directory that holds the VAPID key. */
export const KEY_FILE = "push-key";

/** The contact push services see in every request, unless `TOODO_PUSH_SUBJECT` sets one. */
export const DEFAULT_SUBJECT = "https://github.com/Dubusoft/toodo";

/** How long a push service keeps a message for a device that is offline, in seconds. */
export const TIME_TO_LIVE = 24 * 60 * 60;

/** How long a VAPID token is valid, in seconds; push services accept at most 24 hours. */
const TOKEN_LIFETIME = 12 * 60 * 60;

/** How long to wait before each new try of a message that failed for a while, doubling. */
export const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];

/** How long one subscription's messages of a change may take, retries included; a push
 * service that has not taken them by then counts as unreachable. */
const DELIVERY_DEADLINE_MS = 30_000;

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

  /** Encrypts `sent` for `target` and posts it: to its push service, unless its endpoint is
   * not one the server posts to, or to the gateway for a native device. `null` when the push
   * service or gateway took it. */
  async send(target: PushTarget, sent: Signal, signal: AbortSignal = NEVER): Promise<SendError | null> {
    if (target.kind === "native") return this.#sendNative(target, sent, signal);
    const subscription = target;
    const url = publicUrl(subscription.endpoint);
    if (typeof url === "string") return { kind: "failed", message: url };
    let body: Uint8Array;
    try {
      const payload = new TextEncoder().encode(JSON.stringify(signalPayload(sent)));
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
      urgency: sent.urgent ? "high" : "normal",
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

  /** Seals `sent` to the native device's key and posts it to the gateway for its handle. An alert too long
   * with its `settled` tags goes without them, so clearing old notifications never costs a new one. */
  async #sendNative(device: NativePushDevice, sent: Signal, signal: AbortSignal): Promise<SendError | null> {
    if (this.gateway === null) return { kind: "failed", message: "native notifications are off on this server" };
    const seal = (content: Signal) =>
      sealEnvelope(device.publicKey, new TextEncoder().encode(JSON.stringify(signalPayload(content))));
    let envelope: Uint8Array;
    try {
      envelope = await seal(sent);
      if (envelope.byteLength > MAX_ENVELOPE_BYTES && sent.kind !== "clear" && sent.settled !== undefined) {
        envelope = await seal({ ...sent, settled: [] });
      }
    } catch {
      return { kind: "failed", message: "cannot seal for this device's key" };
    }
    if (envelope.byteLength > MAX_ENVELOPE_BYTES) {
      return { kind: "failed", message: `the sealed notification is longer than ${MAX_ENVELOPE_BYTES} bytes` };
    }
    const message: PushMessage = {
      handle: device.handle,
      id: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
      urgency: sent.urgent ? "high" : "normal",
      ttl: TIME_TO_LIVE,
      collapse: await this.gateway.key.collapse(sent.tag),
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
    sent: Signal,
    signal: AbortSignal = NEVER,
  ): Promise<SendError | null> {
    for (let attempt = 0; ; attempt += 1) {
      const error = await this.send(target, sent, signal);
      const delay = this.retryDelaysMs[attempt];
      if (error === null || !isTransient(error) || delay === undefined || signal.aborted) return error;
      await sleep(delay, signal);
      if (signal.aborted) return error;
    }
  }
}
