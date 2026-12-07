import { HANDLE_PATTERN, type NativePlatform, PUSH_PROTOCOL } from "../../src/lib/push-gateway/wire.ts";
import { Apns, type ApnsConfig } from "./apns.ts";
import type { Env } from "./env.ts";
import { answer, type Failure, failure } from "./errors.ts";
import { Fcm, serviceAccountOf } from "./fcm.ts";
import { parsePush, parseRegister } from "./messages.ts";
import { jsonOf, type Provider } from "./provider.ts";
import { verifySignature } from "./signature.ts";

export { PushServer } from "./server.ts";

/** Kept equal to `version` in package.json. */
const VERSION = "1.0.0";
/** Every body the routes take fits well within this; a larger one is refused before it is hashed. */
const MAX_BODY_BYTES = 8192;

function apnsConfigOf(env: Env): ApnsConfig | undefined {
  const { APNS_KEY_P8: keyPem, APNS_KEY_ID: keyId, APNS_TEAM_ID: teamId, APNS_TOPIC: topic } = env;
  if (!keyPem || !keyId || !teamId || !topic) return undefined;
  return { keyPem, keyId, teamId, topic };
}

/**
 * The providers of this isolate, kept across requests so their APNs JWT and FCM access token are reused; made again
 * only when the secrets they were made from change.
 */
let apns: { readonly from: string; readonly provider: Apns } | undefined;
let fcm: { readonly from: string; readonly provider: Fcm } | undefined;

function providerOf(env: Env, platform: NativePlatform): Provider | undefined {
  if (platform === "apns") {
    const config = apnsConfigOf(env);
    if (config === undefined) return undefined;
    const from = JSON.stringify(config);
    if (apns?.from !== from) apns = { from, provider: new Apns(config) };
    return apns.provider;
  }
  const account = serviceAccountOf(env.FCM_SERVICE_ACCOUNT_JSON);
  if (account === undefined) return undefined;
  const from = JSON.stringify(account);
  if (fcm?.from !== from) fcm = { from, provider: new Fcm(account) };
  return fcm.provider;
}

const unavailable = (platform: NativePlatform): Failure =>
  failure("unavailable", `${platform === "apns" ? "APNs" : "FCM"} is not configured at this gateway`);

type Route = { readonly kind: "register" } | { readonly kind: "unregister"; readonly handle: string } | { readonly kind: "push" };

function routeOf(method: string, path: string): Route | undefined {
  if (method === "POST" && path === "/v1/devices") return { kind: "register" };
  if (method === "POST" && path === "/v1/push") return { kind: "push" };
  const handle = /^\/v1\/devices\/([^/]+)$/.exec(path)?.[1];
  if (method === "DELETE" && handle !== undefined) return { kind: "unregister", handle };
  return undefined;
}

/**
 * Answers one signed request: the signature and time are checked here, the nonce and the server's devices in its
 * `PushServer`, and a push is forwarded to its provider from here, where the provider's credentials are cached.
 */
async function serve(request: Request, env: Env, path: string, route: Route): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return answer(failure("invalid", "the body is too large"));
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > MAX_BODY_BYTES) return answer(failure("invalid", "the body is too large"));
  const signed = await verifySignature(request.headers, request.method, path, body, Math.floor(Date.now() / 1000));
  if (!signed.ok) return answer(signed.failure);
  const { serverId, nonce } = signed.value;
  if (!(await env.SERVER_LIMIT.limit({ key: serverId })).success) return answer(failure("rate_limited", "too many requests"));
  const server = env.SERVERS.get(env.SERVERS.idFromName(serverId));
  const json = (): unknown => jsonOf(new TextDecoder().decode(body));

  switch (route.kind) {
    case "register": {
      const registration = parseRegister(json());
      if (!registration.ok) return answer(registration.failure);
      const { platform, token, environment } = registration.value;
      if (providerOf(env, platform) === undefined) return answer(unavailable(platform));
      const registered = await server.register(nonce, platform, token, environment);
      return registered.ok ? Response.json(registered.value) : answer(registered.failure);
    }
    case "unregister": {
      if (!HANDLE_PATTERN.test(route.handle)) return answer(failure("not_found", "no such device"));
      const removed = await server.unregister(nonce, route.handle);
      return removed.ok ? new Response(null, { status: 204 }) : answer(removed.failure);
    }
    case "push": {
      const parsed = parsePush(json());
      if (!parsed.ok) return answer(parsed.failure);
      const message = parsed.value;
      const target = await server.target(nonce, message.handle, message.id);
      if (!target.ok) return answer(target.failure);
      const device = target.value;
      if (device === null) return Response.json({});
      const provider = providerOf(env, device.platform);
      if (provider === undefined) return answer(unavailable(device.platform));
      const failed = await provider.send(device, message);
      if (failed === undefined || failed.body.error === "gone") await server.settle(device.handle, message.id, failed !== undefined);
      if (failed === undefined) return Response.json({});
      console.log(JSON.stringify({ ev: "push", serverId, platform: device.platform, error: failed.body.error, message: failed.body.message }));
      return answer(failed);
    }
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz" && request.method === "GET")
      return Response.json({
        ok: true,
        protocol: PUSH_PROTOCOL,
        version: VERSION,
        apns: apnsConfigOf(env) !== undefined,
        fcm: serviceAccountOf(env.FCM_SERVICE_ACCOUNT_JSON) !== undefined,
      });
    const route = routeOf(request.method, url.pathname);
    if (route === undefined) return answer(failure("not_found", "no such route"));
    return serve(request, env, url.pathname, route);
  },
} satisfies ExportedHandler<Env>;
