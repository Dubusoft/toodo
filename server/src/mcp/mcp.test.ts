import { expect, test } from "bun:test";
import type * as B from "../../../src/lib/api.ts";
import { FIRST_CHANNEL, chatMessageId } from "../domain/chat.ts";
import type { Task } from "../domain/model.ts";
import { createChatAttachment } from "../storage/chat-attachments.ts";
import { chooseChatAction, deleteUserMessage, postUserMessage, submitChatForm } from "../storage/chat.ts";
import type { Storage } from "../storage/storage.ts";
import { memoryStorage, newTask, workspace } from "../storage/storage-fixtures.ts";
import { rustJson } from "../commands/review.ts";
import { VERSION } from "../surface/version.ts";
import { tokenHash } from "../surface/auth.ts";
import { ownerKey, parseScopes, READ_SCOPES, type Scopes } from "../domain/scopes.ts";
import { oauthCreateGrant, oauthRegisterClient, oauthRevokeGrant } from "../storage/oauth.ts";
import { CHAT_INSTRUCTIONS, SKILL } from "./instructions.ts";
import { isLoopback } from "../surface/auth.ts";
import { McpEndpoint, type Backend } from "./mcp.ts";
import TOOL_LIST from "./tools.json" with { type: "json" };
import { TOOLS } from "./tools/index.ts";

type Json = Record<string, any>;

/** An MCP endpoint over `storage` that records what it announces, in public mode at
 * `publicUrl` if one is given. */
function endpoint(storage: Storage, publicUrl: string | null = null) {
  const changed: number[] = [];
  const chat: string[] = [];
  const summaries: B.ReviewSummaryChanged[] = [];
  let workspaces = 0;
  const listeners = new Set<() => void>();
  const changes = () => listeners.forEach((listener) => listener());
  const backend: Backend = {
    storage,
    reader: storage,
    mcp: { url: "http://127.0.0.1:0/mcp", token: "secret", error: null, instance: "0123456789ab", lastRejection: null, lastAgentAt: null },
    publicUrl,
    tasksChanged: (id) => {
      changed.push(id);
      changes();
    },
    workspacesChanged: () => workspaces++,
    reviewSummaryChanged: ({ workspaceId, from, to }) => summaries.push({ workspaceId, from, to }),
    chatChanged: () => chat.push("changed"),
    agentPosted: (message: B.ChatMessage, notice) => chat.push(`posted ${message.body} in ${notice?.channel ?? "quiet"}`),
    agentAwaiting: (notice, latest) => chat.push(`awaiting in ${notice.thread} after ${latest?.body ?? "nothing"}`),
    agentTyping: (at, typing) => chat.push(`typing ${typing} in ${JSON.stringify(at)}`),
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const served = new McpEndpoint(backend, { mcp: "secret", web: "web" });
  return {
    served,
    backend,
    changed,
    summaries,
    chat,
    workspaces: () => workspaces,
    announce: changes,
  };
}

function post(served: McpEndpoint, body: unknown, headers: Record<string, string> = {}, address = "127.0.0.1"): Promise<Response> {
  return served.handle(
    new Request("http://127.0.0.1:47616/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    address,
  );
}

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };

async function rpc(served: McpEndpoint, method: string, params: unknown = {}): Promise<Json> {
  const response = await post(served, { jsonrpc: "2.0", id: 1, method, params });
  expect(response.status).toBe(200);
  return (await response.json()) as Json;
}

async function call(served: McpEndpoint, name: string, args: unknown = {}): Promise<Json> {
  return (await rpc(served, "tools/call", { name, arguments: args })).result;
}

/** The value a successful tool call replied with. */
async function value(served: McpEndpoint, name: string, args: unknown = {}): Promise<any> {
  const result = await call(served, name, args);
  expect(result.isError).toBe(false);
  return JSON.parse(result.content[0].text);
}

function storageWithTask(): [Storage, Task] {
  const storage = memoryStorage();
  const created = storage.createTask(newTask(workspace(storage, "Tasks"), "Add login"));
  return [storage, created];
}

test("The tool list is the Rust server's, every tool of it served", async () => {
  const { served } = endpoint(memoryStorage());
  const listed = (await rpc(served, "tools/list")).result.tools as Array<{ name: string; inputSchema: Json }>;
  expect(listed).toEqual(TOOL_LIST as never);
  expect(listed.map((tool) => tool.name).sort()).toEqual(Object.keys(TOOLS).sort());
  expect(listed).toHaveLength(57);
  const start = listed.find((tool) => tool.name === "start_task");
  expect(start?.inputSchema.properties.agent_command).toBeUndefined();
});

test("A summary of a period is saved from the brief report, announced, and read back", async () => {
  const [storage, task] = storageWithTask();
  const { served, summaries } = endpoint(storage);
  const week = { period: "week", workspace_id: task.workspaceId };
  const brief = await value(served, "review_report", { ...week, format: "brief" });
  expect(brief.contents).toContain(`- #${task.id} [feat] Add login`);
  expect(await value(served, "get_review_summary", week)).toBeNull();

  const refused = await call(served, "save_review_summary", { ...week, lines: [{ text: "Sign-in works." }] });
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("line 1 names no task it rests on");
  expect(summaries).toEqual([]);

  const saved = await value(served, "save_review_summary", {
    ...week,
    lines: [{ text: "Sign-in is planned.", task_ids: [String(task.id)] }, { text: "Nothing is left.", nothing_left: true }],
    topics: [{ name: "Sign-in", task_ids: [task.id] }],
  });
  expect(saved.lines).toEqual([
    { text: "Sign-in is planned.", taskIds: [task.id], nothingLeft: false },
    { text: "Nothing is left.", taskIds: [], nothingLeft: true },
  ]);
  expect(await value(served, "get_review_summary", week)).toEqual(saved);
  expect(summaries).toEqual([{ workspaceId: task.workspaceId, from: brief.from, to: brief.to }]);
});

test("Each lane's report reads back in parts and only a changed document announces a change", async () => {
  const [storage, task] = storageWithTask();
  const { served, changed } = endpoint(storage);
  const put = (source: string, body: string) =>
    value(served, "put_task_document", { task_id: String(task.id), name: "report", source, body });
  const documents = [];
  for (const [source, body] of [["lane:first", "A🌍 first"], ["lane:second", "B🌙 second"]] as const) {
    const { document, changed: written } = await put(source, body);
    expect(written).toBe(true);
    expect(document).toMatchObject({ source, name: "report", revision: 1, length: [...body].length });
    expect(document).not.toHaveProperty("body");
    documents.push(document);
    expect(await put(source, body)).toEqual({ document, changed: false });
  }
  expect(documents[0].id).not.toBe(documents[1].id);
  expect((await value(served, "get_task", { id: task.id })).documents).toEqual(documents);
  for (const [index, document] of documents.entries()) {
    let text = "";
    let offset: number | null = 0;
    do {
      const part = await value(served, "get_task_document", { id: String(document.id), offset, limit: "2" });
      expect(part.document).toEqual(document);
      expect(part.nextOffset).toBe(offset + 2 < document.length ? offset + 2 : null);
      text += part.text;
      offset = part.nextOffset;
    } while (offset !== null);
    expect(text).toBe(index === 0 ? "A🌍 first" : "B🌙 second");
    const { tasks } = await value(served, "search_tasks", { query: index === 0 ? "first" : "second" });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: task.id, document: { id: document.id, name: "report", text } });
  }
  expect(changed).toEqual([task.workspaceId, task.workspaceId]);
  const updated = await put("lane:first", "Updated");
  expect(updated).toMatchObject({ changed: true, document: { id: documents[0].id, revision: 2 } });
  expect(changed).toEqual([task.workspaceId, task.workspaceId, task.workspaceId]);
  for (const args of [{ offset: -1 }, { limit: 0 }]) {
    const error = await call(served, "get_task_document", { id: updated.document.id, ...args });
    expect(error.structuredContent.error.kind).toBe("invalidInput");
  }
});

