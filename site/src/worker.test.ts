import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { HANDLE_PATTERN } from "../../src/lib/remote-access.ts";
import type { AccountReply, AccountSessionReply, ConnectPollReply, ConnectRequest } from "../../src/lib/remote-access.ts";
import { handleBase } from "./handles.ts";
import { admin, fixture, landing, migrations, origin } from "./test-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const adminHeader = { Authorization: `Bearer ${admin}` };

async function device(f: Fixture): Promise<ConnectRequest> {
  const response = await f.post("/connect", { machine: "Workshop" });
  expect(response.status).toBe(200);
  return response.json<ConnectRequest>();
}

async function authorize(f: Fixture, cookie: Record<string, string>) {
  const connect = await device(f);
  expect((await f.post("/connect/approve", { userCode: connect.userCode }, cookie)).status).toBe(200);
  const issued = await f.post("/connect/token", { deviceCode: connect.deviceCode });
  const result = await issued.json<ConnectPollReply>();
  if (result.status !== "approved") throw new Error(`Expected approval, got ${result.status}`);
  return { Authorization: `Bearer ${result.machineToken}` };
}

const accountOf = async (f: Fixture, cookie: Record<string, string>) =>
  (await f.request("/account", { headers: cookie })).json<AccountReply>();

/** The name of the handle the account holds. */
async function handleOf(f: Fixture, cookie: Record<string, string>): Promise<string> {
  const [held] = (await accountOf(f, cookie)).handles;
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
    handles: [{ handle: expect.stringMatching(/^owner-[a-z0-9]{4}$/), hostname: `${assigned.handles[0]?.handle}.toodo.dev`,
      status: "active", enabled: false, machine: null, machines: [], online: false }],
  });
  expect((await f.post("/account/logout", undefined, cookie)).headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect((await f.request("/account", { headers: cookie })).status).toBe(401);
  const again = await f.signIn();
  expect(await accountOf(f, again.cookie ?? {})).toEqual(assigned);
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
});

test("the session endpoint answers signed out too and lists only configured providers", async () => {
  using f = fixture();
  const signedOut = await f.request("/account/session");
  expect(signedOut.status).toBe(200);
  expect(await signedOut.json<AccountSessionReply>()).toEqual({ account: null, providers: ["google", "apple"] });
  const cookie = await f.signUp();
  expect(await (await f.request("/account/session", { headers: cookie })).json<AccountSessionReply>()).toEqual({
    account: { identities: [{ provider: "google", email: "owner@example.com", name: null }],
      handles: [expect.objectContaining({ handle: expect.stringMatching(/^owner-[a-z0-9]{4}$/) })] },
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
    handles: [expect.objectContaining({ handle: expect.stringMatching(/^x7k2-[a-z0-9]{4}$/) })],
  });
});

