import type { PushMessage } from "../../src/lib/push-gateway/wire.ts";
import { type Failure, failure } from "./errors.ts";
import { describe, type Fetch, globalFetch, jsonOf, pemToDer, type Provider, signJwt } from "./provider.ts";
import type { Device } from "./store.ts";

/** The fields of a Firebase service account JSON the gateway uses. */
export type ServiceAccount = {
  readonly projectId: string;
  readonly clientEmail: string;
  /** PKCS#8 PEM of the account's RSA key. */
  readonly privateKey: string;
  readonly tokenUri: string;
};

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
/** An access token is minted again this long before Google says it expires. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const ASSERTION_LIFETIME_SECONDS = 3600;

/** The service account in `json`, or undefined when it is missing or lacks a field the gateway needs. */
export function serviceAccountOf(json: string | undefined): ServiceAccount | undefined {
  if (json === undefined || json.trim() === "") return undefined;
  const parsed = jsonOf(json);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { project_id: projectId, client_email: clientEmail, private_key: privateKey, token_uri: tokenUri } = parsed as Record<string, unknown>;
  if (typeof projectId !== "string" || typeof clientEmail !== "string" || typeof privateKey !== "string") return undefined;
  return { projectId, clientEmail, privateKey, tokenUri: typeof tokenUri === "string" ? tokenUri : DEFAULT_TOKEN_URI };
}

/**
 * The FCM HTTP v1 `messages:send` body: a data-only message carrying the sealed envelope as `e`, which the app's
 * `FirebaseMessagingService` decrypts and posts itself.
 */
export function fcmBody(device: Device, message: PushMessage): { readonly message: Record<string, unknown> } {
  const android: Record<string, string> = { priority: message.urgency === "high" ? "HIGH" : "NORMAL", ttl: `${message.ttl}s` };
  if (message.collapse !== undefined) android["collapse_key"] = message.collapse;
  return { message: { token: device.token, data: { e: message.envelope }, android } };
}

type FcmErrorBody = {
  readonly code?: unknown;
  readonly status?: unknown;
  readonly message?: unknown;
  readonly details?: unknown;
};

/** FCM's answer as the gateway's: undefined for `200`, `gone` for a registration token FCM no longer takes. */
export function fcmOutcome(status: number, body: string): Failure | undefined {
  if (status === 200) return undefined;
  const parsed = jsonOf(body);
  const error: FcmErrorBody =
    typeof parsed === "object" && parsed !== null && typeof (parsed as { error?: unknown }).error === "object"
      ? ((parsed as { error: FcmErrorBody | null }).error ?? {})
      : {};
  const details = Array.isArray(error.details) ? (error.details as unknown[]) : [];
  const fields = details.filter((detail): detail is Record<string, unknown> => typeof detail === "object" && detail !== null);
  const errorCode = fields.map((detail) => detail["errorCode"]).find((code) => typeof code === "string");
  const text = typeof error.message === "string" ? error.message : "";
  const state = typeof error.status === "string" ? error.status : "";
  const namesToken =
    /registration token/i.test(text) ||
    fields.some(
      (detail) =>
        Array.isArray(detail["fieldViolations"]) &&
        (detail["fieldViolations"] as unknown[]).some(
          (violation) => typeof violation === "object" && violation !== null && (violation as { field?: unknown }).field === "message.token",
        ),
    );
  const summary = `FCM answered ${status} ${typeof errorCode === "string" ? errorCode : state}${text === "" ? "" : `: ${text}`}`.trim();
  if (status === 404 && (errorCode === "UNREGISTERED" || state === "NOT_FOUND")) return failure("gone", summary);
  if (status === 400 && (errorCode === "INVALID_ARGUMENT" || state === "INVALID_ARGUMENT") && namesToken) return failure("gone", summary);
  if (status === 429) return failure("rate_limited", summary);
  return failure("provider", summary.slice(0, 300));
}

/**
 * Sends with FCM HTTP v1: an OAuth 2.0 access token, minted from the service account with an RS256 JWT assertion and
 * cached per isolate until `TOKEN_MARGIN_MS` before it expires (or FCM refuses it), authorizes each `messages:send`.
 */
export class Fcm implements Provider {
  readonly #account: ServiceAccount;
  readonly #fetch: Fetch;
  readonly #clock: () => number;
  #key: Promise<CryptoKey> | undefined;
  #access: { readonly token: string; readonly until: number } | undefined;

  constructor(account: ServiceAccount, fetcher: Fetch = globalFetch, clock: () => number = Date.now) {
    this.#account = account;
    this.#fetch = fetcher;
    this.#clock = clock;
  }

  /** The access token, or the failure that kept the gateway from getting one. */
  async #accessToken(now: number): Promise<string | Failure> {
    if (this.#access !== undefined && now < this.#access.until) return this.#access.token;
    let assertion: string;
    try {
      this.#key ??= importServiceKey(this.#account.privateKey);
      const iat = Math.floor(now / 1000);
      assertion = await signJwt(
        { alg: "RS256", typ: "JWT" },
        { iss: this.#account.clientEmail, scope: SCOPE, aud: this.#account.tokenUri, iat, exp: iat + ASSERTION_LIFETIME_SECONDS },
        await this.#key,
        { name: "RSASSA-PKCS1-v1_5" },
      );
    } catch (error) {
      return failure("unavailable", `the FCM service account key cannot sign: ${describe(error)}`);
    }
    let response: Response;
    try {
      response = await this.#fetch(this.#account.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      });
    } catch (error) {
      return failure("provider", `Google sign-in unreachable: ${describe(error)}`);
    }
    const reply = jsonOf(await response.text()) as { access_token?: unknown; expires_in?: unknown } | undefined;
    if (!response.ok || typeof reply?.access_token !== "string")
      return failure("provider", `Google sign-in answered ${response.status}`);
    const lifetime = typeof reply.expires_in === "number" ? reply.expires_in : ASSERTION_LIFETIME_SECONDS;
    this.#access = { token: reply.access_token, until: now + lifetime * 1000 - TOKEN_MARGIN_MS };
    return reply.access_token;
  }

  async send(device: Device, message: PushMessage): Promise<Failure | undefined> {
    const token = await this.#accessToken(this.#clock());
    if (typeof token !== "string") return token;
    let response: Response;
    try {
      response = await this.#fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.#account.projectId)}/messages:send`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(fcmBody(device, message)),
      });
    } catch (error) {
      return failure("provider", `FCM unreachable: ${describe(error)}`);
    }
    if (response.status === 401) this.#access = undefined;
    return fcmOutcome(response.status, await response.text());
  }
}

async function importServiceKey(pem: string): Promise<CryptoKey> {
  const der = pemToDer(pem);
  if (der === undefined) throw new Error("private_key is not a PEM");
  return crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}
