import { ApiError, isObject } from "./http.ts";
import type { Operation, Transport } from "./transport.ts";

export type CloudflareConfig = {
  readonly CF_ACCOUNT_ID: string;
  readonly CF_ZONE_ID: string;
  readonly CF_API_TOKEN?: string;
};

class CloudflareError extends ApiError {
  constructor(readonly status: number, detail = "Cloudflare could not complete the request. Try again.") {
    super("upstream", detail);
  }
}

function recordList(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(isObject)) throw new CloudflareError(502);
  return value;
}

export type CloudflareFetch = (url: string, init: RequestInit) => Promise<Response>;

export function cloudflare(config: CloudflareConfig, send: CloudflareFetch): Transport {
  const tunnels = `/accounts/${config.CF_ACCOUNT_ID}/cfd_tunnel`;
  const dnsRecords = `/zones/${config.CF_ZONE_ID}/dns_records`;

  async function api(path: string, method: string, payload?: object): Promise<unknown> {
    if (!config.CF_API_TOKEN) throw new CloudflareError(503, "Remote access is not configured.");
    try {
      const init: RequestInit = {
        method,
        signal: AbortSignal.timeout(10_000),
        // Workers take only "follow" and "manual"; with "manual" a redirect is a non-OK answer and is refused below.
        redirect: "manual",
        headers: { Authorization: `Bearer ${config.CF_API_TOKEN}`, "Content-Type": "application/json" },
      };
      const response = await send(`https://api.cloudflare.com/client/v4${path}`,
        payload === undefined ? init : { ...init, body: JSON.stringify(payload) });
      if (response.status === 204) return null;
      const envelope: unknown = await response.json().catch(() => null);
      if (!response.ok || !isObject(envelope) || envelope["success"] !== true) {
        const errors = isObject(envelope) && Array.isArray(envelope["errors"]) ? JSON.stringify(envelope["errors"]) : "";
        console.error(`cloudflare ${method} ${path.split("?")[0]} answered ${response.status} ${errors}`);
        throw new CloudflareError(response.ok ? 502 : response.status);
      }
      return envelope["result"];
    } catch (error) {
      if (error instanceof CloudflareError) throw error;
      console.error(`cloudflare ${method} ${path.split("?")[0]} failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
      if (error instanceof TypeError || error instanceof SyntaxError || error instanceof DOMException) throw new CloudflareError(502);
      throw error;
    }
  }

  async function optional(path: string, method: "GET" | "PATCH" | "DELETE", payload?: object): Promise<unknown> {
    try {
      return await api(path, method, payload);
    } catch (error) {
      if (error instanceof CloudflareError && error.status === 404) return null;
      throw error;
    }
  }

  async function findTunnel(handle: string): Promise<string | null> {
    const name = `toodo-${handle}`;
    const matches = recordList(await api(`${tunnels}?is_deleted=false&name=${encodeURIComponent(name)}`, "GET"))
      .filter(record => record["name"] === name);
    if (matches.length === 0) return null;
    if (matches.length !== 1 || typeof matches[0]?.["id"] !== "string") throw new CloudflareError(502);
    return matches[0]["id"];
  }

  function dnsContent(tunnelId: string): string {
    return `${tunnelId}.cfargotunnel.com`;
  }

  async function findDns(operation: Operation, tunnelId: string): Promise<string | null> {
    const query = new URLSearchParams({ type: "CNAME", "name.exact": operation.hostname });
    const matches = recordList(await api(`${dnsRecords}?${query}`, "GET"));
    if (matches.length === 0) return null;
    const match = matches[0];
    if (matches.length !== 1 || !match || match["name"] !== operation.hostname || match["type"] !== "CNAME"
      || match["content"] !== dnsContent(tunnelId) || match["proxied"] !== true
      || typeof match["id"] !== "string") {
      throw new CloudflareError(409, "The remote hostname has an unexpected DNS record.");
    }
    return match["id"];
  }

  return {
    kind: "cloudflared",
    async provision(operation, { port, previousPort }) {
      let { tunnelId, dnsId } = operation.resources;
      let token: unknown;
      let created = false;
      if (tunnelId) {
        token = await optional(`${tunnels}/${tunnelId}/token`, "GET");
        if (token === null) {
          if (dnsId) await optional(`${dnsRecords}/${dnsId}`, "DELETE");
          await operation.save({ tunnelId: null, dnsId: null });
          tunnelId = null;
          dnsId = null;
        }
      }
      if (!tunnelId) {
        tunnelId = await findTunnel(operation.handle);
        if (!tunnelId) {
          const result = await api(tunnels, "POST", { name: `toodo-${operation.handle}`, config_src: "cloudflare" });
          if (!isObject(result) || typeof result["id"] !== "string") throw new CloudflareError(502);
          tunnelId = result["id"];
          token = result["token"];
        }
        created = true;
        await operation.save({ tunnelId, dnsId });
      }

      if (created || previousPort !== port) {
        await api(`${tunnels}/${tunnelId}/configurations`, "PUT", {
          config: { ingress: [{ hostname: operation.hostname, service: `http://127.0.0.1:${port}` }, { service: "http_status:404" }] },
        });
      }
      if (!dnsId || await optional(`${dnsRecords}/${dnsId}`, "GET") === null) {
        const found = await findDns(operation, tunnelId);
        if (found) {
          dnsId = found;
        } else {
          const record = await api(dnsRecords, "POST", {
            type: "CNAME", name: operation.hostname, content: dnsContent(tunnelId), proxied: true,
            comment: `Toodo remote access: ${operation.handle}`,
          });
          if (!isObject(record) || typeof record["id"] !== "string") throw new CloudflareError(502);
          dnsId = record["id"];
        }
        await operation.save({ tunnelId, dnsId });
      }
      if (typeof token !== "string" || token.length === 0) token = await api(`${tunnels}/${tunnelId}/token`, "GET");
      if (typeof token !== "string" || token.length === 0) throw new CloudflareError(502);
      return { kind: "cloudflared", token };
    },
    async teardown(operation) {
      const tunnelId = operation.resources.tunnelId ?? await findTunnel(operation.handle);
      const dnsId = operation.resources.dnsId ?? (tunnelId && await findDns(operation, tunnelId));
      if (dnsId) await optional(`${dnsRecords}/${dnsId}`, "DELETE");
      if (tunnelId) {
        // A running connector reconnects at once and Cloudflare refuses to delete a tunnel with connections
        // (code 1022), so a new secret first invalidates the token the machine holds.
        const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
        await optional(`${tunnels}/${tunnelId}`, "PATCH", { tunnel_secret: secret });
        await optional(`${tunnels}/${tunnelId}/connections`, "DELETE");
        await optional(`${tunnels}/${tunnelId}`, "DELETE");
      }
    },
    async online(operation) {
      const { tunnelId } = operation.resources;
      if (!tunnelId) return false;
      const tunnel = await optional(`${tunnels}/${tunnelId}`, "GET");
      return isObject(tunnel) && (tunnel["status"] === "healthy" || tunnel["status"] === "degraded");
    },
  };
}
