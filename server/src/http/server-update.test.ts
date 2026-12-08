import { afterEach, describe, expect, test } from "bun:test";

import type { ServerUpdateStatus } from "../../../src/lib/api.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import type { ServerUpdateBridge } from "./server-update.ts";

let servers: TestServer[] = [];

async function start(serverUpdate?: ServerUpdateBridge): Promise<TestServer> {
  const server = await startTestServer(serverUpdate ? { serverUpdate } : {});
  servers.push(server);
  return server;
}

afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

const idle: ServerUpdateStatus = { supported: true, state: "idle", trigger: null, startedAt: null, endedAt: null, exitCode: null, log: "" };
const running: ServerUpdateStatus = { ...idle, state: "running", trigger: "manual", startedAt: 1_000, log: "$ dori update\n" };

/** A supervisor that starts one update and then reports it running. */
const bridge = (): ServerUpdateBridge & { starts: number } => {
  let current = idle;
  const fake = {
    starts: 0,
    status: async () => current,
    start: async () => {
      if (current.state === "running") return { started: false, update: current };
      fake.starts++;
      current = running;
      return { started: true, update: current };
    },
  };
  return fake;
};

describe("server update", () => {
  test("starts the supervisor's update once and reports one already running", async () => {
    const supervisor = bridge();
    const server = await start(supervisor);
    expect(await server.send("GET", "/api/server-update", WEB, undefined)).toEqual({ status: 200, body: { ok: true, update: idle } });
    expect(await server.send("POST", "/api/server-update", WEB, {})).toEqual({ status: 202, body: { ok: true, update: running } });
    expect(await server.send("POST", "/api/server-update", WEB, {})).toEqual({
      status: 409, body: { ok: false, code: "update-running", update: running },
    });
    expect(await server.send("GET", "/api/server-update", WEB, undefined)).toEqual({ status: 200, body: { ok: true, update: running } });
    expect(supervisor.starts).toBe(1);
  });

  test("lets a read-only device read but not start, and refuses the MCP token and no token", async () => {
    const supervisor = bridge();
    const server = await start(supervisor);
    expect((await server.fetch("GET", "/api/server-update")).status).toBe(401);
    expect((await server.fetch("GET", "/api/server-update", { token: AGENT })).status).toBe(401);
    expect((await server.send("POST", "/api/server-update", AGENT, {})).status).toBe(401);
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    expect(await server.send("GET", "/api/server-update", reader, undefined)).toEqual({ status: 200, body: { ok: true, update: idle } });
    const refused = await server.send("POST", "/api/server-update", reader, {});
    expect(refused.status).toBe(403);
    expect(refused.body.message).toContain("read-only");
    expect(supervisor.starts).toBe(0);
  });

  test("answers 503 while the supervisor does not answer", async () => {
    const down = new Error("the supervisor is backoff");
    const server = await start({ status: () => Promise.reject(down), start: () => Promise.reject(down) });
    expect(await server.send("GET", "/api/server-update", WEB, undefined)).toEqual({ status: 503, body: { ok: false, code: "unavailable" } });
    expect(await server.send("POST", "/api/server-update", WEB, {})).toEqual({ status: 503, body: { ok: false, code: "unavailable" } });
  });

  test("says a server without the supervisor cannot update itself", async () => {
    const server = await start();
    const unsupported = { ...idle, supported: false };
    expect(await server.send("GET", "/api/server-update", WEB, undefined)).toEqual({ status: 200, body: { ok: true, update: unsupported } });
    expect(await server.send("POST", "/api/server-update", WEB, {})).toEqual({
      status: 409, body: { ok: false, code: "unsupported", update: unsupported },
    });
  });

  test("refuses a start body other than {} without asking the supervisor", async () => {
    const supervisor = bridge();
    const server = await start(supervisor);
    for (const body of [{ version: "2.0.0" }, [], "now"]) {
      expect(await server.send("POST", "/api/server-update", WEB, body)).toEqual({ status: 400, body: { ok: false, code: "bad-request" } });
    }
    expect((await server.fetch("POST", "/api/server-update", { token: WEB })).status).toBe(202);
    expect(supervisor.starts).toBe(1);
  });
});
