import { afterEach, describe, expect, test } from "bun:test";
import type { GitHubView, RemoteAccessView, RemoteOp } from "../../../src/lib/remote-access.ts";
import { deviceId } from "../domain/device.ts";
import { change, github, type RemoteBridge, state } from "./remote.ts";
import { MAX_FAILURES } from "../surface/auth.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";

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

const VIEW: RemoteAccessView = { state: "off", service: "https://toodo.dev" };

const bridge = () => {
  const ops: RemoteOp[] = [];
  const remote: RemoteBridge = {
    view: () => VIEW,
    change: async (op) => { ops.push(op); return { state: "starting", handle: "alice", service: VIEW.service }; },
    redeemGrant: async () => false,
    relayLink: async () => null, github: async () => ({ state: "signed-out" }),
  };
  return { ops, remote };
};

const post = (body: string) => new Request("http://127.0.0.1/api/remote", { method: "POST", body });
const device = { kind: "device", id: deviceId(1) } as const;

describe("/api/remote", () => {
  test("a server without the host has no remote access", async () => {
    expect(state(null).status).toBe(404);
    expect((await change(null, { kind: "shared" }, true, post('{"op":"connect"}'))).status).toBe(404);
  });

  test("a device through the relay cannot turn remote access on or off", async () => {
    const { ops, remote } = bridge();
    const reply = await change(remote, device, false, post('{"op":"disconnect"}'));
    expect(reply.status).toBe(403);
    expect(ops).toEqual([]);
  });

  test("a device on this machine, or the shared token from anywhere, makes the change", async () => {
    const { ops, remote } = bridge();
    expect((await change(remote, device, true, post('{"op":"connect"}'))).status).toBe(200);
    const shared = await change(remote, { kind: "shared" }, false, post('{"op":"forget"}'));
    expect(await shared.json()).toMatchObject({ state: "starting", handle: "alice" });
    expect(ops).toEqual(["connect", "forget"]);
  });

  test("anything but a known op is refused before the host sees it", async () => {
    const { ops, remote } = bridge();
    for (const body of ['{"op":"delete"}', "not json", "null"]) {
      expect((await change(remote, { kind: "shared" }, true, post(body))).status).toBe(422);
    }
    expect(ops).toEqual([]);
  });

  test("a change the service refuses answers 502 with its reason", async () => {
    const remote: RemoteBridge = { view: () => VIEW, change: () => Promise.reject(new Error("this handle is suspended")), redeemGrant: async () => false, relayLink: async () => null, github: async () => ({ state: "signed-out" }) };
    const reply = await change(remote, { kind: "shared" }, true, post('{"op":"connect"}'));
    expect(reply.status).toBe(502);
    expect(await reply.json()).toMatchObject({ message: "this handle is suspended" });
  });
});

describe("/api/github", () => {
  const VIEW_GITHUB: GitHubView = {
    state: "connected",
    installUrl: "https://github.com/apps/toodo/installations/new",
    installations: [{
      installationId: 7, account: "alice", repositorySelection: "selected", repositories: ["alice/toodo"], repositoryCount: 1,
      manageUrl: "https://github.com/settings/installations/7", connectedAt: 1_700_000_000,
    }],
  };

  test("a server without the host has no GitHub view", async () => {
    expect((await github(null)).status).toBe(404);
  });

  test("answers the host's view of the account's installations", async () => {
    const reply = await github({ ...bridge().remote, github: async () => VIEW_GITHUB });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual(VIEW_GITHUB);
  });

  test("a service failure answers 502 with its reason", async () => {
    const reply = await github({ ...bridge().remote, github: () => Promise.reject(new Error("toodo.dev answered HTTP 503")) });
    expect(reply.status).toBe(502);
    expect(await reply.json()).toMatchObject({ kind: "external", message: "toodo.dev answered HTTP 503" });
  });

  test("is served behind the gate, to a read-only device too", async () => {
    const server = await start({ remote: { ...bridge().remote, github: async () => VIEW_GITHUB } });
    expect((await server.fetch("GET", "/api/github")).status).toBe(401);
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    const reply = await server.fetch("GET", "/api/github", { token: reader });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual(VIEW_GITHUB);
    expect((await (await start()).fetch("GET", "/api/github", { token: WEB })).status).toBe(404);
  });
});

