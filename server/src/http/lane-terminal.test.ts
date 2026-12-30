import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  CLIENT_HEADER,
  LANE_TERMINAL_WINDOW_BYTES,
  LANE_WATCH_SCROLL_MAX_LINES,
  type LaneEnd,
  type LaneEndCause,
  type LaneEnded,
  type LaneEndReply,
  type LaneMachinesReply,
  type LaneMachinesRequest,
  type LaneTerminalEvent,
  type LaneTerminalOutput,
  type LaneTerminalReply,
  type LaneTerminalRequest,
  type ManualLaneDiscardReply,
  type ManualLaneStageReply,
  type TaskLanesReply,
  type TaskLanesRequest,
} from "../../../src/lib/api.ts";
import { type TaskId, taskId } from "../domain/model.ts";
import { remoteClient } from "./auth.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { type LaneBridge } from "./lane-terminal.ts";
import { manualLaneKey } from "./manual-lane.ts";
import { createHandler } from "./server.ts";

const REQUEST = "req-0001-abcdef";

class FakeLanes {
  stageReply: (task: number, requestId: string) => Promise<ManualLaneStageReply> =
    async (task, requestId) => ({ outcome: "staged", laneKey: manualLaneKey(task, requestId) });
  discardReply: ManualLaneDiscardReply = { outcome: "closed" };
  /** The task the supervisor says ends with the next lane the owner ends. */
  endedTask: number | null = null;
  endReply: (end: LaneEnd) => Promise<LaneEndReply> = async ({ laneKey }) => {
    this.ended({ laneKey, task: this.endedTask }, "owner");
    return { outcome: "ended" };
  };
  terminalReply: (request: LaneTerminalRequest) => LaneTerminalReply = (request) => (request.op === "check" ? { ok: true, gen: 3 } : { ok: true });
  /** What the supervisor answers about a task's lanes, and what it was asked. */
  taskReply: () => Promise<TaskLanesReply> = async () => ({ outcome: "none" });
  readonly moved: TaskLanesRequest[] = [];
  readonly staged: number[] = [];
  /** The workspaces a lane without a task was asked for in. */
  readonly opened: number[] = [];
  openReply: (workspace: number) => ManualLaneStageReply = (workspace) => ({ outcome: "staged", laneKey: `ws-${workspace}-0123456789` });
  /** The machine each of `opened` was asked for on, `undefined` where Dori was to place it. */
  readonly picked: (string | undefined)[] = [];
  machinesReply: (request: LaneMachinesRequest) => Promise<LaneMachinesReply> = async ({ workspaces }) => ({
    ok: true, workspaces: workspaces.map(({ id }) => ({ workspace: id, machine: "local", machines: [{ label: "local", blocked: null }] })),
  });
  readonly discarded: string[] = [];
  readonly terminal: LaneTerminalRequest[] = [];
  readonly #listeners = new Set<(output: LaneTerminalOutput) => void>();
  readonly #ended = new Set<(ended: LaneEnded, cause: LaneEndCause) => void>();

  readonly bridge: LaneBridge = {
    stage: async (request) => {
      if ("workspace" in request) {
        this.opened.push(request.workspace);
        this.picked.push(request.machine);
        return this.openReply(request.workspace);
      }
      this.staged.push(request.task);
      return this.stageReply(request.task, request.requestId);
    },
    machines: (request) => this.machinesReply(request),
    discard: async (request) => {
      this.discarded.push(request.laneKey);
      return this.discardReply;
    },
    ofTask: (request) => {
      this.moved.push(request);
      return this.taskReply();
    },
    end: (request) => this.endReply(request),
    onEnded: (listener) => {
      this.#ended.add(listener);
      return () => this.#ended.delete(listener);
    },
    terminal: async (request) => {
      this.terminal.push(request);
      return this.terminalReply(request);
    },
    conversation: async () => ({ ok: false, code: "unsupported", error: "the lane's runner cannot read conversations" }),
    commands: async () => ({ ok: false, code: "unsupported", error: "the lane's runner cannot list commands" }),
    toolOutput: async () => ({ ok: false, code: "unavailable", error: "the terminal tests read no tool output" }),
    dir: async () => ({ ok: false, code: "unavailable", error: "the terminal tests read no folder" }),
    file: async () => ({ ok: false, code: "unavailable", error: "the terminal tests attach no file" }),
    send: async () => ({ ok: false, code: "unavailable", error: "the terminal tests send no message" }),
    answer: async () => ({ ok: false, code: "unavailable", error: "the terminal tests answer no prompt" }),
    onOutput: (listener) => {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    },
  };

