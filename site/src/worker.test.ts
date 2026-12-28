import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { HANDLE_PATTERN, RELAY_APPS } from "../../src/lib/remote-access.ts";
import type { AccountReply, AccountSessionReply, ConnectApproveReply, ConnectPollReply, ConnectRequest, LinkCodeReply } from "../../src/lib/remote-access.ts";
import { hash } from "./crypto.ts";
import type { Download, DownloadsReply, DownloadTarget } from "./downloads.ts";
import { handleBase } from "./handles.ts";
import { admin, fixture, migrations, origin } from "./test-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const adminHeader = { Authorization: `Bearer ${admin}` };

async function device(f: Fixture, start: Record<string, string> = {}): Promise<ConnectRequest> {
  const response = await f.post("/connect", { machine: "Workshop", ...start });
  expect(response.status).toBe(200);
  return response.json<ConnectRequest>();
}

async function authorize(f: Fixture, cookie: Record<string, string>, start: Record<string, string> = {}) {
  const connect = await device(f, start);
  expect((await f.post("/connect/approve", { userCode: connect.userCode }, cookie)).status).toBe(200);
  const issued = await f.post("/connect/token", { deviceCode: connect.deviceCode });
  const result = await issued.json<ConnectPollReply>();
  if (result.status !== "approved") throw new Error(`Expected approval, got ${result.status}`);
  return { Authorization: `Bearer ${result.machineToken}` };
}

const accountOf = async (f: Fixture, cookie: Record<string, string>) =>
  (await f.request("/account", { headers: cookie })).json<AccountReply>();

/** Where the header's Open Toodo goes: the app at a host's relay link, or the account page. */
const opens = async (f: Fixture, headers: Record<string, string>) =>
  (await f.request("/account/open", { headers })).headers.get("Location");
const accountPage = `${origin}/account/`;
/** The app's link to a host with the one-time grant that signs the browser in there. */
const appLink = (hostId: string, app: string = RELAY_APPS.latest) =>
  new RegExp(`^${app.replaceAll(".", "\\.")}/#host=${hostId}&grant=[0-9a-f]{64}$`);

/** The name of the handle the account holds, read from the database: the account's replies do not carry it. */
async function handleOf(f: Fixture, cookie: Record<string, string>): Promise<string> {
  const token = /__Host-toodo_session=([0-9a-f]{64})/.exec(cookie.Cookie ?? "")?.[1] ?? "";
  const held = f.db.query("SELECT handle FROM handles JOIN sessions USING (user_id) WHERE token_hash = ?")
    .get(await hash(token)) as { readonly handle: string } | null;
  if (!held) throw new Error("Expected the account to hold a handle");
  return held.handle;
}

async function machine(f: Fixture) {
  const cookie = await f.signUp("workshop");
  return { cookie, handle: await handleOf(f, cookie), auth: await authorize(f, cookie) };
}

/** Makes the next handle suffixes these, in order; other random draws stay random. */
function drawSuffixes(...suffixes: string[]) {
  const random = crypto.getRandomValues.bind(crypto) as typeof crypto.getRandomValues;
  const draw = spyOn(crypto, "getRandomValues");
  draw.mockImplementation(array => {
    const next = array instanceof Uint8Array && array.length === 4 ? suffixes.shift() : undefined;
    if (next === undefined || !(array instanceof Uint8Array)) return random(array);
    array.set(Array.from(next, character => "abcdefghijklmnopqrstuvwxyz0123456789".indexOf(character)));
    return array;
  });
  return draw;
}

test("Google sign-in creates an account with a protected session, which logout revokes", async () => {
  using f = fixture();
  const { query, location, response, state } = await f.begin("google");
  expect(response.status).toBe(303);
  expect(location.origin + location.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  expect(Object.fromEntries(query)).toMatchObject({ client_id: "google-client", response_type: "code", scope: "openid email profile",
    redirect_uri: `${origin}/api/v1/auth/google/callback`, code_challenge_method: "S256", state });
  expect(response.headers.getSetCookie()).toEqual([
    `__Host-toodo_oauth=${state}; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=600`,
  ]);
  const signed = await f.signIn({ email: "Owner@Example.com", name: "Owner" });
  expect(signed.response.status).toBe(303);
  expect(signed.location).toBe(`${origin}/account/`);
  expect(signed.response.headers.getSetCookie()).toEqual([
    "__Host-toodo_oauth=; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=0",
    expect.stringMatching(/^__Host-toodo_session=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/),
  ]);
  const cookie = signed.cookie ?? {};
  const assigned = await accountOf(f, cookie);
  expect(assigned).toEqual({
    identities: [{ provider: "google", email: "owner@example.com", name: "Owner" }],
    remote: { status: "active", enabled: false, machine: null, machines: [], online: false },
  });
  expect(await handleOf(f, cookie)).toBe("owner");
  expect((await f.post("/account/logout", undefined, cookie)).headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect((await f.request("/account", { headers: cookie })).status).toBe(401);
  const again = await f.signIn();
  expect(await accountOf(f, again.cookie ?? {})).toEqual(assigned);
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
});

test.each([RELAY_APPS.latest, RELAY_APPS.dev])("the app built for the relay at %s logs the browser out of its account, and may read the answer", async app => {
  using f = fixture();
  const cookie = await f.signUp();
  const reply = await f.post("/account/logout", undefined, { ...cookie, Origin: app });
  expect(reply.status).toBe(200);
  expect(reply.headers.get("Access-Control-Allow-Origin")).toBe(app);
  expect(reply.headers.get("Access-Control-Allow-Credentials")).toBe("true");
  expect(reply.headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect((await f.request("/account", { headers: cookie })).status).toBe(401);
  expect(await opens(f, cookie)).toBe(`${origin}/account/?mode=signin`);
  // A browser whose session already ended is logged out all the same.
  expect((await f.post("/account/logout", undefined, { Origin: app })).status).toBe(200);
  const own = await f.post("/account/logout", undefined, cookie);
  expect(own.status).toBe(200);
  expect(own.headers.get("Access-Control-Allow-Origin")).toBeNull();
});

test("the session endpoint answers signed out too and lists only configured providers", async () => {
  using f = fixture();
  const signedOut = await f.request("/account/session");
  expect(signedOut.status).toBe(200);
  expect(await signedOut.json<AccountSessionReply>()).toEqual({ account: null, providers: ["google", "apple"] });
  const cookie = await f.signUp();
  expect(await (await f.request("/account/session", { headers: cookie })).json<AccountSessionReply>()).toEqual({
    account: { identities: [{ provider: "google", email: "owner@example.com", name: null }],
      remote: expect.objectContaining({ status: "active" }) },
    providers: ["google", "apple"],
  });
  expect(await (await f.request("/account/session", { headers: { Cookie: `__Host-toodo_session=${"0".repeat(64)}` } })).json())
    .toMatchObject({ account: null });
});

test("Apple signs in with a signed client secret, keeps the first name it sends, and private relay addresses", async () => {
  using f = fixture();
  const { query, location } = await f.begin("apple");
  expect(location.origin + location.pathname).toBe("https://appleid.apple.com/auth/authorize");
  expect(Object.fromEntries(query)).toMatchObject({ client_id: "dev.toodo.test", scope: "name email", response_mode: "form_post" });
  expect(query.has("code_challenge")).toBe(false);
  const relay = { provider: "apple", subject: "001234.apple", email: "x7k2@privaterelay.appleid.com" } as const;
  const first = await f.signIn(relay, { user: JSON.stringify({ name: { firstName: "Ada", lastName: "Lovelace" }, email: relay.email }) });
  expect(first.location).toBe(`${origin}/account/`);
  expect(f.providers.exchanges).toEqual(["apple"]);
  const later = await f.signIn(relay);
  expect(await accountOf(f, later.cookie ?? {})).toEqual({
    identities: [{ provider: "apple", email: relay.email, name: "Ada Lovelace" }],
    remote: expect.objectContaining({ status: "active" }),
  });
  expect(await handleOf(f, later.cookie ?? {})).toBe("x7k2");
});

const originOf = (f: Fixture) =>
  f.db.query("SELECT created_at, signup_country, signup_asn, signup_as_org FROM users").all();

test("a new account records when it was created and the country, ASN and organization of its request", async () => {
  using f = fixture();
  const cf = { country: "KR", asn: 4766, asOrganization: "Korea Telecom" };
  await f.signIn({}, { cf });
  const stored = { created_at: f.now(), signup_country: "KR", signup_asn: 4766, signup_as_org: "Korea Telecom" };
  expect(originOf(f)).toEqual([stored]);
  f.advance(60);
  await f.signIn({}, { cf: { country: "US", asn: 15169, asOrganization: "Google" } });
  expect(originOf(f)).toEqual([stored]);
});

test("a new account without Cloudflare origin data keeps its creation time and no origin", async () => {
  using f = fixture();
  await f.signIn();
  expect(originOf(f)).toEqual([{ created_at: f.now(), signup_country: null, signup_asn: null, signup_as_org: null }]);
  await f.signIn({ subject: "odd" }, { cf: { country: "korea", asn: -1, asOrganization: "bad\norg" } });
  expect(originOf(f)[1]).toEqual({ created_at: f.now(), signup_country: null, signup_asn: null, signup_as_org: null });
});

test("the same email from another provider makes a separate account, and an unverified email is not kept", async () => {
  using f = fixture();
  const google = await f.signIn({ subject: "g-1", email: "shared@example.com" });
  const apple = await f.signIn({ provider: "apple", subject: "a-1", email: "shared@example.com" });
  expect(await accountOf(f, google.cookie ?? {})).toMatchObject({ identities: [{ provider: "google" }] });
  expect(await accountOf(f, apple.cookie ?? {})).toMatchObject({ identities: [{ provider: "apple", email: "shared@example.com" }] });
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 2 });
  const [first, second] = [await handleOf(f, google.cookie ?? {}), await handleOf(f, apple.cookie ?? {})];
  expect([first, second]).toEqual(["shared", expect.stringMatching(/^shared-[a-z0-9]{4}$/)]);
  expect(first).not.toBe(second);
  const unverified = await f.signIn({ subject: "g-2", email: "someone@example.com", verified: false });
  expect(await accountOf(f, unverified.cookie ?? {})).toMatchObject({ identities: [{ provider: "google", email: null }] });
  expect(await handleOf(f, unverified.cookie ?? {})).toMatch(/^toodo-[a-z0-9]{4}$/);
});

test("a signed-in account connects another provider only on request and always keeps one to sign in with", async () => {
  using f = fixture();
  const cookie = await f.signUp("owner");
  // Apple posts its answer cross-site, so the session cookie does not come along: the state names the account.
  const linked = await f.signIn({ provider: "apple", subject: "a-owner" }, { cookie, fields: { intent: "link" } });
  expect(linked.location).toBe(`${origin}/account/`);
  expect(linked.cookie).toBeNull();
  expect(await accountOf(f, cookie)).toMatchObject({ identities: [{ provider: "google" }, { provider: "apple" }] });
  const viaApple = await f.signIn({ provider: "apple", subject: "a-owner" });
  expect(await accountOf(f, viaApple.cookie ?? {})).toMatchObject({ identities: [{ provider: "google" }, { provider: "apple" }] });

  const other = await f.signUp("other");
  const taken = await f.signIn({ provider: "apple", subject: "a-owner" }, { cookie: other, fields: { intent: "link" } });
  expect(taken.location).toBe(`${origin}/account/?error=taken`);
  const second = await f.signIn({ subject: "another-google" }, { cookie, fields: { intent: "link" } });
  expect(second.location).toBe(`${origin}/account/?error=connected`);
  expect((await f.form("/auth/apple", { intent: "link" })).status).toBe(401);

  const remove = (provider: string, headers: Record<string, string>) => f.request(`/account/identities/${provider}`, { method: "DELETE", headers });
  expect((await remove("apple", cookie)).status).toBe(200);
  expect((await remove("apple", cookie)).status).toBe(404);
  expect((await remove("google", cookie)).status).toBe(409);
  expect(await accountOf(f, cookie)).toMatchObject({ identities: [{ provider: "google" }] });
});

test("a sign-in is refused without its browser's state, once used, when cancelled, or with a wrong ID token", async () => {
  using f = fixture();
  const started = await f.begin("google");
  const state = started.query.get("state") ?? "";
  const answer = (code: string, cookie = `__Host-toodo_oauth=${state}`) => f.callback("google", { state, code }, { Cookie: cookie });
  const claims = { iss: "https://accounts.google.com", aud: "google-client", sub: "x", exp: f.now() + 600,
    nonce: started.query.get("nonce") };
  const challenge = started.query.get("code_challenge");
  const refused = async (response: Response, reason: string) => {
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(`${origin}/account/?error=${reason}`);
    expect(response.headers.getSetCookie().some(line => line.startsWith("__Host-toodo_session="))).toBe(false);
  };
  await refused(await answer(f.grant("google", claims, challenge), `__Host-toodo_oauth=${"1".repeat(64)}`), "expired");
  await refused(await answer(f.grant("google", { ...claims, nonce: "forged" }, challenge)), "failed");
  await refused(await answer(f.grant("google", claims, challenge)), "expired");

  for (const wrong of [{ aud: "another-client" }, { iss: "https://evil.example" }, { exp: f.now() }]) {
    const next = await f.begin("google");
    const code = f.grant("google", { ...claims, nonce: next.query.get("nonce"), ...wrong }, next.query.get("code_challenge"));
    await refused(await f.callback("google", { state: next.state, code }, { Cookie: `__Host-toodo_oauth=${next.state}` }), "failed");
  }
  const cancelled = await f.begin("apple");
  await refused(await f.callback("apple", { state: cancelled.state, error: "user_cancelled_authorize" },
    { Cookie: `__Host-toodo_oauth=${cancelled.state}` }), "cancelled");
  const expired = await f.begin("google");
  f.advance(600);
  await refused(await f.callback("google", { state: expired.state, code: "x" }, { Cookie: `__Host-toodo_oauth=${expired.state}` }), "expired");
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 0 });
});

