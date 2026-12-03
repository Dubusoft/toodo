// The sealed envelope a Toodo server sends a native device through the push gateway (`wire.ts`): the alert, readable
// only by the device that registered the X25519 public key it is sealed to. The gateway and APNs or FCM carry it as
// opaque bytes. The iOS and Android apps open it, so the format is fixed here byte for byte (`toodo-push/1`):
//
//   envelope = ephemeralPublic (32 bytes) || ciphertext || tag (16 bytes)
//
// - The sender makes a fresh X25519 key pair for every envelope; `ephemeralPublic` is its public key.
// - shared = X25519(ephemeralSecret, devicePublic), the 32-byte RFC 7748 output. An all-zero result (a low-order
//   device key) is refused.
// - key (32 bytes) || iv (12 bytes) = HKDF-SHA256(ikm = shared, salt = ephemeralPublic || devicePublic,
//   info = UTF-8 "toodo-push/1 envelope", length = 44).
// - ciphertext || tag = AES-256-GCM(key, iv, plaintext), with no additional data and a 128-bit tag.
//
// The device opens it with its X25519 secret: shared = X25519(deviceSecret, ephemeralPublic), the same HKDF, then
// AES-256-GCM decryption, which fails on any changed byte. A key and iv are never reused, because each envelope has
// its own ephemeral key. The plaintext a server seals is the UTF-8 JSON of the notification, as the web app's service
// worker receives it.
//
// It runs on WebCrypto and @noble/curves only, so browsers, Bun, and Workers share it.

import { x25519 } from "@noble/curves/ed25519.js";

/** The length of an X25519 public or secret key. */
export const ENVELOPE_KEY_BYTES = 32;
/** The AES-GCM tag at the end of every envelope. */
export const ENVELOPE_TAG_BYTES = 16;
/** The HKDF info that binds the derived key to this format. */
export const ENVELOPE_INFO = "toodo-push/1 envelope";

const KEY_AND_IV_BITS = (32 + 12) * 8;

/** A copy of `bytes` on an `ArrayBuffer` of its own, as WebCrypto takes. */
const own = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => Uint8Array.from(bytes);

function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** The AES-256-GCM key and iv of an envelope from its X25519 shared secret and the two public keys. */
async function envelopeKey(
  shared: Uint8Array,
  ephemeralPublic: Uint8Array,
  devicePublic: Uint8Array,
): Promise<{ key: CryptoKey; iv: Uint8Array<ArrayBuffer> }> {
  const ikm = await crypto.subtle.importKey("raw", own(shared), "HKDF", false, ["deriveBits"]);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: concat(ephemeralPublic, devicePublic),
        info: new TextEncoder().encode(ENVELOPE_INFO),
      },
      ikm,
      KEY_AND_IV_BITS,
    ),
  );
  const key = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
  return { key, iv: bits.slice(32) };
}

/**
 * Seals `plaintext` to the device's X25519 public key. Throws when `devicePublicKey` is not 32 bytes or is a
 * low-order point, which no device generates and which would make the key known to anyone.
 */
export async function sealEnvelope(devicePublicKey: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (devicePublicKey.byteLength !== ENVELOPE_KEY_BYTES) {
    throw new Error(`a device push key is ${ENVELOPE_KEY_BYTES} bytes, not ${devicePublicKey.byteLength}`);
  }
  const ephemeralSecret = x25519.utils.randomSecretKey();
  const ephemeralPublic = x25519.getPublicKey(ephemeralSecret);
  // Throws for a low-order device key, whose shared secret is all zeros.
  const shared = x25519.getSharedSecret(ephemeralSecret, devicePublicKey);
  const { key, iv } = await envelopeKey(shared, ephemeralPublic, devicePublicKey);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, own(plaintext)));
  return concat(ephemeralPublic, sealed);
}

/** Opens an envelope with the device's X25519 secret key; `null` when it was not sealed to this key, is cut short, or
 * any byte of it changed. */
export async function openEnvelope(deviceSecretKey: Uint8Array, envelope: Uint8Array): Promise<Uint8Array<ArrayBuffer> | null> {
  if (deviceSecretKey.byteLength !== ENVELOPE_KEY_BYTES) return null;
  if (envelope.byteLength < ENVELOPE_KEY_BYTES + ENVELOPE_TAG_BYTES) return null;
  const ephemeralPublic = envelope.slice(0, ENVELOPE_KEY_BYTES);
  try {
    const shared = x25519.getSharedSecret(deviceSecretKey, ephemeralPublic);
    const { key, iv } = await envelopeKey(shared, ephemeralPublic, x25519.getPublicKey(deviceSecretKey));
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, own(envelope.subarray(ENVELOPE_KEY_BYTES))));
  } catch {
    return null;
  }
}