test("the same email from another provider makes a separate account, and an unverified email is not kept", async () => {
  using f = fixture();
  const google = await f.signIn({ subject: "g-1", email: "shared@example.com" });
  const apple = await f.signIn({ provider: "apple", subject: "a-1", email: "shared@example.com" });
  expect(await accountOf(f, google.cookie ?? {})).toMatchObject({ identities: [{ provider: "google" }] });
  expect(await accountOf(f, apple.cookie ?? {})).toMatchObject({ identities: [{ provider: "apple", email: "shared@example.com" }] });
  expect(f.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 2 });
  const [first, second] = [await handleOf(f, google.cookie ?? {}), await handleOf(f, apple.cookie ?? {})];
  expect([first, second]).toEqual([expect.stringMatching(/^shared-/), expect.stringMatching(/^shared-/)]);
  expect(first).not.toBe(second);
  const unverified = await f.signIn({ subject: "g-2", email: "someone@example.com", verified: false });
  expect(await accountOf(f, unverified.cookie ?? {})).toMatchObject({ identities: [{ provider: "google", email: null }],
    handles: [{ handle: expect.stringMatching(/^toodo-[a-z0-9]{4}$/) }] });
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
  const { cookie, handle, auth } = await machine(f);
  expect((await f.signIn(workshop)).location).toBe(`${origin}/account/`);
  expect((await f.post("/remote/enable", { port: 8765 }, auth)).status).toBe(200);
  const signed = await f.signIn(workshop);
  expect(signed.response.status).toBe(303);
  expect(signed.location).toBe(`https://${handle}.toodo.dev/`);
  expect(signed.cookie).not.toBeNull();
  const request = await device(f);
  expect((await f.signIn(workshop, { fields: { code: request.userCode } })).location)
    .toBe(`${origin}/connect/?code=${request.userCode}`);
  expect((await f.signIn({ provider: "apple", subject: "001.workshop" }, { cookie, fields: { intent: "link" } })).location)
    .toBe(`${origin}/account/`);
  f.cf.disconnect();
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

test("the home page sends a signed-in account to its online handle and shows the landing page otherwise", async () => {
  using f = fixture();
  const landed = async (response: Response, cached: string) => {
    expect(response.status).toBe(200);
    expect(response.headers.get("Vary")).toContain("Cookie");
    expect(response.headers.get("Cache-Control")).toBe(cached);
    expect(await response.text()).toBe(landing);
  };
  await landed(await f.page("/"), "public, max-age=0, must-revalidate");
  const { cookie, handle, auth } = await machine(f);
  await landed(await f.page("/", cookie), "private, no-cache");
  expect(await accountOf(f, cookie)).toMatchObject({ handles: [{ handle, machine: "Workshop", online: false }] });
  expect((await f.post("/remote/enable", { port: 8765 }, auth)).status).toBe(200);
  expect(await accountOf(f, cookie)).toMatchObject({ handles: [{ online: true }] });
  const redirect = await f.page("/", cookie);
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("Location")).toBe(`https://${handle}.toodo.dev/`);
  expect(redirect.headers.get("Cache-Control")).toBe("no-store");
  expect(redirect.headers.get("Vary")).toBe("Cookie");
  await landed(await f.page("/?home", cookie), "private, no-cache");
  f.cf.disconnect();
  await landed(await f.page("/", cookie), "private, no-cache");
  expect(await (await f.request("/account/session", { headers: cookie })).json<AccountSessionReply>())
    .toMatchObject({ account: { handles: [{ online: false }] } });
  await landed(await f.page("/", { Cookie: `__Host-toodo_session=${"0".repeat(64)}` }), "private, no-cache");
  expect((await f.post("/account/logout", undefined, cookie)).status).toBe(200);
  await landed(await f.page("/", cookie), "private, no-cache");
});