test("get_task_context sends a task in the length asked for and refuses another", async () => {
  const [storage, task] = storageWithTask();
  storage.setTaskStatus(task.id, "in_progress");
  const { served, changed } = endpoint(storage);
  for (let n = 1; n <= 10; n++) {
    await value(served, "add_progress_note", { task_id: task.id, kind: "decision", note: `${n} "quoted"\n`.repeat(60) });
  }
  const announced = changed.length;
  for (const limit of [undefined, "2000", 24_000]) {
    const reply = await call(served, "get_task_context", { id: String(task.id), limit });
    const { text } = reply.content[0];
    expect(text.length).toBeLessThanOrEqual(Number(limit ?? 8_000));
    expect(JSON.parse(text)).toMatchObject({ id: task.id, title: "Add login", status: "in_progress" });
  }
  const refused = await call(served, "get_task_context", { id: task.id, limit: 1_999 });
  expect(refused.content[0].text).toContain("from 2000 to 24000");
  expect(changed).toHaveLength(announced);
});

test("Files the agent uploaded go onto a task, and get_task lists them", async () => {
  const [storage, task] = storageWithTask();
  const { served, changed } = endpoint(storage);
  const file = createChatAttachment(
    storage.db,
    { fileKey: "k-report", uploader: "agent", name: "report.md", contentType: "text/markdown", size: 5 },
    100,
  );
  const attached = await value(served, "attach_to_task", { task_id: task.id, attachments: [file.id] });
  expect(attached.attachments).toEqual([{ id: file.id, name: "report.md", contentType: "text/markdown", size: 5 }]);
  expect(changed).toEqual([task.workspaceId]);
  expect((await value(served, "get_task", { id: task.id })).attachments).toEqual(attached.attachments);
  const again = await call(served, "attach_to_task", { task_id: task.id, attachments: [file.id] });
  expect(again.isError).toBe(true);
  expect(again.content[0].text).toContain("attached to a message or a task already");
});

test("A ready start records reason and refs and announces the change", async () => {
  const [storage, task] = storageWithTask();
  const { served, changed } = endpoint(storage);
  const started = await value(served, "start_task", { id: task.id, reason: "Ready", refs: ["lane:test"], verbose: true });
  expect(started.status).toBe("in_progress");
  expect(started.refs).toEqual(["lane:test"]);
  expect(started.timeline[1].reason).toBe("Ready");
  for (const field of ["panes", "ranIn", "paneError", "worktreePath"]) expect(started[field]).toBeUndefined();
  expect(changed).toEqual([started.workspaceId]);
  expect((await value(served, "current_task", { ref: "lane:test" })).id).toBe(task.id);
  const missing = await call(served, "current_task", {});
  expect(missing.isError).toBe(true);
  expect(missing.content[0].text).toContain("get_task");
  expect(missing.content[0].text).toContain("ref");
});

test("Review status, pause, and resume go through the task history", async () => {
  const [storage, task] = storageWithTask();
  const { served } = endpoint(storage);
  await value(served, "start_task", { id: task.id });
  const reviewed = await value(served, "update_task", { id: task.id, status: "in_review", refs: ["review:ready"], verbose: true });
  expect(reviewed.status).toBe("in_review");
  expect(reviewed.milestones.reviewAt).not.toBeNull();
  await value(served, "pause_task", { id: task.id, reason: "Waiting" });
  const resumed = await value(served, "resume_task", { id: task.id, note: "Ready again", verbose: true });
  expect(resumed.status).toBe("in_progress");
  expect(resumed.refs).toEqual(["review:ready"]);
  expect(resumed.timeline).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: "planned", reason: "Waiting" }),
    expect.objectContaining({ status: "in_progress", reason: "Ready again" }),
  ]));
  expect(resumed.notes).toEqual([]);
});

test("Task changes reply with a receipt, and with the whole task when verbose", async () => {
  const [storage, task] = storageWithTask();
  const { served, changed } = endpoint(storage);
  const id = task.id;
  const full = async () => (await value(served, "get_task", { id })).task;

  expect(await value(served, "start_task", { id })).toEqual({ id, status: "in_progress", ready: false });
  const noted = await value(served, "add_progress_note", { task_id: id, note: "Plan: log in" });
  const blocked = await value(served, "report_blocker", { task_id: id, note: "Needs a key" });
  const notes = (await full()).notes;
  const open = (note: Json) => ({ id: note.id, closedAt: null, closedBy: null, closedNote: null });
  const receipt = { id, status: "in_progress", ready: false };
  expect([noted, blocked]).toEqual([
    { ...receipt, noteId: notes.length - 2, at: notes.at(-2).at, note: open(notes.at(-2)) },
    { ...receipt, noteId: notes.length - 1, at: notes.at(-1).at, note: open(notes.at(-1)) },
  ]);
  expect(notes.at(-1).body).toBe("Needs a key");

  const added = await value(served, "add_criterion", { task_id: id, text: "Reviewed", kind: "manual" });
  const criterionId = (await full()).criteria.at(-1).id;
  expect(added).toEqual({ id, status: "in_progress", ready: false, criterionId, state: "pending" });
  const checked = await value(served, "check_criterion", { criterion_id: criterionId, evidence: "Approved" });
  expect(checked).toEqual({ id, status: (await full()).status, ready: false, criterionId, state: "met" });
  const extra = await value(served, "add_criterion", { task_id: id, text: "Extra", kind: "manual" });
  expect(await value(served, "remove_criterion", { criterion_id: extra.criterionId, reason: "Not needed" })).toEqual({
    id, status: (await full()).status, ready: false, criterionId: extra.criterionId,
  });

  const updated = await value(served, "update_task", { id, title: "Add sign-in" });
  expect(updated).toEqual({ id, status: (await full()).status, ready: false });
  expect(await value(served, "pause_task", { id, reason: "Waiting" })).toEqual({ id, status: "planned", ready: true });
  const until = "2099-01-01T00:00:00Z";
  expect(await value(served, "wait_task", { id, until })).toEqual({
    id, status: "planned", ready: false, wait: { until: Date.parse(until) / 1000, status: "planned" },
  });
  expect(await value(served, "end_wait", { id })).toEqual({ id, status: "planned", ready: true });
  expect(await value(served, "resume_task", { id })).toEqual({ id, status: "in_progress", ready: false });
  const completed = await value(served, "complete_task", { id });
  expect(completed).toEqual({ id, status: "done", ready: false, resolution: (await full()).resolution });
  expect(completed.resolution).not.toBeNull();
  expect(changed.every((workspace) => workspace === task.workspaceId)).toBe(true);

  // verbose replies with exactly what get_task reads as the task.
  const other = storage.createTask(newTask(workspace(storage, "Other"), "Write docs"));
  const verbose = await value(served, "update_task", { id: other.id, title: "Write the docs", verbose: true });
  expect(verbose).toEqual((await value(served, "get_task", { id: other.id })).task);
  expect(verbose.title).toBe("Write the docs");
});

test("Criteria edits that leave a description behind reply with a notice", async () => {
  const [storage, task] = storageWithTask();
  const { served } = endpoint(storage);
  const id = task.id;
  const keep = { id: (await value(served, "add_criterion", { task_id: id, text: "Reviewed", kind: "manual" })).criterionId };
  const described = await value(served, "update_task", { id, description: "Compare against the old output" });
  expect(described).not.toHaveProperty("notice");
  const criteria = [keep, { text: "Docs updated", kind: "manual" }];

  const receipt = await value(served, "update_task", { id, criteria });
  expect(receipt.notice).toStartWith("The criteria changed but the description did not.");
  const verbose = await value(served, "update_task", { id, criteria: [keep], criteria_reason: "Dropped", verbose: true });
  expect(verbose.notice).toBe(receipt.notice);
  expect(verbose.criteria).toHaveLength(1);

  expect(await value(served, "update_task", { id, criteria: [keep], criteria_reason: "Dropped" })).not.toHaveProperty("notice");
  const rewritten = await value(served, "update_task", { id, description: "Docs only", criteria });
  expect(rewritten).not.toHaveProperty("notice");
  const sameText = await value(served, "update_task", { id, description: "Docs only", criteria: [keep, { text: "Again", kind: "manual" }], criteria_reason: "Reworded" });
  expect(sameText.notice).toBe(receipt.notice);

  const added = await value(served, "add_criterion", { task_id: id, text: "Extra", kind: "manual" });
  expect(added.notice).toBe(receipt.notice);
  expect((await value(served, "remove_criterion", { criterion_id: added.criterionId, reason: "Not needed" })).notice).toBe(receipt.notice);
});

