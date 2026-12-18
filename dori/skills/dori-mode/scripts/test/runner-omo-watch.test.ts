import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX } from "../../../../../src/lib/lane-conversation.ts";
import type { Timers } from "../src/runner/call.ts";
import { OmoWatch } from "../src/runner/omo-watch.ts";

const id = "lane-session";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const done of cleanups.splice(0).reverse()) await done(); });

/** A terminal with a binary handshake. It accepts only observation of its own session. */
const terminal = async (options: { refuse?: boolean; legacy?: boolean; timers?: Timers; now?: () => number } = {}) => {
  const root = await mkdtemp(join(tmpdir(), "tui-"));
  const dir = join(root, "rpc", "tui");
  await mkdir(dir, { recursive: true });
  const watch = new OmoWatch({ agentDir: root, timers: options.timers, now: options.now });
  cleanups.push(async () => { watch.close(); await rm(root, { recursive: true, force: true }); });
  const listen = async (registry: boolean) => {
    const path = join(registry ? root : dir, "t.sock");
    const secret = Buffer.alloc(32, 0xff);
    await writeFile(`${path}.secret`, secret, { mode: 0o600 });
    if (registry) {
      const entry = join(root, "rpc-host-daemon", "0123456789abcdef");
      await mkdir(entry, { recursive: true });
      await writeFile(join(entry, "endpoint.json"), JSON.stringify({ endpoint_kind: "tui", socket: path }));
    }
    const subscribed = Promise.withResolvers<Socket>();
    const refused = Promise.withResolvers<void>();
    const peers = new Set<Socket>();
    const server = createServer((peer) => {
      peers.add(peer);
      peer.once("close", () => peers.delete(peer));
      let pending = Buffer.alloc(0);
      let authenticated = false;
      peer.on("data", (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        if (!authenticated) {
          if (pending.length < 32) return;
          if (!pending.subarray(0, 32).equals(secret)) return peer.destroy();
          if (options.refuse) { refused.resolve(); return peer.destroy(); }
          authenticated = true;
          pending = pending.subarray(32);
        }
        while (pending.includes(10)) {
          const end = pending.indexOf(10);
          const request = JSON.parse(pending.subarray(0, end).toString());
          pending = pending.subarray(end + 1);
          const reply = (data: object, success = true) =>
            peer.write(JSON.stringify({ type: "response", id: request.id, command: request.type, success, data }) + "\n");
          const sessions = [{ sessionId: id }];
          if (request.type === "get_protocol_info") reply({ mode: "tui", capabilities: ["tui_observer"] });
          else if (request.type === "list_sessions" && request.observe) reply({ sessions });
          else if (request.type === "subscribe_sessions" && request.observe && request.sessions.ids[0] === id) {
            if (options.legacy && Array.isArray(request.mirror)) { reply({}, false); continue; }
            if (options.legacy ? request.mirror !== "all" : !Array.isArray(request.mirror)) return peer.destroy();
            if (!options.legacy && !request.mirror.includes("agent_start")) return peer.destroy();
            reply({ snapshot: sessions });
            subscribed.resolve(peer);
          } else return peer.destroy();
        }
      });
    });
    const ready = once(server, "listening");
    server.listen(path);
    await ready;
    cleanups.push(async () => {
      for (const peer of peers) peer.destroy();
      if (server.listening) server.close();
    });
    return { server, subscribed: subscribed.promise, refused: refused.promise };
  };
  return { watch, listen, ...await listen(false) };
};

const delta = (delta: string, type = "text_delta") => ({ type: "message_update", assistantMessageEvent: { type, delta } });
const send = (peer: Socket, ...rows: object[]) =>
  peer.write(rows.map((row) => JSON.stringify({ sessionId: id, ...row }) + "\n").join(""));