test("a session in use slides to 30 days from its last day of use", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  expect((await f.request("/account", { headers: cookie })).headers.get("Set-Cookie")).toBeNull();
  f.advance(29 * 86400);
  const renewed = (await f.request("/account", { headers: cookie })).headers.get("Set-Cookie");
  expect(renewed).toBe(`${cookie.Cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
  f.advance(29 * 86400);
  expect((await f.page("/", cookie)).headers.get("Set-Cookie")).toBe(renewed);
  f.advance(30 * 86400);
  expect((await f.request("/account", { headers: cookie })).status).toBe(401);
  expect((await f.page("/", cookie)).headers.get("Set-Cookie")).toBeNull();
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
  expect(await accountOf(f, cookie)).toMatchObject({ handles: [{ machine: null }] });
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

test("sign-in assigns one handle, draws another suffix on a collision, and approval replaces a released one", async () => {
  using f = fixture();
  // Owner, other (a collision, then another draw), the quarantined name and its replacement, a reuse after quarantine.
  const draw = drawSuffixes("aaaa", "aaaa", "bbbb", "aaaa", "cccc", "aaaa");
  try {
    const owner = (await f.signIn({ subject: "g-ada", email: "ada@example.com" })).cookie ?? {};
    const other = (await f.signIn({ provider: "apple", subject: "a-ada", email: "ada@example.com" })).cookie ?? {};
    expect([await handleOf(f, owner), await handleOf(f, other)]).toEqual(["ada-aaaa", "ada-bbbb"]);
    // A later sign-in keeps the handle, and a link to another provider does not add one.
    const again = (await f.signIn({ subject: "g-ada", email: "ada@example.com" })).cookie ?? {};
    await f.signIn({ provider: "apple", subject: "a-owner" }, { cookie: again, fields: { intent: "link" } });
    expect((await accountOf(f, again)).handles.map(held => held.handle)).toEqual(["ada-aaaa"]);

    for (const name of ["a--b", "www"]) {
      expect((await f.request(`/handles/${name}`, { method: "DELETE", headers: owner })).status).toBe(400);
    }
    expect((await f.request("/handles/ada-aaaa", { method: "DELETE", headers: owner })).status).toBe(200);
    expect((await accountOf(f, owner)).handles).toEqual([]);
    // The released name stays quarantined, so approving a machine assigns another one.
    await authorize(f, owner);
    expect(await accountOf(f, owner)).toMatchObject({ handles: [{ handle: "ada-cccc", machine: "Workshop" }] });
    f.advance(30 * 86400);
    const later = (await f.signIn({ subject: "g-ada-2", email: "ada@example.com" })).cookie ?? {};
    expect(await handleOf(f, later)).toBe("ada-aaaa");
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
  expect((await f.post("/connect/approve", { userCode: request.userCode }, cookie)).status).toBe(200);
  const results = await Promise.all([get(), get()].map(async result => (await result).json<ConnectPollReply>()));
  expect(results.map(result => result.status).sort()).toEqual(["approved", "expired"]);
  const issued = results.find(result => result.status === "approved");
  expect(issued).toMatchObject({ handle, hostname: `${handle}.toodo.dev`, machineToken: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(await (await get()).json()).toEqual({ status: "expired" });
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

test("enable reuses the tunnel, reconfigures a changed port, and repairs a missing CNAME", async () => {
  using f = fixture();
  const { handle, auth } = await machine(f);
  const enable = (port: number) => f.post("/remote/enable", { port }, auth);
  const initial = await enable(8765);
  expect(initial.status).toBe(200);
  expect(await initial.json()).toEqual({ handle, hostname: `${handle}.toodo.dev`,
    connector: { kind: "cloudflared", token: "connector-tunnel-1" } });
  expect((await enable(8765)).status).toBe(200);
  f.cf.deleteDns();
  expect((await enable(4321)).status).toBe(200);
  const changes = f.cf.calls.filter(call => call.method !== "GET");
  const { tunnels, dns } = f.cf;
  const cname = { method: "POST", path: dns, body: { type: "CNAME", name: `${handle}.toodo.dev`,
    content: "tunnel-1.cfargotunnel.com", proxied: true, comment: expect.any(String) } };
  const ingress = (port: number) => ({ method: "PUT", path: `${tunnels}/tunnel-1/configurations`,
    body: { config: { ingress: [
      { hostname: `${handle}.toodo.dev`, service: `http://127.0.0.1:${port}` }, { service: "http_status:404" },
    ] } } });
  expect(changes).toEqual([
    { method: "POST", path: tunnels, body: { name: `toodo-${handle}`, config_src: "cloudflare" } },
    ingress(8765), cname, ingress(4321), cname,
  ]);
  expect(await (await f.request("/remote", { headers: auth })).json()).toMatchObject({ enabled: true });
});

