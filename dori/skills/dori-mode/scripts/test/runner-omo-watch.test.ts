import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import type { ChatActivityDoing } from "../../../../../src/lib/api.ts";
import { LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX } from "../../../../../src/lib/lane-conversation.ts";
import type { Timers } from "../src/runner/call.ts";
import { DECISION_OPTION_DESCRIPTION_MAX, DECISION_OPTION_MAX, DECISION_QUESTION_MAX } from "../src/runner/decision-text.ts";
import { sanitizeConversation } from "../src/runner/omo-read.ts";
import { OMO_ADMIT_FRAMES_MAX, OMO_MESSAGES_TIMEOUT_MS, OmoWatch, sessionStatusOf } from "../src/runner/omo-watch.ts";

const id = "lane-session";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const done of cleanups.splice(0).reverse()) await done(); });

/** A terminal with a binary handshake. It accepts only observation of its own session. */
const terminal = async (options: {
  refuse?: boolean; legacy?: boolean; timers?: Timers; now?: () => number; state?: () => object | undefined; home?: string;
} = {}) => {
  const root = await mkdtemp(join(tmpdir(), "tui-"));
  const dir = join(root, "rpc", "tui");
  await mkdir(dir, { recursive: true });
  const watch = new OmoWatch({ agentDir: root, timers: options.timers, now: options.now, home: options.home });
  const stateReads: unknown[] = [];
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
            if (!options.legacy && (!request.mirror.includes("agent_start")
              || !request.mirror.includes("pending_input_update")
              || !request.mirror.includes("entry_appended"))) return peer.destroy();
            reply({ snapshot: sessions });
            subscribed.resolve(peer);
          } else if (request.type === "get_state" && options.state) {
            stateReads.push(request);
            const state = options.state();
            if (!state) return peer.destroy();
            reply(state);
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
  return { watch, listen, stateReads, ...await listen(false) };
};

const delta = (delta: string, type = "text_delta") => ({ type: "message_update", assistantMessageEvent: { type, delta } });
const send = (peer: Socket, ...rows: object[]) =>
  peer.write(rows.map((row) => JSON.stringify({ sessionId: id, ...row }) + "\n").join(""));

/** Timers the test fires itself, by their delay. */
const alarmTimers = () => {
  const alarms = new Map<unknown, number>();
  const timers: Timers = { set: (fn, ms) => { alarms.set(fn, ms); return fn; }, clear: (key) => alarms.delete(key) };
  const fire = (delay: number) => {
    const alarm = [...alarms].find(([, ms]) => ms === delay)?.[0];
    if (typeof alarm !== "function") throw new Error(`missing deadline ${delay}`);
    alarms.delete(alarm);
    alarm();
  };
  /** Yields to the event loop until an alarm of `delay` is set, as one is once the terminal's rows arrived. */
  const armed = async (delay: number) => {
    for (let turn = 0; ![...alarms.values()].includes(delay); turn++) {
      if (turn === 1_000) throw new Error(`no deadline ${delay}`);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { alarms, timers, fire, armed };
};

/** An unconnected socket records the wire bytes and lets the test deliver each reply or fire the deadline. */
class FakePeer extends Socket {
  readonly writes: unknown[] = [];
  override write(chunk: unknown): boolean {
    this.writes.push(chunk);
    return true;
  }
  reply(request: string, data: object, success = true): void {
    this.emit("data", JSON.stringify({ type: "response", id: request, success, data }) + "\n");
  }
}

test("the mirror exposes only sanitized questions omo waits on, until timeout, agent end or socket loss, keeping each call it waited on that closed until taken", async () => {
  // The subscription is the first connection; each status read opens the next one.
  const peers: FakePeer[] = [];
  let arrived = Promise.withResolvers<void>();
  const watch = new OmoWatch({
    agentDir: "/fake", list: async (dir) => dir.endsWith("/tui") ? ["t.sock"] : [],
    timers: { set: (fn) => fn, clear: () => {} }, read: async () => Buffer.alloc(32),
    connect: () => {
      const peer = new FakePeer();
      peers.push(peer);
      queueMicrotask(() => {
        peer.emit("connect");
        const done = arrived;
        arrived = Promise.withResolvers<void>();
        done.resolve();
      });
      return peer;
    },
  });
  const peerAt = async (at: number): Promise<FakePeer> => {
    while (peers.length <= at) await arrived.promise;
    return peers[at] as FakePeer;
  };
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Answers status read `at` with omo waiting on the question calls `ids`. */
  const waitingOn = async (at: number, ...ids: string[]) => {
    (await peerAt(at)).reply("st", { sessionId: id, lifecycle: { state: "waiting_human", waitingOn: {
      children: 0, background: [], human: ids.map((requestId) => ({ kind: "question", requestId })),
    } } });
    await settled();
  };
  cleanups.push(async () => watch.close());
  watch.activity(id);
  const calls = watch.questions(id);
  const peer = await peerAt(0);
  peer.reply("p", { mode: "tui", capabilities: ["tui_observer"] });
  peer.reply("l", { sessions: [{ sessionId: id }] });
  peer.reply("s", { snapshot: [{ sessionId: id }] });
  const emit = (row: object) => peer.emit("data", JSON.stringify({ sessionId: id, ...row }) + "\n");
  const start = {
    type: "tool_execution_start", toolName: "ask_user_question", toolCallId: "one",
    args: { waitForAnswer: true, questions: [
      { header: "Region", question: "Use\npassword=1234", multiSelect: true,
        options: [{ label: "East", description: "Near\npassword=4321" }, { label: "password=5678", description: " " }] },
      { question: "a".repeat(9000), options: Array.from({ length: 10 }, () => ({ label: "b".repeat(9000), description: "d".repeat(9000) })) },
      { question: "Notes?" }, null, { question: " " },
      // The one-time header marks a question only when it has no options.
      { header: "one-time", question: "Login code?" },
      { header: "one-time", question: "Which?", options: [{ label: "A" }, { label: "B" }] },
    ] },
  };
  emit({ ...start, sessionId: "other" });
  emit({ ...start, toolName: "read" });
  expect(calls.size).toBe(0);
  emit(start);
  emit({ ...start, toolCallId: "two" });
  emit(start);
  // omo checks a call's arguments after it starts: nothing is exposed before a status read shows omo waiting on it.
  expect(calls.size).toBe(0);
  await waitingOn(1, "one", "two");
  expect([...calls.keys()]).toEqual(["one", "two"]);
  // A call omo refuses ends before any read shows it waiting, and never shows.
  emit({ ...start, toolCallId: "three" });
  emit({ type: "tool_execution_end", toolCallId: "three", isError: true, result: { content: [] } });
  await waitingOn(2, "one", "two", "three");
  expect([...calls.keys()]).toEqual(["one", "two"]);
  expect(watch.takeClosed(id).size).toBe(0);
  expect(calls.get("one")).toEqual([
    { question: "[Region] Use password=[REDACTED]", options: ["East", "password=[REDACTED]"],
      optionDescriptions: ["Near password=[REDACTED]", null], truncated: false },
    { question: "a".repeat(DECISION_QUESTION_MAX), options: Array(9).fill("b".repeat(DECISION_OPTION_MAX)),
      optionDescriptions: Array(9).fill("d".repeat(DECISION_OPTION_DESCRIPTION_MAX)), truncated: true },
    { question: "Notes?", options: [], truncated: false },
    { question: "Login code?", options: [], oneTime: true, truncated: false },
    { question: "[one-time] Which?", options: ["A", "B"], truncated: false },
  ]);
  emit({ type: "tool_execution_end", toolCallId: "one", result: { timedOut: true } });
  expect([...calls.keys()]).toEqual(["two"]);
  expect([...watch.takeClosed(id).keys()]).toEqual(["one"]);
  expect(watch.takeClosed(id).size).toBe(0);
  emit({ type: "agent_end" });
  expect(calls.size).toBe(0);
  expect([...watch.takeClosed(id).keys()]).toEqual(["two"]);
  emit(start);
  await waitingOn(3, "one");
  expect(calls.size).toBe(1);
  const closed = once(peer, "close");
  peer.destroy();
  await closed;
  expect(calls.size).toBe(0);
  // omo may still wait on a call when the connection ends: it is not closed.
  expect(watch.takeClosed(id).size).toBe(0);
});

/** A watch of session `id` over fake peers whose status reads the test answers, subscribed and ready for rows. */
const questionWatch = async () => {
  const peers: FakePeer[] = [];
  let arrived = Promise.withResolvers<void>();
  const watch = new OmoWatch({
    agentDir: "/fake", list: async (dir) => dir.endsWith("/tui") ? ["t.sock"] : [],
    timers: { set: (fn) => fn, clear: () => {} }, read: async () => Buffer.alloc(32),
    connect: () => {
      const peer = new FakePeer();
      peers.push(peer);
      queueMicrotask(() => {
        peer.emit("connect");
        const done = arrived;
        arrived = Promise.withResolvers<void>();
        done.resolve();
      });
      return peer;
    },
  });
  const peerAt = async (at: number): Promise<FakePeer> => {
    while (peers.length <= at) await arrived.promise;
    return peers[at] as FakePeer;
  };
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Answers status read `at` with omo waiting on the question calls `ids`. */
  const waitingOn = async (at: number, ...ids: string[]) => {
    (await peerAt(at)).reply("st", { sessionId: id, lifecycle: { state: ids.length ? "waiting_human" : "idle", waitingOn: {
      children: 0, background: [], human: ids.map((requestId) => ({ kind: "question", requestId })),
    } } });
    await settled();
  };
  cleanups.push(async () => watch.close());
  watch.activity(id);
  const peer = await peerAt(0);
  peer.reply("p", { mode: "tui", capabilities: ["tui_observer"] });
  peer.reply("l", { sessions: [{ sessionId: id }] });
  peer.reply("s", { snapshot: [{ sessionId: id }] });
  const emit = (row: object) => peer.emit("data", JSON.stringify({ sessionId: id, ...row }) + "\n");
  /** Answers status read `at` with omo's `lifecycle`. */
  const status = async (at: number, lifecycle: object) => {
    (await peerAt(at)).reply("st", { sessionId: id, lifecycle });
    await settled();
  };
  const ask = (call: string, text: string, waitForAnswer = true) => emit({
    type: "tool_execution_start", toolName: "ask_user_question", toolCallId: call,
    args: { waitForAnswer, questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }] },
  });
  /** Ends `call`, with `status` as omo's `details.status` when given. */
  const end = (call: string, status?: string) => emit({
    type: "tool_execution_end", toolName: "ask_user_question", toolCallId: call, isError: false,
    result: status === undefined ? {} : { content: [], details: { status } },
  });
  return { watch, waitingOn, status, peerAt, emit, ask, end, calls: watch.questions(id) };
};