test("activity follows overlapping tools ahead of thinking and writing, with only the current plain step", async () => {
  const t = await terminal();
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  expect(initial.activity).toBeUndefined();
  const peer = await t.subscribed;
  let version = initial.version;
  const next = async (...rows: object[]) => {
    const held = t.watch.wait(id, version);
    send(peer, ...rows);
    const snapshot = await held;
    if (!snapshot) throw new Error("subscription lost");
    version = snapshot.version;
    return snapshot.activity;
  };
  const start = (toolName: string) => ({
    type: "tool_execution_start", toolCallId: toolName, toolName, args: { command: "dori send private" },
  });
  const end = (toolCallId: string) => ({ type: "tool_execution_end", toolCallId, toolName: toolCallId });
  const todo = (step: string, isError = false) => ({
    ...end("todo"), isError, result: { content: [{ type: "text",
      text: `Active phase 1/1 "Check" (1/2).\n  Check:\n    - [X] Finished\n    - [ ] ${step} (in progress)` }] },
  });
  expect(await next({ type: "agent_start" })).toEqual({ doing: "working", step: null });
  expect(await next(delta("private"), delta("", "thinking_start"))).toEqual({ doing: "thinking", step: null });
  expect(await next(start("read"))).toEqual({ doing: "reading", step: null });
  expect(await next(start("bash"))).toEqual({ doing: "replying", step: null });
  expect(await next(start("todo"))).toEqual({ doing: "replying", step: null });
  expect(await next(todo("Check   results"))).toEqual({ doing: "replying", step: "Check results" });
  expect(await next(todo("Wrong", true))).toEqual({ doing: "replying", step: "Check results" });
  expect(await next(end("bash"))).toEqual({ doing: "reading", step: "Check results" });
  expect(await next(end("read"))).toEqual({ doing: "thinking", step: "Check results" });
  expect(await next(delta("", "thinking_end"))).toEqual({ doing: "writing", step: "Check results" });
  expect(await next(todo("Read /private"))).toEqual({ doing: "writing", step: null });
  expect(await next({ type: "message_end" })).toEqual({ doing: "working", step: null });
  await next(todo("Final check"));
  await next(start("write"));
  expect(await next({ type: "agent_end" })).toBeUndefined();
  expect(await next({ type: "agent_start" })).toEqual({ doing: "working", step: null });
});

test("a refused binary handshake leaves the reader without a version", async () => {
  const t = await terminal({ refuse: true });
  const result = t.watch.wait(id);
  await t.refused;
  expect(await result).toBeUndefined();
});

test("a mirrored burst wakes both readers together with only text and message_end clears it", async () => {
  const t = await terminal();
  expect(await t.watch.wait("other")).toBeUndefined();
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  const first = t.watch.wait(id, initial.version);
  const second = t.watch.wait(id, initial.version);
  send(peer, delta("private", "thinking_delta"), delta("arguments", "toolcall_delta"),
    { ...delta("foreign"), sessionId: "other" }, delta("hel"), delta("lo"));
  // Text seen mid-turn says the agent works, though no agent_start was observed.
  const next = {
    version: initial.version + 2, live: "hello", failed: new Set<string>(), progress: new Map(),
    activity: { doing: "writing" as const, step: null },
  };
  expect(await Promise.all([first, second])).toEqual([next, next]);
  const end = t.watch.wait(id, next.version);
  send(peer, { type: "message_end" });
  expect(await end).toEqual({
    version: next.version + 1, failed: new Set(), progress: new Map(), activity: { doing: "working", step: null },
  });
});

test("a terminal refusing selective mirrors still filters records and caps partial text", async () => {
  const t = await terminal({ legacy: true });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const result = t.watch.wait(id, initial.version);
  send(await t.subscribed, { type: "turn_start" }, delta("x".repeat(LANE_CONVERSATION_TEXT_MAX + 1)));
  expect(await result).toEqual({ version: initial.version + 1, live: "x".repeat(LANE_CONVERSATION_TEXT_MAX), failed: new Set(),
    progress: new Map(), activity: { doing: "writing", step: null } });
});

test("a held poll expires unchanged and the last reader's idle deadline closes the observer", async () => {
  const alarms = new Map<unknown, number>();
  const timers: Timers = { set: (fn, ms) => { alarms.set(fn, ms); return fn; }, clear: (key) => alarms.delete(key) };
  const fire = (delay: number) => {
    const alarm = [...alarms].find(([, ms]) => ms === delay)?.[0];
    if (typeof alarm !== "function") throw new Error(`missing deadline ${delay}`);
    alarms.delete(alarm);
    alarm();
  };
  const t = await terminal({ timers });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const held = t.watch.wait(id, initial.version);
  fire(20_000);
  expect(await held).toEqual(initial);
  const closed = once(await t.subscribed, "close");
  fire(60_000);
  await closed;
  expect(alarms.size).toBe(0);
});

test("on close the watcher finds a replacement through the registry and resumes the same counter", async () => {
  const t = await terminal();
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const replacement = await t.listen(true);
  const held = t.watch.wait(id, initial.version);
  t.server.close();
  (await t.subscribed).destroy();
  const peer = await replacement.subscribed;
  expect(await held).toEqual({ version: initial.version + 1, failed: new Set(), progress: new Map() });
  let version = initial.version + 1;
  for (const type of ["tool_execution_start", "tool_execution_end", "turn_end", "agent_end"]) {
    const changed = t.watch.wait(id, version);
    send(peer, { type });
    expect(await changed).toEqual({ version: ++version, failed: new Set(), progress: new Map() });
  }
});

