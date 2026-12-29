import { expect, test, onTestFinished } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  LANE_CONVERSATION_MAX_ENTRIES, LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX, LANE_CONVERSATION_TITLE_MAX,
} from "../../../../../src/lib/lane-conversation.ts";
import { laneSessionsFile } from "../src/lane-sessions.ts";
import type { Ran, RunOptions } from "../src/run.ts";
import {
  CONVERSATION_MAX_BYTES, OMO_READ_FALLBACK_TIMEOUT_MS, OMO_READ_MAX_BYTES, OMO_READ_TIMEOUT_MS, itemOf, type LiveMessages, type OmoItem, omoThreadRead, readSessionTail, sanitizeConversation,
  SESSION_TAIL_MAX_BYTES, SessionFiles, sessionItems, sessionWindow,
} from "../src/runner/omo-read.ts";
import { readToolOutput } from "../src/runner/omo-tool-output.ts";
import { isLaneLaunchPrompt, laneLaunchPrompt } from "../src/runner/lane-launch.ts";
import { MAX_FRAME_BYTES } from "../src/runner/protocol.ts";
import { LANE_CONVERSATION_FIRST_READ_HOLD_MS, queryLaneConversation, queryLaneSessions, SESSION_RESOLUTION_TIMEOUT_MS } from "../src/runner/queries.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { hcAnswer, newHcWorld } from "./runner-hc-world.ts";

const SESSION = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const SECRET_ARGUMENT = "secret-argument-7f3a";
const SECRET_THINKING = "secret-thinking-91bc";
const SECRET_SYSTEM = "secret-system-44d0";

const user = (text: string): OmoItem => ({ role: "user", content: JSON.stringify(text) });
const userBlocks = (...texts: string[]): OmoItem => ({ role: "user", content: JSON.stringify(texts.map((text) => ({ type: "text", text }))) });
const assistant = (...blocks: object[]): OmoItem => ({ role: "assistant", content: JSON.stringify(blocks) });
const tool = (text: string): OmoItem => ({ role: "tool", content: JSON.stringify([{ type: "text", text }]) });
const text = (t: string) => ({ type: "text", text: t });
const thinking = (t: string) => ({ type: "thinking", thinking: t });
const call = (name: string, id = name) => ({ type: "toolCall", id, name, arguments: { command: `run ${SECRET_ARGUMENT}` } });

/** A Runner whose `omo` answers are scripted in order; every omo argv and its options are recorded. */
const fakeOmo = (...answers: (Ran | Error)[]) => {
  const calls: { argv: string[]; opts?: RunOptions }[] = [];
  const run = async (argv: readonly string[], opts?: RunOptions): Promise<Ran> => {
    calls.push({ argv: [...argv], ...(opts ? { opts } : {}) });
    const answer = answers.shift();
    if (answer === undefined) throw new Error("no scripted omo answer");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { run, calls };
};
const ok = (items: readonly OmoItem[], extra: object = {}): Ran =>
  ({ code: 0, out: JSON.stringify({ kind: "ok", thread: SESSION, items: items.map((item, i) => ({ seq: i + 1, ...item })), truncated: false, state: "idle", ...extra }), err: "" });
const omoError = (code: string): Ran => ({ code: 1, out: JSON.stringify({ kind: "error", error: { code, message: `omo says ${code}` } }), err: "" });
/** The session file's line for `item`, as omo writes it. */
const fileLine = (item: OmoItem): string =>
  JSON.stringify({ type: "message", message: { role: item.role === "tool" ? "toolResult" : item.role, content: JSON.parse(item.content) } });
/** The session file's line for a message delivered with `omo thread send`, shown as `shown` (none when undefined). */
const delivery = (shown?: string): string => JSON.stringify({
  type: "custom_message", customType: "session_control_delivery", content: "From a / b [OMO_GATEWAY v=1]\nrelayed\n\"raw\"",
  display: true, details: { deliverAs: "followUp", ...(shown !== undefined ? { display_text: shown } : {}) },
});
const bookkeeping = JSON.stringify({ type: "custom", customType: "work-custody", data: {} });
/** A session file's `line` as omo writes it, with the time it recorded the line. */
const stamped = (line: string, timestamp: string): string => JSON.stringify({ ...JSON.parse(line), timestamp });
const file = (...lines: string[]): string => `${lines.join("\n")}\n`;
/** A session file read from its start: `text` as a SessionSlice at offset 0. */
const slice = (text: string) => ({ text, from: 0 });
/** The items of such a file. */
const whole = (text: string) => sessionItems(slice(text));
/** The items of the tail of `dir`'s session file, or of the part before a byte offset. */
const itemsIn = async (dir: string, before?: number) => sessionItems((await readSessionTail(dir, SESSION, before))!);
/** Reads `items` with the session file `transcript` (or a failing read), asking for entry times when `times`. */
const readWith = (items: readonly OmoItem[], transcript: string | undefined | Error, times = false) =>
  omoThreadRead(fakeOmo(ok(items)).run, {
    session: SESSION, cwd: "/repo", ...(times ? { times: true } : {}),
    transcript: async () => { if (transcript instanceof Error) throw transcript; return transcript === undefined ? undefined : whole(transcript); },
  });
const said = (r: ReturnType<typeof sanitizeConversation>) => r.entries.map((e) =>
  e.kind === "tool" ? `tool:${e.name}` : e.kind === "thinking" ? `thinking:${e.ms}` : `${e.kind}:${e.text}`);
const readArgv = (allScope: boolean) => [
  "omo", "thread", "read", SESSION, "--limit", String(LANE_CONVERSATION_MAX_ENTRIES), "--max-bytes", String(OMO_READ_MAX_BYTES), "--json",
  ...(allScope ? ["--all-scope"] : []),
];

test("sanitizing keeps user and assistant text and tool names, and drops thinking, tool arguments and system items", () => {
  const result = sanitizeConversation([
    { role: "system", content: JSON.stringify(`You are a lane ${SECRET_SYSTEM}`) },
    user("fix the build"),
    assistant(thinking(`plan ${SECRET_THINKING}`), text("Looking at it."), call("bash"), text("Then reading.")),
    tool("build ok"),
    assistant(thinking(`only thinking ${SECRET_THINKING}`)),
    userBlocks("first", "second"),
  ], false, "running");
  expect(result.entries.map(({ id: _id, ...entry }) => entry)).toEqual([
    { kind: "user", text: "fix the build" },
    { kind: "assistant", text: "Looking at it.\n\nThen reading." },
    { kind: "tool", name: "bash", output: "build ok" },
    { kind: "user", text: "first\n\nsecond" },
  ]);
  expect(result).toMatchObject({ more: false, state: "running" });
  const json = JSON.stringify(result);
  for (const secret of [SECRET_ARGUMENT, SECRET_THINKING, SECRET_SYSTEM, "arguments", "thinking"]) expect(json).not.toContain(secret);
});

test("only when asked, a message that thought gives one thinking entry with its summed time before its text and calls", () => {
  const timed = (t: string, startedAt: unknown, endedAt: unknown) => ({ ...thinking(t), thinkingSignature: "sig-55e1", startedAt, endedAt });
  const items = [
    user("fix it"),
    assistant(timed(`plan ${SECRET_THINKING}`, 1_000, 1_020), timed("more", 2_000, 2_500), timed("backwards", 3_000, 2_000),
      timed("untimed", "1", 5), text("Fixing."), call("bash"), call("read")),
    tool("built"),
    tool("read it"),
    assistant(thinking(`no times ${SECRET_THINKING}`), text("Done.")),
  ];
  const plain = sanitizeConversation(items, false, null);
  const asked = sanitizeConversation(items, false, null, new Set(), undefined, new Map(), true);
  expect(plain.entries.map((e) => e.kind)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
  expect(asked.entries.map(({ id: _id, ...entry }) => entry)).toEqual([
    { kind: "user", text: "fix it" },
    { kind: "thinking", ms: 520 },
    { kind: "assistant", text: "Fixing." },
    { kind: "tool", name: "bash", output: "built" },
    { kind: "tool", name: "read", output: "read it" },
    { kind: "assistant", text: "Done." },
  ]);
  expect<unknown>(asked.entries.filter((e) => e.kind !== "thinking")).toEqual(plain.entries);
  expect(new Set(asked.entries.map((e) => e.id)).size).toBe(asked.entries.length);
  expect(JSON.stringify(plain)).not.toContain("thinking");
  const json = JSON.stringify(asked);
  for (const secret of [SECRET_THINKING, SECRET_ARGUMENT, "sig-55e1", "backwards", "startedAt"]) expect(json).not.toContain(secret);
});

test("only when asked as well, a thinking entry carries its text, less blank and redacted blocks", () => {
  const block = (t: string, extra: object = {}) =>
    ({ ...thinking(t), thinkingSignature: "sig-55e1", startedAt: 1_000, endedAt: 1_010, ...extra });
  const items = [
    assistant(
      block("Check the parser."), block(" \n"), block("hidden", { redacted: true }), block("Then the tests."),
      text("On it."),
    ),
    assistant(block(""), block("hidden", { redacted: true }), text("Quiet.")),
    // The cut falls inside the emoji, which is left out whole.
    assistant(block(`${"x".repeat(LANE_CONVERSATION_TEXT_MAX - 1)}\u{1F600}`), text("Long.")),
    // Without times there is no thinking entry to carry it.
    assistant(thinking("untimed"), text("Done.")),
  ];
  const read = (timed: boolean, thinkingText: boolean) =>
    sanitizeConversation(items, false, null, new Set(), undefined, new Map(), timed, undefined, thinkingText);
  const asked = read(true, true);
  expect(asked.entries.flatMap(({ id: _id, ...entry }) => entry.kind === "thinking" ? [entry] : [])).toEqual([
    { kind: "thinking", ms: 40, text: "Check the parser.\n\nThen the tests." },
    { kind: "thinking", ms: 20 },
    { kind: "thinking", ms: 10, text: "x".repeat(LANE_CONVERSATION_TEXT_MAX - 1), truncated: true },
  ]);
  for (const secret of ["hidden", "sig-55e1", "untimed"]) expect(JSON.stringify(asked)).not.toContain(secret);
  // The text changes nothing else about the entries, and does nothing without the thinking times.
  const timed = read(true, false);
  expect(timed.entries).toEqual(asked.entries.map((entry) =>
    entry.kind === "thinking" ? { kind: entry.kind, id: entry.id, ms: entry.ms } : entry));
  expect(read(false, true)).toEqual(read(false, false));
});

test("each tool item answers the next call of the assistant message before it, in order; an unanswered call has output null", () => {
  const result = sanitizeConversation([
    // A tool result whose call fell outside the window answers nothing.
    tool("orphan"),
    assistant(call("read"), call("grep"), call("edit")),
    tool("file text"),
    tool("3 matches"),
    // A new assistant message: the earlier message's unanswered call stays without output.
    assistant(call("bash")),
    tool("done"),
    assistant(call("write")),
  ], true, null);
  expect(result.entries.map((e) => e.kind === "tool" ? [e.name, e.output] : [e.kind])).toEqual([
    ["read", "file text"], ["grep", "3 matches"], ["edit", null], ["bash", "done"], ["write", null],
  ]);
  expect(result).toMatchObject({ more: true, state: null });
});

test("a tool entry is marked failed only when its call's id is in the failed set and its output came", () => {
  const items = [assistant(call("bash", "call-bash"), call("read", "call-read"), call("edit", "call-edit")), tool("boom"), tool("text")];
  const result = sanitizeConversation(items, false, null, new Set(["call-bash", "call-edit", "call-elsewhere"]));
  expect(result.entries.map(({ id: _id, ...entry }) => entry)).toEqual([
    { kind: "tool", name: "bash", output: "boom", failed: true },
    { kind: "tool", name: "read", output: "text" },
    { kind: "tool", name: "edit", output: null },
  ]);
  expect(JSON.stringify(result)).not.toContain("call-");
  const plain = sanitizeConversation(items, false, null);
  expect(plain.entries.map((e) => e.id)).toEqual(result.entries.map((e) => e.id));
  expect(plain.entries.some((e) => e.kind === "tool" && e.failed)).toBe(false);
});

test("a tool entry carries a one-line title from its call's descriptive arguments only when asked", () => {
  const titled = (name: string, args: object) => ({ type: "toolCall", id: name, name, arguments: args });
  const items = [assistant(
    titled("eval", { code: `print("${SECRET_ARGUMENT}")`, summary: "Reading\n  the   files " }),
    titled("todo", { op: "done", task: "Ship it" }),
    titled("todo", { op: "view" }),
    titled("read", { path: "/repo/src/a.ts", offset: 3 }),
    titled("edit", { file_path: "/elsewhere/b.ts", summary: "  " }),
    titled("bash", { command: "x".repeat(LANE_CONVERSATION_TITLE_MAX + 10) }),
    titled("ask", { questions: [SECRET_ARGUMENT] }),
    titled("ask_user_question", { questions: [{ question: "A or B?", options: [{ label: SECRET_ARGUMENT }] }, { question: "When?" }] }),
    { type: "toolCall", id: "bare", name: "bare" },
  ), tool("files")];
  const result = sanitizeConversation(items, false, null, new Set(), { cwd: "/repo" });
  expect(result.entries.map((e) => e.kind === "tool" ? e.title : e.kind)).toEqual([
    "Reading the files", "done Ship it", "view", "src/a.ts", "/elsewhere/b.ts", "x".repeat(LANE_CONVERSATION_TITLE_MAX),
    undefined, "A or B? / When?", undefined,
  ]);
  expect(result.entries[0]).toMatchObject({ title: "Reading the files", output: "files" });
  expect(JSON.stringify(result)).not.toContain(SECRET_ARGUMENT);
  const plain = sanitizeConversation(items, false, null);
  expect(plain.entries.map((e) => e.id)).toEqual(result.entries.map((e) => e.id));
  expect(JSON.stringify(plain)).not.toContain("title");
});

test("only a tool entry still waiting for its output carries its call's progress", () => {
  const progress = new Map([["call-done", "half"], ["call-running", "so far"]]);
  const items = [assistant(call("bash", "call-done"), call("bash", "call-running"), call("read", "call-quiet")), tool("all")];
  const result = sanitizeConversation(items, false, null, new Set(), undefined, progress);
  expect(result.entries.map((e) => e.kind === "tool" ? [e.output, e.progress] : e.kind)).toEqual([
    ["all", undefined], [null, "so far"], [null, undefined],
  ]);
  expect(result.entries[0]).not.toHaveProperty("progress");
  const plain = sanitizeConversation(items, false, null);
  expect(JSON.stringify(plain)).not.toContain("progress");
});

test("long text and outputs are cut and marked truncated, and only the newest entries are kept", () => {
  const long = sanitizeConversation([user("u".repeat(LANE_CONVERSATION_TEXT_MAX + 1)), assistant(call("bash")), tool("o".repeat(LANE_CONVERSATION_OUTPUT_MAX + 5))], false, null);
  expect(long.entries.map((e) => [
    e.kind, e.kind === "tool" ? e.output?.length : e.kind === "thinking" ? e.ms : e.text.length,
    "truncated" in e ? e.truncated : undefined,
  ])).toEqual([
    ["user", LANE_CONVERSATION_TEXT_MAX, true], ["tool", LANE_CONVERSATION_OUTPUT_MAX, true],
  ]);
  const exact = sanitizeConversation([user("u".repeat(LANE_CONVERSATION_TEXT_MAX))], false, null);
  expect(exact.entries[0]).not.toHaveProperty("truncated");

  const many = sanitizeConversation(Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES + 3 }, (_, i) => user(`m${i}`)), false, null);
  expect(many.entries).toHaveLength(LANE_CONVERSATION_MAX_ENTRIES);
  expect(many.entries[0]).toMatchObject({ text: "m3" });
  expect(many.more).toBe(true);

  // 200 entries of the longest multibyte text would overflow a frame: the oldest are dropped to fit.
  const big = sanitizeConversation(Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES }, (_, i) => user(`${i} ${"한".repeat(LANE_CONVERSATION_TEXT_MAX)}`)), false, null);
  const bytes = Buffer.byteLength(JSON.stringify(big));
  expect(bytes).toBeLessThanOrEqual(CONVERSATION_MAX_BYTES);
  expect(bytes).toBeLessThan(MAX_FRAME_BYTES);
  expect(big.entries.length).toBeLessThan(LANE_CONVERSATION_MAX_ENTRIES);
  const newest = big.entries.at(-1);
  expect(newest?.kind === "user" && newest.text.startsWith(`${LANE_CONVERSATION_MAX_ENTRIES - 1} `)).toBe(true);
  expect(big.more).toBe(true);
});

