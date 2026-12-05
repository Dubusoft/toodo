import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chatAttachmentId, FIRST_CHANNEL } from "../domain/chat.ts";
import { postAgentMessage, postUserMessage } from "../storage/chat.ts";
import { AppDevice, Browser } from "../push/testing.ts";
import { toBase64Url } from "../../../src/lib/push-gateway/wire.ts";
import { MAX_FAILURES } from "../surface/auth.ts";
import { PASSWORD_ATTEMPTS_IN_ALL, PASSWORD_ATTEMPTS_PER_PEER } from "./devices.ts";
import { hashPassword, WEB_PASSWORD_FILE, writePasswordHash } from "./password.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { READY } from "./event-log.ts";
import type { RemoteBridge } from "./remote.ts";
import type { RemoteAccessView } from "../../../src/lib/remote-access.ts";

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
    await until("\n\n");
    expect(text).toBe(`id: ab12-0\nevent: ${READY}\ndata: \n\n`);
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

describe("chat", () => {
  test("chat attachments go up and come back to people", async () => {
    const server = await start({ attachmentLimit: 64 });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const uploaded = await server.fetch("POST", "/api/chat/attachments?name=shots%2Fscreen.png", {
      token: WEB,
      body: png,
      headers: { "content-type": "image/png" },
    });
    expect(uploaded.status).toBe(201);
    const attachment = (await uploaded.json()) as { id: number };
    expect(attachment).toMatchObject({ name: "screen.png", contentType: "image/png", size: png.length });
    postUserMessage(
      server.services.storage.db,
      { place: { kind: "channel", id: FIRST_CHANNEL }, body: "See", clientId: "c1", attachments: [chatAttachmentId(attachment.id)] },
      server.services.storage.now(),
    );

    const sent = await server.fetch("GET", `/api/chat/attachments/${attachment.id}`, { token: WEB });
    expect(sent.status).toBe(200);
    expect(new Uint8Array(await sent.arrayBuffer())).toEqual(png);
    expect(sent.headers.get("content-disposition")).toBe(`inline; filename="screen.png"; filename*=UTF-8''screen.png`);
    expect(sent.headers.get("x-content-type-options")).toBe("nosniff");
    expect(sent.headers.get("content-security-policy")).toStartWith("sandbox");
    expect((await server.fetch("GET", `/api/chat/attachments/${attachment.id}`, { token: AGENT })).status).toBe(401);
    expect((await server.fetch("GET", "/api/chat/attachments/999", { token: WEB })).status).toBe(404);

    const page = (await (await server.fetch("POST", "/api/chat/attachments?name=page.html", {
      token: WEB,
      body: "<script>1</script>",
      headers: { "content-type": "text/html" },
    })).json()) as { id: number };
    const download = await server.fetch("GET", `/api/chat/attachments/${page.id}`, { token: WEB });
    expect(download.headers.get("content-disposition")).toStartWith("attachment;");

    const tooBig = await server.fetch("POST", "/api/chat/attachments?name=big.bin", { token: WEB, body: new Uint8Array(65) });
    expect(tooBig.status).toBe(413);
    const unnamed = await server.fetch("POST", "/api/chat/attachments", { token: WEB, body: "x" });
    expect(unnamed.status).toBe(422);
    // The two uploads kept are the only files: refused ones leave nothing behind.
    expect(readdirSync(join(server.dir, "attachments"))).toHaveLength(2);
  });

  test("choosing an action announces it once", async () => {
    const server = await start();
    const { storage } = server.services;
    const asked = postAgentMessage(
      storage.db,
      { place: null, body: "Deploy?", handles: [], actions: [{ key: "go", label: "Go", style: "primary" }], attachments: [] },
      storage.now(),
    );
    const stream = server.services.events.stream(null);
    const choose = (client: string) =>
      server.send("POST", "/api/rpc/choose_chat_action", WEB, { messageId: asked.id, key: "go", clientId: client });
    const chosen = await choose("k1");
    expect(chosen.status).toBe(200);
    expect(chosen.body.body).toBe("Go");
    expect(chosen.body.choiceOf.key).toBe("go");
    expect((await choose("k2")).status).toBe(409);
    const events = stream.ready();
    expect(events.map((event) => event.name)).toEqual([READY, "chat-action-chosen", "chat-changed"]);
    expect(JSON.parse(events[1]!.data)).toMatchObject({ messageId: asked.id, key: "go", label: "Go", choiceId: chosen.body.id });
  });

  test("setting the App language announces each language set", async () => {
    const server = await start();
    const stream = server.services.events.stream(null);
    for (const language of ["ko", "en", null]) {
      expect((await server.send("POST", "/api/rpc/set_app_language", WEB, { language })).status).toBe(200);
    }
    const events = stream.ready();
    expect(events.map((event) => event.name)).toEqual([READY, "app-language-changed", "app-language-changed", "app-language-changed"]);
    expect(events.slice(1).map((event) => JSON.parse(event.data))).toEqual(["ko", "en", null]);
  });
});

