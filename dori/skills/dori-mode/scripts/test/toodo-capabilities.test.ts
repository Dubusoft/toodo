import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetToodoCapabilities, ToodoMcp, ToodoWriteFailed, type ToodoFetch } from "../src/toodo-client.ts";

let dir = "";
let tokenFile = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "toodo-capabilities-"));
  tokenFile = join(dir, "mcp-token");
  writeFileSync(tokenFile, "tok\n");
  resetToodoCapabilities();
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); resetToodoCapabilities(); });

const tool = (name: string, ...args: string[]) => ({ name, inputSchema: { type: "object", properties: Object.fromEntries(args.map((a) => [a, { type: "string" }])) } });
const NEW_TOOLS = [
  tool("reply_in_chat", "body", "thread_id", "effect_key", "form"), tool("update_thread", "id", "status_line", "status_source"),
  tool("take_pending", "ids"), tool("take_deleted_chat", "ids"), tool("close_chat_actions", "id", "decided_key", "decided_note"),
  tool("set_form_notice", "id", "notice"), tool("put_task_document", "task_id", "name", "source", "body"),
  tool("add_progress_note", "task_id", "note", "kind", "decided_by", "supersedes", "effect_key"),
];
const OLD_TOOLS = [tool("reply_in_chat", "body", "thread_id"), tool("update_thread", "id"), tool("take_pending"), tool("take_deleted_chat"), tool("close_chat_actions", "id"), tool("add_progress_note", "task_id", "note", "kind")];

/** A fake MCP endpoint: `tools/list` answers `server.tools` (or fails), `tools/call` refuses `server.refuse` as an unknown field. */
const fakeMcp = () => {
  const server = { tools: NEW_TOOLS as unknown[], fail: false, refuse: "" };
  const methods: string[] = [];
  const fetch: ToodoFetch = async (url, init) => {
    const request = JSON.parse(String(init.body)) as { id: number; method: string; params: { name?: string } };
    methods.push(`${new URL(url).host} ${request.method}${request.params.name ? ` ${request.params.name}` : ""}`);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    if (request.method === "tools/list") {
      return server.fail ? new Response("down", { status: 503 }) : Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: server.tools } });
    }
    if (server.refuse) {
      return Response.json({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: `Rejected: unknown field \`${server.refuse}\`, expected one of \`id\`` }], isError: true, structuredContent: { error: { kind: "invalidInput", code: "invalidInput", message: "unknown field" } } } });
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "{}" }] } });
  };
  return { server, methods, fetch };
};

test("tools/list is probed once per server URL and reports each capability", async () => {
  const f = fakeMcp();
  const mcp = new ToodoMcp({ url: "http://a:1", tokenFile }, { fetch: f.fetch });
  expect(await mcp.capabilities()).toEqual({
    effectKey: true, statusLine: true, takeIds: true, decided: true, form: true, formNotice: true, taskDocuments: true, keyedDecisions: true,
  });
  // Another client of the same URL reuses the probe.
  expect(await new ToodoMcp({ url: "http://a:1/", tokenFile }, { fetch: f.fetch }).capabilities()).toEqual({
    effectKey: true, statusLine: true, takeIds: true, decided: true, form: true, formNotice: true, taskDocuments: true, keyedDecisions: true,
  });
  expect(f.methods).toEqual(["a:1 tools/list"]);
  f.server.tools = [tool("reply_in_chat", "effect_key"), tool("update_thread", "status_line"), tool("take_pending", "ids"), tool("take_deleted_chat"), tool("add_progress_note", "decided_by")];
  expect(await new ToodoMcp({ url: "http://b:2", tokenFile }, { fetch: f.fetch }).capabilities()).toEqual({
    effectKey: true, statusLine: true, takeIds: false, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
  });
});

test("a URL change, an unknown-field refusal and a failed probe each make the next use probe again", async () => {
  const f = fakeMcp();
  const a = new ToodoMcp({ url: "http://a:1", tokenFile }, { fetch: f.fetch });
  await a.capabilities();
  // The writer URL changed: the old URL's answer is dropped, so going back probes again.
  await new ToodoMcp({ url: "http://b:2", tokenFile }, { fetch: f.fetch }).capabilities();
  await a.capabilities();
  expect(f.methods).toEqual(["a:1 tools/list", "b:2 tools/list", "a:1 tools/list"]);

  // The server was downgraded: a call refused with an unknown field drops the cached answer.
  f.server.tools = OLD_TOOLS;
  f.server.refuse = "effect_key";
  const refused = await a.call("reply_in_chat", { body: "x", thread_id: 1, effect_key: "k" }).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(ToodoWriteFailed);
  expect(await a.capabilities()).toEqual({
    effectKey: false, statusLine: false, takeIds: false, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
  });
  expect(f.methods.slice(3)).toEqual(["a:1 tools/call reply_in_chat", "a:1 tools/list"]);

  // A failed probe answers nothing supported and is not kept.
  resetToodoCapabilities();
  f.server.fail = true;
  expect(await a.capabilities()).toEqual({
    effectKey: false, statusLine: false, takeIds: false, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
  });
  // A caller that must not mistake it for an older server gets the failure.
  await expect(a.probeCapabilities()).rejects.toThrow("HTTP 503");
  f.server.fail = false;
  f.server.tools = NEW_TOOLS;
  expect(await a.capabilities()).toEqual({
    effectKey: true, statusLine: true, takeIds: true, decided: true, form: true, formNotice: true, taskDocuments: true, keyedDecisions: true,
  });
  expect(f.methods.slice(5)).toEqual(["a:1 tools/list", "a:1 tools/list", "a:1 tools/list"]);
});