const shipQuestion = { question: "Ship?", options: ["Yes", "No"], truncated: false };

test.each([
  ["timed_out", { questions: [shipQuestion], timedOut: true as const }],
  ["cancelled", { questions: [shipQuestion] }],
  ["answered", { questions: [shipQuestion] }],
])("a waited question call that ends as %s says whether it timed out", async (status, closed) => {
  const { watch, waitingOn, ask, end } = await questionWatch();
  ask("call", "Ship?");
  await waitingOn(1, "call");
  end("call", status);
  expect([...watch.takeClosed(id)]).toEqual([["call", closed]]);
});

test("an unwaited question call timed out only when its own settlement says so, without a new version", async () => {
  const { watch, waitingOn, emit, ask, end, calls } = await questionWatch();
  const settle = (requestId: string, status: string, customType = "ask-user:settlement") =>
    emit({ type: "entry_appended", entry: { type: "custom", customType, data: { requestId, status } } });
  const asked = ["late", "esc", "answered", "other"];
  for (const call of asked) {
    ask(call, "Ship?", false);
    end(call, "pending");
  }
  await waitingOn(1, ...asked);
  await waitingOn(2, ...asked);
  expect([...calls.keys()]).toEqual(asked);
  const before = (await watch.wait(id, undefined, 0))?.version;
  settle("late", "timed_out");
  settle("esc", "cancelled");
  settle("other", "timed_out", "another-extension");
  settle("unknown", "timed_out");
  emit({ type: "entry_appended", entry: { type: "message", message: { role: "assistant", content: [] } } });
  emit({ type: "entry_appended" });
  expect((await watch.wait(id, undefined, 0))?.version).toBe(before);
  // The settlement comes while omo still lists the call: it closes with the read that no longer does.
  expect(watch.takeClosed(id).size).toBe(0);
  emit({ type: "turn_end" });
  await waitingOn(3);
  expect([...watch.takeClosed(id)]).toEqual([
    ["late", { questions: [shipQuestion], timedOut: true }], ["esc", { questions: [shipQuestion] }],
    ["answered", { questions: [shipQuestion] }], ["other", { questions: [shipQuestion] }],
  ]);
});

test("a question call omo does not show while it shows another is shown once no other question call is open", async () => {
  const { watch, waitingOn, ask, end, calls } = await questionWatch();
  ask("first", "Ship?");
  ask("second", "Deploy?");
  // Status read 1 was issued before both calls started: it cannot tell that omo does not show the second.
  await waitingOn(1, "first");
  expect([...calls.keys()]).toEqual(["first"]);
  // The second is hidden, and not shown while the first is open.
  await waitingOn(2, "first");
  expect([...calls.keys()]).toEqual(["first"]);
  // omo keeps listing the first after it ends and never lists the second: the watch shows the second itself.
  end("first");
  await waitingOn(3, "first");
  expect([...calls]).toEqual([["second", [{ question: "Deploy?", options: ["Yes", "No"], truncated: false }]]]);
  ask("third", "Merge?");
  await waitingOn(4, "first");
  expect([...calls.keys()]).toEqual(["second"]);
  watch.takeClosed(id);
  end("second");
  expect([...watch.takeClosed(id).keys()]).toEqual(["second"]);
  await waitingOn(5, "first");
  expect([...calls.keys()]).toEqual(["third"]);
});

test("a status read that shows no open question hides and shows no started question call", async () => {
  const { waitingOn, ask, calls } = await questionWatch();
  ask("first", "Ship?");
  ask("second", "Deploy?");
  await waitingOn(1);
  await waitingOn(2);
  expect(calls.size).toBe(0);
});

test("on Windows the watch finds an endpoint by its secret file and connects to omo's named pipe", async () => {
  const agentDir = "C:\\Users\\runner\\.omo\\agent";
  const secret = Buffer.alloc(32, 7);
  const logical = join(agentDir, "rpc", "tui", "t-0123456789abcdef.sock");
  const digest = createHash("sha256")
    .update(Buffer.concat([Buffer.from(win32.normalize(logical).toLowerCase(), "utf8"), secret])).digest("hex");
  const pipe = `\\\\.\\pipe\\senpi-rpc-${digest.slice(0, 32)}`;
  const reads: string[] = [];
  const addresses: string[] = [];
  const peer = new FakePeer();
  const connected = Promise.withResolvers<void>();
  const watch = new OmoWatch({
    agentDir, platform: "win32", timers: { set: (fn) => fn, clear: () => {} },
    list: async (dir) => dir.endsWith("tui") ? ["t-0123456789abcdef.sock.secret"] : [],
    read: async (file) => { reads.push(file); return secret; },
    connect: (address) => {
      addresses.push(address);
      queueMicrotask(() => { peer.emit("connect"); connected.resolve(); });
      return peer;
    },
  });
  cleanups.push(async () => watch.close());
  watch.activity(id);
  await connected.promise;
  expect(reads).toEqual([`${logical}.secret`]);
  expect(addresses).toEqual([pipe]);
  expect(peer.writes[0]).toEqual(secret);
  expect(JSON.parse(String(peer.writes[1]))).toMatchObject({ id: "p", type: "get_protocol_info" });
});

