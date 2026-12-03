import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type {
  LaneTerminalEvent,
  LaneTerminalOutput,
  LaneTerminalReply,
  LaneTerminalRequest,
  ManualLaneDiscardReply,
  ManualLaneStageReply,
} from "../../../src/lib/api.ts";
import { remoteClient } from "./auth.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { type LaneBridge, manualLaneKey } from "./lane-terminal.ts";
import { createHandler } from "./server.ts";

const REQUEST = "req-0001-abcdef";

class FakeLanes {
  stageReply: (task: number, requestId: string) => Promise<ManualLaneStageReply> =
    async (task, requestId) => ({ outcome: "staged", laneKey: manualLaneKey(task, requestId) });
  discardReply: ManualLaneDiscardReply = { outcome: "closed" };
  terminalReply: (request: LaneTerminalRequest) => LaneTerminalReply = (request) => (request.op === "check" ? { ok: true, gen: 3 } : { ok: true });
  readonly staged: number[] = [];
  readonly discarded: string[] = [];
  readonly terminal: LaneTerminalRequest[] = [];
  readonly #listeners = new Set<(output: LaneTerminalOutput) => void>();

  readonly bridge: LaneBridge = {
    stage: (request) => {
      this.staged.push(request.task);
      return this.stageReply(request.task, request.requestId);
    },
    discard: async (request) => {
      this.discarded.push(request.laneKey);
      return this.discardReply;
    },
    terminal: async (request) => {
      this.terminal.push(request);
      return this.terminalReply(request);
    },
    onOutput: (listener) => {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    },
  };

  emit(output: LaneTerminalOutput): void {
    for (const listener of this.#listeners) listener(output);
  }
}

type LaneServer = {
  readonly base: TestServer;
  readonly url: string;
  readonly remoteUrl: string;
  fetch(path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string>; remote?: boolean }): Promise<Response>;
};

let servers: Array<{ close(): void }> = [];

afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

/** The test server's routes with `lanes`, on a local and a relayed port of their own, over the fixture's database. */
async function start(lanes: LaneBridge | null, laneControlDevices: string[] = []): Promise<LaneServer> {
  const base = await startTestServer();
  servers.push(base);
  const handle = createHandler({
    services: base.services,
    webToken: WEB,
    mcpToken: AGENT,
    webDir: null,
    clientMetadata: async () => { throw new Error("no client metadata"); },
    ...(lanes === null ? {} : { lanes }),
    laneControlDevices,
    signIn: { webTokenFile: join(base.dir, "web-token"), passwordFile: join(base.dir, "web-password"), passwordOverPrivateHttp: true, origin: () => base.url, setupCode: "7K2M-9QXD-4TRB" },
  });
  const local = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (request, server) => handle(request, { peer: "127.0.0.1", local: true, secure: true, privateNetwork: false, relayed: false, keepOpen: () => server.timeout(request, 0) }),
  });
  const relayed = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (request, server) => handle(request, { peer: remoteClient(request.headers), local: false, secure: false, privateNetwork: false, relayed: true, keepOpen: () => server.timeout(request, 0) }),
  });
  servers.push({ close: () => { local.stop(true); relayed.stop(true); } });
  const url = `http://127.0.0.1:${local.port}`;
  const remoteUrl = `http://127.0.0.1:${relayed.port}`;
  return {
    base, url, remoteUrl,
    fetch: (path, init) => fetch(`${init.remote ? remoteUrl : url}${path}`, {
      method: init.method ?? "POST",
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      headers: { authorization: `Bearer ${init.token ?? WEB}`, ...init.headers },
    }),
  };
}

async function plannedTask(server: TestServer, home: { repository: string | null; machine: string | null } = { repository: "Dubusoft/toodo", machine: "local" }): Promise<number> {
  const workspace = (await server.send("POST", "/api/rpc/create_workspace", WEB, { workspace: { name: "toodo", description: null, ...home } })).body as { id: number };
  const created = await server.send("POST", "/api/rpc/create_task", WEB, {
    task: { workspaceId: workspace.id, taskType: "feat", title: "Manual", description: "", estimate: null, dueDate: null, criteria: [] },
  });
  return (created.body as { id: number }).id;
}

