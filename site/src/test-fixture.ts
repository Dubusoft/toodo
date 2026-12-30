import { Database } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import type { RelayHosts } from "./relay.ts";
import { Store } from "./store.ts";
import type { D1 } from "./store.ts";
import { worker } from "./worker.ts";

export const migrations = await Promise.all(["0001_remote_access.sql", "0002_social_sign_in.sql", "0003_machine_links.sql",
  "0004_relay_only.sql", "0005_unsuffixed_handles.sql", "0006_account_links.sql",
  "0007_machine_app.sql", "0008_drop_machines.sql", "0009_apple_refresh_token.sql",
  "0010_oauth_next.sql", "0011_one_server.sql", "0012_github_events.sql", "0013_signup_origin.sql",
  "0014_relay_unlinks.sql"]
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

export const origin = "https://toodo.dev";
export const admin = "test-admin";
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

/**
 * The token endpoints of Google and Apple: they check the client's credentials and return the granted ID token, and
 * Apple a refresh token beside it. Apple's revocation endpoint records each token it revokes, or answers `revokeStatus`
 * when a test sets one other than 200.
 */
function fakeProviders(now: () => number) {
  const grants = new Map<string, Grant>();
  const exchanges: string[] = [];
  const revocations: { readonly token: string; readonly hint: string }[] = [];
  const apple = { revokeStatus: 200 };
  async function appleClientValid(params: URLSearchParams): Promise<boolean> {
    const [header = "", payload = "", signature = ""] = (params.get("client_secret") ?? "").split(".");
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, appleKey.publicKey, unbase64url(signature),
      new TextEncoder().encode(`${header}.${payload}`));
    const head: unknown = JSON.parse(unbase64url(header).toString());
    const claims: unknown = JSON.parse(unbase64url(payload).toString());
    return valid && params.get("client_id") === appleClient.id
      && JSON.stringify(head) === JSON.stringify({ alg: "ES256", kid: appleClient.key })
      && JSON.stringify(claims) === JSON.stringify({ iss: appleClient.team, iat: now(), exp: now() + 300,
        aud: "https://appleid.apple.com", sub: appleClient.id });
  }
  async function revoke(init: RequestInit): Promise<Response> {
    const params = new URLSearchParams(String(init.body));
    if (new Headers(init.headers).get("Content-Type") !== "application/x-www-form-urlencoded" || !await appleClientValid(params)) {
      return Response.json({ error: "invalid_client" }, { status: 400 });
    }
    if (apple.revokeStatus !== 200) return Response.json({ error: "invalid_request" }, { status: apple.revokeStatus });
    revocations.push({ token: params.get("token") ?? "", hint: params.get("token_type_hint") ?? "" });
    return new Response(null, { status: 200 });
  }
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
    } else if (!await appleClientValid(params)) {
      return refuse();
    }
    const idToken = `${base64url({ alg: "RS256" })}.${base64url(grant.claims)}.signature`;
    return Response.json(provider === "apple"
      ? { id_token: idToken, refresh_token: `apple-refresh-${String(grant.claims["sub"])}`, access_token: "apple-access" }
      : { id_token: idToken, refresh_token: "google-refresh", access_token: "google-access" });
  }
  return {
    grants, exchanges, revocations, apple,
    send: (url: string, init: RequestInit) => url === "https://oauth2.googleapis.com/token" ? token("google", init)
      : url === "https://appleid.apple.com/auth/token" ? token("apple", init)
      : url === "https://appleid.apple.com/auth/revoke" ? revoke(init) : null,
  };
}

/** The relay's Durable Objects: records each unlink by host id, or fails it for the host ids in `failing`. */
function fakeRelay() {
  const unlinks: { readonly hostId: string; readonly tokenHash: string }[] = [];
  const failing = new Set<string>();
  const hosts: RelayHosts = {
    idFromName: name => ({ name, toString: () => name, equals: other => other.toString() === name }),
    get: id => ({
      async unlink(tokenHash) {
        const hostId = id.toString();
        if (failing.has(hostId)) throw new Error("The relay is unavailable");
        unlinks.push({ hostId, tokenHash });
      },
    }),
  };
  return { unlinks, failing, hosts };
}

