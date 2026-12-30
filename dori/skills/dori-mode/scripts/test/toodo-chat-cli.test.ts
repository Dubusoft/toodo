import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readAwaitingReply, recordAwaitingReply } from "../src/inbox.ts";
import { LaunchError, validateThreadBinding } from "../src/launch.ts";
import { addKnownSecrets, replaceKnownSecrets } from "../src/redact.ts";
import { toodoChatMain } from "../src/toodo-chat-cli.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { replaceKnownSecrets([]); for (const done of cleanup.splice(0).reverse()) done(); });

const send = (text: string, bannedTerms?: readonly string[], extra: readonly string[] = []) => {
  const state = withState();
  cleanup.push(state.done);
  const deps = depsFor(newWorld(), fakeClock(2_000), state.dir, {});
  // Nothing listens on this port: a send that passes the checks fails on the connection, not on a refusal.
  const config = bannedTerms ? { ...deps.config, ownerBannedTerms: bannedTerms } : deps.config;
  const flow = { ...deps, config, tunables: { ...deps.tunables, toodoWriter: { ...deps.tunables.toodoWriter, url: "http://127.0.0.1:1" } } };
  return toodoChatMain(["send", "--force", ...extra], {
    flow,
    opt: (name) => ({ to: "toodo:channel/1", text })[name as "to"],
    need: (name) => { throw Error(`unexpected option ${name}`); },
    die: (message) => { throw Error(message); },
  });
};

test("a free text send refuses a landed claim that cites no task or PR", async () => {
  await expect(send("로그인 버그는 해결됐습니다")).rejects.toThrow(/SEND_REFUSED text UNSUPPORTED_CLAIM/);
});

test("a free text send refuses a banned term, from the default list or the configured one", async () => {
  await expect(send("사장님, 검색 정렬을 확인해 주세요")).rejects.toThrow(/SEND_REFUSED text BANNED_TERM: "사장님"/);
  await expect(send("대표님, 검색 정렬을 확인해 주세요", ["대표님"])).rejects.toThrow(/SEND_REFUSED text BANNED_TERM: "대표님"/);
  const outcome = await send("사장님, 검색 정렬을 확인해 주세요", ["대표님"]).then(() => "", (e: Error) => e.message);
  expect(outcome).not.toMatch(/SEND_REFUSED/);
});

test("a free text send refuses a phrase that puts off an approved decision", async () => {
  await expect(send("반대 없으시면 내일 병합하겠습니다")).rejects.toThrow(/SEND_REFUSED text DEFERRED_DECISION/);
});

test("a free text send refuses a line that starts with a slot label", async () => {
  await expect(send("정렬을 고쳤습니다.\n결론: 끝났습니다")).rejects.toThrow(/SEND_REFUSED text LABEL_FORGED/);
});

const STORED = "dori-test-throwaway-123";

const tempFile = (content: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "chat-cli-file-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "note.txt");
  writeFileSync(path, content);
  return path;
};

test("a free text send holding a stored secret is refused without echoing the value", async () => {
  addKnownSecrets([STORED]);
  const message = await send(`the key is ${STORED}`).then(() => "", (e: Error) => e.message);
  expect(message).toMatch(/SEND_REFUSED text SECRET/);
  expect(message).not.toContain(STORED);
});

test("a send with a file holding a stored secret is refused without echoing the value; a clean file is not refused", async () => {
  addKnownSecrets([STORED]);
  const message = await send("see the file", undefined, ["--file", tempFile(`token=${STORED}\n`)]).then(() => "", (e: Error) => e.message);
  expect(message).toMatch(/SEND_REFUSED file .* SECRET/);
  expect(message).not.toContain(STORED);
  const clean = await send("see the file", undefined, ["--file", tempFile("nothing secret here\n")]).then(() => "", (e: Error) => e.message);
  expect(clean).not.toMatch(/SEND_REFUSED/);
});

test("a free text send that cites a task passes the claim check", async () => {
  const outcome = await send("로그인 버그는 해결됐습니다 (#2679)").then(() => "", (e: Error) => e.message);
  expect(outcome).not.toMatch(/SEND_REFUSED/);
});

/**
 * A toodo MCP stand-in for thread checks: thread 40 is closed (task 10, done, followed by task 11 at open thread 41 and
 * done task 13), thread 42 is open on task 12 (done, no follow-up). It records every tool and answers posts.
 */