test.each(["disable", "forget", "release", "suspend"] as const)("%s deletes DNS and the tunnel in order", async action => {
  using f = fixture();
  const { cookie, handle, auth } = await machine(f);
  expect((await f.post("/remote/enable", { port: 8765 }, auth)).status).toBe(200);
  const response = await (action === "release"
    ? f.request(`/handles/${handle}`, { method: "DELETE", headers: cookie })
    : action === "suspend"
    ? f.post(`/admin/handles/${handle}/suspend`, { reason: "Abuse report" }, adminHeader)
    : f.post(`/remote/${action}`, undefined, auth));
  expect(response.status).toBe(200);
  expect(f.cf.calls.filter(call => call.method === "DELETE" || call.method === "PATCH").map(call => `${call.method} ${call.path}`)).toEqual([
    `DELETE ${f.cf.dns}/dns-1`, `PATCH ${f.cf.tunnels}/tunnel-1`, `DELETE ${f.cf.tunnels}/tunnel-1/connections`, `DELETE ${f.cf.tunnels}/tunnel-1`,
  ]);
  const remote = await f.request("/remote", { headers: auth });
  if (action === "forget" || action === "release") {
    expect(remote.status).toBe(401);
  } else {
    expect(await remote.json()).toMatchObject({ enabled: false, status: action === "suspend" ? "suspended" : "active" });
  }
  if (action === "suspend") {
    const refused = await f.post("/remote/enable", { port: 8765 }, auth);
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
const tunnelChanges = (f: Fixture) => f.cf.calls.filter(call => call.method !== "GET" && call.method !== "PUT")
  .map(call => `${call.method} ${call.path}`);

test("a second machine links next to the first: both keep their tokens and only the primary serves the hostname", async () => {
  using f = fixture();
  const { cookie, handle, auth: first } = await machine(f);
  expect(await (await f.post("/remote/enable", { port: 8765 }, first)).json()).toMatchObject({
    connector: { token: "connector-tunnel-1" },
  });
  const second = await authorize(f, cookie);
  for (const auth of [first, second]) expect((await f.request("/remote", { headers: auth })).status).toBe(200);
  expect(await (await f.post("/remote/enable", { port: 8765 }, second)).json()).toEqual({
    handle, hostname: `${handle}.toodo.dev`, connector: null,
  });
  // The second machine's switch never touches the primary's route.
  expect((await f.post("/remote/disable", undefined, second)).status).toBe(200);
  expect(tunnelChanges(f)).toEqual([`POST ${f.cf.tunnels}`, `POST ${f.cf.dns}`]);
  expect(await (await f.post("/remote/enable", { port: 8765 }, first)).json()).toMatchObject({
    connector: { token: "connector-tunnel-1" },
  });
  // Each machine uplinks under its own host id, and either finds the other's through toodo.dev.
  for (const [auth, hostId] of [[first, hostA], [second, hostB]] as const) {
    expect(await (await f.post("/relay/host", { hostId }, auth)).json()).toEqual({ handle });
  }
  const found = await f.request("/relay/machines", { headers: second });
  expect(await found.json()).toEqual({ handle, machines: [
    { id: expect.any(Number), name: "Workshop", hostId: hostA, primary: true, self: false },
    { id: expect.any(Number), name: "Workshop", hostId: hostB, primary: false, self: true },
  ] });
  expect((await f.request("/relay/machines", { headers: { Authorization: `Bearer ${"0".repeat(64)}` } })).status).toBe(401);
  expect((await accountOf(f, cookie)).handles).toMatchObject([{ machine: "Workshop", online: true, machines: [
    { name: "Workshop", hostId: hostA, primary: true }, { name: "Workshop", hostId: hostB, primary: false },
  ] }]);
});

test("a host id moves to the machine that last proved it", async () => {
  using f = fixture();
  const { cookie, auth: first } = await machine(f);
  const second = await authorize(f, cookie);
  await f.post("/relay/host", { hostId: hostA }, first);
  await f.post("/relay/host", { hostId: hostA }, second);
  expect((await accountOf(f, cookie)).handles[0]?.machines.map(linked => linked.hostId)).toEqual([null, hostA]);
});

test("forgetting the primary machine takes its route down and the next machine becomes the primary", async () => {
  using f = fixture();
  const { cookie, auth: first } = await machine(f);
  await f.post("/remote/enable", { port: 8765 }, first);
  const second = await authorize(f, cookie);
  expect((await f.post("/remote/forget", undefined, first)).status).toBe(200);
  expect(tunnelChanges(f)).toEqual([`POST ${f.cf.tunnels}`, `POST ${f.cf.dns}`, `DELETE ${f.cf.dns}/dns-1`,
    `PATCH ${f.cf.tunnels}/tunnel-1`, `DELETE ${f.cf.tunnels}/tunnel-1/connections`, `DELETE ${f.cf.tunnels}/tunnel-1`]);
  expect((await f.request("/remote", { headers: first })).status).toBe(401);
  expect(await (await f.post("/remote/enable", { port: 8765 }, second)).json()).toMatchObject({
    connector: { token: "connector-tunnel-2" },
  });
  // A machine that is not the primary signs out without touching the route.
  const third = await authorize(f, cookie);
  expect((await f.post("/remote/forget", undefined, third)).status).toBe(200);
  expect(await (await f.request("/remote", { headers: second })).json()).toMatchObject({ enabled: true });
});

test("the owner makes another machine the primary or removes one, and no one else can", async () => {
  using f = fixture();
  const { cookie, auth: first } = await machine(f);
  await f.post("/remote/enable", { port: 8765 }, first);
  const second = await authorize(f, cookie);
  const [primary, other] = (await accountOf(f, cookie)).handles[0]?.machines ?? [];
  const stranger = await f.signUp("stranger");
  expect((await f.post(`/account/machines/${other?.id}/primary`, undefined, stranger)).status).toBe(404);
  expect((await f.request(`/account/machines/${other?.id}`, { method: "DELETE", headers: stranger })).status).toBe(404);
  expect((await f.post(`/account/machines/${other?.id}/primary`, undefined, cookie)).status).toBe(200);
  expect(tunnelChanges(f).slice(-1)).toEqual([`DELETE ${f.cf.tunnels}/tunnel-1`]);
  expect(await (await f.post("/remote/enable", { port: 8765 }, first)).json()).toMatchObject({ connector: null });
  expect(await (await f.post("/remote/enable", { port: 8765 }, second)).json()).toMatchObject({
    connector: { token: "connector-tunnel-2" },
  });
  expect((await f.request(`/account/machines/${primary?.id}`, { method: "DELETE", headers: cookie })).status).toBe(200);
  expect((await f.request("/remote", { headers: first })).status).toBe(401);
  expect((await accountOf(f, cookie)).handles[0]?.machines).toEqual([{ id: other?.id ?? -1, name: "Workshop", hostId: null, primary: true }]);
  expect((await f.request(`/account/machines/${primary?.id}`, { method: "DELETE", headers: cookie })).status).toBe(404);
});

test("a handle links at most 16 machines, and an approval whose token was never collected does not count", async () => {
  using f = fixture();
  const { cookie } = await machine(f);
  for (let linked = 1; linked < 16; linked++) await authorize(f, cookie);
  const refused = await device(f);
  const full = await f.post("/connect/approve", { userCode: refused.userCode }, cookie);
  expect(full.status).toBe(409);
  expect(await full.json()).toMatchObject({ error: "conflict" });
  const [, oldest] = (await accountOf(f, cookie)).handles[0]?.machines ?? [];
  expect((await f.request(`/account/machines/${oldest?.id}`, { method: "DELETE", headers: cookie })).status).toBe(200);
  // Approved but never collected: once its request expires the slot is free again.
  const abandoned = await device(f);
  expect((await f.post("/connect/approve", { userCode: abandoned.userCode }, cookie)).status).toBe(200);
  expect((await accountOf(f, cookie)).handles[0]?.machines).toHaveLength(15);
  f.advance(600);
  await authorize(f, cookie);
  expect((await accountOf(f, cookie)).handles[0]?.machines).toHaveLength(16);
});

test("suspension blocks enable even when Cloudflare fails, and its teardown can be retried", async () => {
  using f = fixture();
  const { handle, auth } = await machine(f);
  await f.post("/remote/enable", { port: 8765 }, auth);
  const suspend = () => f.post(`/admin/handles/${handle}/suspend`, { reason: "Abuse report" }, adminHeader);
  f.cf.failNext("DELETE", `${f.cf.tunnels}/tunnel-1`);
  expect((await suspend()).status).toBe(502);
  expect((await f.post("/remote/enable", { port: 8765 }, auth)).status).toBe(403);
  expect((await f.post(`/admin/handles/${handle}/unsuspend`, undefined, adminHeader)).status).toBe(409);
  expect((await suspend()).status).toBe(200);
  expect(await (await f.request(`/admin/handles/${handle}`, { headers: adminHeader })).json()).toMatchObject({
    enabled: false, status: "suspended", reason: "Abuse report",
  });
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
