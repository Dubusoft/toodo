import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { recordAcked, sendToodoUnread } from "../src/inbox.ts";
import { toodoChatEventId } from "../src/messenger/toodo-chat.ts";
import { toodoReadSince } from "../src/lead-wakes.ts";
import { withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const REF = "toodo:thread/4";
const T = Date.parse("2026-12-16T10:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

const state = (): string => {
  const s = withState();
  cleanups.push(s.done);
  return s.dir;
};
const inbound = (at: number, id: number): string =>
  JSON.stringify({ type: "message", timestamp: iso(at), message: { role: "user", content: [{ type: "text", text: `INBOUND ${REF} ${id} owner how is task 12?` }] } });
const call = (at: number, name: string, args: Record<string, unknown>): string =>
  JSON.stringify({ type: "message", timestamp: iso(at), message: { role: "assistant", content: [{ type: "toolCall", id: `c${at}`, name, arguments: args }] } });
const session = (dir: string, records: readonly string[]): string => {
  const file = join(dir, "lead.jsonl");
  writeFileSync(file, `${records.join("\n")}\nnot json\n`);
  return file;
};
const NAMED = "#12 is done";
const acked = (dir: string, id: number, at: number): void => recordAcked(dir, [toodoChatEventId(id)], at);

test("a reply to an owner message acked at T with no Toodo read after T warns SEND_TOODO_UNREAD naming the message", () => {
  const dir = state();
  acked(dir, 7, T);
  const file = session(dir, [inbound(T - 1_000, 7), call(T + 1_000, "bash", { command: "dori send --to toodo:thread/4 --handles 7 --text hi" })]);
  const warning = sendToodoUnread(dir, REF, [7], NAMED, file);
  expect(warning?.startsWith(`SEND_TOODO_UNREAD ${REF} 7: `)).toBe(true);
  expect(warning).toContain("owner message(s) 7 arrived");
});

test("a direct mcp_toodo_get_task call after the ack means no warning", () => {
  const dir = state();
  acked(dir, 7, T);
  const file = session(dir, [inbound(T - 1_000, 7), call(T + 1_000, "mcp_toodo_get_task", { id: 12 })]);
  expect(sendToodoUnread(dir, REF, [7], NAMED, file)).toBeUndefined();
});

test("an eval cell calling tool.mcp_toodo_search_tasks after the ack means no warning", () => {
  const dir = state();
  acked(dir, 7, T);
  const file = session(dir, [inbound(T - 1_000, 7), call(T + 1_000, "eval", { language: "js", code: 'await tool.mcp_toodo_search_tasks({ query: "push" })' })]);
  expect(sendToodoUnread(dir, REF, [7], NAMED, file)).toBeUndefined();
});

test("an eval cell reading Toodo through the raw mcp helper after the ack means no warning", () => {
  const dir = state();
  acked(dir, 7, T);
  const file = session(dir, [inbound(T - 1_000, 7), call(T + 1_000, "eval", { language: "js", code: 'const t = await mcp("get_task", { id: 12 });' })]);
  expect(sendToodoUnread(dir, REF, [7], NAMED, file)).toBeUndefined();
});

test("a Toodo read only before the ack still warns", () => {
  const dir = state();
  acked(dir, 7, T);
  const file = session(dir, [call(T - 2_000, "mcp_toodo_list_tasks", {}), inbound(T - 1_000, 7), call(T + 1_000, "mcp_toodo_create_task", { title: "x" })]);
  expect(sendToodoUnread(dir, REF, [7], NAMED, file)).toStartWith("SEND_TOODO_UNREAD");
});

test("several handled messages start at the earliest ack time, and an ack again keeps the first time", () => {
  const dir = state();
  acked(dir, 7, T);
  acked(dir, 8, T + 10_000);
  acked(dir, 7, T + 20_000);
  const file = session(dir, [call(T + 5_000, "mcp_toodo_current_task", { ref: "lane:x" })]);
  expect(sendToodoUnread(dir, REF, [7, 8], NAMED, file)).toBeUndefined();
  expect(sendToodoUnread(dir, REF, [8], NAMED, file)).toContain("owner message(s) 8 arrived");
});

test("without an ack the INBOUND line's time is the start, else the session's start", () => {
  const dir = state();
  const read = call(T, "mcp_toodo_get_task", { id: 1 });
  // The INBOUND line for 7 came after the read; 70 (a longer id with the same prefix) does not count as it.
  expect(sendToodoUnread(dir, REF, [7], NAMED, session(dir, [inbound(T - 5_000, 70), read, inbound(T + 1_000, 7)]))).toStartWith("SEND_TOODO_UNREAD");
  expect(sendToodoUnread(dir, REF, [7], NAMED, session(dir, [inbound(T - 1_000, 7), read]))).toBeUndefined();
  expect(sendToodoUnread(dir, REF, [9], NAMED, session(dir, [read]))).toBeUndefined();
  expect(sendToodoUnread(dir, REF, [9], NAMED, session(dir, [inbound(T, 7)]))).toStartWith("SEND_TOODO_UNREAD");
});

test("a reply that names no task number is not warned about, with or without a read", () => {
  const dir = state();
  acked(dir, 7, T);
  const file = session(dir, [inbound(T - 1_000, 7)]);
  expect(sendToodoUnread(dir, REF, [7], "Thanks, on it.", file)).toBeUndefined();
  expect(sendToodoUnread(dir, REF, [7], "&#39;quoted&#39;", file)).toBeUndefined();
});

test("a reply naming #2731 with no read still warns", () => {
  const dir = state();
  acked(dir, 7, T);
  expect(sendToodoUnread(dir, REF, [7], "#2731 merged", session(dir, [inbound(T - 1_000, 7)]))).toStartWith("SEND_TOODO_UNREAD");
});

test("no handled ids, no session file or an unreadable one: no warning", () => {
  const dir = state();
  expect(sendToodoUnread(dir, REF, [], NAMED, session(dir, []))).toBeUndefined();
  expect(sendToodoUnread(dir, REF, [7], NAMED, undefined)).toBeUndefined();
  expect(sendToodoUnread(dir, REF, [7], NAMED, join(dir, "missing.jsonl"))).toBeUndefined();
});

test("toodoReadSince counts only the read tools, in assistant records", () => {
  const dir = state();
  const user = JSON.stringify({ type: "message", timestamp: iso(T), message: { role: "user", content: [{ type: "toolCall", name: "mcp_toodo_get_task", arguments: {} }] } });
  expect(toodoReadSince(session(dir, [user, call(T, "eval", { code: "tool.mcp_toodo_add_note({})" })]), T)).toBe(false);
  expect(toodoReadSince(session(dir, [call(T, "eval", { code: "await tool.mcp_toodo_list_tasks ({})" })]), T)).toBe(true);
});

test("toodoReadSince counts the raw mcp helper for read tools in any quote style, not write tools", () => {
  const dir = state();
  const reads = (code: string): boolean => toodoReadSince(session(dir, [call(T, "eval", { code })]), T);
  expect(reads('await mcp("get_task", { id: 5 })')).toBe(true);
  expect(reads("await mcp('search_tasks', {})")).toBe(true);
  expect(reads("await mcp(`list_tasks`)")).toBe(true);
  expect(reads('await mcp("create_task", {})')).toBe(false);
  expect(reads('await mcp("add_note", { id: 5 })')).toBe(false);
});