test("a question asked without waiting stays exposed past its end and the turn until omo stops waiting on it", async () => {
  const peers: FakePeer[] = [];
  let arrived = Promise.withResolvers<void>();
  const watch = new OmoWatch({
    agentDir: "/fake", list: async (dir) => dir.endsWith("/tui") ? ["t.sock"] : [],
    timers: { set: (fn) => fn, clear: () => {} }, read: async () => Buffer.alloc(32),
    connect: () => {
      const peer = new FakePeer();
      peers.push(peer);
      queueMicrotask(() => {
        peer.emit("connect");
        const done = arrived;
        arrived = Promise.withResolvers<void>();
        done.resolve();
      });
      return peer;
    },
  });
  const peerAt = async (at: number): Promise<FakePeer> => {
    while (peers.length <= at) await arrived.promise;
    return peers[at] as FakePeer;
  };
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  const waitingOn = async (at: number, ...ids: string[]) => {
    (await peerAt(at)).reply("st", { sessionId: id, lifecycle: { state: ids.length ? "waiting_human" : "idle", waitingOn: {
      children: 0, background: [], human: ids.map((requestId) => ({ kind: "question", requestId })),
    } } });
    await settled();
  };
  cleanups.push(async () => watch.close());
  watch.activity(id);
  const calls = watch.questions(id);
  const peer = await peerAt(0);
  peer.reply("p", { mode: "tui", capabilities: ["tui_observer"] });
  peer.reply("l", { sessions: [{ sessionId: id }] });
  peer.reply("s", { snapshot: [{ sessionId: id }] });
  const emit = (row: object) => peer.emit("data", JSON.stringify({ sessionId: id, ...row }) + "\n");
  const question = { header: "Build", question: "Which build ships?", options: [{ label: "962" }, { label: "754" }] };
  // The rows omo sends for a call that does not wait: it ends at once with the question still open.
  emit({ type: "tool_execution_start", toolName: "ask_user_question", toolCallId: "later",
    args: { waitForAnswer: false, questions: [question] } });
  emit({ type: "tool_execution_end", toolName: "ask_user_question", toolCallId: "later", isError: false, result: {
    content: [{ type: "text", text: "Question accepted; the answer will arrive as a user message." }],
    details: { accepted: true, requestId: "later", status: "pending" } } });
  // A read issued before the end shows no wait yet: that does not drop the call.
  await waitingOn(1);
  expect(calls.size).toBe(0);
  await waitingOn(2, "later");
  expect(calls.get("later")).toEqual([{ question: "[Build] Which build ships?", options: ["962", "754"], truncated: false }]);
  // The lead's turn ends and another starts while the question stays open; a blocking call does not survive them.
  emit({ type: "tool_execution_start", toolName: "ask_user_question", toolCallId: "now",
    args: { waitForAnswer: true, questions: [question] } });
  await waitingOn(3, "later", "now");
  expect([...calls.keys()]).toEqual(["later", "now"]);
  emit({ type: "agent_end" });
  await waitingOn(4, "later");
  emit({ type: "agent_start" });
  expect([...calls.keys()]).toEqual(["later"]);
  // Refused at start (an error end): never exposed and not kept.
  emit({ type: "tool_execution_start", toolName: "ask_user_question", toolCallId: "bad",
    args: { waitForAnswer: false, questions: [question] } });
  emit({ type: "tool_execution_end", toolName: "ask_user_question", toolCallId: "bad", isError: true, result: { content: [] } });
  await waitingOn(5, "later", "bad");
  expect([...calls.keys()]).toEqual(["later"]);
  // Answered: the next read shows omo no longer waiting on it.
  emit({ type: "turn_end" });
  await waitingOn(6);
  expect(calls.size).toBe(0);
});

test("a question omo waits on that the watch never saw start is adopted from the session's history", async () => {
  const peers: FakePeer[] = [];
  let arrived = Promise.withResolvers<void>();
  const watch = new OmoWatch({
    agentDir: "/fake", list: async (dir) => dir.endsWith("/tui") ? ["t.sock"] : [],
    timers: { set: (fn) => fn, clear: () => {} }, read: async () => Buffer.alloc(32),
    connect: () => {
      const peer = new FakePeer();
      peers.push(peer);
      queueMicrotask(() => {
        peer.emit("connect");
        const done = arrived;
        arrived = Promise.withResolvers<void>();
        done.resolve();
      });
      return peer;
    },
  });
  const peerAt = async (at: number): Promise<FakePeer> => {
    while (peers.length <= at) await arrived.promise;
    return peers[at] as FakePeer;
  };
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  const requestOf = (peer: FakePeer) => JSON.parse(String(peer.writes[1]));
  const waitingOn = async (at: number, ...ids: string[]) => {
    const peer = await peerAt(at);
    expect(requestOf(peer)).toMatchObject({ type: "get_state" });
    peer.reply("st", { sessionId: id, lifecycle: { state: "waiting_human", waitingOn: {
      children: 0, background: [], human: ids.map((requestId) => ({ kind: "question", requestId })),
    } } });
    await settled();
  };
  /** Answers connection `at`, which must be a history read, with the assistant message holding `content`. */
  const history = async (at: number, ...content: object[]) => {
    const peer = await peerAt(at);
    expect(requestOf(peer)).toEqual({ id: "m", type: "get_messages", sessionId: id });
    peer.reply("m", { messages: [{ role: "user", content: "go" }, { role: "assistant", content }] });
    await settled();
  };
  cleanups.push(async () => watch.close());
  watch.activity(id);
  const calls = watch.questions(id);
  const peer = await peerAt(0);
  peer.reply("p", { mode: "tui", capabilities: ["tui_observer"] });
  peer.reply("l", { sessions: [{ sessionId: id }] });
  peer.reply("s", { snapshot: [{ sessionId: id }] });
  const emit = (row: object) => peer.emit("data", JSON.stringify({ sessionId: id, ...row }) + "\n");
  const question = { header: "Build", question: "Which build ships?",
    options: [{ label: "962", description: "private" }, { label: "password=5678" }] };
  // Both calls were asked before the watch subscribed: the first status read names them, and the history holds them.
  await waitingOn(1, "early", "blocking");
  expect(calls.size).toBe(0);
  await history(2, { type: "text", text: "Asking." },
    { type: "toolCall", id: "early", name: "ask_user_question", arguments: { waitForAnswer: false, questions: [question] } },
    { type: "toolCall", id: "blocking", name: "ask_user_question", arguments: { questions: [question] } });
  const sanitized = [{
    question: "[Build] Which build ships?", options: ["962", "password=[REDACTED]"],
    optionDescriptions: ["private", null], truncated: false,
  }];
  expect([...calls.keys()]).toEqual(["early", "blocking"]);
  expect(calls.get("early")).toEqual(sanitized);
  // A waited call goes when its call ends, as one seen starting does.
  emit({ type: "tool_execution_end", toolCallId: "blocking", isError: false, result: { content: [] } });
  expect([...calls.keys()]).toEqual(["early"]);
  // A call the history does not hold is looked up once, and not again while omo still waits on it.
  emit({ type: "turn_end" });
  await waitingOn(3, "early", "ghost");
  await history(4, { type: "toolCall", id: "ghost", name: "read", arguments: { questions: [question] } });
  expect([...calls.keys()]).toEqual(["early"]);
  // The next read no longer names the call asked without waiting: it was answered, and goes.
  emit({ type: "turn_end" });
  await waitingOn(5, "ghost");
  expect(calls.size).toBe(0);
  emit({ type: "turn_end" });
  await waitingOn(6, "ghost");
  expect(calls.size).toBe(0);
});

test("messages authenticate a separate read on the subscribed path and handle large replies, refusal and timeout", async () => {
  const secret = Buffer.alloc(32, 0xff);
  const alarms = new Map<unknown, number>();
  const timers: Timers = { set: (fn, ms) => { alarms.set(fn, ms); return fn; }, clear: (key) => alarms.delete(key) };
  const path = "/fake/rpc/tui/t.sock";
  let next = Promise.withResolvers<FakePeer>();
  const watch = new OmoWatch({
    agentDir: "/fake", timers, list: async (dir) => dir.endsWith("/tui") ? ["t.sock"] : [],
    read: async (file) => file === `${path}.secret` ? secret : Buffer.alloc(0),
    connect: (target) => {
      const peer = new FakePeer();
      queueMicrotask(() => {
        peer.emit("connect");
        if (target !== path) next.reject(new Error("wrong endpoint"));
        else next.resolve(peer);
        next = Promise.withResolvers<FakePeer>();
      });
      return peer;
    },
  });
  cleanups.push(async () => watch.close());
  expect(await watch.messages(id)).toBeUndefined();
  const initial = watch.wait(id);
  const observer = await next.promise;
  expect(await watch.messages(id)).toBeUndefined();
  observer.reply("p", { mode: "tui", capabilities: ["tui_observer"] });
  observer.reply("l", { sessions: [{ sessionId: id }] });
  observer.reply("s", { snapshot: [{ sessionId: id }] });
  (await next.promise).reply("st", {}, false);
  expect(await initial).toBeDefined();

  const read = watch.messages(id);
  const peer = await next.promise;
  expect(peer.writes).toEqual([secret, `${JSON.stringify({ id: "m", type: "get_messages", sessionId: id })}\n`]);
  peer.reply("other", { messages: [] });
  const messages = [{ role: "assistant", content: "x".repeat(3 * 1024 * 1024) }];
  const line = JSON.stringify({ type: "response", id: "m", success: true, data: { messages } });
  peer.emit("data", line);
  peer.emit("data", "\n");
  expect(await read).toEqual(messages);
  expect(peer.destroyed).toBe(true);
  expect([...alarms.values()]).not.toContain(OMO_MESSAGES_TIMEOUT_MS);

  const refused = watch.messages(id);
  (await next.promise).reply("m", { messages }, false);
  expect(await refused).toBeUndefined();
  const stalled = watch.messages(id);
  const silent = await next.promise;
  const deadline = [...alarms].find(([, ms]) => ms === OMO_MESSAGES_TIMEOUT_MS)?.[0];
  if (typeof deadline !== "function") throw new Error("missing message deadline");
  deadline();
  expect(await stalled).toBeUndefined();
  expect(silent.destroyed).toBe(true);
  expect(observer.destroyed).toBe(false);

  const outstanding = watch.messages(id);
  const pending = await next.promise;
  watch.close();
  expect(await outstanding).toBeUndefined();
  expect(pending.destroyed).toBe(true);
  expect(alarms.size).toBe(0);
});

