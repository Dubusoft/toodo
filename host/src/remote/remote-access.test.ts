import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connector } from "../../../src/lib/remote-access.ts";
import type { ConnectorEvent } from "./cloudflared.ts";
import { RemoteAccess, STATE_FILE, type StartConnector } from "./remote-access.ts";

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

/** A connector that comes online at once and records how it was started and stopped. */
function fakeConnector() {
  const started: Connector[] = [];
  let stopped = 0;
  let emit: (event: ConnectorEvent) => void = () => {};
  const start: StartConnector = async (connector, onEvent) => {
    started.push(connector);
    emit = onEvent;
    onEvent({ kind: "online" });
    return { stop: async () => { stopped++; } };
  };
  return { start, started, stopped: () => stopped, emit: (event: ConnectorEvent) => emit(event) };
}

const SERVICE = "https://toodo.example";
const ENABLED = { handle: "alice", hostname: "alice.r.toodo.example", connector: { kind: "cloudflared", token: "tunnel-token" } } as const;

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), "remote-access-")); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

const open = (fetcher: typeof fetch, start: StartConnector) =>
  RemoteAccess.load({ dataDir, service: SERVICE, machine: "desk", tunnelPort: async () => 47617, startConnector: start, fetch: fetcher, log: () => {} });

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
  test("signs in with the device flow, then turns the connector on for the approved handle", async () => {
    const service = fakeService({
      "/api/v1/connect": [{ body: { deviceCode: "dev", userCode: "ABCD-EFGH", verificationUrl: `${SERVICE}/connect?code=ABCD-EFGH`, expiresAt: Date.now() / 1000 + 600, interval: 0 } }],
      "/api/v1/connect/token": [
        { body: { status: "pending" } },
        { body: { status: "approved", machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example" } },
      ],
      "/api/v1/remote/enable": [{ body: ENABLED }],
    });
    const connector = fakeConnector();
    const access = await open(service.fetcher, connector.start);

    const online = reach(access, "online");
    const connecting = await access.change("connect");
    expect(connecting).toMatchObject({ state: "connecting", userCode: "ABCD-EFGH", service: SERVICE });
    await online;

    expect(access.view()).toEqual({ state: "online", handle: "alice", url: "https://alice.r.toodo.example", service: SERVICE });
    expect(service.calls.map((call) => call.path)).toEqual(["/api/v1/connect", "/api/v1/connect/token", "/api/v1/connect/token", "/api/v1/remote/enable"]);
    expect(service.calls.at(-1)).toEqual({ path: "/api/v1/remote/enable", body: { port: 47617 }, token: "machine-token" });
    expect(connector.started).toEqual([ENABLED.connector]);
    const saved = join(dataDir, STATE_FILE);
    expect((await stat(saved)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(saved, "utf8"))).toMatchObject({ machineToken: "machine-token", handle: "alice", enabled: true });
  });

  test("a machine whose handle another machine serves starts no connector and keeps its relay token", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example", enabled: false }));
    const service = fakeService({ "/api/v1/remote/enable": [{ body: { ...ENABLED, connector: null } }] });
    const connector = fakeConnector();
    const access = await open(service.fetcher, connector.start);
    expect(access.relayToken()).toBeNull();

    expect(await access.change("connect")).toEqual({ state: "relay", handle: "alice", url: "https://alice.r.toodo.example", service: SERVICE });
    expect(connector.started).toEqual([]);
    expect(access.relayToken()).toBe("machine-token");
    expect(JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"))).toMatchObject({ enabled: true });
  });

  test("names the relay host id while remote access is on, and not once it is off", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example", enabled: true }));
    const service = fakeService({ "/api/v1/remote/enable": [{ body: ENABLED }], "/api/v1/remote/disable": [{ body: { ok: true } }] });
    const access = await RemoteAccess.load({
      dataDir, service: SERVICE, machine: "desk", tunnelPort: async () => 47617, startConnector: fakeConnector().start, fetch: service.fetcher,
      log: () => {}, relayHost: "abcdefghijklmnopqrstuvwxya",
    });
    await access.resume();
    expect(access.view()).toMatchObject({ state: "online", relayHost: "abcdefghijklmnopqrstuvwxya" });
    expect(await access.change("disconnect")).not.toHaveProperty("relayHost");
  });

  test("comes back on after a restart, and turning it off stops the connector and keeps the sign-in", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "machine-token", handle: "alice", hostname: "alice.r.toodo.example", enabled: true }));
    const service = fakeService({ "/api/v1/remote/enable": [{ body: ENABLED }], "/api/v1/remote/disable": [{ body: { ok: true } }] });
    const connector = fakeConnector();
    const access = await open(service.fetcher, connector.start);
    expect(access.view().state).toBe("stopped");

    await access.resume();
    expect(access.view().state).toBe("online");
    expect(await access.change("disconnect")).toEqual({ state: "stopped", handle: "alice", url: "https://alice.r.toodo.example", service: SERVICE });
    expect(connector.stopped()).toBe(1);
    expect(service.calls.map((call) => [call.path, call.token])).toEqual([["/api/v1/remote/enable", "machine-token"], ["/api/v1/remote/disable", "machine-token"]]);
    expect(JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"))).toMatchObject({ enabled: false });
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
    const connector = fakeConnector();
    const lines: string[] = [];
    const access = await RemoteAccess.load({
      dataDir, service: SERVICE, machine: "desk", tunnelPort: async () => 47617, startConnector: connector.start, fetch: fetcher,
      log: (line) => { lines.push(line.split(" ")[0] ?? ""); }, retryMs: 1,
    });

    const online = reach(access, "online");
    await access.resume();
    expect(access.view()).toMatchObject({ state: "failed", handle: "alice", error: "fetch failed" });
    expect(access.relayToken()).toBe("machine-token");
    await online;

    expect(service.calls.map((call) => call.path)).toEqual(Array(3).fill("/api/v1/remote/enable"));
    expect(connector.started).toEqual([ENABLED.connector]);
    expect(lines).toEqual([...Array(3).fill(["REMOTE_ACCESS_FAILED", "REMOTE_ACCESS_RETRY"]).flat(), "REMOTE_ACCESS_ONLINE"]);
    await access.stop();
  });

  test("a machine token the service no longer knows (a released handle) signs the machine out", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "old", handle: "alice", hostname: "alice.r.toodo.example", enabled: true }));
    const service = fakeService({ "/api/v1/remote/enable": [{ status: 401, body: { error: "unauthorized", message: "unknown machine token" } }] });
    const access = await open(service.fetcher, fakeConnector().start);

    await access.resume();
    expect(access.view()).toMatchObject({ state: "failed", handle: null });
    expect(await stat(join(dataDir, STATE_FILE)).catch(() => null)).toBeNull();
  });

  test("a suspended handle fails with the service's reason and starts no connector", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "t", handle: "alice", hostname: "alice.r.toodo.example", enabled: false }));
    const service = fakeService({ "/api/v1/remote/enable": [{ status: 403, body: { error: "suspended", message: "this handle is suspended" } }] });
    const connector = fakeConnector();
    const access = await open(service.fetcher, connector.start);

    await expect(access.change("connect")).rejects.toThrow("this handle is suspended");
    expect(access.view()).toMatchObject({ state: "failed", handle: "alice", error: "this handle is suspended" });
    expect(connector.started).toEqual([]);
  });

  test("a refused enable stops the connector that was serving the address", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "t", handle: "alice", hostname: "alice.r.toodo.example", enabled: true }));
    const service = fakeService({
      "/api/v1/remote/enable": [{ body: ENABLED }, { status: 403, body: { error: "suspended", message: "Remote access for this handle is suspended." } }],
    });
    const connector = fakeConnector();
    const access = await open(service.fetcher, connector.start);
    await access.resume();
    expect(access.view().state).toBe("online");

    await expect(access.change("connect")).rejects.toThrow("suspended");
    expect(connector.stopped()).toBe(1);
    expect(access.view()).toMatchObject({ state: "failed", error: "Remote access for this handle is suspended." });
  });

  test("forget signs the machine out of the service and removes the saved sign-in", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "t", handle: "alice", hostname: "alice.r.toodo.example", enabled: false }));
    const service = fakeService({ "/api/v1/remote/forget": [{ body: { ok: true } }] });
    const access = await open(service.fetcher, fakeConnector().start);

    expect(await access.change("forget")).toEqual({ state: "off", service: SERVICE });
    expect(service.calls).toEqual([{ path: "/api/v1/remote/forget", body: {}, token: "t" }]);
    expect(await stat(join(dataDir, STATE_FILE)).catch(() => null)).toBeNull();
  });

  test("forget signs the machine out here even when the service cannot answer", async () => {
    await Bun.write(join(dataDir, STATE_FILE), JSON.stringify({ service: SERVICE, machineToken: "t", handle: "alice", hostname: "alice.toodo.example", enabled: false }));
    const service = fakeService({ "/api/v1/remote/forget": [{ status: 502, body: { error: "upstream", message: "Remote access is not configured." } }] });
    const access = await open(service.fetcher, fakeConnector().start);

    expect(await access.change("forget")).toEqual({ state: "off", service: SERVICE });
    expect(await stat(join(dataDir, STATE_FILE)).catch(() => null)).toBeNull();
  });

  test("a denied sign-in ends in failed without saving anything", async () => {
    const service = fakeService({
      "/api/v1/connect": [{ body: { deviceCode: "dev", userCode: "ABCD-EFGH", verificationUrl: `${SERVICE}/connect`, expiresAt: Date.now() / 1000 + 600, interval: 0 } }],
      "/api/v1/connect/token": [{ body: { status: "denied" } }],
    });
    const access = await open(service.fetcher, fakeConnector().start);

    const failed = reach(access, "failed");
    await access.change("connect");
    await failed;
    expect(await stat(join(dataDir, STATE_FILE)).catch(() => null)).toBeNull();
  });
});