  emit(output: LaneTerminalOutput): void {
    for (const listener of this.#listeners) listener(output);
  }

  ended(ended: LaneEnded, cause: LaneEndCause): void {
    for (const listener of this.#ended) listener(ended, cause);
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
async function start(lanes: LaneBridge | null): Promise<LaneServer> {
  const base = await startTestServer();
  servers.push(base);
  const handle = createHandler({
    services: base.services,
    webToken: WEB,
    mcpToken: AGENT,
    webDir: null,
    clientMetadata: async () => { throw new Error("no client metadata"); },
    ...(lanes === null ? {} : { lanes }),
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

async function watch(server: LaneServer, key: string, token = WEB, remote = false): Promise<{ id: string; next: () => Promise<LaneTerminalEvent | null> }> {
  const opened = await server.fetch(`/api/lanes/${key}/terminal/watch`, { token, remote, body: { cols: 80, rows: 24 } });
  expect(opened.status).toBe(200);
  const lease = (await opened.json()) as { id: string; ticket: string };
  const stream = await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET", token, remote, headers: { "x-toodo-terminal-ticket": lease.ticket } });
  expect(stream.status).toBe(200);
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
    const events = server.base.services.events.stream(null);
    events.ready();

    const response = await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST }, headers: { [CLIENT_HEADER]: "app-1" } });
    expect(events.ready().filter((event) => event.name === "tasks-changed").map((event) => JSON.parse(event.data))).toEqual([
      { workspaceId: null, client: "app-1" },
    ]);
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

  test("stages and starts a task whose workspace names no repository and no machine", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const task = await plannedTask(server.base, { repository: null, machine: null });

    const response = await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "started", laneKey: manualLaneKey(task, REQUEST) });
    expect(lanes.staged).toEqual([task]);
  });

  test("tells the web app when no lane can open, and opens one for a paused task", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const noLane = async (task: number): Promise<{ status: number; code: string | undefined }> => {
      const response = await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } });
      return { status: response.status, code: ((await response.json()) as { code: string }).code };
    };
    const unchanged = async (task: number) =>
      expect((await server.base.send("POST", "/api/rpc/get_task", WEB, { id: task })).body).toMatchObject({ status: "planned", refs: [] });

    const task = await plannedTask(server.base);
    expect(await (await start(null)).fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } }).then((r) => r.json())).toMatchObject({ code: "no-supervisor" });
    await unchanged(task);
    // A supervisor that does not answer may still have opened a lane: that 503 names no code.
    lanes.stageReply = () => Promise.reject(new Error("the supervisor has not started"));
    expect(await noLane(task)).toEqual({ status: 503, code: undefined });

    await server.base.send("POST", "/api/rpc/start_task", WEB, { id: task, reason: null, refs: [] });
    await server.fetch("/api/rpc/pause_task", { body: { id: task } });
    lanes.stageReply = async (id, requestId) => ({ outcome: "staged", laneKey: manualLaneKey(id, requestId) });
    const key = manualLaneKey(task, "resume-attempt");
    expect(await (await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: "resume-attempt" } })).json()).toMatchObject({ outcome: "started", laneKey: key });
    expect((await server.base.send("POST", "/api/rpc/get_task", WEB, { id: task })).body).toMatchObject({ status: "in_progress", refs: [`lane:${key}`] });
    expect(lanes.staged).toEqual([task, task]);
  });

  test("resumes a paused task in a new lane, keeping its other refs and dropping its old manual lane", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const task = await plannedTask(server.base);
    await server.base.send("POST", "/api/rpc/start_task", WEB, { id: task, reason: null, refs: ["note:9", `lane:wm-${task}-0123456789`] });
    await server.fetch("/api/rpc/pause_task", { body: { id: task } });

    const key = await started(server, task);
    expect(key).not.toBe(`wm-${task}-0123456789`);
    expect((await server.base.send("POST", "/api/rpc/get_task", WEB, { id: task })).body).toMatchObject({ status: "in_progress", refs: ["note:9", `lane:${key}`] });
  });

  test("leaves a paused task with an autopilot lane to that lane", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const task = await plannedTask(server.base);
    await server.base.send("POST", "/api/rpc/start_task", WEB, { id: task, reason: null, refs: ["lane:ap-9"] });
    await server.fetch("/api/rpc/pause_task", { body: { id: task } });

    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { body: { requestId: REQUEST } })).status).toBe(409);
    expect(lanes.staged).toEqual([]);
    expect((await server.base.send("POST", "/api/rpc/get_task", WEB, { id: task })).body).toMatchObject({ status: "planned", refs: ["lane:ap-9"] });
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

