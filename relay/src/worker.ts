import { CloseCode, HOST_ID_PATTERN, PROTOCOL, relayOriginOf } from "../../src/lib/relay/wire.ts";
import type { Env } from "./env.ts";
import { refuse, sourceKey, UpgradeHeader } from "./host.ts";

export { HostRelay } from "./host.ts";

/** Kept equal to `version` in package.json. */
const VERSION = "1.0.0";

async function upgrade(request: Request, env: Env, role: "host" | "client", hostId: string): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response("expected a WebSocket upgrade", { status: 426 });
  const source = sourceKey(request.headers.get("cf-connecting-ip"));
  if (!(await env.CONNECT_LIMIT.limit({ key: source })).success) return refuse(CloseCode.RateLimited, "rate limited");
  if (!HOST_ID_PATTERN.test(hostId))
    return refuse(role === "host" ? CloseCode.AuthFailed : CloseCode.HostOffline, "no such host");
  const headers = new Headers(request.headers);
  headers.set(UpgradeHeader.role, role);
  headers.set(UpgradeHeader.hostId, hostId);
  headers.set(UpgradeHeader.origin, relayOriginOf(new URL(request.url)));
  headers.set(UpgradeHeader.source, source);
  return env.HOSTS.get(env.HOSTS.idFromName(hostId)).fetch(new Request(request.url, { headers }));
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz" && request.method === "GET")
      return Response.json({ ok: true, protocol: PROTOCOL, version: VERSION });
    const [, version, role, hostId, ...rest] = url.pathname.split("/");
    if (version === "v1" && (role === "host" || role === "client") && hostId !== undefined && rest.length === 0 && request.method === "GET")
      return upgrade(request, env, role, hostId);
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