test("a running call's output so far is kept per call, replaced by each update, and cleared when the call or agent ends", async () => {
  const t = await terminal();
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  const update = (toolCallId: unknown, ...texts: string[]) => ({
    type: "tool_execution_update", toolCallId, toolName: "bash", args: { command: "secret" },
    partialResult: { content: [...texts.map((text) => ({ type: "text", text })), { type: "image" }], details: {} },
  });
  const long = "\u{1F600}" + "x".repeat(LANE_CONVERSATION_OUTPUT_MAX - 1);
  const burst = t.watch.wait(id, initial.version);
  send(peer, update("call-a", "one"), update("call-b", long), update("call-a", "one", "two"), update(7, "bad"),
    update("call-c"));
  const kept = await burst;
  expect(kept).toEqual({
    version: initial.version + 3, failed: new Set(),
    progress: new Map([["call-b", "x".repeat(LANE_CONVERSATION_OUTPUT_MAX - 1)], ["call-a", "one\n\ntwo"]]),
  });
  if (!kept) throw new Error("subscription lost");
  const ended = t.watch.wait(id, kept.version);
  send(peer, { type: "tool_execution_end", toolCallId: "call-a", isError: false });
  expect((await ended)?.progress).toEqual(new Map([["call-b", "x".repeat(LANE_CONVERSATION_OUTPUT_MAX - 1)]]));
  const done = t.watch.wait(id, kept.version + 1);
  send(peer, { type: "agent_end" });
  expect((await done)?.progress).toEqual(new Map());
});

test("a thinking run is timed from its start until it, its message or the agent ends, and its deltas wake no one", async () => {
  let clock = 50_000;
  const t = await terminal({ now: () => clock });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  const thinkingEvent = (type: string) => ({ type: "message_update", assistantMessageEvent: { type } });
  const started = t.watch.wait(id, initial.version);
  send(peer, thinkingEvent("thinking_start"));
  const thinking = await started;
  expect(thinking).toEqual({
    version: initial.version + 1, failed: new Set(), progress: new Map(), thinking: 0,
    activity: { doing: "thinking", step: null },
  });
  if (!thinking) throw new Error("subscription lost");
  clock += 1_500;
  expect((await t.watch.wait(id))?.thinking).toBe(1_500);
  const ended = t.watch.wait(id, thinking.version);
  send(peer, delta("secret thoughts", "thinking_delta"), thinkingEvent("thinking_end"));
  const working = { activity: { doing: "working" as const, step: null } };
  expect(await ended).toEqual({ version: thinking.version + 1, failed: new Set(), progress: new Map(), ...working });
  let version = thinking.version + 1;
  for (const type of ["message_end", "turn_end", "agent_end"]) {
    const start = t.watch.wait(id, version);
    send(peer, thinkingEvent("thinking_start"));
    expect((await start)?.thinking).toBe(0);
    const end = t.watch.wait(id, ++version);
    send(peer, { type });
    // The agent works until its end; only agent_end leaves no activity.
    expect(await end).toEqual({
      version: ++version, failed: new Set(), progress: new Map(), ...(type === "agent_end" ? {} : working),
    });
  }
  // An end with no run going changes nothing, so the next change is the turn's end alone.
  const stray = t.watch.wait(id, version);
  send(peer, thinkingEvent("thinking_end"), { type: "turn_end" });
  expect((await stray)?.version).toBe(version + 1);
});

test("a call that ended in an error is kept as failed from either row, and a successful or malformed one is not", async () => {
  const t = await terminal();
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  const result = (message: object) => ({ type: "message_end", message: { role: "toolResult", ...message } });
  const rows = [
    { type: "tool_execution_end", toolCallId: "call-ran", isError: false },
    result({ toolCallId: "call-read", isError: false }),
    { type: "tool_execution_end", toolCallId: "call-bash", isError: true },
    result({ toolCallId: "call-edit", isError: true }),
    { type: "message_end", message: { role: "assistant", toolCallId: "call-said", isError: true } },
    { type: "tool_execution_end", toolCallId: 7, isError: true },
    { type: "tool_execution_start", toolCallId: "call-started", isError: true },
  ];
  let snapshot = initial;
  for (const row of rows) {
    const changed = t.watch.wait(id, snapshot.version);
    send(peer, row);
    const next = await changed;
    if (!next) throw new Error("subscription lost");
    expect(next.version).toBe(snapshot.version + 1);
    snapshot = next;
  }
  expect(snapshot.failed).toEqual(new Set(["call-bash", "call-edit"]));
});