describe("a lane without a task", () => {
  const workspace = async (server: TestServer): Promise<number> =>
    ((await server.send("POST", "/api/rpc/create_workspace", WEB, { workspace: { name: "notes", description: null, repository: null, machine: null } })).body as { id: number }).id;

  test("opens in a workspace, takes a writer with no task linked, and leaves no task behind", async () => {
    const lanes = new FakeLanes(), server = await start(lanes.bridge);
    const id = await workspace(server.base), key = `ws-${id}-0123456789`;
    const response = await server.fetch(`/api/workspaces/${id}/lanes`, { body: { requestId: REQUEST } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "started", laneKey: key });
    expect([lanes.opened, lanes.staged]).toEqual([[id], []]);
    const writer = await attach(server, key);
    // A change of any task checks the open writers again (`LaneRoutes`).
    await plannedTask(server.base);
    lanes.emit({ type: "data", lease: writer.id, offset: 0, bytes: new Uint8Array([65]) });
    expect(await writer.next()).toEqual({ type: "data", offset: 0, bytesB64: "QQ==" });
    expect((await server.base.send("POST", "/api/rpc/list_tasks", WEB, { filter: { workspaceId: id } })).body).toEqual([]);
  });

  test("opens on the machine picked, after telling where each open workspace's lane goes", async () => {
    const lanes = new FakeLanes(), server = await start(lanes.bridge);
    const id = await workspace(server.base), archived = await workspace(server.base);
    await server.base.send("POST", "/api/rpc/delete_workspace", WEB, { id: archived });
    const tell = () => server.fetch("/api/lane-machines", { method: "GET" });
    const told = await tell();
    expect([told.status, await told.json()]).toEqual([200, [{ workspace: id, machine: "local", machines: [{ label: "local", blocked: null }] }]]);
    const open = async (machine?: unknown) => (await server.fetch(`/api/workspaces/${id}/lanes`, { body: { requestId: REQUEST, machine } })).status;
    expect([await open("mac-mini"), await open(), await open("--machine x"), await open(7)]).toEqual([200, 200, 400, 400]);
    expect(lanes.picked).toEqual(["mac-mini", undefined]);
    lanes.machinesReply = async () => ({ ok: false, error: "the hub is unreadable" });
    expect((await tell()).status).toBe(502);
    lanes.machinesReply = () => Promise.reject(new Error("the supervisor is idle"));
    expect((await tell()).status).toBe(503);
  });

  test("says why it did not open, and opens for its owner alone in a workspace that is there", async () => {
    const lanes = new FakeLanes(), server = await start(lanes.bridge);
    const id = await workspace(server.base);
    const open = (body: unknown = { requestId: REQUEST }, at = id, remote = false) => server.fetch(`/api/workspaces/${at}/lanes`, { body, remote });
    lanes.openReply = () => ({ outcome: "failed", cause: "install", detail: "npm ci failed" });
    const failed = await open();
    expect([failed.status, await failed.json()]).toEqual([502, { code: "install-failed", message: "Toodo API: npm ci failed" }]);
    lanes.openReply = () => ({ outcome: "failed", detail: "no sandbox" });
    expect(await (await open()).json()).toEqual({ message: "Toodo API: no sandbox" });
    lanes.openReply = () => ({ outcome: "held", detail: "no runner has room" });
    expect(await (await open()).json()).toEqual({ outcome: "held", detail: "no runner has room" });
    const asked = lanes.opened.length;
    expect((await open({ requestId: "short" })).status).toBe(400);
    expect((await open(undefined, 999)).status).toBe(404);
    expect((await open(undefined, id, true)).status).toBe(403);
    await server.base.send("POST", "/api/rpc/delete_workspace", WEB, { id });
    expect((await open()).status).toBeGreaterThanOrEqual(404);
    expect(lanes.opened).toHaveLength(asked);
    const alone = await (await start(null)).fetch(`/api/workspaces/${id}/lanes`, { body: { requestId: REQUEST } });
    expect([alone.status, await alone.json()]).toEqual([503, expect.objectContaining({ code: "no-supervisor" })]);
  });
});