test("Criteria edits of a task without a description reply without a notice", async () => {
  const [storage] = storageWithTask();
  const { served } = endpoint(storage);
  const bare = storage.createTask(newTask(workspace(storage, "Bare"), "No description"));
  expect(bare.description).toBe("");
  const added = await value(served, "add_criterion", { task_id: bare.id, text: "Extra", kind: "manual" });
  expect(added).not.toHaveProperty("notice");
  const updated = await value(served, "update_task", { id: bare.id, criteria: [], criteria_reason: "Dropped", verbose: true });
  expect(updated).not.toHaveProperty("notice");
});

test("JSON tool replies are compact, with estimate amounts kept as floats", async () => {
  const [storage, task] = storageWithTask();
  const { served } = endpoint(storage);
  await value(served, "update_task", { id: task.id, estimate: { unit: "days", amount: 2 } });
  const text = (await call(served, "get_task", { id: task.id })).content[0].text as string;
  expect(text).not.toContain("\n");
  expect(text).toContain('"amount":2.0');
  expect(text).toBe(rustJson(JSON.parse(text)));
});

test("Only requests with the token reach the tools", async () => {
  const { served, backend } = endpoint(memoryStorage());
  const rejected = async (authorization: string | null, reason: string) => {
    const headers: Record<string, string> = authorization === null ? {} : { authorization };
    const request = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(initialize),
    });
    const response = await served.handle(request, "127.0.0.1");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    const text = await response.text();
    expect(text).toContain(reason);
    expect(text).toContain("This is Toodo server instance 0123456789ab.");
    expect(text).not.toContain("secret");
  };
  await rejected(null, "has no Authorization header");
  await rejected("secret", "is not `Bearer <token>`");
  await rejected("Bearer ", "is not `Bearer <token>`");
  await rejected("Bearer secreT", "this server does not accept the token");
  await rejected("Bearer web", "the web sign-in token");
  expect(backend.mcp.lastRejection).toMatchObject({ reason: "web_token", count: 5 });

  const accepted = await post(served, initialize);
  expect(accepted.status).toBe(200);
  const body = (await accepted.json()) as Json;
  expect(body.result.serverInfo).toEqual({ name: "toodo", title: "Toodo (server instance 0123456789ab)", version: VERSION });
  // The scheme is case-insensitive.
  expect((await post(served, initialize, { authorization: "bearer secret" })).status).toBe(200);
  expect(backend.mcp.lastRejection?.count).toBe(5);
});

test("lastAgentAt is set by an admitted request and not by a rejected one", async () => {
  const { served, backend } = endpoint(memoryStorage());
  expect(backend.mcp.lastAgentAt).toBeNull();
  expect((await post(served, initialize, { authorization: "Bearer wrong" })).status).toBe(401);
  expect(backend.mcp.lastAgentAt).toBeNull();
  expect((await post(served, initialize)).status).toBe(200);
  expect(typeof backend.mcp.lastAgentAt).toBe("number");
});

test("An address that keeps sending a wrong token is locked out", async () => {
  const { served } = endpoint(memoryStorage());
  for (let i = 0; i < 20; i++) expect((await post(served, initialize, { authorization: "Bearer wrong" })).status).toBe(401);
  const locked = await post(served, initialize);
  expect(locked.status).toBe(429);
  expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
  expect((await post(served, initialize, {}, "127.0.0.2")).status).toBe(200);
});

test("The skill tool returns the skill text", async () => {
  const { served } = endpoint(memoryStorage());
  const result = await call(served, "read_toodo_skill");
  expect(result).toEqual({ content: [{ type: "text", text: SKILL }], isError: false });
  expect(SKILL.split(/\r?\n/).slice(0, 2)).toEqual(["---", "name: toodo"]);
  expect(TOOLS.import_chat_message).toBeUndefined();
});

test("The agent offers actions, receives the choice, and searches the chat", async () => {
  const storage = memoryStorage();
  const { served } = endpoint(storage);
  const asked = await value(served, "reply_in_chat", {
    body: "Release the build?",
    actions: [{ key: "release", label: "Release", style: "primary" }, { key: "hold", label: "Hold" }],
  });
  expect(asked.actions[1].style).toBe("default");
  const duplicate = await call(served, "reply_in_chat", { body: "Twice", actions: [{ key: "a", label: "A" }, { key: "a", label: "B" }] });
  expect(duplicate.isError).toBe(true);
  chooseChatAction(storage.db, { message: chatMessageId(asked.id), key: "hold", clientId: "k1" }, storage.now());
  const taken = await value(served, "take_pending");
  expect([taken[0].body, taken[0].choiceOf.messageId, taken[0].choiceOf.key]).toEqual(["Hold", asked.id, "hold"]);
  const hits = await value(served, "search_chat", { query: "release BUILD" });
  expect(hits).toHaveLength(1);
  expect([hits[0].message.id, hits[0].channelName]).toEqual([asked.id, "general"]);
});

test("The agent offers a changeable choice and closes its actions", async () => {
  const storage = memoryStorage();
  const { served, chat } = endpoint(storage);
  const plain = await value(served, "reply_in_chat", { body: "Once?", actions: [{ key: "a", label: "A" }] });
  expect([plain.changeable, plain.choices, plain.actionsClosed]).toEqual([false, [], null]);
  const asked = await value(served, "reply_in_chat", {
    body: "Which?",
    actions: [{ key: "a", label: "A" }, { key: "b", label: "B" }],
    changeable: true,
  });
  expect(asked.changeable).toBe(true);
  const id = chatMessageId(asked.id);
  chooseChatAction(storage.db, { message: id, key: "a", clientId: "k1" }, storage.now());
  chooseChatAction(storage.db, { message: id, key: "b", clientId: "k2" }, storage.now());
  const taken = await value(served, "take_pending");
  expect(taken.map((m: { choiceOf: { key: string } }) => m.choiceOf.key)).toEqual(["a", "b"]);
  const before = chat.length;
  const closed = await value(served, "close_chat_actions", { id: asked.id });
  expect(closed.actionsClosed).toEqual({ at: storage.now() });
  expect(closed.choices.map((c: { key: string }) => c.key)).toEqual(["a", "b"]);
  expect(chat.length).toBe(before + 1);
  const missing = await call(served, "close_chat_actions", { id: 999 });
  expect(missing.isError).toBe(true);
});

test("The agent records what it decided itself as it closes its actions", async () => {
  const storage = memoryStorage();
  const { served } = endpoint(storage);
  const actions = [{ key: "d1:1", label: "Ship" }, { key: "d1:2", label: "Hold" }];
  const asked = await value(served, "reply_in_chat", { body: "Ship it?", actions });
  expect(asked.decided).toBeNull();
  expect((await call(served, "close_chat_actions", { id: asked.id, decided_key: "d1:3" })).isError).toBe(true);
  expect((await call(served, "close_chat_actions", { id: asked.id, decided_note: " " })).isError).toBe(true);
  const closed = await value(served, "close_chat_actions", { id: asked.id, decided_key: "d1:2", decided_note: " Hold it. " });
  expect([closed.actionsClosed, closed.decided]).toEqual([{ at: storage.now() }, { key: "d1:2", note: "Hold it." }]);
  // Closing again keeps the first decision, and reading the chat returns it.
  const again = await value(served, "close_chat_actions", { id: asked.id, decided_key: "d1:1" });
  expect(again.decided).toEqual({ key: "d1:2", note: "Hold it." });
  const listed = await value(served, "list_chat");
  const card = listed.find((m: { id: number }) => m.id === asked.id);
  expect(card.decided).toEqual({ key: "d1:2", note: "Hold it." });
});

