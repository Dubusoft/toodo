import { afterEach, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { inboxCommand } from "../src/commands/inbox.ts";
import type { CliContext } from "../src/commands/context.ts";
import { HISTORY_MAX_BYTES } from "../src/chat-history.ts";
import { confirmTake, EVENT_LOG, unackedOwnerMessages, writeCursorFile } from "../src/inbox.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); });

const T0 = 1_800_000_000_000;

type Posted = { readonly id: number; readonly channelId: number; readonly threadId: number | null; readonly author: "user" | "agent"; readonly body: string };

/**
 * A toodo-server stand-in that records every MCP tool call with its arguments, answers ack and typing, lists `chat`
 * (oldest first) as list_chat does, and answers list_tasks over RPC with the `tasks` of the asked statuses.
 */
const toodoServer = (chat: readonly Posted[] = [], tasks: readonly { readonly id: number; readonly status: string; readonly [field: string]: unknown }[] = []) => {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (new URL(req.url).pathname === "/api/rpc/list_tasks") {
      const { filter } = await req.json() as { filter: { statuses: string[] } };
      return Response.json(tasks.filter((t) => filter.statuses.includes(t.status)));
    }
    const { id, params } = await req.json() as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    calls.push({ name: params.name, args: params.arguments });
    if (params.name === "list_chat") {
      const { channel_id: channel, thread_id: thread, before, limit } = params.arguments as { channel_id?: number; thread_id?: number; before: number; limit: number };
      const page = chat.filter((m) => m.id < before && (thread !== undefined ? m.threadId === thread : m.channelId === channel && m.threadId === null));
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(page.slice(-limit)) }] } });
    }
    if (params.name !== "ack_chat" && params.name !== "set_typing") return new Response(`Unexpected MCP tool ${params.name}`, { status: 400 });
    return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "{}" }] } });
  } });
  cleanups.push(() => { void server.stop(true); });
  return { calls, url: server.url.origin };
};

