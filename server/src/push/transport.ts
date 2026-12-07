// How the server posts to push services: the requests and answers, the HTTPS transport that
// posts to public addresses only, and why a message did not reach a device.

import type { PushEndpoint } from "../domain/push.ts";
import { isPublic, literalIp, publicAddresses } from "../net.ts";

/** How much of a refusal's body is kept to show the device, in bytes. */
const MAX_FAILURE_BODY = 1024;

export type PushRequest = {
  readonly endpoint: string;
  readonly authorization: string;
  readonly urgency: "high" | "normal";
  readonly ttl: number;
  readonly body: Uint8Array;
};

export type PushResponse = {
  readonly status: number;
  readonly body: string;
};

/** Posts messages to push services; faked in tests. */
export interface Transport {
  /** Posts `request`; rejects with the reason when the push service cannot be reached.
   * `signal` aborts a post whose delivery ran out of time. */
  post(request: PushRequest, signal: AbortSignal): Promise<PushResponse>;
  /** Resolves when the host name `host` resolves to a public address; rejects otherwise. */
  admit(host: string): Promise<void>;
}

/** The URL of `endpoint` when its form lets the server post to it: no credentials, no
 * fragment, and no address outside the public internet. A host name is checked when it
 * is resolved. Returns the reason otherwise. */
export function publicUrl(endpoint: PushEndpoint): URL | string {
  let url: URL;
  try {
    url = new URL(endpoint.url);
  } catch {
    return "push endpoint is not a valid URL";
  }
  if (url.username !== "" || url.password !== "" || endpoint.url.includes("#")) {
    return "push endpoint must not carry credentials or a fragment";
  }
  const literal = literalIp(url);
  if (literal !== null && !isPublic(literal)) {
    return "push endpoint must be on a public address";
  }
  return url;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Posts over HTTPS to public addresses only, without following redirects. */
export class Http implements Transport {
  async post(request: PushRequest, signal: AbortSignal): Promise<PushResponse> {
    const url = new URL(request.endpoint);
    if (literalIp(url) === null) await this.admit(url.hostname);
    let response: Response;
    try {
      response = await fetch(request.endpoint, {
        method: "POST",
        headers: {
          Authorization: request.authorization,
          TTL: String(request.ttl),
          Urgency: request.urgency,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
        },
        body: request.body,
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
    } catch (error) {
      throw new Error(errorMessage(error));
    }
    return { status: response.status, body: response.ok ? "" : await failureBody(response) };
  }

  async admit(host: string): Promise<void> {
    try {
      await publicAddresses(host);
    } catch {
      throw new Error(`push endpoint host ${host} has no public address`);
    }
  }
}

/** The first `MAX_FAILURE_BODY` bytes of a refusal's body, as text. */
async function failureBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < MAX_FAILURE_BODY) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      length += value.length;
    }
  } catch {
    // A body cut off midway still tells what arrived.
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, MAX_FAILURE_BODY).toString("utf8");
}

/** Why a message did not reach a device. A native device's gateway answers like a push
 * service: 404 and 410 are `gone`, 429 and 5xx `refused` but transient, any other
 * refusal (400, 401) final. */
export type SendError =
  /** The push service no longer knows the subscription (404 or 410); it is dropped. */
  | { readonly kind: "gone" }
  /** The push service refused the message. */
  | { readonly kind: "refused"; readonly response: PushResponse }
  /** The push service could not be reached. */
  | { readonly kind: "unreachable"; readonly message: string }
  /** The message could not be built. */
  | { readonly kind: "failed"; readonly message: string };

/** Whether the same message may get through when tried again a little later. */
export function isTransient(error: SendError): boolean {
  switch (error.kind) {
    case "unreachable":
      return true;
    case "refused":
      return error.response.status === 429 || error.response.status >= 500;
    case "gone":
    case "failed":
      return false;
  }
}

export function describeSendError(error: SendError): string {
  switch (error.kind) {
    case "gone":
      return "the push service no longer knows this subscription";
    case "refused":
      return `the push service refused the notification (${error.response.status}): ${error.response.body.trim()}`;
    case "unreachable":
      return `cannot reach the push service: ${error.message}`;
    case "failed":
      return error.message;
  }
}
