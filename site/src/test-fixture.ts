import { Database } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import type { CloudflareFetch } from "./cloudflare.ts";
import type { D1 } from "./store.ts";
import { worker } from "./worker.ts";

export const migrations = await Promise.all(["0001_remote_access.sql", "0002_social_sign_in.sql", "0003_machine_links.sql"]
  .map(name => Bun.file(new URL(`../migrations/${name}`, import.meta.url)).text()));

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
const googleClient = { id: "google-client", secret: "google-secret" };
const appleClient = { id: "dev.toodo.test", team: "TEAM123456", key: "KEY1234567" };
const appleKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
const applePem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", appleKey.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----\n`;

const unbase64url = (text: string) => Buffer.from(text, "base64url");
const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A provider account a test signs in with. Its email is verified unless `verified` is false. */
export type Person = {
  readonly provider?: "google" | "apple";
  readonly subject?: string;
  readonly email?: string;
  readonly verified?: boolean;
  readonly name?: string;
};
type Grant = { readonly provider: "google" | "apple"; readonly claims: Record<string, unknown>; readonly challenge: string | null };

/** The token endpoints of Google and Apple: they check the client's credentials and return the granted ID token. */
function fakeProviders(now: () => number) {
  const grants = new Map<string, Grant>();
  const exchanges: string[] = [];
  async function token(provider: "google" | "apple", init: RequestInit): Promise<Response> {
    const params = new URLSearchParams(String(init.body));
    const grant = grants.get(params.get("code") ?? "");
    grants.delete(params.get("code") ?? "");
    exchanges.push(provider);
    const refuse = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    if (!grant || grant.provider !== provider || params.get("grant_type") !== "authorization_code"
      || params.get("redirect_uri") !== `${origin}/api/v1/auth/${provider}/callback`) return refuse();
    if (provider === "google") {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(params.get("code_verifier") ?? "")));
      if (params.get("client_id") !== googleClient.id || params.get("client_secret") !== googleClient.secret
        || Buffer.from(digest).toString("base64url") !== grant.challenge) return refuse();
    } else {
      const [header = "", payload = "", signature = ""] = (params.get("client_secret") ?? "").split(".");
      const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, appleKey.publicKey, unbase64url(signature),
        new TextEncoder().encode(`${header}.${payload}`));
      const head: unknown = JSON.parse(unbase64url(header).toString());
      const claims: unknown = JSON.parse(unbase64url(payload).toString());
      if (!valid || params.get("client_id") !== appleClient.id
        || JSON.stringify(head) !== JSON.stringify({ alg: "ES256", kid: appleClient.key })
        || JSON.stringify(claims) !== JSON.stringify({ iss: appleClient.team, iat: now(), exp: now() + 300,
          aud: "https://appleid.apple.com", sub: appleClient.id })) return refuse();
    }
    return Response.json({ id_token: `${base64url({ alg: "RS256" })}.${base64url(grant.claims)}.signature` });
  }
  return {
    grants, exchanges,
    send: (url: string, init: RequestInit) => url === "https://oauth2.googleapis.com/token" ? token("google", init)
      : url === "https://appleid.apple.com/auth/token" ? token("apple", init) : null,
  };
}

function cookies(response: Response): Record<string, string> {
  return Object.fromEntries(response.headers.getSetCookie().map(line => {
    const [pair = ""] = line.split(";");
    const at = pair.indexOf("=");
    return [pair.slice(0, at), pair.slice(at + 1)];
  }));
}

