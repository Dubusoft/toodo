import { Database } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import type { CloudflareFetch } from "./cloudflare.ts";
import type { D1 } from "./store.ts";
import { worker } from "./worker.ts";

const migration = await Bun.file(new URL("../migrations/0001_remote_access.sql", import.meta.url)).text();

function binding(value: unknown): SQLQueryBindings {
  if (value === null || typeof value === "number" || typeof value === "string") return value;
  throw new TypeError("Unsupported test SQL binding");
}

class Statement implements D1PreparedStatement {
  constructor(readonly db: Database, readonly sql: string, readonly args: SQLQueryBindings[] = []) {}

  bind(...values: unknown[]) {
    return new Statement(this.db, this.sql, values.map(binding));
  }

  async first<T>(column?: string): Promise<T | null> {
    if (column) throw new TypeError("Named column reads are not used");
    return this.db.query<T, SQLQueryBindings[]>(this.sql).get(...this.args);
  }

  execute<T>(): D1Result<T> {
    const results = this.db.query<T, SQLQueryBindings[]>(this.sql).all(...this.args);
    return { results, success: true, meta: {
      duration: 0, size_after: 0, rows_read: 0, rows_written: 0, last_row_id: 0, changed_db: false, changes: 0,
    } };
  }

  async all<T>() { return this.execute<T>(); }
  async run<T>() { return this.execute<T>(); }
  async raw<T>(): Promise<never & T> { throw new TypeError("Raw queries are not used"); }
}

type Call = { readonly method: string; readonly path: string; readonly body: unknown };

function fakeCloudflare() {
  const calls: Call[] = [];
  let tunnel: { readonly id: string; readonly name: string } | null = null;
  // The connector on the machine holds the tunnel's token and reconnects as soon as its connections are dropped,
  // until a new secret invalidates that token; Cloudflare refuses to delete a tunnel with connections (code 1022).
  let tokenValid = true;
  let connected = false;
  let dns: { readonly id: string; readonly name: string; readonly type: string; readonly content: string; readonly proxied: boolean } | null = null;
  let fail: { readonly method: string; readonly path: string } | null = null;
  let serial = 0;
  const api = "/client/v4";
  const t = `${api}/accounts/account/cfd_tunnel`;
  const d = `${api}/zones/zone/dns_records`;
  const success = (result: unknown) => Response.json({ success: true, result });
  const missing = () => Response.json({ success: false }, { status: 404 });
  const send: CloudflareFetch = async (url, init) => {
    const { pathname: path } = new URL(String(url));
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ path, method, body });
    if (fail?.path === path && fail.method === method) {
      fail = null;
      return new Response(null, { status: 503 });
    }
    if (path === t && method === "GET") return success(tunnel ? [tunnel] : []);
    if (path === t && method === "POST" && body && typeof body === "object" && "name" in body && typeof body.name === "string") {
      if (tunnel) return new Response(null, { status: 409 });
      tunnel = { id: `tunnel-${++serial}`, name: body.name };
      tokenValid = true;
      connected = true;
      return success(tunnel);
    }
    if (path === `${t}/${tunnel?.id}/token` && method === "GET") return success(`connector-${tunnel?.id}`);
    if (path.startsWith(t + "/") && path.endsWith("/token") && method === "GET") return missing();
    if (path === `${t}/${tunnel?.id}/configurations` && method === "PUT") return success({});
    if (path === d && method === "GET") return success(dns ? [dns] : []);
    if (path === d && method === "POST" && body && typeof body === "object"
      && "name" in body && typeof body.name === "string" && "type" in body && typeof body.type === "string"
      && "content" in body && typeof body.content === "string" && "proxied" in body && typeof body.proxied === "boolean") {
      if (dns) return new Response(null, { status: 409 });
      dns = { id: "dns-1", name: body.name, type: body.type, content: body.content, proxied: body.proxied };
      return success(dns);
    }
    if (path === `${d}/dns-1` && method === "GET") return dns ? success(dns) : missing();
    if (path === `${d}/dns-1` && method === "DELETE") {
      if (!dns) return missing();
      dns = null;
      return success({});
    }
    if (path === `${t}/${tunnel?.id}` && method === "GET") return success({ ...tunnel, status: connected ? "healthy" : "down" });
    if (path === `${t}/${tunnel?.id}` && method === "PATCH" && body && typeof body === "object" && "tunnel_secret" in body) {
      tokenValid = false;
      return success(tunnel);
    }
    if (path.startsWith(t + "/") && method === "DELETE") {
      if (!tunnel) return missing();
      if (path === `${t}/${tunnel.id}/connections`) {
        connected = tokenValid;
        return success({});
      }
      if (path === `${t}/${tunnel.id}`) {
        if (connected) return Response.json({ success: false, errors: [{ code: 1022, message: "This tunnel has active connections." }] }, { status: 400 });
        tunnel = null;
        return success({});
      }
    }
    throw new TypeError(`Unexpected fake API call: ${method} ${path}`);
  };
  return {
    send, calls, tunnels: t, dns: d, deleteDns: () => { dns = null; }, disconnect: () => { connected = false; },
    failNext(method: string, path: string) { fail = { method, path }; },
  };
}

