import {
  fromBase64Url,
  MAX_CLOCK_SKEW_SECONDS,
  NONCE_BYTES,
  serverIdOf,
  SignatureHeader,
  signedRequest,
} from "../../src/lib/push-gateway/wire.ts";
import { fail, ok, type Outcome } from "./errors.ts";

/** A request whose signature holds: the signing server's id and the nonce its Durable Object has yet to admit. */
export type Signer = { readonly serverId: string; readonly nonce: string };

const KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

/**
 * Checks a request's server signature (wire.ts, `SignatureHeader`): an Ed25519 key, a time within
 * `MAX_CLOCK_SKEW_SECONDS` of `nowSeconds`, a 16-byte nonce, and a signature by that key over `signedRequest` of the
 * method, the path, and the body as received. The nonce is only checked for shape here; whether it was used before is
 * the server's Durable Object's call (`Store.admit`). Every refusal is the same `401 unauthorized`, its message
 * naming the part that failed.
 */
export async function verifySignature(
  headers: Headers,
  method: string,
  path: string,
  body: Uint8Array<ArrayBuffer>,
  nowSeconds: number,
): Promise<Outcome<Signer>> {
  const keyText = headers.get(SignatureHeader.key) ?? "";
  const timeText = headers.get(SignatureHeader.time) ?? "";
  const nonce = headers.get(SignatureHeader.nonce) ?? "";
  const key = fromBase64Url(keyText);
  const signature = fromBase64Url(headers.get(SignatureHeader.signature) ?? "");
  if (key?.byteLength !== KEY_BYTES) return fail("unauthorized", "missing or malformed key");
  if (signature?.byteLength !== SIGNATURE_BYTES) return fail("unauthorized", "missing or malformed signature");
  if (fromBase64Url(nonce)?.byteLength !== NONCE_BYTES) return fail("unauthorized", "missing or malformed nonce");
  if (!/^[0-9]{1,12}$/.test(timeText)) return fail("unauthorized", "missing or malformed time");
  const time = Number(timeText);
  if (Math.abs(nowSeconds - time) > MAX_CLOCK_SKEW_SECONDS) return fail("unauthorized", "time is outside the allowed skew");
  const signed = await signedRequest(method, path, time, nonce, body);
  if (!(await verifyEd25519(key, signature, signed))) return fail("unauthorized", "bad signature");
  return ok({ serverId: await serverIdOf(key), nonce });
}

async function verifyEd25519(publicKey: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
  } catch {
    return false;
  }
}
