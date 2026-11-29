/**
 * The relay's side of Doriterm's transport contract (docs/transport.md, "Relay"): the multiplexing frame between the
 * relay and a host uplink, the limits, the close codes, and the host identity checks.
 */

export const MuxType = { Open: 1, Data: 2, Close: 3, PairSlot: 4, PairSlotAck: 5, Credit: 6, Pass: 7 } as const;

export const MUX_HEADER_BYTES = 5;
export const CHALLENGE_BYTES = 32;
export const AUTH_ANSWER_BYTES = 32 + 64;
/** Every relay WebSocket message is at most 1 MiB, uplink frames included. */
export const RELAY_MESSAGE_CAP = 1024 * 1024;
/** The largest client message: its uplink DATA frame must fit the cap with the mux header. */
export const MAX_SESSION_SEND_BYTES = RELAY_MESSAGE_CAP - MUX_HEADER_BYTES;
/** `sent - acked` a socket may reach (on a host uplink, for DATA). */
export const MAX_UNACKED_BYTES = 4 * 1024 * 1024;
/** Room above the uplink's DATA window for the relay's own frames. */
export const CONTROL_RESERVE_BYTES = 64 * 1024;
/** A session with at most this many DATA bytes unacked on the uplink, its message included, is light. */
export const LIGHT_SESSION_BYTES = 16 * 1024;
/** Acks and credit move in steps of this many bytes. */
export const CREDIT_STEP_BYTES = 64 * 1024;
/** The DATA a session may send before the host's first DATA on it. */
export const PENDING_SEND_BYTES = 64 * 1024;
/** A session where both ends asked for credit keeps at most this much in flight. */
export const SESSION_WINDOW_BYTES = 512 * 1024;
export const MAX_ACTIVE_SESSIONS = 32;
export const MAX_PENDING_SESSIONS = 8;

export const CloseCode = {
  Normal: 1000,
  UnsupportedData: 1003,
  MessageTooBig: 1009,
  RelayProtocolError: 4402,
  RelayAuthFailed: 4403,
  HostOffline: 4404,
  IdleTimeout: 4408,
  UplinkReplaced: 4409,
  PairSlotUnknown: 4410,
  PassRefused: 4412,
  RateLimited: 4429,
} as const;

/** A code `WebSocket.close()` accepts; anything else (1005, 1006, ...) is sent as a normal close. */
export function sendableCloseCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) || (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006)
    ? code
    : 1000;
}

/**
 * Accepts an upgrade only to close it with `code`, so the dialer reads the code instead of a failed handshake. The
 * socket is not hibernatable: workerd delivers the close of a hibernatable socket that never received a frame about
 * 10 s late (cloudflare/workerd#7566).
 */
export function refuse(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  return new Response(null, { status: 101, webSocket: pair[0] });
}

export const PAIR_SLOT_PATTERN = /^[0-9A-HJKMNP-TV-Z]{3}$/;
export const HOST_ID_PATTERN = /^[a-z2-7]{25}[aeimquy4]$/;
export const PairSlotAckStatus = { Registered: 0, Taken: 1, Malformed: 2 } as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function frame(type: number, sessionId: number, payload: Uint8Array = new Uint8Array()): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(MUX_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, type);
  view.setUint32(1, sessionId, true);
  out.set(payload, MUX_HEADER_BYTES);
  return out;
}

export const openFrame = (sessionId: number, pairSlot?: string): Uint8Array<ArrayBuffer> =>
  frame(MuxType.Open, sessionId, pairSlot === undefined ? undefined : encoder.encode(pairSlot));

export function closeFrame(sessionId: number, code: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(2);
  new DataView(payload.buffer).setUint16(0, code, true);
  return frame(MuxType.Close, sessionId, payload);
}

export function creditFrame(sessionId: number, bytes: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, bytes, true);
  return frame(MuxType.Credit, sessionId, payload);
}

