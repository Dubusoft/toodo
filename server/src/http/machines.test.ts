import { afterEach, describe, expect, test } from "bun:test";

import type { MachineJob, MachineReply, MachineRequest, OmoModelsView } from "../../../src/lib/machines.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { type MachineBridge, MachineJobFeed, serverAddresses } from "./machines.ts";
import type { RemoteBridge } from "./remote.ts";

let servers: TestServer[] = [];

async function start(
  options: { machines?: MachineBridge; machineJobs?: MachineJobFeed; remote?: RemoteBridge; serverAddresses?: () => readonly string[] } = {},
): Promise<TestServer> {
  const server = await startTestServer(options);
  servers.push(server);
  return server;
}

afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

const job: MachineJob = {
  id: "job-1", kind: "install", tool: "hc", provider: null, account: null, machine: "local", state: "running", command: "hc update", startedAt: 1, endedAt: null,
  log: "$ hc update\n", exitCode: null, version: null, signIn: null, problem: null,
};

describe("machines", () => {
  test("hands each request to the supervisor behind the web token and answers with its reply", async () => {
    const seen: MachineRequest[] = [];
    const server = await start({
      machines: async (request): Promise<MachineReply> => {
        seen.push(request);
        if (request.op === "config-set" && request.key === "agents") return { ok: false, error: "agents is changed only on that machine (dori runner setup)" };
        if (request.op === "install") return { ok: true, job };
        return { ok: true, machines: [], jobs: [] };
      },
    });
    expect((await server.fetch("GET", "/api/machines")).status).toBe(401);
    expect((await server.fetch("GET", "/api/machines", { token: AGENT })).status).toBe(401);

    expect(await server.send("GET", "/api/machines", WEB, undefined)).toEqual({ status: 200, body: { ok: true, machines: [], jobs: [] } });
    expect((await server.send("GET", "/api/machines/mac-mini/config", WEB, undefined)).status).toBe(200);
    expect(await server.send("POST", "/api/machines", WEB, { op: "install", machine: "local", tool: "hc" })).toEqual({ status: 200, body: { ok: true, job } });
    const refused = await server.send("POST", "/api/machines", WEB, { op: "config-set", machine: "local", key: "agents", value: "{}" });
    expect(refused).toEqual({ status: 400, body: { ok: false, error: "agents is changed only on that machine (dori runner setup)" } });
    expect((await server.send("POST", "/api/machines", WEB, { op: "login", machine: "mac-mini", provider: "openrouter", authType: "api_key" })).status).toBe(200);
    const account = { machine: "mac-mini", provider: "openrouter", authType: "api_key", account: "work" };
    expect((await server.send("POST", "/api/machines", WEB, { op: "login", ...account })).status).toBe(200);
    expect((await server.send("POST", "/api/machines", WEB, { op: "account-remove", ...account })).status).toBe(200);
    const added = { op: "login", machine: "mac-mini", provider: "openrouter", authType: "api_key", add: true } as const;
    expect((await server.send("POST", "/api/machines", WEB, added)).status).toBe(200);
    expect((await server.send("POST", "/api/machines", WEB, { op: "login-answer", job: "job-1", value: "code" })).status).toBe(200);
    expect((await server.send("POST", "/api/machines", WEB, { op: "rename", machine: "mac-mini", name: "Living room Mac" })).status).toBe(200);
    expect(seen).toEqual([
      { op: "list" },
      { op: "config", machine: "mac-mini" },
      { op: "install", machine: "local", tool: "hc" },
      { op: "config-set", machine: "local", key: "agents", value: "{}" },
      { op: "login", machine: "mac-mini", provider: "openrouter", authType: "api_key" },
      { op: "login", machine: "mac-mini", provider: "openrouter", authType: "api_key", account: "work" },
      { op: "account-remove", machine: "mac-mini", provider: "openrouter", authType: "api_key", account: "work" },
      added,
      { op: "login-answer", job: "job-1", value: "code" },
      { op: "rename", machine: "mac-mini", name: "Living room Mac" },
    ]);
  });

  test("reads a machine's omo category models to any device and sets one only from a device with full access", async () => {
    const seen: MachineRequest[] = [];
    const omo: OmoModelsView = {
      machine: "mac-mini", where: "mac-mini:~/.omo/omo.jsonc", present: true, error: null,
      categories: [{ category: "quick", model: "p/q", reasoning: "high", extraModels: 0, builtIn: true }], models: ["p/q"], modelsError: null,
    };
    const server = await start({ machines: async (request): Promise<MachineReply> => { seen.push(request); return { ok: true, omo }; } });
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    const set = { op: "omo-model-set", machine: "mac-mini", category: "quick", model: "p/q", reasoning: "high" } as const;

    expect(await server.send("GET", "/api/machines/mac-mini/omo", WEB, undefined)).toEqual({ status: 200, body: { ok: true, omo } });
    expect((await server.fetch("GET", "/api/machines/mac-mini/omo", { token: reader })).status).toBe(200);
    expect(await server.send("POST", "/api/machines", WEB, set)).toEqual({ status: 200, body: { ok: true, omo } });
    expect((await server.send("POST", "/api/machines", WEB, { ...set, model: "", reasoning: "" })).status).toBe(200);
    expect((await server.send("POST", "/api/machines", reader, set)).status).toBe(403);
    expect((await server.send("POST", "/api/machines", reader, { op: "omo-models", machine: "mac-mini" })).status).toBe(403);
    expect(seen).toEqual([
      { op: "omo-models", machine: "mac-mini" },
      { op: "omo-models", machine: "mac-mini" },
      set,
      { ...set, model: "", reasoning: "" },
    ]);
  });

  test("moves a removed machine's workspaces to no machine, and keeps them where a removal is refused", async () => {
    const server = await start({
      machines: async (request): Promise<MachineReply> =>
        request.op === "revoke" && request.machine === "studio"
          ? { ok: true, revoked: "studio" }
          : { ok: false, error: "a lane runs on mac-mini; close it first" },
    });
    const create = (name: string, machine: string) =>
      server.send("POST", "/api/rpc/create_workspace", WEB, { workspace: { name, description: null, repository: null, machine } });
    await create("site", "studio");
    await create("toodo", "mac-mini");

    expect(await server.send("POST", "/api/machines", WEB, { op: "revoke", machine: "mac-mini" })).toEqual({
      status: 400, body: { ok: false, error: "a lane runs on mac-mini; close it first" },
    });
    expect(await server.send("POST", "/api/machines", WEB, { op: "revoke", machine: "studio" })).toEqual({ status: 200, body: { ok: true, revoked: "studio" } });
    const listed = (await server.send("POST", "/api/rpc/list_workspaces", WEB, null)).body as { name: string; machine: string | null }[];
    expect(listed.map(({ name, machine }) => [name, machine])).toEqual([["site", null], ["toodo", "mac-mini"]]);
  });

  test("refuses a body that is no request without asking the supervisor", async () => {
    let asked = 0;
    const server = await start({ machines: async () => { asked++; return { ok: true, machines: [], jobs: [] }; } });
    for (const body of [
      { op: "run", argv: ["sh", "-c", "id"] },
      { op: "install", tool: "bun" },
      { op: "install" },
      { op: "config-set", machine: "local", key: "reposRoot" },
      { op: "config", machine: "" },
      { op: "omo-models" },
      { op: "omo-model-set", machine: "local", category: "quick", model: "p/q" },
      { op: "omo-model-set", machine: "local", category: "../quick", model: "p/q", reasoning: "" },
      { op: "omo-model-set", machine: "local", category: "quick", model: 1, reasoning: "" },
      { op: "login", machine: "local" },
      { op: "login", machine: "local", provider: "gemini" },
      { op: "login", machine: "local", provider: "gemini", authType: "password" },
      { op: "login", machine: "local", provider: "../auth", authType: "oauth" },
      { op: "login", machine: "local", provider: "gemini", authType: "oauth", account: "" },
      { op: "login", machine: "local", provider: "gemini", authType: "oauth", account: "work", add: true },
      { op: "login", machine: "local", provider: "gemini", authType: "oauth", add: false },
      { op: "account-remove", machine: "local", provider: "gemini", authType: "oauth" },
      { op: "account-remove", machine: "local", provider: "gemini", authType: "oauth", account: "work", add: true },
      { op: "login-answer", job: "job-1", value: " " },
      { op: "login-answer", job: "job-1", value: "x".repeat(4097) },
      { op: "cancel" },
      { op: "revoke" },
      { op: "rename", machine: "mac-mini" },
      { op: "rename", machine: "mac-mini", name: "x".repeat(81) },
      { op: "precheck", target: "" },
      { op: "enroll-code", label: "studio", address: "" },
      { op: "enroll-script", label: "studio", shell: "posix", token: "a".repeat(64) },
      [],
    ]) {
      const answer = await server.send("POST", "/api/machines", WEB, body);
      expect(answer).toEqual({ status: 400, body: { ok: false, error: "the request is not a machines request" } });
    }
    expect(asked).toBe(0);
  });

  test("serves a pasted enrollment's scripts and exchange outside the web token, behind the download token", async () => {
    const seen: MachineRequest[] = [];
    const token = "c".repeat(64);
    const server = await start({
      machines: async (request): Promise<MachineReply> => {
        seen.push(request);
        if (request.op === "enroll-bootstrap") return { ok: true, script: `#!/bin/sh\necho ${request.shell}\n` };
        if ("token" in request && request.token !== token) return { ok: false, error: "no live enrollment code of studio matches", refused: true };
        if (request.op === "enroll-script") return { ok: true, script: "F='sha256:ab'\n" };
        if (request.op === "enroll-status") return { ok: true, status: { connected: true, endpoint: "192.168.1.30:7411" } };
        return { ok: true, enrolled: "studio" };
      },
    });
    const bootstrap = await server.fetch("GET", "/runner-enroll/install.sh");
    expect(bootstrap.status).toBe(200);
    expect(await bootstrap.text()).toBe("#!/bin/sh\necho posix\n");
    expect((await server.fetch("GET", "/runner-enroll/script?label=studio&shell=posix")).status).toBe(401);
    const wrong = await fetch(`${server.url}/runner-enroll/script?label=studio&shell=posix`, { headers: { "x-dori-enroll": "d".repeat(64) } });
    expect(wrong.status).toBe(403);
    const script = await fetch(`${server.url}/runner-enroll/script?label=studio&shell=posix&address=192.168.1.30`, { headers: { "x-dori-enroll": token } });
    expect(script.status).toBe(200);
    expect(await script.text()).toBe("F='sha256:ab'\n");
    const exchange = await fetch(`${server.url}/runner-enroll/exchange?label=studio`, { method: "POST", headers: { "x-dori-enroll": token }, body: "FRAME" });
    expect(await exchange.json()).toEqual({ ok: true, enrolled: "studio" });
    expect((await fetch(`${server.url}/runner-enroll/exchange?label=studio`, { headers: { "x-dori-enroll": token } })).status).toBe(405);
    const relayHost = "a".repeat(26);
    const relayed = await fetch(`${server.url}/runner-enroll/exchange?label=studio&relay=${relayHost}`, { method: "POST", headers: { "x-dori-enroll": token }, body: "FRAME" });
    expect(relayed.status).toBe(200);
    expect((await fetch(`${server.url}/runner-enroll/exchange?label=studio&relay=nope`, { method: "POST", headers: { "x-dori-enroll": token }, body: "FRAME" })).status).toBe(400);
    const status = await fetch(`${server.url}/runner-enroll/status?label=studio`, { headers: { "x-dori-enroll": token } });
    expect(await status.json()).toEqual({ ok: true, status: { connected: true, endpoint: "192.168.1.30:7411" } });
    expect((await server.fetch("GET", "/runner-enroll/status?label=studio")).status).toBe(401);
    expect(seen).toEqual([
      { op: "enroll-bootstrap", shell: "posix" },
      { op: "enroll-script", label: "studio", shell: "posix", token: "d".repeat(64) },
      { op: "enroll-script", label: "studio", shell: "posix", token, address: "192.168.1.30" },
      { op: "enroll-exchange", label: "studio", token, request: "FRAME" },
      { op: "enroll-exchange", label: "studio", token, request: "FRAME", relayHost },
      { op: "enroll-status", label: "studio", token },
    ]);
  });

  test("gives a pasted enrollment the server's relay link, or why toodo.dev gave none, and never one the browser sent", async () => {
    const seen: MachineRequest[] = [];
    const link = { service: "https://toodo.dev", relay: "wss://relay.toodo.dev", linkCode: "e".repeat(64) };
    let relayLink: RemoteBridge["relayLink"] = async () => link;
    const remote: RemoteBridge = {
      view: () => ({ state: "off", service: link.service }), change: async () => ({ state: "off", service: link.service }),
      redeemGrant: async () => false, relayLink: () => relayLink(), github: async () => ({ state: "signed-out" }),
    };
    const server = await start({
      remote,
      machines: async (request): Promise<MachineReply> => { seen.push(request); return { ok: true, machines: [], jobs: [] }; },
    });
    const forged = { service: "https://evil.example", relay: "wss://evil.example", linkCode: "f".repeat(64) };
    await server.send("POST", "/api/machines", WEB, { op: "enroll-code", label: "studio", relay: forged });
    relayLink = async () => { throw new Error("toodo.dev answered HTTP 429"); };
    await server.send("POST", "/api/machines", WEB, { op: "enroll-code", label: "studio" });
    relayLink = async () => null;
    await server.send("POST", "/api/machines", WEB, { op: "enroll-code", label: "studio" });
    await server.send("POST", "/api/machines", WEB, { op: "list" });
    expect(seen).toEqual([
      { op: "enroll-code", label: "studio", relay: link },
      { op: "enroll-code", label: "studio", relayError: "toodo.dev answered HTTP 429" },
      { op: "enroll-code", label: "studio" },
      { op: "list" },
    ]);
  });

  test("offers the private addresses the server listens on, LAN before Tailscale, but no container or VM bridge, and none on loopback or a public one", () => {
    const entry = (address: string, internal = false) => ({
      address, internal, family: "IPv4" as const, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null,
    });
    const interfaces = {
      lo0: [entry("127.0.0.1", true)],
      tailscale0: [entry("100.101.2.3")],
      en0: [entry("192.168.1.10"), entry("169.254.3.4")],
      en1: [entry("203.0.113.9"), entry("10.0.0.5"), entry("192.168.1.10")],
      utun3: [entry("172.32.0.1"), entry("172.20.0.1")],
      docker0: [entry("172.17.0.1")],
      "br-3f2a9c1d7e4b": [entry("172.18.0.1")],
      virbr0: [entry("192.168.122.1")],
      bridge100: [entry("192.168.64.1")],
    };
    expect(serverAddresses({ hostname: "0.0.0.0", port: 47616 }, 47616, interfaces)).toEqual([
      "http://192.168.1.10:47616", "http://10.0.0.5:47616", "http://172.20.0.1:47616", "http://100.101.2.3:47616",
    ]);
    expect(serverAddresses({ hostname: "::", port: 0 }, 51234, interfaces)).toEqual([
      "http://192.168.1.10:51234", "http://10.0.0.5:51234", "http://172.20.0.1:51234", "http://100.101.2.3:51234",
    ]);
    expect(serverAddresses({ hostname: "192.168.1.10", port: 8080 }, 8080, interfaces)).toEqual(["http://192.168.1.10:8080"]);
    expect(serverAddresses({ hostname: "127.0.0.1", port: 47616 }, 47616, interfaces)).toEqual([]);
    expect(serverAddresses({ hostname: "203.0.113.9", port: 47616 }, 47616, interfaces)).toEqual([]);
  });

  test("answers the server's own addresses behind the web token, with or without the supervisor", async () => {
    const server = await start({ serverAddresses: () => ["http://192.168.1.10:47616"] });
    expect((await server.fetch("GET", "/api/machines/addresses")).status).toBe(401);
    expect(await server.send("GET", "/api/machines/addresses", WEB, undefined)).toEqual({
      status: 200, body: { ok: true, addresses: ["http://192.168.1.10:47616"] },
    });
    const without = await start();
    expect(await without.send("GET", "/api/machines/addresses", WEB, undefined)).toEqual({ status: 200, body: { ok: true, addresses: [] } });
  });

  test("answers 503 without the supervisor, or when it cannot answer", async () => {
    const without = await start();
    expect((await without.send("GET", "/api/machines", WEB, undefined)).status).toBe(503);
    expect((await without.send("POST", "/api/machines", WEB, { op: "install", machine: "local", tool: "omo" })).status).toBe(503);
    const down = await start({ machines: async () => { throw new Error("the supervisor is backoff"); } });
    expect(await down.send("GET", "/api/machines", WEB, undefined)).toEqual({ status: 503, body: { ok: false, error: "the supervisor is backoff" } });
  });

  test("streams the jobs' states the supervisor sends, the earlier ones first", async () => {
    const feed = new MachineJobFeed();
    const server = await start({ machines: async () => ({ ok: true, machines: [], jobs: [] }), machineJobs: feed });
    feed.push(job);
    const response = await server.fetch("GET", "/api/machines/jobs", { token: WEB });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`the stream ended before ${needle}`);
        text += value;
      }
    };
    await until('"state":"running"');
    feed.push({ ...job, state: "succeeded", exitCode: 0, version: "0.1.23", endedAt: 2 });
    await until('"state":"succeeded"');
    expect(text).toContain("event: job");
    await reader.cancel();
  });
});
