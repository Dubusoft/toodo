/**
 * The wire format of Toodo's relay protocol, `toodo-relay/1` (docs/relay.md): the frames a host's uplink and the relay
 * exchange, the frames inside an end-to-end session, the limits, and the close codes. The relay Worker (`relay/`), the
 * host (`host/src/relay/`), and clients share it, so it imports nothing and runs in browsers, Bun, and Workers.
 */

export const PROTOCOL = "toodo-relay/1";

/** Frames on a host's uplink: `[type u8][session u32 BE][payload]`. */
export const Mux = {
  /** Relay to host: a client opened a session; the payload is the client's address (UTF-8), possibly empty. */
  Open: 1,
  /** Both ways: one message of the session's client WebSocket. */
  Data: 2,
  /** Both ways: the session ended; the payload is a close code (u16 BE) and an optional UTF-8 reason. */
  Close: 3,
  /** Both ways: the total bytes of DATA this side has received on the session so far (u64 BE). */
  Ack: 4,
  /** Relay to host on session 0: the uplink is authenticated and linked; the payload is the account's handle. */
  Ready: 5,
} as const;

/** Frames inside a session's encrypted channel: `[type u8][stream u32 BE][payload]`. */
export const Frame = {
  /** Client to host: a request head, JSON {@link RequestHead}. */
  Request: 1,
  /** Host to client: a response head, JSON {@link ResponseHead}. */
  Response: 2,
  /** Both ways: a chunk of the stream's body. */
  Body: 3,
  /** Both ways: the sender's body is complete. */
  End: 4,
  /** Both ways: the stream is abandoned; the payload is a UTF-8 reason. */
  Reset: 5,
} as const;

export type RequestHead = {
  readonly method: string;
  /** Path and query, starting with `/`. */
  readonly path: string;
  readonly headers: readonly (readonly [string, string])[];
};

export type ResponseHead = {
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
};

export const HEADER_BYTES = 5;
/** A Noise message, and so every client WebSocket message, is at most 65535 bytes. */
export const MAX_MESSAGE_BYTES = 65535;
/** The Noise authentication tag each transport message carries. */
export const TAG_BYTES = 16;
/** The largest body chunk one transport message carries. */
export const MAX_CHUNK_BYTES = MAX_MESSAGE_BYTES - TAG_BYTES - HEADER_BYTES;
/** DATA bytes one side of a session may have sent and not yet seen acknowledged. */
export const SESSION_WINDOW_BYTES = 256 * 1024;
/**
 * A receiver acknowledges once it has this many DATA bytes it has not acknowledged yet. What it leaves unacknowledged
 * stays under this step, so the window keeps room for a whole message past it; a larger step means fewer acks.
 */
export const ACK_STEP_BYTES = 128 * 1024;
export const MAX_SESSIONS = 64;
export const MAX_STREAMS = 100;
export const CHALLENGE_BYTES = 32;
export const SIGN_PUBLIC_BYTES = 32;
export const SIGNATURE_BYTES = 64;

export const CloseCode = {
  Normal: 1000,
  ProtocolError: 4400,
  NotLinked: 4401,
  AuthFailed: 4403,
  HostOffline: 4404,
  Timeout: 4408,
  UplinkReplaced: 4409,
  TooBig: 4413,
  RateLimited: 4429,
} as const;

/** A code `WebSocket.close()` accepts; anything else (1005, 1006, ...) is sent as a normal close. */
export function sendableCloseCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
}

/** The base32 of 16 bytes: 26 characters, the last one carrying 3 bits. */
export const HOST_ID_PATTERN = /^[a-z2-7]{25}[aeimquy4]$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const utf8 = (text: string): Uint8Array => encoder.encode(text);
export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes);

export function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export function frame(type: number, id: number, payload: Uint8Array = new Uint8Array()): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, type);
  view.setUint32(1, id);
  out.set(payload, HEADER_BYTES);
  return out;
}

export type Parsed = { readonly type: number; readonly id: number; readonly payload: Uint8Array };

export function readFrame(bytes: Uint8Array): Parsed | undefined {
  if (bytes.byteLength < HEADER_BYTES) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { type: view.getUint8(0), id: view.getUint32(1), payload: bytes.subarray(HEADER_BYTES) };
}

export function closePayload(code: number, reason = ""): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, code);
  return concat(out, utf8(reason.slice(0, 120)));
}

export function readClose(payload: Uint8Array): { readonly code: number; readonly reason: string } | undefined {
  if (payload.byteLength < 2) return undefined;
  return {
    code: new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0),
    reason: fromUtf8(payload.subarray(2)),
  };
}

export function u64(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

/** A u64 that fits a safe integer, or undefined for any other payload. */
export function readU64(payload: Uint8Array): number | undefined {
  if (payload.byteLength !== 8) return undefined;
  const value = new DataView(payload.buffer, payload.byteOffset, 8).getBigUint64(0);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(value);
}

/** A client's acknowledgment on its WebSocket: `a:<total>`, a decimal integer without leading zeros. */
export function readAckText(text: string): number | undefined {
  const digits = /^a:(0|[1-9][0-9]{0,15})$/.exec(text)?.[1];
  if (digits === undefined) return undefined;
  const total = Number(digits);
  return Number.isSafeInteger(total) ? total : undefined;
}

export const ackText = (total: number): string => `a:${total}`;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export function base32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return undefined;
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** A host's id: the base32 of the first 16 bytes of the SHA-256 of its Ed25519 public key. */
export async function hostIdOf(signPublic: Uint8Array): Promise<string> {
  return base32((await sha256(Uint8Array.from(signPublic))).subarray(0, 16));
}

/** What a host signs to answer its uplink's challenge. */
export const uplinkSigned = (relayOrigin: string, hostId: string, challenge: Uint8Array): Uint8Array<ArrayBuffer> =>
  concat(utf8(`${PROTOCOL} uplink\0${relayOrigin}\0${hostId}\0`), challenge);

/** What a host signs to vouch for the Noise static key it answers sessions with. */
export const staticSigned = (hostId: string, noiseStatic: Uint8Array): Uint8Array<ArrayBuffer> =>
  concat(utf8(`${PROTOCOL} static\0${hostId}\0`), noiseStatic);

/** The Noise prologue of a session to `hostId`: both ends must agree on it, or the handshake fails. */
export const prologue = (hostId: string): Uint8Array => utf8(`${PROTOCOL}\0${hostId}`);

/**
 * The origin hosts sign over: `wss://host[:port]` of the URL the uplink reached, the default port omitted, plain
 * `ws://` for a relay served over HTTP (local runs).
 */
export function relayOriginOf(url: URL): string {
  return `${url.protocol === "https:" || url.protocol === "wss:" ? "wss" : "ws"}://${url.host}`;
}
