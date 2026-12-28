import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FIRST_CHANNEL } from "../domain/chat.ts";
import { AppDevice, Browser } from "../push/testing.ts";
import { createChatThread } from "../storage/chat-threads.ts";
import { queuedNativeRemovals } from "../storage/push.ts";
import { toBase64Url } from "../../../src/lib/push-gateway/wire.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { READY } from "./event-log.ts";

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

const SQLITE_MAGIC = "SQLite format 3\0";

function workspaceNames(server: TestServer): string[] {
  return server.services.storage.listWorkspaces().map((workspace) => workspace.name);
}

function addWorkspace(server: TestServer, name: string) {
  server.services.storage.createWorkspace({ name, description: null, repository: null });
}

describe("routes", () => {
  test("only API routes need the web token", async () => {
    const server = await start();
    const status = async (method: string, path: string, token?: string) => (await server.fetch(method, path, { token })).status;
    const body = async (path: string, token?: string) => (await server.fetch("POST", path, { token })).text();
    const rpc = "/api/rpc/list_workspaces";
    expect(await status("POST", rpc)).toBe(401);
    expect(await status("POST", rpc, AGENT)).toBe(401);
    expect(await status("POST", rpc, WEB)).toBe(200);
    expect(await status("GET", "/api/events")).toBe(401);
    expect(await status("GET", "/api/nothing")).toBe(401);
    expect(await status("GET", "/api/nothing", WEB)).toBe(404);
    expect(await status("GET", rpc, WEB)).toBe(405);
    expect(await body(rpc)).toContain("Toodo API: the request has no Authorization header");
    expect(await body(rpc, AGENT)).toContain("this is the MCP token for agents");
    expect(await body(rpc, "nope")).toContain("neither the web sign-in token");
    // Without a web build, other paths are simply not there.
    expect(await status("GET", "/")).toBe(404);
    expect(await status("GET", "/tasks")).toBe(404);
    expect(await status("GET", "/oauth/authorize")).toBe(404);
  });

  test("the web app is served without a token but not for API paths", async () => {
    const web = mkdtempSync(join(tmpdir(), "toodo-web-"));
    writeFileSync(join(web, "index.html"), "<html></html>");
    writeFileSync(join(web, "app.js"), "console.log(1)");
    const server = await start({ webDir: web });
    const get = (path: string, token?: string) => server.fetch("GET", path, { token });
    expect((await get("/")).status).toBe(200);
    const deep = await get("/tasks/1");
    expect(deep.status).toBe(200);
    expect(await deep.text()).toBe("<html></html>");
    const script = await get("/app.js");
    expect(await script.text()).toBe("console.log(1)");
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(await (await get("/../../etc/passwd")).text()).toBe("<html></html>");
    expect((await get("/api/nothing")).status).toBe(401);
    expect((await get("/api/nothing", WEB)).status).toBe(404);
  });

  test("events start ready and announce changes", async () => {
    const server = await start();
    const response = await server.fetch("GET", "/api/events", { token: WEB });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = async (needle: string) => {
      while (!text.includes(needle)) text += decoder.decode((await reader.read()).value);
    };
    await until(`event: ${READY}\ndata: \n\n`);
    expect(text).toBe(`:\n\nid: ab12-0\nevent: ${READY}\ndata: \n\n`);
    const workspace = (await server.send("POST", "/api/rpc/create_workspace", WEB, {
      workspace: { name: "toodo", description: null, repository: null },
    })).body;
    await server.send("POST", "/api/rpc/create_task", WEB, {
      task: { workspaceId: workspace.id, taskType: "feat", title: "One", description: "", estimate: null, dueDate: null, criteria: [] },
    });
    await until("event: task-status-changed");
    expect(text).toContain(`"workspaceId":${workspace.id},"from":null,"to":"planned"`);
    await reader.cancel();
  });
});

