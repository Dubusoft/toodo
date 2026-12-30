// Helpers for the push tests: a browser's side of a subscription, a push service that
// records what it is sent, an app's side of a native registration, a push gateway that
// records what it is sent, and subscribed or registered devices in a test database.

import type { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { x25519 } from "@noble/curves/ed25519.js";

import { openEnvelope } from "../../../src/lib/push-gateway/envelope.ts";
import { type NativePlatform, type PushMessage, fromBase64Url } from "../../../src/lib/push-gateway/wire.ts";
import { type DeviceId, DeviceLabel } from "../domain/device.ts";
import { AUTH_LEN, DEFAULT_PUSH_SETTINGS, PushEndpoint, type PushSettings, subscriptionKeys } from "../domain/push.ts";
import { createDevice } from "../storage/devices.ts";
import { saveNativePushDevice, savePushSubscription, setPushSettings } from "../storage/push.ts";
import { VapidKey, base64url, bytes, contentKeys } from "./crypto.ts";
import { Gateway, GatewayKey } from "./gateway.ts";
import { KEY_FILE, Push, RETRY_DELAYS_MS } from "./push.ts";
import type { PushRequest, PushResponse, Transport } from "./transport.ts";

/** The time the push tests act at, in Unix seconds. */
export const NOW = 100;

/** A browser's side of a subscription: the key it decrypts with and its secret. */
export class Browser {
  private constructor(
    private readonly pair: CryptoKeyPair,
    readonly publicKey: Uint8Array,
    readonly auth: Uint8Array,
  ) {}

  static async create(): Promise<Browser> {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    return new Browser(pair, publicKey, new Uint8Array(AUTH_LEN).fill(7));
  }

  /** The JSON of the browser's `PushSubscription` at `endpoint`. */
  json(endpoint: string): { endpoint: string; expirationTime: null; keys: { p256dh: string; auth: string } } {
    return {
      endpoint,
      expirationTime: null,
      keys: { p256dh: base64url(this.publicKey), auth: base64url(this.auth) },
    };
  }

  /** Decrypts a message as the browser would, checking the last record delimiter. */
  async decrypt(message: Uint8Array): Promise<Uint8Array> {
    const keyLength = message[20]!;
    const asPublic = message.slice(21, 21 + keyLength);
    const sender = await crypto.subtle.importKey("raw", bytes(asPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const secret = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "ECDH", public: sender }, this.pair.privateKey, 256),
    );
    const { cek, nonce } = await contentKeys(secret, this.publicKey, asPublic, this.auth, message.slice(0, 16));
    const key = await crypto.subtle.importKey("raw", bytes(cek), "AES-GCM", false, ["decrypt"]);
    const plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(nonce) }, key, message.slice(21 + keyLength)),
    );
    if (plain[plain.length - 1] !== 2) throw new Error("the message does not end with the last record delimiter");
    return plain.slice(0, -1);
  }

  /** Decrypts a message and parses its JSON. */
  async decryptJson(message: Uint8Array): Promise<unknown> {
    return JSON.parse(new TextDecoder().decode(await this.decrypt(message)));
  }
}

/**
 * Records every request and answers each with the next status queued for its endpoint,
 * else the next one queued for any (201 when none is queued); a queued 0 fails as an unreachable push service. A stalled endpoint never
 * answers. Host names resolve to public addresses, except `private.example`.
 */
export class FakeTransport implements Transport {
  readonly requests: PushRequest[] = [];
  readonly statuses: number[] = [];
  readonly statusesFor = new Map<string, number[]>();
  readonly stalled = new Set<string>();

  post(request: PushRequest): Promise<PushResponse> {
    this.requests.push(request);
    if (this.stalled.has(request.endpoint)) return new Promise(() => {});
    const status = this.statusesFor.get(request.endpoint)?.shift() ?? this.statuses.shift() ?? 201;
    if (status === 0) return Promise.reject(new Error("connection refused"));
    return Promise.resolve({ status, body: "nope" });
  }

  admit(host: string): Promise<void> {
    if (host === "private.example") {
      return Promise.reject(new Error(`push endpoint host ${host} has no public address`));
    }
    return Promise.resolve();
  }
}

/** The app's side of a native registration: the X25519 key notifications are sealed to. */
export class AppDevice {
  readonly secret = x25519.utils.randomSecretKey();
  readonly publicKey = x25519.getPublicKey(this.secret);

  /** Opens a message's envelope as the app would and parses its JSON. */
  async open(message: PushMessage): Promise<unknown> {
    const opened = await openEnvelope(this.secret, fromBase64Url(message.envelope)!);
    if (opened === null) throw new Error("the envelope was not sealed to this app");
    return JSON.parse(new TextDecoder().decode(opened));
  }
}

/** A request the fake gateway received. */
export type GatewayRequest = {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
};