test("The agent asks a form, receives its answers, and closes it", async () => {
  const storage = memoryStorage();
  const { served } = endpoint(storage);
  const item = { id: "D1", question: "Which?", options: ["A", "B"], recommend: 2, allow_text: true };
  const asked = await value(served, "reply_in_chat", {
    body: "Questions",
    form: { title: "Plan", items: [{ ...item, details: [{ label: "Why", text: "Because" }] }, { id: "D2", question: "How?", options: ["Fast"] }] },
  });
  expect(asked.actions).toEqual([]);
  expect(asked.form).toEqual({
    form: {
      title: "Plan",
      items: [
        { id: "D1", question: "Which?", details: [{ label: "Why", text: "Because" }], options: ["A", "B"], recommend: 2, allowText: true },
        { id: "D2", question: "How?", details: [], options: ["Fast"], recommend: null, allowText: false },
      ],
    },
    draft: [],
    draftAt: null,
    submitted: null,
    notice: null,
  });
  for (const form of [
    { title: "Plan", items: [] },
    { title: "Plan", items: [item, item] },
    { title: "Plan", items: [{ ...item, recommend: 3 }] },
    { title: "Plan", items: [{ ...item, id: "D 1" }] },
    { title: "Plan", items: [{ ...item, options: [] }] },
    { title: "Plan", items: [{ ...item, options: [], recommend: null, allow_text: false }] },
  ]) {
    expect((await call(served, "reply_in_chat", { body: "Bad", form })).isError).toBe(true);
  }
  const answers = [{ item: "D1", choice: null, text: "Mine" }, { item: "D2", choice: 1, text: null }];
  const note = "Ship it Friday";
  submitChatForm(storage.db, { message: chatMessageId(asked.id), answers, clientId: "f1", note }, storage.now());
  const taken = await value(served, "take_pending");
  expect([taken[0].body, taken[0].formOf]).toEqual([
    'Q1 → "Mine"\nQ2 → 1. Fast\nNote → "Ship it Friday"',
    { messageId: asked.id, answers, note },
  ]);
  const closed = await value(served, "close_chat_actions", { id: asked.id });
  expect(closed.actionsClosed).toEqual({ at: storage.now() });
  expect(closed.form.submitted.answerId).toBe(taken[0].id);
});

test("The agent sets and clears a notice on its open form, which announces the change and posts nothing", async () => {
  const storage = memoryStorage();
  const { served, chat } = endpoint(storage);
  const asked = await value(served, "reply_in_chat", {
    body: "Questions",
    form: { title: "Plan", items: [{ id: "D1", question: "Which?", options: ["A", "B"] }] },
  });
  const before = chat.length;
  const noticed = await value(served, "set_form_notice", { id: String(asked.id), notice: " Went on without it. " });
  expect([noticed.form.notice, noticed.actionsClosed]).toEqual(["Went on without it.", null]);
  expect(chat.length).toBe(before + 1);
  expect(await value(served, "list_chat")).toEqual([noticed]);

  const blank = await call(served, "set_form_notice", { id: asked.id, notice: " " });
  expect(JSON.stringify(blank)).toContain("it must be 1 to 500 characters, not 0");
  // Leaving the notice out is a mistake, not a way to clear it.
  expect(JSON.stringify(await call(served, "set_form_notice", { id: asked.id }))).toContain("missing field `notice`");
  expect(chat.length).toBe(before + 1);

  expect((await value(served, "set_form_notice", { id: asked.id, notice: null })).form.notice).toBeNull();
  await value(served, "close_chat_actions", { id: asked.id });
  expect((await call(served, "set_form_notice", { id: asked.id, notice: "Late" })).isError).toBe(true);
});

test("A form item with no options takes a text answer and refuses a choice", async () => {
  const storage = memoryStorage();
  const { served } = endpoint(storage);
  const asked = await value(served, "reply_in_chat", {
    body: "Question",
    form: { title: "Ask", items: [{ id: "Q1", question: "What should the lane call it?", options: [], allow_text: true }] },
  });
  expect(asked.form.form.items).toEqual([
    { id: "Q1", question: "What should the lane call it?", details: [], options: [], recommend: null, allowText: true },
  ]);
  const refused = await call(served, "reply_in_chat", {
    body: "Bad",
    form: { title: "Ask", items: [{ id: "Q1", question: "Name?", options: [] }] },
  });
  expect(JSON.stringify(refused)).toContain("has no options, so it must take a text answer");
  const code = { id: "Q1", question: "Which code?", options: [], allow_text: true, one_time: true };
  const oneTime = await value(served, "reply_in_chat", { body: "Code", form: { title: "Sign in", items: [code] } });
  expect(oneTime.form.form.items[0].oneTime).toBe(true);
  const mixed = await call(served, "reply_in_chat", { body: "Bad", form: { title: "Sign in", items: [{ ...code, options: ["A"] }] } });
  expect(JSON.stringify(mixed)).toContain("asks for a one-time value");

  expect(() =>
    submitChatForm(
      storage.db,
      { message: chatMessageId(asked.id), answers: [{ item: "Q1", choice: 1, text: null }], clientId: "c1", note: null },
      storage.now(),
    ),
  ).toThrow();
  const answers = [{ item: "Q1", choice: null, text: "Ledger" }];
  submitChatForm(storage.db, { message: chatMessageId(asked.id), answers, clientId: "t1", note: null }, storage.now());
  const taken = await value(served, "take_pending");
  expect([taken[0].body, taken[0].formOf]).toEqual(['Q1 → "Ledger"', { messageId: asked.id, answers, note: null }]);
});

test("A form keeps the description under each option, given one per option", async () => {
  const storage = memoryStorage();
  const { served } = endpoint(storage);
  const item = { id: "D1", question: "Which?", options: ["A", "B", "C"] };
  const asked = await value(served, "reply_in_chat", {
    body: "Questions",
    form: {
      title: "Plan",
      items: [
        { ...item, option_descriptions: [" Fast but risky. ", null, "Slow.\nSafe."] },
        { ...item, id: "D2", option_descriptions: [null, null, null] },
        { ...item, id: "D3" },
      ],
    },
  });
  const [described, allNull, plain] = asked.form.form.items;
  expect(described.optionDescriptions).toEqual(["Fast but risky.", null, "Slow.\nSafe."]);
  expect("optionDescriptions" in allNull).toBe(false);
  expect("optionDescriptions" in plain).toBe(false);
  // Read back from the database.
  const closed = await value(served, "close_chat_actions", { id: asked.id });
  expect(closed.form.form.items).toEqual(asked.form.form.items);

  for (const option_descriptions of [["Only one"], ["A", "B", "C", "D"], ["", null, null], ["x".repeat(8001), null, null]]) {
    const refused = await call(served, "reply_in_chat", { body: "Bad", form: { title: "Plan", items: [{ ...item, option_descriptions }] } });
    expect(refused.isError).toBe(true);
  }
  const mismatch = await call(served, "reply_in_chat", {
    body: "Bad",
    form: { title: "Plan", items: [{ ...item, option_descriptions: ["Only one"] }] },
  });
  expect(JSON.stringify(mismatch)).toContain("give one description per option, or null for an option without one");
});

test("The agent peeks and takes the messages people deleted", async () => {
  const storage = memoryStorage();
  const general = { kind: "channel", id: FIRST_CHANNEL } as const;
  const first = postUserMessage(storage.db, { place: general, body: "Oops", clientId: "c1", attachments: [], replyTo: null }, storage.now());
  const second = postUserMessage(storage.db, { place: general, body: "Typo", clientId: "c2", attachments: [], replyTo: null }, storage.now());
  deleteUserMessage(storage.db, first.id, 100);
  deleteUserMessage(storage.db, second.id, 200);
  const { served } = endpoint(storage);
  const recorded = [
    { id: first.id, channelId: FIRST_CHANNEL, threadId: null, deletedAt: 100 },
    { id: second.id, channelId: FIRST_CHANNEL, threadId: null, deletedAt: 200 },
  ];
  expect(await value(served, "peek_deleted_chat")).toEqual(recorded);
  expect(await value(served, "peek_deleted_chat")).toEqual(recorded);
  expect(await value(served, "take_deleted_chat")).toEqual(recorded);
  expect(await value(served, "take_deleted_chat")).toEqual([]);
  expect(await value(served, "peek_deleted_chat")).toEqual([]);
});

test("Chat tools take, acknowledge, and answer messages and announce each step", async () => {
  const storage = memoryStorage();
  const general = { kind: "channel", id: FIRST_CHANNEL } as const;
  const hi = postUserMessage(storage.db, { place: general, body: "Hi", clientId: "c1", attachments: [], replyTo: null }, storage.now());
  const later = postUserMessage(storage.db, { place: general, body: "Also", clientId: "c2", attachments: [], replyTo: null }, storage.now());
  const { served, chat } = endpoint(storage);
  const peeked = await value(served, "peek_pending");
  expect(peeked).toHaveLength(2);
  expect(peeked[0].deliveredAt).toBeNull();
  const taken = await value(served, "take_pending");
  expect(taken[0].id).toBe(hi.id);
  expect(taken[0].deliveredAt).not.toBeNull();
  expect(await value(served, "take_pending")).toEqual([]);
  const acked = await value(served, "ack_chat", { ids: [hi.id] });
  expect(acked[0].ackedAt).not.toBeNull();
  await value(served, "set_typing", { typing: true });
  await value(served, "set_typing", { typing: true, thread_id: 4 });
  const both = await call(served, "set_typing", { typing: true, channel_id: 1, thread_id: 4 });
  expect(both.structuredContent.error.code).toBe("invalidInput");
  const reply = await value(served, "reply_in_chat", { body: "Hello", handles: [hi.id] });
  expect(reply.author).toBe("agent");
  const handled = await value(served, "mark_chat_handled", { id: later.id, reply_id: reply.id });
  expect(handled.handledReplyId).toBe(reply.id);
  const listed = await value(served, "list_chat", {});
  expect(listed[0].handledReplyId).toBe(reply.id);
  expect(chat).toEqual([
    "changed",
    "changed",
    'typing true in {"channel":1}',
    'typing true in {"thread":4}',
    "posted Hello in general",
    "changed",
  ]);
  const refused = await call(served, "ack_chat", { ids: [reply.id] });
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent.error.code).toBe("rejected");
});