/** Gives a request the `cf` properties Cloudflare attaches to requests in Workers, which a plain `Request` lacks. */
function withCf(request: Request, cf?: object): Request {
  if (cf) Object.defineProperty(request, "cf", { value: cf });
  return request;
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
  let time = 1_800_000_000;
  const providers = fakeProviders(() => time);
  const relay = fakeRelay();
  /** Fake GitHub answers a test registers by URL, checked before the request is rejected. */
  const github = new Map<string, (init: RequestInit) => Response | Promise<Response>>();
  const service = worker({
    send: async (url, init) => providers.send(url, init) ?? github.get(url)?.(init)
      ?? Promise.reject(new TypeError(`Unexpected request: ${url}`)),
    now: () => time,
  });
  // The App's credentials stay unset unless a test acts as the App, so the Cron trigger asks GitHub for nothing.
  const app: { GITHUB_APP_ID?: string; GITHUB_APP_PRIVATE_KEY?: string } = {};
  const env = Object.assign(app, { DB: binding, HOSTS: relay.hosts, SERVICE_ORIGIN: origin, REMOTE_SUFFIX: "toodo.dev",
    ADMIN_TOKEN: admin,
    GOOGLE_CLIENT_ID: googleClient.id, GOOGLE_CLIENT_SECRET: googleClient.secret,
    APPLE_CLIENT_ID: appleClient.id, APPLE_TEAM_ID: appleClient.team, APPLE_KEY_ID: appleClient.key, APPLE_PRIVATE_KEY: applePem,
    GITHUB_WEBHOOK_SECRET: "test-webhook-secret", GITHUB_CLIENT_ID: "github-client", GITHUB_CLIENT_SECRET: "github-secret",
    GITHUB_APP_SLUG: "toodo-connector-for-github" });

  function request(path: string, options: {
    readonly method?: string; readonly input?: unknown; readonly headers?: Record<string, string>;
  } = {}) {
    const headers = { Origin: origin, "CF-Connecting-IP": "192.0.2.1", ...options.headers };
    const base = { method: options.method ?? "GET", headers };
    return service.fetch(new Request(`${origin}/api/v1${path}`, options.input === undefined
      ? base.method === "GET" ? base : { ...base, body: new Uint8Array() }
      : { ...base, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(options.input) }), env);
  }

  function post(path: string, input?: unknown, headers?: Record<string, string>) {
    return request(path, { method: "POST", input, ...(headers && { headers }) });
  }

  /** Gets a path outside the API, as a browser following a link does. */
  function page(path: string) {
    return service.fetch(new Request(`${origin}${path}`), env);
  }

  /** Posts a URL-encoded form, as a sign-in button or Apple's callback does. */
  function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}, cf?: object) {
    return service.fetch(withCf(new Request(`${origin}/api/v1${path}`, {
      method: "POST", body: new URLSearchParams(fields),
      headers: { Origin: origin, "CF-Connecting-IP": "192.0.2.1", "Content-Type": "application/x-www-form-urlencoded", ...headers },
    }), cf), env);
  }

  /** Starts a sign-in: the redirect to the provider, its query, and the cookie binding the state to the browser. */
  async function begin(provider: "google" | "apple", fields: Record<string, string> = {}, headers: Record<string, string> = {}) {
    const response = await form(`/auth/${provider}`, fields, headers);
    const location = new URL(response.headers.get("Location") ?? "about:blank");
    return { response, query: location.searchParams, location, state: cookies(response)["__Host-toodo_oauth"] ?? "" };
  }

  /** Answers as the provider would: Google with a redirect to the callback, Apple with a form post to it. */
  function callback(provider: "google" | "apple", fields: Record<string, string>, headers: Record<string, string> = {}, cf?: object) {
    if (provider === "apple") return form("/auth/apple/callback", fields, { Origin: "https://appleid.apple.com", ...headers }, cf);
    return service.fetch(withCf(new Request(`${origin}/api/v1/auth/google/callback?${new URLSearchParams(fields)}`, { headers }), cf), env);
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
    readonly cf?: object;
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
      { Cookie: browser }, options.cf);
    const session = cookies(response)["__Host-toodo_session"];
    return { response, location: response.headers.get("Location"), cookie: session ? { Cookie: `__Host-toodo_session=${session}` } : null };
  }

  /** Signs in a new account with Google and returns its session cookie. */
  async function signUp(subject = "owner") {
    const { response, cookie } = await signIn({ subject, email: `${subject}@example.com` });
    if (!cookie) throw new TypeError(`Sign-in failed (${response.status} ${response.headers.get("Location")})`);
    return cookie;
  }

  return { db, store: new Store(binding, () => time), providers, relay, github, env, now: () => time,
    scheduled: () => service.scheduled({} as ScheduledController, env),
    fetch: (request: Request) => service.fetch(request, env), advance: (seconds: number) => { time += seconds; }, request, post, page,
    form, begin, callback, grant, signIn, signUp, [Symbol.dispose]: () => db.close(),
  };
}
