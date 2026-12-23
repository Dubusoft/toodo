import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GitHubInstallation, RELAY_APPS } from "../../../src/lib/remote-access.ts";
import { RemoteAccess, STATE_FILE } from "./remote-access.ts";

type Call = { readonly path: string; readonly body: unknown; readonly token: string | null };

/** A stand-in for the service: answers each path with the next queued reply and records the calls. */
function fakeService(replies: Record<string, Array<{ status?: number; body: unknown }>>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ path, body: JSON.parse(String(init?.body)), token: auth?.replace(/^Bearer /, "") ?? null });
    const next = replies[path]?.shift();
    if (next === undefined) return Response.json({ error: "not_found", message: `no reply for ${path}` }, { status: 404 });
    return Response.json(next.body, { status: next.status ?? 200 });
  }) as typeof fetch;
  return { calls, fetcher };
}

const SERVICE = "https://toodo.example";
const ENABLED = { handle: "alice", hostname: "alice.r.toodo.example", primary: true, connector: null } as const;

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), "remote-access-")); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

const open = (fetcher: typeof fetch) =>
  RemoteAccess.load({ dataDir, service: SERVICE, machine: "desk", relayApp: RELAY_APPS.latest, fetch: fetcher, log: () => {} });

/** Resolves once `access` reaches `state`, failing after a bounded wait. Subscribe before the change that leads there. */
function reach(access: RemoteAccess, state: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`still ${JSON.stringify(access.view())}, not ${state}`)); }, 5_000);
    const unsubscribe = access.subscribe((view) => {
      if (view.state !== state) return;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    });
  });
}