test("Thread tools open a task's thread in the first channel and close it, which keeps it listed", async () => {
  const [storage, task] = storageWithTask();
  const { served, chat } = endpoint(storage);
  const work = await value(served, "create_channel", { name: "#work" });
  expect(work.name).toBe("work");
  // A thread follows a task and opens in the first channel; no channel is chosen for it.
  expect((await call(served, "create_thread", { title: "Deploy" })).isError).toBe(true);
  expect((await call(served, "create_thread", { channel_id: work.id, title: "Deploy", task_id: task.id })).isError).toBe(true);
  const thread = await value(served, "create_thread", { title: "Deploy", task_id: task.id });
  expect([thread.status, thread.channelId, thread.taskId]).toEqual(["open", 1, task.id]);
  const posted = await value(served, "reply_in_chat", { body: "Starting", thread_id: thread.id });
  expect([posted.channelId, posted.threadId]).toEqual([1, thread.id]);
  expect((await value(served, "update_thread", { id: thread.id, status: "closed" })).status).toBe("closed");
  const listed = await value(served, "list_threads", {});
  expect(listed.map((t: { id: number; status: string }) => [t.id, t.status])).toEqual([[thread.id, "closed"]]);
  expect(listed[0].closedAt).not.toBeNull();
  // Threads are open or closed; the archived status and its filter of earlier versions are refused.
  const archive = await call(served, "update_thread", { id: thread.id, status: "archived" });
  expect([archive.isError, archive.content[0].text]).toEqual([true, expect.stringContaining("unknown variant `archived`")]);
  const withArchived = await call(served, "list_threads", { include_archived: true });
  expect([withArchived.isError, withArchived.content[0].text]).toEqual([true, expect.stringContaining("unknown field `include_archived`")]);
  const refused = await call(served, "reply_in_chat", { body: "Late", thread_id: thread.id });
  expect(refused.structuredContent.error.code).toBe("rejected");
  const both = await call(served, "reply_in_chat", { body: "Hi", channel_id: 1, thread_id: thread.id });
  expect(both.isError).toBe(true);
  expect(chat).toEqual(["changed", "changed", "posted Starting in general", "changed"]);
});

test("Thread tools set, list, and clear the waiting mark and announce both changes", async () => {
  const [storage, task] = storageWithTask();
  const { served, chat } = endpoint(storage);
  const created = await value(served, "create_thread", { title: "Deploy", task_id: task.id });
  expect(created.awaitingAt).toBeNull();

  const marked = await value(served, "update_thread", { id: created.id, awaiting: true });
  expect(marked.awaitingAt).toBe(storage.now());
  expect(await value(served, "list_threads")).toEqual([marked]);
  // Marking a thread that already waits announces no new wait.
  expect((await value(served, "update_thread", { id: created.id, awaiting: true })).awaitingAt).toBe(marked.awaitingAt);

  const cleared = await value(served, "update_thread", { id: created.id, title: "Deploy approved", awaiting: false });
  expect(cleared).toMatchObject({ title: "Deploy approved", awaitingAt: null });
  expect(chat).toEqual(["changed", "awaiting in Deploy after nothing", "changed", "changed", "changed"]);
});

test("update_thread keeps the question a thread waits on, on one line, and refuses one without the wait", async () => {
  const [storage, task] = storageWithTask();
  const { served } = endpoint(storage);
  const created = await value(served, "create_thread", { title: "Deploy", task_id: task.id });
  const marked = await value(served, "update_thread", { id: created.id, awaiting: true, question: " [decision d1]\n Which path? " });
  expect(marked.awaitingQuestion).toBe("[decision d1] Which path?");
  await value(served, "reply_in_chat", { body: "Still working on the rest", thread_id: created.id });
  expect(await value(served, "list_threads")).toEqual([
    expect.objectContaining({ awaitingQuestion: "[decision d1] Which path?", lastMessage: "Still working on the rest" }),
  ]);

  for (const args of [{ question: "Which path?" }, { awaiting: false, question: "Which path?" }, { awaiting: true, question: " " }, { awaiting: true, question: "x".repeat(501) }]) {
    const refused = await call(served, "update_thread", { id: created.id, ...args });
    expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringContaining("question")]);
  }
  expect((await value(served, "update_thread", { id: created.id, awaiting: false })).awaitingQuestion).toBeNull();
});

test("update_thread leaves a waiting thread open and reopens a closed one marked waiting", async () => {
  const [storage, task] = storageWithTask();
  const { served } = endpoint(storage);
  const created = await value(served, "create_thread", { title: "Deploy", task_id: task.id });
  await value(served, "update_thread", { id: created.id, awaiting: true });
  const kept = await value(served, "update_thread", { id: created.id, status: "closed" });
  expect([kept.status, kept.closedAt]).toEqual(["open", null]);
  const closed = await value(served, "update_thread", { id: created.id, status: "closed", awaiting: false });
  expect(closed.status).toBe("closed");
  const reopened = await value(served, "update_thread", { id: created.id, awaiting: true });
  expect([reopened.status, reopened.closedAt]).toEqual(["open", null]);
});

test("A task id sent as a string reaches the tool", async () => {
  const [storage, task] = storageWithTask();
  const { served } = endpoint(storage);
  expect((await value(served, "get_task", { id: String(task.id) })).task.title).toBe("Add login");
  const rejected = await call(served, "get_task", { id: "login" });
  expect(rejected.isError).toBe(true);
  expect(rejected.content[0].text).toStartWith('InvalidInput: id must be a whole number such as 12 or "12", not "login"');
  expect(rejected.structuredContent.error.code).toBe("invalidArguments");
  const missing = await call(served, "get_task", { id: 999 });
  expect(missing.structuredContent.error).toEqual({ code: "taskNotFound", kind: "notFound", message: "task 999 does not exist" });
});

test("A decision is replaced, withdrawn, and adopted again, and a repeated effect_key writes nothing", async () => {
  const [storage, task] = storageWithTask();
  const { served, changed } = endpoint(storage);
  const task_id = task.id;
  const decide = (note: string, extra: object) =>
    value(served, "add_progress_note", { task_id, kind: "decision", note, decided_by: "owner", ...extra });
  const notes = async (): Promise<Json[]> => (await value(served, "get_task", { id: task_id })).task.notes;
  const standing = async () => (await notes()).filter((note) => note.closedAt === null).map((note) => note.id);

  const blue = await decide("Use blue", { effect_key: "run-1:1" });
  storage.setClock(() => 200);
  // IDs are numbers or numeric strings, as in the other tools.
  const red = await decide("Use red", { effect_key: "run-1:2", supersedes: String(blue.note.id) });
  expect((await notes())[0]).toEqual({
    id: blue.note.id, kind: "decision", body: "Use blue", at: 100, author: "agent", decidedBy: "owner",
    closedAt: 200, closedBy: red.note.id, closedNote: null,
  });
  expect(await standing()).toEqual([red.note.id]);

  const withdrawn = await value(served, "close_note", { task_id, note_id: red.note.id, note: " Low contrast " });
  expect(withdrawn).toEqual({
    id: task_id, status: "planned", ready: true, noteId: 1, at: 200,
    note: { id: red.note.id, closedAt: 200, closedBy: null, closedNote: "Low contrast" },
  });
  expect(await standing()).toEqual([]);
  const again = await decide("Use red", { effect_key: "run-1:3" });
  expect(await standing()).toEqual([again.note.id]);

  const before = await notes();
  const announced = changed.length;
  const replayed = await decide("Use red", { effect_key: "run-1:2", supersedes: blue.note.id });
  expect(replayed).toEqual({ ...withdrawn, replayed: true });
  const verbose = await decide("Use red", { effect_key: "run-1:3", verbose: true });
  expect([verbose.replayed, verbose.notes]).toEqual([true, before]);
  expect(await notes()).toEqual(before);
  expect(changed).toHaveLength(announced);
});

