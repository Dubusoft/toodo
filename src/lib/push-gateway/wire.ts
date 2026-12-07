// The wire contract between a Toodo server and the Dubusoft push gateway (`push/`, docs/push-gateway.md): the
// routes, their bodies, and the request signature. Both ends import this file, so it uses WebCrypto only.
//
// A server proves itself with its own Ed25519 key, with no signup: the gateway derives the server's id from the key
// on every request, and a server can address only the device handles it registered. The gateway never sees what a
// notification says: the server seals the alert to the device's X25519 key (`envelope.ts`) and the gateway forwards
// the sealed bytes to APNs or FCM as they are.

import { concat, fromBase64Url, hostIdOf, sha256, toBase64Url, utf8 } from "../relay/wire.ts";

export const PUSH_PROTOCOL = "toodo-push/1";

/** The gateway a server uses unless `TOODO_PUSH_GATEWAY` names another (or `off`). */
export const DEFAULT_PUSH_GATEWAY = "https://push.toodo.dev";

/** The provider a native device's token belongs to. */
export type NativePlatform = "apns" | "fcm";

/** APNs keeps a development and a production environment, each with its own tokens; FCM has one. */
export type ApnsEnvironment = "production" | "sandbox";

/** The request headers that carry a server's signature. */
export const SignatureHeader = {
  /** The server's Ed25519 public key, base64url (32 bytes). */
  key: "x-toodo-push-key",
  /** Unix seconds when the server signed. */
  time: "x-toodo-push-time",
  /** 16 random bytes, base64url, never reused within `MAX_CLOCK_SKEW_SECONDS`. */
  nonce: "x-toodo-push-nonce",
  /** Ed25519 signature over `signedRequest(...)`, base64url (64 bytes). */
  signature: "x-toodo-push-signature",
} as const;

/** How far a request's time may be from the gateway's clock. */
export const MAX_CLOCK_SKEW_SECONDS = 120;
export const NONCE_BYTES = 16;

/** Sealed notifications larger than this are refused: APNs takes 4096 bytes in all, and the envelope travels as
 * base64url (4/3 longer) beside the aps dictionary, so 2900 bytes leave room for both. */
export const MAX_ENVELOPE_BYTES = 2900;

/** A server's id at the gateway: the same derivation as a relay host id, from the push key. */
export const serverIdOf = hostIdOf;

/** What a server signs for one request: method, path, time, nonce, and the SHA-256 of the body. */
export async function signedRequest(
  method: string,
  path: string,
  time: number,
  nonce: string,
  body: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  return concat(utf8(`${PUSH_PROTOCOL}\0${method.toUpperCase()}\0${path}\0${time}\0${nonce}\0`), await sha256(body));
}

/** `POST /v1/devices`: registers a device token for the signing server. Registering the same token again returns the
 * same handle. */
export type RegisterDevice = {
  readonly platform: NativePlatform;
  /** The APNs device token (hex) or the FCM registration token. */
  readonly token: string;
  /** APNs only; defaults to `production`. */
  readonly environment?: ApnsEnvironment;
};

/** The answer to `POST /v1/devices`. */
export type RegisteredDevice = {
  /** Opaque and random; the server sends to it and deletes it. */
  readonly handle: string;
};

/** `POST /v1/push`: one sealed notification for one of the signing server's handles. */
export type PushMessage = {
  readonly handle: string;
  /** Unique per notification; the gateway drops a repeat it has already taken. */
  readonly id: string;
  readonly urgency: "high" | "normal";
  /** Seconds the provider may hold the message while the device is offline. */
  readonly ttl: number;
  /** Replaces an earlier notification with the same value on the device; opaque to the gateway. */
  readonly collapse?: string;
  /** The sealed alert (`envelope.ts`), base64url. */
  readonly envelope: string;
};

/** The gateway's error body on any non-2xx answer. */
export type GatewayError = {
  /**
   * `gone`: the provider no longer knows the token (410, the server forgets the device).
   * `rate_limited`: too many requests (429). `unauthorized`: bad signature, time or nonce (401).
   * `not_found`: no such handle for this server (404). `invalid`: a malformed body (400).
   * `unavailable`: the platform is not configured at this gateway (503). `provider`: APNs or FCM failed (502).
   */
  readonly error: "gone" | "rate_limited" | "unauthorized" | "not_found" | "invalid" | "unavailable" | "provider";
  readonly message?: string;
};

export const HANDLE_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** `DELETE /v1/devices/<handle>`. */
export const devicePath = (handle: string): string => `/v1/devices/${handle}`;

export { fromBase64Url, toBase64Url };