test("the lane's launch prompt gives no entry, whatever omo expanded around it, and other user messages do", () => {
  const expanded = `${"skill instruction ".repeat(600)}<user-request>ulw set goal and work. ${laneLaunchPrompt("ulw", "/tmp/briefs/lane-a.md", "lane-a")}</user-request>`;
  expect(expanded.length).toBeGreaterThan(LANE_CONVERSATION_TEXT_MAX);
  const result = sanitizeConversation([
    user(expanded), assistant(text("on it"), call("bash")), tool("done"), user("[LEAD] check the tests"), user("please hurry"),
  ], false, null);
  expect(result.entries.map((e) => e.kind === "user" ? e.text : e.kind)).toEqual(["assistant", "tool", "[LEAD] check the tests", "please hurry"]);
  expect(isLaneLaunchPrompt(expanded)).toBe(true);
  expect(isLaneLaunchPrompt("Read and execute the lane brief at x")).toBe(false);
});

test("a message that calls a skill gives what the user wrote, not the skill's text before it", () => {
  const called = `The user explicitly invoked the "review" skill. Follow the instructions.\n\n<skill-instruction name="review">\n${"step ".repeat(2_000)}\n</skill-instruction>\n\n<user-request>\nCheck the login form\n</user-request>`;
  expect(called.length).toBeGreaterThan(LANE_CONVERSATION_TEXT_MAX);
  expect(sanitizeConversation([user(called)], false, null).entries).toMatchObject([{ kind: "user", text: "Check the login form" }]);
});

test("an item keeps its id in two overlapping windows, and identical items in one window get distinct ids", () => {
  const items = [user("a"), assistant(text("b"), call("bash")), tool("c"), user("ok"), user("ok"), assistant(text("d")), user("e")];
  const first = sanitizeConversation(items.slice(0, 5), false, null);
  const second = sanitizeConversation(items.slice(1), false, null);
  const ids = (r: typeof first) => new Map(r.entries.map((e) => [JSON.stringify({ ...e, id: undefined }), e.id]));
  const shared = [...ids(first)].filter(([key]) => ids(second).has(key));
  // The assistant text, its tool entry and the "ok" messages are in both windows (checked one by one below).
  expect(shared).toHaveLength(3);
  for (const [key, id] of shared) expect(ids(second).get(key)).toBe(id);
  const oks = second.entries.filter((e) => e.kind === "user" && e.text === "ok");
  expect(oks.map((e) => e.id)).toEqual(first.entries.filter((e) => e.kind === "user" && e.text === "ok").map((e) => e.id));
  expect(new Set(oks.map((e) => e.id)).size).toBe(2);
  for (const e of second.entries) expect(e.id).toMatch(/^[0-9a-f]{16}$/);
  expect(new Set(second.entries.map((e) => e.id)).size).toBe(second.entries.length);
});

test("terminal messages give the CLI's roles and error block ids without running omo", async () => {
  const omo = fakeOmo();
  const error = "x".repeat(500);
  const messages = async () => [
    { role: "user", content: "brief" },
    { role: "assistant", content: [text("checking"), call("read")] },
    { role: "tool", content: SECRET_SYSTEM },
    { role: "toolResult", content: [text("output")] },
    { role: "assistant", content: [text("partial")], stopReason: "error", errorMessage: `${error}extra` },
    { role: "assistant", content: text("single"), stopReason: "error", errorMessage: "failed" },
  ];
  const read = await omoThreadRead(omo.run, { session: SESSION, cwd: "/repo", messages });
  expect(read).toEqual(sanitizeConversation([
    user("brief"), assistant(text("checking"), call("read")), tool("output"),
    assistant(text("partial"), { type: "error", text: error }), assistant(text("single"), { type: "error", text: "failed" }),
  ], false, null));
  expect(omo.calls).toEqual([]);
});

test("terminal reads answer the newest messages, whatever they carry besides what an entry shows", async () => {
  const omo = fakeOmo();
  const read = (messages: unknown[]) => omoThreadRead(omo.run, {
    session: SESSION, cwd: "/repo", messages: async () => messages,
  });
  const many = Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES + 1 }, (_, i) => ({ role: "user", content: `m${i}` }));
  const window = await read(many);
  expect(said(window)).toEqual(many.slice(1).map((m) => `user:${m.content}`));
  expect(window.more).toBe(true);
  const heavy = await read([
    { role: "user", content: "first", metadata: "a".repeat(OMO_READ_MAX_BYTES) },
    { role: "assistant", content: "newest", metadata: "a".repeat(OMO_READ_MAX_BYTES) },
  ]);
  expect(said(heavy)).toEqual(["user:first", "assistant:newest"]);
  expect(heavy.more).toBe(false);
  expect(await read([])).toEqual({ entries: [], more: false, state: null });
  expect(omo.calls).toEqual([]);
});

test("screenshot results do not shrink a terminal read's window", async () => {
  const image = { type: "image", data: "A".repeat(600_000), mimeType: "image/png" };
  const messages: unknown[] = [{ role: "user", content: "brief" }];
  for (let i = 1; i <= 4; i++) {
    messages.push({ role: "assistant", content: [text(`step ${i}`), call("screenshot", `shot-${i}`)] });
    messages.push({ role: "toolResult", toolCallId: `shot-${i}`, content: [text(`captured ${i}`), image] });
  }
  const read = await omoThreadRead(fakeOmo().run, { session: SESSION, cwd: "/repo", messages: async () => messages });
  expect(read.more).toBe(false);
  expect(said(read)).toEqual([
    "user:brief", ...[1, 2, 3, 4].flatMap((i) => [`assistant:step ${i}`, "tool:screenshot"]),
  ]);
  expect(read.entries.filter((e) => e.kind === "tool").map((e) => e.output))
    .toEqual([1, 2, 3, 4].map((i) => `captured ${i}`));
});

test("an unavailable or throwing terminal falls back to the CLI including its state", async () => {
  for (const messages of [async () => undefined, () => { throw new Error("disconnected"); }]) {
    const omo = fakeOmo(ok([user("fallback")]));
    const read = await omoThreadRead(omo.run, { session: SESSION, cwd: "/repo", messages, busy: true });
    expect(read).toMatchObject({ state: "idle", entries: [{ text: "fallback" }] });
    expect(omo.calls.map((c) => c.argv)).toEqual([readArgv(false)]);
  }
});

test("a read runs omo thread read in the lane's cwd with the timeout, and retries once with --all-scope on not_found or scope_denied", async () => {
  const plain = fakeOmo(ok([user("hi")], { truncated: true, state: "running" }));
  expect(await omoThreadRead(plain.run, { session: SESSION, cwd: "/repo" })).toMatchObject({ entries: [{ kind: "user", text: "hi" }], more: true, state: "running" });
  expect(plain.calls).toEqual([{ argv: readArgv(false), opts: { cwd: "/repo", timeoutMs: OMO_READ_TIMEOUT_MS } }]);

  for (const code of ["not_found", "scope_denied"]) {
    const scoped = fakeOmo(omoError(code), ok([user("there")]));
    expect((await omoThreadRead(scoped.run, { session: SESSION, cwd: "/repo" })).entries).toMatchObject([{ text: "there" }]);
    expect(scoped.calls.map((c) => c.argv)).toEqual([readArgv(false), readArgv(true)]);
  }
});