describe("lane end", () => {
  const taskOf = async (server: LaneServer, id: number) => (await server.base.send("POST", "/api/rpc/get_task", WEB, { id })).body;
  /** Links task `id` to autopilot lane `key`, flagged for autopilot, as an executor's launch does. */
  const launched = async (server: LaneServer, id: number, key: string) => {
    const { storage } = server.base.services;
    storage.startTask(taskId(id), null, [`lane:${key}`]);
    storage.updateTask({ ...storage.getTask(taskId(id))!, autopilotAt: 1 });
  };

  test("the owner's end closes the lane's streams as ended and pauses its task, retaining its ref", async () => {
    const lanes = new FakeLanes(), server = await start(lanes.bridge);
    const task = await plannedTask(server.base), key = await started(server, task);
    lanes.endedTask = task;
    const writer = await attach(server, key), viewer = await watch(server, key);
    expect((await server.fetch(`/api/lanes/${key}/end`, { remote: true })).status).toBe(403);
    const response = await server.fetch(`/api/lanes/${key}/end`, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "ended" });
    expect(await writer.next()).toEqual({ type: "closed", reason: "ended" });
    expect(await viewer.next()).toEqual({ type: "closed", reason: "ended" });
    expect(await taskOf(server, task)).toMatchObject({ status: "planned", refs: [`lane:${key}`] });
  });

  test("a read-only device ends no lane", async () => {
    const lanes = new FakeLanes(), server = await start(lanes.bridge);
    const token = (await signInDevice(server.base, { label: "Reader", scope: "read" })).body.token as string;
    lanes.endReply = async () => { throw new Error("asked"); };
    expect((await server.fetch("/api/lanes/ap-1-1/end", { token })).status).toBe(403);
  });

  test("the owner's end takes an autopilot lane's task off autopilot, in progress, in review, paused, or on a wait", async () => {
    const lanes = new FakeLanes(), server = await start(lanes.bridge), { storage } = server.base.services;
    const states: Record<string, (id: TaskId) => void> = {
      working: () => {},
      review: (id) => storage.setTaskStatus(id, "in_review"),
      paused: (id) => storage.pauseTask(id, null),
      waiting: (id) => storage.waitTask(id, storage.now() + 3600, null),
    };
    for (const [name, enter] of Object.entries(states)) {
      const task = await plannedTask(server.base), key = `ap-${task}-1`;
      await launched(server, task, key);
      enter(taskId(task));
      lanes.endedTask = task;
      expect((await server.fetch(`/api/lanes/${key}/end`, {})).status).toBe(200);
      expect({ name, task: await taskOf(server, task) }).toMatchObject({ name, task: { status: "planned", autopilot: false, wait: null, refs: [`lane:${key}`] } });
    }
  });

  test("an end leaves alone a done task, one linked to another lane, and all tasks when the lane names none", async () => {
    const lanes = new FakeLanes(), server = await start(lanes.bridge), { storage } = server.base.services;
    const done = await plannedTask(server.base), other = await plannedTask(server.base);
    await launched(server, done, "ap-1-1");
    storage.completeTask(taskId(done), null, storage.getTask(taskId(done))!.refs);
    await launched(server, other, "ap-2-2");
    for (const [key, task] of [["ap-1-1", done], ["ap-2-1", other], ["ap-2-2", null]] as const) {
      lanes.endedTask = task;
      expect((await server.fetch(`/api/lanes/${key}/end`, {})).status).toBe(200);
    }
    expect(await taskOf(server, done)).toMatchObject({ status: "done", autopilot: true });
    expect(await taskOf(server, other)).toMatchObject({ status: "in_progress", autopilot: true });
  });

  test("an exit notification pauses the linked task without an end request or terminal", async () => {
    const lanes = new FakeLanes(), server = await start(lanes.bridge);
    const task = await plannedTask(server.base), key = await started(server, task);
    lanes.ended({ task, laneKey: key }, "exited");
    expect(await taskOf(server, task)).toMatchObject({ status: "planned", refs: [`lane:${key}`] });
  });
});

describe("pause and resume of a task with a lane", () => {
  const rpc = async (server: LaneServer, command: string, args: unknown) => {
    const response = await server.fetch(`/api/rpc/${command}`, { body: args });
    return { status: response.status, body: (await response.json()) as { code?: string; status?: string; milestones?: { pauseCount: number } } };
  };
  /** A server with a task in progress in lane `ap-1-1`. */
  const working = async (lanes: FakeLanes | null) => {
    const server = await start(lanes?.bridge ?? null), task = await plannedTask(server.base);
    server.base.services.storage.startTask(taskId(task), null, ["lane:ap-1-1"]);
    return { server, task, status: () => server.base.services.storage.getTask(taskId(task))!.status };
  };

  test("a task pauses once, after its lane stopped", async () => {
    const lanes = new FakeLanes(), { server, task, status } = await working(lanes);
    lanes.taskReply = async () => {
      expect(status()).toBe("in_progress");
      return { outcome: "done" };
    };
    expect(await rpc(server, "pause_task", { id: task })).toMatchObject({ status: 200, body: { status: "planned", milestones: { pauseCount: 1 } } });
    expect(lanes.moved).toEqual([{ op: "pause", task }]);
  });

  test.each([
    ["laneUnreachable", async () => ({ outcome: "failed", cause: "unreachable", laneKey: "ap-1-1", detail: "disconnected" })],
    ["laneNotPaused", async () => ({ outcome: "failed", cause: "unconfirmed", laneKey: "ap-1-1", detail: "no answer" })],
    ["laneFinished", async () => ({ outcome: "finished", laneKey: "ap-1-1" })],
    ["laneUnavailable", () => Promise.reject(new Error("the supervisor is restarting"))],
  ] satisfies [string, () => Promise<TaskLanesReply>][])("a lane that did not stop leaves its task in progress and says why (%s), and a retry pauses it", async (code, reply) => {
    const lanes = new FakeLanes(), { server, task, status } = await working(lanes);
    lanes.taskReply = reply;
    expect((await rpc(server, "pause_task", { id: task })).body).toMatchObject({ code });
    expect(status()).toBe("in_progress");
    lanes.taskReply = async () => ({ outcome: "done" });
    expect((await rpc(server, "pause_task", { id: task })).body).toMatchObject({ status: "planned" });
  });

  test("without a supervisor only a task that names a lane cannot pause", async () => {
    const { server, task, status } = await working(null);
    expect((await rpc(server, "pause_task", { id: task })).body).toMatchObject({ code: "laneUnavailable" });
    expect(status()).toBe("in_progress");
    const alone = await plannedTask(server.base);
    server.base.services.storage.startTask(taskId(alone), null, []);
    expect((await rpc(server, "pause_task", { id: alone })).body).toMatchObject({ status: "planned" });
  });

  test("a paused task is in progress again only once its lane goes on; a first start asks for no lane", async () => {
    const lanes = new FakeLanes(), { server, task, status } = await working(lanes);
    server.base.services.storage.pauseTask(taskId(task), null);
    const resume = () => rpc(server, "start_task", { id: task, reason: null, refs: null });
    lanes.taskReply = async () => ({ outcome: "failed", cause: "unconfirmed", laneKey: "ap-1-1", detail: "held" });
    expect((await resume()).body).toMatchObject({ code: "laneNotResumed" });
    expect(status()).toBe("planned");
    // The supervisor records the resume of a lane that went on.
    lanes.taskReply = async () => {
      server.base.services.storage.startTask(taskId(task), "Lane ap-1-1 resumed", []);
      return { outcome: "done" };
    };
    expect((await resume()).body).toMatchObject({ status: "in_progress" });
    expect(lanes.moved).toEqual([{ op: "resume", task }, { op: "resume", task }]);
    const fresh = await plannedTask(server.base);
    expect((await rpc(server, "start_task", { id: fresh, reason: null, refs: null })).body).toMatchObject({ status: "in_progress" });
    expect(lanes.moved).toHaveLength(2);
  });
});

