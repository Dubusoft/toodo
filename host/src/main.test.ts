import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Host, type HostOptions, type HostStatus, loadDoriSecretStore, parseRelay, parseSupervisorSwitch, RELOAD_PATH, startHost } from "./main.ts";
import { relayForward } from "./relay/uplink.ts";

const fixture = (name: string) => new URL(`./fixtures/${name}.ts`, import.meta.url);

const FAST = {
  heartbeatIntervalMs: 50, heartbeatTimeoutMs: 300, backoffBaseMs: 20, backoffMaxMs: 100,
  stableAfterMs: 60_000, breakerThreshold: 100, breakerWindowMs: 60_000, breakerCooldownMs: 60_000, stopDeadlineMs: 1_000,
};

let running: Host | undefined;
afterEach(async () => {
  await running?.stop();
  running = undefined;
});

/** Starts a host on a free loopback port; `next(pattern)` resolves on the first log line from now on that matches. */
const launch = (supervisor: HostOptions["supervisor"], core: HostOptions["core"] = () => new Response("core", { status: 200 }), extra: Partial<HostOptions> = {}) => {
  const lines: string[] = [];
  const waiters: { pattern: RegExp; resolve: (line: string) => void }[] = [];
  const log = (line: string) => {
    lines.push(line);
    for (const waiter of waiters.filter((w) => w.pattern.test(line))) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(line);
    }
  };
  const next = (pattern: RegExp, timeoutMs = 5_000) => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`no log line matching ${pattern} in ${timeoutMs} ms; got:\n${lines.join("\n")}`)); }, timeoutMs);
    waiters.push({ pattern, resolve: (line) => { clearTimeout(timer); resolve(line); } });
  });
  const firstReady = next(/^HOST_SUPERVISOR_READY start=1$/);
  const firstFailure = next(/^HOST_SUPERVISOR_FAILED start=1 /);
  const restarted = next(/^HOST_SUPERVISOR_STARTED start=2$/);
  // A test awaits only the waiters it needs; the others time out without failing the run.
  for (const waiter of [firstReady, firstFailure, restarted]) waiter.catch(() => {});
  running = startHost({ listen: { hostname: "127.0.0.1", port: 0 }, core, supervisor, tunables: FAST, log, ...extra });
  return { host: running, lines, next, firstReady, firstFailure, restarted };
};

const coreStatus = async (host: Host) => (await fetch(new URL("/api/rpc", host.url))).status;

const hostReply = async (host: Host) => {
  const reply = await fetch(new URL("/api/host", host.url));
  return { status: reply.status, body: (await reply.json()) as HostStatus };
};

