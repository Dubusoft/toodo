import { type PushMessage, toBase64Url } from "../../src/lib/push-gateway/wire.ts";
import type { Failure } from "./errors.ts";
import type { Device } from "./store.ts";

/** The `fetch` a provider sends with; the tests pass a fake one. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Calls the global `fetch` unbound: a Worker refuses `fetch` called as a method of another object. */
export const globalFetch: Fetch = (url, init) => fetch(url, init);

/** APNs or FCM: hands one sealed notification to the provider and maps its answer, undefined when it took it. */
export interface Provider {
  send(device: Device, message: PushMessage): Promise<Failure | undefined>;
}

/** The DER bytes of a PEM block (`-----BEGIN ...-----`), or undefined when it holds no base64. */
export function pemToDer(pem: string): Uint8Array<ArrayBuffer> | undefined {
  const body = pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
  if (body === "" || !/^[A-Za-z0-9+/]+=*$/.test(body)) return undefined;
  return Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
}

const encoder = new TextEncoder();
const segment = (value: unknown): string => toBase64Url(encoder.encode(JSON.stringify(value)));

/**
 * A compact JWS of `claims` signed with `key`. WebCrypto's ECDSA signature is already the raw `r || s` that ES256
 * wants, and its RSASSA-PKCS1-v1_5 signature is RS256's, so neither needs converting.
 */
export async function signJwt(
  header: Record<string, string>,
  claims: Record<string, string | number>,
  key: CryptoKey,
  algorithm: Parameters<SubtleCrypto["sign"]>[0],
): Promise<string> {
  const input = `${segment(header)}.${segment(claims)}`;
  const signature = new Uint8Array(await crypto.subtle.sign(algorithm, key, encoder.encode(input)));
  return `${input}.${toBase64Url(signature)}`;
}

/** A provider's answer body as JSON, or undefined when it is not JSON. */
export function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