test("delivered messages are put back as user entries at their place in the window, in file order", async () => {
  const brief = user("brief");
  const [a1, a2, a3] = [assistant(text("one")), assistant(text("two"), call("bash")), assistant(text("three"))];
  const done = tool("ok");
  const transcript = file(
    fileLine(brief), delivery("From unclassified / toodo\nolder than the window"), fileLine(a1), bookkeeping,
    delivery("From unclassified / toodo\nhello\nthere"), fileLine(a2), fileLine(done),
    delivery("From unclassified / toodo\nfirst"), bookkeeping, delivery("no header"), delivery(), fileLine(a3),
    delivery("From unclassified / toodo\nafter the read"),
  );
  // The file grew past the read, and gives the window.
  const read = await readWith([a1, a2, done], transcript);
  expect(said(read)).toEqual([
    "user:brief", "user:older than the window", "assistant:one", "user:hello\nthere", "assistant:two", "tool:bash",
    "user:first", "user:no header", "assistant:three", "user:after the read",
  ]);
  // A delivery keeps its id in a later read.
  const later = await readWith([a2, done, a3], transcript);
  expect(said(later)).toEqual([
    "user:brief", "user:older than the window", "assistant:one", "user:hello\nthere", "assistant:two", "tool:bash",
    "user:first", "user:no header", "assistant:three", "user:after the read",
  ]);
  const idOf = (r: typeof read, t: string) => r.entries.find((e) => e.kind === "user" && e.text === t)?.id;
  expect(idOf(later, "first")).toBe(idOf(read, "first")!);
  expect(JSON.stringify(read)).not.toContain("OMO_GATEWAY");
});

/** A message steered through the terminal's endpoint as omo 5.1.199 records it: its text as `content`, no `display_text`. */
const steered = (content: string, id: string) => ({
  customType: "session_control_delivery", content, display: true,
  details: { delivery_id: id, source: "session_control", deliverAs: "steer", sender: { kind: "external", platform: "rpc" } },
});

test("a message steered through the terminal's endpoint is put back by its content, live and from the file", async () => {
  const items = [user("brief"), assistant(text("one")), assistant(text("two"))];
  const transcript = file(
    fileLine(items[0]!), fileLine(items[1]!), JSON.stringify({ type: "custom_message", ...steered("say \"hi\"\n\nthere", "d1") }),
    fileLine(items[2]!),
  );
  const live = await readWith(items, transcript);
  expect(said(live)).toEqual(["user:brief", "assistant:one", "user:say \"hi\"\n\nthere", "assistant:two"]);
  expect(sessionWindow(whole(transcript), { cwd: "/repo" }).entries).toEqual(live.entries);
});

test("an external message keeps its display text, live and from the file", async () => {
  const items = [user("brief"), assistant(text("one")), assistant(text("two"))];
  const message = {
    ...steered("From a / b\nsecond line", "d1"),
    details: {
      ...steered("From a / b\nsecond line", "d1").details,
      sender: { kind: "external", platform: "Toodo" },
      display_text: "From a / b\nsecond line",
    },
  };
  const transcript = file(
    fileLine(items[0]!), fileLine(items[1]!), JSON.stringify({ type: "custom_message", ...message }),
    fileLine(items[2]!),
  );
  const live = await readWith(items, transcript);
  expect(said(live)).toEqual(["user:brief", "assistant:one", "user:From a / b\nsecond line", "assistant:two"]);
  expect(sessionWindow(whole(transcript), { cwd: "/repo" }).entries).toEqual(live.entries);
});

test("messages held while the session is stopped show once, where they arrived, before and after it goes on", async () => {
  const notice = (message: object) => JSON.stringify({
    type: "custom", customType: "session-notice", data: { notices: [{ producer: "session_control_delivery", message: { role: "custom", ...message } }] },
  });
  const sent = JSON.parse(delivery("From a / b\nheld one"));
  sent.details.delivery_id = "d1";
  const items = [user("brief"), assistant(text("stopped")), assistant(text("going on"))];
  const held = [fileLine(items[0]!), fileLine(items[1]!), notice(sent), notice(steered("held two", "d2"))];
  const shown = ["user:brief", "assistant:stopped", "user:held one", "user:held two"];
  expect(said(await readWith(items.slice(0, 2), file(...held)))).toEqual(shown);
  // A typed message releases each as an entry of its own; /resume folds them into one entry of omo's.
  const released = [JSON.stringify(sent), JSON.stringify({ type: "custom_message", ...steered("held two", "d2") })];
  const folded = [JSON.stringify({ type: "custom_message", customType: "session-resumed", content: [text("raw")], details: { folded_delivery_ids: ["d1", "d2"] } })];
  for (const lines of [released, folded]) {
    expect(said(await readWith(items, file(...held, ...lines, fileLine(items[2]!))))).toEqual([...shown, "assistant:going on"]);
  }
});

test("a message queued behind a running tool shows at once, and keeps its id once the tool ends", async () => {
  const custody = (id: string, state: string, message?: object) => JSON.stringify({
    type: "custom", customType: "work-custody",
    data: { id, key: `delivery:${id}`, state, ...(message ? { payload: { message: { role: "custom", ...message } } } : {}) },
  });
  const shown = steered("relayed", "d1");
  const first = { ...shown, details: { ...shown.details, display_text: "From a / b\nqueued one" } };
  const second = steered("queued two", "d2");
  const [brief, running, done, reply] = [user("brief"), assistant(text("on it"), call("bash")), tool("ok"), assistant(text("noted"))];
  const queued = [
    fileLine(brief), fileLine(running), custody("d1", "queued", first), custody("d2", "queued", second),
    custody("other", "queued", { customType: "monitor-event", content: "not a delivery", display: true }),
  ];
  const ended = [
    ...queued, fileLine(done), JSON.stringify({ type: "custom_message", ...first }),
    JSON.stringify({ type: "custom_message", ...second }), custody("d1", "consumed"), custody("d2", "consumed"), fileLine(reply),
  ];
  const before = ["user:brief", "assistant:on it", "tool:bash", "user:queued one", "user:queued two"];
  const live = await readWith([brief, running], file(...queued));
  expect(said(live)).toEqual(before);
  expect(sessionWindow(whole(file(...queued)), { cwd: "/repo" }).entries).toEqual(live.entries);
  const after = await readWith([brief, running, done, reply], file(...ended));
  expect(said(after)).toEqual([...before, "assistant:noted"]);
  expect(after.entries.slice(3, 5)).toEqual(live.entries.slice(3));
  expect(sessionWindow(whole(file(...ended)), { cwd: "/repo" }).entries).toEqual(after.entries);
});

test("a live read with system items and tool calls lacking the file's runtimeItemKey is answered from the file too", async () => {
  const system = { role: "system", content: JSON.stringify([text(SECRET_SYSTEM)]) };
  const [brief, a1, done, a2] = [user("brief"), assistant(text("one"), call("bash")), tool("ok"), assistant(text("two"))];
  // The file's tool call blocks carry a runtimeItemKey that the live read leaves out.
  const inFile = (item: OmoItem): string => {
    const content: unknown = JSON.parse(item.content);
    const keyed = Array.isArray(content) ? content.map((b) => b.type === "toolCall" ? { ...b, runtimeItemKey: "blk:1" } : b) : content;
    return fileLine({ ...item, content: JSON.stringify(keyed) });
  };
  const transcript = file(
    delivery("From unclassified / toodo\nolder than the window"), inFile(brief), inFile(a1), inFile(done),
    delivery("From unclassified / toodo\nhello"), inFile(a2), delivery("From unclassified / toodo\nafter the read"),
  );
  const read = await readWith([system, brief, a1, system, done, a2], transcript);
  expect(said(read)).toEqual([
    "user:older than the window", "user:brief", "assistant:one", "tool:bash", "user:hello", "assistant:two", "user:after the read",
  ]);
  expect(JSON.stringify(read)).not.toContain(SECRET_SYSTEM);
});

test("a live read of a session with a file gives every entry, thinking and tool ones included, the id a read of the file does", async () => {
  const timed = { ...thinking("plan"), startedAt: 1_000, endedAt: 1_500 };
  const [brief, a1, done, a2] = [user("brief"), assistant(timed, text("one"), call("bash")), tool("ok"), assistant(text("two"))];
  // The file's tool call block carries a runtimeItemKey that the live read leaves out.
  const inFile = (item: OmoItem): string => fileLine({
    ...item, content: JSON.stringify((JSON.parse(item.content) as object[]).map((b) => "arguments" in b ? { ...b, runtimeItemKey: "blk:1" } : b)),
  });
  const transcript = file(
    fileLine(brief), inFile(a1), fileLine(done), delivery("From unclassified / toodo\nhello"), fileLine(a2),
  );
  const fromFile = sessionWindow(whole(transcript), { cwd: "/repo", thinking: true, thinkingText: true });
  expect(fromFile.entries.map((e) => e.kind)).toEqual(["user", "thinking", "assistant", "tool", "user", "assistant"]);
  expect(fromFile.entries[1]).toMatchObject({ text: "plan" });
  const input = {
    session: SESSION, cwd: "/repo", thinking: true, thinkingText: true, transcript: async () => whole(transcript),
  };
  const viaCli = await omoThreadRead(fakeOmo(ok([brief, a1, done, a2])).run, input);
  expect(viaCli.entries).toEqual(fromFile.entries);
  const messages = async () => [brief, a1, done, a2].map((item) => ({
    role: item.role === "tool" ? "toolResult" : item.role, content: JSON.parse(item.content),
  }));
  expect((await omoThreadRead(fakeOmo().run, { ...input, messages })).entries).toEqual(fromFile.entries);
});

test("entries carry the time the file recorded their message only when asked, a tool entry its assistant message's", async () => {
  const [brief, a1, done, a2] = [user("brief"), assistant(text("one"), call("bash"), call("read")), tool("ok"), assistant(text("two"))];
  const transcript = file(
    stamped(fileLine(brief), "2026-12-18T01:00:00.000Z"), stamped(fileLine(a1), "2026-12-18T01:00:05.000Z"),
    stamped(fileLine(done), "2026-12-18T01:00:09.000Z"), stamped(delivery("From unclassified / toodo\nhello"), "2026-12-18T01:00:12.000Z"),
    stamped(fileLine(a2), "2026-12-18T01:00:20.000Z"),
  );
  const timed = await readWith([brief, a1, done, a2], transcript, true);
  expect(timed.entries.map((e) => [
    e.kind === "tool" ? `tool:${e.name}:${e.output}` : e.kind === "thinking" ? `thinking:${e.ms}` : `${e.kind}:${e.text}`, e.at,
  ])).toEqual([
    ["user:brief", Date.parse("2026-12-18T01:00:00.000Z")], ["assistant:one", Date.parse("2026-12-18T01:00:05.000Z")],
    ["tool:bash:ok", Date.parse("2026-12-18T01:00:05.000Z")], ["tool:read:null", Date.parse("2026-12-18T01:00:05.000Z")],
    ["user:hello", Date.parse("2026-12-18T01:00:12.000Z")], ["assistant:two", Date.parse("2026-12-18T01:00:20.000Z")],
  ]);
  // Without the ask the answer is what it was before entry times; the ids never depend on them.
  const plain = await readWith([brief, a1, done, a2], transcript);
  expect(JSON.stringify(plain)).not.toContain('"at"');
  expect(plain).toEqual({ ...timed, entries: timed.entries.map(({ at: _at, ...entry }) => entry) });
  // Without the file there are no times.
  expect(JSON.stringify(await readWith([brief, a1, done, a2], undefined, true))).not.toContain('"at"');
});

test("a live window is answered as it is while its file is missing, unreadable or gives no entry, else the file's is", async () => {
  const items = [user("brief"), assistant(text("one"))];
  const plain = said(sanitizeConversation(items, false, "idle"));
  for (const transcript of [undefined, new Error("EACCES"), "", "not json\n"]) {
    expect(said(await readWith(items, transcript))).toEqual(plain);
  }
  const other = file(fileLine(user("brief")), delivery("From a / b\nlost"), fileLine(assistant(text("other"))));
  expect(said(await readWith(items, other))).toEqual(["user:brief", "user:lost", "assistant:other"]);
  expect((await readWith([], file(delivery("From a / b\nalone"))))).toMatchObject({ entries: [{ text: "alone" }], more: false });
});