async function started(server: LaneServer, task: number): Promise<string> {
  const response = await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } });
  expect(response.status).toBe(200);
  return ((await response.json()) as { laneKey: string }).laneKey;
}

function events(response: Response): () => Promise<LaneTerminalEvent | null> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return async () => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        expect(block).not.toContain("id:");
        const data = block.split("\n").find((line) => line.startsWith("data: "));
        if (data !== undefined) return JSON.parse(data.slice("data: ".length)) as LaneTerminalEvent;
        continue;
      }
      const read = await reader.read();
      if (read.done) return null;
      buffer += read.value;
    }
  };
}

async function attach(server: LaneServer, key: string, token = WEB): Promise<{ id: string; next: () => Promise<LaneTerminalEvent | null> }> {
  const opened = await server.fetch(`/api/lanes/${key}/terminal`, { token, body: { cols: 80, rows: 24 } });
  expect(opened.status).toBe(200);
  const lease = (await opened.json()) as { id: string; ticket: string };
  const stream = await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET", token, headers: { "x-toodo-terminal-ticket": lease.ticket } });
  expect(stream.status).toBe(200);
  expect(stream.headers.get("cache-control")).toBe("no-store");
  const next = events(stream);
  expect(await next()).toEqual({ type: "ready" });
  return { id: lease.id, next };
}

describe("manual start", () => {
  test("starts a planned task in the lane the supervisor staged, once per request", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const task = await plannedTask(server.base);
    const key = manualLaneKey(task, REQUEST);

    const response = await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const reply = (await response.json()) as { outcome: string; laneKey: string; task: { status: string; refs: string[] } };
    expect(reply).toMatchObject({ outcome: "started", laneKey: key, task: { status: "in_progress", refs: [`lane:${key}`] } });
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } })).status).toBe(200);
    expect(lanes.staged).toEqual([task]);
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: "another-request" } })).status).toBe(409);
  });

  test("answers held, failed and unavailable without changing the task", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const task = await plannedTask(server.base);
    const start_ = () => server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } });

    lanes.stageReply = async () => ({ outcome: "held", detail: "no runner has room" });
    expect(await (await start_()).json()).toEqual({ outcome: "held", detail: "no runner has room" });
    lanes.stageReply = async () => ({ outcome: "failed", detail: "the runner is too old" });
    expect((await start_()).status).toBe(502);
    lanes.stageReply = () => Promise.reject(new Error("the supervisor has not started"));
    expect((await start_()).status).toBe(503);
    expect((await server.base.send("POST", "/api/rpc/get_task", WEB, { id: task })).body).toMatchObject({ status: "planned", refs: [] });

    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: "short" } })).status).toBe(400);
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: "x".repeat(2000) } })).status).toBe(413);
    expect((await server.fetch("/api/tasks/999/manual-start", { body: { requestId: REQUEST } })).status).toBe(404);
    expect((await (await start(null)).fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } })).status).toBe(503);
  });

  test("tells the web app when no lane can open, and never opens one for a paused task", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const noLane = async (task: number): Promise<{ status: number; code: string | undefined }> => {
      const response = await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } });
      return { status: response.status, code: ((await response.json()) as { code: string }).code };
    };

    expect(await noLane(await plannedTask(server.base, { repository: null, machine: "local" }))).toEqual({ status: 422, code: "no-lane-target" });
    expect(await noLane(await plannedTask(server.base, { repository: "Dubusoft/toodo", machine: null }))).toEqual({ status: 422, code: "no-lane-target" });
    const task = await plannedTask(server.base);
    expect(await (await start(null)).fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } }).then((r) => r.json())).toMatchObject({ code: "no-supervisor" });
    // A supervisor that does not answer may still have opened a lane: that 503 names no code.
    lanes.stageReply = () => Promise.reject(new Error("the supervisor has not started"));
    expect(await noLane(task)).toEqual({ status: 503, code: undefined });

    await server.base.send("POST", "/api/rpc/start_task", WEB, { id: task, reason: null, refs: [] });
    await server.base.send("POST", "/api/rpc/pause_task", WEB, { id: task });
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: "resume-attempt" } })).status).toBe(409);
    expect(lanes.staged).toEqual([task]);
  });

  test("discards the staged lane when another start wins the task", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const task = await plannedTask(server.base);
    lanes.stageReply = async (id, requestId) => {
      await server.base.send("POST", "/api/rpc/start_task", WEB, { id, reason: null, refs: ["lane:ap-other"] });
      return { outcome: "staged", laneKey: manualLaneKey(id, requestId) };
    };
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } })).status).toBe(409);
    expect(lanes.discarded).toEqual([manualLaneKey(task, REQUEST)]);

    const second = await plannedTask(server.base);
    lanes.discardReply = { outcome: "unconfirmed", detail: "the runner did not answer" };
    const reply = await server.fetch(`/api/tasks/${second}/manual-start`, { body: { requestId: REQUEST } });
    expect(await reply.json()).toEqual({ outcome: "unconfirmed", laneKey: manualLaneKey(second, REQUEST), detail: "the runner did not answer" });
  });
});

