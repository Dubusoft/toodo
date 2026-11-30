import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { RemoteAccessView } from "../../../src/lib/remote-access.ts";
import { signInDevice, startTestServer, type TestServer, type TestServerOptions } from "./http-fixtures.ts";
import { hashPassword, readPasswordHash, WEB_PASSWORD_FILE, writePasswordHash } from "./password.ts";
import type { RemoteBridge } from "./remote.ts";

const PASSWORD = "correct horse battery staple";
const SERVICE = "https://toodo.dev";

const servers: TestServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function start(options: TestServerOptions = {}): Promise<TestServer> {
  const server = await startTestServer(options);
  servers.push(server);
  return server;
}

function bridge(view: RemoteAccessView, connected: RemoteAccessView = view): RemoteBridge & { ops: string[] } {
  const ops: string[] = [];
  return {
    ops,
    view: () => view,
    change: async (op) => { ops.push(op); return connected; },
    redeemGrant: async () => false,
    relayLink: async () => null,
  };
}

const OFF: RemoteAccessView = { state: "off", service: SERVICE };
const CONNECTING: RemoteAccessView = {
  state: "connecting",
  userCode: "WDJB-MJHT",
  verificationUrl: "https://toodo.dev/connect/?code=WDJB-MJHT",
  expiresAt: 2_000_000_000,
  service: SERVICE,
};

type SetupState = { needed: boolean; password: boolean; hosted: boolean };

const setupState = async (server: TestServer, base = server.url) => (await (await fetch(`${base}/api/setup`)).json()) as SetupState;

const post = (server: TestServer, path: string, body: unknown, headers: Record<string, string> = {}) =>
  server.fetch("POST", path, { body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });

/** From a client on the internet through a reverse proxy on this machine that took the request over plain HTTP. */
const PLAIN_HTTP = { "x-forwarded-for": "203.0.113.30", "x-forwarded-proto": "http" };

describe("GET /api/setup", () => {
  test("a fresh server needs setup until a password is set", async () => {
    const server = await start();
    expect(await setupState(server)).toEqual({ needed: true, password: true, hosted: false });
    writePasswordHash(join(server.dir, WEB_PASSWORD_FILE), await hashPassword(PASSWORD));
    expect(await setupState(server)).toEqual({ needed: false, password: true, hosted: false });
  });

  test("a registered device, even revoked, ends setup", async () => {
    const server = await start();
    const signedIn = await signInDevice(server, { label: "Laptop" });
    expect(signedIn.status).toBe(201);
    expect((await server.send("POST", `/api/devices/${signedIn.body.device.id}/revoke`, "web", null)).status).toBe(200);
    expect((await setupState(server)).needed).toBe(false);
  });

  test("remote access that is not off ends setup, and off it offers the hosted setup", async () => {
    expect(await setupState(await start({ remote: bridge(OFF) }))).toEqual({ needed: true, password: true, hosted: true });
    const stopped = await start({ remote: bridge({ state: "stopped", handle: "alice", service: SERVICE }) });
    expect((await setupState(stopped)).needed).toBe(false);
  });

  test("a relayed request never sees setup, and a plain HTTP one from the internet may not use it", async () => {
    const server = await start({ remote: bridge(OFF) });
    expect(await setupState(server, server.remoteUrl)).toEqual({ needed: false, password: false, hosted: false });
    const plain = await server.fetch("GET", "/api/setup", { headers: PLAIN_HTTP });
    expect(await plain.json()).toEqual({ needed: true, password: false, hosted: false });
  });
});

describe("POST /api/setup/password", () => {
  test("sets the password and signs the browser in once, then answers 409", async () => {
    const server = await start();
    const set = await post(server, "/api/setup/password", { label: "Laptop", password: PASSWORD, scope: "full", expiresInDays: 30 });
    expect(set.status).toBe(201);
    const { device, token } = (await set.json()) as { device: { label: string; scope: string; current: boolean }; token: string };
    expect(device).toMatchObject({ label: "Laptop", scope: "full", current: true });
    expect((await server.fetch("GET", "/api/devices", { token })).status).toBe(200);
    expect(readPasswordHash(join(server.dir, WEB_PASSWORD_FILE))).not.toBeNull();
    expect((await post(server, "/api/sign-in/password", { label: "Phone", password: PASSWORD })).status).toBe(201);

    const again = await post(server, "/api/setup/password", { label: "Intruder", password: "another long password" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ kind: "rejected", message: "this server is already set up; sign in instead" });
  });

  test("of two setups at once, one wins and the other gets 409", async () => {
    const server = await start();
    const answers = await Promise.all(
      ["Laptop", "Phone"].map((label) => post(server, "/api/setup/password", { label, password: `${PASSWORD} ${label}` })),
    );
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
  });

  test("is refused over plain HTTP from the internet, and for a short password", async () => {
    const server = await start();
    expect((await post(server, "/api/setup/password", { label: "Phone", password: PASSWORD }, PLAIN_HTTP)).status).toBe(403);
    const short = await post(server, "/api/setup/password", { label: "Laptop", password: "short" });
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ message: "the password must be at least 12 characters long" });
    expect((await setupState(server)).needed).toBe(true);
  });

  test("counts toward the password attempt limit", async () => {
    const server = await start();
    for (let i = 0; i < 5; i += 1) {
      expect((await post(server, "/api/setup/password", { label: "Laptop", password: "short" })).status).toBe(400);
    }
    expect((await post(server, "/api/setup/password", { label: "Laptop", password: PASSWORD })).status).toBe(429);
  });
});

describe("POST /api/setup/hosted", () => {
  test("starts the toodo.dev connect and answers its sign-in page", async () => {
    const remote = bridge(OFF, CONNECTING);
    const server = await start({ remote });
    const started = await post(server, "/api/setup/hosted", undefined);
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({ signInUrl: "https://toodo.dev/account/?mode=signin&code=WDJB-MJHT" });
    expect(remote.ops).toEqual(["connect"]);
  });

  test("answers 409 once set up, 404 without remote access, and 502 when no connect starts", async () => {
    const remote = bridge(OFF, CONNECTING);
    const done = await start({ remote });
    writePasswordHash(join(done.dir, WEB_PASSWORD_FILE), await hashPassword(PASSWORD));
    expect((await post(done, "/api/setup/hosted", {})).status).toBe(409);
    expect(remote.ops).toEqual([]);

    expect((await post(await start(), "/api/setup/hosted", {})).status).toBe(404);
    expect((await post(await start({ remote: bridge(OFF) }), "/api/setup/hosted", {}, PLAIN_HTTP)).status).toBe(403);
    const failing = await post(await start({ remote: bridge(OFF) }), "/api/setup/hosted", {});
    expect(failing.status).toBe(502);
    expect(await failing.json()).toMatchObject({ kind: "external" });
  });
});