const remoteFetch = (server: TestServer, method: string, path: string, headers: Record<string, string>, body?: string) =>
  fetch(`${server.remoteUrl}${path}`, { method, headers, body });

describe("remote port", () => {
  test("requests on it are not local, though they come over loopback", async () => {
    const server = await start();
    const mcp = await remoteFetch(server, "POST", "/mcp", { authorization: `Bearer ${AGENT}`, host: "127.0.0.1" }, "{}");
    expect(mcp.status).toBe(403);
    expect(await mcp.text()).toContain("Connect through loopback");

    const open = await start({ publicUrl: "https://toodo.example" });
    const push = (url: string) =>
      fetch(`${url}/mcp/supervisor-status`, { headers: { authorization: `Bearer ${AGENT}`, host: "toodo.example" } });
    expect((await push(open.remoteUrl)).status).toBe(409);
    expect((await push(open.url)).status).toBe(200);
  });

  test("the host's status reaches it behind the token", async () => {
    const status = { supervisor: { state: "running", starts: 1, lastHeartbeatAt: null, nextStartAt: null } };
    const server = await start({ hostStatus: () => status });
    const host = (headers: Record<string, string>) => remoteFetch(server, "GET", "/api/host", headers);
    const reply = await host({ authorization: `Bearer ${WEB}` });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual(status);
    expect((await host({})).status).toBe(401);
    // A server without the host has no such path.
    expect((await remoteFetch(await start(), "GET", "/api/host", { authorization: `Bearer ${WEB}` })).status).toBe(404);
  });

  test("a relay web address does not turn on public MCP or OAuth", async () => {
    const view: RemoteAccessView = { state: "online", handle: "qa", service: "https://toodo.dev" };
    const remote: RemoteBridge = { view: () => view, change: async () => view, redeemGrant: async () => false, relayLink: async () => null, github: async () => ({ state: "signed-out" }) };
    const server = await start({ remote });
    const metadata = () =>
      remoteFetch(server, "GET", "/.well-known/oauth-protected-resource/mcp", { host: "qa.toodo.dev" });
    const anonymous = () =>
      remoteFetch(server, "POST", "/mcp", { host: "qa.toodo.dev", "content-type": "application/json" }, "{}");
    expect((await metadata()).status).toBe(404);
    expect((await anonymous()).status).toBe(403);

    const apps = await server.send("POST", "/api/rpc/list_connected_apps", WEB, {});
    expect(apps.body.publicMcpUrl).toBeNull();

    const configured = await start({ publicUrl: "https://toodo.example", remote });
    const own: any = await (await configured.fetch("GET", "/.well-known/oauth-protected-resource/mcp")).json();
    expect(own.resource).toBe("https://toodo.example/mcp");
  });

  test("wrong tokens lock out the forwarded client address alone", async () => {
    const server = await start();
    const from = (ip: string, token: string) =>
      remoteFetch(server, "GET", "/api/devices", { authorization: `Bearer ${token}`, "cf-connecting-ip": ip });
    for (let i = 0; i < MAX_FAILURES; i += 1) expect((await from("203.0.113.7", "nope")).status).toBe(401);
    expect((await from("203.0.113.7", WEB)).status).toBe(429);
    expect((await from("198.51.100.4", WEB)).status).toBe(200);
    expect((await server.fetch("GET", "/api/devices", { token: WEB })).status).toBe(200);
    // Without CF-Connecting-IP, the last X-Forwarded-For entry is the client.
    const forwarded = await remoteFetch(server, "GET", "/api/devices", {
      authorization: `Bearer ${WEB}`,
      "x-forwarded-for": "203.0.113.7, 192.0.2.1",
    });
    expect(forwarded.status).toBe(200);
  });

  test("a browser on it signs in once the command on this machine approves its code", async () => {
    const server = await start();
    const post = (path: string, body: unknown) =>
      remoteFetch(server, "POST", path, { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" }, JSON.stringify(body));
    const approve = (code: string, token: string) => server.fetch("POST", `/api/sign-in/approve/${code}`, { token });

    const started = await post("/api/sign-in", { label: "Phone" });
    expect(started.status).toBe(201);
    const { request, code, commands } = (await started.json()) as { request: string; code: string; commands: Record<string, string> };
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(Object.keys(commands).sort()).toEqual(["linux", "macos", "windows"]);
    for (const command of Object.values(commands)) expect(command).toContain(`${server.url}/api/sign-in/approve/${code}`);
    const waiting = await post("/api/sign-in/wait", { request });
    expect(waiting.status).toBe(202);

    // Only the shared token approves, so a device token taken elsewhere cannot sign in more browsers.
    const other = (await signInDevice(server, { label: "Laptop" })).body.token as string;
    expect((await approve(code, other)).status).toBe(403);
    expect((await approve("AAAA-BBBB-CCCC", WEB)).status).toBe(404);
    const approved = await approve(code.toLowerCase(), WEB);
    expect(approved.status).toBe(200);
    expect(await approved.text()).toContain('signed in "Phone" with full access and a token that expires after 90 days unused');
    const reused = await approve(code, WEB);
    expect(reused.status).toBe(404);
    expect(await reused.text()).toContain("wrong, already used, or expired");

    const signedIn = await post("/api/sign-in/wait", { request });
    expect(signedIn.status).toBe(201);
    const { device, token } = (await signedIn.json()) as { device: { label: string; scope: string; current: boolean }; token: string };
    expect(device).toMatchObject({ label: "Phone", scope: "full", current: true });
    expect((await remoteFetch(server, "GET", "/api/devices", { authorization: `Bearer ${token}` })).status).toBe(200);
    // The device token is handed out once.
    expect((await post("/api/sign-in/wait", { request })).status).toBe(410);

    // Pairing codes no longer sign anything in.
    expect((await remoteFetch(server, "POST", "/api/pairing/redeem", {}, JSON.stringify({ code, label: "Phone" }))).status).toBe(410);
    expect((await server.send("POST", "/api/pairing", WEB, {})).status).toBe(410);

    const big = await remoteFetch(server, "POST", "/api/sign-in", {}, "x".repeat(5000));
    expect(big.status).toBe(413);
  });

  test("one address flooding sign-in starts cannot evict another's, and is rate limited or locked out", async () => {
    const server = await start();
    const from = (ip: string, path: string, body: unknown) =>
      remoteFetch(server, "POST", path, { "content-type": "application/json", "cf-connecting-ip": ip }, JSON.stringify(body));
    const calm = await from("203.0.113.20", "/api/sign-in", { label: "Phone" });
    expect(calm.status).toBe(201);
    const { request, code } = (await calm.json()) as { request: string; code: string };

    for (let i = 0; i < 20; i += 1) expect((await from("203.0.113.21", "/api/sign-in", { label: "Flood" })).status).toBe(201);
    const limited = await from("203.0.113.21", "/api/sign-in", { label: "Flood" });
    expect(limited.status).toBe(429);
    const wait = Number(limited.headers.get("retry-after"));
    expect(wait >= 1 && wait <= 60).toBe(true);

    expect((await from("203.0.113.20", "/api/sign-in/wait", { request })).status).toBe(202);
    expect((await server.fetch("POST", `/api/sign-in/approve/${code}`, { token: WEB })).status).toBe(200);
    expect((await from("203.0.113.20", "/api/sign-in/wait", { request })).status).toBe(201);

    // An address locked out for wrong tokens cannot start sign-ins either.
    for (let i = 0; i < MAX_FAILURES; i += 1) {
      await remoteFetch(server, "GET", "/api/devices", { authorization: "Bearer nope", "cf-connecting-ip": "203.0.113.22" });
    }
    const locked = await from("203.0.113.22", "/api/sign-in", { label: "Phone" });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("a browser signs in with the grant of its toodo.dev sign-in once the service confirms it for this machine", async () => {
    const asked: string[] = [];
    const view: RemoteAccessView = { state: "online", handle: "qa", service: "https://toodo.dev" };
    const remote: RemoteBridge = {
      view: () => view,
      change: async () => view,
      redeemGrant: async (grant) => { asked.push(grant); return grant === "a".repeat(64); },
      relayLink: async () => null, github: async () => ({ state: "signed-out" }),
    };
    const signIn = (server: TestServer, body: unknown) =>
      remoteFetch(server, "POST", "/api/sign-in/account", { "content-type": "application/json", "cf-connecting-ip": "203.0.113.8" }, JSON.stringify(body));
    const server = await start({ remote });
    expect((await signIn(server, { grant: "b".repeat(64), label: "Phone" })).status).toBe(403);
    expect((await signIn(server, { label: "Phone" })).status).toBe(400);
    expect((await signIn(server, { grant: "a".repeat(64), label: "Phone", browserKey: "" })).status).toBe(400);
    const signedIn = await signIn(server, { grant: "a".repeat(64), label: "Phone", browserKey: "ez5v", scope: "read" });
    expect(signedIn.status).toBe(201);
    const { device, token } = (await signedIn.json()) as { device: { id: number; label: string; scope: string }; token: string };
    expect(device).toMatchObject({ label: "Phone", scope: "read" });
    expect((await remoteFetch(server, "GET", "/api/devices", { authorization: `Bearer ${token}` })).status).toBe(200);
    // Another browser of the same kind and name is another device.
    const other = await signIn(server, { grant: "a".repeat(64), label: "Phone", browserKey: "k7qa" });
    expect(other.status).toBe(201);
    expect(((await other.json()) as { device: { id: number } }).device.id).not.toBe(device.id);
    expect(asked).toEqual(["b".repeat(64), "a".repeat(64), "a".repeat(64)]);
    // A server without remote access has no account to check a grant with.
    expect((await signIn(await start(), { grant: "a".repeat(64), label: "Phone" })).status).toBe(404);
  });

  test("GET /api/sign-in/account names the relay host to sign in through only while the link is online, with no token", async () => {
    const bridgeOf = (view: RemoteAccessView): RemoteBridge => ({
      view: () => view,
      change: async () => view,
      redeemGrant: async () => false,
      relayLink: async () => null, github: async () => ({ state: "signed-out" }),
    });
    const service = "https://toodo.dev";
    const host = "a".repeat(26);
    const hostOf = async (server: TestServer) => {
      const answer = await remoteFetch(server, "GET", "/api/sign-in/account", { "cf-connecting-ip": "203.0.113.9" });
      expect(answer.status).toBe(200);
      return ((await answer.json()) as { host: string | null }).host;
    };
    expect(await hostOf(await start())).toBeNull();
    expect(await hostOf(await start({ remote: bridgeOf({ state: "off", service, relayHost: host }) }))).toBeNull();
    expect(await hostOf(await start({ remote: bridgeOf({ state: "online", handle: "qa", service }) }))).toBeNull();
    const linked = await start({ remote: bridgeOf({ state: "online", handle: "qa", service, relayHost: host }) });
    expect(await hostOf(linked)).toBe(host);
    expect(await (await linked.fetch("GET", "/api/sign-in/account")).json()).toEqual({ host });
    expect((await linked.fetch("HEAD", "/api/sign-in/account")).status).toBe(200);
    expect((await linked.fetch("PUT", "/api/sign-in/account")).headers.get("allow")).toBe("GET,HEAD,POST");
  });
});
