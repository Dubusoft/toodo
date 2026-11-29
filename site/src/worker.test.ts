import { expect, test } from "bun:test";
import type { ConnectPollReply, ConnectRequest } from "../../src/lib/remote-access.ts";
import { admin, creds, fixture, landing } from "./test-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const adminHeader = { Authorization: `Bearer ${admin}` };

async function device(f: Fixture): Promise<ConnectRequest> {
  const response = await f.post("/connect", { machine: "Workshop" });
  expect(response.status).toBe(200);
  return response.json<ConnectRequest>();
}

async function authorize(f: Fixture, cookie: Record<string, string>, handle: string) {
  const connect = await device(f);
  expect((await f.post("/connect/approve", { userCode: connect.userCode, handle }, cookie)).status).toBe(200);
  const issued = await f.post("/connect/token", { deviceCode: connect.deviceCode });
  const result = await issued.json<ConnectPollReply>();
  if (result.status !== "approved") throw new Error(`Expected approval, got ${result.status}`);
  return { Authorization: `Bearer ${result.machineToken}` };
}

async function machine(f: Fixture) {
  const cookie = await f.signUp();
  expect((await f.post("/handles", { handle: "workshop" }, cookie)).status).toBe(201);
  return { cookie, auth: await authorize(f, cookie, "workshop") };
}