test("respond answers an open question on the subscribed path and tells success from omo's refusal", async () => {
  const secret = Buffer.alloc(32, 0xff);
  const path = "/fake/rpc/tui/t.sock";
  let next = Promise.withResolvers<FakePeer>();
  const watch = new OmoWatch({
    agentDir: "/fake", timers: { set: (fn) => fn, clear: () => {} }, list: async (dir) => dir.endsWith("/tui") ? ["t.sock"] : [],
    read: async (file) => file === `${path}.secret` ? secret : Buffer.alloc(0),
    connect: (target) => {
      const peer = new FakePeer();
      queueMicrotask(() => {
        peer.emit("connect");
        if (target !== path) next.reject(new Error("wrong endpoint"));
        else next.resolve(peer);
        next = Promise.withResolvers<FakePeer>();
      });
      return peer;
    },
  });
  cleanups.push(async () => watch.close());
  const response = { answers: { q1: { selected: ["West"] } }, comment: "[dori] Owner answered" };
  expect(await watch.respond(id, "call", response)).toEqual({ ok: false, reason: "no endpoint" });
  const initial = watch.wait(id);
  const observer = await next.promise;
  observer.reply("p", { mode: "tui", capabilities: ["tui_observer"] });
  observer.reply("l", { sessions: [{ sessionId: id }] });
  observer.reply("s", { snapshot: [{ sessionId: id }] });
  (await next.promise).reply("st", {}, false);
  await initial;

  const applied = watch.respond(id, "call", response);
  const peer = await next.promise;
  expect(peer.writes).toEqual([secret, `${JSON.stringify({
    id: "a", type: "extension_ui_response", uiRequestId: "call", answers: { q1: { selected: ["West"] } }, comment: "[dori] Owner answered",
  })}\n`]);
  peer.emit("data", `${JSON.stringify({ id: "a", type: "response", command: "extension_ui_response", success: true, disposition: "applied" })}\n`);
  expect(await applied).toEqual({ ok: true });
  expect(peer.destroyed).toBe(true);

  const late = watch.respond(id, "call", response);
  (await next.promise).emit("data", `${JSON.stringify({
    id: "a", type: "response", command: "extension_ui_response", success: false, error: "unknown_request", disposition: "unknown",
  })}\n`);
  expect(await late).toEqual({ ok: false, reason: "unknown_request" });
  expect(observer.destroyed).toBe(false);

  const dismissed = watch.respond(id, "call", { cancelled: true });
  const dismissal = await next.promise;
  expect(dismissal.writes).toEqual([secret, `${JSON.stringify({ id: "a", type: "extension_ui_response", uiRequestId: "call", cancelled: true })}\n`]);
  dismissal.emit("data", `${JSON.stringify({ id: "a", type: "response", command: "extension_ui_response", success: true, disposition: "applied" })}\n`);
  expect(await dismissed).toEqual({ ok: true });
});

/**
 * How a `SteerPeer` answers delivery frames: one row for all, a queue of rows in order, or a function of the frame. No
 * row leaves the frame unanswered.
 */
type SteerFrame = { type: string; expectedTurnId?: string };
type SteerAnswer = object | readonly object[] | ((frame: SteerFrame) => object | undefined);

/** A terminal endpoint of `session` that answers `list_sessions` itself and each delivery frame with `answer`. */
class SteerPeer extends FakePeer {
  constructor(
    private readonly session: string, private readonly answer: (frame: SteerFrame) => object | undefined,
    private readonly onSteer: () => void,
  ) {
    super();
  }
  override write(chunk: unknown): boolean {
    super.write(chunk);
    if (typeof chunk !== "string") return true;
    const frame = JSON.parse(chunk);
    if (frame.id === "d") this.onSteer();
    const row = frame.type === "list_sessions"
      ? { success: true, data: { sessions: [{ sessionId: this.session }] } } : this.answer(frame);
    if (row) queueMicrotask(() => this.emit("data", `${JSON.stringify({ type: "response", id: frame.id, ...row })}\n`));
    return true;
  }
}

/** A watch over unix-style endpoints (`name` to the session it serves) that answers delivery frames with `answer`. */
const steering = (sessions: Record<string, string>, answer?: SteerAnswer, platform?: NodeJS.Platform) => {
  const peers: { address: string; peer: SteerPeer }[] = [];
  const secret = Buffer.alloc(32, 7);
  const steered = Promise.withResolvers<void>();
  const queue = Array.isArray(answer) ? [...answer as readonly object[]] : undefined;
  const answerTo = (frame: SteerFrame) => typeof answer === "function" ? answer(frame)
    : queue ? queue.shift() : answer as object | undefined;
  const addressOf = (name: string): string => {
    const logical = join("/fake", "rpc", "tui", name);
    if (platform !== "win32") return logical;
    const digest = createHash("sha256")
      .update(Buffer.concat([Buffer.from(win32.normalize(logical).toLowerCase(), "utf8"), secret])).digest("hex");
    return `\\\\.\\pipe\\senpi-rpc-${digest.slice(0, 32)}`;
  };
  const watch = new OmoWatch({
    agentDir: "/fake", platform, timers: { set: (fn) => fn, clear: () => {} },
    list: async (dir) => dir.endsWith("tui") ? Object.keys(sessions).map((name) => platform === "win32" ? `${name}.secret` : name) : [],
    read: async () => secret,
    connect: (address) => {
      const name = Object.keys(sessions).find((candidate) => addressOf(candidate) === address);
      const peer = new SteerPeer(name ? sessions[name] as string : "unknown", answerTo, steered.resolve);
      peers.push({ address, peer });
      queueMicrotask(() => peer.emit("connect"));
      return peer;
    },
  });
  cleanups.push(async () => watch.close());
  /** The delivery frames written so far, parsed, in order. */
  const steers = () => peers.flatMap(({ peer }) => peer.writes.flatMap((chunk) => {
    if (typeof chunk !== "string") return [];
    const frame = JSON.parse(chunk);
    return frame.id === "d" ? [frame] : [];
  }));
  return { watch, peers, secret, steers, steered: steered.promise };
};

const admitted = (kind: string, more: object = {}) => ({ success: true, data: { kind, ...more } });
const admitFrame = (text: string, key: string) => ({
  id: "d", type: "admit_external_message", sessionId: id, deliveryId: key, text, displayText: text,
  sender: { kind: "external", platform: "Toodo" }, deliverAs: "steer",
});

test("steer on Windows sends one admit frame to the session's named pipe after the secret, with the text as written", async () => {
  const secret = Buffer.alloc(32, 7);
  const logical = join("/fake", "rpc", "tui", "t.sock");
  const digest = createHash("sha256")
    .update(Buffer.concat([Buffer.from(win32.normalize(logical).toLowerCase(), "utf8"), secret])).digest("hex");
  const pipe = `\\\\.\\pipe\\senpi-rpc-${digest.slice(0, 32)}`;
  const text = "run `date` and \"$(whoami)\" with 'quotes'\nsecond line";
  const { watch, peers, steers } = steering({ "t.sock": id }, admitted("started"), "win32");
  expect(await watch.steer(id, text, "key-1")).toEqual({ kind: "delivered", delivery: "started", deduplicated: false });
  expect(peers.map(({ address }) => address)).toEqual([pipe, pipe]);
  const sender = peers[1]?.peer;
  expect(sender?.writes).toEqual([secret, `${JSON.stringify(admitFrame(text, "key-1"))}\n`]);
  expect(steers().length).toBe(1);
});

test("steer sends nothing to an endpoint serving another session", async () => {
  const answer = admitted("queued");
  const other = steering({ "a.sock": "another-session" }, answer);
  expect(await other.watch.steer(id, "hello", "key")).toEqual({ kind: "unavailable", reason: "no endpoint" });
  expect(other.steers()).toEqual([]);
  const both = steering({ "a.sock": "another-session", "b.sock": id }, answer);
  expect(await both.watch.steer(id, "hello", "key")).toEqual({ kind: "delivered", delivery: "queued", deduplicated: false });
  expect(both.steers().length).toBe(1);
  expect(both.peers.filter(({ peer }) => peer.writes.some((chunk) => typeof chunk === "string" && chunk.includes("\"d\"")))
    .map(({ address }) => address)).toEqual(["/fake/rpc/tui/b.sock"]);
});

