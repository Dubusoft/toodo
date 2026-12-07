// @vitest-environment node
import { describe, expect, it } from "vitest";
import { x25519 } from "@noble/curves/ed25519.js";
import { ENVELOPE_INFO, ENVELOPE_KEY_BYTES, ENVELOPE_TAG_BYTES, openEnvelope, sealEnvelope } from "./envelope";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

function device(): { secret: Uint8Array; public: Uint8Array } {
  const secret = x25519.utils.randomSecretKey();
  return { secret, public: x25519.getPublicKey(secret) };
}

describe("push envelope", () => {
  it("opens with the device's secret what was sealed to its public key", async () => {
    const phone = device();
    const plaintext = text('{"title":"Toodo","body":"A task is awaiting completion","tag":"completion-7"}');
    const envelope = await sealEnvelope(phone.public, plaintext);
    expect(envelope.byteLength).toBe(ENVELOPE_KEY_BYTES + plaintext.byteLength + ENVELOPE_TAG_BYTES);
    expect(await openEnvelope(phone.secret, envelope)).toEqual(plaintext);
    // A fresh ephemeral key every time: the same alert never seals to the same bytes.
    const again = await sealEnvelope(phone.public, plaintext);
    expect(again.subarray(0, ENVELOPE_KEY_BYTES)).not.toEqual(envelope.subarray(0, ENVELOPE_KEY_BYTES));
    expect(await openEnvelope(phone.secret, again)).toEqual(plaintext);
  });

  it("follows the documented derivation, so the apps can open it", async () => {
    const phone = device();
    const plaintext = text("hello");
    const envelope = await sealEnvelope(phone.public, plaintext);
    const ephemeralPublic = envelope.slice(0, ENVELOPE_KEY_BYTES);
    const shared = x25519.getSharedSecret(phone.secret, ephemeralPublic);
    const salt = Uint8Array.from([...ephemeralPublic, ...phone.public]);
    const ikm = await crypto.subtle.importKey("raw", Uint8Array.from(shared), "HKDF", false, ["deriveBits"]);
    const bits = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: Uint8Array.from(text(ENVELOPE_INFO)) }, ikm, 44 * 8),
    );
    const key = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-GCM", false, ["decrypt"]);
    const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bits.slice(32) }, key, envelope.slice(ENVELOPE_KEY_BYTES));
    expect(new Uint8Array(opened)).toEqual(plaintext);
  });

  it("refuses a changed, cut, or misaddressed envelope", async () => {
    const phone = device();
    const envelope = await sealEnvelope(phone.public, text("secret alert"));
    for (const at of [0, ENVELOPE_KEY_BYTES, envelope.byteLength - 1]) {
      const tampered = envelope.slice();
      tampered[at]! ^= 1;
      expect(await openEnvelope(phone.secret, tampered)).toBeNull();
    }
    expect(await openEnvelope(phone.secret, envelope.slice(0, ENVELOPE_KEY_BYTES + ENVELOPE_TAG_BYTES - 1))).toBeNull();
    expect(await openEnvelope(device().secret, envelope)).toBeNull();
    expect(await openEnvelope(phone.secret.slice(1), envelope)).toBeNull();
  });

  it("refuses to seal to a key of the wrong length or a low-order point", async () => {
    await expect(sealEnvelope(new Uint8Array(31), text("x"))).rejects.toThrow();
    await expect(sealEnvelope(new Uint8Array(32), text("x"))).rejects.toThrow();
  });
});