test("A blocker stays open past a progress note until it is closed or the task resumes", async () => {
  const [storage, task] = storageWithTask();
  const { served } = endpoint(storage);
  const id = task.id;
  await value(served, "start_task", { id });
  const access = await value(served, "report_blocker", { task_id: id, note: "Needs access" });
  const key = await value(served, "report_blocker", { task_id: id, note: "Needs a key" });
  await value(served, "add_progress_note", { task_id: id, note: "Asked for both" });
  const blockers = async () => {
    const { notes } = (await value(served, "get_task", { id })).task;
    return notes.filter((note: Json) => note.kind === "blocker").map((note: Json) => note.closedAt);
  };
  expect(await blockers()).toEqual([null, null]);
  storage.setClock(() => 200);
  await value(served, "close_note", { task_id: id, note_id: access.note.id });
  expect(await blockers()).toEqual([200, null]);
  await value(served, "pause_task", { id, reason: "Waiting for the key" });
  expect(await blockers()).toEqual([200, null]);
  storage.setClock(() => 300);
  const resumed = await value(served, "resume_task", { id, verbose: true });
  expect(resumed.notes.find((note: Json) => note.id === key.note.id).closedAt).toBe(300);
  // A pause and a resume add no note: the notes are the three the agent wrote.
  expect(resumed.notes.map((note: Json) => note.author)).toEqual(["agent", "agent", "agent"]);
});

test("A refused note change says what to do instead and writes nothing", async () => {
  const [storage, task] = storageWithTask();
  const { served, changed } = endpoint(storage);
  const task_id = task.id;
  const progress = await value(served, "add_progress_note", { task_id, note: "Drafted" });
  const decision = await value(served, "add_progress_note", { task_id, kind: "decision", note: "Use blue" });
  await value(served, "close_note", { task_id, note_id: decision.note.id });
  const before = await value(served, "get_task", { id: task_id });
  const announced = changed.length;
  const refusals: [string, object, string, string][] = [
    ["add_progress_note", { note: "x", decided_by: "owner" }, "rejected", "use kind decision"],
    ["add_progress_note", { note: "x", supersedes: decision.note.id }, "rejected", "use kind decision"],
    ["add_progress_note", { note: "x", kind: "decision", supersedes: decision.note.id }, "rejected", "omit supersedes"],
    ["add_progress_note", { note: "x", effect_key: " " }, "invalidInput", "or omit it"],
    ["close_note", { note_id: progress.note.id }, "rejected", "choose an open blocker or decision"],
    ["close_note", { note_id: decision.note.id }, "rejected", "add a new note"],
    ["close_note", { note_id: 999 }, "rejected", `get_task ${task_id}`],
  ];
  for (const [name, args, kind, remedy] of refusals) {
    const refused = await call(served, name, { task_id, ...args });
    expect(refused.structuredContent.error.kind).toBe(kind);
    expect(refused.content[0].text).toContain(remedy);
  }
  const unknown = await call(served, "add_progress_note", { task_id, note: "x", kind: "decision", decided_by: "someone" });
  expect(unknown.isError).toBe(true);
  expect(await value(served, "get_task", { id: task_id })).toEqual(before);
  expect(changed).toHaveLength(announced);
});

test("Arguments that do not fit the tool fail with the serde message", async () => {
  const { served } = endpoint(memoryStorage());
  expect(await call(served, "get_task", {})).toEqual({
    content: [{ type: "text", text: "failed to deserialize parameters: missing field `id`" }],
    isError: true,
  });
  const unknown = await call(served, "check_criterion", { criterion_id: 1, bogus: 1 });
  expect(unknown.content[0].text).toBe(
    "failed to deserialize parameters: unknown field `bogus`, expected one of `task_id`, `criterion_id`, `id`, `met`, `evidence`, `verbose`",
  );
  expect((await rpc(served, "tools/call", { name: "no_such_tool", arguments: {} })).error).toEqual({ code: -32602, message: "tool not found" });
});

/** A task that depends on `storageWithTask`'s, served by an endpoint. */
function endpointWithDependent() {
  const [storage, task] = storageWithTask();
  const tasks = storage.getWorkspace(task.workspaceId);
  if (tasks === null) throw new Error("the workspace of the task exists");
  const dependent = storage.createTask(newTask(tasks, "Add logout"));
  storage.addDependency(dependent.id, task.id);
  return { ...endpoint(storage), storage, task, dependent };
}

test("Tasks that are not done are resources", async () => {
  const { served, task, dependent } = endpointWithDependent();
  const taskUri = `toodo://tasks/${task.id}`;
  const dependentUri = `toodo://tasks/${dependent.id}`;
  const listed = (await rpc(served, "resources/list")).result.resources as Json[];
  expect(listed.map((resource) => resource.uri)).toEqual([taskUri, dependentUri]);
  expect(listed[0]).toEqual({ uri: taskUri, name: `task-${task.id}`, title: `#${task.id} Add login`, mimeType: "application/json" });
  const templates = (await rpc(served, "resources/templates/list")).result.resourceTemplates as Json[];
  expect(templates.map((template) => template.uriTemplate)).toEqual(["toodo://tasks/{task_id}"]);
  const read = (await rpc(served, "resources/read", { uri: dependentUri })).result.contents[0];
  expect(read.uri).toBe(dependentUri);
  expect(JSON.parse(read.text)).toEqual(await value(served, "get_task", { id: dependent.id }));
  const missing = await rpc(served, "resources/read", { uri: "toodo://tasks/999" });
  expect(missing.error.code).toBe(-32002);
  expect(missing.error.message).toContain("search_tasks");
});

test("Initialize does not offer resource subscriptions", async () => {
  const { served } = endpointWithDependent();
  const body = (await (await post(served, initialize)).json()) as Json;
  expect(body.result.capabilities).toEqual({ resources: {}, tools: {} });
});

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** The messages of an event stream, one at a time, each within a second. */
function messages(response: Response): () => Promise<Json> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return async () => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").find((line) => line.startsWith("data: "));
        if (data !== undefined) return JSON.parse(data.slice(6)) as Json;
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("no message within a second")), 1000);
        }),
      ]).finally(() => clearTimeout(timer));
      if (chunk.done) throw new Error("the stream ended");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
}

test("A listen stream reports a completed dependency", async () => {
  const { served, storage, task, dependent, announce } = endpointWithDependent();
  const dependentUri = `toodo://tasks/${dependent.id}`;
  const closed = new AbortController();
  const response = await served.handle(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      signal: closed.signal,
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "subscriptions/listen",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "subscriptions/listen",
        params: {
          _meta: META,
          notifications: { resourceSubscriptions: [dependentUri, "https://example.com/elsewhere"], resourcesListChanged: true },
        },
      }),
    }),
    "127.0.0.1",
  );
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const next = messages(response);
  const acknowledged = await next();
  expect(acknowledged.method).toBe("notifications/subscriptions/acknowledged");
  expect(acknowledged.params.notifications).toEqual({ resourceSubscriptions: [dependentUri], resourcesListChanged: true });

  storage.setTaskStatus(task.id, "in_progress");
  storage.completeTask(task.id, "Shipped", []);
  announce();

  const updated = await next();
  expect(updated.method).toBe("notifications/resources/updated");
  expect(updated.params).toEqual({ _meta: { "io.modelcontextprotocol/subscriptionId": 7 }, uri: dependentUri });
  expect((await next()).method).toBe("notifications/resources/list_changed");
  closed.abort();
});

