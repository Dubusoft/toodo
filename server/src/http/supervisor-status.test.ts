import { afterEach, describe, expect, test } from "bun:test";

import type { ChatActivity } from "../../../src/lib/api.ts";
import type { SupervisorStatusSnapshot } from "../../../src/lib/supervisor-status.ts";
import { isLoopback } from "../surface/auth.ts";
import { AGENT, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { createHandler } from "./server.ts";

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

const snapshot = (at: number): SupervisorStatusSnapshot => ({
  at,
  status: ["Dori status · 10-21 09:53 KST"],
  quota: { text: "Claude default: 5h 12%", fetchedAt: at - 40_000 },
  lanes: [{ key: "ap-1-1", task: 1, machine: "local", model: null, ageMin: 3, progress: null, screen: { text: "$ bun test" } }],
});

async function events(response: Response, count: number): Promise<{ event: string; data: string }[]> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const found: { event: string; data: string }[] = [];
  let buffer = "";
  while (found.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const event = /^event: (.*)$/m.exec(block)?.[1];
      if (event !== undefined) found.push({ event, data: /^data: (.*)$/m.exec(block)?.[1] ?? "" });
    }
  }
  await reader.cancel();
  return found;
}

/** The handler of `server` in public mode, called with any peer, so a request may come from another machine. */
function publicHandler(server: TestServer): ReturnType<typeof createHandler> {
  return createHandler({
    services: server.services,
    webToken: WEB,
    mcpToken: AGENT,
    webDir: null,
    clientMetadata: async () => { throw new Error("none"); },
    signIn: { webTokenFile: "/nonexistent/web-token", passwordFile: "/nonexistent/web-password", passwordOverPrivateHttp: true, origin: () => "http://127.0.0.1:0", setupCode: "unused" },
  });
}

/** Sends a `PUT` of `body` with the MCP token from `peer` to a handler of `publicHandler`. */
function putFrom(handle: ReturnType<typeof createHandler>, path: string, peer: string, body: unknown) {
  return handle(
    new Request(`http://toodo.example${path}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${AGENT}`, host: "toodo.example" },
      body: JSON.stringify(body),
    }),
    { peer, local: isLoopback(peer), secure: isLoopback(peer), privateNetwork: false, relayed: false, keepOpen: () => {} },
  );
}