describe("lane terminal", () => {
  test("lets only the owner in: read-only devices, MCP tokens and the shared token off this machine are refused; a full device is not", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const reader = (await signInDevice(server.base, { label: "Reader", scope: "read" })).body.token as string;
    const full = (await signInDevice(server.base, { label: "Laptop", scope: "full" })).body;
    const task = await plannedTask(server.base);

    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { token: reader, body: { requestId: REQUEST } })).status).toBe(403);
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { token: AGENT, body: { requestId: REQUEST } })).status).toBe(401);
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { token: reader, remote: true, body: { requestId: REQUEST } })).status).toBe(403);
    expect((await server.fetch(`/api/tasks/${task}/manual-start`, { remote: true, body: { requestId: REQUEST } })).status).toBe(403);
    const key = await started(server, task);
    for (const token of [reader, AGENT]) {
      expect((await server.fetch(`/api/lanes/${key}/terminal`, { token, body: { cols: 80, rows: 24 } })).status).toBeOneOf([401, 403]);
      expect((await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET", token, headers: { "x-toodo-terminal-ticket": "t" } })).status).toBeOneOf([401, 403]);
      expect((await server.fetch(`/api/lanes/${key}/terminal/abc/actions`, { token, body: { type: "close" } })).status).toBeOneOf([401, 403]);
    }
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { method: "GET", token: reader, headers: { "x-toodo-terminal-ticket": "t" } })).status).toBe(403);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { token: reader, remote: true, body: { cols: 80, rows: 24 } })).status).toBe(403);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { remote: true, body: { cols: 80, rows: 24 } })).status).toBe(403);
    expect(lanes.terminal).toEqual([]);

    // An active full device needs no allowlist: it starts and controls a lane over the relayed port.
    const remoteTask = await plannedTask(server.base);
    const remoteStart = await server.fetch(`/api/tasks/${remoteTask}/manual-start`, { token: full.token, remote: true, body: { requestId: REQUEST } });
    expect(remoteStart.status).toBe(200);
    const remoteKey = ((await remoteStart.json()) as { laneKey: string }).laneKey;
    expect((await server.base.send("POST", "/api/rpc/get_task", WEB, { id: remoteTask })).body).toMatchObject({ status: "in_progress", refs: [`lane:${remoteKey}`] });
    expect((await server.fetch(`/api/lanes/${remoteKey}/terminal`, { token: full.token, remote: true, body: { cols: 80, rows: 24 } })).status).toBe(200);

    // A revoked or an expired full device is refused with 401, relayed or not.
    const revoked = (await signInDevice(server.base, { label: "Revoked", scope: "full" })).body;
    const expired = (await signInDevice(server.base, { label: "Expired", scope: "full" })).body;
    expect((await server.base.send("POST", `/api/devices/${revoked.device.id}/revoke`, WEB, {})).status).toBeLessThan(300);
    const refuse = async (token: string) => (await server.fetch(`/api/tasks/${task}/manual-start`, { token, remote: true, body: { requestId: REQUEST } })).status;
    expect(await refuse(revoked.token)).toBe(401);
    const at = (time: number) => {
      server.base.services.storage.setClock(() => time);
      server.base.services.reader.setClock(() => time);
    };
    at(expired.device.expiresAt);
    expect(await refuse(expired.token)).toBe(401);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { token: expired.token, body: { cols: 80, rows: 24 } })).status).toBe(401);
  });

  test("refuses manual lanes no web start linked, and what the supervisor refuses, before attaching anything", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const key = await started(server, await plannedTask(server.base));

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
    expect((await act({ type: "scroll", lines: -3 })).status).toBe(403);
    expect(lanes.terminal.at(-1)).toEqual({ op: "credit", lease: id, through: 2 });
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
    for (let offset = 0; offset <= LANE_TERMINAL_WINDOW_BYTES; offset += 16 * 1024) {
      lanes.emit({ type: "data", lease: second.id, offset, bytes: new Uint8Array(16 * 1024) });
    }
    let last: LaneTerminalEvent | null;
    do last = await second.next(); while (last?.type === "data");
    expect(last).toEqual({ type: "closed", reason: "overflow" });
    expect(lanes.terminal.at(-1)).toEqual({ op: "close", lease: second.id });

    const third = await attach(server, key);
    await server.fetch("/api/rpc/pause_task", { body: { id: task } });
    expect(await third.next()).toEqual({ type: "closed", reason: "lane" });
    expect(lanes.terminal.at(-1)).toEqual({ op: "close", lease: third.id });
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { body: { cols: 80, rows: 24 } })).status).toBe(404);
  });
});