describe("startHost", () => {
  test("safe mode serves the core and starts no Worker", async () => {
    const { host, lines } = launch("off");
    expect(await hostReply(host)).toEqual({ status: 200, body: { supervisor: { state: "off" } } });
    expect(await coreStatus(host)).toBe(200);
    expect(lines.some((line) => line.startsWith("HOST_SAFE_MODE"))).toBe(true);
  });

  test("only direct loopback requests use the unauthenticated host status shortcut", async () => {
    let coreRequests = 0;
    const { host } = launch("off", () => {
      coreRequests++;
      return new Response(null, { status: 401 });
    });
    expect((await hostReply(host)).status).toBe(200);
    expect(coreRequests).toBe(0);
    expect((await fetch(new URL("/api/host", host.url), { headers: { "X-Forwarded-For": "203.0.113.9" } })).status).toBe(401);
    expect(coreRequests).toBe(1);
  });

  for (const fault of ["throw", "reject", "loop", "exit"]) {
    test(`the core keeps answering while the Worker fails by ${fault} and the Worker is restarted`, async () => {
      const { host, firstReady, firstFailure, restarted } = launch(fixture(`worker-${fault}`));
      await firstReady;
      expect(await coreStatus(host)).toBe(200);
      const failure = await firstFailure;
      expect(await coreStatus(host)).toBe(200);
      await restarted;
      expect(await coreStatus(host)).toBe(200);
      if (fault === "loop") expect(failure).toContain("no heartbeat for");
      if (fault === "exit") expect(failure).toContain("exited with code 7");
    });
  }

  test("the core keeps answering while the Worker crashes at start", async () => {
    const { host, firstFailure, restarted } = launch(fixture("worker-start-crash"));
    expect(await coreStatus(host)).toBe(200);
    expect(await firstFailure).toContain("injected crash at start");
    await restarted;
    expect(await coreStatus(host)).toBe(200);
  });

  test("reload replaces only the Worker, with the code on disk now", async () => {
    const dir = await mkdtemp(join(tmpdir(), "toodo-host-"));
    try {
      const entry = join(dir, "worker.ts");
      const helper = fixture("fault-worker").pathname;
      await writeFile(entry, `import { runFaultWorker } from ${JSON.stringify(helper)};\nrunFaultWorker("none");\n`);
      const { host, next, firstReady } = launch(entry);
      await firstReady;
      expect(await hostReply(host)).toMatchObject({ status: 200, body: { supervisor: { state: "running", starts: 1 } } });
      const server = host.url.href;
      await writeFile(entry, `throw new Error("version 2 loaded");\n`);
      const stopped = next(/^HOST_SUPERVISOR_STOPPED start=1$/);
      const failed = next(/^HOST_SUPERVISOR_FAILED start=2 /);
      await host.reloadSupervisor();
      await stopped;
      expect(await failed).toContain("version 2 loaded");
      const after = await hostReply(host);
      expect(after.status).toBe(200);
      expect("starts" in after.body.supervisor && after.body.supervisor.starts).toBeGreaterThanOrEqual(2);
      expect(host.url.href).toBe(server);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /admin/reload-supervisor", () => {
  const ADMIN = "admin-secret";
  const reload = (host: Host, headers: Record<string, string> = {}, method = "POST") => fetch(new URL(RELOAD_PATH, host.url), { method, headers });
  const starts = async (host: Host) => {
    const { body } = await hostReply(host);
    return "starts" in body.supervisor ? body.supervisor.starts : 0;
  };

  test("a local caller with the admin token reloads the supervisor", async () => {
    const { host, next, firstReady } = launch(fixture("worker-none"), undefined, { adminToken: ADMIN });
    await firstReady;
    const restarted = next(/^HOST_SUPERVISOR_STARTED start=2$/);
    const reply = await reload(host, { authorization: `Bearer ${ADMIN}` });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ reloaded: true });
    await restarted;
    expect(await starts(host)).toBeGreaterThanOrEqual(2);
  });

  test("a request without the admin token, or with another, is refused and the supervisor keeps its Worker", async () => {
    const { host, lines, firstReady } = launch(fixture("worker-none"), undefined, { adminToken: ADMIN });
    await firstReady;
    expect((await reload(host)).status).toBe(401);
    expect((await reload(host, { authorization: "Bearer admin-secreT" })).status).toBe(401);
    expect((await reload(host, { authorization: `Bearer ${ADMIN}` }, "GET")).status).toBe(405);
    expect(lines).not.toContain("HOST_SUPERVISOR_RELOAD");
    expect(await starts(host)).toBe(1);
  });

  test("a request the relay forwards is refused even with the admin token", async () => {
    const { host, lines, firstReady } = launch(fixture("worker-none"), undefined, { adminToken: ADMIN });
    await firstReady;
    const forward = relayForward(async () => Number(host.url.port));
    const head = { id: 1, method: "POST", path: RELOAD_PATH, headers: [["authorization", `Bearer ${ADMIN}`]] as [string, string][] };
    const reply = await forward(head, null, AbortSignal.timeout(5_000), "203.0.113.9");
    expect(reply.status).toBe(403);
    expect(lines).not.toContain("HOST_SUPERVISOR_RELOAD");
    expect(await starts(host)).toBe(1);
  });

  test("without an admin token the path is the core's", async () => {
    const { host } = launch("off", () => new Response("core", { status: 404 }));
    expect((await reload(host, { authorization: `Bearer ${ADMIN}` })).status).toBe(404);
  });
});

describe("secrets", () => {
  test("the Worker reads the dori env file into its own environment, which the main thread never sees", async () => {
    const dir = await mkdtemp(join(tmpdir(), "toodo-host-"));
    try {
      const envFile = join(dir, "env");
      const seen = join(dir, "seen");
      await writeFile(envFile, "TOODO_HOST_TEST_SECRET=from-the-env-file\n", { mode: 0o600 });
      const credentials = new URL("../../dori/skills/dori-mode/scripts/src/credentials.ts", import.meta.url).pathname;
      const entry = join(dir, "worker.ts");
      await writeFile(entry, [
        `import { loadEnvFile } from ${JSON.stringify(credentials)};`,
        `import { runFaultWorker } from ${JSON.stringify(fixture("fault-worker").pathname)};`,
        `loadEnvFile(process.env, ${JSON.stringify(envFile)});`,
        `const child = Bun.spawn(["sh", "-c", 'printf %s "$TOODO_HOST_TEST_SECRET"'], { env: process.env, stdout: "pipe" });`,
        `await Bun.write(${JSON.stringify(seen)}, await new Response(child.stdout).text());`,
        `runFaultWorker("none");`,
      ].join("\n"));
      const { firstReady } = launch(entry);
      await firstReady;
      expect(await readFile(seen, "utf8")).toBe("from-the-env-file");
      expect(process.env.TOODO_HOST_TEST_SECRET).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("loadDoriSecretStore", () => {
  test("loads Dori's secrets-edit.ts and hands the core its store without reading a value", async () => {
    const store = await loadDoriSecretStore();
    for (const method of [store.view, store.add, store.replace, store.remove]) expect(typeof method).toBe("function");
  });
});

describe("environment", () => {
  test("TOODO_SUPERVISOR is on unless set to off", () => {
    expect(parseSupervisorSwitch(undefined)).toBe("on");
    expect(parseSupervisorSwitch("on")).toBe("on");
    expect(parseSupervisorSwitch("off")).toBe("off");
    expect(() => parseSupervisorSwitch("0")).toThrow("TOODO_SUPERVISOR must be on or off");
  });

  test("a compiled binary without Dori runs without the supervisor and refuses TOODO_SUPERVISOR=on", () => {
    expect(parseSupervisorSwitch(undefined, true)).toBe("off");
    expect(parseSupervisorSwitch("off", true)).toBe("off");
    expect(() => parseSupervisorSwitch("on", true)).toThrow("needs Dori set up with this release");
  });

  test("a compiled binary with Dori set up runs the supervisor unless TOODO_SUPERVISOR=off", () => {
    expect(parseSupervisorSwitch(undefined, true, true)).toBe("on");
    expect(parseSupervisorSwitch("on", true, true)).toBe("on");
    expect(parseSupervisorSwitch("off", true, true)).toBe("off");
  });
});

describe("TOODO_RELAY", () => {
  test("names relay.toodo.dev when unset, off, or a ws: or wss: origin", () => {
    expect(parseRelay(undefined)).toBe("wss://relay.toodo.dev");
    expect(parseRelay("off")).toBe("off");
    expect(parseRelay("ws://127.0.0.1:8787")).toBe("ws://127.0.0.1:8787");
    expect(parseRelay("wss://relay.example.com/")).toBe("wss://relay.example.com");
    expect(() => parseRelay("https://relay.toodo.dev")).toThrow("TOODO_RELAY must be");
    expect(() => parseRelay("wss://relay.toodo.dev/v1")).toThrow("TOODO_RELAY must be");
  });
});