describe("supervisor status", () => {
  test("quiet navigation receives a working lane's activity and malformed lines are refused", async () => {
    const server = await start();
    const push = (activity: unknown, status = "working") => server.send("PUT", "/mcp/supervisor-status", AGENT, {
      ...snapshot(1), lanes: [{ ...snapshot(1).lanes[0], status, activity }],
    });
    const item = { doing: "writing", text: "Checks passed.", step: "Review changes", at: 5 };
    expect((await push(item)).status).toBe(200);
    const quiet = await server.fetch("GET", "/api/supervisor/status?watch=0", { token: WEB });
    expect((await events(quiet, 1)).map(({ data }) => JSON.parse(data).lanes[0].activity)).toEqual([item]);
    expect((await push(item, "paused")).status).toBe(400);
    for (const bad of [{ doing: 1 }, { at: undefined }, { step: "two\nlines" }, { text: "x".repeat(161) }]) {
      expect((await push({ ...item, ...bad })).status).toBe(400);
    }
  });

  test("only the MCP token may push, and only a snapshot", async () => {
    const server = await start();
    const push = (token: string | undefined, body: unknown) =>
      server.fetch("PUT", "/mcp/supervisor-status", { token, body: JSON.stringify(body) });
    expect((await push(undefined, snapshot(1))).status).toBe(401);
    expect((await push(WEB, snapshot(1))).status).toBe(401);
    expect((await push("nope", snapshot(1))).status).toBe(401);
    expect((await push(AGENT, { at: 1 })).status).toBe(400);
    expect((await server.fetch("PUT", "/mcp/supervisor-status", { token: AGENT, body: "{" })).status).toBe(400);
    expect((await server.fetch("POST", "/mcp/supervisor-status", { token: AGENT })).status).toBe(405);
    const styled = (value: unknown) => ({ ...snapshot(1), lanes: [{ ...snapshot(1).lanes[0], screen: { text: "x", styled: value } }] });
    expect((await push(AGENT, styled(7))).status).toBe(400);
    expect((await push(AGENT, styled("\x1b[31mx"))).status).toBe(200);
    const accepted = await push(AGENT, snapshot(1));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ watchers: 0 });
  });

  test("a push from another machine is refused even with the MCP token in public mode", async () => {
    const server = await start({ publicUrl: "https://toodo.example" });
    const handle = publicHandler(server);
    const request = (peer: string) => putFrom(handle, "/mcp/supervisor-status", peer, snapshot(1));
    const remote = await request("203.0.113.9");
    expect(remote.status).toBe(409);
    expect(await remote.text()).toContain("the supervisor status is local-only");
    expect((await request("127.0.0.1")).status).toBe(200);
  });

  test("a panel needs the web token, gets the latest snapshot first, then each push, and is counted while open", async () => {
    const server = await start();
    expect((await server.fetch("GET", "/api/supervisor/status")).status).toBe(401);
    expect((await server.fetch("GET", "/api/supervisor/status", { token: AGENT })).status).toBe(401);

    const early = await server.fetch("GET", "/api/supervisor/status", { token: WEB });
    expect(early.headers.get("content-type")).toBe("text/event-stream");
    expect((await events(early, 1)).map((event) => event.event)).toEqual(["ready"]);

    await server.send("PUT", "/mcp/supervisor-status", AGENT, snapshot(1));
    const panel = await server.fetch("GET", "/api/supervisor/status", { token: WEB });
    const count = await server.send("GET", "/mcp/supervisor-status", AGENT, undefined);
    expect(count.body).toEqual({ watchers: 1 });
    const pushed = await server.send("PUT", "/mcp/supervisor-status", AGENT, snapshot(2));
    expect(pushed.body).toEqual({ watchers: 1 });
    const seen = await events(panel, 2);
    expect(seen.map((event) => event.event)).toEqual(["status", "status"]);
    expect(seen.map((event) => JSON.parse(event.data))).toEqual([snapshot(1), snapshot(2)]);
  });

  test("a snapshot may name each lane's status and the machines, and a status Dori does not have is refused", async () => {
    const server = await start();
    const full: SupervisorStatusSnapshot = {
      ...snapshot(1),
      lanes: [{ ...snapshot(1).lanes[0]!, status: "paused" }],
      machines: [
        { label: "local", state: "connected", version: "1.11.0", sample: { level: "ok", os: "linux", load1: 0.4, ageSec: 12 } },
        { label: "mac-mini", state: "offline", version: null, sample: null },
      ],
    };
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, full)).status).toBe(200);
    const badStatus = { ...full, lanes: [{ ...full.lanes[0]!, status: "sleeping" }] };
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, badStatus)).status).toBe(400);
    const badMachine = { ...full, machines: [{ label: "local", state: "up", version: null, sample: null }] };
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, badMachine)).status).toBe(400);
  });

  test("the quota may carry each account's windows, and a window it does not know is refused", async () => {
    const server = await start();
    const account = { provider: "Claude SDK", account: null, windows: [{ window: "5h", usedPct: 92, resetAt: 1 }], unavailable: null, staleSince: null, backoffUntil: null };
    const withAccounts = (accounts: unknown) => ({ ...snapshot(1), quota: { text: "usage", fetchedAt: 1, accounts } });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withAccounts([account]))).status).toBe(200);
    const badWindow = { ...account, windows: [{ window: "1d", usedPct: 5, resetAt: null }] };
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withAccounts([badWindow]))).status).toBe(400);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withAccounts("default 92%"))).status).toBe(400);
  });

  test("a lane may link its pull request, over https only", async () => {
    const server = await start();
    const linked = (links: Record<string, unknown>) => ({ ...snapshot(1), lanes: [{ ...snapshot(1).lanes[0]!, ...links }] });
    const good = linked({ prUrl: "https://github.com/o/r/pull/7" });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, good)).status).toBe(200);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, linked({ prUrl: "javascript:alert(1)" }))).status).toBe(400);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, linked({ prUrl: "http://example.com" }))).status).toBe(400);
  });

  test("a lane may carry its latest report, with a kind, a text, and a time", async () => {
    const server = await start();
    const reported = (report: unknown) => ({ ...snapshot(1), lanes: [{ ...snapshot(1).lanes[0]!, report }] });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, reported({ kind: "blocked", text: "waiting", at: 5 }))).status).toBe(200);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, reported({ kind: "blocked", text: "waiting" }))).status).toBe(400);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, reported("waiting"))).status).toBe(400);
  });

  test("a snapshot may carry at most 30 recently closed lanes, each closed with a valid close time", async () => {
    const server = await start();
    const archived = (overrides: Record<string, unknown> = {}) => ({ ...snapshot(1).lanes[0]!, status: "closed", closedAt: 5, screen: null, ...overrides });
    const pushed = (recentClosed: unknown) => server.send("PUT", "/mcp/supervisor-status", AGENT, { ...snapshot(1), recentClosed });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, snapshot(1))).status).toBe(200);
    expect((await pushed([archived()])).status).toBe(200);
    expect((await pushed(Array.from({ length: 30 }, (_, i) => archived({ key: `ap-${i}-1` })))).status).toBe(200);
    expect((await pushed(Array.from({ length: 31 }, (_, i) => archived({ key: `ap-${i}-1` })))).status).toBe(400);
    expect((await pushed([archived({ status: "verified-done" })])).status).toBe(400);
    expect((await pushed([archived({ closedAt: undefined })])).status).toBe(400);
    expect((await pushed([archived({ closedAt: "5" })])).status).toBe(400);
    expect((await pushed([archived({ closedAt: 9e15 })])).status).toBe(400);
    expect((await pushed([archived({ recordedTasks: [21, 22] })])).status).toBe(200);
    expect((await pushed([archived({ recordedTasks: ["21"] })])).status).toBe(400);
    expect((await pushed("none")).status).toBe(400);
  });

  test("a lane may carry its workflow DAG, and malformed DAG data is refused", async () => {
    const server = await start();
    const withDag = (dag: unknown) => ({
      ...snapshot(1),
      lanes: [{ ...snapshot(1).lanes[0]!, dag }],
    });
    const dag = {
      at: 1,
      runs: [
        {
          runId: "dag-1",
          name: "workflow",
          status: "completed",
          createdAt: "2026-12-08T01:00:00.000Z",
          updatedAt: "2026-12-08T01:01:00.000Z",
          completedAt: "2026-12-08T01:01:00.000Z",
          counts: { total: 1, completed: 1 },
          nodes: [{ id: "a", state: "completed", dependsOn: [], attempt: 1 }],
          waves: [["a"]],
        },
      ],
    };
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag(dag))).status).toBe(200);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag({ ...dag, runs: "invalid" }))).status).toBe(400);
    const task = { id: "st_1", label: "Probe", state: "running", createdAt: "2026-12-08T01:00:00.000Z", category: "quick", model: "Claude X" };
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag({ ...dag, tasks: [task] }))).status).toBe(200);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag({ ...dag, tasks: [{ id: "st_1" }] }))).status).toBe(400);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag({ ...dag, tasks: Array(13).fill(task) }))).status).toBe(400);
    const totals = { turns: 24, toolCalls: 70, costUsd: 1.5 };
    const withTotals = (extra: unknown) => ({
      ...dag,
      runs: [{ ...dag.runs[0]!, nodes: [{ ...dag.runs[0]!.nodes[0]!, ...totals, ...(extra as object) }] }],
      tasks: [{ ...task, ...totals, ...(extra as object) }],
    });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag(withTotals({})))).status).toBe(200);
    for (const bad of [{ turns: "24" }, { toolCalls: 1.5 }, { costUsd: -1 }, { costUsd: "1" }]) {
      expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag(withTotals(bad)))).status).toBe(400);
      expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag({ ...dag, tasks: [{ ...task, ...bad }] }))).status).toBe(400);
    }
    expect(
      (await server.send("PUT", "/mcp/supervisor-status", AGENT, withDag({
        ...dag,
        runs: [{ ...dag.runs[0]!, nodes: [{ state: "completed", dependsOn: [], attempt: 1 }] }],
      }))).status,
    ).toBe(400);
  });

  test("a lane may be marked webManual, only as true", async () => {
    const server = await start();
    const marked = (webManual: unknown) => ({ ...snapshot(1), lanes: [{ ...snapshot(1).lanes[0]!, webManual }] });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, marked(true))).status).toBe(200);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, marked(false))).status).toBe(400);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, marked("yes"))).status).toBe(400);
  });

  test("a lane may be marked taken over, only as true", async () => {
    const server = await start();
    const marked = (takeover: unknown) => ({ ...snapshot(1), lanes: [{ ...snapshot(1).lanes[0]!, takeover }] });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, marked(true))).status).toBe(200);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, marked(false))).status).toBe(400);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, marked("yes"))).status).toBe(400);
  });

  test("a lane may name its omo session, only as a non-empty text", async () => {
    const server = await start();
    const named = (omoSession: unknown) => ({ ...snapshot(1), lanes: [{ ...snapshot(1).lanes[0]!, omoSession }] });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, named("ses_abc123"))).status).toBe(200);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, named(""))).status).toBe(400);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, named(7))).status).toBe(400);
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, named(null))).status).toBe(400);
  });

  test("a stream with watch=0 gets every snapshot but is not counted as a panel", async () => {
    const server = await start();
    await server.send("PUT", "/mcp/supervisor-status", AGENT, snapshot(1));
    const quiet = await server.fetch("GET", "/api/supervisor/status?watch=0", { token: WEB });
    expect((await server.send("GET", "/mcp/supervisor-status", AGENT, undefined)).body).toEqual({ watchers: 0 });
    expect((await server.send("PUT", "/mcp/supervisor-status", AGENT, snapshot(2))).body).toEqual({ watchers: 0 });
    const seen = await events(quiet, 2);
    expect(seen.map((event) => JSON.parse(event.data))).toEqual([snapshot(1), snapshot(2)]);
  });

  test("a removed machine leaves the open panels at once, and a refused removal changes nothing", async () => {
    const server = await start({
      machines: async (request) =>
        request.op === "revoke" && request.machine === "studio" ? { ok: true, revoked: "studio" } : { ok: false, error: "a lane runs there" },
    });
    const machine = (label: string) => ({ label, state: "connected" as const, version: null, sample: null });
    const full: SupervisorStatusSnapshot = { ...snapshot(1), machines: [machine("local"), machine("studio"), machine("mac-mini")] };
    await server.send("PUT", "/mcp/supervisor-status", AGENT, full);
    const quiet = await server.fetch("GET", "/api/supervisor/status?watch=0", { token: WEB });

    expect((await server.send("POST", "/api/machines", WEB, { op: "revoke", machine: "mac-mini" })).status).toBe(400);
    expect((await server.send("POST", "/api/machines", WEB, { op: "revoke", machine: "studio" })).status).toBe(200);
    const seen = await events(quiet, 2);
    expect(seen.map((event) => JSON.parse(event.data))).toEqual([full, { ...full, machines: [machine("local"), machine("mac-mini")] }]);
  });
});