test("a session file's tail is read by the session id in its directory, and a missing one reads as undefined", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    await writeFile(join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl.claude-sdk-oauth-binding.json`), "{}");
    expect(await readSessionTail(dir, SESSION)).toBeUndefined();
    await writeFile(join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`), file(delivery("x")));
    expect(await readSessionTail(dir, SESSION)).toEqual(slice(file(delivery("x"))));
    expect(await readSessionTail(join(dir, "missing"), SESSION)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a session omo refuses as too large is read from its file: the newest window with its deliveries and times", async () => {
  const bash = { ...call("bash", "call-bash"), runtimeItemKey: "rk-1" };
  const lines = [
    bookkeeping, stamped(fileLine(user("first")), "2026-12-18T01:00:00.000Z"),
    stamped(fileLine(assistant(text("a1"), bash)), "2026-12-18T01:00:01.000Z"), fileLine(tool("out1")),
    stamped(delivery("From a / b\nowner says"), "2026-12-18T01:00:02.000Z"), fileLine(assistant(text("a2"))),
  ];
  const read = (asked: object) => {
    const omo = fakeOmo(omoError("message_too_large"));
    return { omo, answer: omoThreadRead(omo.run, { session: SESSION, cwd: "/repo", transcript: async () => whole(file(...lines)), ...asked }) };
  };
  const { omo, answer } = read({ times: true, older: true });
  const window = await answer;
  expect(omo.calls.map((c) => c.argv)).toEqual([readArgv(false)]);
  expect(said(window)).toEqual(["user:first", "assistant:a1", "tool:bash", "user:owner says", "assistant:a2"]);
  expect(window).toMatchObject({ more: false, state: null });
  expect(window).not.toHaveProperty("older");
  expect(window.entries[2]).toMatchObject({ kind: "tool", output: "out1", at: Date.parse("2026-12-18T01:00:01.000Z") });
  expect(window.entries.map((e) => e.at)).toEqual([
    Date.parse("2026-12-18T01:00:00.000Z"), Date.parse("2026-12-18T01:00:01.000Z"), Date.parse("2026-12-18T01:00:01.000Z"),
    Date.parse("2026-12-18T01:00:02.000Z"), undefined,
  ]);
  expect(JSON.stringify(window)).not.toContain(SECRET_ARGUMENT);
  // The file's bookkeeping properties do not change an entry's id (another value of the same length keeps the offsets).
  const plain = sessionWindow(whole(file(...lines.map((l) => l.replace('"runtimeItemKey":"rk-1"', '"runtimeItemKey":"rk-2"')))), { cwd: "/repo" });
  expect(plain.entries.map((e) => e.id)).toEqual(window.entries.map((e) => e.id));
  expect(JSON.stringify(await read({}).answer)).not.toContain('"at"');

  // Without the file the refusal stands, and other errors never read it.
  const unread = fakeOmo(omoError("message_too_large"));
  await expect(omoThreadRead(unread.run, { session: SESSION, cwd: "/repo", transcript: async () => undefined }))
    .rejects.toThrow("omo message_too_large");
  let asked = false;
  const failed = fakeOmo(omoError("invalid_arguments"));
  await expect(omoThreadRead(failed.run, { session: SESSION, cwd: "/repo", transcript: async () => { asked = true; return whole(""); } }))
    .rejects.toThrow("omo invalid_arguments");
  expect(asked).toBe(false);
});

test("a session read while the omo host is down or unreachable is read from its file, and without the file the error stands", async () => {
  const lines = [bookkeeping, fileLine(user("first")), fileLine(assistant(text("a1")))];
  for (const code of ["host_unavailable", "device_unavailable"]) {
    const down = fakeOmo(omoError(code));
    const window = await omoThreadRead(down.run, { session: SESSION, cwd: "/repo", transcript: async () => whole(file(...lines)) });
    expect(down.calls.map((c) => c.argv)).toEqual([readArgv(false)]);
    expect(said(window)).toEqual(["user:first", "assistant:a1"]);
    const unread = fakeOmo(omoError(code));
    await expect(omoThreadRead(unread.run, { session: SESSION, cwd: "/repo", transcript: async () => undefined }))
      .rejects.toThrow(code);
    await expect(omoThreadRead(fakeOmo(omoError(code)).run, { session: SESSION, cwd: "/repo" })).rejects.toThrow(code);
  }
});

test("a CLI read of a session with large images holds as many entries as the same session without them", async () => {
  const image = { type: "image", data: "A".repeat(400_000), mimeType: "image/png" };
  const session = (images: boolean): OmoItem[] => Array.from({ length: 40 }, (_, i) => [
    user(`ask ${i}`), assistant(text(`step ${i}`), call("screenshot", `shot-${i}`)),
    { role: "tool", content: JSON.stringify([text(`captured ${i}`), ...(images && i % 7 === 0 ? [image] : [])]) },
  ]).flat();
  // omo counts image data against --max-bytes: the image session's window holds only its newest 48 items.
  const read = (items: OmoItem[], answered: OmoItem[]) => omoThreadRead(fakeOmo(ok(answered)).run, {
    session: SESSION, cwd: "/repo", messages: async () => undefined, transcript: async () => whole(file(...items.map(fileLine))),
  });
  const shots = session(true);
  const withImages = await read(shots, shots.slice(-48));
  const plain = session(false);
  const without = await read(plain, plain);
  expect(withImages.entries).toHaveLength(without.entries.length);
  expect(said(withImages)[0]).toBe("user:ask 0");
  expect(said(withImages)[0]).toBe(said(without)[0]!);
  expect(withImages.more).toBe(false);
  expect(without.more).toBe(false);
  expect(JSON.stringify(withImages)).not.toContain("AAAA");
});

test("a timed-out read is read from the session's file, and without the file the timeout error stands", async () => {
  const lines = [bookkeeping, fileLine(user("first")), fileLine(assistant(text("a1")))];
  const timedOut = { code: 124, out: "", err: "", timedOut: true };
  const stalled = fakeOmo(timedOut);
  const window = await omoThreadRead(stalled.run, { session: SESSION, cwd: "/repo", transcript: async () => whole(file(...lines)) });
  expect(stalled.calls.map((c) => c.argv)).toEqual([readArgv(false)]);
  expect(stalled.calls[0]?.opts?.timeoutMs).toBe(OMO_READ_FALLBACK_TIMEOUT_MS);
  expect(said(window)).toEqual(["user:first", "assistant:a1"]);
  await expect(omoThreadRead(fakeOmo(timedOut).run, { session: SESSION, cwd: "/repo", transcript: async () => undefined }))
    .rejects.toThrow("omo thread read timed out after");
  const bare = fakeOmo(timedOut);
  await expect(omoThreadRead(bare.run, { session: SESSION, cwd: "/repo" }))
    .rejects.toThrow(`omo thread read timed out after ${OMO_READ_TIMEOUT_MS} ms`);
  expect(bare.calls[0]?.opts?.timeoutMs).toBe(OMO_READ_TIMEOUT_MS);
});