test("sign-in starts only from the service origin, for a configured provider, and carries a device code through", async () => {
  using f = fixture();
  expect((await f.form("/auth/google", {}, { Origin: "https://elsewhere.test" })).status).toBe(403);
  expect((await f.form("/auth/github", {})).status).toBe(404);
  expect((await f.request("/auth/google/callback", { method: "POST", input: {} })).status).toBe(404);
  const request = await device(f);
  const signed = await f.signIn({}, { fields: { code: request.userCode.toLowerCase() } });
  expect(signed.location).toBe(`${origin}/connect/?code=${request.userCode}`);
  const ignored = await f.signIn({ subject: "b" }, { fields: { code: "../../evil" } });
  expect(ignored.location).toBe(`${origin}/account/`);
});

test("sign-in lands on the account's online handle, and on the account page while it is offline", async () => {
  using f = fixture();
  const workshop = { subject: "workshop", email: "workshop@example.com" };
  const { cookie, auth } = await machine(f);
  expect((await f.signIn(workshop)).location).toBe(`${origin}/account/`);
  expect((await f.post("/remote/enable", {}, auth)).status).toBe(200);
  expect((await f.signIn(workshop)).location).toBe(`${origin}/account/`);
  expect((await f.post("/relay/host", { hostId: hostA }, auth)).status).toBe(200);
  const signed = await f.signIn(workshop);
  expect(signed.response.status).toBe(303);
  expect(signed.location).toMatch(appLink(hostA));
  expect(signed.cookie).not.toBeNull();
  const request = await device(f);
  expect((await f.signIn(workshop, { fields: { code: request.userCode } })).location)
    .toBe(`${origin}/connect/?code=${request.userCode}`);
  expect((await f.signIn({ provider: "apple", subject: "001.workshop" }, { cookie, fields: { intent: "link" } })).location)
    .toBe(`${origin}/account/`);
  expect((await f.post("/remote/disable", undefined, auth)).status).toBe(200);
  expect((await f.signIn(workshop)).location).toBe(`${origin}/account/`);
});

test("the sign-in migration keeps accounts and their handles and signs browsers out", () => {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.exec(migrations[0] ?? "");
  db.run("INSERT INTO users (id, email, salt, password_hash) VALUES (7, 'old@example.com', 's', 'h')");
  db.run("INSERT INTO sessions VALUES ('t', 7, 99)");
  db.run("INSERT INTO handles (handle, hostname, user_id, status) VALUES ('workshop', 'workshop.toodo.dev', 7, 'active')");
  // D1 applies a migration in one transaction.
  db.transaction(() => db.exec(migrations[1] ?? ""))();
  expect(db.query("SELECT * FROM users").all()).toEqual([{ id: 7 }]);
  expect(db.query("SELECT user_id FROM sessions").all()).toEqual([]);
  expect(db.query("SELECT user_id FROM handles").all()).toEqual([{ user_id: 7 }]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  db.close();
});

test("the machine links migration keeps a linked machine signed in as its handle's primary", () => {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const migration of migrations.slice(0, 2)) db.exec(migration);
  db.run("INSERT INTO users (id) VALUES (7)");
  db.run("INSERT INTO handles (handle, hostname, user_id, status) VALUES ('workshop', 'workshop.toodo.dev', 7, 'active')");
  db.run("INSERT INTO machines (handle, name, token_hash, request_id) VALUES ('workshop', 'Workshop', 'digest', 'request')");
  db.transaction(() => db.exec(migrations[2] ?? ""))();
  expect(db.query("SELECT handle, name, token_hash, request_id, host_id, is_primary FROM machine_links").all()).toEqual([
    { handle: "workshop", name: "Workshop", token_hash: "digest", request_id: "request", host_id: null, is_primary: 1 },
  ]);
  expect(() => db.run("INSERT INTO machine_links (handle, name, request_id, is_primary) VALUES ('workshop', 'Runner', 'r2', 1)"))
    .toThrow(/UNIQUE/);
  db.close();
});

test("the one-server migration keeps the primary machine as the server and makes every other machine a runner", () => {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const migration of migrations.slice(0, 10)) db.exec(migration);
  db.run("INSERT INTO users (id) VALUES (7)");
  db.run("INSERT INTO handles (handle, hostname, user_id, status) VALUES ('workshop', 'workshop.toodo.dev', 7, 'active')");
  db.run(`INSERT INTO machine_links (handle, name, token_hash, request_id, is_primary) VALUES
    ('workshop', 'Server', 'd1', 'r1', 1), ('workshop', 'Runner', 'd2', 'r2', 0)`);
  db.run("INSERT INTO connect_requests (id, user_code, machine, expires_at, status) VALUES ('c1', 'ABCD-EFGH', 'Old', 1, 'pending')");
  db.transaction(() => db.exec(migrations[10] ?? ""))();
  expect(db.query("SELECT name, is_primary, runner FROM machine_links ORDER BY id").all()).toEqual([
    { name: "Server", is_primary: 1, runner: 0 }, { name: "Runner", is_primary: 0, runner: 1 },
  ]);
  expect(db.query("SELECT role FROM connect_requests").all()).toEqual([{ role: null }]);
  db.close();
});

test("the relay-only migration keeps each handle and its switch and drops the tunnel columns", () => {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const migration of migrations.slice(0, 3)) db.exec(migration);
  db.run("INSERT INTO users (id) VALUES (7)");
  db.run(`INSERT INTO handles (handle, hostname, user_id, status, transport, tunnel_id, dns_id, port, enabled)
    VALUES ('workshop', 'workshop.toodo.dev', 7, 'active', 'cloudflared', 'tunnel', 'dns', 8765, 1)`);
  db.transaction(() => db.exec(migrations[3] ?? ""))();
  expect(db.query("SELECT * FROM handles").all()).toEqual([{ handle: "workshop", hostname: "workshop.toodo.dev", user_id: 7,
    status: "active", quarantine_until: null, reason: null, enabled: 1, operation_id: null, operation_until: null }]);
  db.close();
});

