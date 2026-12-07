import type { PushMessage } from "../../src/lib/push-gateway/wire.ts";
import { type Failure, failure } from "./errors.ts";
import { describe, type Fetch, globalFetch, jsonOf, pemToDer, type Provider, signJwt } from "./provider.ts";
import type { Device } from "./store.ts";

/** The APNs token-auth key and the app it sends to. */
export type ApnsConfig = {
  /** The `.p8` auth key: a PKCS#8 PEM of a P-256 key. */
  readonly keyPem: string;
  readonly keyId: string;
  readonly teamId: string;
  /** The app's bundle id. */
  readonly topic: string;
};

export const APNS_HOSTS = { production: "api.push.apple.com", sandbox: "api.sandbox.push.apple.com" } as const;

/** Apple takes a provider token for an hour and refuses one refreshed more often than every 20 minutes. */
export const APNS_TOKEN_REFRESH_MS = 50 * 60 * 1000;

/** The reasons of a `400` that mean the token is not (or no longer) a device of this app. */
const GONE_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);
/** The reasons of a `403` that mean the cached provider token must be minted again. */
const TOKEN_REASONS = new Set(["ExpiredProviderToken", "InvalidProviderToken"]);

/**
 * The notification's JSON: a generic visible alert the iOS Notification Service Extension replaces with the text it
 * decrypts from `e`, the sealed envelope as the server sent it. The alert stays if the extension fails.
 */
export function apnsPayload(envelope: string): string {
  return JSON.stringify({
    aps: { alert: { title: "Toodo", body: "New notification" }, "mutable-content": 1, sound: "default" },
    e: envelope,
  });
}

/** The HTTP/2 request APNs takes for `message` to `device`; Apple assigns the `apns-id`. */
export function apnsRequest(
  config: ApnsConfig,
  device: Device,
  message: PushMessage,
  jwt: string,
  nowSeconds: number,
): { readonly url: string; readonly init: RequestInit } {
  const headers: Record<string, string> = {
    authorization: `bearer ${jwt}`,
    "apns-topic": config.topic,
    "apns-push-type": "alert",
    "apns-priority": message.urgency === "high" ? "10" : "5",
    "apns-expiration": String(nowSeconds + message.ttl),
    "content-type": "application/json",
  };
  if (message.collapse !== undefined) headers["apns-collapse-id"] = message.collapse;
  return {
    url: `https://${APNS_HOSTS[device.environment]}/3/device/${device.token}`,
    init: { method: "POST", headers, body: apnsPayload(message.envelope) },
  };
}

/** The `reason` of an APNs error body, or empty when it has none. */
function reasonOf(body: string): string {
  const parsed = jsonOf(body);
  return typeof parsed === "object" && parsed !== null && typeof (parsed as { reason?: unknown }).reason === "string"
    ? (parsed as { reason: string }).reason
    : "";
}

/** APNs' answer as the gateway's: undefined for `200`, `gone` for a token APNs no longer knows. */
export function apnsOutcome(status: number, body: string): Failure | undefined {
  if (status === 200) return undefined;
  const reason = reasonOf(body);
  if (status === 410 || (status === 400 && GONE_REASONS.has(reason))) return failure("gone", `APNs answered ${status} ${reason}`.trim());
  if (status === 429) return failure("rate_limited", `APNs answered 429 ${reason}`.trim());
  return failure("provider", `APNs answered ${status} ${reason}`.trim());
}

/**
 * Sends to APNs with token authentication: an ES256 JWT of the team and key id, minted at most every
 * `APNS_TOKEN_REFRESH_MS` per isolate and dropped early when APNs calls it expired or invalid.
 */
export class Apns implements Provider {
  readonly #config: ApnsConfig;
  readonly #fetch: Fetch;
  readonly #clock: () => number;
  #key: Promise<CryptoKey> | undefined;
  #token: { readonly jwt: string; readonly at: number } | undefined;

  constructor(config: ApnsConfig, fetcher: Fetch = globalFetch, clock: () => number = Date.now) {
    this.#config = config;
    this.#fetch = fetcher;
    this.#clock = clock;
  }

  async #jwt(now: number): Promise<string> {
    if (this.#token !== undefined && now - this.#token.at < APNS_TOKEN_REFRESH_MS) return this.#token.jwt;
    this.#key ??= importApnsKey(this.#config.keyPem);
    const jwt = await signJwt(
      { alg: "ES256", kid: this.#config.keyId },
      { iss: this.#config.teamId, iat: Math.floor(now / 1000) },
      await this.#key,
      { name: "ECDSA", hash: "SHA-256" },
    );
    this.#token = { jwt, at: now };
    return jwt;
  }

  async send(device: Device, message: PushMessage): Promise<Failure | undefined> {
    const now = this.#clock();
    let jwt: string;
    try {
      jwt = await this.#jwt(now);
    } catch (error) {
      return failure("unavailable", `the APNs key cannot sign: ${describe(error)}`);
    }
    const { url, init } = apnsRequest(this.#config, device, message, jwt, Math.floor(now / 1000));
    let response: Response;
    try {
      response = await this.#fetch(url, init);
    } catch (error) {
      return failure("provider", `APNs unreachable: ${describe(error)}`);
    }
    const body = await response.text();
    if (response.status === 403 && TOKEN_REASONS.has(reasonOf(body))) this.#token = undefined;
    return apnsOutcome(response.status, body);
  }
}

async function importApnsKey(pem: string): Promise<CryptoKey> {
  const der = pemToDer(pem);
  if (der === undefined) throw new Error("APNS_KEY_P8 is not a PEM");
  return crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}