test("steer reads each admission kind as delivered and a repeated one as deduplicated", async () => {
  for (const kind of ["started", "steered", "queued", "held"]) {
    const t = steering({ "t.sock": id }, admitted(kind));
    expect(await t.watch.steer(id, "hello", "key")).toEqual({ kind: "delivered", delivery: kind, deduplicated: false });
  }
  const replayed = steering({ "t.sock": id }, admitted("already_admitted"));
  expect(await replayed.watch.steer(id, "hello", "key"))
    .toEqual({ kind: "delivered", delivery: "already_admitted", deduplicated: true });
});

test("steer reads a refusal or an unknown kind as unavailable with the reason, sending no other frame", async () => {
  const cases: [object, string][] = [
    [{ success: false, error: "draft held", errorCode: "held_draft" }, "omo held_draft"],
    [{ success: false, error: "turn mismatch" }, "omo turn mismatch"],
    [{ success: false, error: "unsupported input" }, "omo unsupported input"],
    [admitted("held_draft"), "omo delivery held_draft"],
    [admitted("id_conflict"), "omo delivery id_conflict"],
    [{ success: true, data: {} }, "omo delivery missing"],
  ];
  for (const [answer, reason] of cases) {
    const t = steering({ "t.sock": id }, answer);
    expect(await t.watch.steer(id, "hello", "key")).toEqual({ kind: "unavailable", reason });
    expect(t.steers().map(({ type }) => type)).toEqual(["admit_external_message"]);
  }
});

test("steer resends a mid-turn conflict naming the answered turn", async () => {
  const t = steering({ "t.sock": id }, (frame) =>
    frame.expectedTurnId === "turn-1" ? admitted("steered") : admitted("turn_conflict", { turnId: "turn-1" }));
  expect(await t.watch.steer(id, "hello", "key")).toEqual({ kind: "delivered", delivery: "steered", deduplicated: false });
  expect(t.steers()).toEqual([admitFrame("hello", "key"), { ...admitFrame("hello", "key"), expectedTurnId: "turn-1" }]);
  expect(t.peers.length).toBe(3);
});

test("steer resends naming no turn once the named turn ended", async () => {
  const t = steering({ "t.sock": id }, [
    admitted("turn_conflict", { turnId: "turn-1" }), admitted("turn_conflict", { turnId: "turn-2" }), admitted("started"),
  ]);
  expect(await t.watch.steer(id, "hello", "key")).toEqual({ kind: "delivered", delivery: "started", deduplicated: false });
  expect(t.steers()).toEqual([
    admitFrame("hello", "key"), { ...admitFrame("hello", "key"), expectedTurnId: "turn-1" }, admitFrame("hello", "key"),
  ]);
});

test("steer gives up on a session that keeps answering a turn conflict", async () => {
  const t = steering({ "t.sock": id }, admitted("turn_conflict", { turnId: "turn-1" }));
  expect(await t.watch.steer(id, "hello", "key")).toEqual({ kind: "unavailable", reason: "omo delivery turn_conflict" });
  expect(t.steers().length).toBe(OMO_ADMIT_FRAMES_MAX);
});

test("steer sends a steer frame to an omo without the admit command and reads its answer", async () => {
  const older = (answer: object) => steering({ "t.sock": id }, (frame) =>
    frame.type === "steer" ? answer : { success: false, error: "unsupported" });
  const taken = older({ success: true, data: { disposition: "started" } });
  expect(await taken.watch.steer(id, "hello", "key")).toEqual({ kind: "delivered", delivery: "started", deduplicated: false });
  expect(taken.steers()).toEqual([
    admitFrame("hello", "key"), { id: "d", type: "steer", message: "hello", whenIdle: "start", clientMessageId: "key" },
  ]);
  const replayed = older({ success: true, data: { admission: { disposition: "held", replayed: true } } });
  expect(await replayed.watch.steer(id, "hello", "key")).toEqual({ kind: "delivered", delivery: "held", deduplicated: true });
  const duplicate = older({ success: true, data: { disposition: "started", duplicate: true } });
  expect(await duplicate.watch.steer(id, "hello", "key")).toEqual({ kind: "delivered", delivery: "started", deduplicated: true });
  const refused = older({ success: false, error: "draft held", errorCode: "held_draft" });
  expect(await refused.watch.steer(id, "hello", "key")).toEqual({ kind: "unavailable", reason: "omo held_draft" });
  const odd = older({ success: true, data: { disposition: "turn_conflict" } });
  expect(await odd.watch.steer(id, "hello", "key")).toEqual({ kind: "unavailable", reason: "omo delivery turn_conflict" });
});

test("steer reads no endpoint and no reply as unavailable, sending one frame", async () => {
  expect(await steering({}).watch.steer(id, "hello", "key")).toEqual({ kind: "unavailable", reason: "no endpoint" });
  const silent = steering({ "t.sock": id });
  const sent = silent.watch.steer(id, "hello", "key");
  await silent.steered;
  silent.watch.close();
  expect(await sent).toEqual({ kind: "unavailable", reason: "unreachable" });
  expect(silent.steers().length).toBe(1);
});

test("the lane line follows the newest item and retains the last reply without exposing technical text", async () => {
  const t = await terminal({ now: () => 42 });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  let version = initial.version;
  const next = async (row: object) => {
    const held = t.watch.wait(id, version);
    send(peer, row);
    const snapshot = await held;
    if (!snapshot) throw new Error("subscription lost");
    version = snapshot.version;
    return t.watch.activity(id);
  };
  const reply = (text: string) => next({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  const tool = (toolName: string, args: object) => next({ type: "tool_execution_start", toolName, toolCallId: toolName, args });
  expect(await next(delta("private", "thinking_start"))).toEqual({ doing: "thinking", at: 42 });
  expect(await tool("read", { path: "README" })).toEqual({ doing: "reading", at: 42 });
  expect(await tool("bash", { command: "whoami" })).toEqual({ doing: "running", at: 42 });
  expect(await tool("eval", { summary: "Review the results", code: "private" }))
    .toEqual({ doing: "running", text: "Review the results", at: 42 });
  expect(await next(delta("First line\nChecking now.\n "))).toEqual({ doing: "writing", text: "Checking now.", at: 42 });
  for (const line of ["Check /tmp/results", "git status", "Use `code`", "a.test", "Then dori sen", "Bearer abcdefghijk", "x".repeat(161) + " /dir"]) {
    expect(await reply(`Earlier\n${line}`)).toEqual({ doing: "writing", at: 42 });
  }
  expect((await reply("😀".repeat(161)))?.text).toBe("😀".repeat(159) + "…");
  const final = { doing: "writing", text: "Checks passed.", at: 42 };
  expect(await reply("First\nChecks passed.\n\n")).toEqual(final);
  expect(await next({ type: "turn_end" })).toEqual(final);
  expect(await next({ type: "agent_end" })).toEqual(final);
  const closed = once(peer, "close");
  t.watch.release(id);
  await closed;
});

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
  expect(t.watch.activity(id)?.step).toBe("Check results");
  expect(await next(todo("Wrong", true))).toEqual({ doing: "replying", step: "Check results" });
  expect(await next(end("bash"))).toEqual({ doing: "reading", step: "Check results" });
  expect(await next(end("read"))).toEqual({ doing: "thinking", step: "Check results" });
  expect(await next(delta("", "thinking_end"))).toEqual({ doing: "writing", step: "Check results" });
  expect(await next(todo("Read /private"))).toEqual({ doing: "writing", step: null });
  expect(t.watch.activity(id)?.step).toBeUndefined();
  expect(await next({ type: "message_end" })).toEqual({ doing: "working", step: null });
  await next(todo("Final check"));
  await next(start("write"));
  expect(await next({ type: "agent_end" })).toBeUndefined();
  expect(await next({ type: "agent_start" })).toEqual({ doing: "working", step: null });
});

