// Who may call `/api`: the shared web token or a device token,
// with read-only devices limited to reading and too many wrong tokens locking an address
// out.

import { isIP } from "node:net";
import type { DeviceId } from "../domain/device.ts";
import { CommandError } from "../commands/errors.ts";
import { isLoopback, json, text } from "../surface/auth.ts";

/** Who a request to `/api` comes from. */
export type Caller =
  | { readonly kind: "shared" }
  | { readonly kind: "device"; readonly id: DeviceId };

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

/** The address a request came from, with an IPv4-mapped IPv6 address as its IPv4 one;
 * requests served without one share a single address. */
export function peerAddress(address: string | null): string {
  if (address === null) return "0.0.0.0";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped === null ? address : mapped[1]!;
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
      "this device signed in read-only, so it cannot change data; make the change on a device with full access, or revoke this device under Settings > Account & devices and sign in again with the shared web token, choosing full access",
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
