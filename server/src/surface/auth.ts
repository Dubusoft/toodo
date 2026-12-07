// The answers and checks every HTTP surface (`/api`, `/mcp`, OAuth) shares: bearer tokens,
// `401`/`429` answers, wrong-token lockout, and loopback addresses.

import { createHash } from "node:crypto";

/** Why a request was turned away with `401`. */
export type Rejection = "no_header" | "not_bearer" | "wrong_token" | "other_surface_token";

/** Where a request was turned away: `/mcp` or `/api`. */
export type Surface = "mcp" | "api";

/** The bearer token of a request's `Authorization` header; the scheme is matched without
 * regard to case, as HTTP defines it. */
export function bearer(headers: Headers): string | Rejection {
  const value = headers.get("authorization");
  if (value === null) return "no_header";
  const trimmed = value.trim();
  const space = trimmed.indexOf(" ");
  if (space < 0 || trimmed.slice(0, space).toLowerCase() !== "bearer") return "not_bearer";
  const token = trimmed.slice(space + 1).trim();
  return token === "" ? "not_bearer" : token;
}

/** Compares without stopping at the first difference, so timing does not leak the token. */
export function sameSecret(presented: string, token: string): boolean {
  if (presented.length !== token.length) return false;
  let difference = 0;
  for (let i = 0; i < presented.length; i += 1) difference |= presented.charCodeAt(i) ^ token.charCodeAt(i);
  return difference === 0;
}

const REJECTION_MESSAGES: Record<Surface, Record<Rejection, string>> = {
  mcp: {
    no_header:
      "Toodo MCP: the request has no Authorization header. Send `Authorization: Bearer <MCP token>`: copy the MCP config from Settings > AI app connections in the Toodo app, or use the token in `mcp-token` in the server's data directory.",
    not_bearer:
      "Toodo MCP: the Authorization header is not `Bearer <token>`. Send `Authorization: Bearer <MCP token>` with the token alone, without quotes: copy the MCP config from Settings > AI app connections in the Toodo app, or use the token in `mcp-token` in the server's data directory.",
    wrong_token:
      "Toodo MCP: this server does not accept the token. It is mistyped, from before the token was replaced, or from another Toodo server, so retrying with it fails again. Copy the MCP config again from Settings > AI app connections of the Toodo app that shows the instance below, or use the token in `mcp-token` in this server's data directory, then restart the agent session with it.",
    other_surface_token:
      "Toodo MCP: this is the web sign-in token (`web-token`), which only the web app uses. Agents send the MCP token: copy the MCP config from Settings > AI app connections in the Toodo app, or use the token in `mcp-token` in the server's data directory.",
  },
  api: {
    no_header:
      "Toodo API: the request has no Authorization header. Send `Authorization: Bearer <token>` with the web sign-in token (`web-token` in the server's data directory) or a device token; the web app asks for `web-token` when it signs in.",
    not_bearer:
      "Toodo API: the Authorization header is not `Bearer <token>`. Send `Authorization: Bearer <token>` with the web sign-in token (`web-token` in the server's data directory) or a device token, alone and without quotes.",
    wrong_token:
      "Toodo API: the token is neither the web sign-in token nor the token of an active device; the device may be revoked or the token replaced. Sign in to the web app again with the token in `web-token` in the server's data directory.",
    other_surface_token:
      "Toodo API: this is the MCP token for agents, which only `/mcp` accepts. Send the web sign-in token (`web-token` in the server's data directory) or a device token here, and use the MCP token only in an agent's MCP config.",
  },
};

/** `401` with the reason and how to get through, never the token itself; at `/mcp`, with
 * the server's `instance`. */
export function unauthorized(surface: Surface, rejection: Rejection, instance: string | null): Response {
  let body = REJECTION_MESSAGES[surface][rejection];
  if (instance !== null) body += `\nThis is Toodo server instance ${instance}.`;
  return text(401, `${body}\n`, { "www-authenticate": "Bearer" });
}

/** A plain-text answer, as axum sends a `String` body. */
export function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Wrong tokens an address may present within `ATTEMPT_WINDOW_MS` before it is locked out. */
export const MAX_FAILURES = 20;
export const ATTEMPT_WINDOW_MS = 60_000;

/** The most addresses tracked at once: beyond it, ones whose window ended are dropped,
 * and when every window is still open the address whose window started first makes room. */
const TRACKED = 1024;

/**
 * Wrong tokens per address, shared by the requests of one surface: once an address presents
 * `limit` wrong tokens within the window (`ATTEMPT_WINDOW_MS` unless given), every request from
 * it is turned away with `429` until the window ends. Only wrong tokens count; a missing header or the other
 * surface's token does not.
 */
export class FailedAttempts {
  readonly #tracked = new Map<string, { since: number; count: number }>();
  readonly #limit: number;
  readonly #now: () => number;
  readonly #window: number;

  constructor(limit = MAX_FAILURES, now: () => number = () => performance.now(), windowMs = ATTEMPT_WINDOW_MS) {
    this.#limit = limit;
    this.#now = now;
    this.#window = windowMs;
  }

  /** How many milliseconds `peer` must wait before it is heard again, if it is locked out. */
  lockedOut(peer: string): number | null {
    const failures = this.#tracked.get(peer);
    if (failures === undefined) return null;
    const ends = failures.since + this.#window;
    const now = this.#now();
    return failures.count >= this.#limit && now < ends ? ends - now : null;
  }

  record(peer: string): void {
    const now = this.#now();
    if (this.#tracked.size >= TRACKED && !this.#tracked.has(peer)) {
      for (const [address, failures] of this.#tracked) {
        if (now >= failures.since + this.#window) this.#tracked.delete(address);
      }
      if (this.#tracked.size >= TRACKED) {
        let oldest: string | null = null;
        let since = Infinity;
        for (const [address, failures] of this.#tracked) {
          if (failures.since < since) [oldest, since] = [address, failures.since];
        }
        if (oldest !== null) this.#tracked.delete(oldest);
      }
    }
    let failures = this.#tracked.get(peer);
    if (failures === undefined || now >= failures.since + this.#window) {
      failures = { since: now, count: 0 };
      this.#tracked.set(peer, failures);
    }
    failures.count += 1;
  }

  get size(): number {
    return this.#tracked.size;
  }
}

/** Whether `address` is a loopback address, an IPv4 one mapped into IPv6 included. */
export function isLoopback(address: string | null): boolean {
  if (address === null) return false;
  const ip = address.toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  return /^127\.\d+\.\d+\.\d+$/.test(ip) || ip === "::1" || ip === "0:0:0:0:0:0:0:1";
}

/** `429` for an address that is locked out for `waitMs`, with `Retry-After` in whole
 * seconds, rounded up. */
export function tooMany(surface: "API" | "MCP", waitMs: number): Response {
  const seconds = Math.ceil(waitMs / 1000);
  return text(
    429,
    `Toodo ${surface}: too many requests with a wrong token came from this address. Wait ${seconds} seconds, then retry with the right token (see the server's data directory: \`web-token\` for the web app, \`mcp-token\` for agents); stop clients that still send an old token, or this address is locked out again.\n`,
    { "retry-after": String(seconds) },
  );
}

/** The hash a device's token is stored as. Tokens are 32 random bytes, so a fast hash
 * without salt is enough: there is nothing to guess from a leaked hash. */
export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