describe("lane terminal takeover", () => {
  test("lets the owner take over an autopilot lane's terminal, leaving whether it can be taken over to the supervisor", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const key = "ap-2088-1";

    // A manual lane's key still needs its linked task; any other key goes to the supervisor.
    expect((await server.fetch(`/api/lanes/${manualLaneKey(99, REQUEST)}/terminal`, { body: { cols: 80, rows: 24 } })).status).toBe(404);
    expect(lanes.terminal).toEqual([]);
    const { id, next } = await attach(server, key);
    expect(lanes.terminal).toEqual([
      { op: "check", laneKey: key },
      { op: "attach", lease: id, laneKey: key, gen: 3, cols: 80, rows: 24 },
    ]);

    const act = (body: unknown) => server.fetch(`/api/lanes/${key}/terminal/${id}/actions`, { body });
    expect((await act({ type: "input", seq: 1, bytesB64: Buffer.from("ls\r").toString("base64") })).status).toBe(204);
    expect((await act({ type: "resize", seq: 2, cols: 100, rows: 30 })).status).toBe(204);
    expect(lanes.terminal.slice(2)).toEqual([
      { op: "input", lease: id, seq: 1, bytes: new TextEncoder().encode("ls\r") },
      { op: "resize", lease: id, seq: 2, cols: 100, rows: 30 },
    ]);

    // One writer at a time, on an autopilot lane too.
    const laptop = (await signInDevice(server.base, { label: "Laptop", scope: "full" })).body.token as string;
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { token: laptop, body: { cols: 80, rows: 24 } })).status).toBe(409);

    lanes.terminalReply = () => ({ ok: false, code: "not-eligible", detail: "a review lane" });
    expect((await server.fetch("/api/lanes/ap-2088-2/terminal", { body: { cols: 80, rows: 24 } })).status).toBe(404);
    lanes.terminalReply = () => ({ ok: true });
    expect((await act({ type: "close" })).status).toBe(204);
    expect(await next()).toEqual({ type: "closed", reason: "closed" });
  });

  test("refuses a read-only device and the shared token off this machine as an autopilot lane's writer", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const reader = (await signInDevice(server.base, { label: "Reader", scope: "read" })).body.token as string;
    const key = "ap-2088-1";

    expect((await server.fetch(`/api/lanes/${key}/terminal`, { token: reader, body: { cols: 80, rows: 24 } })).status).toBe(403);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { token: reader, remote: true, body: { cols: 80, rows: 24 } })).status).toBe(403);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { remote: true, body: { cols: 80, rows: 24 } })).status).toBe(403);
    expect(lanes.terminal).toEqual([]);

    // The owner's writer stays the owner's: the read-only device neither types into it nor closes it.
    const writer = await attach(server, key);
    for (const body of [{ type: "input", seq: 1, bytesB64: "" }, { type: "close" }]) {
      expect((await server.fetch(`/api/lanes/${key}/terminal/${writer.id}/actions`, { token: reader, body })).status).toBe(403);
    }
    // It may still watch the lane, typing nothing.
    const watched = await watch(server, key, reader);
    expect((await server.fetch(`/api/lanes/${key}/terminal/${watched.id}/actions`, { token: reader, body: { type: "input", seq: 1, bytesB64: "" } })).status).toBe(403);
    expect(lanes.terminal.map((request) => request.op)).toEqual(["check", "attach", "watch"]);
  });

  test("keeps an autopilot lane's writer through the task changes that end a manual lane's", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const task = await plannedTask(server.base);
    const manual = await attach(server, await started(server, task));
    const takeover = await attach(server, "ap-2088-1");

    await server.fetch("/api/rpc/pause_task", { body: { id: task } });
    expect(await manual.next()).toEqual({ type: "closed", reason: "lane" });
    lanes.emit({ type: "data", lease: takeover.id, offset: 0, bytes: new TextEncoder().encode("$ ") });
    expect(await takeover.next()).toEqual({ type: "data", offset: 0, bytesB64: Buffer.from("$ ").toString("base64") });
    expect((await server.fetch(`/api/lanes/ap-2088-1/terminal/${takeover.id}/actions`, { body: { type: "input", seq: 1, bytesB64: "" } })).status).toBe(204);
    expect(lanes.terminal.filter((request) => request.op === "close")).toEqual([{ op: "close", lease: manual.id }]);
  });
});

