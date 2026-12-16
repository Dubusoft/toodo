import { afterEach, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { inboxCommand } from "../src/commands/inbox.ts";
import type { CliContext } from "../src/commands/context.ts";
import { EVENT_LOG, unackedOwnerMessages, writeCursorFile } from "../src/inbox.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); });

const T0 = 1_800_000_000_000;

/** A toodo-server MCP stand-in that records every tool call with its arguments and answers ack and typing. */
const toodoServer = () => {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const { id, params } = await req.json() as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    calls.push({ name: params.name, args: params.arguments });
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
  const deps = { ...base, tunables: { ...base.tunables, toodoWriter: { url, tokenFile } } };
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
  return { dir: state.dir, run };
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

test("an ack Toodo refuses keeps the take, warns with the dori ack to run, and leaves the messages unacked", async () => {
  // Nothing listens on this port.
  const f = lead("http://127.0.0.1:1", EVENTS);
  const taken = await f.run();
  expect(taken.err).toHaveLength(1);
  expect(taken.err[0]).toStartWith("ACK_FAILED toodo: ");
  expect(taken.err[0]).toEndWith("run dori ack toodo:channel/1 7 toodo:thread/4 8 yourself");
  expect(taken.out.filter((l) => l.startsWith("ACKED "))).toEqual([]);
  expect(taken.out).toContain("toodo-chat:7\tINBOUND toodo:channel/1 7 owner first");
  expect(taken.out.at(-1)).toMatch(/^INBOX_END take-[0-9a-f]{8}$/);
  expect(unackedOwnerMessages(f.dir, EVENTS)).toHaveLength(2);
});