test("the lead's activity carries the current turn's newest item in its own words, under that item's kind", async () => {
  let clock = 1_000;
  const t = await terminal({ now: () => clock });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  let version = initial.version;
  const next = async (...rows: object[]) => {
    clock += 1;
    const held = t.watch.wait(id, version);
    send(peer, ...rows);
    const snapshot = await held;
    if (!snapshot) throw new Error("subscription lost");
    version = snapshot.version;
    return snapshot.activity;
  };
  const start = (toolCallId: string, summary: string) => ({
    type: "tool_execution_start", toolCallId, toolName: "eval", args: { summary, code: "private" },
  });
  const reply = (text: string) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  expect(await next({ type: "agent_start" })).toEqual({ doing: "working", step: null });
  const review = { doing: "running" as const, step: null, text: "Review the results" };
  expect(await next(start("a", "Review the results"))).toEqual(review);
  // A finished tool is not what the lead does now; one still running beside it is.
  expect(await next(start("c", "Run the checks"))).toEqual({ ...review, text: "Run the checks" });
  expect(await next({ type: "tool_execution_end", toolCallId: "c", toolName: "eval" })).toEqual(review);
  expect(await next({ type: "tool_execution_end", toolCallId: "a", toolName: "eval" }))
    .toEqual({ doing: "working", step: null });
  expect(await next(reply("First\nChecks passed."))).toEqual({ doing: "writing", step: null, text: "Checks passed." });
  // A title naming a path or command has no words to show: today's line stays.
  expect(await next(start("b", "Read /tmp/results"))).toEqual({ doing: "running", step: null });
  expect(await next(reply("All done."))).toEqual({ doing: "writing", step: null, text: "All done." });
  expect(await next({ type: "agent_end" })).toBeUndefined();
  // The previous turn's reply is not the new turn's newest item.
  expect(await next({ type: "agent_start" })).toEqual({ doing: "working", step: null });
  expect(t.watch.activity(id)?.text).toBe("All done.");
});

test("a call being written shows its title once whole, for the lead and the lane, and only while it is the work", async () => {
  const t = await terminal({ now: () => 42 });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  let version = initial.version;
  const next = async (...rows: object[]) => {
    const held = t.watch.wait(id, version);
    send(peer, ...rows);
    const snapshot = await held;
    if (!snapshot) throw new Error("subscription lost");
    version = snapshot.version;
    return { lead: snapshot.activity, lane: t.watch.activity(id) };
  };
  const call = (args: object, toolCallId = "a", name = "eval") =>
    ({ type: "toolCall", id: toolCallId, name, arguments: args });
  const part = (type: string, event: object) =>
    ({ type: "message_update", assistantMessageEvent: { type, contentIndex: 1, ...event } });
  const begin = (toolCallId = "a", name = "eval") => part("toolcall_start", {
    partial: { role: "assistant", content: [{ type: "text", text: "" }, call({}, toolCallId, name)] },
  });
  const write = (delta: string) => part("toolcall_delta", { delta });
  const finish = (args: object) => part("toolcall_end", { toolCall: call(args) });
  const ended = (stopReason: string) => ({ type: "message_end", message: { role: "assistant", stopReason, content: [] } });
  const run = (type: string, args: object = {}) => ({ type, toolCallId: "a", toolName: "eval", args });
  const shown = (doing: ChatActivityDoing, text?: string) => ({
    lead: { doing, step: "Check results", ...(text ? { text } : {}) },
    lane: { doing, step: "Check results", at: 42, ...(text ? { text } : {}) },
  });
  await next({ type: "agent_start" });
  await next({ type: "tool_execution_end", toolCallId: "t", toolName: "todo", isError: false, result: { content: [
    { type: "text", text: "Active phase 1/1 \"Check\" (0/1).\n  Check:\n    - [ ] Check results (in progress)" }] } });

  // With no title yet the step says what goes on, and a title that is not whole wakes no reader.
  expect(await next(begin())).toEqual(shown("running"));
  const summary = 'Review the "last" results';
  expect(await next(write('{"language": "js", "summ'), write('ary": "Review the \\"last\\'), write('" results"')))
    .toEqual(shown("running", summary));
  expect(version).toBe(initial.version + 4);
  expect(await next(write(', "code": "{\\"summary\\": \\"private\\"}'), write('"}'), finish({ summary, code: "private" }),
    ended("toolUse"))).toEqual(shown("running", summary));
  expect(await next(run("tool_execution_start", { summary, code: "private" }))).toEqual(shown("running", summary));
  expect(await next(run("tool_execution_end"))).toEqual(shown("working"));

  // A title that goes on with a path shows none of its words.
  await next(begin());
  expect(await next(write('{"description": "Read private'), write('/results"'))).toEqual(shown("running"));
  await next(ended("toolUse"));
  await next(run("tool_execution_start"));
  await next(run("tool_execution_end"));

  // The reply line that introduces a call stays until the call has a title; a call cut off by an error never ran.
  expect(await next(delta("Checking now."), begin())).toEqual(shown("writing", "Checking now."));
  expect(await next(write('{"summary": "Run the checks", "code": "'))).toEqual(shown("running", "Run the checks"));
  expect(await next(ended("error"))).toEqual(shown("working"));
  expect(await next(begin("b", "read"))).toEqual(shown("reading"));
});

test("a refused binary handshake leaves the reader without a version", async () => {
  const t = await terminal({ refuse: true });
  const result = t.watch.wait(id);
  await t.refused;
  expect(await result).toBeUndefined();
});

test("a mirrored burst wakes both readers together with only text and message_end clears it", async () => {
  const t = await terminal({ now: () => 50_000 });
  expect(await t.watch.wait("other")).toBeUndefined();
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  const first = t.watch.wait(id, initial.version);
  const second = t.watch.wait(id, initial.version);
  send(peer, delta("private", "thinking_delta"), delta("arguments", "toolcall_delta"),
    { ...delta("foreign"), sessionId: "other" }, delta("hel"), delta("lo"));
  // A thinking run whose start was missed starts at its first delta and wakes readers at once, with its text.
  const thinking = {
    version: initial.version + 1, thinking: 0, thinkingText: "private", failed: new Set<string>(), progress: new Map(),
    activity: { doing: "thinking" as const, step: null },
  };
  expect(await Promise.all([first, second])).toEqual([thinking, thinking]);
  // Text seen mid-turn says the agent works, though no agent_start was observed, and ends the thinking run; its line
  // is the turn's newest item, as no agent_start says it began earlier.
  const next = {
    version: initial.version + 3, live: "hello", liveThought: 0, thinkingText: "private", failed: new Set<string>(),
    progress: new Map(),
    activity: { doing: "writing" as const, step: null, text: "hello" },
  };
  expect(await t.watch.wait(id, thinking.version)).toEqual(next);
  const end = t.watch.wait(id, next.version);
  send(peer, { type: "message_end" });
  expect(await end).toEqual({
    version: next.version + 1, failed: new Set(), progress: new Map(),
    activity: { doing: "writing", step: null, text: "hello" },
  });
});