describe("lane terminal watch", () => {
  test("lets read-only and relayed callers watch, but not write, and refuses a revoked device", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const reader = (await signInDevice(server.base, { label: "Reader", scope: "read" })).body as { token: string; device: { id: number } };
    const key = await started(server, await plannedTask(server.base));

    const watched = await watch(server, key, reader.token);
    expect((await server.fetch(`/api/lanes/${key}/terminal/${watched.id}/actions`, { token: reader.token, body: { type: "close" } })).status).toBe(204);
    expect(await watched.next()).toEqual({ type: "closed", reason: "closed" });
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { token: reader.token, body: { cols: 80, rows: 24 } })).status).toBe(403);

    await watch(server, key, reader.token, true);
    await watch(server, key, WEB, true);
    expect((await server.fetch(`/api/lanes/${key}/terminal`, { remote: true, body: { cols: 80, rows: 24 } })).status).toBe(403);

    expect((await server.base.send("POST", `/api/devices/${reader.device.id}/revoke`, WEB, {})).status).toBeLessThan(300);
    expect((await server.fetch(`/api/lanes/${key}/terminal/watch`, { token: reader.token, body: { cols: 80, rows: 24 } })).status).toBe(401);
    expect((await server.fetch(`/api/lanes/${key}/terminal/watch`, { token: AGENT, body: { cols: 80, rows: 24 } })).status).toBe(401);
    expect((await server.fetch(`/api/lanes/${key}/terminal/watch`, { body: { cols: 1, rows: 24 } })).status).toBe(400);
  });

  test("watches any lane key through the bridge's watch op, refusals included", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);

    const { id } = await watch(server, "ap-2088-1");
    expect(lanes.terminal).toEqual([{ op: "watch", lease: id, laneKey: "ap-2088-1", cols: 80, rows: 24 }]);

    lanes.terminalReply = () => ({ ok: false, code: "not-eligible", detail: "no hc pane" });
    const opened = (await (await server.fetch("/api/lanes/ap-2088-2/terminal/watch", { body: { cols: 80, rows: 24 } })).json()) as { ticket: string };
    expect((await server.fetch("/api/lanes/ap-2088-2/terminal", { method: "GET", headers: { "x-toodo-terminal-ticket": opened.ticket } })).status).toBe(404);
    expect((await (await start(null)).fetch("/api/lanes/ap-2088-1/terminal/watch", { body: { cols: 80, rows: 24 } })).status).toBe(503);
  });

  test("streams size and data, takes resize, credit and close, but refuses input", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const { id, next } = await watch(server, "ap-2088-1");

    lanes.emit({ type: "size", lease: id, cols: 120, rows: 40 });
    lanes.emit({ type: "data", lease: id, offset: 0, bytes: new TextEncoder().encode("$ ") });
    expect(await next()).toEqual({ type: "size", cols: 120, rows: 40 });
    expect(await next()).toEqual({ type: "data", offset: 0, bytesB64: Buffer.from("$ ").toString("base64") });

    const act = (body: unknown) => server.fetch(`/api/lanes/ap-2088-1/terminal/${id}/actions`, { body });
    expect((await act({ type: "input", seq: 1, bytesB64: Buffer.from("ls\r").toString("base64") })).status).toBe(403);
    expect((await act({ type: "resize", seq: 1, cols: 100, rows: 30 })).status).toBe(204);
    expect((await act({ type: "credit", through: 2 })).status).toBe(204);
    expect(lanes.terminal.slice(1)).toEqual([{ op: "resize", lease: id, seq: 1, cols: 100, rows: 30 }, { op: "credit", lease: id, through: 2 }]);
    expect((await act({ type: "close" })).status).toBe(204);
    expect(await next()).toEqual({ type: "closed", reason: "closed" });
  });

  test("forwards a scroll of a watch lease, to read-only devices too, and refuses a bad one", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const reader = (await signInDevice(server.base, { label: "Reader", scope: "read" })).body as { token: string };
    const { id } = await watch(server, "ap-2088-1");
    const viewer = await watch(server, "ap-2088-1", reader.token);

    const act = (body: unknown) => server.fetch(`/api/lanes/ap-2088-1/terminal/${id}/actions`, { body });
    expect((await act({ type: "scroll", lines: -5 })).status).toBe(204);
    expect((await act({ type: "scroll", lines: LANE_WATCH_SCROLL_MAX_LINES })).status).toBe(204);
    expect((await server.fetch(`/api/lanes/ap-2088-1/terminal/${viewer.id}/actions`, { token: reader.token, body: { type: "scroll", lines: 1 } })).status).toBe(204);
    expect(lanes.terminal.slice(2)).toEqual([
      { op: "scroll", lease: id, lines: -5 },
      { op: "scroll", lease: id, lines: LANE_WATCH_SCROLL_MAX_LINES },
      { op: "scroll", lease: viewer.id, lines: 1 },
    ]);

    const sent = lanes.terminal.length;
    for (const lines of [0, LANE_WATCH_SCROLL_MAX_LINES + 1, -LANE_WATCH_SCROLL_MAX_LINES - 1, 1.5, "3", null]) {
      expect((await act({ type: "scroll", lines })).status).toBe(400);
    }
    expect((await act({ type: "scroll" })).status).toBe(400);
    expect((await act({ type: "input", seq: 1, bytesB64: "" })).status).toBe(403);
    expect((await act({ type: "resize", seq: 1, cols: 0, rows: 30 })).status).toBe(400);
    expect(lanes.terminal).toHaveLength(sent);

    lanes.terminalReply = () => ({ ok: false, code: "not-eligible", detail: "the screen is not the alternate one" });
    expect((await act({ type: "scroll", lines: -1 })).status).toBe(404);
  });

  test("counts a credit before the output it frees, which may come ahead of the supervisor's reply", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const { id, next } = await watch(server, "ap-2088-1");
    const chunk = 16 * 1024;
    for (let offset = 0; offset < LANE_TERMINAL_WINDOW_BYTES; offset += chunk) lanes.emit({ type: "data", lease: id, offset, bytes: new Uint8Array(chunk) });
    for (let offset = 0; offset < LANE_TERMINAL_WINDOW_BYTES; offset += chunk) expect(await next()).toMatchObject({ type: "data", offset });

    // The supervisor sends the queued output the credit frees before it answers the credit, as its pump does.
    lanes.terminalReply = (request) => {
      if (request.op === "credit") lanes.emit({ type: "data", lease: id, offset: LANE_TERMINAL_WINDOW_BYTES, bytes: new Uint8Array(chunk) });
      return { ok: true };
    };
    expect((await server.fetch(`/api/lanes/ap-2088-1/terminal/${id}/actions`, { body: { type: "credit", through: chunk } })).status).toBe(204);
    expect(await next()).toMatchObject({ type: "data", offset: LANE_TERMINAL_WINDOW_BYTES });
  });

  test("never blocks the lane's writer, nor is blocked by it", async () => {
    const lanes = new FakeLanes();
    const server = await start(lanes.bridge);
    const key = await started(server, await plannedTask(server.base));

    const watcher = await watch(server, key);
    const writer = await attach(server, key);
    const second = await watch(server, key);
    lanes.emit({ type: "data", lease: watcher.id, offset: 0, bytes: new Uint8Array([1]) });
    expect(await watcher.next()).toEqual({ type: "data", offset: 0, bytesB64: "AQ==" });
    expect(lanes.terminal.map((request) => request.op)).toEqual(["watch", "check", "attach", "watch"]);
    expect([writer.id, second.id]).not.toContain(watcher.id);
    // Even the ignored resize goes to the supervisor, which owns writer arbitration and the lease sequence.
    const resize = (seq: number) => server.fetch(`/api/lanes/${key}/terminal/${watcher.id}/actions`, { body: { type: "resize", seq, cols: 110, rows: 30 } });
    expect((await resize(1)).status).toBe(204);
    expect((await server.fetch(`/api/lanes/${key}/terminal/${writer.id}/actions`, { body: { type: "close" } })).status).toBe(204);
    expect((await resize(2)).status).toBe(204);
    expect(lanes.terminal.slice(-3)).toEqual([
      { op: "resize", lease: watcher.id, seq: 1, cols: 110, rows: 30 }, { op: "close", lease: writer.id },
      { op: "resize", lease: watcher.id, seq: 2, cols: 110, rows: 30 },
    ]);
  });
});

