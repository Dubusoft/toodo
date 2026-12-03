import {
  type ApnsEnvironment,
  fromBase64Url,
  HANDLE_PATTERN,
  MAX_ENVELOPE_BYTES,
  type NativePlatform,
  type PushMessage,
} from "../../src/lib/push-gateway/wire.ts";
import { fail, ok, type Outcome } from "./errors.ts";

/** A `RegisterDevice` as the gateway stores it: APNs tokens in lower-case hex, FCM devices without an environment. */
export type Registration = { readonly platform: NativePlatform; readonly token: string; readonly environment: ApnsEnvironment };

/** The longest a provider holds a message: FCM's limit of 28 days. */
export const MAX_TTL_SECONDS = 28 * 24 * 60 * 60;
/** APNs' limit on `apns-collapse-id`. */
export const MAX_COLLAPSE_BYTES = 64;
const MAX_ID_LENGTH = 128;

const APNS_TOKEN = /^[0-9a-fA-F]{64,200}$/;
/** FCM registration tokens are printable ASCII without spaces (base64url and a colon today). */
const FCM_TOKEN = /^[\x21-\x7e]{1,4096}$/;

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Validates a `POST /v1/devices` body. Same token, same registration: a token's case or an FCM environment does not
 * make a second device. */
export function parseRegister(value: unknown): Outcome<Registration> {
  const body = objectOf(value);
  if (body === undefined) return fail("invalid", "the body is not a JSON object");
  const { platform, token, environment } = body;
  if (platform !== "apns" && platform !== "fcm") return fail("invalid", "platform must be apns or fcm");
  if (environment !== undefined && environment !== "production" && environment !== "sandbox")
    return fail("invalid", "environment must be production or sandbox");
  if (platform === "apns") {
    if (typeof token !== "string" || !APNS_TOKEN.test(token)) return fail("invalid", "token is not an APNs device token");
    return ok({ platform, token: token.toLowerCase(), environment: environment ?? "production" });
  }
  if (typeof token !== "string" || !FCM_TOKEN.test(token)) return fail("invalid", "token is not an FCM registration token");
  return ok({ platform, token, environment: "production" });
}

/** Validates a `POST /v1/push` body, the sealed envelope within `MAX_ENVELOPE_BYTES` once decoded. */
export function parsePush(value: unknown): Outcome<PushMessage> {
  const body = objectOf(value);
  if (body === undefined) return fail("invalid", "the body is not a JSON object");
  const { handle, id, urgency, ttl, collapse, envelope } = body;
  if (typeof handle !== "string" || !HANDLE_PATTERN.test(handle)) return fail("invalid", "handle is malformed");
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_ID_LENGTH) return fail("invalid", "id is malformed");
  if (urgency !== "high" && urgency !== "normal") return fail("invalid", "urgency must be high or normal");
  if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl < 0 || ttl > MAX_TTL_SECONDS)
    return fail("invalid", `ttl must be whole seconds from 0 to ${MAX_TTL_SECONDS}`);
  if (collapse !== undefined && (typeof collapse !== "string" || collapse === "" || new TextEncoder().encode(collapse).byteLength > MAX_COLLAPSE_BYTES))
    return fail("invalid", `collapse must be 1 to ${MAX_COLLAPSE_BYTES} bytes`);
  const sealed = typeof envelope === "string" ? fromBase64Url(envelope) : undefined;
  if (typeof envelope !== "string" || sealed === undefined || sealed.byteLength === 0)
    return fail("invalid", "envelope is not base64url");
  if (sealed.byteLength > MAX_ENVELOPE_BYTES) return fail("invalid", `envelope is larger than ${MAX_ENVELOPE_BYTES} bytes`);
  return ok(collapse === undefined ? { handle, id, urgency, ttl, envelope } : { handle, id, urgency, ttl, collapse, envelope });
}
