// Who may call `/api`: the shared web token or a device token,
// with read-only devices limited to reading and too many wrong tokens locking an address
// out.

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { DeviceId } from "../domain/device.ts";
import { CommandError } from "../commands/errors.ts";

/** Why a request was turned away with `401`. */
export type Rejection = "no_header" | "not_bearer" | "wrong_token" | "other_surface_token";

/** Where a request was turned away: `/mcp` or `/api`. */
export type Surface = "mcp" | "api";

/** Who a request to `/api` comes from. */
export type Caller =
  | { readonly kind: "shared" }
  | { readonly kind: "device"; readonly id: DeviceId };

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

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A command's failure, with the status its kind maps to. */
export function failed(error: CommandError): Response {
  return json(ERROR_STATUS[error.kind], error);
}

const ERROR_STATUS: Record<CommandError["kind"], number> = {
  invalidInput: 422,
  notFound: 404,
  rejected: 409,
  external: 502,
  internal: 500,
};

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

/** The address a request came from, with an IPv4-mapped IPv6 address as its IPv4 one;
 * requests served without one share a single address. */
export function peerAddress(address: string | null): string {
  if (address === null) return "0.0.0.0";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped === null ? address : mapped[1]!;
}

/** Whether `address` is a loopback address, an IPv4 one mapped into IPv6 included. */
export function isLoopback(address: string | null): boolean {
  if (address === null) return false;
  const ip = address.toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  return /^127\.\d+\.\d+\.\d+$/.test(ip) || ip === "::1" || ip === "0:0:0:0:0:0:0:1";
}

/**
 * Whether `address` is on a private network rather than the internet: IPv4 private (10/8, 172.16/12, 192.168/16),
 * link-local (169.254/16), and shared (100.64/10, where Tailscale and carrier NAT live) ranges, and IPv6 unique local
 * (fc00::/7) and link-local (fe80::/10) ones. Loopback is not: it is this machine.
 */
export function isPrivateNetwork(address: string): boolean {
  const ip = peerAddress(address).toLowerCase();
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  return isIP(ip) === 6 && /^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(ip);
}

/** The address relayed requests share when the uplink forwards none. */
export const UNKNOWN_REMOTE_CLIENT = "remote";

/**
 * The client a relayed request comes from: `CF-Connecting-IP`, set by the host's relay uplink,
 * else the last `X-Forwarded-For` entry. Only the remote handler reads these headers: on the main port a client
 * could send them itself. A request without a usable address shares one address with every
 * other such request.
 */
export function remoteClient(headers: Headers): string {
  const connecting = headers.get("cf-connecting-ip")?.trim();
  if (connecting !== undefined && isIP(connecting) !== 0) return peerAddress(connecting);
  const forwarded = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  if (forwarded !== undefined && isIP(forwarded) !== 0) return peerAddress(forwarded);
  return UNKNOWN_REMOTE_CLIENT;
}

/**
 * Whether the proxy in front of this server says the client reached it over HTTPS: the last `X-Forwarded-Proto`
 * entry, else the `proto` of the last `Forwarded` element, the ones the nearest proxy wrote.
 */
function forwardedHttps(headers: Headers): boolean {
  const proto = headers.get("x-forwarded-proto");
  if (proto !== null) return proto.split(",").at(-1)?.trim().toLowerCase() === "https";
  const element = headers.get("forwarded")?.split(",").at(-1) ?? "";
  return element.split(";").some((pair) => /^\s*proto\s*=\s*"?https"?\s*$/i.test(pair));
}

/**
 * The client of a request on the main port. A socket peer that is loopback and carries a proxy header came
 * through a reverse proxy on this machine: it counts as the remote client the header names, and as secure
 * when the proxy says it took the request over HTTPS. Headers of any other peer are ignored, since there a
 * client could send them itself; such a peer is secure only on loopback, as the server itself speaks plain
 * HTTP. `privateNetwork` tells whether the client, as far as this server can tell, is on a private network.
 */
export function mainPortClient(
  socketAddress: string | null,
  headers: Headers,
): { peer: string; local: boolean; secure: boolean; privateNetwork: boolean } {
  const peer = peerAddress(socketAddress);
  const proxied = isLoopback(peer) && ["x-forwarded-for", "forwarded", "cf-connecting-ip"].some((name) => headers.has(name));
  if (proxied) {
    const client = remoteClient(headers);
    return { peer: client, local: false, secure: forwardedHttps(headers), privateNetwork: isPrivateNetwork(client) };
  }
  const local = isLoopback(peer);
  return { peer, local, secure: local, privateNetwork: isPrivateNetwork(peer) };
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

/** Whether a read-only device `id` may make this request: it may read, keep its own
 * notifications, revoke itself, and watch lane terminals (open a watch, credit or close
 * it; the lane routes refuse it any writer lease). */
export function readOnlyAllows(method: string, path: string, id: DeviceId, readCommands: ReadonlySet<string>): boolean {
  if (method === "GET" || method === "HEAD") return true;
  if (path.startsWith("/api/rpc/")) return readCommands.has(path.slice("/api/rpc/".length));
  return path.startsWith("/api/push/") || path === `/api/devices/${id}/revoke` || LANE_WATCH_PATH.test(path);
}

/** A lane terminal's watch open or lease action. */
const LANE_WATCH_PATH = /^\/api\/lanes\/[^/]+\/terminal\/(?:watch|[^/]+\/actions)$/;

export function readOnlyRefused(): Response {
  return json(
    403,
    new CommandError(
      "notPermitted",
      "this device signed in read-only, so it cannot change data; make the change on a device with full access, or revoke this device under Settings > Devices & sign-in and sign in again with the shared web token, choosing full access",
    ),
  );
}

export function expired(): Response {
  return text(
    401,
    "Toodo API: this device's token has expired. Sign in to the web app again with the token in `web-token` in the server's data directory; the browser then gets a new device token.\n",
    { "www-authenticate": "Bearer" },
  );
}