test("A request of the 2026-07-28 protocol carries its version and method in headers", async () => {
  const { served } = endpoint(memoryStorage());
  const request = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_workspaces", arguments: {}, _meta: META } };
  const headers = { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" };
  const missingName = await post(served, request, headers);
  expect(missingName.status).toBe(400);
  expect(((await missingName.json()) as Json).error).toEqual({ code: -32020, message: "missing required Mcp-Name header for `tools/call`" });
  const called = await post(served, request, { ...headers, "mcp-name": "list_workspaces" });
  expect(await called.json()).toEqual({
    jsonrpc: "2.0",
    id: 2,
    result: { resultType: "complete", content: [{ type: "text", text: "[]" }], isError: false },
  });
  const ping = await post(served, { jsonrpc: "2.0", id: 3, method: "ping", params: { _meta: META } }, { ...headers, "mcp-method": "ping" });
  expect(ping.status).toBe(404);
  const discovered = await post(served, { jsonrpc: "2.0", id: 4, method: "server/discover", params: { _meta: META } }, { ...headers, "mcp-method": "server/discover" });
  const discovery = ((await discovered.json()) as Json).result;
  expect(discovery.capabilities).toEqual({ resources: { subscribe: true, listChanged: true }, tools: {} });
  expect(discovery._meta["io.modelcontextprotocol/serverInfo"].version).toBe(VERSION);
});

test("Transport checks answer as rmcp does", async () => {
  const { served } = endpoint(memoryStorage());
  expect((await post(served, initialize, { accept: "application/json" })).status).toBe(406);
  expect((await post(served, initialize, { "content-type": "text/plain" })).status).toBe(415);
  const malformed = await post(served, "{not json");
  expect([malformed.status, await malformed.text()]).toEqual([415, "fail to deserialize request body key must be a string at line 1 column 2"]);
  expect((await post(served, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  const unknownVersion = await post(served, { jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "1999-01-01" });
  expect([unknownVersion.status, await unknownVersion.text()]).toEqual([400, "Bad Request: Unsupported MCP-Protocol-Version: 1999-01-01"]);
  const get = await served.handle(new Request("http://127.0.0.1/mcp", { headers: { authorization: "Bearer secret" } }), "127.0.0.1");
  expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
  const rebound = await served.handle(
    new Request("http://evil.example/mcp", { method: "POST", headers: { authorization: "Bearer secret", host: "evil.example" }, body: "{}" }),
    "127.0.0.1",
  );
  expect(rebound.status).toBe(403);
});

test("Loopback addresses are those of this machine", () => {
  for (const address of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) expect(isLoopback(address)).toBe(true);
  for (const address of ["192.0.2.1", "::ffff:192.0.2.1", "10.0.0.1", null]) expect(isLoopback(address)).toBe(false);
});

test("Only loopback peers are served, an IPv4 one mapped into IPv6 included", async () => {
  const { served } = endpoint(memoryStorage());
  const remote = await post(served, initialize, {}, "192.0.2.1");
  expect(remote.status).toBe(403);
  expect(await remote.text()).toContain("TOODO_PUBLIC_URL");
  expect((await post(served, initialize, {}, "::ffff:127.0.0.1")).status).toBe(200);
});

test("In public mode chat apps reach the tools their OAuth grant allows from anywhere", async () => {
  const storage = memoryStorage();
  const { served } = endpoint(storage, "https://toodo.example:8443");
  const grant = (token: string, scopes: Scopes) => {
    const client = {
      clientId: `client-${token}`,
      secretHash: null,
      clientName: "Test app",
      redirectUris: ["https://client.example/callback"],
      authMethod: "none",
      createdAt: 1,
    };
    oauthRegisterClient(storage.db, client, storage.now());
    const tokens = { accessHash: tokenHash(token), refreshHash: tokenHash(`${token}-refresh`) };
    return oauthCreateGrant(storage.db, { owner: ownerKey("test-owner"), client, scopes, tokens }, storage.now());
  };
  const readGrant = grant("read-access", READ_SCOPES);
  grant("write-access", parseScopes("toodo.write"));
  const send = (token: string | null, body: unknown, host = "toodo.example:8443", extra: Record<string, string> = {}) =>
    served.handle(
      new Request(`https://${host}/mcp`, {
        method: "POST",
        headers: {
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...extra,
        },
        body: JSON.stringify(body),
      }),
      "192.0.2.1",
    );
  const rpcAs = async (token: string, method: string, params: unknown = {}) => {
    const response = await send(token, { jsonrpc: "2.0", id: 1, method, params });
    expect(response.status).toBe(200);
    return ((await response.json()) as Json).result;
  };
  const toolList = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  for (const host of ["toodo.example", "toodo.example:8443", "localhost", "127.0.0.1"]) {
    expect((await send("secret", toolList, host)).status).toBe(200);
  }
  expect((await send("secret", toolList, "other.example")).status).toBe(403);

  const anonymous = await send(null, initialize);
  expect(anonymous.status).toBe(401);
  expect(anonymous.headers.get("www-authenticate")).toBe(
    'Bearer resource_metadata="https://toodo.example:8443/.well-known/oauth-protected-resource/mcp"',
  );
  expect((await send("unknown", initialize)).headers.get("www-authenticate")).toEndWith(', error="invalid_token"');
  const chat = (await (await send("read-access", initialize)).json()) as Json;
  expect(chat.result.instructions).toBe(CHAT_INSTRUCTIONS);
  expect(chat.result.instructions).not.toContain("Call current_task");
  // Apps on the 2026-07-28 protocol discover the server instead, and get the same text.
  const discover = { jsonrpc: "2.0", id: 2, method: "server/discover", params: { _meta: META } };
  const discovered = await send("read-access", discover, undefined, { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" });
  expect(((await discovered.json()) as Json).result.instructions).toBe(CHAT_INSTRUCTIONS);

  const names = async (token: string) =>
    new Set(((await rpcAs(token, "tools/list")).tools as Json[]).map((tool) => tool.name as string));
  const read = await names("read-access");
  const READ = ["read_toodo_skill", "list_workspaces", "list_tasks", "search_tasks", "get_task",
    "get_task_context", "get_task_document", "review_report", "get_review_summary"];
  expect(read).toEqual(new Set(READ));
  const all = await names("secret");
  expect(all).toEqual(new Set(TOOL_LIST.map((tool) => tool.name)));
  const write = await names("write-access");
  expect(write).toEqual(
    new Set([
      ...READ,
      ...["create_workspace", "create_task", "create_plan", "update_task", "move_task", "add_dependency"],
      ...["remove_dependency", "add_related", "remove_related", "add_criterion", "remove_criterion"],
      ...["check_criterion", "add_progress_note", "report_blocker", "close_note", "pause_task", "wait_task"],
      "put_task_document",
      "save_review_summary",
    ]),
  );
  const localOnly = ["current_task", "start_task", "resume_task", "end_wait", "update_workspace", "archive_workspace", "complete_task", "conclude_task", "delete_task", "delete_done_tasks", "reopen_task"];
  for (const name of [...localOnly, "create_thread"]) {
    expect(write.has(name)).toBe(false);
    expect(all.has(name)).toBe(true);
    const refused = await rpcAs("write-access", "tools/call", { name, arguments: {} });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("local-only");
    expect(refused.structuredContent.error.code).toBe("notPermitted");
  }
  const callAs = (token: string, name: string, args: unknown) => rpcAs(token, "tools/call", { name, arguments: args });
  const refused = await callAs("read-access", "create_task", {});
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("toodo.write");
  expect((await callAs("read-access", "read_toodo_skill", {})).content[0].text).toBe(CHAT_INSTRUCTIONS);
  for (const extra of [{ clone_url: "https://example.com/repo" }, { init: true }, { source: "github" }]) {
    const rejected = await callAs("write-access", "create_workspace", { name: "Planning", ...extra });
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0].text).toContain("name");
  }
  const created = await callAs("write-access", "create_workspace", { name: "Planning" });
  expect(created.isError).toBe(false);
  const workspace = JSON.parse(created.content[0].text);
  const task = await callAs("write-access", "create_task", { workspace_id: workspace.id, task_type: "feat", title: "Plan the feature" });
  expect(task.isError).toBe(false);
  const report = { task_id: JSON.parse(task.content[0].text).id, name: "report", body: "Ready" };
  const denied = await callAs("read-access", "put_task_document", report);
  expect(denied.structuredContent.error.code).toBe("notPermitted");
  const saved = await callAs("write-access", "put_task_document", report);
  const { document } = JSON.parse(saved.content[0].text);
  expect(document.source).toBe("");
  const part = await callAs("read-access", "get_task_document", { id: document.id });
  expect(JSON.parse(part.content[0].text)).toEqual({ document, text: report.body, nextOffset: null });
  expect((await rpcAs("read-access", "resources/list")).resources).toHaveLength(1);

  oauthRevokeGrant(storage.db, readGrant, storage.now());
  const revoked = await send("read-access", initialize);
  expect(revoked.status).toBe(401);
  expect(revoked.headers.get("www-authenticate")).toContain('error="invalid_token"');
});

test("no MCP tool reads or changes Dori secrets: they stay on the web app's /api/dori/secrets", () => {
  for (const tool of TOOL_LIST) expect(`${tool.name} ${tool.description}`).not.toMatch(/secret/i);
});

test("The wire replies of text() and json() carry exactly these content types", async () => {
  const { served } = endpoint(memoryStorage());
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => served.handle(request, "127.0.0.1") });
  try {
    const url = `http://127.0.0.1:${server.port}/mcp`;
    const base = { authorization: "Bearer secret", "content-type": "application/json", accept: "application/json, text/event-stream" };
    const send = async (init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array }) => {
      const response = await fetch(url, { method: "POST", ...init, headers: { ...base, ...init.headers } });
      return { status: response.status, body: await response.text(), type: response.headers.get("content-type"), allow: response.headers.get("allow") };
    };
    const body = JSON.stringify(initialize);
    const plain = "text/plain;charset=utf-8";

    expect(await send({ body, headers: { host: "evil.example" } })).toEqual({ status: 403, body: "Forbidden: Host header is not allowed", type: plain, allow: null });
    expect(await send({ body, headers: { host: "bad host" } })).toEqual({ status: 400, body: "Bad Request: Invalid Host header", type: "text/plain; charset=utf-8", allow: null });
    expect(await send({ method: "GET", headers: { accept: "*/*" } })).toEqual({ status: 405, body: "Method Not Allowed", type: plain, allow: "POST" });
    expect(await send({ body, headers: { accept: "application/json" } })).toEqual({
      status: 406, body: "Not Acceptable: Client must accept both application/json and text/event-stream", type: plain, allow: null,
    });
    expect(await send({ body, headers: { "content-type": "text/plain" } })).toEqual({
      status: 415, body: "Unsupported Media Type: Content-Type must be application/json", type: plain, allow: null,
    });
    expect(await send({ body: new Uint8Array(4 * 1024 * 1024 + 1) })).toEqual({
      status: 413, body: "Payload Too Large: request body exceeds 4194304 bytes", type: plain, allow: null,
    });
    const ok = await send({ body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }) });
    expect([ok.status, ok.type, ok.allow]).toEqual([200, "application/json", null]);
    expect((JSON.parse(ok.body) as Json).id).toBe(7);
  } finally {
    server.stop(true);
  }
});