/**
 * A push gateway that records every request. Registering a token returns its handle (the
 * same one again for the same token); deleting a handle it does not know answers 404. Each
 * notification is answered with the next status queued, else 200; a queued 0 fails as an
 * unreachable gateway. A refused registration answers with `registerStatus`. A deletion waits
 * for `beforeDelete`, failing when its request is aborted meanwhile, then takes the next of
 * `deleteStatuses`: 0 fails as an unreachable gateway, any other refuses it.
 */
export class FakeGateway {
  readonly requests: GatewayRequest[] = [];
  readonly statuses: number[] = [];
  readonly handles = new Map<string, string>();
  registerStatus: number | null = null;
  readonly deleteStatuses: number[] = [];
  beforeDelete: () => Promise<void> = async () => {};

  /** The notifications posted, as sent. */
  get messages(): PushMessage[] {
    return this.requests
      .filter((request) => request.path === "/v1/push")
      .map((request) => JSON.parse(new TextDecoder().decode(request.body)) as PushMessage);
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const { pathname } = new URL(url);
    const body = init.body === undefined || init.body === null ? new Uint8Array() : new Uint8Array(init.body as Uint8Array);
    const request = { method: init.method ?? "GET", path: pathname, headers: new Headers(init.headers), body };
    this.requests.push(request);
    const error = (status: number, code: string) => Response.json({ error: code }, { status });
    if (request.path === "/v1/devices" && request.method === "POST") {
      if (this.registerStatus !== null) return error(this.registerStatus, "invalid");
      const { token } = JSON.parse(new TextDecoder().decode(body)) as { token: string };
      const handle = this.handles.get(token) ?? `handle${this.handles.size}`.padEnd(22, "0");
      this.handles.set(token, handle);
      return Response.json({ handle });
    }
    if (request.path.startsWith("/v1/devices/") && request.method === "DELETE") {
      const aborted = Promise.withResolvers<never>();
      init.signal?.addEventListener("abort", () => aborted.reject(init.signal!.reason), { once: true });
      await Promise.race([this.beforeDelete(), aborted.promise]);
      const status = this.deleteStatuses.shift();
      if (status === 0) throw new TypeError("connection refused");
      if (status !== undefined) return error(status, "provider");
      const handle = request.path.slice("/v1/devices/".length);
      const token = [...this.handles].find(([, known]) => known === handle)?.[0];
      if (token === undefined) return error(404, "not_found");
      this.handles.delete(token);
      return new Response(null, { status: 204 });
    }
    if (request.path === "/v1/push" && request.method === "POST") {
      const status = this.statuses.shift() ?? 200;
      if (status === 0) throw new TypeError("connection refused");
      return status === 200 ? Response.json({}) : error(status, status === 410 ? "gone" : "provider");
    }
    return error(404, "not_found");
  };
}

/** A gateway client of a fresh key that posts to `fake`, with the clock at `NOW`. */
export async function testGateway(fake: FakeGateway): Promise<Gateway> {
  return new Gateway("https://push.example", await GatewayKey.fromSecret(x25519.utils.randomSecretKey()), {
    fetch: fake.fetch,
    now: () => NOW,
  });
}

/** A push identity with a fresh key, `transport`, `gateway` for native devices, no retry
 * delays, and the clock at `NOW`. */
export async function testPush(transport: Transport, deliveryDeadlineMs?: number, gateway: Gateway | null = null): Promise<Push> {
  const key = await VapidKey.loadOrCreate(join(mkdtempSync(join(tmpdir(), "toodo-push-")), KEY_FILE));
  return new Push(key, "mailto:toodo@example.com", transport, {
    gateway,
    retryDelaysMs: RETRY_DELAYS_MS.map(() => 0),
    deliveryDeadlineMs,
    now: () => NOW,
  });
}

function testDevice(db: Database, label: string): DeviceId {
  return createDevice(
    db,
    { label: DeviceLabel.parse(label), tokenHash: new Bun.CryptoHasher("sha256").update(label).digest("hex"), scope: "full", lifetimeDays: null },
    NOW,
  ).id;
}

/** Creates a device named `label` whose app is registered at the gateway `handle` with `settings`, and
 * `clears` when it handles the signal that clears a notification. */
export function registered(
  db: Database,
  label: string,
  handle: string,
  settings: PushSettings = DEFAULT_PUSH_SETTINGS,
  platform: NativePlatform = "apns",
  clears = false,
): AppDevice {
  const app = new AppDevice();
  const device = testDevice(db, label);
  saveNativePushDevice(db, device, { platform, handle, publicKey: app.publicKey, clears }, NOW);
  setPushSettings(db, device, settings);
  return app;
}

/** Creates a device named `label` subscribed at `endpoint` with `settings`. */
export async function subscribed(
  db: Database,
  label: string,
  endpoint: string,
  settings: PushSettings = DEFAULT_PUSH_SETTINGS,
): Promise<Browser> {
  const browser = await Browser.create();
  const device = testDevice(db, label);
  savePushSubscription(
    db,
    device,
    { endpoint: PushEndpoint.parse(endpoint), keys: subscriptionKeys(browser.publicKey, browser.auth) },
    NOW,
  );
  setPushSettings(db, device, settings);
  return browser;
}