test("the unsuffixed-handles migration renames a suffixed handle to its free base, with every row that names it", () => {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const migration of migrations.slice(0, 4)) db.exec(migration);
  const owners: [number, string, string][] = [
    [7, "Ada.Lovelace+toodo@example.com", "ada-lovelace-k3x9"], // renamed
    [8, "bob@example.com", "bob-aaaa"], // "bob" is quarantined
    [9, "mary-jane@example.com", "mary-jane"], // no suffix to drop
    [10, "test@example.com", "test-abcd"], // reserved
    [11, "cyd@example.com", "cyd-aaaa"], // one of two with the same base is renamed
    [12, "cyd@example.org", "cyd-bbbb"],
  ];
  for (const [id, email, handle] of owners) {
    db.run("INSERT INTO users (id) VALUES (?)", [id]);
    db.run("INSERT INTO identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)", [`g-${id}`, id, email]);
    db.run("INSERT INTO handles (handle, hostname, user_id, status, enabled) VALUES (?, ?, ?, 'active', 1)", [handle, `${handle}.toodo.dev`, id]);
  }
  db.run("INSERT INTO handles (handle, hostname, status, quarantine_until) VALUES ('bob', 'bob.toodo.dev', 'released', 99)");
  db.run("INSERT INTO machine_links (handle, name, token_hash, request_id, host_id, is_primary) VALUES ('ada-lovelace-k3x9', 'Workshop', 'digest', 'r1', 'host', 1)");
  db.run("INSERT INTO machines (handle, name, token_hash, request_id) VALUES ('ada-lovelace-k3x9', 'Workshop', 'digest', 'r1')");
  db.run("INSERT INTO connect_requests (id, user_code, machine, expires_at, status, handle) VALUES ('c1', 'CODE', 'Workshop', 1, 'consumed', 'ada-lovelace-k3x9')");
  db.run("INSERT INTO audit_log (handle, action, created_at) VALUES ('ada-lovelace-k3x9', 'enable', 1)");
  db.transaction(() => db.exec(migrations[4] ?? ""))();
  expect(db.query("SELECT handle, hostname, user_id, enabled FROM handles WHERE user_id IS NOT NULL ORDER BY user_id").all()).toEqual([
    { handle: "ada-lovelace", hostname: "ada-lovelace.toodo.dev", user_id: 7, enabled: 1 },
    { handle: "bob-aaaa", hostname: "bob-aaaa.toodo.dev", user_id: 8, enabled: 1 },
    { handle: "mary-jane", hostname: "mary-jane.toodo.dev", user_id: 9, enabled: 1 },
    { handle: "test-abcd", hostname: "test-abcd.toodo.dev", user_id: 10, enabled: 1 },
    { handle: "cyd", hostname: "cyd.toodo.dev", user_id: 11, enabled: 1 },
    { handle: "cyd-bbbb", hostname: "cyd-bbbb.toodo.dev", user_id: 12, enabled: 1 },
  ]);
  for (const table of ["machine_links", "machines", "connect_requests", "audit_log"]) {
    expect(db.query(`SELECT handle FROM ${table}`).all()).toEqual([{ handle: "ada-lovelace" }]);
  }
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'handle_renames'").all()).toEqual([]);
  db.close();
});

test("the drop-machines migration removes machines and leaves machine_links intact", () => {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const migration of migrations.slice(0, 7)) db.exec(migration);
  db.run("INSERT INTO users (id) VALUES (1)");
  db.run("INSERT INTO handles (handle, hostname, user_id, status, enabled) VALUES ('ada', 'ada.toodo.dev', 1, 'active', 1)");
  db.run("INSERT INTO machine_links (handle, name, token_hash, request_id, host_id, is_primary) VALUES ('ada', 'Workshop', 'digest', 'r1', 'host', 1)");
  db.run("INSERT INTO machines (handle, name, token_hash, request_id) VALUES ('ada', 'Workshop', 'digest', 'r1')");
  db.transaction(() => db.exec(migrations[7] ?? ""))();
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'machines'").all()).toEqual([]);
  expect(db.query("SELECT handle, name, token_hash, host_id, is_primary FROM machine_links").all()).toEqual([
    { handle: "ada", name: "Workshop", token_hash: "digest", host_id: "host", is_primary: 1 },
  ]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  db.close();
});

test("Open Toodo lands where a sign-in does, and a browser without a session signs in first", async () => {
  using f = fixture();
  const signIn = `${origin}/account/?mode=signin`;
  expect(await opens(f, {})).toBe(signIn);
  const { cookie, auth } = await machine(f);
  expect(await accountOf(f, cookie)).toMatchObject({ remote: { machine: "Workshop", online: false } });
  expect(await opens(f, cookie)).toBe(accountPage);
  expect((await f.post("/remote/enable", {}, auth)).status).toBe(200);
  expect((await f.post("/relay/host", { hostId: hostA }, auth)).status).toBe(200);
  const open = await f.request("/account/open", { headers: cookie });
  expect(open.status).toBe(303);
  expect(open.headers.get("Location")).toMatch(appLink(hostA));
  expect(open.headers.get("Cache-Control")).toBe("no-store");
  expect((await f.post("/remote/disable", undefined, auth)).status).toBe(200);
  expect(await opens(f, cookie)).toBe(accountPage);
  expect(await (await f.request("/account/session", { headers: cookie })).json<AccountSessionReply>())
    .toMatchObject({ account: { remote: { online: false } } });
  expect(await opens(f, { Cookie: `__Host-toodo_session=${"0".repeat(64)}` })).toBe(signIn);
  expect((await f.post("/account/logout", undefined, cookie)).status).toBe(200);
  expect(await opens(f, cookie)).toBe(signIn);
  expect(await (await f.request("/account/session", { headers: cookie })).json<AccountSessionReply>())
    .toMatchObject({ account: null });
});

