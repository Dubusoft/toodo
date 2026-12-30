// The server's client of the Dubusoft push gateway (`push/`, wire contract in `src/lib/push-gateway/wire.ts`), which
// carries notifications to the iOS and Android app through APNs and FCM. The server needs no account there: it signs
// every request with its own Ed25519 key, kept in the data directory's `push-gateway-key` file (created on first use,
// mode 0600), and the gateway knows it by that key. Losing the file orphans every handle the server registered, so
// the apps register again.
//
// The gateway is `TOODO_PUSH_GATEWAY` (default `DEFAULT_PUSH_GATEWAY`): an https origin, or http to this machine for
// local runs; `off` turns native notifications off. Notification bodies reach it sealed to each device's key
// (`envelope.ts`), and the collapse id it forwards is an HMAC of the notification's tag under a secret derived from
// the key, so the gateway reads neither what a notification says nor what it is about.

import { ed25519 } from "@noble/curves/ed25519.js";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";

import {
  DEFAULT_PUSH_GATEWAY,
  type GatewayError,
  HANDLE_PATTERN,
  NONCE_BYTES,
  type PushMessage,
  type RegisterDevice,
  SignatureHeader,
  devicePath,
  signedRequest,
  toBase64Url,
  fromBase64Url,
} from "../../../src/lib/push-gateway/wire.ts";

/** The file in the data directory that holds the server's gateway key. */
export const GATEWAY_KEY_FILE = "push-gateway-key";

/** How long one request to the gateway may take. */
const GATEWAY_TIMEOUT_MS = 30_000;

/** How much of a refusal's body is kept, in characters. */
const MAX_REFUSAL_BODY = 1024;

/** The length of a collapse id: base64url of the HMAC, cut to fit what APNs takes (64 bytes). */
const COLLAPSE_LENGTH = 32;

const COLLAPSE_INFO = "toodo-push/1 collapse";

const encoder = new TextEncoder();

/** The server's Ed25519 key at the gateway, and the collapse secret derived from it. */
export class GatewayKey {
  readonly publicKey: Uint8Array;
  readonly #secret: Uint8Array;
  readonly #collapse: CryptoKey;

  private constructor(secret: Uint8Array, collapse: CryptoKey) {
    this.#secret = secret;
    this.#collapse = collapse;
    this.publicKey = ed25519.getPublicKey(secret);
  }

