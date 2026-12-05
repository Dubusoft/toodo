import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { PASSWORD_ATTEMPTS_IN_ALL, PASSWORD_ATTEMPTS_PER_PEER } from "./devices.ts";
import { hashPassword, WEB_PASSWORD_FILE, writePasswordHash } from "./password.ts";
import { signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";

let servers: TestServer[] = [];

async function start(options: Parameters<typeof startTestServer>[0] = {}): Promise<TestServer> {
  const server = await startTestServer(options);
  servers.push(server);
  return server;
}

afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

const remoteFetch = (server: TestServer, method: string, path: string, headers: Record<string, string>, body?: string) =>
  fetch(`${server.remoteUrl}${path}`, { method, headers, body });

describe("password sign-in", () => {
  const PASSWORD = "correct horse battery staple";

  async function withPassword(options: { passwordOverPrivateHttp?: boolean } = {}): Promise<TestServer> {
    const server = await start(options);
    writePasswordHash(join(server.dir, WEB_PASSWORD_FILE), await hashPassword(PASSWORD));
    return server;
  }

  /** Signs in from `ip` through a reverse proxy on this machine that took the request over `proto`. */
  const throughProxy = (server: TestServer, ip: string, body: unknown, proto = "https") =>
    server.fetch("POST", "/api/sign-in/password", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-forwarded-for": ip, "x-forwarded-proto": proto },
    });

  const deviceCount = (server: TestServer) => server.send("GET", "/api/devices", WEB, undefined).then(({ body }) => body.length as number);

  test("is off until a password is set", async () => {
    const server = await start();
    expect(await (await server.fetch("GET", "/api/sign-in/password")).json()).toEqual({ enabled: false, available: true });
    expect((await throughProxy(server, "203.0.113.30", { label: "Phone", password: PASSWORD })).status).toBe(404);
    writePasswordHash(join(server.dir, WEB_PASSWORD_FILE), await hashPassword(PASSWORD));
    expect(await (await server.fetch("GET", "/api/sign-in/password")).json()).toEqual({ enabled: true, available: true });
  });

  test("registers a device of its own over HTTPS, which is revoked like any other", async () => {
    const server = await withPassword();
    const signedIn = await throughProxy(server, "203.0.113.30", { label: "Phone", password: PASSWORD, scope: "read", expiresInDays: 30 });
    expect(signedIn.status).toBe(201);
    const { device, token } = (await signedIn.json()) as { device: { id: number; label: string; scope: string; expiresAt: number | null }; token: string };
    expect(device).toMatchObject({ label: "Phone", scope: "read" });
    expect(device.expiresAt).not.toBeNull();
    const listed = await server.send("GET", "/api/devices", token, undefined);
    expect(listed.status).toBe(200);
    expect(listed.body.map((d: { id: number }) => d.id)).toContain(device.id);

    expect((await server.send("POST", `/api/devices/${device.id}/revoke`, WEB, {})).status).toBe(200);
    expect((await server.send("GET", "/api/devices", token, undefined)).status).toBe(401);
    // A browser on this machine needs no proxy.
    const local = await server.fetch("POST", "/api/sign-in/password", { body: JSON.stringify({ label: "Laptop", password: PASSWORD }) });
    expect(local.status).toBe(201);
  });

  test("is refused over plain HTTP from another machine and over the relay", async () => {
    const server = await withPassword();
    const before = await deviceCount(server);
    const plain = await throughProxy(server, "203.0.113.31", { label: "Phone", password: PASSWORD }, "http");
    expect(plain.status).toBe(403);
    expect(await plain.text()).toContain("password sign-in needs HTTPS");
    const relayed = await remoteFetch(
      server,
      "POST",
      "/api/sign-in/password",
      { "content-type": "application/json", "cf-connecting-ip": "203.0.113.31" },
      JSON.stringify({ label: "Phone", password: PASSWORD }),
    );
    expect(relayed.status).toBe(403);
    expect(await deviceCount(server)).toBe(before);
    const state = await server.fetch("GET", "/api/sign-in/password", { headers: { "x-forwarded-for": "203.0.113.31", "x-forwarded-proto": "http" } });
    expect(await state.json()).toEqual({ enabled: true, available: false });
  });

  test("is taken over plain HTTP from a private network, unless that is turned off", async () => {
    const server = await withPassword();
    const lan = { "x-forwarded-for": "192.168.0.20", "x-forwarded-proto": "http" };
    expect(await (await server.fetch("GET", "/api/sign-in/password", { headers: lan })).json()).toEqual({ enabled: true, available: true });
    expect((await throughProxy(server, "192.168.0.20", { label: "Phone", password: PASSWORD }, "http")).status).toBe(201);
    expect((await throughProxy(server, "100.101.102.103", { label: "Tablet", password: PASSWORD }, "http")).status).toBe(201);

    const off = await withPassword({ passwordOverPrivateHttp: false });
    expect(await (await off.fetch("GET", "/api/sign-in/password", { headers: lan })).json()).toEqual({ enabled: true, available: false });
    const refused = await throughProxy(off, "192.168.0.20", { label: "Phone", password: PASSWORD }, "http");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("TOODO_PASSWORD_OVER_HTTP set to off");
    expect((await throughProxy(off, "192.168.0.20", { label: "Phone", password: PASSWORD })).status).toBe(201);
  });

  test("counts attempts per address and in all before checking the password, and leaves the command alone", async () => {
    const server = await withPassword();
    for (let i = 0; i < PASSWORD_ATTEMPTS_PER_PEER; i += 1) {
      expect((await throughProxy(server, "203.0.113.40", { label: "Phone", password: "not the password!" })).status).toBe(403);
    }
    // Locked out, the right password does not get through either.
    const locked = await throughProxy(server, "203.0.113.40", { label: "Phone", password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(14 * 60);
    expect((await throughProxy(server, "203.0.113.41", { label: "Phone", password: PASSWORD })).status).toBe(201);

    // Guesses spread over many addresses, sent at once, meet the limit of every address together.
    const spread = PASSWORD_ATTEMPTS_IN_ALL - PASSWORD_ATTEMPTS_PER_PEER - 1;
    const guesses = await Promise.all(
      Array.from({ length: spread + 5 }, (_, i) => throughProxy(server, `198.51.100.${i + 1}`, { label: "Phone", password: "not the password!" })),
    );
    expect(guesses.filter((guess) => guess.status === 403)).toHaveLength(spread);
    expect(guesses.filter((guess) => guess.status === 429)).toHaveLength(5);
    const everyone = await throughProxy(server, "192.0.2.50", { label: "Phone", password: PASSWORD });
    expect(everyone.status).toBe(429);
    expect(await everyone.text()).toContain("this server");

    expect((await signInDevice(server, { label: "Laptop" })).status).toBe(201);
  });
});
