import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { ascii, concat, fromBase64Url, hostIdOf, sha256, toBase64Url, verifyEd25519 } from "./wire.ts";

/**
 * Relay passes (contract "Relay passes"): a pass is this relay's HMAC over a host key that answered its uplink
 * challenge; a proof is that pass with the host's signature over one upgrade. A valid proof moves the upgrade from the
 * per-source limit to a per-key one.
 */

export const PASS_BYTES = 58;
const PROOF_BODY_BYTES = 1 + PASS_BYTES + 32 + 8 + 16;
const PROOF_BYTES = PROOF_BODY_BYTES + 64;
const PASS_CONTEXT = "doriface-relay-pass-v1";
const PROOF_CONTEXT = "doriface-relay-proof-v1";
export const DEFAULT_PASS_TTL_S = 30 * 24 * 60 * 60;
export const DEFAULT_PROOF_WINDOW_S = 120;
export const DEFAULT_PASS_REQUEST_S = 60;

export interface PassKeys {
  readonly current: number;
  readonly keys: ReadonlyMap<number, CryptoKey>;
}

export type PassState =
  | { readonly state: "off" }
  | { readonly state: "misconfigured" }
  /** The key store did not answer: passes are served as the clock alone, and proofs count as absent. */
  | { readonly state: "unavailable" }
  | { readonly state: "on"; readonly keys: PassKeys };

/** The relay's own pass key, made on first use and kept, for a deployment without `PASS_KEYS`. */
export class PassKeyStore extends DurableObject<Env> {
  async key(): Promise<string> {
    const kept = await this.ctx.storage.get<string>("key");
    if (kept !== undefined) return kept;
    const made = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    await this.ctx.storage.put("key", made);
    return made;
  }
}

const parsed = new Map<string, Promise<PassState>>();

/** The pass keys: `PASS_KEYS` when it is set, else the key store's key as kid 1. Parsed once per isolate. */
export async function passKeys(env: Env): Promise<PassState> {
  if (env.PASS_KEYS_UNAVAILABLE === "1") return { state: "unavailable" };
  let text = env.PASS_KEYS;
  if (text === undefined || text.trim() === "") {
    try {
      text = `1:${await env.PASS_STORE.get(env.PASS_STORE.idFromName("pass-keys")).key()}`;
    } catch {
      return { state: "unavailable" };
    }
  }
  let state = parsed.get(text);
  if (state === undefined) {
    state = readPassKeys(text);
    parsed.set(text, state);
  }
  return state;
}

/**
 * `PASS_KEYS` is `kid:base64url-key` entries separated by commas; the first one signs new passes, every one listed is
 * accepted. Each key is at least 32 bytes and each kid is 0-255 and listed once. A lone key without a kid is kid 1.
 */
export async function readPassKeys(text: string | undefined): Promise<PassState> {
  if (text === undefined || text.trim() === "") return { state: "off" };
  const keys = new Map<number, CryptoKey>();
  let current: number | undefined;
  for (const entry of text.split(",")) {
    const match = /^\s*(?:(\d{1,3}):)?([A-Za-z0-9_-]+)=*\s*$/.exec(entry);
    const kid = match === null ? Number.NaN : Number(match[1] ?? 1);
    const raw = match?.[2] === undefined ? undefined : fromBase64Url(match[2]);
    if (!Number.isInteger(kid) || kid > 255 || raw === undefined || raw.byteLength < 32 || keys.has(kid))
      return { state: "misconfigured" };
    keys.set(kid, await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
    current ??= kid;
  }
  return current === undefined ? { state: "off" } : { state: "on", keys: { current, keys } };
}

const u32 = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};

export const u64 = (value: number): Uint8Array => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(Math.floor(value)));
  return out;
};

const macInput = (relayOrigin: string, head: Uint8Array): Uint8Array =>
  concat(ascii(PASS_CONTEXT + relayOrigin), head);

export async function issuePass(
  keys: PassKeys,
  relayOrigin: string,
  signPub: Uint8Array,
  nowMs: number,
  ttlS: number,
): Promise<Uint8Array> {
  const key = keys.keys.get(keys.current);
  if (key === undefined) throw new Error("the current pass kid has no key");
  const issuedAt = Math.floor(nowMs / 1000);
  const head = concat(
    new Uint8Array([1, keys.current]),
    u32(issuedAt),
    u32(issuedAt + ttlS),
    (await sha256(signPub)).subarray(0, 16),
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, macInput(relayOrigin, head)));
  return concat(head, mac);
}

export interface Proven {
  /** The prover's hostId: the per-key limit and the pending groups use it. */
  readonly hostId: string;
  /** Hex of the proof's nonce, for the replay check at the target. */
  readonly nonce: string;
}

/**
 * Checks a proof for an upgrade of `role` to `target`: lengths and versions, an accepted kid, the pass's expiry, the
 * proof's clock, the MAC, that the pass names this key, the signature, and for an uplink that the key is the
 * target's. Undefined when any check fails. The replay check is the target Durable Object's.
 */
export async function verifyProof(
  keys: PassKeys,
  proof: string,
  relayOrigin: string,
  role: "host" | "client",
  target: string,
  nowMs: number,
  windowS: number,
): Promise<Proven | undefined> {
  const bytes = fromBase64Url(proof);
  if (bytes === undefined || bytes.byteLength !== PROOF_BYTES || bytes[0] !== 1) return undefined;
  const pass = bytes.subarray(1, 1 + PASS_BYTES);
  if (pass[0] !== 1) return undefined;
  const key = keys.keys.get(pass[1] ?? -1);
  if (key === undefined) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const expiresAt = view.getUint32(1 + 6);
  if (nowMs >= expiresAt * 1000) return undefined;
  const ts = Number(view.getBigUint64(1 + PASS_BYTES + 32));
  if (Math.abs(ts - nowMs) > windowS * 1000) return undefined;
  const signPub = bytes.slice(1 + PASS_BYTES, 1 + PASS_BYTES + 32);
  const macOk = await crypto.subtle.verify(
    "HMAC",
    key,
    pass.subarray(26, PASS_BYTES),
    macInput(relayOrigin, pass.subarray(0, 26)),
  );
  if (!macOk) return undefined;
  const digest = await sha256(signPub);
  if (!digest.subarray(0, 16).every((byte, index) => byte === pass[10 + index])) return undefined;
  const body = bytes.subarray(0, PROOF_BODY_BYTES);
  const zero = new Uint8Array([0]);
  const message = concat(ascii(PROOF_CONTEXT + relayOrigin), zero, ascii(role), zero, ascii(target), zero, body);
  if (!(await verifyEd25519(signPub, bytes.subarray(PROOF_BODY_BYTES), message))) return undefined;
  const hostId = await hostIdOf(signPub);
  if (role === "host" && hostId !== target) return undefined;
  const nonce = bytes.subarray(1 + PASS_BYTES + 32 + 8, PROOF_BODY_BYTES);
  return { hostId, nonce: [...nonce].map((byte) => byte.toString(16).padStart(2, "0")).join("") };
}