test("reply_in_chat with effect_key posts once: a resend replays without a second notice, other content is refused", async () => {
  const [storage, task] = storageWithTask();
  const { served, chat } = endpoint(storage);
  const created = await value(served, "create_thread", { title: "Deploy", task_id: task.id });
  const asked = postUserMessage(storage.db, { place: { kind: "thread", id: created.id }, body: "Which path?", clientId: "c1", attachments: [], replyTo: null }, storage.now());
  const args = { body: "Path A", thread_id: created.id, handles: [asked.id], effect_key: "c-answer:host:1:2:r1", actions: [{ key: "ok", label: "OK" }] };
  const first = await value(served, "reply_in_chat", args);
  expect(first.replayed).toBeUndefined();
  expect(chat).toEqual(["changed", "posted Path A in general"]);

  // The same content in another field order, with the handle as a string, is the same post.
  const again = await value(served, "reply_in_chat", { actions: [{ label: "OK", key: "ok", style: "default" }], effect_key: args.effect_key, handles: [String(asked.id)], thread_id: created.id, body: "Path A" });
  expect(again).toEqual({ ...first, replayed: true });
  expect(chat).toEqual(["changed", "posted Path A in general"]);
  expect((await value(served, "list_chat", { thread_id: created.id })).map((m: B.ChatMessage) => m.id)).toEqual([asked.id, first.id]);

  const other = await call(served, "reply_in_chat", { ...args, body: "Path B" });
  expect(other.isError).toBe(true);
  expect(other.structuredContent.error.code).toBe("invalidInput");
  expect(other.content[0].text).toContain(`already posted chat message ${first.id} with other content`);

  // A replay still answers after the thread closed.
  await value(served, "update_thread", { id: created.id, status: "closed" });
  expect((await value(served, "reply_in_chat", args)).id).toBe(first.id);
  expect(chat.filter((entry) => entry.startsWith("posted"))).toEqual(["posted Path A in general"]);
});

test("reply_in_chat refuses an effect_key without an explicit place, a malformed one, and an answered handle", async () => {
  const [storage, task] = storageWithTask();
  const { served } = endpoint(storage);
  const created = await value(served, "create_thread", { title: "Deploy", task_id: task.id });
  const asked = postUserMessage(storage.db, { place: { kind: "thread", id: created.id }, body: "Which path?", clientId: "c1", attachments: [], replyTo: null }, storage.now());
  const placeless = await call(served, "reply_in_chat", { body: "Hi", handles: [asked.id], effect_key: "k" });
  expect([placeless.isError, placeless.content[0].text]).toEqual([true, expect.stringContaining("add thread_id")]);
  for (const key of ["", "has space", "x".repeat(201)]) {
    const refused = await call(served, "reply_in_chat", { body: "Hi", thread_id: created.id, effect_key: key });
    expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringContaining("effect_key must be")]);
  }
  const answer = await value(served, "reply_in_chat", { body: "Path A", thread_id: created.id, handles: [asked.id] });
  const late = await call(served, "reply_in_chat", { body: "Path B", thread_id: created.id, handles: [asked.id], effect_key: "k2" });
  expect([late.isError, late.structuredContent.error.code, late.content[0].text]).toEqual([
    true,
    "rejected",
    expect.stringContaining(`the owner message ${asked.id} is already answered by ${answer.id}; read it with list_chat`),
  ]);
});

test("take_pending and take_deleted_chat with ids take only those", async () => {
  const storage = memoryStorage();
  const { served } = endpoint(storage);
  const say = (body: string, clientId: string) =>
    postUserMessage(storage.db, { place: { kind: "channel", id: FIRST_CHANNEL }, body, clientId, attachments: [], replyTo: null }, storage.now());
  const first = say("One", "c1");
  const later = say("Two", "c2");
  expect((await value(served, "take_pending", { ids: [first.id] })).map((m: B.ChatMessage) => m.id)).toEqual([first.id]);
  expect((await value(served, "peek_pending")).map((m: B.ChatMessage) => m.id)).toEqual([later.id]);
  expect((await value(served, "take_pending")).map((m: B.ChatMessage) => m.id)).toEqual([later.id]);
  deleteUserMessage(storage.db, first.id, storage.now());
  deleteUserMessage(storage.db, later.id, storage.now());
  expect((await value(served, "take_deleted_chat", { ids: [String(later.id)] })).map((d: { id: number }) => d.id)).toEqual([later.id]);
  expect((await value(served, "peek_deleted_chat")).map((d: { id: number }) => d.id)).toEqual([first.id]);
});

test("update_thread sets the status line by version alone, announcing only a change", async () => {
  const [storage, task] = storageWithTask();
  const { served, chat } = endpoint(storage);
  const created = await value(served, "create_thread", { title: "Deploy", task_id: task.id });
  const waiting = await value(served, "update_thread", { id: created.id, awaiting: true, question: "Which path?" });
  chat.length = 0;
  const set = (status_line: string, status_version: number) =>
    value(served, "update_thread", { id: created.id, status_line, status_source: "lane-1", status_version });
  const working = await set("  Working\n now ", 3);
  expect([working.statusLine, working.statusLineAt]).toEqual(["Working now", storage.now()]);
  expect(working).toEqual({ ...waiting, statusLine: "Working now", statusLineAt: storage.now() });
  expect(chat).toEqual(["changed"]);
  expect((await set("Stale", 3)).statusLine).toBe("Working now");
  expect(chat).toEqual(["changed"]);
  const cleared = await set("", 4);
  expect([cleared.statusLine, cleared.statusLineAt, cleared.awaitingQuestion]).toEqual([null, null, "Which path?"]);
  expect((await set("Late", 3)).statusLine).toBeNull();
  expect(chat).toEqual(["changed", "changed"]);
  const missing = await call(served, "update_thread", { id: created.id, status_line: "Working" });
  expect([missing.isError, missing.content[0].text]).toEqual([true, expect.stringContaining("status_source and status_version")]);
});