describe("RemoteAccess", () => {
  test("a link code signs the machine in with no approval to wait for, and its token then checks grants", async () => {
    const { calls, fetcher } = fakeService({
      "/api/v1/connect": [{ body: { deviceCode: "d".repeat(64), userCode: "WDJB-MJHT", verificationUrl: `${SERVICE}/connect/?code=WDJB-MJHT`, expiresAt: Date.now() / 1000 + 600, interval: 5 } }],
      "/api/v1/connect/token": [{ body: { status: "approved", machineToken: "m".repeat(64), handle: "alice", hostname: "alice.toodo.example" } }],
      "/api/v1/remote/enable": [{ body: ENABLED }],
      "/api/v1/relay/grant": [{ body: { handle: "alice" } }, { status: 403, body: { error: "forbidden", message: "for another machine" } }],
    });
    const access = await open(fetcher);
    expect(await access.redeemGrant("g".repeat(64))).toBe(false);
    expect((await access.change("connect", "c".repeat(64))).state).toBe("online");
    expect(calls.map((call) => call.path)).toEqual(["/api/v1/connect", "/api/v1/connect/token", "/api/v1/remote/enable"]);
    expect(calls[0]?.body).toEqual({ machine: "desk", role: "server", linkCode: "c".repeat(64) });
    expect(await access.redeemGrant("g".repeat(64))).toBe(true);
    expect(await access.redeemGrant("h".repeat(64))).toBe(false);
    expect(calls.slice(3)).toEqual([
      { path: "/api/v1/relay/grant", body: { grant: "g".repeat(64) }, token: "m".repeat(64) },
      { path: "/api/v1/relay/grant", body: { grant: "h".repeat(64) }, token: "m".repeat(64) },
    ]);
  });

  test("signs in with the device flow, then turns remote access on for the approved handle", async () => {
    const service = fakeService({
      "/api/v1/connect": [{ body: { deviceCode: "dev", userCode: "ABCD-EFGH", verificationUrl: `${SERVICE}/connect?code=ABCD-EFGH`, expiresAt: Date.now() / 1000 + 600, interval: 0 } }],
      "/api/v1/connect/token": [
        { body: { status: "pending" } },
        { body: { status: "approved", machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example" } },
      ],
      "/api/v1/remote/enable": [{ body: ENABLED }],
    });
    const access = await open(service.fetcher);

    const online = reach(access, "online");
    const connecting = await access.change("connect");
    expect(connecting).toMatchObject({ state: "connecting", userCode: "ABCD-EFGH", service: SERVICE });
    await online;

    expect(access.view()).toEqual({ state: "online", handle: "alice", service: SERVICE });
    expect(service.calls.map((call) => call.path)).toEqual(["/api/v1/connect", "/api/v1/connect/token", "/api/v1/connect/token", "/api/v1/remote/enable"]);
    expect(service.calls.at(-1)).toEqual({ path: "/api/v1/remote/enable", body: { app: RELAY_APPS.latest }, token: "machine-token" });
    expect(access.relayToken()).toBe("machine-token");
    const saved = join(dataDir, STATE_FILE);
    expect((await stat(saved)).mode & 0o777).toBe(0o600);
    const file = JSON.parse(await readFile(saved, "utf8"));
    expect(file).toMatchObject({ machineToken: "machine-token", handle: "alice", enabled: true });
    expect(file).not.toHaveProperty("hostname");
  });

  test("a machine that is not the primary is online through its own relay link, from a file saved with a hostname", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example", enabled: false }));
    const service = fakeService({ "/api/v1/remote/enable": [{ body: { ...ENABLED, primary: false } }] });
    const access = await open(service.fetcher);
    expect(access.relayToken()).toBeNull();

    expect(await access.change("connect")).toEqual({ state: "online", handle: "alice", service: SERVICE });
    expect(access.relayToken()).toBe("machine-token");
    expect(JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"))).toMatchObject({ enabled: true });
  });

  test("names the relay host id and its channel's app while remote access is on, and not once it is off", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example", enabled: true }));
    const service = fakeService({ "/api/v1/remote/enable": [{ body: ENABLED }], "/api/v1/remote/disable": [{ body: { ok: true } }] });
    const access = await RemoteAccess.load({
      dataDir, service: SERVICE, machine: "desk", fetch: service.fetcher,
      log: () => {}, relayHost: "abcdefghijklmnopqrstuvwxya", relayApp: RELAY_APPS.dev,
    });
    await access.resume();
    expect(access.view()).toMatchObject({ state: "online", relayHost: "abcdefghijklmnopqrstuvwxya", relayApp: "https://dev.toodo.dev" });
    expect(service.calls[0]?.body).toEqual({ app: "https://dev.toodo.dev" });
    expect(await access.change("disconnect")).not.toHaveProperty("relayHost");
  });

  test("gets a link code for a runner it adds with its machine token while signed in, off or on, and none before", async () => {
    const relay = "wss://relay.toodo.example";
    const service = fakeService({ "/api/v1/relay/link-code": [{ body: { linkCode: "c".repeat(64), expiresAt: 1 } }, { status: 429, body: { error: "rate_limited", message: "Too many requests." } }] });
    const load = () => RemoteAccess.load({ dataDir, service: SERVICE, machine: "desk", relayApp: RELAY_APPS.latest, relay, fetch: service.fetcher, log: () => {} });
    expect(await (await load()).relayLink()).toBeNull();
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", enabled: false }));
    const access = await load();
    expect(await access.relayLink()).toEqual({ service: SERVICE, relay, linkCode: "c".repeat(64) });
    expect(service.calls).toEqual([{ path: "/api/v1/relay/link-code", body: {}, token: "machine-token" }]);
    await expect(access.relayLink()).rejects.toThrow("Too many requests.");
    expect(await (await open(service.fetcher)).relayLink()).toBeNull();
  });

  test("reads the account's GitHub installations with its machine token while signed in, and none before", async () => {
    const installation: GitHubInstallation = {
      installationId: 7, account: "alice", repositorySelection: "selected", repositories: ["alice/toodo"], repositoryCount: 1,
      manageUrl: "https://github.com/settings/installations/7", connectedAt: 1_700_000_000,
    };
    const replies: unknown[] = [
      { installUrl: "https://github.com/apps/toodo/installations/new", installations: [{ ...installation, extra: true }] },
      { installUrl: null, installations: [{ ...installation, repositorySelection: "some" }] },
      { installUrl: null },
      { error: "unauthorized", message: "This machine is not linked." },
    ];
    const requests: Request[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(new Request(String(input), init));
      const status = requests.length === 4 ? 401 : 200;
      return Response.json(replies[requests.length - 1], { status });
    }) as typeof fetch;

    expect(await (await open(fetcher)).github()).toEqual({ state: "signed-out" });
    expect(requests).toEqual([]);
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", enabled: false }));
    const access = await open(fetcher);
    expect(await access.github()).toEqual({
      state: "connected", installUrl: "https://github.com/apps/toodo/installations/new", installations: [installation],
    });
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe(`${SERVICE}/api/v1/github/installations`);
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer machine-token");
    await expect(access.github()).rejects.toThrow("something other than the account's installations");
    await expect(access.github()).rejects.toThrow("something other than the account's installations");
    await expect(access.github()).rejects.toThrow("This machine is not linked.");
  });

  test("comes back on after a restart, and turning it off closes the relay link and keeps the sign-in", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example", enabled: true }));
    const service = fakeService({ "/api/v1/remote/enable": [{ body: ENABLED }], "/api/v1/remote/disable": [{ body: { ok: true } }] });
    const access = await open(service.fetcher);
    expect(access.view().state).toBe("stopped");
    expect(access.relayToken()).toBe("machine-token");

    await access.resume();
    expect(access.view().state).toBe("online");
    expect(await access.change("disconnect")).toEqual({ state: "stopped", handle: "alice", service: SERVICE });
    expect(access.relayToken()).toBeNull();
    expect(service.calls.map((call) => [call.path, call.token])).toEqual([["/api/v1/remote/enable", "machine-token"], ["/api/v1/remote/disable", "machine-token"]]);
    expect(JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"))).toMatchObject({ enabled: false, turnedOff: true });

    // Turned off stays off through a restart or an update.
    const restarted = await open(service.fetcher);
    await restarted.resume();
    expect(restarted.view().state).toBe("stopped");
    expect(service.calls).toHaveLength(2);
  });

  test("a sign-in whose first start failed comes on after a restart, since it was never turned off", async () => {
    const service = fakeService({
      "/api/v1/connect": [{ body: { deviceCode: "dev", userCode: "ABCD-EFGH", verificationUrl: `${SERVICE}/connect`, expiresAt: Date.now() / 1000 + 600, interval: 0 } }],
      "/api/v1/connect/token": [{ body: { status: "approved", machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example" } }],
      "/api/v1/remote/enable": [{ status: 409, body: { error: "conflict", message: "try again" } }, { body: ENABLED }],
    });
    const access = await open(service.fetcher);
    const failed = reach(access, "failed");
    await access.change("connect");
    await failed;
    expect(JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"))).toMatchObject({ enabled: false, turnedOff: false });

    const restarted = await open(service.fetcher);
    await restarted.resume();
    expect(restarted.view()).toEqual({ state: "online", handle: "alice", service: SERVICE });
  });

  test("a file from before turned-off was kept stays off when it was off, and comes on when it was on", async () => {
    const service = fakeService({ "/api/v1/remote/enable": [{ body: ENABLED }] });
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", enabled: false }));
    const off = await open(service.fetcher);
    await off.resume();
    expect(off.view().state).toBe("stopped");
    expect(service.calls).toEqual([]);

    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", enabled: true }));
    const on = await open(service.fetcher);
    await on.resume();
    expect(on.view().state).toBe("online");
    expect(JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"))).toMatchObject({ enabled: true, turnedOff: false });
  });

  test("a start the service or the network failed is tried again until it answers, without a restart", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example", enabled: true }));
    const service = fakeService({
      "/api/v1/remote/enable": [{ status: 503, body: { error: "upstream", message: "toodo.dev is down" } }, { status: 500, body: null }, { body: ENABLED }],
    });
    let offline = true;
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      if (offline) {
        offline = false;
        throw new TypeError("fetch failed");
      }
      return service.fetcher(input, init);
    }) as typeof fetch;
    const lines: string[] = [];
    const access = await RemoteAccess.load({
      dataDir, service: SERVICE, machine: "desk", relayApp: RELAY_APPS.latest, fetch: fetcher,
      log: (line) => { lines.push(line.split(" ")[0] ?? ""); }, retryMs: 1,
    });

    const online = reach(access, "online");
    await access.resume();
    expect(access.view()).toMatchObject({ state: "failed", handle: "alice", error: "fetch failed" });
    expect(access.relayToken()).toBe("machine-token");
    await online;

    expect(service.calls.map((call) => call.path)).toEqual(Array(3).fill("/api/v1/remote/enable"));
    expect(lines).toEqual([...Array(3).fill(["REMOTE_ACCESS_FAILED", "REMOTE_ACCESS_RETRY"]).flat(), "REMOTE_ACCESS_ONLINE"]);
    await access.stop();
  });

  test("a server disconnected on toodo.dev connects again with the install command's link code in one run", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "old", handle: "alice", enabled: true }));
    const { calls, fetcher } = fakeService({
      "/api/v1/remote/enable": [{ status: 401, body: { error: "unauthorized", message: "unknown machine token" } }, { body: ENABLED }],
      "/api/v1/connect": [{ body: { deviceCode: "d".repeat(64), userCode: "WDJB-MJHT", verificationUrl: `${SERVICE}/connect/`, expiresAt: Date.now() / 1000 + 600, interval: 5 } }],
      "/api/v1/connect/token": [{ body: { status: "approved", machineToken: "m".repeat(64), handle: "alice", hostname: "alice.toodo.example" } }],
    });
    const access = await open(fetcher);

    expect((await access.change("connect", "c".repeat(64))).state).toBe("online");
    expect(calls.map((call) => call.path)).toEqual(["/api/v1/remote/enable", "/api/v1/connect", "/api/v1/connect/token", "/api/v1/remote/enable"]);
    expect(calls[1]?.body).toEqual({ machine: "desk", role: "server", linkCode: "c".repeat(64) });
    expect(access.relayToken()).toBe("m".repeat(64));
  });

  test("a machine token the service no longer knows (a released handle) signs the machine out", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "old", handle: "alice", hostname: "alice.r.toodo.example", enabled: true }));
    const service = fakeService({ "/api/v1/remote/enable": [{ status: 401, body: { error: "unauthorized", message: "unknown machine token" } }] });
    const access = await open(service.fetcher);

    await access.resume();
    expect(access.view()).toMatchObject({ state: "failed", handle: null });
    expect(access.relayToken()).toBeNull();
    expect(await stat(join(dataDir, STATE_FILE)).catch(() => null)).toBeNull();
  });

  test("a suspended handle fails with the service's reason and stays off", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "t", handle: "alice", hostname: "alice.r.toodo.example", enabled: false }));
    const service = fakeService({ "/api/v1/remote/enable": [{ status: 403, body: { error: "suspended", message: "this handle is suspended" } }] });
    const access = await open(service.fetcher);

    await expect(access.change("connect")).rejects.toThrow("this handle is suspended");
    expect(access.view()).toMatchObject({ state: "failed", handle: "alice", error: "this handle is suspended" });
    expect(access.relayToken()).toBeNull();
  });

  test("forget signs the machine out of the service and removes the saved sign-in", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "t", handle: "alice", hostname: "alice.r.toodo.example", enabled: false }));
    const service = fakeService({ "/api/v1/remote/forget": [{ body: { ok: true } }] });
    const access = await open(service.fetcher);

    expect(await access.change("forget")).toEqual({ state: "off", service: SERVICE });
    expect(service.calls).toEqual([{ path: "/api/v1/remote/forget", body: {}, token: "t" }]);
    expect(await stat(join(dataDir, STATE_FILE)).catch(() => null)).toBeNull();
  });

  test("forget signs the machine out here even when the service cannot answer", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "t", handle: "alice", hostname: "alice.toodo.example", enabled: false }));
    const service = fakeService({ "/api/v1/remote/forget": [{ status: 502, body: { error: "upstream", message: "Remote access is not configured." } }] });
    const access = await open(service.fetcher);

    expect(await access.change("forget")).toEqual({ state: "off", service: SERVICE });
    expect(await stat(join(dataDir, STATE_FILE)).catch(() => null)).toBeNull();
  });

  test("a denied sign-in ends in failed without saving anything", async () => {
    const service = fakeService({
      "/api/v1/connect": [{ body: { deviceCode: "dev", userCode: "ABCD-EFGH", verificationUrl: `${SERVICE}/connect`, expiresAt: Date.now() / 1000 + 600, interval: 0 } }],
      "/api/v1/connect/token": [{ body: { status: "denied" } }],
    });
    const access = await open(service.fetcher);

    const failed = reach(access, "failed");
    await access.change("connect");
    await failed;
    expect(await stat(join(dataDir, STATE_FILE)).catch(() => null)).toBeNull();
  });
});
