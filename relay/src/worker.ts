import { type Env, numberVar } from "./env.ts";
import { UpgradeHeader } from "./host.ts";
import { DEFAULT_PROOF_WINDOW_S, passKeys, verifyProof } from "./pass.ts";
import { CloseCode, HOST_ID_PATTERN, PAIR_SLOT_PATTERN, refuse, relayOriginOf, sourceKey } from "./wire.ts";

export { HostRelay } from "./host.ts";
export { PassKeyStore } from "./pass.ts";
export { PairSlot } from "./slot.ts";

/** Kept equal to `version` in package.json. */
const VERSION = "0.0.0";

const CORS = { "access-control-allow-origin": "*" } as const;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

async function healthz(env: Env): Promise<Response> {
  const passes = await passKeys(env);
  if (passes.state === "unavailable") return json({ ok: true, version: VERSION, passes: "on" });
  if (passes.state !== "on") return json({ ok: true, version: VERSION, passes: passes.state });
  return json({ ok: true, version: VERSION, passes: "on", kid: passes.keys.current, accepted: [...passes.keys.keys.keys()] });
}

async function pairLookup(env: Env, slot: string, source: string): Promise<Response> {
  if (!(await env.PAIR_LIMIT.limit({ key: source })).success) return json({ error: "rate limited" }, 429, CORS);
  if (!PAIR_SLOT_PATTERN.test(slot)) return json({ error: "not found" }, 404, CORS);
  const answer = await env.SLOTS.get(env.SLOTS.idFromName(slot)).lookup(source, Date.now());
  if (answer.kind === "limited") return json({ error: "rate limited" }, 429, CORS);
  if (answer.kind === "missing") return json({ error: "not found" }, 404, CORS);
  return json(answer.record, 200, CORS);
}

async function upgrade(request: Request, env: Env, role: "host" | "client", hostId: string, source: string): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response("expected a WebSocket upgrade", { status: 426 });
  const url = new URL(request.url);
  const origin = relayOriginOf(url);
  const proof = url.searchParams.get("proof");
  const passes = await passKeys(env);
  const usable = passes.state === "on";
  const proven =
    proof === null || !usable
      ? undefined
      : await verifyProof(
          passes.keys,
          proof,
          origin,
          role,
          hostId,
          Date.now(),
          numberVar(env.PROOF_WINDOW_S, DEFAULT_PROOF_WINDOW_S, true),
        );
  if (proof !== null && usable && proven === undefined) {
    await env.CONNECT_LIMIT.limit({ key: source });
    return refuse(CloseCode.PassRefused, "proof refused");
  }
  const limited =
    proven === undefined
      ? !(await env.CONNECT_LIMIT.limit({ key: source })).success
      : !(await env.KEY_LIMIT.limit({ key: proven.hostId })).success;
  if (limited) return refuse(CloseCode.RateLimited, "rate limited");
  if (!HOST_ID_PATTERN.test(hostId)) return refuse(role === "host" ? CloseCode.RelayAuthFailed : CloseCode.HostOffline, "no such host");
  if (proven !== undefined) console.log(JSON.stringify({ ev: "proven" }));
  const headers = new Headers(request.headers);
  headers.set(UpgradeHeader.role, role);
  headers.set(UpgradeHeader.hostId, hostId);
  headers.set(UpgradeHeader.origin, origin);
  headers.set(UpgradeHeader.source, source);
  if (proven !== undefined) {
    headers.set(UpgradeHeader.prover, proven.hostId);
    headers.set(UpgradeHeader.nonce, proven.nonce);
  }
  return env.HOSTS.get(env.HOSTS.idFromName(hostId)).fetch(new Request(request.url, { headers }));
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const source = sourceKey(request.headers.get("cf-connecting-ip"));
    const [, version, kind, target, ...rest] = url.pathname.split("/");
    if (url.pathname === "/healthz" && request.method === "GET") return healthz(env);
    if (version !== "v1" || target === undefined || rest.length > 0) return new Response("not found", { status: 404 });
    if (kind === "pair") {
      if (request.method === "OPTIONS")
        return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "GET" } });
      if (request.method === "GET") return pairLookup(env, target, source);
    }
    if ((kind === "host" || kind === "client") && request.method === "GET")
      return upgrade(request, env, kind, target, source);
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