describe("public mode", () => {
  const OAUTH_ROUTES = [
    ["GET", "/.well-known/oauth-protected-resource/mcp"],
    ["GET", "/.well-known/oauth-protected-resource"],
    ["GET", "/.well-known/oauth-authorization-server"],
    ["GET", "/.well-known/openid-configuration"],
    ["POST", "/oauth/register"],
    ["GET", "/oauth/authorize"],
    ["POST", "/oauth/token"],
    ["POST", "/oauth/revoke"],
  ] as const;

  test("OAuth routes are absent without a public URL", async () => {
    const web = mkdtempSync(join(tmpdir(), "toodo-web-"));
    writeFileSync(join(web, "index.html"), "Toodo");
    for (const webDir of [undefined, web]) {
      const server = await start({ webDir });
      for (const [method, path] of OAUTH_ROUTES) expect((await server.fetch(method, path)).status).toBe(404);
      const apps = await server.send("POST", "/api/rpc/list_connected_apps", WEB, {});
      expect(apps).toEqual({ status: 200, body: { publicMcpUrl: null, apps: [] } });
    }
  });

  test("a chat app connects over OAuth, uses /mcp, and is revoked from the app", async () => {
    const server = await start({ publicUrl: "https://toodo.example" });
    const verifier = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
    const redirect = "https://client.example/callback";
    const post = (path: string, body: RequestInit["body"], headers: Record<string, string>, token?: string) =>
      server.fetch("POST", path, { body, headers, token });
    const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
    const formType = { "content-type": "application/x-www-form-urlencoded" };

    const resource: any = await (await server.fetch("GET", "/.well-known/oauth-protected-resource/mcp")).json();
    expect(resource.resource).toBe("https://toodo.example/mcp");
    expect(resource.authorization_servers).toEqual(["https://toodo.example"]);
    const anonymous = await post("/mcp", "{}", { "content-type": "application/json" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://toodo.example/.well-known/oauth-protected-resource/mcp"',
    );

    const registered = await post(
      "/oauth/register",
      JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: "none", client_name: "Chat app" }),
      { "content-type": "application/json" },
    );
    expect(registered.status).toBe(201);
    const clientId: string = ((await registered.json()) as any).client_id;
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      scope: "toodo.read toodo.write",
      state: "xyz",
      resource: "https://toodo.example/mcp",
    });
    const page = await (await server.fetch("GET", `/oauth/authorize?${query}`)).text();
    expect(page).toContain("<strong>Chat app</strong> requests access");
    const pendingId = /name="pending_id" value="([0-9a-f]+)"/.exec(page)![1]!;
    const consent = await fetch(`${server.url}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: formType,
      body: form({ pending_id: pendingId, web_token: WEB, decision: "approve", write: "yes" }),
    });
    expect(consent.status).toBe(303);
    const back = new URL(consent.headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(redirect);
    expect(back.searchParams.get("state")).toBe("xyz");
    expect(back.searchParams.get("iss")).toBe("https://toodo.example");
    const exchanged = await post(
      "/oauth/token",
      form({
        grant_type: "authorization_code",
        client_id: clientId,
        code: back.searchParams.get("code")!,
        redirect_uri: redirect,
        code_verifier: verifier,
      }),
      formType,
    );
    expect(exchanged.status).toBe(200);
    const tokens: any = await exchanged.json();
    expect(tokens.scope).toBe("toodo.read toodo.write");

    const mcp = (token: string, method: string) =>
      post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }), {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      }, token);
    const listed = await mcp(tokens.access_token, "tools/list");
    expect(listed.status).toBe(200);
    const names = (((await listed.json()) as any).result.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toContain("create_task");
    expect(names).not.toContain("complete_task");
    const upload = await server.fetch("POST", "/mcp/attachments?name=a.txt", { token: tokens.access_token, body: "x" });
    expect(upload.status).toBe(409);
    expect(((await upload.json()) as any).code).toBe("notPermitted");
    expect((await server.fetch("POST", "/mcp/attachments?name=a.txt", { token: AGENT, body: "x" })).status).toBe(201);

    const apps = (await server.send("POST", "/api/rpc/list_connected_apps", WEB, {})).body;
    expect(apps.publicMcpUrl).toBe("https://toodo.example/mcp");
    expect(apps.apps).toHaveLength(1);
    expect(apps.apps[0].clientName).toBe("Chat app");
    expect(apps.apps[0].scopes).toBe("toodo.read toodo.write");
    expect(apps.apps[0].lastUsedAt).not.toBeNull();
    const revoked = await server.send("POST", "/api/rpc/revoke_connected_app", WEB, { grantId: apps.apps[0].grantId });
    expect(revoked.status).toBe(200);
    const after = await mcp(tokens.access_token, "tools/list");
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toEndWith(', error="invalid_token"');
    expect((await server.fetch("GET", "/oauth/other")).status).toBe(404);
  });
});

describe("database files", () => {
  test("database files round trip over HTTP", async () => {
    const server = await start();
    addWorkspace(server, "before");
    const exported = await server.fetch("GET", "/api/backups/export", { token: WEB });
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toBe("application/vnd.sqlite3");
    expect(exported.headers.get("content-disposition")).toStartWith('attachment; filename="toodo-backup-');
    const bytes = new Uint8Array(await exported.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 16))).toBe(SQLITE_MAGIC);

    addWorkspace(server, "after");
    const restored = await server.fetch("POST", "/api/backups/restore", { token: WEB, body: bytes });
    expect(restored.status).toBe(200);
    const safety = (await restored.json()) as { kind: string; path: string };
    expect(safety.kind).toBe("preRestore");
    expect(workspaceNames(server)).toEqual(["before"]);

    // The pre-restore backup downloads by name and brings the newer data back.
    const name = (safety.path as string).split("/").pop()!;
    const saved = await server.fetch("GET", `/api/backups/${name}`, { token: WEB });
    expect(saved.status).toBe(200);
    expect(saved.headers.get("content-disposition")).toContain(`filename="${name}"`);
    const savedBytes = await saved.arrayBuffer();
    expect(saved.headers.get("content-length")).toBe(String(savedBytes.byteLength));
    const back = await server.fetch("POST", "/api/backups/restore", { token: WEB, body: savedBytes });
    expect(back.status).toBe(200);
    expect(workspaceNames(server)).toEqual(["before", "after"]);
    // Snapshots and uploads leave nothing behind in the backup directory.
    expect(readdirSync(join(server.dir, "backups")).filter((file) => file.startsWith("."))).toEqual([]);
  });

  test("bad uploads and names change nothing", async () => {
    const server = await start({ restoreLimit: 1024 * 1024 });
    addWorkspace(server, "toodo");
    const restore = (body: RequestInit["body"], token = WEB, headers: Record<string, string> = {}) =>
      server.fetch("POST", "/api/backups/restore", { token, body, headers });
    const junk = await restore("not a database ".repeat(400));
    expect(junk.status).toBe(422);
    expect(await junk.text()).toContain("invalidInput");
    expect((await restore(new Uint8Array(1024 * 1024 + 1))).status).toBe(413);
    // Without a length up front, the limit applies while the body arrives.
    const chunks = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 20; i += 1) controller.enqueue(new Uint8Array(64 * 1024));
        controller.close();
      },
    });
    expect((await restore(chunks)).status).toBe(413);
    for (const name of ["toodo.sqlite3", "..%2Ftoodo.sqlite3", "toodo-auto-20261014-093005.sqlite3"]) {
      expect((await server.fetch("GET", `/api/backups/${name}`, { token: WEB })).status).toBe(404);
    }
    expect((await server.fetch("GET", "/api/backups/export")).status).toBe(401);
    expect((await restore("", AGENT)).status).toBe(401);
    expect(workspaceNames(server)).toEqual(["toodo"]);
  });
});

test("the app registers a device at the push gateway in place of its web subscription", async () => {
  const server = await start();
  const token = (await signInDevice(server, { label: "Phone" })).body.token as string;
  const app = new AppDevice();
  const registration = { platform: "apns", token: "ab".repeat(32), environment: "sandbox", publicKey: toBase64Url(app.publicKey) };

  expect((await server.send("PUT", "/api/push/native", WEB, registration)).status).toBe(403);
  for (const body of [
    { ...registration, platform: "wns" },
    { ...registration, token: "" },
    { ...registration, token: "a b" },
    { ...registration, platform: "fcm" },
    { ...registration, environment: "staging" },
    { ...registration, publicKey: toBase64Url(new Uint8Array(31)) },
    { platform: "apns", token: "x" },
    { ...registration, clears: 1 },
  ]) {
    expect((await server.send("PUT", "/api/push/native", token, body)).status).toBe(400);
  }
  // A low-order point would let anyone read what is sealed to it.
  expect((await server.send("PUT", "/api/push/native", token, { ...registration, publicKey: toBase64Url(new Uint8Array(32)) })).status).toBe(422);
  server.gateway.registerStatus = 400;
  expect((await server.send("PUT", "/api/push/native", token, registration)).status).toBe(422);
  server.gateway.registerStatus = 503;
  expect((await server.send("PUT", "/api/push/native", token, registration)).status).toBe(502);
  server.gateway.registerStatus = null;

  // The device moves from the web app to the app: its web subscription and settings go over.
  const browser = await Browser.create();
  expect((await server.send("PUT", "/api/push/subscription", token, browser.json("https://push.example/send/1"))).status).toBe(200);
  await server.send("PUT", "/api/push/settings", token, { completion: false, messages: true, started: true });
  const saved = await server.send("PUT", "/api/push/native", token, registration);
  expect(saved.status).toBe(200);
  expect(saved.body.subscription).toBeNull();
  expect(saved.body.device).toBe(true);
  expect(saved.body.native).toEqual({
    platform: "apns",
    clears: false,
    createdAt: expect.any(Number),
    settings: { completion: false, messages: true, important: true, started: true, finished: false },
    lastFailure: null,
  });
  expect(JSON.stringify(saved.body)).not.toContain(registration.token);
  expect(JSON.stringify(saved.body)).not.toContain([...server.gateway.handles.values()][0]!);
  expect((await server.send("GET", "/api/push", token, undefined)).body).toEqual(saved.body);

  // An app that handles the clear signal says so when it registers.
  const clearing = await server.send("PUT", "/api/push/native", token, { ...registration, clears: true });
  expect(clearing.body.native).toEqual({ ...saved.body.native, clears: true, createdAt: expect.any(Number) });

  const chosen = await server.send("PUT", "/api/push/settings", token, { completion: true, messages: false });
  expect(chosen.body).toMatchObject({ platform: "apns", clears: true });
  expect(chosen.body.settings).toMatchObject({ completion: true, messages: false });

  expect((await server.send("POST", "/api/push/test", token, {})).status).toBe(200);
  expect(server.transport.requests).toEqual([]);
  expect(((await app.open(server.gateway.messages[0]!)) as { tag: string }).tag).toBe("test");
  server.gateway.statuses.push(400);
  expect((await server.send("POST", "/api/push/test", token, {})).status).toBe(502);
  expect((await server.send("GET", "/api/push", token, undefined)).body.native.lastFailure.message).toBe(
    'the push service refused the notification (400): {"error":"provider"}',
  );

  // Back to the web app: the gateway forgets the handle.
  expect((await server.send("PUT", "/api/push/subscription", token, browser.json("https://push.example/send/1"))).status).toBe(200);
  await server.services.nativeRegistrations.idle();
  expect(server.gateway.handles.size).toBe(0);
  expect((await server.send("GET", "/api/push", token, undefined)).body.native).toBeNull();
  expect((await server.send("PUT", "/api/push/native", token, registration)).status).toBe(200);
  expect((await server.send("DELETE", "/api/push/native", token, {})).status).toBe(200);
  await server.services.nativeRegistrations.idle();
  expect(server.gateway.handles.size).toBe(0);
  const after = (await server.send("GET", "/api/push", token, undefined)).body;
  expect([after.native, after.subscription]).toEqual([null, null]);
  expect((await server.send("POST", "/api/push/test", token, {})).status).toBe(404);
});

/** Signs a phone in and registers its app; resolves with its device id. */
async function registeredPhone(server: TestServer): Promise<number> {
  const { device, token } = (await signInDevice(server, { label: "Phone" })).body as { device: { id: number }; token: string };
  const registration = { platform: "fcm", token: "t", publicKey: toBase64Url(new AppDevice().publicKey) };
  expect((await server.send("PUT", "/api/push/native", token, registration)).status).toBe(200);
  return device.id;
}

test("revoking a phone deletes its token at the push gateway", async () => {
  const server = await start();
  const phone = await registeredPhone(server);
  expect(server.gateway.handles.size).toBe(1);
  expect((await server.send("POST", `/api/devices/${phone}/revoke`, WEB, {})).status).toBe(200);
  await server.services.nativeRegistrations.idle();
  expect(server.gateway.handles.size).toBe(0);
  expect(queuedNativeRemovals(server.services.storage.db)).toEqual([]);
});

test("signing in again deletes the phone's earlier token at the push gateway", async () => {
  const server = await start();
  await registeredPhone(server);
  expect((await signInDevice(server, { label: "Phone" })).status).toBe(201);
  await server.services.nativeRegistrations.idle();
  expect(server.gateway.handles.size).toBe(0);
});

test("revoking a phone does not wait for a push gateway that never answers", async () => {
  const server = await start();
  const phone = await registeredPhone(server);
  const asked = Promise.withResolvers<void>();
  server.gateway.beforeDelete = () => {
    asked.resolve();
    return new Promise(() => {});
  };
  expect((await server.send("POST", `/api/devices/${phone}/revoke`, WEB, {})).status).toBe(200);
  await asked.promise;
  expect(queuedNativeRemovals(server.services.storage.db)).toEqual([...server.gateway.handles.values()]);
  expect(server.gateway.handles.size).toBe(1);
});

test("the native push routes are gone while TOODO_PUSH_GATEWAY is off", async () => {
  const server = await start({ nativePush: false });
  const token = (await signInDevice(server, { label: "Phone" })).body.token as string;
  const registration = { platform: "fcm", token: "t", publicKey: toBase64Url(new AppDevice().publicKey) };
  expect((await server.send("PUT", "/api/push/native", token, registration)).status).toBe(404);
  expect((await server.send("DELETE", "/api/push/native", token, {})).status).toBe(404);
  expect(server.gateway.requests).toEqual([]);
});

test("devices subscribe to push notifications and get a test one", async () => {
  const server = await start();
  const token = (await signInDevice(server, { label: "Phone" })).body.token as string;
  const browser = await Browser.create();
  const subscription = browser.json("https://push.example/send/1");

  const state = await server.send("GET", "/api/push", token, undefined);
  expect(state.status).toBe(200);
  expect(state.body.device).toBe(true);
  expect(state.body.subscription).toBeNull();
  // The shared token does not stand for a device.
  expect((await server.send("GET", "/api/push", WEB, undefined)).body.device).toBe(false);
  expect((await server.send("PUT", "/api/push/subscription", WEB, subscription)).status).toBe(403);
  for (const endpoint of ["http://push.example/send/1", "https://127.0.0.1/send/1", "https://10.0.0.5:8443/send/1", "https://private.example/send/1"]) {
    expect((await server.send("PUT", "/api/push/subscription", token, { ...subscription, endpoint })).status).toBe(422);
  }
  expect((await server.send("POST", "/api/push/test", token, {})).status).toBe(404);

  const saved = await server.send("PUT", "/api/push/subscription", token, subscription);
  expect(saved.status).toBe(200);
  expect(saved.body).toEqual({
    endpoint: "https://push.example/send/1",
    settings: { completion: true, messages: true, important: true, started: false, finished: false },
    lastFailure: null,
  });
  const chosen = await server.send("PUT", "/api/push/settings", token, {
    completion: true,
    messages: false,
    important: true,
    started: true,
    finished: true,
  });
  expect(chosen.body.settings).toEqual({ completion: true, messages: false, important: true, started: true, finished: true });
  // A web app from before agent messages leaves them out; they stay on for it. One from
  // before the chat and task settings were split keeps the newer settings as saved.
  const legacy = await server.send("PUT", "/api/push/settings", token, { completion: false });
  expect(legacy.body.settings).toEqual({ completion: false, messages: true, important: true, started: true, finished: true });
  expect((await server.send("PUT", "/api/push/settings", token, { completion: false, started: "yes" })).status).toBe(400);
  expect((await server.send("PUT", "/api/push/settings", token, { completion: false, other: 1 })).status).toBe(400);

  expect((await server.send("POST", "/api/push/test", token, {})).status).toBe(200);
  const request = server.transport.requests.shift()!;
  expect(request.endpoint).toBe("https://push.example/send/1");
  expect(((await browser.decryptJson(request.body)) as { tag: string }).tag).toBe("test");
  expect(request.authorization).toEndWith(`, k=${state.body.publicKey}`);

  // A refused test notification shows on the device until one gets through.
  server.transport.statuses.push(403);
  expect((await server.send("POST", "/api/push/test", token, {})).status).toBe(502);
  const failure = (await server.send("GET", "/api/push", token, undefined)).body.subscription.lastFailure;
  expect(failure.message).toBe("the push service refused the notification (403): nope");
  expect((await server.send("POST", "/api/push/test", token, {})).status).toBe(200);
  expect((await server.send("GET", "/api/push", token, undefined)).body.subscription.lastFailure).toBeNull();
  expect((await server.send("DELETE", "/api/push/subscription", token, {})).status).toBe(200);
  expect((await server.send("GET", "/api/push", token, undefined)).body.subscription).toBeNull();

  // Any signed-in web app reports whether it is in use, under an id of its own.
  expect((await server.send("PUT", "/api/push/activity", token, { client: "tab-1", active: true })).status).toBe(200);
  expect((await server.send("PUT", "/api/push/activity", WEB, { client: "tab_2", active: false })).status).toBe(200);
  // It also tells the chat it shows, if any.
  for (const place of [{ channel: 1, thread: null }, { channel: 1, thread: 3 }, null]) {
    expect((await server.send("PUT", "/api/push/activity", token, { client: "tab-1", active: true, place })).status).toBe(200);
  }
  for (const body of [
    { active: true },
    { client: "", active: true },
    { client: "a b", active: true },
    { client: "tab-1", active: "yes" },
    { client: "tab-1", active: true, place: [1] },
    { client: "tab-1", active: true, place: { channel: "1", thread: null } },
    { client: "tab-1", active: true, place: { channel: 1 } },
    { client: "tab-1", active: true, place: { channel: 1, thread: 1.5 } },
  ]) {
    expect((await server.send("PUT", "/api/push/activity", token, body)).status).toBe(400);
  }
});

test("ending a decision over the app or MCP clears its notification, and an app can ask which are over", async () => {
  const server = await start({ notify: true });
  const { token } = (await signInDevice(server, { label: "Phone" })).body as { token: string };
  const app = new AppDevice();
  const registration = { platform: "fcm", token: "t", publicKey: toBase64Url(app.publicKey), clears: true };
  expect((await server.send("PUT", "/api/push/native", token, registration)).status).toBe(200);

  const tool = async (name: string, args: unknown) => {
    const response = await server.fetch("POST", "/mcp", {
      token: AGENT,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    });
    const { result } = (await response.json()) as { result: { isError: boolean; content: [{ text: string }] } };
    expect(result.isError).toBe(false);
    return JSON.parse(result.content[0].text);
  };
  const rpc = async (command: string, args: unknown) => {
    const answered = await server.send("POST", `/api/rpc/${command}`, token, args);
    expect(answered.status).toBe(200);
    return answered.body;
  };
  /** The payloads the phone was sent since the last call. */
  let seen = 0;
  const received = async () => {
    await server.services.pushWorker!.idle();
    const messages = server.gateway.messages.slice(seen);
    seen += messages.length;
    return Promise.all(messages.map((message) => app.open(message)));
  };
  const actions = [{ key: "yes", label: "Yes" }];
  const form = { title: "Release", items: [{ id: "D1", question: "Which build?", options: ["Beta", "Stable"] }] };
  const askNote = async (clientId: string) => {
    const { id } = await rpc("create_sticky_note", { note: { workspaceId: null, body: "Ship", clientId } });
    server.services.storage.db.run("UPDATE sticky_notes SET status = 'taken', held_until = NULL WHERE id = ?1", [id]);
    await tool("ask_sticky_note", { id, question: "Which build?" });
    return id as number;
  };

  const open = `chat-${(await tool("reply_in_chat", { body: "Still open", actions })).id}`;
  const chosen = (await tool("reply_in_chat", { body: "Ship?", actions })).id;
  const submitted = (await tool("reply_in_chat", { body: "Ship?", form })).id;
  const dismissed = (await tool("reply_in_chat", { body: "Ship?", form })).id;
  const closed = (await tool("reply_in_chat", { body: "Ship?", actions })).id;
  const thread = createChatThread(server.services.storage.db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100).id;
  await tool("update_thread", { id: thread, awaiting: true });
  const [answered, dropped, removed] = [await askNote("n1"), await askNote("n2"), await askNote("n3")];
  const endings: [tag: string, end: () => Promise<unknown>][] = [
    [`chat-${chosen}`, () => rpc("choose_chat_action", { messageId: chosen, key: "yes", clientId: "c1" })],
    [
      `chat-${submitted}`,
      () => rpc("submit_chat_form", { messageId: submitted, answers: [{ item: "D1", choice: 1, text: null }], clientId: "c2", note: null }),
    ],
    [`chat-${dismissed}`, () => rpc("dismiss_chat_form", { messageId: dismissed, clientId: "c3" })],
    [`chat-${closed}`, () => tool("close_chat_actions", { id: closed })],
    [`thread-${thread}-awaiting`, () => tool("update_thread", { id: thread, awaiting: false })],
    [`sticky-${answered}-asking`, () => rpc("answer_sticky_note", { id: answered, answer: "Beta" })],
    [`sticky-${dropped}-asking`, () => tool("close_sticky_note", { id: dropped, note: "Not needed" })],
    [`sticky-${removed}-asking`, () => rpc("remove_sticky_note", { id: removed })],
  ];
  const tags = endings.map(([tag]) => tag);
  expect((await received()).map((payload) => (payload as { tag: string }).tag)).toEqual([open, ...tags]);

  const settled = async (asked: unknown, as = token) => server.send("POST", "/api/push/settled", as, asked);
  expect(await settled({ tags: [open, ...tags] })).toEqual({ status: 200, body: { tags: [] } });
  for (const [tag, end] of endings) {
    await end();
    expect(await received()).toEqual([{ clear: true, tag }]);
    expect((await settled({ tags: [open, tag, "test", "chat-999"] })).body).toEqual({ tags: [tag] });
  }

  // Any signed-in browser may ask, with or without a device of its own.
  expect((await settled({ tags: [open, ...tags] }, WEB)).body.tags.toSorted()).toEqual(tags.toSorted());
  expect((await settled({ tags: Array.from({ length: 200 }, () => "x".repeat(64)) })).body).toEqual({ tags: [] });
  for (const body of [[], {}, { tags: "chat-1" }, { tags: [1] }, { tags: ["x".repeat(65)] }, { tags: new Array(201).fill("x") }]) {
    expect((await settled(body)).status).toBe(400);
  }
});