describe("lane terminal reply shapes", () => {
  test("a text refusal is the message plus a newline, as plain text that is never cached", async () => {
    const server = await start(new FakeLanes().bridge);
    const response = await server.fetch(`/api/lanes/${manualLaneKey(99, REQUEST)}/terminal`, { body: { cols: 80, rows: 24 } });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Toodo API: no task in progress was started from the web app in this lane.\n");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("a forged ticket is refused with a 409 text reply of the same shape", async () => {
    const server = await start(new FakeLanes().bridge);
    const response = await server.fetch("/api/lanes/ap-2088-1/terminal", { method: "GET", headers: { "x-toodo-terminal-ticket": "forged" } });
    expect(response.status).toBe(409);
    expect(await response.text()).toBe("Toodo API: the ticket is unknown, used, expired, or not this lane's; take control again.\n");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("a server failure is a JSON message, a reservation a JSON lease, both never cached", async () => {
    const failed = await (await start(null)).fetch("/api/lanes/ap-2088-1/terminal/watch", { body: { cols: 80, rows: 24 } });
    expect(failed.status).toBe(503);
    expect(failed.headers.get("content-type")).toBe("application/json");
    expect(failed.headers.get("cache-control")).toBe("no-store");
    expect(await failed.json()).toEqual({ message: "Toodo API: the Dori supervisor does not run in this server or cannot answer now; retry once it runs." });

    const server = await start(new FakeLanes().bridge);
    const reserved = await server.fetch("/api/lanes/ap-2088-1/terminal/watch", { body: { cols: 80, rows: 24 } });
    expect(reserved.status).toBe(200);
    expect(reserved.headers.get("content-type")).toBe("application/json");
    expect(reserved.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys((await reserved.json()) as object).sort()).toEqual(["expiresAt", "id", "ticket"]);
  });
});