export function pairSlotAckFrame(slot: string, status: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(4);
  payload[0] = status;
  payload.set(encoder.encode(slot), 1);
  return frame(MuxType.PairSlotAck, 0, payload);
}

export interface Mux {
  readonly type: number;
  readonly sessionId: number;
  readonly payload: Uint8Array;
}

export function readMux(bytes: Uint8Array): Mux | undefined {
  if (bytes.byteLength < MUX_HEADER_BYTES) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { type: view.getUint8(0), sessionId: view.getUint32(1, true), payload: bytes.subarray(MUX_HEADER_BYTES) };
}

/** The slot the first 3 bytes spell, if they spell one. */
export function slotOf(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 3) return undefined;
  const slot = decoder.decode(bytes.subarray(0, 3));
  return PAIR_SLOT_PATTERN.test(slot) ? slot : undefined;
}

export interface PairSlotRequest {
  readonly slot: string;
  readonly noiseStaticPub: Uint8Array;
  readonly expiresAt?: number;
  readonly slotSig?: Uint8Array;
}

/** A PAIR_SLOT payload of 35 or 107 bytes; undefined for any other length or an expiry above 2^53 - 1. */
export function readPairSlot(payload: Uint8Array): PairSlotRequest | undefined {
  const slot = slotOf(payload);
  if (slot === undefined) return undefined;
  if (payload.byteLength === 35) return { slot, noiseStaticPub: payload.slice(3, 35) };
  if (payload.byteLength !== 107) return undefined;
  const expiry = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getBigUint64(35);
  if (expiry > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return { slot, noiseStaticPub: payload.slice(3, 35), expiresAt: Number(expiry), slotSig: payload.slice(43, 107) };
}

/** `a:<total>`: a decimal integer without leading zeros. */
export function readAck(text: string): number | undefined {
  const digits = /^a:(0|[1-9][0-9]{0,15})$/.exec(text)?.[1];
  if (digits === undefined) return undefined;
  const total = Number(digits);
  return Number.isSafeInteger(total) ? total : undefined;
}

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

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function hostIdOf(signPub: Uint8Array): Promise<string> {
  return base32((await sha256(signPub)).subarray(0, 16));
}

export async function verifyEd25519(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
  } catch {
    return false;
  }
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export const ascii = (text: string): Uint8Array => encoder.encode(text);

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

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The origin hosts sign over: `wss://host[:port]` of the URL the request reached, the default port omitted, plain
 * `ws://` for a relay served over HTTP (local runs).
 */
export function relayOriginOf(url: URL): string {
  return `${url.protocol === "https:" ? "wss" : "ws"}://${url.host}`;
}

/**
 * The key every per-source limit uses: an IPv4 address (an IPv4-mapped IPv6 address counts as its IPv4 address), the
 * /64 prefix of an IPv6 address, the text itself when it parses as neither, and `unknown` without the header.
 */
export function sourceKey(header: string | null): string {
  if (header === null) return "unknown";
  const text = header.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(text)?.[1];
  if (mapped !== undefined) return mapped;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) return text;
  const groups = ipv6Groups(text);
  return groups === undefined ? text : `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/** The eight 16-bit groups of an IPv6 address, or undefined when it is not one. */
function ipv6Groups(text: string): number[] | undefined {
  if (!text.includes(":")) return undefined;
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (half: string): number[] | undefined => {
    if (half === "") return [];
    const parts = half.split(":");
    const groups: number[] = [];
    for (const [index, part] of parts.entries()) {
      if (index === parts.length - 1 && part.includes(".")) {
        const octets = part.split(".").map(Number);
        if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255))
          return undefined;
        groups.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0), ((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
      } else if (/^[0-9a-f]{1,4}$/i.test(part)) groups.push(Number.parseInt(part, 16));
      else return undefined;
    }
    return groups;
  };
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const missing = 8 - head.length - tail.length;
  return missing < 1 ? undefined : [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}