/** A lead state dir with a published cursor at 0 and `lines` delivered, its Toodo writer at `url`. */
const lead = (url: string, lines: readonly { id: string; line: string }[]) => {
  const state = withState();
  cleanups.push(state.done);
  writeCursorFile(state.dir, 0);
  appendFileSync(join(state.dir, EVENT_LOG), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  const tokenFile = join(state.dir, "mcp-token");
  writeFileSync(tokenFile, "tok\n");
  const base = depsFor(newWorld(), fakeClock(T0), state.dir, {});
  const deps = { ...base, tunables: { ...base.tunables, toodoWriter: { url, tokenFile }, toodoEvents: { ...base.tunables.toodoEvents, url, tokenFile } } };
  const deliver = (line: { id: string; line: string }) => { appendFileSync(join(state.dir, EVENT_LOG), `${JSON.stringify(line)}\n`); };
  const run = async (...rest: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = (...args: unknown[]) => { out.push(args.join(" ")); };
    console.error = (...args: unknown[]) => { err.push(args.join(" ")); };
    try { await inboxCommand.run({ config: deps.config, deps, rest: ["take", ...rest] } as unknown as CliContext); }
    finally { console.log = log; console.error = error; }
    return { out, err };
  };
  /** The earlier conversation a take of lead session `session` prints, `file` its session file; `confirm` confirms that take. */
  const history = async (session: string, confirm = true, file = ""): Promise<string[]> => {
    const before = { PI_SESSION_ID: process.env.PI_SESSION_ID, PI_SESSION_FILE: process.env.PI_SESSION_FILE };
    Object.assign(process.env, { PI_SESSION_ID: session, PI_SESSION_FILE: file });
    try {
      const { out } = await run();
      if (confirm) confirmTake(state.dir, out.at(-1)?.split(" ").at(-1) ?? "");
      return out.filter((l) => /^(?:HISTORY|  \|) /.test(l));
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };
  return { dir: state.dir, run, deliver, history };
};

const EVENTS = [
  { id: "toodo-chat:7", line: "INBOUND toodo:channel/1 7 owner first" },
  { id: "toodo-chat:8", line: "INBOUND toodo:thread/4 8 owner second" },
  { id: "toodo-chat-delete:5", line: "INBOUND_DELETE toodo:channel/1 5 owner deleted a message" },
  { id: "wait:1", line: "WAIT_DONE ci green" },
];

test("a take acks the owner messages it prints once, ACKED lines first and the sentinel last; a reprint acks nothing again", async () => {
  const toodo = toodoServer();
  const f = lead(toodo.url, EVENTS);
  const first = await f.run();
  expect(first.err).toEqual([]);
  expect(first.out.slice(0, 2)).toEqual(["ACKED toodo:channel/1 7", "ACKED toodo:thread/4 8"]);
  expect(first.out.at(-1)).toMatch(/^INBOX_END take-[0-9a-f]{8}$/);
  expect(first.out).toContain("toodo-chat:7\tINBOUND toodo:channel/1 7 owner first");
  expect(toodo.calls.filter((c) => c.name === "ack_chat")).toEqual([{ name: "ack_chat", args: { ids: [7, 8] } }]);
  expect(toodo.calls.filter((c) => c.name === "set_typing")).toHaveLength(2);
  expect(unackedOwnerMessages(f.dir, EVENTS)).toEqual([]);
  // Not confirmed: the next take prints the same events, already acked.
  const again = await f.run();
  expect(again.out.filter((l) => l.startsWith("ACKED "))).toEqual([]);
  expect(again.out).toContain("toodo-chat:8\tINBOUND toodo:thread/4 8 owner second");
  expect(toodo.calls.filter((c) => c.name === "ack_chat")).toHaveLength(1);
});

test("a peek acks nothing", async () => {
  const toodo = toodoServer();
  const f = lead(toodo.url, EVENTS);
  const peek = await f.run("--peek");
  expect(peek.out.filter((l) => l.startsWith("ACKED "))).toEqual([]);
  expect(peek.out).toContain("toodo-chat:7\tINBOUND toodo:channel/1 7 owner first");
  expect(toodo.calls).toEqual([]);
  expect(unackedOwnerMessages(f.dir, EVENTS)).toHaveLength(2);
});

const post = (id: number, author: Posted["author"], body: string, threadId: number | null = null): Posted => ({ id, channelId: 1, threadId, author, body });
const inbound = (id: number, body: string, ref = "toodo:channel/1") => ({ id: `toodo-chat:${id}`, line: `INBOUND ${ref} ${id} owner ${body}` });

test("a session's first take with events prints the current work above them, once its take is confirmed never again", async () => {
  const f = lead(toodoServer([], [{ id: 3, workspaceId: 1, title: "Cache", description: "", status: "in_progress" }]).url, []);
  const work = async (session: string): Promise<{ readonly work: string[]; readonly token: string }> => {
    const before = process.env.PI_SESSION_ID;
    process.env.PI_SESSION_ID = session;
    try {
      const { out } = await f.run();
      return { work: out.filter((l) => l.startsWith("WORK #")), token: out.at(-1)?.split(" ").at(-1) ?? "" };
    } finally { if (before === undefined) delete process.env.PI_SESSION_ID; else process.env.PI_SESSION_ID = before; }
  };
  const line = ["WORK #3 (in_progress, workspace 1) Cache"];
  expect((await work("a")).work).toEqual([]);
  f.deliver({ id: "wait:1", line: "WAIT_DONE ci green" });
  expect((await work("a")).work).toEqual(line);
  const reprint = await work("a");
  expect(reprint.work).toEqual(line);
  confirmTake(f.dir, reprint.token);
  f.deliver({ id: "wait:2", line: "WAIT_DONE deploy" });
  expect((await work("a")).work).toEqual([]);
  expect((await work("b")).work).toEqual(line);
});

test("a new session gets the conversation before the owner's message in its place once its take is confirmed, and only once", async () => {
  const chat = [post(1, "user", "it is slow"), post(2, "agent", "Which first?\n1. lists\n2. images"), post(3, "agent", "another thread's question", 4), post(5, "user", "1")];
  const f = lead(toodoServer(chat).url, [inbound(5, "1")]);
  const cutOff = await f.history("a", false);
  expect(cutOff.slice(-6)).toEqual([
    "HISTORY toodo:channel/1 1 owner", "  | it is slow", "HISTORY toodo:channel/1 2 dori", "  | Which first?", "  | 1. lists", "  | 2. images",
  ]);
  expect(await f.history("a")).toEqual(cutOff);
  chat.push(post(6, "user", "go on"));
  f.deliver(inbound(6, "go on"));
  expect(await f.history("a", false)).toEqual([]);
  expect(await f.history("b")).toContain("  | 2. images");
});

test("a place new to the session leaves out what the session posted there itself", async () => {
  const f = lead(toodoServer([post(1, "agent", "a report", 4), post(12, "agent", "my question", 4)]).url, [inbound(13, "1", "toodo:thread/4")]);
  const file = join(f.dir, "session.jsonl");
  writeFileSync(file, JSON.stringify({ output: "SENT toodo:12 toodo:thread/4" }));
  const lines = await f.history("a", false, file);
  expect(lines).toContain("  | a report");
  expect(lines).not.toContain("  | my question");
});

test("what a take adds stays under its limit and keeps the end of the newest message", async () => {
  const chat = Array.from({ length: 30 }, (_, i) => post(i + 1, "agent", `${"가나다 ".repeat(1000)}\n1. choice ${i + 1}`));
  const f = lead(toodoServer(chat).url, [inbound(31, "1")]);
  const lines = await f.history("a");
  expect(Buffer.byteLength(lines.join("\n")) + 1).toBeLessThanOrEqual(HISTORY_MAX_BYTES);
  expect(lines.at(-1)).toBe("  | 1. choice 30");
  expect(lines.join("")).not.toContain("\uFFFD");
});

test("an ack Toodo refuses keeps the take, warns with the dori ack to run, and leaves the messages unacked", async () => {
  // Nothing listens on this port.
  const f = lead("http://127.0.0.1:1", EVENTS);
  const taken = await f.run();
  expect(taken.err).toHaveLength(3);
  expect(taken.err[1]).toStartWith("WORK_FAILED toodo: ");
  expect(taken.err[2]).toStartWith("HISTORY_FAILED toodo: ");
  expect(taken.err[0]).toStartWith("ACK_FAILED toodo: ");
  expect(taken.err[0]).toEndWith("run dori ack toodo:channel/1 7 toodo:thread/4 8 yourself");
  expect(taken.out.filter((l) => l.startsWith("ACKED "))).toEqual([]);
  expect(taken.out).toContain("toodo-chat:7\tINBOUND toodo:channel/1 7 owner first");
  expect(taken.out.at(-1)).toMatch(/^INBOX_END take-[0-9a-f]{8}$/);
  expect(unackedOwnerMessages(f.dir, EVENTS)).toHaveLength(2);
});