  /** The key of the Ed25519 secret `secret` (32 bytes). */
  static async fromSecret(secret: Uint8Array): Promise<GatewayKey> {
    const ikm = await crypto.subtle.importKey("raw", Uint8Array.from(secret), "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(COLLAPSE_INFO) },
      ikm,
      256,
    );
    const collapse = await crypto.subtle.importKey("raw", bits, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new GatewayKey(Uint8Array.from(secret), collapse);
  }

  /** Reads the key at `path` (`{ "signSecret": "<base64url>" }`), creating it with mode 0600 when the file is missing
   * or empty. A file that holds anything else is refused rather than replaced, which would orphan every handle. */
  static async loadOrCreate(path: string): Promise<GatewayKey> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return GatewayKey.#create(path);
    }
    if (text.trim() === "") {
      await rm(path);
      return GatewayKey.#create(path);
    }
    await chmod(path, 0o600);
    let secret: Uint8Array | undefined;
    try {
      const saved: unknown = JSON.parse(text);
      const value = typeof saved === "object" && saved !== null ? (saved as { signSecret?: unknown }).signSecret : undefined;
      secret = typeof value === "string" ? fromBase64Url(value) : undefined;
    } catch {
      secret = undefined;
    }
    if (secret?.byteLength !== 32) throw new Error(`${path} does not hold a push gateway key`);
    return GatewayKey.fromSecret(secret);
  }

  static async #create(path: string): Promise<GatewayKey> {
    const secret = ed25519.utils.randomSecretKey();
    await writeFile(path, `${JSON.stringify({ signSecret: toBase64Url(secret) }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    return GatewayKey.fromSecret(secret);
  }

  sign(message: Uint8Array): Uint8Array {
    return ed25519.sign(message, this.#secret);
  }

  /** The collapse id of notifications tagged `tag`: equal for equal tags of this server, and telling the gateway
   * nothing about the tag. */
  async collapse(tag: string): Promise<string> {
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", this.#collapse, encoder.encode(tag)));
    return toBase64Url(mac).slice(0, COLLAPSE_LENGTH);
  }
}

/** The gateway origin `TOODO_PUSH_GATEWAY` names, `null` for `off`: https, or http to this machine, with no
 * credentials, path, query, or fragment. */
export function parseGatewayUrl(value: string | undefined): string | null {
  if (value === "off") return null;
  const given = value ?? DEFAULT_PUSH_GATEWAY;
  const invalid = () =>
    new Error(
      `Set TOODO_PUSH_GATEWAY to an HTTPS origin such as ${DEFAULT_PUSH_GATEWAY} (HTTP is allowed only for localhost, 127.0.0.1, or [::1]), or to off; remove credentials, paths, queries, and fragments.`,
    );
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw invalid();
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    given.includes("?") ||
    given.includes("#")
  ) {
    throw invalid();
  }
  return url.origin;
}

/** Posts requests the way `fetch` does; faked in tests. */
export type GatewayFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The gateway's answer: its status and, unless it took the request, the start of its body. */
export type GatewayAnswer = { readonly status: number; readonly body: string };

/** The gateway refused a request; `message` tells why in its own words when it gave them. */
export class GatewayRefusal extends Error {
  readonly status: number;
  readonly error: GatewayError["error"] | null;

  constructor(answer: GatewayAnswer) {
    let error: GatewayError["error"] | null = null;
    let reason = answer.body.trim();
    try {
      const parsed = JSON.parse(answer.body) as Partial<GatewayError>;
      if (typeof parsed.error === "string") {
        error = parsed.error;
        reason = typeof parsed.message === "string" ? `${parsed.error}: ${parsed.message}` : parsed.error;
      }
    } catch {
      // A body that is not the gateway's error JSON is shown as it is.
    }
    super(`the push gateway refused the request (${answer.status})${reason === "" ? "" : `: ${reason}`}`);
    this.name = "GatewayRefusal";
    this.status = answer.status;
    this.error = error;
  }
}

export type GatewayOptions = {
  readonly fetch?: GatewayFetch;
  readonly timeoutMs?: number;
  /** The current time in Unix seconds. */
  readonly now?: () => number;
};

const NEVER = new AbortController().signal;

/** Signed requests to one gateway. */
export class Gateway {
  readonly origin: string;
  readonly key: GatewayKey;
  readonly #fetch: GatewayFetch;
  readonly #timeoutMs: number;
  readonly #now: () => number;

  constructor(origin: string, key: GatewayKey, options: GatewayOptions = {}) {
    this.origin = origin;
    this.key = key;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#timeoutMs = options.timeoutMs ?? GATEWAY_TIMEOUT_MS;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Sends `body` (JSON, or none) to `path`, signed, without following redirects; rejects when the gateway cannot be
   * reached within the timeout or `signal` aborts. */
  async request(method: string, path: string, body?: unknown, signal: AbortSignal = NEVER): Promise<GatewayAnswer> {
    const bytes = body === undefined ? new Uint8Array() : encoder.encode(JSON.stringify(body));
    const time = this.#now();
    const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
    const signature = this.key.sign(await signedRequest(method, path, time, nonce, bytes));
    let response: Response;
    try {
      response = await this.#fetch(`${this.origin}${path}`, {
        method,
        headers: {
          [SignatureHeader.key]: toBase64Url(this.key.publicKey),
          [SignatureHeader.time]: String(time),
          [SignatureHeader.nonce]: nonce,
          [SignatureHeader.signature]: toBase64Url(signature),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: bytes }),
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]),
      });
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    const text = await response.text().catch(() => "");
    return { status: response.status, body: text.slice(0, MAX_REFUSAL_BODY) };
  }

  /** Registers a device token; resolves with the handle the server sends to. */
  async register(device: RegisterDevice, signal: AbortSignal = NEVER): Promise<string> {
    const answer = await this.request("POST", "/v1/devices", device, signal);
    if (answer.status < 200 || answer.status > 299) throw new GatewayRefusal(answer);
    let handle: unknown;
    try {
      handle = (JSON.parse(answer.body) as { handle?: unknown }).handle;
    } catch {
      handle = undefined;
    }
    if (typeof handle !== "string" || !HANDLE_PATTERN.test(handle)) {
      throw new Error("the push gateway answered the registration without a valid handle");
    }
    return handle;
  }

  /** Deletes a handle; one the gateway does not know is gone already. */
  async unregister(handle: string, signal: AbortSignal = NEVER): Promise<void> {
    const answer = await this.request("DELETE", devicePath(handle), undefined, signal);
    if ((answer.status < 200 || answer.status > 299) && answer.status !== 404) throw new GatewayRefusal(answer);
  }

  /** Posts one sealed notification; rejects only when the gateway cannot be reached. */
  push(message: PushMessage, signal: AbortSignal = NEVER): Promise<GatewayAnswer> {
    return this.request("POST", "/v1/push", message, signal);
  }
}