describe("devices", () => {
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

const remoteFetch = (server: TestServer, method: string, path: string, headers: Record<string, string>, body?: string) =>
  fetch(`${server.remoteUrl}${path}`, { method, headers, body });

describe("remote port", () => {
  test("requests on it are not local, though they come over loopback", async () => {
    const server = await start();
    const mcp = await remoteFetch(server, "POST", "/mcp", { authorization: `Bearer ${AGENT}`, host: "127.0.0.1" }, "{}");
    expect(mcp.status).toBe(403);
    expect(await mcp.text()).toContain("Connect through loopback");

    const open = await start({ publicUrl: "https://toodo.example" });
    const push = (url: string) =>
      fetch(`${url}/mcp/supervisor-status`, { headers: { authorization: `Bearer ${AGENT}`, host: "toodo.example" } });
    expect((await push(open.remoteUrl)).status).toBe(409);
    expect((await push(open.url)).status).toBe(200);
  });

  test("the host's status reaches it behind the token", async () => {
    const status = { supervisor: { state: "running", starts: 1, lastHeartbeatAt: null, nextStartAt: null } };
    const server = await start({ hostStatus: () => status });
    const host = (headers: Record<string, string>) => remoteFetch(server, "GET", "/api/host", headers);
    const reply = await host({ authorization: `Bearer ${WEB}` });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual(status);
    expect((await host({})).status).toBe(401);
    // A server without the host has no such path.
    expect((await remoteFetch(await start(), "GET", "/api/host", { authorization: `Bearer ${WEB}` })).status).toBe(404);
  });

  test("a relay web address does not turn on public MCP or OAuth", async () => {
    const view: RemoteAccessView = { state: "online", handle: "qa", service: "https://toodo.dev" };
    const remote: RemoteBridge = { view: () => view, change: async () => view, redeemGrant: async () => false, relayLink: async () => null };
    const server = await start({ remote });
    const metadata = () =>
      remoteFetch(server, "GET", "/.well-known/oauth-protected-resource/mcp", { host: "qa.toodo.dev" });
    const anonymous = () =>
      remoteFetch(server, "POST", "/mcp", { host: "qa.toodo.dev", "content-type": "application/json" }, "{}");
    expect((await metadata()).status).toBe(404);
    expect((await anonymous()).status).toBe(403);

    const apps = await server.send("POST", "/api/rpc/list_connected_apps", WEB, {});
    expect(apps.body.publicMcpUrl).toBeNull();

    const configured = await start({ publicUrl: "https://toodo.example", remote });
    const own: any = await (await configured.fetch("GET", "/.well-known/oauth-protected-resource/mcp")).json();
    expect(own.resource).toBe("https://toodo.example/mcp");
  });

  test("wrong tokens lock out the forwarded client address alone", async () => {
    const server = await start();
    const from = (ip: string, token: string) =>
      remoteFetch(server, "GET", "/api/devices", { authorization: `Bearer ${token}`, "cf-connecting-ip": ip });
    for (let i = 0; i < MAX_FAILURES; i += 1) expect((await from("203.0.113.7", "nope")).status).toBe(401);
    expect((await from("203.0.113.7", WEB)).status).toBe(429);
    expect((await from("198.51.100.4", WEB)).status).toBe(200);
    expect((await server.fetch("GET", "/api/devices", { token: WEB })).status).toBe(200);
    // Without CF-Connecting-IP, the last X-Forwarded-For entry is the client.
    const forwarded = await remoteFetch(server, "GET", "/api/devices", {
      authorization: `Bearer ${WEB}`,
      "x-forwarded-for": "203.0.113.7, 192.0.2.1",
    });
    expect(forwarded.status).toBe(200);
  });

  test("a browser on it signs in once the command on this machine approves its code", async () => {
    const server = await start();
    const post = (path: string, body: unknown) =>
      remoteFetch(server, "POST", path, { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" }, JSON.stringify(body));
    const approve = (code: string, token: string) => server.fetch("POST", `/api/sign-in/approve/${code}`, { token });

    const started = await post("/api/sign-in", { label: "Phone" });
    expect(started.status).toBe(201);
    const { request, code, commands } = (await started.json()) as { request: string; code: string; commands: Record<string, string> };
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(Object.keys(commands).sort()).toEqual(["linux", "macos", "windows"]);
    for (const command of Object.values(commands)) expect(command).toContain(`${server.url}/api/sign-in/approve/${code}`);
    const waiting = await post("/api/sign-in/wait", { request });
    expect(waiting.status).toBe(202);

    // Only the shared token approves, so a device token taken elsewhere cannot sign in more browsers.
    const other = (await signInDevice(server, { label: "Laptop" })).body.token as string;
    expect((await approve(code, other)).status).toBe(403);
    expect((await approve("AAAA-BBBB-CCCC", WEB)).status).toBe(404);
    const approved = await approve(code.toLowerCase(), WEB);
    expect(approved.status).toBe(200);
    expect(await approved.text()).toContain('signed in "Phone" with full access and a token that expires after 90 days unused');
    const reused = await approve(code, WEB);
    expect(reused.status).toBe(404);
    expect(await reused.text()).toContain("wrong, already used, or expired");

    const signedIn = await post("/api/sign-in/wait", { request });
    expect(signedIn.status).toBe(201);
    const { device, token } = (await signedIn.json()) as { device: { label: string; scope: string; current: boolean }; token: string };
    expect(device).toMatchObject({ label: "Phone", scope: "full", current: true });
    expect((await remoteFetch(server, "GET", "/api/devices", { authorization: `Bearer ${token}` })).status).toBe(200);
    // The device token is handed out once.
    expect((await post("/api/sign-in/wait", { request })).status).toBe(410);

    // Pairing codes no longer sign anything in.
    expect((await remoteFetch(server, "POST", "/api/pairing/redeem", {}, JSON.stringify({ code, label: "Phone" }))).status).toBe(410);
    expect((await server.send("POST", "/api/pairing", WEB, {})).status).toBe(410);

    const big = await remoteFetch(server, "POST", "/api/sign-in", {}, "x".repeat(5000));
    expect(big.status).toBe(413);
  });

  test("one address flooding sign-in starts cannot evict another's, and is rate limited or locked out", async () => {
    const server = await start();
    const from = (ip: string, path: string, body: unknown) =>
      remoteFetch(server, "POST", path, { "content-type": "application/json", "cf-connecting-ip": ip }, JSON.stringify(body));
    const calm = await from("203.0.113.20", "/api/sign-in", { label: "Phone" });
    expect(calm.status).toBe(201);
    const { request, code } = (await calm.json()) as { request: string; code: string };

    for (let i = 0; i < 20; i += 1) expect((await from("203.0.113.21", "/api/sign-in", { label: "Flood" })).status).toBe(201);
    const limited = await from("203.0.113.21", "/api/sign-in", { label: "Flood" });
    expect(limited.status).toBe(429);
    const wait = Number(limited.headers.get("retry-after"));
    expect(wait >= 1 && wait <= 60).toBe(true);

    expect((await from("203.0.113.20", "/api/sign-in/wait", { request })).status).toBe(202);
    expect((await server.fetch("POST", `/api/sign-in/approve/${code}`, { token: WEB })).status).toBe(200);
    expect((await from("203.0.113.20", "/api/sign-in/wait", { request })).status).toBe(201);

    // An address locked out for wrong tokens cannot start sign-ins either.
    for (let i = 0; i < MAX_FAILURES; i += 1) {
      await remoteFetch(server, "GET", "/api/devices", { authorization: "Bearer nope", "cf-connecting-ip": "203.0.113.22" });
    }
    const locked = await from("203.0.113.22", "/api/sign-in", { label: "Phone" });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("a browser signs in with the grant of its toodo.dev sign-in once the service confirms it for this machine", async () => {
    const asked: string[] = [];
    const view: RemoteAccessView = { state: "online", handle: "qa", service: "https://toodo.dev" };
    const remote: RemoteBridge = {
      view: () => view,
      change: async () => view,
      redeemGrant: async (grant) => { asked.push(grant); return grant === "a".repeat(64); },
      relayLink: async () => null,
    };
    const signIn = (server: TestServer, body: unknown) =>
      remoteFetch(server, "POST", "/api/sign-in/account", { "content-type": "application/json", "cf-connecting-ip": "203.0.113.8" }, JSON.stringify(body));
    const server = await start({ remote });
    expect((await signIn(server, { grant: "b".repeat(64), label: "Phone" })).status).toBe(403);
    expect((await signIn(server, { label: "Phone" })).status).toBe(400);
    expect((await signIn(server, { grant: "a".repeat(64), label: "Phone", browserKey: "" })).status).toBe(400);
    const signedIn = await signIn(server, { grant: "a".repeat(64), label: "Phone", browserKey: "ez5v", scope: "read" });
    expect(signedIn.status).toBe(201);
    const { device, token } = (await signedIn.json()) as { device: { id: number; label: string; scope: string }; token: string };
    expect(device).toMatchObject({ label: "Phone", scope: "read" });
    expect((await remoteFetch(server, "GET", "/api/devices", { authorization: `Bearer ${token}` })).status).toBe(200);
    // Another browser of the same kind and name is another device.
    const other = await signIn(server, { grant: "a".repeat(64), label: "Phone", browserKey: "k7qa" });
    expect(other.status).toBe(201);
    expect(((await other.json()) as { device: { id: number } }).device.id).not.toBe(device.id);
    expect(asked).toEqual(["b".repeat(64), "a".repeat(64), "a".repeat(64)]);
    // A server without remote access has no account to check a grant with.
    expect((await signIn(await start(), { grant: "a".repeat(64), label: "Phone" })).status).toBe(404);
  });

  test("GET /api/sign-in/account names the relay host to sign in through only while the link is online, with no token", async () => {
    const bridgeOf = (view: RemoteAccessView): RemoteBridge => ({
      view: () => view,
      change: async () => view,
      redeemGrant: async () => false,
      relayLink: async () => null,
    });
    const service = "https://toodo.dev";
    const host = "a".repeat(26);
    const hostOf = async (server: TestServer) => {
      const answer = await remoteFetch(server, "GET", "/api/sign-in/account", { "cf-connecting-ip": "203.0.113.9" });
      expect(answer.status).toBe(200);
      return ((await answer.json()) as { host: string | null }).host;
    };
    expect(await hostOf(await start())).toBeNull();
    expect(await hostOf(await start({ remote: bridgeOf({ state: "off", service, relayHost: host }) }))).toBeNull();
    expect(await hostOf(await start({ remote: bridgeOf({ state: "online", handle: "qa", service }) }))).toBeNull();
    const linked = await start({ remote: bridgeOf({ state: "online", handle: "qa", service, relayHost: host }) });
    expect(await hostOf(linked)).toBe(host);
    expect(await (await linked.fetch("GET", "/api/sign-in/account")).json()).toEqual({ host });
    expect((await linked.fetch("HEAD", "/api/sign-in/account")).status).toBe(200);
    expect((await linked.fetch("PUT", "/api/sign-in/account")).headers.get("allow")).toBe("GET,HEAD,POST");
  });
});

describe("password sign-in", () => {
  const PASSWORD = "correct horse battery staple";

  async function withPassword(options: { passwordOverPrivateHttp?: boolean } = {}): Promise<TestServer> {
    const server = await start(options);
    writePasswordHash(join(server.dir, WEB_PASSWORD_FILE), await hashPassword(PASSWORD));
    return server;
  }

  /** Signs in from `ip` through a reverse proxy on this machine that took the request over `proto`. */
  const throughProxy = (server: TestServer, ip: string, body: unknown, proto = "https") =>
    server.fetch("POST", "/api/sign-in/password", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-forwarded-for": ip, "x-forwarded-proto": proto },
    });

  const deviceCount = (server: TestServer) => server.send("GET", "/api/devices", WEB, undefined).then(({ body }) => body.length as number);

  test("is off until a password is set", async () => {
    const server = await start();
    expect(await (await server.fetch("GET", "/api/sign-in/password")).json()).toEqual({ enabled: false, available: true });
    expect((await throughProxy(server, "203.0.113.30", { label: "Phone", password: PASSWORD })).status).toBe(404);
    writePasswordHash(join(server.dir, WEB_PASSWORD_FILE), await hashPassword(PASSWORD));
    expect(await (await server.fetch("GET", "/api/sign-in/password")).json()).toEqual({ enabled: true, available: true });
  });

  test("registers a device of its own over HTTPS, which is revoked like any other", async () => {
    const server = await withPassword();
    const signedIn = await throughProxy(server, "203.0.113.30", { label: "Phone", password: PASSWORD, scope: "read", expiresInDays: 30 });
    expect(signedIn.status).toBe(201);
    const { device, token } = (await signedIn.json()) as { device: { id: number; label: string; scope: string; expiresAt: number | null }; token: string };
    expect(device).toMatchObject({ label: "Phone", scope: "read" });
    expect(device.expiresAt).not.toBeNull();
    const listed = await server.send("GET", "/api/devices", token, undefined);
    expect(listed.status).toBe(200);
    expect(listed.body.map((d: { id: number }) => d.id)).toContain(device.id);

    expect((await server.send("POST", `/api/devices/${device.id}/revoke`, WEB, {})).status).toBe(200);
    expect((await server.send("GET", "/api/devices", token, undefined)).status).toBe(401);
    // A browser on this machine needs no proxy.
    const local = await server.fetch("POST", "/api/sign-in/password", { body: JSON.stringify({ label: "Laptop", password: PASSWORD }) });
    expect(local.status).toBe(201);
  });

  test("is refused over plain HTTP from another machine and over the relay", async () => {
    const server = await withPassword();
    const before = await deviceCount(server);
    const plain = await throughProxy(server, "203.0.113.31", { label: "Phone", password: PASSWORD }, "http");
    expect(plain.status).toBe(403);
    expect(await plain.text()).toContain("password sign-in needs HTTPS");
    const relayed = await remoteFetch(
      server,
      "POST",
      "/api/sign-in/password",
      { "content-type": "application/json", "cf-connecting-ip": "203.0.113.31" },
      JSON.stringify({ label: "Phone", password: PASSWORD }),
    );
    expect(relayed.status).toBe(403);
    expect(await deviceCount(server)).toBe(before);
    const state = await server.fetch("GET", "/api/sign-in/password", { headers: { "x-forwarded-for": "203.0.113.31", "x-forwarded-proto": "http" } });
    expect(await state.json()).toEqual({ enabled: true, available: false });
  });

  test("is taken over plain HTTP from a private network, unless that is turned off", async () => {
    const server = await withPassword();
    const lan = { "x-forwarded-for": "192.168.0.20", "x-forwarded-proto": "http" };
    expect(await (await server.fetch("GET", "/api/sign-in/password", { headers: lan })).json()).toEqual({ enabled: true, available: true });
    expect((await throughProxy(server, "192.168.0.20", { label: "Phone", password: PASSWORD }, "http")).status).toBe(201);
    expect((await throughProxy(server, "100.101.102.103", { label: "Tablet", password: PASSWORD }, "http")).status).toBe(201);

    const off = await withPassword({ passwordOverPrivateHttp: false });
    expect(await (await off.fetch("GET", "/api/sign-in/password", { headers: lan })).json()).toEqual({ enabled: true, available: false });
    const refused = await throughProxy(off, "192.168.0.20", { label: "Phone", password: PASSWORD }, "http");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("TOODO_PASSWORD_OVER_HTTP set to off");
    expect((await throughProxy(off, "192.168.0.20", { label: "Phone", password: PASSWORD })).status).toBe(201);
  });

  test("counts attempts per address and in all before checking the password, and leaves the command alone", async () => {
    const server = await withPassword();
    for (let i = 0; i < PASSWORD_ATTEMPTS_PER_PEER; i += 1) {
      expect((await throughProxy(server, "203.0.113.40", { label: "Phone", password: "not the password!" })).status).toBe(403);
    }
    // Locked out, the right password does not get through either.
    const locked = await throughProxy(server, "203.0.113.40", { label: "Phone", password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(14 * 60);
    expect((await throughProxy(server, "203.0.113.41", { label: "Phone", password: PASSWORD })).status).toBe(201);

    // Guesses spread over many addresses, sent at once, meet the limit of every address together.
    const spread = PASSWORD_ATTEMPTS_IN_ALL - PASSWORD_ATTEMPTS_PER_PEER - 1;
    const guesses = await Promise.all(
      Array.from({ length: spread + 5 }, (_, i) => throughProxy(server, `198.51.100.${i + 1}`, { label: "Phone", password: "not the password!" })),
    );
    expect(guesses.filter((guess) => guess.status === 403)).toHaveLength(spread);
    expect(guesses.filter((guess) => guess.status === 429)).toHaveLength(5);
    const everyone = await throughProxy(server, "192.0.2.50", { label: "Phone", password: PASSWORD });
    expect(everyone.status).toBe(429);
    expect(await everyone.text()).toContain("this server");

    expect((await signInDevice(server, { label: "Laptop" })).status).toBe(201);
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
    createdAt: expect.any(Number),
    settings: { completion: false, messages: true, important: true, started: true, finished: false },
    lastFailure: null,
  });
  expect(JSON.stringify(saved.body)).not.toContain(registration.token);
  expect(JSON.stringify(saved.body)).not.toContain([...server.gateway.handles.values()][0]!);
  expect((await server.send("GET", "/api/push", token, undefined)).body).toEqual(saved.body);

  const chosen = await server.send("PUT", "/api/push/settings", token, { completion: true, messages: false });
  expect(chosen.body.platform).toBe("apns");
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
  expect(server.gateway.handles.size).toBe(0);
  expect((await server.send("GET", "/api/push", token, undefined)).body.native).toBeNull();
  expect((await server.send("PUT", "/api/push/native", token, registration)).status).toBe(200);
  expect((await server.send("DELETE", "/api/push/native", token, {})).status).toBe(200);
  expect(server.gateway.handles.size).toBe(0);
  const after = (await server.send("GET", "/api/push", token, undefined)).body;
  expect([after.native, after.subscription]).toEqual([null, null]);
  expect((await server.send("POST", "/api/push/test", token, {})).status).toBe(404);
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