test("signup normalizes email and sets a protected session, which logout revokes", async () => {
  using f = fixture();
  const signup = await f.post("/account/signup", { ...creds, email: " Owner@EXAMPLE.COM " });
  expect(signup.status).toBe(201);
  const header = signup.headers.get("Set-Cookie") ?? "";
  expect(header).toMatch(/^__Host-toodo_session=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  const cookie = { Cookie: header.split(";")[0] ?? "" };
  expect(await (await f.request("/account", { headers: cookie })).json()).toEqual({ email: creds.email, handles: [] });
  expect((await f.post("/account/logout", undefined, cookie)).headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect((await f.request("/account", { headers: cookie })).status).toBe(401);
  expect((await f.post("/account/login", creds)).headers.get("Set-Cookie")).toMatch(/^__Host-toodo_session=/);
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
  const { cookie, auth } = await machine(f);
  await landed(await f.page("/", cookie), "private, no-cache");
  expect((await f.post("/remote/enable", { port: 8765 }, auth)).status).toBe(200);
  const redirect = await f.page("/", cookie);
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("Location")).toBe("https://workshop.toodo.dev/");
  expect(redirect.headers.get("Cache-Control")).toBe("no-store");
  expect(redirect.headers.get("Vary")).toBe("Cookie");
  await landed(await f.page("/?home", cookie), "private, no-cache");
  f.cf.disconnect();
  await landed(await f.page("/", cookie), "private, no-cache");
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

test("failed logins block the correct password in the same IP and email window", async () => {
  using f = fixture();
  await f.signUp();
  for (let i = 0; i < 5; i++) {
    const wrong = await f.post("/account/login", { ...creds, password: "wrong password" });
    expect(wrong.status).toBe(401);
  }
  expect((await f.post("/account/login", creds)).status).toBe(429);
  expect((await f.post("/account/login", creds, { "CF-Connecting-IP": "192.0.2.2" })).status).toBe(200);
  f.advance(900);
  expect((await f.post("/account/login", creds)).status).toBe(200);
});

test("cross-origin cookie writes and oversized or malformed inputs are refused", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  expect((await f.post("/handles", { handle: "workshop" }, { ...cookie, Origin: "https://elsewhere.test" })).status).toBe(403);
  expect((await f.post("/account/logout", undefined, { ...cookie, Origin: "null" })).status).toBe(403);
  expect((await f.post("/connect", { machine: "a".repeat(4096) })).status).toBe(400);
  expect((await f.post("/connect", ["Workshop"])).status).toBe(400);
  expect(await (await f.request("/account", { headers: cookie })).json()).toEqual({ email: creds.email, handles: [] });
});

test("reservation rejects invalid and reserved names, enforces uniqueness and quarantines the released origin", async () => {
  using f = fixture();
  const owner = await f.signUp();
  const other = await f.signUp("other@example.com");
  for (const handle of ["a--b", "www"]) expect((await f.post("/handles", { handle }, owner)).status).toBe(400);
  expect((await f.post("/handles", { handle: "workshop" }, owner)).status).toBe(201);
  expect((await f.post("/handles", { handle: "another" }, owner)).status).toBe(409);
  expect((await f.post("/handles", { handle: "workshop" }, other)).status).toBe(409);
  expect((await f.request("/handles/workshop", { method: "DELETE", headers: owner })).status).toBe(200);
  f.advance(30 * 86400 - 1);
  // The browser session expires with the quarantine; start a new one.
  const login = await f.post("/account/login", { ...creds, email: "other@example.com" });
  const renewed = { Cookie: login.headers.get("Set-Cookie")?.split(";")[0] ?? "" };
  expect((await f.post("/handles", { handle: "workshop" }, renewed)).status).toBe(409);
  f.advance(1);
  expect((await f.post("/handles", { handle: "workshop" }, renewed)).status).toBe(201);
});

test("device approval discloses the token only once even when two polls race", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  await f.post("/handles", { handle: "workshop" }, cookie);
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
  expect((await f.post("/connect/approve", { userCode: request.userCode, handle: "workshop" }, cookie)).status).toBe(200);
  const results = await Promise.all([get(), get()].map(async result => (await result).json<ConnectPollReply>()));
  expect(results.map(result => result.status).sort()).toEqual(["approved", "expired"]);
  const issued = results.find(result => result.status === "approved");
  expect(issued).toMatchObject({ handle: "workshop", hostname: "workshop.toodo.dev", machineToken: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(await (await get()).json()).toEqual({ status: "expired" });
});

test("denied and expired device requests cannot be approved", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  await f.post("/handles", { handle: "workshop" }, cookie);
  const refused = await device(f);
  const expired = await device(f);
  expect((await f.post("/connect/deny", { userCode: refused.userCode }, cookie)).status).toBe(200);
  expect(await (await f.post("/connect/token", refused)).json()).toEqual({ status: "denied" });
  expect((await f.post("/connect/approve", { userCode: refused.userCode, handle: "workshop" }, cookie)).status).toBe(404);
  f.advance(600);
  expect(await (await f.post("/connect/token", expired)).json()).toEqual({ status: "expired" });
  expect((await f.post("/connect/approve", { userCode: expired.userCode, handle: "workshop" }, cookie)).status).toBe(404);
});

test("enable reuses the tunnel, reconfigures a changed port, and repairs a missing CNAME", async () => {
  using f = fixture();
  const { auth } = await machine(f);
  const enable = (port: number) => f.post("/remote/enable", { port }, auth);
  const initial = await enable(8765);
  expect(initial.status).toBe(200);
  expect(await initial.json()).toEqual({ handle: "workshop", hostname: "workshop.toodo.dev",
    connector: { kind: "cloudflared", token: "connector-tunnel-1" } });
  expect((await enable(8765)).status).toBe(200);
  f.cf.deleteDns();
  expect((await enable(4321)).status).toBe(200);
  const changes = f.cf.calls.filter(call => call.method !== "GET");
  const { tunnels, dns } = f.cf;
  const cname = { method: "POST", path: dns, body: { type: "CNAME", name: "workshop.toodo.dev",
    content: "tunnel-1.cfargotunnel.com", proxied: true, comment: expect.any(String) } };
  const ingress = (port: number) => ({ method: "PUT", path: `${tunnels}/tunnel-1/configurations`,
    body: { config: { ingress: [
      { hostname: "workshop.toodo.dev", service: `http://127.0.0.1:${port}` }, { service: "http_status:404" },
    ] } } });
  expect(changes).toEqual([
    { method: "POST", path: tunnels, body: { name: "toodo-workshop", config_src: "cloudflare" } },
    ingress(8765), cname, ingress(4321), cname,
  ]);
  expect(await (await f.request("/remote", { headers: auth })).json()).toMatchObject({ enabled: true });
});

test.each(["disable", "forget", "release", "suspend"] as const)("%s deletes DNS and the tunnel in order", async action => {
  using f = fixture();
  const { cookie, auth } = await machine(f);
  expect((await f.post("/remote/enable", { port: 8765 }, auth)).status).toBe(200);
  const response = await (action === "release"
    ? f.request("/handles/workshop", { method: "DELETE", headers: cookie })
    : action === "suspend"
    ? f.post("/admin/handles/workshop/suspend", { reason: "Abuse report" }, adminHeader)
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
    expect((await f.post("/admin/handles/workshop/unsuspend", undefined, adminHeader)).status).toBe(200);
    expect(await (await f.request("/remote", { headers: auth })).json()).toMatchObject({ enabled: false, status: "active" });
  }
});

test("replacing a machine revokes its bearer and destroys the old connector", async () => {
  using f = fixture();
  const { cookie, auth } = await machine(f);
  await f.post("/remote/enable", { port: 8765 }, auth);
  const replacement = await authorize(f, cookie, "workshop");
  expect((await f.request("/remote", { headers: auth })).status).toBe(401);
  expect((await (await f.post("/remote/enable", { port: 8765 }, replacement)).json())).toMatchObject({
    connector: { token: "connector-tunnel-2" },
  });
});

test("suspension blocks enable even when Cloudflare fails, and its teardown can be retried", async () => {
  using f = fixture();
  const { auth } = await machine(f);
  await f.post("/remote/enable", { port: 8765 }, auth);
  const suspend = () => f.post("/admin/handles/workshop/suspend", { reason: "Abuse report" }, adminHeader);
  f.cf.failNext("DELETE", `${f.cf.tunnels}/tunnel-1`);
  expect((await suspend()).status).toBe(502);
  expect((await f.post("/remote/enable", { port: 8765 }, auth)).status).toBe(403);
  expect((await f.post("/admin/handles/workshop/unsuspend", undefined, adminHeader)).status).toBe(409);
  expect((await suspend()).status).toBe(200);
  expect(await (await f.request("/admin/handles/workshop", { headers: adminHeader })).json()).toMatchObject({
    enabled: false, status: "suspended", reason: "Abuse report",
  });
});

test("admin authentication rejects invalid tokens and limits failures", async () => {
  using f = fixture();
  const cookie = await f.signUp();
  await f.post("/handles", { handle: "workshop" }, cookie);
  const path = "/admin/handles/workshop";
  for (let i = 0; i < 10; i++) expect((await f.request(path, { headers: cookie })).status).toBe(401);
  expect((await f.request(path, { headers: { Authorization: "Bearer wrong" } })).status).toBe(429);
  expect(await (await f.request(path, { headers: adminHeader })).json()).toMatchObject({ handle: "workshop", status: "active" });
});