export function fixture() {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const migration of migrations) db.exec(migration);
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
  const providers = fakeProviders(() => time);
  const service = worker({ send: (url, init) => providers.send(url, init) ?? cf.send(url, init), now: () => time });
  const ASSETS = {
    fetch: async (input: RequestInfo | URL) => new URL(input instanceof Request ? input.url : String(input)).pathname === "/"
      ? new Response(landing, { headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=0, must-revalidate" } })
      : new Response(null, { status: 404 }),
  };
  const env = { DB: binding, ASSETS, SERVICE_ORIGIN: origin, REMOTE_SUFFIX: "toodo.dev",
    CF_ACCOUNT_ID: "account", CF_ZONE_ID: "zone", CF_API_TOKEN: "test-api-token", ADMIN_TOKEN: admin,
    GOOGLE_CLIENT_ID: googleClient.id, GOOGLE_CLIENT_SECRET: googleClient.secret,
    APPLE_CLIENT_ID: appleClient.id, APPLE_TEAM_ID: appleClient.team, APPLE_KEY_ID: appleClient.key, APPLE_PRIVATE_KEY: applePem };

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

  /** Posts a URL-encoded form, as a sign-in button or Apple's callback does. */
  function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
    return service.fetch(new Request(`${origin}/api/v1${path}`, {
      method: "POST", body: new URLSearchParams(fields),
      headers: { Origin: origin, "CF-Connecting-IP": "192.0.2.1", "Content-Type": "application/x-www-form-urlencoded", ...headers },
    }), env);
  }

  /** Starts a sign-in: the redirect to the provider, its query, and the cookie binding the state to the browser. */
  async function begin(provider: "google" | "apple", fields: Record<string, string> = {}, headers: Record<string, string> = {}) {
    const response = await form(`/auth/${provider}`, fields, headers);
    const location = new URL(response.headers.get("Location") ?? "about:blank");
    return { response, query: location.searchParams, location, state: cookies(response)["__Host-toodo_oauth"] ?? "" };
  }

  /** Answers as the provider would: Google with a redirect to the callback, Apple with a form post to it. */
  function callback(provider: "google" | "apple", fields: Record<string, string>, headers: Record<string, string> = {}) {
    if (provider === "apple") return form("/auth/apple/callback", fields, { Origin: "https://appleid.apple.com", ...headers });
    return service.fetch(new Request(`${origin}/api/v1/auth/google/callback?${new URLSearchParams(fields)}`, { headers }), env);
  }

  /** Grants an authorization code the fake token endpoint trades for an ID token with these claims. */
  function grant(provider: "google" | "apple", claims: Record<string, unknown>, challenge: string | null) {
    const code = crypto.randomUUID();
    providers.grants.set(code, { provider, claims, challenge });
    return code;
  }

  /**
   * Signs in through the whole round trip and returns the callback's answer and the session cookie it set, if any.
   * `cookie` is the browser's session cookie, sent where the browser would send it (not on Apple's cross-site post).
   */
  async function signIn(person: Person = {}, options: {
    readonly cookie?: Record<string, string>; readonly fields?: Record<string, string>; readonly user?: string;
  } = {}) {
    const provider = person.provider ?? "google";
    const started = await begin(provider, options.fields, options.cookie);
    const { query, state } = started;
    const code = grant(provider, {
      iss: provider === "google" ? "https://accounts.google.com" : "https://appleid.apple.com",
      aud: provider === "google" ? googleClient.id : appleClient.id,
      sub: person.subject ?? "owner", exp: time + 600, iat: time, nonce: query.get("nonce"),
      email: person.email ?? "owner@example.com",
      email_verified: provider === "google" ? person.verified ?? true : String(person.verified ?? true),
      ...(person.name && { name: person.name }),
    }, query.get("code_challenge"));
    const browser = `__Host-toodo_oauth=${state}${provider === "google" && options.cookie ? `; ${options.cookie["Cookie"]}` : ""}`;
    const response = await callback(provider, { state: query.get("state") ?? "", code, ...(options.user && { user: options.user }) },
      { Cookie: browser });
    const session = cookies(response)["__Host-toodo_session"];
    return { response, location: response.headers.get("Location"), cookie: session ? { Cookie: `__Host-toodo_session=${session}` } : null };
  }

  /** Signs in a new account with Google and returns its session cookie. */
  async function signUp(subject = "owner") {
    const { response, cookie } = await signIn({ subject, email: `${subject}@example.com` });
    if (!cookie) throw new TypeError(`Sign-in failed (${response.status} ${response.headers.get("Location")})`);
    return cookie;
  }

  return { db, cf, providers, now: () => time, advance: (seconds: number) => { time += seconds; }, request, page, post,
    form, begin, callback, grant, signIn, signUp, [Symbol.dispose]: () => db.close(),
  };
}
