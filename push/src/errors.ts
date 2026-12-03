import type { GatewayError } from "../../src/lib/push-gateway/wire.ts";

/** A non-2xx answer of the gateway: its status and its `GatewayError` body. */
export type Failure = { readonly status: number; readonly body: GatewayError };

/** What a step yields: its value, or the answer that ends the request. Plain data, so it crosses Durable Object RPC. */
export type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: Failure };

const STATUS: Record<GatewayError["error"], number> = {
  gone: 410,
  rate_limited: 429,
  unauthorized: 401,
  not_found: 404,
  invalid: 400,
  unavailable: 503,
  provider: 502,
};

/** The failure of kind `error`, with the status wire.ts gives that kind. */
export function failure(error: GatewayError["error"], message?: string): Failure {
  return { status: STATUS[error], body: message === undefined ? { error } : { error, message } };
}

export const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
export const fail = <T>(error: GatewayError["error"], message?: string): Outcome<T> => ({ ok: false, failure: failure(error, message) });

export const answer = (failed: Failure): Response => Response.json(failed.body, { status: failed.status });