describe("lane terminal", () => {
  test("lets only the owner in: read-only devices, MCP tokens and remote callers are refused on every route", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const reader = (await signInDevice(server.base, { label: "Reader", scope: "read" })).body.token as string;
    const full = (await signInDevice(server.base, { label: "Laptop", scope: "full" })).body;
    const task = await plannedTask(server.base);

    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { token: reader, body: { requestId: REQUEST } })).status).toBe(403);
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { token: AGENT, body: { requestId: REQUEST } })).status).toBe(401);
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { remote: true, body: { requestId: REQUEST } })).status).toBe(403);
    const key = await started(server, task);
    for (const token of [reader, AGENT]) {
      expect((await server.fetch(`/api/lanes/${key}/terminal`, { token, body: { cols: 80, rows: 24 } })).status).toBeOneOf([401, 403]);
      expect((await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET", token, headers: { "x-toodo-terminal-ticket": "t" } })).status).toBeOneOf([401, 403]);
      expect((await server.fetch(`/api/lanes/${key}/terminal/abc/actions`, { token, body: { type: "close" } })).status).toBeOneOf([401, 403]);
    }
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET", token: reader, headers: { "x-toodo-terminal-ticket": "t" } })).status).toBe(403);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { token: full.token, remote: true, body: { cols: 80, rows: 24 } })).status).toBe(403);
    expect(lanes.terminal).toEqual([]);

    // Device ids count from 1 in each fixture database, so the same id names the laptop signed in below.
    const allowed = await start(lanes.bridge, [String(full.device.id)]);
    await signInDevice(allowed.base, { label: "Reader", scope: "read" });
    const laptop = (await signInDevice(allowed.base, { label: "Laptop", scope: "full" })).body;
    expect(laptop.device.id).toBe(full.device.id);
    const allowedTask = await plannedTask(allowed.base);
    expect((await allowed.fetch(`/api/tasks/${allowedTask}/manual-start`, { remote: true, body: { requestId: REQUEST } })).status).toBe(403);
    const remoteKey = await started(allowed, allowedTask);
    expect((await allowed.fetch(`/api/lanes/${remoteKey}/terminal`, { token: laptop.token, remote: true, body: { cols: 80, rows: 24 } })).status).toBe(200);
  });

  test("refuses lanes no web start linked, and what the supervisor refuses, before attaching anything", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const key = await started(server, await plannedTask(server.base));

    expect((await server.fetch("/api/lanes/ap-2088-1/terminal", { body: { cols: 80, rows: 24 } })).status).toBe(404);
    expect((await server.fetch(`/api/lanes/${manualLaneKey(99, REQUEST)}/terminal`, { body: { cols: 80, rows: 24 } })).status).toBe(404);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { body: { cols: 1, rows: 24 } })).status).toBe(400);
    expect(lanes.terminal).toEqual([]);

    lanes.terminalReply = () => ({ ok: false, code: "not-eligible", detail: "not a web-manual lane" });
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { body: { cols: 80, rows: 24 } })).status).toBe(404);
    lanes.terminalReply = () => ({ ok: false, code: "unavailable", detail: "hc cannot be reached" });
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { body: { cols: 80, rows: 24 } })).status).toBe(503);
    expect(lanes.terminal.map((request) => request.op)).toEqual(["check", "check"]);
    expect((await (await start(null)).fetch(`/api/lanes/${key}/terminal`, { body: { cols: 80, rows: 24 } })).status).toBe(503);
  });

  test("attaches one writer with a single-use ticket, streams output, and forwards its actions", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const key = await started(server, await plannedTask(server.base));
    const laptop = (await signInDevice(server.base, { label: "Laptop", scope: "full" })).body.token as string;

    expect((await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET" })).status).toBe(400);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET", headers: { "x-toodo-terminal-ticket": "forged" } })).status).toBe(409);
    const opened = (await (await server.fetch(`/api/lanes/${key}/terminal`, { body: { cols: 80, rows: 24 } })).json()) as { id: string; ticket: string };
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { token: laptop, body: { cols: 80, rows: 24 } })).status).toBe(409);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET", token: laptop, headers: { "x-toodo-terminal-ticket": opened.ticket } })).status).toBe(409);

    const { id, next } = await attach(server, key);
    expect(lanes.terminal.at(-1)).toEqual({ op: "attach", lease: id, laneKey: key, gen: 3, cols: 80, rows: 24 });
    lanes.emit({ type: "data", lease: id, offset: 0, bytes: new TextEncoder().encode("$ ") });
    lanes.emit({ type: "data", lease: "someone-else", offset: 0, bytes: new Uint8Array([1]) });
    expect(await next()).toEqual({ type: "data", offset: 0, bytesB64: Buffer.from("$ ").toString("base64") });

    const act = (body: unknown, token = WEB) => server.fetch(`/api/lanes/${key}/terminal/${id}/actions`, { token, body });
    expect((await act({ type: "input", seq: 1, bytesB64: Buffer.from("ls\r").toString("base64") })).status).toBe(204);
    expect((await act({ type: "resize", seq: 2, cols: 100, rows: 30 })).status).toBe(204);
    expect((await act({ type: "credit", through: 2 })).status).toBe(204);
    expect((await act({ type: "credit", through: 3 })).status).toBe(400);
    expect((await act({ type: "input", seq: 3, bytesB64: Buffer.alloc(4097).toString("base64") })).status).toBe(413);
    expect((await act({ type: "input", seq: 3, bytesB64: "not base64!" })).status).toBe(400);
    expect((await act({ type: "input", seq: 3, bytesB64: "" }, laptop)).status).toBe(404);
    expect(lanes.terminal.slice(-3)).toEqual([
      { op: "input", lease: id, seq: 1, bytes: new TextEncoder().encode("ls\r") },
      { op: "resize", lease: id, seq: 2, cols: 100, rows: 30 },
      { op: "credit", lease: id, through: 2 },
    ]);
    lanes.terminalReply = () => ({ ok: false, code: "sequence", detail: "seq 9 after 2" });
    expect((await act({ type: "input", seq: 9, bytesB64: "" })).status).toBe(409);

    lanes.terminalReply = () => ({ ok: true });
    expect((await act({ type: "close" })).status).toBe(204);
    expect(await next()).toEqual({ type: "closed", reason: "closed" });
    expect(await next()).toBeNull();
    expect((await act({ type: "close" })).status).toBe(404);
  });

  test("ends the stream when the supervisor ends the lease, the task leaves the lane, or output overflows the credit", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const task = await plannedTask(server.base);
    const key = await started(server, task);

    const first = await attach(server, key);
    lanes.emit({ type: "end", lease: first.id, reason: "lost" });
    expect(await first.next()).toEqual({ type: "closed", reason: "lost" });

    const second = await attach(server, key);
    for (let offset = 0; offset <= 64 * 1024; offset += 16 * 1024) {
      lanes.emit({ type: "data", lease: second.id, offset, bytes: new Uint8Array(16 * 1024) });
    }
    let last: LaneTerminalEvent | null;
    do last = await second.next(); while (last?.type === "data");
    expect(last).toEqual({ type: "closed", reason: "overflow" });
    expect(lanes.terminal.at(-1)).toEqual({ op: "close", lease: second.id });

    const third = await attach(server, key);
    await server.base.send("POST", "/api/rpc/pause_task", WEB, { id: task });
    expect(await third.next()).toEqual({ type: "closed", reason: "lane" });
    expect(lanes.terminal.at(-1)).toEqual({ op: "close", lease: third.id });
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { body: { cols: 80, rows: 24 } })).status).toBe(404);
  });
});