export const origin = "https://toodo.dev";
export const admin = "test-admin";
export const landing = "<!doctype html><title>Toodo</title>";
export const creds = { email: "owner@example.com", password: "a test password" };

export function fixture() {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.exec(migration);
  const binding: D1 = {
    prepare: sql => new Statement(db, sql),
    async batch<T>(statements: D1PreparedStatement[]) {
      return db.transaction(() => statements.map(statement => {
        if (!(statement instanceof Statement)) throw new TypeError("Expected SQLite statement");
        return statement.execute<T>();
      }))();
    },
  };
  const cf = fakeCloudflare();
  let time = 1_800_000_000;
  const service = worker({ send: cf.send, now: () => time });
  const ASSETS = {
    fetch: async (input: RequestInfo | URL) => new URL(input instanceof Request ? input.url : String(input)).pathname === "/"
      ? new Response(landing, { headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=0, must-revalidate" } })
      : new Response(null, { status: 404 }),
  };
  const env = { DB: binding, ASSETS, SERVICE_ORIGIN: origin, REMOTE_SUFFIX: "toodo.dev",
    CF_ACCOUNT_ID: "account", CF_ZONE_ID: "zone", CF_API_TOKEN: "test-api-token", ADMIN_TOKEN: admin };

  function request(path: string, options: {
    readonly method?: string; readonly input?: unknown; readonly headers?: Record<string, string>;
  } = {}) {
    const headers = { Origin: origin, "CF-Connecting-IP": "192.0.2.1", ...options.headers };
    const base = { method: options.method ?? "GET", headers };
    return service.fetch(new Request(`${origin}/api/v1${path}`, options.input === undefined
      ? base.method === "GET" ? base : { ...base, body: new Uint8Array() }
      : { ...base, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(options.input) }), env);
  }

  /** Requests a page of the site rather than the API. */
  function page(path: string, headers: Record<string, string> = {}) {
    return service.fetch(new Request(`${origin}${path}`, { headers }), env);
  }

  function post(path: string, input?: unknown, headers?: Record<string, string>) {
    return request(path, { method: "POST", input, ...(headers && { headers }) });
  }

  async function signUp(email = creds.email) {
    const reply = await post("/account/signup", { ...creds, email });
    const cookie = reply.headers.get("Set-Cookie")?.split(";")[0];
    if (reply.status !== 201 || !cookie) throw new TypeError(`Signup failed (${reply.status})`);
    return { Cookie: cookie };
  }

  return { db, cf, now: () => time, advance: (seconds: number) => { time += seconds; }, request, page, post, signUp,
    [Symbol.dispose]: () => db.close(),
  };
}
