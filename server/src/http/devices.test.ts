import { afterEach, describe, expect, test } from "bun:test";
import { MAX_FAILURES } from "../surface/auth.ts";
import { newTask, workspace } from "../storage/storage-fixtures.ts";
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

describe("devices", () => {
  test("a read-only device lists task documents and reads bounded parts", async () => {
    const server = await start();
    const { storage } = server.services;
    const task = storage.createTask(newTask(workspace(storage, "Docs"), "Check login"));
    const [document] = storage.putDocument(task.id, { name: "report", source: "", body: "x".repeat(16_000) + "🌙" });
    const { token } = (await signInDevice(server, { label: "Tablet", scope: "read" })).body;
    const read = async (name: string, args: unknown) => {
      const response = await server.send("POST", `/api/rpc/${name}`, token, args);
      expect(response.status).toBe(200);
      return response.body;
    };
    expect((await read("get_task", { id: task.id })).documents).toEqual([document]);
    expect(await read("list_task_documents", { taskId: task.id })).toEqual([document]);
    expect((await read("get_task_context", { id: task.id, limit: 2_000 })).documents).toMatchObject([{ id: document.id }]);
    const id = document.id;
    const first = await read("get_task_document", { id, limit: 20_000 });
    expect(first).toEqual({ document, text: "x".repeat(16_000), nextOffset: 16_000 });
    expect(await read("get_task_document", { id, offset: first.nextOffset })).toEqual({
      document, text: "🌙", nextOffset: null,
    });
  });

  test("devices sign in by command and are revoked alone", async () => {
    const server = await start();
    const appInfo = async (token: string) => (await server.fetch("POST", "/api/rpc/app_info", { token })).status;
    const register = (token: string, label: string) => server.send("POST", "/api/devices", token, { label });

    const phone = await signInDevice(server, { label: " Phone " });
    expect(phone.status).toBe(201);
    expect(phone.body.token).toHaveLength(64);
    expect(phone.body.device).toMatchObject({ label: "Phone", scope: "full", current: true });
    const laptop = (await signInDevice(server, { label: "Laptop" })).body;
    expect(await appInfo(phone.body.token)).toBe(200);
    const seen = (await server.send("GET", "/api/devices", phone.body.token, undefined)).body as Array<{ label: string; current: boolean }>;
    expect(seen.filter((device) => device.current).map((device) => device.label)).toEqual(["Phone"]);

    // Neither a device token nor the shared token registers a device directly; bad labels are refused.
    expect((await register(phone.body.token, "Spare")).status).toBe(405);
    expect((await register(WEB, "Spare")).status).toBe(405);
    expect((await signInDevice(server, { label: "  " })).status).toBe(422);
    expect((await register(AGENT, "MCP")).status).toBe(401);

    const revoked = await server.send("POST", `/api/devices/${phone.body.device.id}/revoke`, laptop.token, {});
    expect(revoked.status).toBe(200);
    expect(typeof revoked.body.revokedAt).toBe("number");
    expect(await appInfo(phone.body.token)).toBe(401);
    expect(await appInfo(laptop.token)).toBe(200);
    expect((await server.send("POST", "/api/devices/99/revoke", WEB, {})).status).toBe(404);
  });

  test("a browser that signs in again keeps its device", async () => {
    const server = await start();
    const register = async (label: string) => (await signInDevice(server, { label })).body;
    const first = await register("Chrome on Windows");
    await register("Phone");
    const second = await register("Chrome on Windows");
    expect(second.device.id).toBe(first.device.id);
    expect((await server.fetch("POST", "/api/rpc/app_info", { token: first.token })).status).toBe(401);
    expect((await server.fetch("POST", "/api/rpc/app_info", { token: second.token })).status).toBe(200);
    expect((await server.send("GET", "/api/devices", WEB, undefined)).body).toHaveLength(2);
  });

  test("device tokens expire and read-only ones only read", async () => {
    const server = await start();
    const rpc = (command: string, token: string) => server.send("POST", `/api/rpc/${command}`, token, {});
    const laptop = (await signInDevice(server, { label: "Laptop" })).body;
    expect(laptop.device.scope).toBe("full");
    expect(laptop.device.expiresAt - laptop.device.createdAt).toBe(90 * 86_400);
    const phone = await signInDevice(server, { label: "Phone", scope: "read", expiresInDays: null });
    expect(phone.status).toBe(201);
    expect(phone.body.device).toMatchObject({ scope: "read", expiresAt: null });
    for (const days of [0, 3651]) {
      const refused = await signInDevice(server, { label: "Tablet", expiresInDays: days });
      expect(refused.status).toBe(422);
      expect(refused.body.message).toContain("send null");
    }
    const reader = phone.body.token;
    expect((await rpc("list_tasks", reader)).status).toBe(200);
    for (const command of ["create_workspace", "mcp_server_info"]) {
      const refused = await rpc(command, reader);
      expect(refused.status).toBe(403);
      expect(refused.body.message).toContain("read-only");
    }
    expect((await rpc("mcp_server_info", laptop.token)).status).toBe(200);
    expect((await server.send("POST", `/api/devices/${laptop.device.id}/revoke`, reader, {})).status).toBe(403);
    expect((await server.send("POST", `/api/devices/${phone.body.device.id}/revoke`, reader, {})).status).toBe(200);
    expect((await rpc("list_tasks", reader)).status).toBe(401);

    const at = (time: number) => {
      server.services.storage.setClock(() => time);
      server.services.reader.setClock(() => time);
    };
    // A request on day 60 moves the laptop's expiry to 90 days after it, so it still works
    // once the 90 days it was registered for are over.
    const used = laptop.device.createdAt + 60 * 86_400;
    at(used);
    const devices = await server.send("GET", "/api/devices", laptop.token, undefined);
    expect(devices.body.find((device: { current: boolean }) => device.current)).toMatchObject({
      lastSeenAt: used,
      expiresAt: used + 90 * 86_400,
    });
    const lastUse = laptop.device.expiresAt;
    at(lastUse);
    expect((await rpc("list_tasks", laptop.token)).status).toBe(200);

    // Once it goes 90 days unused, its token stops working and says why.
    at(lastUse + 90 * 86_400);
    const expired = await server.fetch("GET", "/api/devices", { token: laptop.token });
    expect(expired.status).toBe(401);
    expect(await expired.text()).toContain("token has expired");
    expect((await rpc("list_tasks", WEB)).status).toBe(200);
  });

  test("too many wrong tokens lock an address out", async () => {
    const server = await start();
    for (let i = 0; i < MAX_FAILURES; i += 1) {
      expect((await server.fetch("POST", "/api/rpc/app_info", { token: "nope" })).status).toBe(401);
    }
    // Now nothing gets through, not even the right token.
    const locked = await server.fetch("GET", "/api/devices", { token: WEB });
    expect(locked.status).toBe(429);
    const wait = Number(locked.headers.get("retry-after"));
    expect(wait >= 1 && wait <= 60).toBe(true);
    expect(await locked.text()).toContain("too many requests");
  });
});