describe("lead activity", () => {
  const reading: ChatActivity = { doing: "reading", step: "Read the server routes" };
  const kept = (server: TestServer) => server.services.chat.activity(server.services.storage.now());

  test("a push is kept for the chat pages and sent to every open app, and unset again", async () => {
    const server = await start();
    const app = await server.fetch("GET", "/api/events", { token: WEB });
    const activity = { ...reading, text: "Reading the server routes" };
    expect((await server.send("PUT", "/mcp/lead-activity", AGENT, { activity })).status).toBe(204);
    expect(kept(server)).toEqual(activity);
    const page = await server.send("POST", "/api/rpc/list_chat", WEB, { place: { channel: 1 }, before: null });
    expect(page.body.activity).toEqual(activity);
    expect((await server.send("PUT", "/mcp/lead-activity", AGENT, { activity: null })).status).toBe(204);
    expect(kept(server)).toBeNull();
    const seen = (await events(app, 3)).filter((event) => event.event === "chat-activity");
    expect(seen.map((event) => JSON.parse(event.data))).toEqual([{ activity }, { activity: null }]);
  });

  test("only a known kind with no step or a step of one short line is kept", async () => {
    const server = await start();
    const put = (body: unknown) => server.send("PUT", "/mcp/lead-activity", AGENT, body);
    expect((await put({ activity: { doing: "thinking", step: null } })).status).toBe(204);
    expect((await put({ activity: { doing: "working", step: "x".repeat(120) } })).status).toBe(204);
    for (const bad of [
      {},
      { activity: "reading" },
      { activity: { doing: "dancing", step: null } },
      { activity: { doing: "reading" } },
      { activity: { doing: "reading", step: "" } },
      { activity: { doing: "reading", step: "x".repeat(121) } },
      { activity: { doing: "reading", step: "one\ntwo" } },
      { activity: { doing: "reading", step: 7 } },
    ]) {
      expect((await put(bad)).status).toBe(400);
    }
    expect((await server.fetch("PUT", "/mcp/lead-activity", { token: AGENT, body: "{" })).status).toBe(400);
    expect((await server.fetch("GET", "/mcp/lead-activity", { token: AGENT })).status).toBe(405);
    expect(kept(server)).toEqual({ doing: "working", step: "x".repeat(120) });
  });

  test("optional text must be one non-empty line of at most 160 characters", async () => {
    const server = await start();
    const put = (text: unknown) => server.send("PUT", "/mcp/lead-activity", AGENT, {
      activity: { doing: "reading", step: null, text },
    });
    expect((await put("x".repeat(160))).status).toBe(204);
    expect(kept(server)).toEqual({ doing: "reading", step: null, text: "x".repeat(160) });
    for (const text of ["", "one\ntwo", 7, "x".repeat(161)]) {
      expect((await put(text)).status).toBe(400);
    }
    expect((await server.send("PUT", "/mcp/lead-activity", AGENT, {
      activity: { doing: "reading", step: null },
    })).status).toBe(204);
    expect(kept(server)).toEqual({ doing: "reading", step: null });
  });

  test("only the MCP token may push, and only from this machine", async () => {
    const server = await start();
    const push = (token: string | undefined) =>
      server.fetch("PUT", "/mcp/lead-activity", { token, body: JSON.stringify({ activity: reading }) });
    expect((await push(undefined)).status).toBe(401);
    expect((await push(WEB)).status).toBe(401);
    expect((await push("nope")).status).toBe(401);
    expect(kept(server)).toBeNull();

    const open = await start({ publicUrl: "https://toodo.example" });
    const handle = publicHandler(open);
    const remote = await putFrom(handle, "/mcp/lead-activity", "203.0.113.9", { activity: reading });
    expect(remote.status).toBe(409);
    expect(await remote.text()).toContain("the lead activity is local-only");
    expect(kept(open)).toBeNull();
    expect((await putFrom(handle, "/mcp/lead-activity", "127.0.0.1", { activity: reading })).status).toBe(204);
    expect(kept(open)).toEqual(reading);
  });
});
