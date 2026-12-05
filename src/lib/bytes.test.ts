// @vitest-environment node
import { describe, expect, it } from "vitest";
import { verifyEd25519 } from "./bytes";

const text = (value: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(value);

async function signed(): Promise<{ publicKey: Uint8Array<ArrayBuffer>; signature: Uint8Array<ArrayBuffer>; message: Uint8Array<ArrayBuffer> }> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const message = text("a signed message");
  return {
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    signature: new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, message)),
    message,
  };
}

describe("verifyEd25519", () => {
  it("accepts a valid signature", async () => {
    const { publicKey, signature, message } = await signed();
    expect(await verifyEd25519(publicKey, signature, message)).toBe(true);
  });

  it("resolves false, without throwing, for a public key of the wrong length", async () => {
    const { publicKey, signature, message } = await signed();
    expect(await verifyEd25519(publicKey.slice(0, 31), signature, message)).toBe(false);
    expect(await verifyEd25519(new Uint8Array(33), signature, message)).toBe(false);
    expect(await verifyEd25519(new Uint8Array(0), signature, message)).toBe(false);
  });

  it("resolves false, without throwing, for a signature of the wrong length", async () => {
    const { publicKey, signature, message } = await signed();
    expect(await verifyEd25519(publicKey, signature.slice(0, 63), message)).toBe(false);
    expect(await verifyEd25519(publicKey, new Uint8Array(65), message)).toBe(false);
  });
});