test("a message omo queued wakes a held read, with none of its text", async () => {
  // Timers that never fire: only the record can end the read.
  const t = await terminal({ timers: { set: () => ({}), clear: () => {} } });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const held = t.watch.wait(id, initial.version);
  send(await t.subscribed, { type: "pending_input_update", changes: [{ state: "queued", text: "queued message" }] });
  expect(await held).toEqual({ version: initial.version + 1, failed: new Set(), progress: new Map() });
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

test("a thinking run is timed until it, its message or the agent ends, its deltas giving its text", async () => {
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
  send(peer, delta("plain thoughts", "thinking_delta"), thinkingEvent("thinking_end"));
  const working = { activity: { doing: "working" as const, step: null } };
  // How long it thought and what stay with its message once it no longer thinks; the delta counted a version too.
  expect(await ended).toEqual({
    version: thinking.version + 2, failed: new Set(), progress: new Map(), liveThought: 1_500,
    thinkingText: "plain thoughts", ...working,
  });
  let version = thinking.version + 2;
  for (const type of ["message_end", "turn_end", "agent_end"]) {
    const start = t.watch.wait(id, version);
    send(peer, thinkingEvent("thinking_start"));
    // A second run of the same message counts on from the first; the end of a message starts the next at none.
    expect((await start)?.thinking).toBe(type === "message_end" ? 1_500 : 0);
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

test("a message's thinking text gathers in batches across its runs as its finished entry gives it", async () => {
  const { timers, fire, armed } = alarmTimers();
  const t = await terminal({ timers, now: () => 10_000 });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  let version = initial.version;
  /** The snapshot `rows` wake a held read with: at once, or when `batched` once the gathering time passed. */
  const next = async (batched: boolean, ...rows: object[]) => {
    const held = t.watch.wait(id, version);
    send(peer, ...rows);
    if (batched) {
      await armed(500);
      fire(500);
    }
    const snapshot = await held;
    if (!snapshot) throw new Error("subscription lost");
    const counted = snapshot.version - version;
    version = snapshot.version;
    return { ...snapshot, counted };
  };
  const thinkingEvent = (type: string) => ({ type: "message_update", assistantMessageEvent: { type } });
  const thinks = (text: string) => delta(text, "thinking_delta");
  /** The thinking entry of the finished message whose thinking blocks hold `blocks`. */
  const finished = (...blocks: string[]) => sanitizeConversation([{
    role: "assistant",
    content: JSON.stringify(blocks.map((thinking) => ({ type: "thinking", thinking, startedAt: 0, endedAt: 1 }))),
  }], false, null, new Set(), undefined, new Map(), true, undefined, true).entries[0];

  expect(await next(false, thinkingEvent("thinking_start"))).not.toHaveProperty("thinkingText");
  // A delta that leaves the text blank, or has none, counts nothing; the others wake readers together.
  const first = await next(true, thinks(" \n"), thinkingEvent("thinking_delta"), thinks("first "), thinks("thought"));
  expect(first).toMatchObject({ counted: 2, thinking: 0, thinkingText: " \nfirst thought" });
  expect(await next(false, thinkingEvent("thinking_end")))
    .toMatchObject({ liveThought: 0, thinkingText: " \nfirst thought" });

  // A blank run adds no gap, and a run whose start was missed starts with its first delta's text.
  await next(false, thinkingEvent("thinking_start"));
  const blank = await next(false, thinks("  "), thinkingEvent("thinking_end"));
  expect(blank).toMatchObject({ counted: 1, thinkingText: " \nfirst thought" });
  const second = await next(false, thinks("second"));
  expect(second).toMatchObject({ counted: 1, thinkingText: " \nfirst thought\n\nsecond" });
  expect(finished(" \nfirst thought", "  ", "second")).toMatchObject({ text: second.thinkingText! });

  // It stops at the cap without half of the emoji there, and what comes after changes nothing.
  const rest = `${"x".repeat(LANE_CONVERSATION_TEXT_MAX - second.thinkingText!.length - 1)}\u{1F600}`;
  const full = await next(true, thinks(rest));
  expect(full.thinkingText).toHaveLength(LANE_CONVERSATION_TEXT_MAX - 1);
  expect(finished(" \nfirst thought", "  ", `second${rest}`))
    .toMatchObject({ text: full.thinkingText!, truncated: true });
  expect(await next(false, thinks("past the cap"), thinkingEvent("thinking_end")))
    .toMatchObject({ counted: 1, thinkingText: full.thinkingText! });

  // It stays while the message's text is written, and goes with its end.
  expect((await next(true, delta("The answer"))).thinkingText).toBe(full.thinkingText!);
  expect(await next(false, { type: "message_end" })).not.toHaveProperty("thinkingText");

  // The next message starts with none, as does one after the turn or the agent ended.
  for (const type of ["turn_end", "agent_end", "message_end"]) {
    expect((await next(false, thinks("again"))).thinkingText).toBe("again");
    expect(await next(false, { type })).not.toHaveProperty("thinkingText");
  }
});

test("a message's thought stays with it as it is written, and both go with its end", async () => {
  const { timers, fire, armed } = alarmTimers();
  let clock = 10_000;
  const t = await terminal({ timers, now: () => clock });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  let version = initial.version;
  const next = async (...rows: object[]) => {
    const held = t.watch.wait(id, version);
    send(peer, ...rows);
    const snapshot = await held;
    if (!snapshot) throw new Error("subscription lost");
    version = snapshot.version;
    return snapshot;
  };
  const thinkingEvent = (type: string) => ({ type: "message_update", assistantMessageEvent: { type } });

  // Two runs of one message add up, and once it no longer thinks their sum stays with it.
  await next(thinkingEvent("thinking_start"));
  clock += 300;
  expect(await next(thinkingEvent("thinking_end"))).toMatchObject({ liveThought: 300 });
  await next(thinkingEvent("thinking_start"));
  clock += 200;
  expect((await t.watch.wait(id))?.thinking).toBe(500);
  const thought = await next(thinkingEvent("thinking_end"));
  expect(thought.liveThought).toBe(500);
  expect(thought).not.toHaveProperty("thinking");

  // It stays as the message's text is written, with no thinking going.
  const writing = t.watch.wait(id, version);
  send(peer, delta("The answer"));
  await armed(500);
  fire(500);
  const written = await writing;
  expect(written).toMatchObject({ live: "The answer", liveThought: 500, activity: { doing: "writing" } });
  expect(written).not.toHaveProperty("thinking");
  version = written!.version;

  const end = await next({ type: "message_end" });
  expect(end).not.toHaveProperty("live");
  expect(end).not.toHaveProperty("liveThought");
});

test("what ended under a subscription is kept for reads, a result from its call's end on, until the connection is lost", async () => {
  const t = await terminal({ now: () => 10_000 });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const peer = await t.subscribed;
  let version = initial.version;
  const next = async (row: object) => {
    const held = t.watch.wait(id, version);
    send(peer, row);
    version = (await held)!.version;
    return t.watch.live(id)!;
  };
  const block = (text: string) => [{ type: "text", text }];
  const calling = { role: "assistant", timestamp: 2, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { code: "secret" } }] };
  const started = await next({ type: "message_end", message: calling });
  expect(started.items).toMatchObject([{ role: "assistant", timestamp: new Date(10_000).toISOString() }]);
  expect(started.version).toBe(version);
  expect(JSON.stringify(started.items)).not.toContain("secret");
  // omo gives the result message of a call only once the calls beside it ended too.
  const done = await next({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: true, result: { content: block("boom") } });
  expect([...done.results]).toMatchObject([["c1", { role: "tool", callId: "c1", failed: true }]]);
  const answered = await next({
    type: "message_end", message: { role: "toolResult", timestamp: 3, toolCallId: "c1", isError: true, content: block("boom") },
  });
  expect(answered.results.size).toBe(0);
  expect(answered.items.map((item) => item.role)).toEqual(["assistant", "tool"]);
  // omo's own notes give no entry.
  expect((await next({ type: "message_end", message: { role: "custom", customType: "note", content: "x", timestamp: 4 } })).items).toHaveLength(2);
  const lost = t.watch.wait(id, version);
  peer.destroy();
  await lost;
  expect(t.watch.live(id)?.items ?? []).toEqual([]);
});

/** A `get_state` answer as omo 5.1.129's TUI endpoint gives it, trimmed to the fields the status line reads and a few it does not. */
const stateOf = (over: Record<string, unknown> = {}) => ({
  sessionId: id, cwd: "/home/me/worktree/toodo", model: { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
  thinkingLevel: "medium", contextUsage: { tokens: 147_036, contextWindow: 1_000_000, percent: 14.7036 },
  usageTotals: { input: 28, output: 10_280, cost: 1.1119858 }, sessionFile: "/private/session.jsonl", permissionPreset: "full-access",
  lifecycle: { state: "running", waitingOn: { children: 0, background: [], human: [] } },
  ...over,
});

test("the status line is read on subscribing and after a lifecycle record, waking readers only when it changed", async () => {
  let state: object | undefined = stateOf();
  const t = await terminal({ state: () => state, home: "/home/me" });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const first = initial.status ? initial : await t.watch.wait(id, initial.version);
  expect(first?.status).toEqual({
    cwd: "~/worktree/toodo", model: "Claude Opus 5.5", thinking: "medium", context: { percent: 14.7036, tokens: 147_036, window: 1_000_000 },
    cost: 1.1119858, monitors: { count: 0, names: [] }, background: { count: 0, names: [] },
  });
  expect(t.stateReads[0]).toEqual({ id: "st", type: "get_state", observe: true });
  if (!first) throw new Error("subscription lost");
  const peer = await t.subscribed;
  // The same line again wakes no one; the held read expires with what it had.
  const reads = t.stateReads.length;
  const unchanged = t.watch.wait(id, first.version, 300);
  send(peer, { type: "session_lifecycle" });
  expect(await unchanged).toEqual(first);
  expect(t.stateReads.length).toBe(reads + 1);
  // A monitor starts: the next read carries it under a new version.
  state = stateOf({ lifecycle: { state: "waiting_background", waitingOn: { children: 0, human: [], background: [
    { source: "terminal-monitors", activeCount: 1, items: [{ id: "mon_1", label: "ci watch" }] },
  ] } } });
  const changed = t.watch.wait(id, first.version);
  send(peer, { type: "session_lifecycle" });
  const next = await changed;
  expect(next?.version).toBe(first.version + 1);
  expect(next?.status?.monitors).toEqual({ count: 1, names: ["ci watch"] });
  // A failed read and an answer for another session keep the last line.
  for (const answer of [undefined, stateOf({ sessionId: "other", cwd: "/elsewhere" })]) {
    state = answer;
    const kept = t.watch.wait(id, next?.version, 300);
    send(peer, { type: "session_lifecycle" });
    expect((await kept)?.status).toEqual(next?.status);
  }
});

test("the status line is read again every few seconds while subscribed, and not after the observer closed", async () => {
  const alarms = new Map<unknown, number>();
  const timers: Timers = { set: (fn, ms) => { alarms.set(fn, ms); return fn; }, clear: (key) => alarms.delete(key) };
  let cost = 1;
  const t = await terminal({ timers, state: () => stateOf({ usageTotals: { cost } }) });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const pollOf = () => [...alarms].find(([, ms]) => ms === 3_000)?.[0];
  const first = initial.status ? initial : await t.watch.wait(id, initial.version);
  while (pollOf() === undefined) await new Promise((resolve) => setImmediate(resolve));
  expect(first?.status?.cost).toBe(1);
  cost = 2;
  const changed = t.watch.wait(id, first?.version);
  const poll = pollOf();
  if (typeof poll !== "function") throw new Error("no status poll");
  alarms.delete(poll);
  poll();
  expect((await changed)?.status?.cost).toBe(2);
  while (pollOf() === undefined) await new Promise((resolve) => setImmediate(resolve));
  t.watch.close();
  expect(pollOf()).toBeUndefined();
});

test("sessionStatusOf counts monitors, other background work and subagents by omo's counts, and says what holds a goal", () => {
  const waiting = (waitingOn: object, lifecycle: object = {}) => stateOf({ lifecycle: { state: "waiting_background", waitingOn, ...lifecycle } });
  const status = sessionStatusOf(waiting({
    children: 1, human: [],
    childReports: [{ taskId: "t1", label: "explore the repo" }],
    background: [
      { source: "terminal-monitors", activeCount: 3, items: [{ id: "mon_1", label: "ci watch" }, { id: "mon_2" }], omittedItems: 1 },
      { source: "terminal-background-sessions", activeCount: 1, items: [{ id: "bash_2", label: "sleep 900" }] },
      { source: "goal-monitor", activeCount: 1 },
    ],
  }), "/home/me");
  expect(status).toMatchObject({
    monitors: { count: 3, names: ["ci watch"] }, background: { count: 2, names: ["sleep 900", "explore the repo"] }, goal: "active",
  });
  expect(sessionStatusOf(waiting({ background: [{ source: "goal-monitor", activeCount: 1 }], human: [{ kind: "goal_blocked" }] }), "/").goal)
    .toBe("blocked");
  expect(sessionStatusOf(waiting({ human: [{ kind: "goal_paused" }] }), "/").goal).toBe("paused");
  expect(sessionStatusOf(stateOf({ lifecycle: { state: "done", completion: { kind: "goal" } } }), "/").goal).toBe("done");
  expect(sessionStatusOf(stateOf({ lifecycle: { state: "done", completion: { kind: "run" } } }), "/").goal).toBeUndefined();
  // A cwd outside the home stays whole, one that only shares its prefix too; fields of another shape are left out.
  expect(sessionStatusOf(stateOf({ cwd: "/home/meow/x" }), "/home/me").cwd).toBe("/home/meow/x");
  expect(sessionStatusOf(stateOf({ cwd: "/home/me" }), "/home/me/").cwd).toBe("~");
  expect(sessionStatusOf({ sessionId: id, model: null, contextUsage: { tokens: "1" }, usageTotals: { cost: -1 }, lifecycle: 7 }, "/home/me"))
    .toEqual({ monitors: { count: 0, names: [] }, background: { count: 0, names: [] } });
});

test("sessionStatusOf keeps an active goal through a running read only, and never invents one", () => {
  const running = stateOf();
  const parked = stateOf({ lifecycle: { state: "waiting_background", waitingOn: { children: 0, background: [], human: [] } } });
  expect(sessionStatusOf(running, "/", "active").goal).toBe("active");
  expect(sessionStatusOf(running, "/", undefined).goal).toBeUndefined();
  for (const goal of ["blocked", "paused", "done"] as const) expect(sessionStatusOf(running, "/", goal).goal).toBeUndefined();
  expect(sessionStatusOf(parked, "/", "active").goal).toBeUndefined();
  const blocked = stateOf({ lifecycle: { state: "running", waitingOn: { human: [{ kind: "goal_blocked" }] } } });
  expect(sessionStatusOf(blocked, "/", "active").goal).toBe("blocked");
  const done = stateOf({ lifecycle: { state: "done", completion: { kind: "goal" } } });
  expect(sessionStatusOf(done, "/", "active").goal).toBe("done");
});

test("a watched session keeps its active goal while a turn runs, and drops it once a parked read shows none", async () => {
  const goalMonitor = { source: "goal-monitor", activeCount: 1 };
  const lifecycle = { state: "waiting_background", waitingOn: { children: 0, human: [], background: [goalMonitor] } };
  let state: object = stateOf({ lifecycle, usageTotals: { cost: 1 } });
  const t = await terminal({ state: () => state });
  const initial = await t.watch.wait(id);
  if (!initial) throw new Error("subscription failed");
  const first = initial.status ? initial : await t.watch.wait(id, initial.version);
  expect(first?.status?.goal).toBe("active");
  if (!first) throw new Error("subscription lost");
  const peer = await t.subscribed;
  // The goal's continuation turn runs: omo names no goal, but the cost moved so the line changes.
  state = stateOf({ usageTotals: { cost: 2 } });
  const running = t.watch.wait(id, first.version);
  send(peer, { type: "session_lifecycle" });
  const turn = await running;
  expect(turn?.status).toMatchObject({ cost: 2, goal: "active" });
  if (!turn) throw new Error("subscription lost");
  // The session parks without a goal monitor: the goal is gone.
  state = stateOf({
    lifecycle: { state: "waiting_background", waitingOn: { children: 0, background: [], human: [] } },
    usageTotals: { cost: 3 },
  });
  const parked = t.watch.wait(id, turn.version);
  send(peer, { type: "session_lifecycle" });
  const after = await parked;
  expect(after?.status?.cost).toBe(3);
  expect(after?.status?.goal).toBeUndefined();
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

/** An assistant message as omo ends it after a call the provider refused with `category`. */
const failedCall = (category: string, errorMessage = "400: refused") => ({
  role: "assistant", content: [], provider: "claude", stopReason: "error", errorMessage, providerDiagnostic: { category },
});
const answered = { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" };
const retrying = { state: "waiting_background", waitingOn: { background: [{ source: "provider-retry", activeCount: 1 }] } };

test("a failed call stops the session only when omo does not go on by itself, but a refused sign-in also while a goal retries it", async () => {
  const { watch, status, emit } = await questionWatch();
  await status(1, { state: "running" });
  expect(watch.modelStop(id)).toBeUndefined();
  emit({ type: "message_end", message: failedCall("provider_unavailable") });
  await status(2, { state: "running" });
  expect(watch.modelStop(id)).toBeUndefined();
  emit({ type: "agent_end" });
  await status(3, retrying);
  expect(watch.modelStop(id)).toBeNull();
  emit({ type: "agent_end" });
  await status(4, { state: "failed", failure: { reason: "provider_error" } });
  expect(watch.modelStop(id)).toEqual({ cause: "other", provider: "claude" });
  emit({ type: "message_end", message: answered });
  expect(watch.modelStop(id)).toBeNull();
  emit({ type: "message_end", message: { ...failedCall("auth"), providerDiagnostic: { category: "auth", accountPool: { accounts: [{ name: "one" }] } } } });
  await status(5, retrying);
  await status(6, { state: "waiting_human", waitingOn: { human: [{ kind: "goal_blocked", requestId: "goal:1" }] } });
  const refused = { cause: "login" as const, provider: "claude", accounts: ["one"] };
  expect(watch.modelStop(id)).toEqual(refused);
  // The goal's next try is under way: still the same stop, until a call ends well.
  emit({ type: "agent_start" });
  emit({ type: "turn_end" });
  await status(7, { state: "running" });
  expect(watch.modelStop(id)).toEqual(refused);
  emit({ type: "message_end", message: answered });
  expect(watch.modelStop(id)).toBeNull();
});

test("a watch that joins after the call failed reads it from the session's history", async () => {
  const { watch, status, peerAt } = await questionWatch();
  await status(1, { state: "failed", failure: { reason: "provider_error" } });
  (await peerAt(2)).reply("m", { messages: [answered, { role: "user", content: "go on" }, failedCall("unknown", "Failed to authenticate (authentication_failed)")] });
  await status(3, { state: "failed", failure: { reason: "provider_error" } });
  expect(watch.modelStop(id)).toEqual({ cause: "login", provider: "claude" });
});