test("a session in use slides to 30 days from its last day of use", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  expect((await f.request("/account", { headers: cookie })).headers.get("Set-Cookie")).toBeNull();
  f.advance(29 * 86400);
  const renewed = (await f.request("/account", { headers: cookie })).headers.get("Set-Cookie");
  expect(renewed).toBe(`${cookie.Cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
  f.advance(29 * 86400);
  expect((await f.request("/account/session", { headers: cookie })).headers.get("Set-Cookie")).toBe(renewed);
  f.advance(30 * 86400);
  expect((await f.request("/account", { headers: cookie })).status).toBe(401);
  expect((await f.request("/account/session", { headers: cookie })).headers.get("Set-Cookie")).toBeNull();
});

test("sign-in starts are limited per address", async () => {
  using f = fixture();
  for (let i = 0; i < 20; i++) expect((await f.begin("google")).response.status).toBe(303);
  expect((await f.begin("google")).response.status).toBe(429);
  expect((await f.begin("google", {}, { "CF-Connecting-IP": "192.0.2.2" })).response.status).toBe(303);
});

test("cross-origin cookie writes and oversized or malformed inputs are refused", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  const { userCode } = await device(f);
  expect((await f.post("/connect/approve", { userCode }, { ...cookie, Origin: "https://elsewhere.test" })).status).toBe(403);
  expect((await f.post("/account/logout", undefined, { ...cookie, Origin: "null" })).status).toBe(403);
  expect((await f.post("/connect", { machine: "a".repeat(4096) })).status).toBe(400);
  expect((await f.post("/connect", ["Workshop"])).status).toBe(400);
  expect(await accountOf(f, cookie)).toMatchObject({ remote: { machine: null } });
});

test.each([
  ["Ada.Lovelace+toodo@example.com", "ada-lovelace"],
  ["42_dev..ops-@example.com", "dev-ops"],
  [`${"a".repeat(26)}.b@example.com`, "a".repeat(26)],
  ["\uD64D\uAE38\uB3D9@example.com", "toodo"],
  [null, "toodo"],
])("a handle for %p starts from %p", (email, base) => {
  expect(handleBase(email)).toBe(base);
  expect(HANDLE_PATTERN.test(`${base}-z9z9`)).toBe(true);
});

test("sign-in assigns the bare name, suffixes it only on a collision, and approval replaces a released one", async () => {
  using f = fixture();
  // Other (a suffix, then another draw on its collision), the quarantined name's replacement, a third on the bare name.
  const draw = drawSuffixes("aaaa", "aaaa", "bbbb", "cccc");
  try {
    const owner = (await f.signIn({ subject: "g-ada", email: "ada@example.com" })).cookie ?? {};
    const other = (await f.signIn({ provider: "apple", subject: "a-ada", email: "ada@example.com" })).cookie ?? {};
    const third = (await f.signIn({ provider: "apple", subject: "a-ada-2", email: "ada+work@example.com" })).cookie ?? {};
    expect([await handleOf(f, owner), await handleOf(f, other), await handleOf(f, third)]).toEqual(["ada", "ada-aaaa", "ada-bbbb"]);
    // A later sign-in keeps the handle, and a link to another provider does not add one.
    const again = (await f.signIn({ subject: "g-ada", email: "ada@example.com" })).cookie ?? {};
    await f.signIn({ provider: "apple", subject: "a-owner" }, { cookie: again, fields: { intent: "link" } });
    expect(await handleOf(f, again)).toBe("ada");

    // The account page no longer releases a handle.
    expect((await f.request("/handles/ada", { method: "DELETE", headers: owner })).status).toBe(404);
    // One released before that stays quarantined, so approving a machine assigns another one.
    f.db.run("UPDATE handles SET user_id = NULL, status = 'released', enabled = 0, quarantine_until = ? WHERE handle = 'ada'",
      [f.now() + 30 * 86400]);
    expect((await accountOf(f, owner)).remote).toBeNull();
    await authorize(f, owner);
    expect(await accountOf(f, owner)).toMatchObject({ remote: { machine: "Workshop" } });
    expect(await handleOf(f, owner)).toBe("ada-cccc");
    f.advance(30 * 86400);
    const later = (await f.signIn({ subject: "g-ada-2", email: "ada@example.com" })).cookie ?? {};
    expect(await handleOf(f, later)).toBe("ada");
  } finally {
    draw.mockRestore();
  }
});

test("device approval discloses the token only once even when two polls race", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  const handle = await handleOf(f, cookie);
  const request = await device(f);
  expect(request.userCode).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  expect(new URL(request.verificationUrl).searchParams.get("code")).toBe(request.userCode);
  expect(request.interval).toBe(5);
  expect(request.expiresAt).toBe(f.now() + 600);
  const get = () => f.post("/connect/token", { deviceCode: request.deviceCode });
  expect(await (await get()).json()).toEqual({ status: "pending" });
  expect(await (await f.request(`/connect/${request.userCode}`, { headers: cookie })).json()).toEqual({
    machine: "Workshop", expiresAt: f.now() + 600,
  });
  const approved = await f.post("/connect/approve", { userCode: request.userCode }, cookie);
  expect(approved.status).toBe(200);
  const { machineId } = await approved.json<ConnectApproveReply>();
  const results = await Promise.all([get(), get()].map(async result => (await result).json<ConnectPollReply>()));
  expect(results.map(result => result.status).sort()).toEqual(["approved", "expired"]);
  const issued = results.find(result => result.status === "approved");
  expect(issued).toMatchObject({ handle, hostname: `${handle}.toodo.dev`, machineToken: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(await (await get()).json()).toEqual({ status: "expired" });
  const account = await (await f.request("/account", { headers: cookie })).json<AccountReply>();
  expect(account.remote?.machines.map(machine => machine.id)).toEqual([machineId]);
});

test("denied and expired device requests cannot be approved", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  const refused = await device(f);
  const expired = await device(f);
  expect((await f.post("/connect/deny", { userCode: refused.userCode }, cookie)).status).toBe(200);
  expect(await (await f.post("/connect/token", refused)).json()).toEqual({ status: "denied" });
  expect((await f.post("/connect/approve", { userCode: refused.userCode }, cookie)).status).toBe(404);
  f.advance(600);
  expect(await (await f.post("/connect/token", expired)).json()).toEqual({ status: "expired" });
  expect((await f.post("/connect/approve", { userCode: expired.userCode }, cookie)).status).toBe(404);
});

test("a sign-in opens the primary machine's relay host id while remote access is on", async () => {
  using f = fixture();
  const { cookie, handle, auth } = await machine(f);
  expect(await opens(f, cookie)).toBe(accountPage);
  const enabled = await f.post("/remote/enable", {}, auth);
  // `hostname` stays in the reply for hosts installed before the handle's address was removed.
  expect(await enabled.json()).toEqual({ handle, hostname: `${handle}.toodo.dev`, primary: true, connector: null });
  // On, but the machine has not uplinked to the relay yet.
  expect(await opens(f, cookie)).toBe(accountPage);
  expect((await f.post("/relay/host", { hostId: hostA }, auth)).status).toBe(200);
  expect(await opens(f, cookie)).toMatch(appLink(hostA));
  // A host that ran a connector still sends its port; enabling again changes nothing.
  expect((await f.post("/remote/enable", { port: 8765 }, auth)).status).toBe(200);
  expect(f.db.query("SELECT action FROM audit_log").all()).toEqual([{ action: "enable" }]);
  expect(await (await f.request("/remote", { headers: auth })).json()).toMatchObject({ enabled: true });
  // The handle's address and its public host lookup are gone: only the account's own routes answer under /handles/.
  expect((await f.request(`/handles/${handle}/host`)).status).toBe(401);
});

test("a sign-in opens a machine at the app it named when it turned remote access on", async () => {
  using f = fixture();
  const { cookie, auth } = await machine(f);
  expect((await f.post("/remote/enable", { app: RELAY_APPS.dev }, auth)).status).toBe(200);
  expect((await f.post("/relay/host", { hostId: hostA }, auth)).status).toBe(200);
  expect(await opens(f, cookie)).toMatch(appLink(hostA, "https://dev.toodo.dev"));
  expect((await f.request(`/account/open?host=${hostA}`, { headers: cookie })).headers.get("Location")).toMatch(appLink(hostA, "https://dev.toodo.dev"));
  // A host from before it named one, as after an update back to the latest channel, opens at app.toodo.dev.
  expect((await f.post("/remote/enable", {}, auth)).status).toBe(200);
  expect(await opens(f, cookie)).toMatch(appLink(hostA));
  const refused = await f.post("/remote/enable", { app: "https://evil.example" }, auth);
  expect(refused.status).toBe(400);
  expect(await opens(f, cookie)).toMatch(appLink(hostA));
});

test.each(["disable", "forget", "suspend"] as const)("%s turns remote access off", async action => {
  using f = fixture();
  const { cookie, handle, auth } = await machine(f);
  expect((await f.post("/remote/enable", {}, auth)).status).toBe(200);
  expect((await f.post("/relay/host", { hostId: hostA }, auth)).status).toBe(200);
  expect(await opens(f, cookie)).toMatch(appLink(hostA));
  const response = await (action === "suspend"
    ? f.post(`/admin/handles/${handle}/suspend`, { reason: "Abuse report" }, adminHeader)
    : f.post(`/remote/${action}`, undefined, auth));
  expect(response.status).toBe(200);
  expect(await opens(f, cookie)).toBe(accountPage);
  const remote = await f.request("/remote", { headers: auth });
  if (action === "forget") {
    expect(remote.status).toBe(401);
  } else {
    expect(await remote.json()).toMatchObject({ enabled: false, status: action === "suspend" ? "suspended" : "active" });
  }
  if (action === "suspend") {
    const refused = await f.post("/remote/enable", {}, auth);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "suspended" });
    expect((await f.post(`/admin/handles/${handle}/unsuspend`, undefined, adminHeader)).status).toBe(200);
    expect(await (await f.request("/remote", { headers: auth })).json()).toMatchObject({ enabled: false, status: "active" });
  }
});

test("the relay's link check names the handle of a linked machine and refuses the rest", async () => {
  using f = fixture();
  const { handle, auth } = await machine(f);
  const check = (headers: Record<string, string>, hostId = "abcdefghijklmnopqrstuvwxya") =>
    f.post("/relay/host", { hostId }, headers);
  const linked = await check(auth);
  expect(linked.status).toBe(200);
  expect(await linked.json()).toEqual({ handle });
  expect((await check(auth, "not-a-host-id")).status).toBe(400);
  expect((await check({ Authorization: `Bearer ${"0".repeat(64)}` })).status).toBe(401);
  expect((await f.post(`/admin/handles/${handle}/suspend`, { reason: "Abuse report" }, adminHeader)).status).toBe(200);
  expect((await check(auth)).status).toBe(403);
});

const hostA = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const hostB = "bbbbbbbbbbbbbbbbbbbbbbbbba";

test("a second machine links next to the first: both keep their tokens and only the primary is opened by a sign-in", async () => {
  using f = fixture();
  const { cookie, handle, auth: first } = await machine(f);
  expect(await (await f.post("/remote/enable", {}, first)).json()).toMatchObject({ primary: true });
  const second = await authorize(f, cookie);
  for (const auth of [first, second]) expect((await f.request("/remote", { headers: auth })).status).toBe(200);
  expect(await (await f.post("/remote/enable", {}, second)).json()).toEqual({
    handle, hostname: `${handle}.toodo.dev`, primary: false, connector: null,
  });
  // The second machine's switch never turns the primary's remote access off.
  expect((await f.post("/remote/disable", undefined, second)).status).toBe(200);
  expect(await (await f.request("/remote", { headers: first })).json()).toMatchObject({ enabled: true });
  // Each machine uplinks under its own host id, and either finds the other's through toodo.dev.
  for (const [auth, hostId] of [[first, hostA], [second, hostB]] as const) {
    expect(await (await f.post("/relay/host", { hostId }, auth)).json()).toEqual({ handle });
  }
  const found = await f.request("/relay/machines", { headers: second });
  expect(await found.json()).toEqual({ handle, machines: [
    { id: expect.any(Number), name: "Workshop", hostId: hostA, primary: true, runner: false, self: false },
    { id: expect.any(Number), name: "Workshop", hostId: hostB, primary: false, runner: true, self: true },
  ] });
  expect((await f.request("/relay/machines", { headers: { Authorization: `Bearer ${"0".repeat(64)}` } })).status).toBe(401);
  expect((await accountOf(f, cookie)).remote).toMatchObject({ machine: "Workshop", online: true, machines: [
    { name: "Workshop", hostId: hostA, primary: true, runner: false }, { name: "Workshop", hostId: hostB, primary: false, runner: true },
  ] });
});

test("an account has one server: a second server is refused with the way to switch, and runners still link", async () => {
  using f = fixture();
  const { cookie } = await machine(f);
  const second = await device(f, { machine: "Laptop", role: "server" });
  const refused = await f.post("/connect/approve", { userCode: second.userCode }, cookie);
  expect(refused.status).toBe(409);
  const { message } = await refused.json<{ message: string }>();
  expect(message).toContain("already connected to the server Workshop");
  expect(message).toContain("disconnect Workshop first");
  // The install command's link code is refused the same way, so `toodo init` says why.
  const { linkCode } = await (await f.post("/account/link-code", undefined, cookie)).json<LinkCodeReply>();
  expect((await f.post("/connect", { machine: "Laptop", role: "server", linkCode })).status).toBe(409);
  await authorize(f, cookie, { machine: "Builder", role: "runner" });
  expect((await accountOf(f, cookie)).remote?.machines).toEqual([
    expect.objectContaining({ name: "Workshop", primary: true, runner: false }),
    expect.objectContaining({ name: "Builder", primary: false, runner: true }),
  ]);
  expect((await f.post("/connect", { machine: "Odd", role: "primary" })).status).toBe(400);
});

test("a runner never becomes the server, and a server links once the account has none", async () => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  await authorize(f, cookie, { machine: "Builder", role: "runner" });
  expect((await accountOf(f, cookie)).remote?.machine).toBeNull();
  await authorize(f, cookie, { machine: "Workshop", role: "server" });
  expect((await accountOf(f, cookie)).remote).toMatchObject({ machine: "Workshop", machines: [
    { name: "Builder", primary: false, runner: true }, { name: "Workshop", primary: true, runner: false },
  ] });
});

test("a host id moves to the machine that last proved it", async () => {
  using f = fixture();
  const { cookie, auth: first } = await machine(f);
  const second = await authorize(f, cookie);
  await f.post("/relay/host", { hostId: hostA }, first);
  await f.post("/relay/host", { hostId: hostA }, second);
  expect((await accountOf(f, cookie)).remote?.machines.map(linked => linked.hostId)).toEqual([null, hostA]);
});

test("signing the server out turns remote access off and leaves the account without a server", async () => {
  using f = fixture();
  const { cookie, auth: first } = await machine(f);
  await f.post("/remote/enable", {}, first);
  const second = await authorize(f, cookie);
  // A runner signs out without turning remote access off.
  const third = await authorize(f, cookie);
  expect((await f.post("/remote/forget", undefined, third)).status).toBe(200);
  expect(await (await f.request("/remote", { headers: first })).json()).toMatchObject({ enabled: true });
  expect((await f.post("/remote/forget", undefined, first)).status).toBe(200);
  expect((await f.request("/remote", { headers: first })).status).toBe(401);
  expect(await (await f.request("/remote", { headers: second })).json()).toMatchObject({ enabled: false });
  // No runner takes the server's place.
  expect(await (await f.post("/remote/enable", {}, second)).json()).toMatchObject({ primary: false });
  expect((await accountOf(f, cookie)).remote).toMatchObject({ machine: null, online: false });
});

test("the owner disconnects the server or removes a runner, and no one else can", async () => {
  using f = fixture();
  const { cookie, auth: first } = await machine(f);
  await f.post("/remote/enable", {}, first);
  const second = await authorize(f, cookie);
  await f.post("/relay/host", { hostId: hostA }, first);
  await f.post("/relay/host", { hostId: hostB }, second);
  const [server, runner] = (await accountOf(f, cookie)).remote?.machines ?? [];
  const stranger = await f.signUp("stranger");
  expect((await f.request(`/account/machines/${server?.id}`, { method: "DELETE", headers: stranger })).status).toBe(404);
  // Switching servers is disconnect, then connect: no machine is made the server in place.
  expect((await f.post(`/account/machines/${runner?.id}/primary`, undefined, cookie)).status).toBe(404);
  expect(await opens(f, cookie)).toMatch(appLink(hostA));
  expect((await f.request(`/account/machines/${server?.id}`, { method: "DELETE", headers: cookie })).status).toBe(200);
  expect((await f.request("/remote", { headers: first })).status).toBe(401);
  expect(await opens(f, cookie)).toBe(`${origin}/account/`);
  expect((await accountOf(f, cookie)).remote).toMatchObject({ machine: null, machines: [
    { id: runner?.id ?? -1, name: "Workshop", hostId: hostB, primary: false, runner: true },
  ] });
  expect((await f.request(`/account/machines/${server?.id}`, { method: "DELETE", headers: cookie })).status).toBe(404);
  // A new server connects once the old one is disconnected.
  await authorize(f, cookie, { machine: "Laptop", role: "server" });
  expect((await accountOf(f, cookie)).remote?.machine).toBe("Laptop");
});

/** Links a machine to the account and has it uplink as `hostId`; returns its token and the unlink that ends it. */
async function uplinked(f: Fixture, cookie: Record<string, string>, hostId: string) {
  const auth = await authorize(f, cookie);
  expect((await f.post("/relay/host", { hostId }, auth)).status).toBe(200);
  return { auth, unlink: { hostId, tokenHash: await hash(auth.Authorization.slice("Bearer ".length)) } };
}

const pendingUnlinks = (f: Fixture) => f.db.query("SELECT host_id FROM relay_unlinks ORDER BY host_id").values().flat();

test("removing a runner or forgetting a machine ends that machine's uplink only", async () => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  const server = await uplinked(f, cookie, hostA);
  const runner = await uplinked(f, cookie, hostB);
  const id = (await accountOf(f, cookie)).remote?.machines.find(linked => linked.hostId === hostB)?.id;
  expect((await f.request(`/account/machines/${id}`, { method: "DELETE", headers: cookie })).status).toBe(200);
  expect(f.relay.unlinks).toEqual([runner.unlink]);
  // Turning remote access off keeps the machine linked, and its uplink with it.
  expect((await f.post("/remote/disable", undefined, server.auth)).status).toBe(200);
  expect(f.relay.unlinks).toEqual([runner.unlink]);
  expect((await f.post("/remote/forget", undefined, server.auth)).status).toBe(200);
  expect(f.relay.unlinks).toEqual([runner.unlink, server.unlink]);
  expect(pendingUnlinks(f)).toEqual([]);
});

test("deleting an account ends the uplinks of all its machines and of no other account's", async () => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  const server = await uplinked(f, cookie, hostA);
  const runner = await uplinked(f, cookie, hostB);
  // A machine that never uplinked has no uplink to end.
  await authorize(f, cookie);
  const stranger = await uplinked(f, await f.signUp("stranger"), "ccccccccccccccccccccccccca");
  expect((await f.request("/account", { method: "DELETE", headers: cookie })).status).toBe(200);
  expect(f.relay.unlinks.toSorted((a, b) => a.hostId.localeCompare(b.hostId))).toEqual([server.unlink, runner.unlink]);
  expect(pendingUnlinks(f)).toEqual([]);
  expect((await f.request("/remote", { headers: stranger.auth })).status).toBe(200);
});

test("an uplink the relay fails to end holds up neither the reply nor the others, and the Cron ends it", async () => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  const server = await uplinked(f, cookie, hostA);
  const runner = await uplinked(f, cookie, hostB);
  f.relay.failing.add(hostA);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await f.request("/account", { method: "DELETE", headers: cookie })).status).toBe(200);
    expect(f.relay.unlinks).toEqual([runner.unlink]);
    expect(pendingUnlinks(f)).toEqual([hostA]);
    await f.scheduled();
    expect(pendingUnlinks(f)).toEqual([hostA]);
    expect(log).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(log.mock.calls);
    for (const kept of [hostA, server.unlink.tokenHash]) expect(logged).not.toContain(kept);
  } finally {
    log.mockRestore();
  }
  f.relay.failing.clear();
  await f.scheduled();
  expect(f.relay.unlinks).toEqual([runner.unlink, server.unlink]);
  expect(pendingUnlinks(f)).toEqual([]);
});

test("suspending a handle ends the uplinks of its machines only, which uplink again as they are once it is lifted", async () => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  const server = await uplinked(f, cookie, hostA);
  const runner = await uplinked(f, cookie, hostB);
  const stranger = await uplinked(f, await f.signUp("stranger"), "ccccccccccccccccccccccccca");
  const machines = (await accountOf(f, cookie)).remote?.machines;
  const check = async ({ auth, unlink }: typeof server) => (await f.post("/relay/host", { hostId: unlink.hostId }, auth)).status;
  expect((await f.post("/admin/handles/workshop/suspend", { reason: "Abuse report" }, adminHeader)).status).toBe(200);
  expect(f.relay.unlinks.toSorted((a, b) => a.hostId.localeCompare(b.hostId))).toEqual([server.unlink, runner.unlink]);
  expect(pendingUnlinks(f)).toEqual([]);
  expect([await check(server), await check(runner), await check(stranger)]).toEqual([403, 403, 200]);
  expect((await f.post("/admin/handles/workshop/unsuspend", undefined, adminHeader)).status).toBe(200);
  expect([await check(server), await check(runner)]).toEqual([200, 200]);
  expect((await accountOf(f, cookie)).remote?.machines).toEqual(machines ?? []);
});

test("an uplink the relay fails to end at a suspension is left alone once the suspension is lifted", async () => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  const server = await uplinked(f, cookie, hostA);
  f.relay.failing.add(hostA);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const suspend = async (reason: string) => (await f.post("/admin/handles/workshop/suspend", { reason }, adminHeader)).status;
    expect(await suspend("Abuse report")).toBe(200);
    // A second change records the same machine while the first is still pending.
    expect(await suspend("Confirmed abuse")).toBe(200);
    expect(pendingUnlinks(f)).toEqual([hostA]);
    expect((await f.post("/admin/handles/workshop/unsuspend", undefined, adminHeader)).status).toBe(200);
  } finally {
    log.mockRestore();
  }
  f.relay.failing.clear();
  await f.scheduled();
  expect(f.relay.unlinks).toEqual([]);
  expect((await f.post("/relay/host", { hostId: hostA }, server.auth)).status).toBe(200);
});

test.each([["unlinked", 401], ["suspended", 403]] as const)("a machine %s during its link check is refused and takes no host id", async (change, status) => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  await uplinked(f, cookie, hostA);
  const runner = await authorize(f, cookie);
  // The link check reads its body after the token, so the change lands between the token and the batch.
  const changed: number[] = [];
  const checked = new ReadableStream<Uint8Array>({
    async pull(controller) {
      changed.push((await (change === "unlinked"
        ? f.post("/remote/forget", undefined, runner)
        : f.post("/admin/handles/workshop/suspend", { reason: "Abuse report" }, adminHeader))).status);
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ hostId: hostA })));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const refused = await f.fetch(new Request(`${origin}/api/v1/relay/host`, {
    method: "POST", headers: { "Content-Type": "application/json", ...runner }, body: checked,
  }));
  expect(changed).toEqual([200]);
  expect(refused.status).toBe(status);
  expect(f.db.query("SELECT host_id FROM machine_links WHERE host_id IS NOT NULL").values().flat()).toEqual([hostA]);
  expect(f.db.query("SELECT is_primary FROM machine_links WHERE host_id = ?").values(hostA).flat()).toEqual([1]);
});

test("a handle links at most 16 machines, and an approval whose token was never collected does not count", async () => {
  using f = fixture();
  const { cookie } = await machine(f);
  for (let linked = 1; linked < 16; linked++) await authorize(f, cookie);
  const refused = await device(f);
  const full = await f.post("/connect/approve", { userCode: refused.userCode }, cookie);
  expect(full.status).toBe(409);
  expect(await full.json()).toMatchObject({ error: "conflict" });
  const [, oldest] = (await accountOf(f, cookie)).remote?.machines ?? [];
  expect((await f.request(`/account/machines/${oldest?.id}`, { method: "DELETE", headers: cookie })).status).toBe(200);
  // Approved but never collected: once its request expires the slot is free again.
  const abandoned = await device(f);
  expect((await f.post("/connect/approve", { userCode: abandoned.userCode }, cookie)).status).toBe(200);
  expect((await accountOf(f, cookie)).remote?.machines).toHaveLength(15);
  f.advance(600);
  await authorize(f, cookie);
  expect((await accountOf(f, cookie)).remote?.machines).toHaveLength(16);
});

test("admin authentication rejects invalid tokens and limits failures", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  const handle = await handleOf(f, cookie);
  const path = `/admin/handles/${handle}`;
  for (let i = 0; i < 10; i++) expect((await f.request(path, { headers: cookie })).status).toBe(401);
  expect((await f.request(path, { headers: { Authorization: "Bearer wrong" } })).status).toBe(429);
  expect(await (await f.request(path, { headers: adminHeader })).json()).toMatchObject({ handle, status: "active" });
});

test("the install command's link code approves the machine that connects with it, once and within the hour", async () => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  const handle = await handleOf(f, cookie);
  const linkCode = async () => (await (await f.post("/account/link-code", undefined, cookie)).json<LinkCodeReply>()).linkCode;
  const code = await linkCode();
  const started = await f.post("/connect", { machine: "Workshop", linkCode: code });
  expect(started.status).toBe(200);
  const { deviceCode } = await started.json<ConnectRequest>();
  expect(await (await f.post("/connect/token", { deviceCode })).json<ConnectPollReply>()).toMatchObject({ status: "approved", handle });
  expect((await accountOf(f, cookie)).remote?.machines).toEqual([expect.objectContaining({ name: "Workshop", primary: true })]);
  expect((await f.post("/connect", { machine: "Another", linkCode: code })).status).toBe(401);
  const late = await linkCode();
  f.advance(3600);
  expect((await f.post("/connect", { machine: "Late", linkCode: late })).status).toBe(401);
  expect((await f.post("/account/link-code")).status).toBe(401);
});

test("a linked machine's link code links another machine to the same handle without a sign-in", async () => {
  using f = fixture();
  const { cookie, handle, auth } = await machine(f);
  const issued = await f.post("/relay/link-code", undefined, auth);
  expect(issued.status).toBe(200);
  const { linkCode } = await issued.json<LinkCodeReply>();
  const started = await f.post("/connect", { machine: "runner", linkCode });
  const { deviceCode } = await started.json<ConnectRequest>();
  expect(await (await f.post("/connect/token", { deviceCode })).json<ConnectPollReply>()).toMatchObject({ status: "approved", handle });
  expect((await accountOf(f, cookie)).remote?.machines).toEqual([
    expect.objectContaining({ name: "Workshop", primary: true }), expect.objectContaining({ name: "runner", primary: false }),
  ]);
  expect((await f.post("/relay/link-code", undefined, { Authorization: `Bearer ${"0".repeat(64)}` })).status).toBe(401);
  expect((await f.post("/relay/link-code")).status).toBe(401);
});

test("a grant signs a browser in to the account's own machine only, once and within two minutes", async () => {
  using f = fixture();
  const owner = await machine(f);
  await f.post("/relay/host", { hostId: hostA }, owner.auth);
  const strangerCookie = await f.signUp("stranger");
  const stranger = await authorize(f, strangerCookie);
  await f.post("/relay/host", { hostId: hostB }, stranger);
  const open = async (hostId: string, headers: Record<string, string> = owner.cookie) =>
    (await f.request(`/account/open?host=${hostId}`, { headers })).headers.get("Location") ?? "";
  const grantOf = (location: string) => new URLSearchParams(new URL(location).hash.slice(1)).get("grant") ?? "";
  const location = await open(hostA);
  expect(location).toMatch(appLink(hostA));
  const grant = grantOf(location);
  const otherMachine = await authorize(f, owner.cookie);
  await f.post("/relay/host", { hostId: "cccccccccccccccccccccccccc" }, otherMachine);
  expect((await f.post("/relay/grant", { grant }, otherMachine)).status).toBe(403);
  expect((await f.post("/relay/grant", { grant }, stranger)).status).toBe(403);
  expect((await f.post("/relay/grant", { grant }, owner.auth)).status).toBe(200);
  expect((await f.post("/relay/grant", { grant }, owner.auth)).status).toBe(403);
  expect(await open(hostB)).toBe(`${origin}/account/?error=machine`);
  expect(await open(hostA, {})).toBe(`${origin}/account/?mode=signin`);
  const late = grantOf(await open(hostA));
  f.advance(120);
  expect((await f.post("/relay/grant", { grant: late }, owner.auth)).status).toBe(403);
});

/** The desktop app's deep link to a host with the one-time grant: the relay link's hash under `toodo://open`. */
const nativeLink = (hostId: string) => new RegExp(`^toodo://open#host=${hostId}&grant=[0-9a-f]{64}$`);

test("a native open lands in the desktop app through its deep link, after a sign-in when the browser needs one", async () => {
  using f = fixture();
  const { cookie, auth } = await machine(f);
  await f.post("/remote/enable", {}, auth);
  await f.post("/relay/host", { hostId: hostA }, auth);
  const open = async (query: string, headers: Record<string, string>) =>
    (await f.request(`/account/open${query}`, { headers })).headers.get("Location") ?? "";

  const withHost = await f.request(`/account/open?host=${hostA}&native=1`, { headers: cookie });
  expect(withHost.status).toBe(303);
  const location = withHost.headers.get("Location") ?? "";
  expect(location.startsWith("toodo://open#host=")).toBe(true);
  expect(location).toContain("&grant=");
  expect(location).toMatch(nativeLink(hostA));
  // The machine redeems the deep link's grant as it does the relay link's.
  const grant = new URLSearchParams(location.slice(location.indexOf("#") + 1)).get("grant");
  expect((await f.post("/relay/grant", { grant }, auth)).status).toBe(200);
  expect(await open("?native=1", cookie)).toMatch(nativeLink(hostA));
  expect(await open(`?host=${hostB}`, cookie)).toBe(`${origin}/account/?error=machine`);
  // With no machine online the app is still where the sign-in ends, told why it opened nothing.
  expect(await open("?native=1", await f.signUp("newcomer"))).toBe("toodo://open#error=machine");
  expect(await open(`?host=${hostA}`, cookie)).toMatch(appLink(hostA));
  // An account whose server is linked but not online is told so, and is not offered to install another.
  await f.post("/remote/disable", undefined, auth);
  expect(await open("?native=1", cookie)).toBe("toodo://open#error=machine&server=offline");
  expect(await open(`?host=${hostA}&native=1`, cookie)).toMatch(nativeLink(hostA));
  await f.post("/remote/enable", {}, auth);

  // Signed out, the request rides through the sign-in as `next` and the sign-in comes back to it.
  for (const query of [`?host=${hostA}&native=1`, "?native=1"]) {
    const signIn = new URL(await open(query, {}));
    expect(`${signIn.origin}${signIn.pathname}`).toBe(accountPage);
    expect(signIn.searchParams.get("mode")).toBe("signin");
    const next = signIn.searchParams.get("next") ?? "";
    expect(next).toBe(`/api/v1/account/open${query}`);
    const signedIn = await f.signIn({ subject: "workshop", email: "workshop@example.com" }, { fields: { next } });
    expect(signedIn.location).toBe(`${origin}${next}`);
    expect(await open(query, signedIn.cookie ?? {})).toMatch(nativeLink(hostA));
  }
  expect(await open(`?host=${hostA}`, {})).toBe(`${origin}/account/?mode=signin`);
});

test("a native open that asks to choose the account sends a signed-in browser to the account page's chooser", async () => {
  using f = fixture();
  const { cookie, auth } = await machine(f);
  await f.post("/remote/enable", {}, auth);
  await f.post("/relay/host", { hostId: hostA }, auth);
  const open = async (query: string, headers: Record<string, string>) =>
    (await f.request(`/account/open${query}`, { headers })).headers.get("Location") ?? "";
  const grants = () => (f.db.query("SELECT COUNT(*) AS n FROM host_grants").get() as { readonly n: number }).n;

  for (const query of [`?host=${hostA}&native=1`, "?native=1"]) {
    const chooser = await f.request(`/account/open${query}&prompt=select_account`, { headers: cookie });
    expect(chooser.status).toBe(303);
    expect(chooser.headers.get("Location"))
      .toBe(`${accountPage}?mode=signin&choose=1&next=${encodeURIComponent(`/api/v1/account/open${query}`)}`);
    expect(grants()).toBe(0);
    // Signed out, it signs in as before, and the sign-in comes back to the open link without the prompt.
    expect(await open(`${query}&prompt=select_account`, {}))
      .toBe(`${accountPage}?mode=signin&next=${encodeURIComponent(`/api/v1/account/open${query}`)}`);
  }
  // Without the prompt a signed-in browser still goes straight to the app.
  expect(await open(`?host=${hostA}&native=1`, cookie)).toMatch(nativeLink(hostA));
  expect(await open("?native=1", cookie)).toMatch(nativeLink(hostA));
  // An invalid host goes on as without the prompt, which opens the account's server.
  expect(await open("?host=x&native=1&prompt=select_account", cookie)).toMatch(nativeLink(hostA));
});

test("a native open naming a host the account does not hold opens the account's own server instead", async () => {
  using f = fixture();
  const owner = await machine(f);
  await f.post("/remote/enable", {}, owner.auth);
  await f.post("/relay/host", { hostId: hostA }, owner.auth);
  const stranger = await authorize(f, await f.signUp("stranger"));
  await f.post("/relay/host", { hostId: hostB }, stranger);
  const stale = "cccccccccccccccccccccccccc";
  const open = async (query: string, headers: Record<string, string>) =>
    (await f.request(`/account/open${query}`, { headers })).headers.get("Location") ?? "";

  // Another account's host, or one the account no longer has, opens the account's primary; the grant is for it alone.
  const foreign = await open(`?host=${hostB}&native=1`, owner.cookie);
  expect(foreign).toMatch(nativeLink(hostA));
  const grant = new URLSearchParams(foreign.slice(foreign.indexOf("#") + 1)).get("grant");
  expect((await f.post("/relay/grant", { grant }, stranger)).status).toBe(403);
  expect((await f.post("/relay/grant", { grant }, owner.auth)).status).toBe(200);
  expect(await open(`?host=${stale}&native=1`, owner.cookie)).toMatch(nativeLink(hostA));
  // The web keeps its account page.
  expect(await open(`?host=${hostB}`, owner.cookie)).toBe(`${origin}/account/?error=machine`);
  // A server linked but not online is said to be offline, and an account without one has no machine.
  await f.post("/remote/disable", undefined, owner.auth);
  expect(await open(`?host=${hostB}&native=1`, owner.cookie)).toBe("toodo://open#error=machine&server=offline");
  expect(await open(`?host=${hostB}&native=1`, await f.signUp("newcomer"))).toBe("toodo://open#error=machine");
});

test("a sign-in goes on only to a native open link or the GitHub setup URL on the service origin, and ignores any other next", async () => {
  using f = fixture();
  for (const next of [
    "https://evil.example/api/v1/account/open?native=1", "//evil.example/api/v1/account/open?native=1",
    "javascript:alert(1)", "/account/", `/api/v1/account/open?host=${hostA}`, "/api/v1/account/open?native=1&host=x",
    `/api/v1/account/open?native=1&host=${hostA}`, "/api/v1/account/open?native=1#elsewhere",
    "/api/v1/github/setup?code=abc&installation_id=7&extra=1", "/api/v1/github/setup?code=abc&installation_id=7&setup_action=evil",
    "/api/v1/github/setup?code=abc&installation_id=0", "/api/v1/github/setup?code=a/b&installation_id=7",
    "/api/v1/github/setup?code=abc&installation_id=7#elsewhere", "/api/v1/github/setup?installation_id=7",
    "/api/v1/github/setup?installation_id=7&code=abc", "https://evil.example/api/v1/github/setup?code=abc&installation_id=7",
  ]) {
    expect((await f.signIn({}, { fields: { next } })).location).toBe(accountPage);
  }
  const absolute = `${origin}/api/v1/account/open?native=1`;
  expect((await f.signIn({}, { fields: { next: absolute } })).location).toBe(absolute);
  for (const next of ["/api/v1/github/setup?code=abc_-9&installation_id=7", "/api/v1/github/setup?code=abc&installation_id=7&setup_action=update"]) {
    expect((await f.signIn({}, { fields: { next } })).location).toBe(`${origin}${next}`);
  }
});

test("an account deletes itself: its sign-ins, sessions, and machines go, and its handle stays quarantined", async () => {
  using f = fixture();
  const { cookie, handle, auth } = await machine(f);
  await f.post("/remote/enable", {}, auth);
  const otherBrowser = await f.signUp("workshop");
  // A machine approved for the handle that has not collected its token yet.
  const waiting = await device(f);
  expect((await f.post("/connect/approve", { userCode: waiting.userCode }, cookie)).status).toBe(200);
  const userId = (f.db.query("SELECT user_id FROM handles WHERE handle = ?").get(handle) as { readonly user_id: number }).user_id;

  const deleted = await f.request("/account", { method: "DELETE", headers: cookie });
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ ok: true });
  expect(deleted.headers.get("Set-Cookie")).toBe("__Host-toodo_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  const count = (table: string, where: string, value: string | number) =>
    (f.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where} = ?`).get(value) as { readonly n: number }).n;
  expect([count("users", "id", userId), count("identities", "user_id", userId), count("sessions", "user_id", userId),
    count("machine_links", "handle", handle)]).toEqual([0, 0, 0, 0]);
  expect(f.db.query("SELECT user_id, status, enabled, reason, quarantine_until FROM handles WHERE handle = ?").get(handle))
    .toEqual({ user_id: null, status: "released", enabled: 0, reason: null, quarantine_until: f.now() + 30 * 86400 });
  expect(f.db.query("SELECT action, reason FROM audit_log WHERE handle = ? ORDER BY id DESC LIMIT 1").get(handle))
    .toEqual({ action: "release", reason: "Account deleted" });
  expect(await (await f.post("/connect/token", { deviceCode: waiting.deviceCode })).json()).toEqual({ status: "denied" });
  expect((await f.request("/remote", { headers: auth })).status).toBe(401);
  expect((await f.request("/account", { headers: cookie })).status).toBe(401);
  expect((await f.request("/account", { headers: otherBrowser })).status).toBe(401);

  // The same sign-in makes a new account, which cannot take the handle until its quarantine ends.
  const draw = drawSuffixes("aaaa");
  try {
    expect(await handleOf(f, await f.signUp("workshop"))).toBe(`${handle}-aaaa`);
  } finally {
    draw.mockRestore();
  }
  f.advance(30 * 86400);
  expect(await handleOf(f, (await f.signIn({ subject: "later", email: `${handle}@example.com` })).cookie ?? {})).toBe(handle);
});

/** Every row toodo.dev keeps under a handle's name, in full. */
const rowsOf = (f: Fixture, handle: string) => ({
  handles: f.db.query("SELECT * FROM handles WHERE handle = ?").all(handle),
  audit: f.db.query("SELECT * FROM audit_log WHERE handle = ? ORDER BY id").all(handle),
  requests: f.db.query("SELECT * FROM connect_requests WHERE handle = ? ORDER BY id").all(handle),
});
const noRows = { handles: [], audit: [], requests: [] };
const deleteAccountOf = async (f: Fixture, cookie: Record<string, string>) =>
  expect((await f.request("/account", { method: "DELETE", headers: cookie })).status).toBe(200);

test("a deleted account's handle and audit log are deleted 90 days after the deletion", async () => {
  using f = fixture();
  const { cookie, handle, auth } = await machine(f);
  await f.post("/remote/enable", {}, auth);
  // A live account whose audit entries are older than the deletion, one of them with the reason a deletion writes.
  const live = await f.signUp("live");
  await f.post("/remote/enable", {}, await authorize(f, live));
  expect((await f.post("/admin/handles/live/suspend", { reason: "Account deleted" }, adminHeader)).status).toBe(200);
  expect((await f.post("/admin/handles/live/unsuspend", undefined, adminHeader)).status).toBe(200);
  const kept = rowsOf(f, "live");
  expect(kept.audit).toHaveLength(3);
  await deleteAccountOf(f, cookie);
  const deleted = rowsOf(f, handle);
  expect([deleted.handles.length, deleted.audit.length, deleted.requests.length]).toEqual([1, 2, 1]);
  // A machine whose approval landed after the deletion does not keep the handle.
  f.db.run("INSERT INTO machine_links (handle, name, request_id) VALUES (?, 'late', 'late')", [handle]);

  f.advance(90 * 86400 - 1);
  await f.scheduled();
  expect(rowsOf(f, handle)).toEqual(deleted);

  f.advance(1);
  await f.scheduled();
  expect(rowsOf(f, handle)).toEqual(noRows);
  expect(rowsOf(f, "live")).toEqual(kept);
});

test("expiring a deleted account keeps the handle and entries of the account that took its name", async () => {
  using f = fixture();
  const { cookie, handle, auth } = await machine(f);
  await f.post("/remote/enable", {}, auth);
  await deleteAccountOf(f, cookie);
  const old = rowsOf(f, handle);
  f.advance(30 * 86400);
  const later = (await f.signIn({ subject: "later", email: `${handle}@example.com` })).cookie ?? {};
  expect(await handleOf(f, later)).toBe(handle);
  await f.post("/remote/enable", {}, await authorize(f, later));
  const current = rowsOf(f, handle);
  expect(current.audit).toHaveLength(old.audit.length + 1);

  f.advance(60 * 86400);
  await f.scheduled();
  expect(rowsOf(f, handle)).toEqual({ ...current, audit: current.audit.slice(old.audit.length) });
});

test("a handle released without an account deletion keeps its rows, also once its next account is deleted", async () => {
  using f = fixture();
  const { handle, auth } = await machine(f);
  await f.post("/remote/enable", {}, auth);
  // A release with no reason, as an older feature wrote it: no request makes one now.
  await f.store.db.batch([
    f.store.sql("DELETE FROM machine_links WHERE handle = ?", handle),
    f.store.sql(`UPDATE handles SET status = 'released', user_id = NULL, enabled = 0, quarantine_until = ?
      WHERE handle = ?`, f.now(), handle),
    f.store.audit(handle, "release"),
  ]);
  const released = rowsOf(f, handle);

  f.advance(90 * 86400);
  await f.scheduled();
  expect(rowsOf(f, handle)).toEqual(released);

  const later = (await f.signIn({ subject: "later", email: `${handle}@example.com` })).cookie ?? {};
  expect(await handleOf(f, later)).toBe(handle);
  await f.post("/remote/enable", {}, await authorize(f, later));
  await deleteAccountOf(f, later);
  expect(rowsOf(f, handle).audit).toHaveLength(released.audit.length + 2);
  f.advance(90 * 86400);
  await f.scheduled();
  expect(rowsOf(f, handle).audit).toEqual(released.audit);
});

const refreshTokens = (f: Fixture) => f.db.query("SELECT provider, subject, refresh_token FROM identities ORDER BY subject").all();
const deleteWith = (f: Fixture, headers: Record<string, string>) => f.request("/account", { method: "DELETE", headers });

test("Apple sign-in stores the refresh token", async () => {
  using f = fixture();
  await f.signUp("g-owner");
  await f.signIn({ provider: "apple", subject: "a-owner" });
  expect(refreshTokens(f)).toEqual([
    { provider: "apple", subject: "a-owner", refresh_token: "apple-refresh-a-owner" },
    { provider: "google", subject: "g-owner", refresh_token: null },
  ]);
});

test("deleting an account revokes its Apple refresh token first", async () => {
  using f = fixture();
  const apple = (await f.signIn({ provider: "apple", subject: "a-owner" })).cookie ?? {};
  expect((await deleteWith(f, apple)).status).toBe(200);
  expect(f.providers.revocations).toEqual([{ token: "apple-refresh-a-owner", hint: "refresh_token" }]);
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 0 });

  // An Apple identity from before tokens were stored has nothing to revoke.
  const legacy = (await f.signIn({ provider: "apple", subject: "a-legacy" })).cookie ?? {};
  f.db.run("UPDATE identities SET refresh_token = NULL WHERE subject = 'a-legacy'");
  expect((await deleteWith(f, legacy)).status).toBe(200);
  expect(f.providers.revocations).toHaveLength(1);
});

test("a failed Apple revocation answers 502 and deletes nothing", async () => {
  using f = fixture();
  const cookie = (await f.signIn({ provider: "apple", subject: "a-owner" })).cookie ?? {};
  f.providers.apple.revokeStatus = 500;
  const refused = await deleteWith(f, cookie);
  expect(refused.status).toBe(502);
  expect(await refused.json()).toMatchObject({ error: "upstream" });
  expect(await accountOf(f, cookie)).toMatchObject({ identities: [{ provider: "apple" }], remote: { status: "active" } });
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
  f.providers.apple.revokeStatus = 200;
  expect((await deleteWith(f, cookie)).status).toBe(200);
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 0 });
});

test("disconnecting Apple revokes its refresh token", async () => {
  using f = fixture();
  const google = await f.signUp("g-owner");
  await f.signIn({ provider: "apple", subject: "a-linked" }, { cookie: google, fields: { intent: "link" } });
  expect((await f.request("/account/identities/apple", { method: "DELETE", headers: google })).status).toBe(200);
  expect(f.providers.revocations).toEqual([{ token: "apple-refresh-a-linked", hint: "refresh_token" }]);
});

test("deleting an account needs its session and the service origin", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  expect((await f.request("/account", { method: "DELETE" })).status).toBe(401);
  expect((await f.request("/account", { method: "DELETE", headers: { ...cookie, Origin: "https://example.com" } })).status).toBe(403);
  expect((await f.request("/account", { method: "DELETE", headers: cookie, input: { confirm: true } })).status).toBe(400);
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
  expect((await f.request("/account", { headers: cookie })).status).toBe(200);
});

type GitHubRelease = { readonly tag: string; readonly published: string; readonly prerelease?: boolean; readonly draft?: boolean;
  readonly assets: string[] };

const assetUrl = (tag: string, name: string) => `https://github.com/Dubusoft/toodo/releases/download/${tag}/${name}`;

/**
 * Answers the GitHub REST API's release list with these releases, newest first, and `releases/latest` with the newest
 * stable one unless `latest` names another (one that has fallen off the list). Records the requests' headers.
 */
function githubReleases(releases: GitHubRelease[], latest?: GitHubRelease) {
  const shape = (release: GitHubRelease) => ({
    tag_name: release.tag, draft: release.draft ?? false, prerelease: release.prerelease ?? false,
    published_at: release.draft ? null : release.published,
    assets: release.assets.map(name => ({ name, size: name.length * 1000, browser_download_url: assetUrl(release.tag, name) })),
  });
  const agents: (string | null)[] = [];
  const github = spyOn(globalThis, "fetch");
  github.mockImplementation(Object.assign(async (...[input, init]: Parameters<typeof fetch>) => {
    const url = String(input);
    agents.push(new Headers(init?.headers).get("User-Agent"));
    if (url === "https://api.github.com/repos/Dubusoft/toodo/releases?per_page=100") return Response.json(releases.map(shape));
    if (url === "https://api.github.com/repos/Dubusoft/toodo/releases/latest") {
      const stable = latest ?? releases.find(release => !release.draft && !release.prerelease);
      return stable ? Response.json(shape(stable)) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    throw new TypeError(`Unexpected request: ${url}`);
  }, { preconnect: fetch.preconnect }));
  return { agents, [Symbol.dispose]: () => github.mockRestore() };
}

const windows = (version: string) => `toodo-desktop-v${version}-windows-x86_64-setup.exe`;
const appImage = (version: string) => `toodo-desktop-v${version}-linux-x86_64.AppImage`;
const desktopAssets = (version: string) => [windows(version), `${windows(version)}.sha256`, appImage(version), `${appImage(version)}.sha256`];

test("a download goes to the newest stable release with the asset before a newer prerelease", async () => {
  using f = fixture();
  {
    using github = githubReleases([
      { tag: "v2.0.1-dev.3", published: "2026-12-03T00:00:00Z", prerelease: true, assets: desktopAssets("2.0.1-dev.3") },
      { tag: "v2.0.0", published: "2026-12-01T00:00:00Z", assets: desktopAssets("2.0.0") },
      { tag: "v1.11.0", published: "2026-10-01T00:00:00Z", assets: ["toodo-linux-x86_64.tar.gz"] },
    ]);
    const response = await f.page("/download/windows-x86_64");
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(assetUrl("v2.0.0", windows("2.0.0")));
    expect(new Set(github.agents)).toEqual(new Set(["toodo.dev"]));
  }
  // A stable release that dev prereleases pushed off the list still comes first.
  using github = githubReleases([
    { tag: "v2.0.1-dev.3", published: "2026-12-03T00:00:00Z", prerelease: true, assets: desktopAssets("2.0.1-dev.3") },
  ], { tag: "v2.0.0", published: "2026-12-01T00:00:00Z", assets: desktopAssets("2.0.0") });
  expect((await f.page("/download/linux-x86_64-appimage")).headers.get("Location")).toBe(assetUrl("v2.0.0", appImage("2.0.0")));
  expect(github.agents).toHaveLength(2);
});

test("a download falls back to the newest prerelease with the asset while no stable release has it", async () => {
  using f = fixture();
  using _github = githubReleases([
    { tag: "v2.0.1-dev.4", published: "2026-12-04T00:00:00Z", prerelease: true, assets: [windows("2.0.1-dev.4")] },
    { tag: "v2.0.1-dev.3", published: "2026-12-03T00:00:00Z", prerelease: true, assets: desktopAssets("2.0.1-dev.3") },
    { tag: "v1.11.0", published: "2026-10-01T00:00:00Z", assets: ["toodo-linux-x86_64.tar.gz"] },
  ]);
  expect((await f.page("/download/windows-x86_64")).headers.get("Location")).toBe(assetUrl("v2.0.1-dev.4", windows("2.0.1-dev.4")));
  expect((await f.page("/download/linux-x86_64-appimage")).headers.get("Location"))
    .toBe(assetUrl("v2.0.1-dev.3", appImage("2.0.1-dev.3")));
});

test("draft releases are never offered", async () => {
  using f = fixture();
  using _github = githubReleases([
    { tag: "v2.1.0", published: "2026-12-05T00:00:00Z", draft: true, assets: desktopAssets("2.1.0") },
    { tag: "v2.0.1-dev.3", published: "2026-12-03T00:00:00Z", prerelease: true, assets: desktopAssets("2.0.1-dev.3") },
  ]);
  expect((await f.page("/download/windows-x86_64")).headers.get("Location")).toBe(assetUrl("v2.0.1-dev.3", windows("2.0.1-dev.3")));
});

test("a target no release carries, or no target at all, answers 404 in plain text", async () => {
  using f = fixture();
  using _github = githubReleases([
    { tag: "v2.0.1-dev.3", published: "2026-12-03T00:00:00Z", prerelease: true, assets: desktopAssets("2.0.1-dev.3") },
  ]);
  for (const path of ["/download/macos-aarch64", "/download/macos-x86_64", "/download/plan9-mips"]) {
    const response = await f.page(path);
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("Location")).toBeNull();
    expect((await response.text()).length).toBeGreaterThan(0);
  }
});

test("the downloads list gives each target's newest build and its toodo.dev link", async () => {
  using f = fixture();
  using _github = githubReleases([
    { tag: "v2.0.1-dev.3", published: "2026-12-03T00:00:00Z", prerelease: true, assets: desktopAssets("2.0.1-dev.3") },
    { tag: "v2.0.0", published: "2026-12-01T00:00:00Z", assets: [windows("2.0.0")] },
  ]);
  const response = await f.request("/downloads");
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
  const unavailable = (["macos-aarch64", "macos-x86_64", "linux-x86_64-deb", "linux-x86_64-rpm", "linux-aarch64-appimage",
    "linux-aarch64-deb", "linux-aarch64-rpm"] satisfies DownloadTarget[]).map((target): Download => ({ target, available: false }));
  expect(await response.json<DownloadsReply>()).toEqual({ downloads: [
    { target: "windows-x86_64", available: true, version: "2.0.0", prerelease: false, asset: windows("2.0.0"),
      size: windows("2.0.0").length * 1000, url: `${origin}/download/windows-x86_64` },
    ...unavailable.slice(0, 2),
    { target: "linux-x86_64-appimage", available: true, version: "2.0.1-dev.3", prerelease: true, asset: appImage("2.0.1-dev.3"),
      size: appImage("2.0.1-dev.3").length * 1000, url: `${origin}/download/linux-x86_64-appimage` },
    ...unavailable.slice(2),
  ] });
});