test("a window says where its oldest message starts, and the page before that offset holds the older entries whole", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    // 49 identical messages, one assistant message with a tool call and its result, then 199 more identical messages:
    // the newest 200 entries would split the assistant message from its tool call, so the window ends after it.
    const lines = [
      bookkeeping, ...Array.from({ length: 49 }, () => fileLine(user("same"))), fileLine(assistant(text("plan"), call("bash"))),
      fileLine(tool("out")), ...Array.from({ length: 199 }, () => fileLine(user("same"))),
    ];
    const offsetOf = (index: number) => lines.slice(0, index).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    await writeFile(join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`), file(...lines));

    const tail = await readSessionTail(dir, SESSION);
    expect(tail).toEqual(slice(file(...lines)));
    const window = sessionWindow(sessionItems(tail!), { cwd: "/repo", older: true });
    expect(window.entries).toHaveLength(199);
    expect(window).toMatchObject({ more: true, older: offsetOf(52), state: null });
    expect(sessionWindow(sessionItems(tail!), { cwd: "/repo" })).not.toHaveProperty("older");

    const earlier = await readSessionTail(dir, SESSION, window.older);
    expect(earlier).toEqual(slice(file(...lines.slice(0, 52))));
    const page = sessionWindow(sessionItems(earlier!), { cwd: "/repo", older: true });
    expect(said(page)).toEqual([...Array.from({ length: 49 }, () => "user:same"), "assistant:plan", "tool:bash"]);
    expect(page.entries[50]).toMatchObject({ kind: "tool", output: "out" });
    expect(page).toEqual({ entries: page.entries, more: false, state: null });

    // Every id is distinct across the pages, and the same line keeps its id in another read.
    const ids = [...window.entries, ...page.entries].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(sessionWindow(await itemsIn(dir, window.older), { cwd: "/repo" }).entries.map((e) => e.id))
      .toEqual(page.entries.map((e) => e.id));
    // A slice that starts after the file's start has older lines before it.
    expect(sessionWindow(sessionItems({ text: file(fileLine(user("late"))), from: 4096 }), { cwd: "/repo", older: true }))
      .toMatchObject({ more: true, older: 4096 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Every entry of `dir`'s session file, oldest first, paged back from `first` until a page has no `older`. */
const pagedBack = async (dir: string, first: ReturnType<typeof sanitizeConversation>) => {
  const pages = [first];
  for (let older = first.older; older !== undefined;) {
    const page = sessionWindow(await itemsIn(dir, older), { cwd: "/repo", older: true });
    expect(page.older ?? -1).toBeLessThan(older);
    pages.unshift(page);
    older = page.older;
  }
  return pages.flatMap((page) => page.entries);
};

test("a live window whose newest tool result alone fills the read budget is answered from the file and pages to the start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    const earlier = Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES + 50 }, (_, i) => user(`m${i}`));
    const reading = assistant(text("reading"), call("read"));
    const big = tool("x".repeat(OMO_READ_MAX_BYTES + 1));
    const items = [...earlier, reading, big];
    await writeFile(join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`), file(bookkeeping, ...items.map(fileLine)));
    const messages = items.map((item) => ({
      role: item.role === "tool" ? "toolResult" : item.role, content: JSON.parse(item.content),
    }));
    const omo = fakeOmo();
    const window = await omoThreadRead(omo.run, {
      session: SESSION, cwd: "/repo", messages: async () => messages, older: true,
      transcript: () => itemsIn(dir),
    });
    expect(omo.calls).toEqual([]);
    expect(window.entries.length).toBeGreaterThan(0);
    expect(window).toMatchObject({ more: true, state: null });
    expect(window.older).toBeNumber();
    expect(said(window).slice(-2)).toEqual(["assistant:reading", "tool:read"]);
    expect(window.entries.at(-1)).toMatchObject({ kind: "tool", truncated: true });

    const all = await pagedBack(dir, window);
    expect(said({ entries: all, more: false, state: null })).toEqual([
      ...earlier.map((_, i) => `user:m${i}`), "assistant:reading", "tool:read",
    ]);
    expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a working lane's answer says more exist only with an offset to page back from, however much of it no entry shows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    const path = join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`);
    // omo counts its own notes, each result's details and its text past the cut against its budget; no entry shows any.
    const messages: { role: string; content: unknown; details?: unknown }[] = [
      { role: "custom", content: "n".repeat(40_000) },
      { role: "user", content: laneLaunchPrompt("ulw", "/tmp/briefs/lane-a.md", "lane-a") },
    ];
    const lines = [JSON.stringify({ type: "custom_message", customType: "note", content: messages[0]!.content }), fileLine(user(messages[1]!.content as string))];
    const shown: string[] = [];
    const grow = (message: { role: string; content: unknown; details?: unknown }) => {
      messages.push(message);
      lines.push(JSON.stringify({ type: "message", message }));
    };
    let paged = 0;
    for (let i = 0; i < 120; i++) {
      grow({ role: "assistant", content: [text(`step ${i}`), call("bash", `c${i}`)] });
      grow({ role: "toolResult", content: [text("o".repeat(60_000))], details: { full: "o".repeat(20_000) } });
      shown.push(`assistant:step ${i}`, "tool:bash");
      if (i % 10 !== 9 && i > 20) continue;
      await writeFile(path, file(...lines));
      // omo's own window: the newest messages within its budget.
      let start = messages.length;
      for (let bytes = 0; start > 0; start--) {
        bytes += Buffer.byteLength(JSON.stringify(messages[start - 1]));
        if (bytes > OMO_READ_MAX_BYTES) break;
      }
      const items = messages.slice(start).map(({ role, content }) => ({
        role: role === "toolResult" ? "tool" : role === "custom" ? "system" : role, content: JSON.stringify(content),
      }));
      for (const viaTerminal of [true, false]) {
        const window = await omoThreadRead(fakeOmo(ok(items, { truncated: start > 0 })).run, {
          session: SESSION, cwd: "/repo", older: true, transcript: () => itemsIn(dir),
          ...(viaTerminal ? { messages: async () => messages } : {}),
        });
        expect(window.more).toBe(window.older !== undefined);
        expect(said(window)).toEqual(shown.slice(-window.entries.length));
        expect(window.entries.length).toBeGreaterThanOrEqual(Math.min(shown.length, LANE_CONVERSATION_MAX_ENTRIES - 1));
        expect(Buffer.byteLength(JSON.stringify(window))).toBeLessThan(MAX_FRAME_BYTES);
        if (window.more) paged += 1;
      }
    }
    expect(paged).toBeGreaterThan(0);
    const last = await omoThreadRead(fakeOmo().run, {
      session: SESSION, cwd: "/repo", older: true, messages: async () => messages, transcript: () => itemsIn(dir),
    });
    expect(said({ entries: await pagedBack(dir, last), more: false, state: null })).toEqual(shown);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a session file whose newest line is longer than the tail read pages before that line back to the start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    const lines = [
      bookkeeping, fileLine(user("first")), fileLine(assistant(text("a1"), call("bash"))), fileLine(tool("out1")),
      fileLine(assistant(text("reading"), call("read"))),
    ];
    const start = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    const huge = fileLine(tool("x".repeat(SESSION_TAIL_MAX_BYTES)));
    await writeFile(join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`), file(...lines, huge));

    const tail = await readSessionTail(dir, SESSION);
    expect(tail).toEqual({ text: "", from: start });
    const window = sessionWindow(sessionItems(tail!), { cwd: "/repo", older: true });
    expect(window).toEqual({ entries: [], more: true, older: start, state: null });
    expect(sessionWindow(sessionItems(tail!), { cwd: "/repo" })).not.toHaveProperty("older");

    const all = await pagedBack(dir, window);
    expect(said({ entries: all, more: false, state: null }))
      .toEqual(["user:first", "assistant:a1", "tool:bash", "assistant:reading", "tool:read"]);
    expect(all[2]).toMatchObject({ kind: "tool", output: "out1" });
    expect(all[4]).toMatchObject({ kind: "tool", output: null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** A blocking question's answer as omo records it while the question's call waits: held in a `work-custody` line. */
const queuedAnswer = JSON.stringify({
  type: "custom", customType: "work-custody",
  data: {
    state: "queued",
    payload: {
      message: {
        role: "custom", customType: "session_control_delivery", content: "answer", details: { delivery_id: "q1" },
      },
    },
  },
});

test("a page never starts at an answer queued between a question and its result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    // The newest LANE_CONVERSATION_MAX_ENTRIES entries start at the queued answer, between the call and its result.
    const later = Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES - 1 }, (_, i) => `m${i}`);
    const lines = [
      fileLine(user("before")), fileLine(assistant(call("ask_user_question"))), queuedAnswer,
      fileLine(tool("answered")),
      ...later.map((t) => fileLine(user(t))),
    ];
    await writeFile(join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`), file(...lines));

    const window = sessionWindow(await itemsIn(dir), { cwd: "/repo", older: true });
    const all = await pagedBack(dir, window);
    expect(said({ entries: all, more: false, state: null }))
      .toEqual(["user:before", "tool:ask_user_question", "user:answer", ...later.map((t) => `user:${t}`)]);
    expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
    expect(all[1]).toMatchObject({ kind: "tool", output: "answered" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a page never starts between parallel calls' results when a message was delivered between them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    // The newest LANE_CONVERSATION_MAX_ENTRIES entries start at the delivery, after the first result only.
    const later = Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES - 1 }, (_, i) => `m${i}`);
    const lines = [
      fileLine(user("before")), fileLine(assistant(call("read"), call("ask_user_question"))),
      fileLine(tool("file text")),
      queuedAnswer, fileLine(tool("answered")), ...later.map((t) => fileLine(user(t))),
    ];
    await writeFile(join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`), file(...lines));
    const calls = ["tool:read", "tool:ask_user_question"];
    const entries = ["user:before", ...calls, "user:answer", ...later.map((t) => `user:${t}`)];
    const expectWhole = (all: ReturnType<typeof sanitizeConversation>["entries"]) => {
      expect(said({ entries: all, more: false, state: null })).toEqual(entries);
      expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
      expect(all.slice(1, 3)).toMatchObject([{ output: "file text" }, { output: "answered" }]);
    };

    const window = sessionWindow(await itemsIn(dir), { cwd: "/repo", older: true });
    expectWhole(await pagedBack(dir, window));

    // A slice whose first line is the first result: its call lies before it, so no entry up to the second result may
    // start the page, the slice's first entry included.
    const from = lines.slice(0, 2).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    const cut = sessionWindow(sessionItems({ text: file(...lines.slice(2)), from }), { cwd: "/repo", older: true });
    expectWhole(await pagedBack(dir, cut));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an omo read of a session with a file says where its oldest message starts, only when asked and older ones exist", async () => {
  const items = [user("brief"), assistant(text("on it"))];
  const older = fileLine(user("earlier"));
  const placed = file(older, delivery("From a / b\nfirst"), fileLine(items[0]!), fileLine(items[1]!));
  const at = (transcript: string, asked: boolean) => omoThreadRead(fakeOmo(ok(items)).run, {
    session: SESSION, cwd: "/repo", transcript: async () => whole(transcript), ...(asked ? { older: true } : {}),
  });
  // The window starts at the file's start, so nothing older is left.
  expect(said(await at(placed, true))).toEqual(["user:earlier", "user:first", "user:brief", "assistant:on it"]);
  expect(await at(placed, true)).not.toHaveProperty("older");
  expect((await at(placed, true)).more).toBe(false);
  // A file too long for one window: omo called its window whole, but the file holds older entries, so the
  // window says there are more and where its oldest kept message starts.
  const earlier = Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES + 50 }, (_, i) => fileLine(user(`m${i}`)));
  const long = [...earlier, delivery("From a / b\nfirst"), fileLine(items[0]!), fileLine(items[1]!)];
  const offset = long.slice(0, 53).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  const paged = await at(file(...long), true);
  expect(paged).toMatchObject({ older: offset, more: true });
  expect(said(paged).slice(0, 1)).toEqual(["user:m53"]);
  expect(said(paged).slice(-3)).toEqual(["user:first", "user:brief", "assistant:on it"]);
  expect(await at(file(...long), false)).not.toHaveProperty("older");
  // Nothing but the launch prompt and bookkeeping before it, or a window the file does not hold (the file's own
  // window is answered, which starts at the file's start): no older.
  const launch = fileLine(user(laneLaunchPrompt("ulw", "/tmp/briefs/lane-a.md", "lane-a")));
  expect(await at(file(bookkeeping, launch, fileLine(items[0]!), fileLine(items[1]!)), true)).not.toHaveProperty("older");
  expect(await at(file(older, fileLine(user("other"))), true)).not.toHaveProperty("older");
});

test("an omo window whose newest message is not in the session file yet is answered from the file", async () => {
  const brief = user("brief");
  const reply = assistant(text("on it"));
  const unwritten = assistant(text("still writing"));
  const live = [brief, reply, unwritten];
  const earlier = Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES + 2 }, (_, i) => fileLine(user(`m${i}`)));
  const lines = [...earlier, fileLine(brief), fileLine(reply)];
  const transcript = file(...lines);
  const read = (asked: boolean) => omoThreadRead(fakeOmo(ok(live, { truncated: true, state: "running" })).run, {
    session: SESSION, cwd: "/repo", transcript: async () => whole(transcript), ...(asked ? { older: true } : {}),
  });
  // The oldest kept entry is the file's fifth line: the last LANE_CONVERSATION_MAX_ENTRIES of its entries are kept.
  const offset = lines.slice(0, 4).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  const paged = await read(true);
  expect(paged.older).toBe(offset);
  expect(paged.state).toBe("running");
  expect(paged.more).toBe(true);
  expect(paged.entries).toHaveLength(LANE_CONVERSATION_MAX_ENTRIES);
  expect(said(paged).slice(0, 2)).toEqual(["user:m4", "user:m5"]);
  expect(said(paged).slice(-3)).toEqual(["user:m" + (LANE_CONVERSATION_MAX_ENTRIES + 1), "user:brief", "assistant:on it"]);
  expect(said(paged)).not.toContain("assistant:still writing");
  expect(paged).toEqual({ ...sessionWindow(whole(transcript), { cwd: "/repo", older: true }), state: "running" });
  // Without older asked the file's window says only that there are more.
  const live3 = await read(false);
  expect(live3.entries).toEqual(paged.entries);
  expect(live3).not.toHaveProperty("older");
  expect(live3.state).toBe("running");
  expect(live3.more).toBe(true);
});

test("an omo error, a timeout, a failed exit, unparsable output or a missing binary rejects with why, retrying only scope errors", async () => {
  const cases: [string, (Ran | Error)[], string, number][] = [
    ["host down", [omoError("host_unavailable")], "omo host_unavailable: omo says host_unavailable", 1],
    ["no host reachable", [omoError("device_unavailable")], "omo device_unavailable: omo says device_unavailable", 1],
    ["not found anywhere", [omoError("not_found"), omoError("not_found")], "omo not_found", 2],
    ["timeout", [{ code: 124, out: "", err: "", timedOut: true }], `omo thread read timed out after ${OMO_READ_TIMEOUT_MS} ms`, 1],
    ["exit", [{ code: 2, out: "", err: "boom" }], "omo exit 2: boom", 1],
    ["garbage", [{ code: 0, out: "not json", err: "" }], "omo answered no ok JSON with items", 1],
    ["no binary", [new Error("ENOENT omo")], "omo not run: ENOENT omo", 1],
  ];
  for (const [why, answers, message, runs] of cases) {
    const omo = fakeOmo(...answers);
    await expect(omoThreadRead(omo.run, { session: SESSION, cwd: "/repo" }), why).rejects.toThrow(message);
    expect([why, omo.calls.length]).toEqual([why, runs]);
  }
});

test("q.lane.conversation reads the lane's own omo session in its cwd, and says why for a lane it cannot read", async () => {
  const world = newHcWorld();
  world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  const omoCalls: { argv: string[]; opts?: RunOptions }[] = [];
  const resolutionCalls: { argv: string[]; opts?: RunOptions }[] = [];
  const run = async (argv: readonly string[], opts?: RunOptions): Promise<Ran> => {
    if (argv[0] !== "omo") resolutionCalls.push({ argv: [...argv], ...(opts ? { opts } : {}) });
    if (argv[0] === "ps" && argv[1] === "-A") return { code: 0, out: `  100     1 -zsh\n  200   100 omo --session ${SESSION} --model m1`, err: "" };
    if (argv[0] === "omo") { omoCalls.push({ argv: [...argv], ...(opts ? { opts } : {}) }); return ok(items); }
    return hcAnswer(world, argv) ?? { code: 0, out: "", err: "" };
  };
  let items = [user("brief"), assistant(text("on it"))];
  const lanes: Record<string, { pane?: string; cwd?: string }> = { "lane-a": { pane: "hc:t1", cwd: "/repo" }, "lane-b": { cwd: "/repo" } };
  const deps = { run, lane: (key: string) => lanes[key], sessionsDir: "/nonexistent-sessions" };
  expect((await queryLaneConversation(deps, { key: "lane-a" })).entries.map((e) => e.kind)).toEqual(["user", "assistant"]);
  expect(omoCalls).toEqual([{ argv: readArgv(false), opts: { cwd: "/repo", timeoutMs: OMO_READ_FALLBACK_TIMEOUT_MS } }]);
  // Every command that resolves the session carries the short limit, while the omo read keeps its own.
  expect(resolutionCalls.some((c) => c.argv[0] === "ps")).toBe(true);
  expect(resolutionCalls.some((c) => c.argv[0] === "hc")).toBe(true);
  for (const c of resolutionCalls) expect([c.argv, c.opts?.timeoutMs]).toEqual([c.argv, SESSION_RESOLUTION_TIMEOUT_MS]);

  await expect(queryLaneConversation(deps, { key: "lane-z" })).rejects.toThrow("RUNNER_LANE_CONVERSATION lane-z is not a lane this runner holds");
  await expect(queryLaneConversation(deps, { key: "lane-b" })).rejects.toThrow("RUNNER_LANE_CONVERSATION lane-b has no pane");
  await expect(queryLaneConversation(deps, { key: "../x" })).rejects.toThrow("RUNNER_LANE_KEY_INVALID");
  const noAgent = { ...deps, run: async (argv: readonly string[]): Promise<Ran> => argv[0] === "ps" ? { code: 0, out: "  100     1 -zsh", err: "" } : hcAnswer(world, argv) ?? { code: 0, out: "", err: "" } };
  await expect(queryLaneConversation(noAgent, { key: "lane-a" })).rejects.toThrow("RUNNER_LANE_CONVERSATION lane-a runs no omo session in its pane");
  expect(omoCalls).toHaveLength(1);

  const ready = Promise.withResolvers<void>();
  const changed = Promise.withResolvers<{
    version: number; live: string; failed: ReadonlySet<string>; progress: ReadonlyMap<string, string>;
  }>();
  const omoWatch = { wait: (session: string, after?: number, ms?: number) => {
    // The first read (after 0) holds only briefly; the watch keeps subscribing for the next read.
    expect([session, after, ms]).toEqual([SESSION, 0, LANE_CONVERSATION_FIRST_READ_HOLD_MS]);
    ready.resolve();
    return changed.promise;
  } };
  const held = queryLaneConversation({ ...deps, omoWatch }, { key: "lane-a", after: 0 });
  await ready.promise;
  expect(omoCalls).toHaveLength(1);
  changed.resolve({ version: 1, live: "starting", failed: new Set(["call-x"]), progress: new Map([["call-x", "partial"]]) });
  const answer = await held;
  expect(answer).toMatchObject({ version: 1, live: "starting", entries: [{ text: "brief" }, { text: "on it" }] });
  expect(Object.keys(answer).sort()).toEqual(["entries", "live", "more", "state", "version"]);
  expect(omoCalls).toHaveLength(2);
  const holds: unknown[][] = [];
  const recording = { wait: async (...args: unknown[]) => { holds.push(args); return undefined; } };
  await queryLaneConversation({ ...deps, omoWatch: recording }, { key: "lane-a", after: 2 });
  expect(holds).toEqual([[SESSION, 2]]);
  const failed = { wait: async () => { throw new Error("unavailable"); } };
  const plain = await queryLaneConversation({ ...deps, omoWatch: failed }, { key: "lane-a", after: 1 });
  expect(plain.version).toBeUndefined();
  expect(plain.entries).toHaveLength(2);
  const unasked = { wait: () => { throw new Error("a read without after must not watch"); } };
  expect((await queryLaneConversation({ ...deps, omoWatch: unasked }, { key: "lane-a" })).version).toBeUndefined();

  // Only a supervisor that asks for tool statuses gets the failed mark; neither answer carries the call ids.
  items = [assistant(call("bash", "call-bash")), tool("boom")];
  const watching = { wait: async () => ({ version: 3, failed: new Set(["call-bash"]), progress: new Map<string, string>() }) };
  const asked = await queryLaneConversation({ ...deps, omoWatch: watching }, { key: "lane-a", after: 2, toolStatus: true });
  expect(asked).toEqual({ entries: [{ kind: "tool", id: expect.any(String), name: "bash", output: "boom", failed: true }], more: false, state: "idle", version: 3 });
  const quiet = await queryLaneConversation({ ...deps, omoWatch: watching }, { key: "lane-a", after: 2 });
  expect(quiet.entries[0]).not.toHaveProperty("failed");
  expect(Object.keys(quiet).sort()).toEqual(["entries", "more", "state", "version"]);
  expect(JSON.stringify([asked, quiet])).not.toContain("call-bash");

  // Likewise only one that asks for titles gets them.
  const titled = await queryLaneConversation({ ...deps, omoWatch: watching }, { key: "lane-a", toolTitle: true });
  expect(titled.entries[0]).toMatchObject({ name: "bash", title: `run ${SECRET_ARGUMENT}` });
  expect(quiet.entries[0]).not.toHaveProperty("title");

  // The delivered messages come from the session's file in omo's directory for the lane's cwd.
  items = [user("brief"), assistant(text("on it"))];
  const sessionReads: [string, string][] = [];
  const readSession = async (dir: string, session: string) => {
    sessionReads.push([dir, session]);
    return whole(file(fileLine(items[0]!), delivery("From unclassified / toodo\nhow is it going"), fileLine(items[1]!)));
  };
  const delivered = await queryLaneConversation({ ...deps, sessionFiles: { read: readSession } }, { key: "lane-a" });
  expect(said(delivered)).toEqual(["user:brief", "user:how is it going", "assistant:on it"]);
  expect(sessionReads).toEqual([["/nonexistent-sessions/--repo--", SESSION]]);

  const terminal = {
    wait: async () => ({ ...await watching.wait(), activity: { doing: "working" as const, step: null } }),
    messages: async (session: string) => session === SESSION
      ? [{ role: "user", content: "brief" }, { role: "assistant", content: [text("on it")] }] : undefined,
  };
  const callsBefore = omoCalls.length;
  const live = await queryLaneConversation({ ...deps, sessionFiles: { read: readSession }, omoWatch: terminal }, { key: "lane-a", after: 2 });
  expect(live).toEqual({ ...delivered, state: "running", version: 3 });
  expect(omoCalls).toHaveLength(callsBefore);

  // Only one that asks for entry times gets them.
  const timedSession = async () => whole(file(
    stamped(fileLine(items[0]!), "2026-12-18T01:00:00.000Z"), stamped(fileLine(items[1]!), "2026-12-18T01:00:07.000Z"),
  ));
  const timed = await queryLaneConversation({ ...deps, sessionFiles: { read: timedSession } }, { key: "lane-a", entryTime: true });
  expect(timed.entries.map((e) => e.at)).toEqual([Date.parse("2026-12-18T01:00:00.000Z"), Date.parse("2026-12-18T01:00:07.000Z")]);
  const untimed = await queryLaneConversation({ ...deps, sessionFiles: { read: timedSession } }, { key: "lane-a" });
  expect(JSON.stringify(untimed)).not.toContain('"at"');

  // And only one that asks for progress gets a running call's output so far.
  items = [assistant(call("bash", "call-bash"))];
  const running = { wait: async () => ({ version: 4, failed: new Set<string>(), progress: new Map([["call-bash", "building"]]) }) };
  const progressing = await queryLaneConversation({ ...deps, omoWatch: running }, { key: "lane-a", after: 3, toolProgress: true });
  expect(progressing.entries).toEqual([{ kind: "tool", id: expect.any(String), name: "bash", output: null, progress: "building" }]);
  const unprogressed = await queryLaneConversation({ ...deps, omoWatch: running }, { key: "lane-a", after: 3 });
  expect(unprogressed.entries[0]).not.toHaveProperty("progress");

  // And only one that asks for thinking times gets a message's thinking entry and how long the lane thinks now.
  items = [assistant({ ...thinking(SECRET_THINKING), startedAt: 10, endedAt: 70 }, text("planned"))];
  const thinkingNow = {
    wait: async () => ({
      version: 5, failed: new Set<string>(), progress: new Map<string, string>(), thinking: 1_200,
      thinkingText: `now ${SECRET_THINKING}`,
    }),
  };
  const thought = await queryLaneConversation({ ...deps, omoWatch: thinkingNow }, { key: "lane-a", after: 4, thinkingTime: true });
  expect(thought).toEqual({
    entries: [{ kind: "thinking", id: expect.any(String), ms: 60 }, { kind: "assistant", id: expect.any(String), text: "planned" }],
    more: false, state: "idle", version: 5, thinking: 1_200,
  });
  const unthought = await queryLaneConversation({ ...deps, omoWatch: thinkingNow }, { key: "lane-a", after: 4 });
  expect(Object.keys(unthought).sort()).toEqual(["entries", "more", "state", "version"]);
  expect(unthought.entries.map((e) => e.kind)).toEqual(["assistant"]);
  const plainThought = await queryLaneConversation({ ...deps, omoWatch: thinkingNow }, { key: "lane-a", thinkingTime: true });
  expect(plainThought.entries.map((e) => e.kind)).toEqual(["thinking", "assistant"]);
  expect(plainThought).not.toHaveProperty("thinking");
  expect(JSON.stringify([thought, unthought, plainThought])).not.toContain(SECRET_THINKING);

  // And only one that asks for both thinking times and texts gets what it thought, in the entries and live.
  const textAsk = { key: "lane-a", after: 4, thinkingTime: true, thinkingText: true };
  expect(await queryLaneConversation({ ...deps, omoWatch: thinkingNow }, textAsk)).toEqual({
    ...thought, entries: [{ ...thought.entries[0]!, text: SECRET_THINKING }, thought.entries[1]!],
    thinkingText: `now ${SECRET_THINKING}`,
  } as typeof thought);
  expect(await queryLaneConversation({ ...deps, omoWatch: thinkingNow }, { ...textAsk, thinkingTime: undefined }))
    .toEqual(unthought);

  // And only one that asks for the session's status line gets it from the watch.
  const status = { cwd: "~/repo", cost: 0.5, monitors: { count: 1, names: ["ci"] }, background: { count: 0, names: [] } };
  const watched = { wait: async () => ({ version: 6, failed: new Set<string>(), progress: new Map<string, string>(), status }) };
  expect((await queryLaneConversation({ ...deps, omoWatch: watched }, { key: "lane-a", after: 5, sessionStatus: true })).status)
    .toEqual(status);
  expect(await queryLaneConversation({ ...deps, omoWatch: watched }, { key: "lane-a", after: 5 })).not.toHaveProperty("status");

  // And only one that asks for both thinking times and it gets how long the message being written thought.
  items = [assistant(text("earlier"))];
  const writing = {
    wait: async () => ({
      version: 7, live: "The ans", liveThought: 900, thinkingText: "weighing",
      failed: new Set<string>(), progress: new Map<string, string>(),
    }),
  };
  const frozen = { key: "lane-a", after: 6, thinkingTime: true, liveThought: true };
  expect(await queryLaneConversation({ ...deps, omoWatch: writing }, frozen)).toMatchObject({ live: "The ans", liveThought: 900 });
  for (const ask of [{ ...frozen, liveThought: undefined }, { ...frozen, thinkingTime: undefined }]) {
    expect(await queryLaneConversation({ ...deps, omoWatch: writing }, ask)).not.toHaveProperty("liveThought");
    // What it thought never comes without the time it belongs to.
    expect(await queryLaneConversation({ ...deps, omoWatch: writing }, { ...ask, thinkingText: true }))
      .not.toHaveProperty("thinkingText");
  }
  expect(await queryLaneConversation({ ...deps, omoWatch: writing }, frozen)).not.toHaveProperty("thinkingText");
  expect(await queryLaneConversation({ ...deps, omoWatch: writing }, { ...frozen, thinkingText: true }))
    .toMatchObject({ liveThought: 900, thinkingText: "weighing" });

  // A message that ended while the session was read is over: its entry shows it, and nothing of it shows live.
  const ending = (version: number) => ({
    wait: async () => ({
      version: 8, live: "The ans", liveThought: 900, thinkingText: "all",
      failed: new Set<string>(), progress: new Map<string, string>(),
    }),
    live: () => ({ items: [], results: new Map(), version }),
  });
  expect(await queryLaneConversation({ ...deps, omoWatch: ending(8) }, frozen)).toMatchObject({ live: "The ans", liveThought: 900 });
  const over = await queryLaneConversation({ ...deps, omoWatch: ending(9) }, { ...frozen, thinkingText: true });
  for (const key of ["live", "liveThought", "thinkingText"]) expect(over).not.toHaveProperty(key);
});

test("q.lane.conversation with before answers the page before that offset from the session's file at once", async () => {
  const world = newHcWorld();
  world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  const omoCalls: string[][] = [];
  const run = async (argv: readonly string[]): Promise<Ran> => {
    if (argv[0] === "ps" && argv[1] === "-A") return { code: 0, out: `  100     1 -zsh\n  200   100 omo --session ${SESSION} --model m1`, err: "" };
    if (argv[0] === "omo") { omoCalls.push([...argv]); return ok([user("newest")]); }
    return hcAnswer(world, argv) ?? { code: 0, out: "", err: "" };
  };
  const sessionReads: unknown[][] = [];
  const readSession = async (dir: string, session: string, before?: number) => {
    sessionReads.push([dir, session, before]);
    return { text: file(stamped(fileLine(user("older")), "2026-12-18T01:00:00.000Z"), fileLine(assistant(text("reply")))), from: 100 };
  };
  const unwatched = { wait: () => { throw new Error("a page must not watch"); } };
  const deps = { run, lane: () => ({ pane: "hc:t1", cwd: "/repo" }), sessionsDir: "/nonexistent-sessions", omoWatch: unwatched, readSession };
  const page = await queryLaneConversation(deps, { key: "lane-a", before: 500, olderPages: true, entryTime: true });
  expect(page).toEqual({
    entries: [
      { kind: "user", id: expect.any(String), text: "older", at: Date.parse("2026-12-18T01:00:00.000Z") },
      { kind: "assistant", id: expect.any(String), text: "reply" },
    ],
    more: true, older: 100, state: null,
  });
  expect(sessionReads).toEqual([["/nonexistent-sessions/--repo--", SESSION, 500]]);
  expect(omoCalls).toEqual([]);
  expect(await queryLaneConversation(deps, { key: "lane-a", before: 500 })).not.toHaveProperty("older");
  const thinker = {
    ...deps,
    readSession: async () =>
      slice(file(fileLine(assistant({ ...thinking("plan"), startedAt: 0, endedAt: 5 }, text("reply"))))),
  };
  const thinkingPage = { key: "lane-a", before: 500, thinkingTime: true };
  expect((await queryLaneConversation(thinker, { ...thinkingPage, thinkingText: true })).entries[0])
    .toMatchObject({ ms: 5, text: "plan" });
  expect((await queryLaneConversation(thinker, thinkingPage)).entries[0]).not.toHaveProperty("text");

  await expect(queryLaneConversation(deps, { key: "lane-a", before: 500, after: 2 })).rejects.toThrow("RUNNER_LANE_CONVERSATION_INVALID");
  await expect(queryLaneConversation(deps, { key: "lane-a", before: -1 })).rejects.toThrow("RUNNER_LANE_CONVERSATION_INVALID");
  const unreadable = { ...deps, readSession: async () => undefined };
  await expect(queryLaneConversation(unreadable, { key: "lane-a", before: 500 }))
    .rejects.toThrow("RUNNER_LANE_CONVERSATION lane-a has no session file to read older entries from");
  expect(omoCalls).toEqual([]);
});

test("q.lane.conversation reads a closed lane's newest non-empty session file without running omo", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omo-agent-"));
  const sessions = join(agentDir, "sessions");
  mkdirSync(sessions);
  try {
    const closedDir = join(sessions, "--Users-me-.toodo-worktree-toodo-lane-c--");
    mkdirSync(closedDir);
    writeFileSync(join(closedDir, `2027-01-15T08-00-00-000Z_${SESSION}.jsonl`),
      file(fileLine(user("brief")), fileLine(assistant(text("done")))));
    writeFileSync(join(closedDir, "2027-01-16T08-00-00-000Z_99999999-9999-4999-8999-999999999999.jsonl"), "");
    const keptDir = sessionDirFor(sessions, "/gone/lane-d");
    mkdirSync(keptDir);
    writeFileSync(join(keptDir, `2027-01-15T08-00-00-000Z_${SESSION}.jsonl`),
      file(fileLine(assistant({ type: "toolCall", id: "c", name: "read", arguments: { path: "/gone/lane-d/a.ts" } }))));
    const { run, calls } = fakeOmo();
    const lanes: Record<string, { pane?: string; cwd?: string }> = { "lane-d": { cwd: "/gone/lane-d" }, "lane-e": { cwd: sessions } };
    const unwatched = { wait: () => { throw new Error("a closed lane must not watch"); } };
    const deps = { run, lane: (key: string) => lanes[key], sessionsDir: sessions, omoWatch: unwatched };

    // No record: found by its key alone, the newer empty stray skipped, and answered without waiting on `after`.
    const closed = await queryLaneConversation(deps, { key: "lane-c", after: 4 });
    expect(closed).toMatchObject({ entries: [{ text: "brief" }, { text: "done" }], more: false });
    expect(closed.version).toBeUndefined();
    expect(closed.state).toBeNull();
    expect(calls).toEqual([]);
    const thinker = {
      ...deps,
      readSession: async () => slice(file(fileLine(assistant({ ...thinking("plan"), startedAt: 0, endedAt: 5 })))),
    };
    expect((await queryLaneConversation(thinker, { key: "lane-c", thinkingTime: true, thinkingText: true })).entries)
      .toEqual([{ kind: "thinking", id: expect.any(String), ms: 5, text: "plan" }]);
    await expect(queryLaneConversation({ ...deps, readSession: async () => undefined }, { key: "lane-c" }))
      .rejects.toThrow("RUNNER_LANE_CONVERSATION lane-c has no session file");

    // Even with the worktree gone, titles stay relative to the lane's cwd.
    const kept = await queryLaneConversation(deps, { key: "lane-d", toolTitle: true });
    expect(kept.entries[0]).toMatchObject({ name: "read", title: "a.ts" });
    expect(calls).toEqual([]);

    // An existing cwd still needs a readable session file.
    await expect(queryLaneConversation(deps, { key: "lane-e" })).rejects.toThrow("RUNNER_LANE_CONVERSATION lane-e has no pane");
    const liveDir = sessionDirFor(sessions, sessions);
    mkdirSync(liveDir);
    writeFileSync(join(liveDir, `2027-01-15T08-00-00-000Z_${SESSION}.jsonl`), file(fileLine(user("here"))));
    expect(said(await queryLaneConversation(deps, { key: "lane-e" }))).toEqual(["user:here"]);
    expect(calls).toEqual([]);
    await expect(queryLaneConversation(deps, { key: "lane-z" })).rejects.toThrow("RUNNER_LANE_CONVERSATION lane-z is not a lane this runner holds");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("q.lane.conversation reads a closed lane's session from the archive the cleanup moved it to, the live one first", async () => {
  const ARCHIVED = "88888888-8888-4888-8888-888888888888";
  const agentDir = mkdtempSync(join(tmpdir(), "omo-agent-"));
  const sessions = join(agentDir, "sessions");
  const archived = join(agentDir, "sessions-archive", "--Users-me-.toodo-worktree-toodo-lane-f--");
  mkdirSync(sessions);
  mkdirSync(archived, { recursive: true });
  writeFileSync(join(archived, `2027-01-15T08-00-00-000Z_${ARCHIVED}.jsonl`), file(fileLine(user("archived"))));
  const later = new Date(Date.now() + 3_600_000);
  utimesSync(join(archived, `2027-01-15T08-00-00-000Z_${ARCHIVED}.jsonl`), later, later);
  try {
    const { run, calls } = fakeOmo();
    const deps = { run, lane: () => undefined, sessionsDir: sessions };
    expect((await queryLaneConversation(deps, { key: "lane-f" })).entries).toMatchObject([{ text: "archived" }]);
    expect(calls).toEqual([]);

    // A session still in the live directory wins over a newer archived one.
    const live = join(sessions, "--Users-me-.toodo-worktree-toodo-lane-f--");
    mkdirSync(live);
    writeFileSync(join(live, `2027-01-14T08-00-00-000Z_${SESSION}.jsonl`), file(fileLine(user("live"))));
    expect(said(await queryLaneConversation(deps, { key: "lane-f" }))).toEqual(["user:live"]);
    expect(calls).toEqual([]);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("q.lane.conversation says with forkSource which closed session can be forked and how much context it held", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omo-agent-"));
  const sessions = join(agentDir, "sessions"), archive = join(agentDir, "sessions-archive");
  const used = (tokens: number) => JSON.stringify({
    type: "message", message: { role: "assistant", content: [text("done")], usage: { input: 2, cacheRead: tokens - 12, cacheWrite: 7, output: 3 } },
  });
  const write = (root: string, key: string, ...lines: string[]) => {
    const dir = join(root, `--Users-me-.toodo-worktree-toodo-${key}--`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `2027-01-15T08-00-00-000Z_${SESSION}.jsonl`), file(...lines));
  };
  write(sessions, "lane-g", used(500), used(900), fileLine(user("thanks")));
  write(sessions, "lane-h", used(900), JSON.stringify({ type: "compaction", summary: "short" }));
  write(archive, "lane-i", used(900));
  try {
    const deps = { run: fakeOmo().run, lane: () => undefined, sessionsDir: sessions };
    const fork = async (key: string, body = {}) => (await queryLaneConversation(deps, { key, forkSource: true, ...body })).fork;
    expect(await fork("lane-g")).toEqual({ session: SESSION, tokens: 900 });
    expect(await fork("lane-h")).toEqual({ session: SESSION });
    expect(await fork("lane-i")).toBeUndefined();
    expect(await fork("lane-g", { before: 400 })).toBeUndefined();
    expect(await queryLaneConversation(deps, { key: "lane-g" })).not.toHaveProperty("fork");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("q.lane.conversation reads each session q.lane.sessions lists, wherever its file lies, and no other", async () => {
  const home = mkdtempSync(join(tmpdir(), "omo-agent-"));
  const id = (n: number) => `01a2532f-0000-4000-8000-00000000000${n}`;
  const write = (root: string, cwd: string, n: number) => {
    const dir = join(home, root, `--${cwd}--`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `2027-01-15T08-00-00-000Z_${id(n)}.jsonl`), file(fileLine(user(`session ${n}`))));
  };
  write("sessions", "repo-lane-j", 1);
  write("sessions-archive", "elsewhere", 2);
  write("sessions", "repo-lane-j", 4);
  const list = laneSessionsFile("lane-j", home);
  mkdirSync(dirname(list), { recursive: true });
  writeFileSync(list, [1, 2, 3].map((n) => `${JSON.stringify({ session: id(n), at: n })}\n`).join("") + '{"session":"01');
  try {
    const deps = { run: fakeOmo().run, lane: () => undefined, sessionsDir: join(home, "sessions"), home };
    expect(await queryLaneSessions(deps, { key: "lane-k" })).toEqual({ sessions: [] });
    expect((await queryLaneSessions(deps, { key: "lane-j" })).sessions.map((v) => v.session)).toEqual([id(1), id(2), id(3)]);
    const read = async (n: number) => said(await queryLaneConversation(deps, { key: "lane-j", session: id(n) }));
    expect([await read(1), await read(2), await read(3)]).toEqual([["user:session 1"], ["user:session 2"], []]);
    await expect(read(4)).rejects.toThrow("never had session");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** A home where `lane` kept a list of `visits` and omo saved `sessions` by id, each message as `[at, text]`. */
const lanesHome = (
  lane: string, visits: readonly (readonly [string, number])[], sessions: Readonly<Record<string, readonly (readonly [number, string])[]>>,
) => {
  const home = mkdtempSync(join(tmpdir(), "omo-agent-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "sessions", `--repo-${lane}--`);
  mkdirSync(dir, { recursive: true });
  for (const [session, messages] of Object.entries(sessions)) {
    writeFileSync(join(dir, `2027-01-15T08-00-00-000Z_${session}.jsonl`), file(...messages.map(([at, content]) =>
      JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message: says(at, content) }))));
  }
  const list = laneSessionsFile(lane, home);
  mkdirSync(dirname(list), { recursive: true });
  if (visits.length > 0) writeFileSync(list, visits.map(([session, at]) => `${JSON.stringify({ session, at })}\n`).join(""));
  return { deps: { run: fakeOmo().run, lane: () => undefined, sessionsDir: join(home, "sessions"), home }, dir };
};
const sessionNo = (n: number) => `01a2532f-0000-4000-8000-00000000000${n}`;

test("with allSessions the pages of a closed lane lead back through every session it had open, and through nothing else", async () => {
  const [a, b, unsaved, d, foreign] = [1, 2, 3, 4, 5].map(sessionNo) as [string, string, string, string, string];
  const { deps, dir } = lanesHome("lane-m", [[a, 900], [a, 950], [b, 2000], [a, 3000], [unsaved, 4000], [d, 5000], ["", 6000]], {
    [a]: [[500, "resumed as it launched"], [1000, "first"], [2500, "said elsewhere"], [3100, "back again"]],
    [b]: [[1000, "first"], [2100, "forked"]],
    [d]: [[4500, "work of another place"], [5100, "last"], [6500, "after the lane ended"]],
    [foreign]: [[5200, "another agent's"]],
  });
  const later = new Date(Date.now() + 3_600_000);
  utimesSync(join(dir, `2027-01-15T08-00-00-000Z_${foreign}.jsonl`), later, later);
  const ask = { key: "lane-m", olderPages: true, sessionId: true, allSessions: true };
  const pages = [await queryLaneConversation(deps, ask)];
  for (let page = pages[0]!; page.older !== undefined; pages.push(page)) {
    page = await queryLaneConversation(deps, { ...ask, before: page.older, visit: page.olderVisit! });
  }
  expect(pages.map((page) => [page.session, page.visit, said(page)])).toEqual([
    [d, 4, ["user:last"]], [a, 2, ["user:back again"]], [b, 1, ["user:forked"]],
    [a, 0, ["user:resumed as it launched", "user:first"]],
  ]);
  // An app that does not ask gets the lane's newest session alone, whole, not the newest file of the folder.
  const alone = await queryLaneConversation(deps, { key: "lane-m", olderPages: true, sessionId: true });
  expect(alone).toMatchObject({ session: d, more: false, entries: { length: 3 } });
  await expect(queryLaneConversation(deps, { ...ask, before: 1, visit: 9 })).rejects.toThrow("lists no visit 9");
  await expect(queryLaneConversation(deps, { ...ask, visit: 1 })).rejects.toThrow("only with a before");
});

test("allSessions changes nothing for a lane with one session or without a list", async () => {
  const one = sessionNo(1);
  const messages = { [one]: [[1000, "brief"], [2000, "more"]] } as const;
  for (const visits of [[[one, 900], ["", 3000]], []] as const) {
    const { deps } = lanesHome("lane-n", visits, messages);
    const ask = { key: "lane-n", olderPages: true, sessionId: true, entryTime: true };
    const { visit: _visit, ...all } = await queryLaneConversation(deps, { ...ask, allSessions: true });
    expect(all).toEqual(await queryLaneConversation(deps, ask));
    expect(all).toMatchObject({ more: false, entries: { length: 2 } });
  }
});

test("a working session the lane opened later gives only what it gained since, also before omo has saved it", async () => {
  const line = (at: number, content: string) =>
    JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message: says(at, content) });
  const old = [line(1000, "copied"), line(1500, "copied too")];
  expect(said(await watchedRead([...old, line(2100, "new")], ended(says(2200, "newest")), { since: 2000 }))).toEqual(["user:new", "user:newest"]);
  // Nothing said since: empty, and omo is not asked for a window that would hold the copies.
  expect(await watchedRead(old, ended(), { since: 2000 })).toMatchObject({ entries: [], more: false, state: "running" });
  const unsaved = { since: 2000, transcript: async () => undefined };
  expect(said(await watchedRead([], ended(says(2100, "first")), unsaved))).toEqual(["user:first"]);
});

/** A message as omo records it: `at` tells it from the others of the session. */
const says = (at: number, content: string) => ({ role: "user", timestamp: at, content });
const answers = (at: number, ...content: object[]) => ({ role: "assistant", timestamp: at, content });
const results = (at: number, toolCallId: string, output: string, isError = false) =>
  ({ role: "toolResult", timestamp: at, toolCallId, isError, content: [text(output)] });
const recorded = (message: object) => JSON.stringify({ type: "message", timestamp: "2026-12-18T01:00:00.000Z", message });
/** What a live watch that saw `messages` end holds. */
const ended = (...messages: object[]): LiveMessages => ({
  items: messages.map((message) => itemOf(message as Record<string, unknown>)!), results: new Map(), version: 1,
});
/** Reads a watched session whose file holds `lines`; omo is never asked. */
const watchedRead = (lines: readonly string[], live: LiveMessages, asked: object = {}) => omoThreadRead(fakeOmo().run, {
  session: SESSION, cwd: "/repo", busy: true, older: true, transcript: async () => whole(file(...lines)), live: () => live, ...asked,
});

test("what ended in a watched session shows before the file holds it, and stays the same entry once it does", async () => {
  const messages = [
    says(1, "brief"), answers(2, text("on it"), call("bash", "c1")), results(3, "c1", "built"), says(4, "and this"), answers(5, text("done")),
  ];
  const lines = messages.map(recorded);
  const whole = await watchedRead(lines, ended(...messages));
  expect(said(whole)).toEqual(["user:brief", "assistant:on it", "tool:bash", "user:and this", "assistant:done"]);
  expect(whole.state).toBe("running");
  // However far omo got with writing, nothing is missing, doubled or renamed.
  for (let written = 1; written < lines.length; written += 1) {
    expect((await watchedRead(lines.slice(0, written), ended(...messages))).entries).toEqual(whole.entries);
    expect((await watchedRead(lines.slice(0, written), ended(...messages.slice(1)))).entries).toEqual(whole.entries);
  }
});

test("a message omo never wrote keeps its place among those it wrote after it, also past one queued early", async () => {
  const queued = { ...steered("queued", "d1"), role: "custom", timestamp: 6 };
  const messages = [
    says(1, "brief"), answers(2, call("bash", "c1")), results(3, "c1", "built"), answers(4, text("unwritten"), call("read", "c2")),
    results(5, "c2", "text"), queued, answers(7, text("done")),
  ];
  const custody = JSON.stringify({ type: "custom", customType: "work-custody", data: { state: "queued", payload: { message: queued } } });
  // The message queued behind the first call stands in the file ahead of that call's result.
  const [brief, first, built, , , , done] = messages.map(recorded);
  const shown = ["user:brief", "tool:bash", "user:queued", "assistant:unwritten", "tool:read", "assistant:done"];
  const failed = await watchedRead([brief!, first!, custody, built!, done!], ended(...messages));
  expect(said(failed)).toEqual(shown);
  expect(failed.entries.flatMap((e) => e.kind === "tool" ? [e.output] : [])).toEqual(["built", "text"]);
  const waiting = await watchedRead([brief!, first!, custody], ended(...messages.slice(0, 5)));
  expect(said(waiting)).toEqual(["user:brief", "tool:bash", "assistant:unwritten", "tool:read", "user:queued"]);
});

test("a session omo compacted joins what a watch saw end to every message before the compaction", async () => {
  const before = Array.from({ length: LANE_CONVERSATION_MAX_ENTRIES + 20 }, (_, i) => says(i + 1, `m${i}`));
  const after = [answers(900, text("kept")), answers(901, text("newest"))];
  const lines = [...before.map(recorded), JSON.stringify({ type: "compaction", summary: "so far" }), recorded(after[0]!)];
  const window = await watchedRead(lines, ended(...before.slice(-3), ...after));
  expect(said(window).slice(-4)).toEqual([`user:m${before.length - 2}`, `user:m${before.length - 1}`, "assistant:kept", "assistant:newest"]);
  const page = sessionWindow(sessionItems({ text: file(...lines).slice(0, window.older), from: 0 }), { cwd: "/repo", older: true });
  expect(said({ ...page, entries: [...page.entries, ...window.entries] }))
    .toEqual([...before.map((m) => `user:${m.content}`), "assistant:kept", "assistant:newest"]);
});

test("a call that ended says so while the calls beside it still run", async () => {
  const lines = [recorded(answers(1, call("bash", "slow"), call("read", "quick")))];
  const quick = itemOf(results(0, "quick", "text", true))!;
  const read = await watchedRead(lines, { ...ended(), results: new Map([["quick", quick]]) }, { onDemand: true });
  expect(read.entries).toMatchObject([
    { name: "bash", output: null }, { name: "read", output: null, result: "text", failed: true },
  ]);
  expect(read.entries[0]).not.toHaveProperty("result");
});

test("entries on demand leave outputs out, say how each call ended, and give the to-do list apart", async () => {
  const list = "Overall: 0/1 done, 1 open.\nActive phase 1/1 \"Work\" (0/1).\n  Work:\n    - [ ] Ship it (in progress)";
  const lines = [
    recorded(answers(1, call("read", "a"), call("bash", "b"), call("bash", "c"), call("todo", "d"), call("bash", "e"))),
    recorded(results(2, "c", "")), recorded(results(3, "a", SECRET_SYSTEM)), recorded(results(4, "b", "boom", true)), recorded(results(5, "d", list)),
  ];
  const { entries, todos } = sessionWindow(whole(file(...lines)), { cwd: "/repo", onDemand: true });
  expect(entries.map((e) => e.kind === "tool" && [e.output, e.result, e.failed, e.line])).toEqual([
    [null, "text", undefined, 0], [null, "text", true, 0], [null, "empty", undefined, 0], [null, "text", undefined, 0],
    [null, undefined, undefined, 0],
  ]);
  expect(JSON.stringify(entries)).not.toContain(SECRET_SYSTEM);
  expect(todos).toEqual([{ name: "Work", tasks: [{ content: "Ship it", status: "in_progress" }] }]);
});

test("one call's output is found from its entry: before the file holds it, in the file, and cut as an entry cuts it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    const long = "o".repeat(LANE_CONVERSATION_OUTPUT_MAX + 1);
    // omo may use a call's id again later in the session.
    const messages = [
      says(1, "brief"), answers(2, call("bash", "c1"), call("read", "c2")), results(3, "c2", long), results(4, "c1", "first"),
      answers(5, call("bash", "c1")), results(6, "c1", "second"), answers(7, call("bash", "c3")),
    ];
    const lines = messages.map(recorded);
    await writeFile(join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`), file(...lines));
    const { entries } = sessionWindow(await itemsIn(dir), { cwd: "/repo", onDemand: true });
    const calls = entries.flatMap((e) => e.kind === "tool" ? [{ entry: e.id, line: e.line }] : []);
    expect(await Promise.all(calls.map((at) => readToolOutput(dir, SESSION, at)))).toEqual([
      { output: "first" }, { output: long.slice(0, -1), truncated: true }, { output: "second" }, { output: null },
    ]);
    // A call whose message or result the file does not hold yet is answered by the watch.
    const last = calls[3]!;
    const live = ended(messages[6]!, results(8, "c3", "third"));
    expect(await readToolOutput(dir, SESSION, last, live)).toEqual({ output: "third" });
    expect(await readToolOutput(dir, SESSION, { entry: last.entry }, live)).toEqual({ output: "third" });
    expect(await readToolOutput(dir, SESSION, { entry: "0".repeat(16), line: last.line }, live)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a followed session file gives the lines added since, whole ones only, and is read anew once replaced", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-read-"));
  try {
    const path = join(dir, `2026-12-18T00-07-50-438Z_${SESSION}.jsonl`);
    const files = new SessionFiles();
    const read = async () => (await files.read(dir, SESSION))?.items;
    expect(await read()).toBeUndefined();
    const lines = [says(1, "\uD55C\uAE00"), says(2, "b"), says(3, "c")].map(recorded);
    await writeFile(path, file(lines[0]!));
    expect(await read()).toEqual(whole(file(lines[0]!)).items);
    await appendFile(path, `${lines[1]!}\n${lines[2]!.slice(0, 20)}`);
    expect(await read()).toEqual(whole(file(...lines.slice(0, 2))).items);
    await appendFile(path, `${lines[2]!.slice(20)}\n`);
    const [first, second] = await Promise.all([read(), read()]);
    expect(first).toEqual(whole(file(...lines)).items);
    expect(second).toEqual(first);
    await writeFile(`${path}.new`, file(...lines.slice(1), recorded(says(4, "d")), recorded(says(5, "e"))));
    await rename(`${path}.new`, path);
    expect((await read())?.map((item) => item.content)).toEqual(["b", "c", "d", "e"].map((t) => JSON.stringify(t)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