const threadServer = () => {
  const tasks: Record<number, unknown> = {
    10: { task: { id: 10, status: "done", resolution: "completed" }, dependents: [{ id: 11, status: "planned", resolution: null }], related: [{ id: 13, status: "done", resolution: "completed" }] },
    11: { task: { id: 11, status: "planned", resolution: null }, dependents: [], related: [] },
    12: { task: { id: 12, status: "done", resolution: "completed" }, dependents: [], related: [] },
  };
  const threads = [{ id: 40, status: "closed", taskId: 10 }, { id: 41, status: "open", taskId: 11 }, { id: 42, status: "open", taskId: 12 }];
  const tools: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const { id, params } = await req.json() as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    tools.push(params.name);
    const payload = params.name === "list_threads" ? threads.map((t) => ({ ...t, awaitingAt: null }))
      : params.name === "get_task" ? tasks[params.arguments.id as number]
      : params.name === "reply_in_chat" ? { id: 99, author: "agent", channelId: 1, threadId: params.arguments.thread_id, body: params.arguments.body, attachments: [] }
      : params.name === "set_typing" ? {}
      : undefined;
    if (payload === undefined) return new Response(`Unexpected MCP tool ${params.name}`, { status: 400 });
    return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
  } });
  cleanup.push(() => server.stop(true));
  return { tools, url: server.url.origin };
};

const newState = () => {
  const state = withState();
  cleanup.push(state.done);
  return state;
};

const sendTo = (url: string, to: string, handles?: string, { state = newState(), extra = [] as readonly string[] } = {}) => {
  const tokenFile = join(state.dir, "mcp-token");
  writeFileSync(tokenFile, "tok\n");
  const deps = depsFor(newWorld(), fakeClock(2_000), state.dir, {});
  const flow = { ...deps, tunables: { ...deps.tunables, toodoWriter: { url, tokenFile } } };
  return toodoChatMain(["send", "--force", ...extra], {
    flow,
    opt: (name) => ({ to, text: "검색 정렬을 확인해 주세요 (#11)", handles })[name as "to"],
    need: (name) => { throw Error(`unexpected option ${name}`); },
    die: (message) => { throw Error(message); },
  });
};

test("a send to a closed thread is refused, names the open follow-up thread and reopens nothing", async () => {
  const s = threadServer();
  await expect(sendTo(s.url, "toodo:thread/40")).rejects.toThrow(
    "SEND_THREAD_CLOSED toodo:thread/40 is closed (task #10): the owner closed it, so do not reopen it; post in the thread of the follow-up task that carries the work on: #11 at toodo:thread/41",
  );
  await expect(sendTo(s.url, "toodo:thread/40", "7")).rejects.toThrow(/SEND_THREAD_CLOSED toodo:thread\/40 is closed/);
  expect(s.tools.filter((t) => t === "reply_in_chat" || t === "update_thread")).toEqual([]);
});

test("a done task's open thread takes only answers to the owner's messages", async () => {
  const s = threadServer();
  await expect(sendTo(s.url, "toodo:thread/42")).rejects.toThrow(
    "SEND_THREAD_CLOSED toodo:thread/42 is the thread of task #12, which is done (completed); create the follow-up task in Toodo (depends_on 12 or related to it), create_thread with its task_id, and post there",
  );
  expect(await sendTo(s.url, "toodo:thread/42", "7")).toBe(0);
  expect(await sendTo(s.url, "toodo:thread/41")).toBe(0);
  expect(s.tools.filter((t) => t === "reply_in_chat")).toHaveLength(2);
});

test("a post with --more leaves the owner's messages there awaiting the answer and the typing dots on; the last one ends it", async () => {
  const s = threadServer();
  const state = newState();
  recordAwaitingReply(state.dir, [{ ref: "toodo:thread/41", id: 7 }, { ref: "toodo:channel/1", id: 8 }], 1_000);
  const awaiting = () => readAwaitingReply(state.dir).map((e) => e.id);
  expect(await sendTo(s.url, "toodo:thread/41", "7", { state, extra: ["--more"] })).toBe(0);
  expect(awaiting()).toEqual(["toodo-chat:7", "toodo-chat:8"]);
  // The post stops the dots at the server, so they are set after it.
  expect(s.tools.slice(-2)).toEqual(["reply_in_chat", "set_typing"]);
  expect(await sendTo(s.url, "toodo:thread/41", "7", { state })).toBe(0);
  expect(awaiting()).toEqual(["toodo-chat:8"]);
  expect(s.tools.at(-1)).toBe("reply_in_chat");
});

test("a lane is bound only to an open thread of an unfinished task, or to its own task's thread", async () => {
  const s = threadServer();
  const deps = (() => {
    const state = withState();
    cleanup.push(state.done);
    const tokenFile = join(state.dir, "mcp-token");
    writeFileSync(tokenFile, "tok\n");
    const d = depsFor(newWorld(), fakeClock(2_000), state.dir, {});
    return { ...d, tunables: { ...d.tunables, toodoWriter: { url: s.url, tokenFile } } };
  })();
  const bind = (thread: string, task: number) => validateThreadBinding(deps, { key: "ap-1-1", thread, task });
  await expect(bind("toodo:thread/40", 11)).rejects.toThrow(LaunchError);
  await expect(bind("toodo:thread/42", 11)).rejects.toThrow(/^LAUNCH_THREAD_CLOSED ap-1-1: toodo:thread\/42 is the thread of task #12, which is done/);
  await bind("toodo:thread/40", 10);
  await bind("toodo:thread/41", 11);
  await bind("toodo:channel/1", 11);
});
