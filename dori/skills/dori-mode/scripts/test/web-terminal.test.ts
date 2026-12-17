import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LANE_TERMINAL_DATA_MAX_BYTES, LANE_TERMINAL_SCROLLBACK_LINES, LANE_TERMINAL_WINDOW_BYTES, LANE_WATCH_MAX,
  LANE_WATCH_MAX_PER_LANE, LANE_WATCH_SCROLL_MAX_LINES, type LaneTerminalOutput,
} from "../../../../../src/lib/api.ts";
import { laneOps } from "../src/lane-ops.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { HC_INITIAL_CREDIT, HcTerminalConnection } from "../src/runtime/hc-terminal.ts";
import { watchRunnerScreen } from "../src/runner-screen-watch.ts";
import { clearOwnerTakeovers, WebTerminals } from "../src/web-terminal.ts";

// Separate process speaking hc's captured wire contract, including paint before
// the attach reply and multiple frames in the same write.
// A first paint with history: more than the browser window and hc's initial credit, which hc sends as it is credited.
const HISTORY_BYTES = 2 * LANE_TERMINAL_WINDOW_BYTES + 3 * 4096;
const historyByte = (i: number) => i % 251;
// A wheel-only attach (observe:false, history 0) reports its attach and every frame it receives to the test's socket.
const fakeHc = `
const mode = process.env.MODE;
const target = process.env.TARGET;
const report = process.env.REPORT ? await Bun.connect({ unix: process.env.REPORT, socket: { data() {} } }) : undefined;
const tell = (message) => report?.write(JSON.stringify(message) + "\\n");
const frame = (channel, kind, data = Buffer.alloc(0)) => {
  const header = Buffer.alloc(9);
  header.writeUInt32LE(channel, 0);
  header[4] = kind;
  header.writeUInt32LE(data.length, 5);
  return Buffer.concat([header, data]);
};
const paint = frame(7, 0, Buffer.from("\\u20ac"));
let hello = false;
let buf = Buffer.alloc(0);
let credit = 0;
let size;
let observe = false;
let wheel = false;
let paintTail;
const history = Buffer.from(Array.from({length: ${HISTORY_BYTES}}, (_, i) => i % 251));
let historySent = -1;
const sendHistory = () => {
  const until = Math.min(history.length, ${HC_INITIAL_CREDIT} + credit);
  const frames = [];
  for (; historySent < until; historySent += 4096) frames.push(frame(7, 0, history.subarray(historySent, Math.min(historySent + 4096, until))));
  historySent = Math.min(historySent, until);
  if (frames.length) process.stdout.write(Buffer.concat(frames));
};
for await (const bytes of Bun.stdin.stream()) {
  buf = Buffer.concat([buf, bytes]);
  if (!hello) {
    const nl = buf.indexOf(10);
    if (nl < 0) continue;
    const msg = JSON.parse(buf.subarray(0, nl));
    if (msg.method !== "hello" || msg.params.framed !== true) process.exit(2);
    process.stdout.write(JSON.stringify({jsonrpc: "2.0", id: 0, result: {framed: true}}) + "\\n");
    buf = buf.subarray(nl + 1);
    hello = true;
  }
  while (buf.length >= 9) {
    const length = buf.readUInt32LE(5);
    if (buf.length < 9 + length) break;
    const ch = buf.readUInt32LE(0), kind = buf[4], data = buf.subarray(9, 9 + length);
    buf = buf.subarray(9 + length);
    if (ch === 0) {
      const rpc = JSON.parse(data);
      const address = rpc.params.terminal;
      if (mode === "many-lanes" ? !/^t\\d+$/.test(address) : address !== target) process.exit(3);
      const lane = mode === "many-lanes" && address !== "t7" ? "wm-42-test-" + address : "wm-42-test";
      const facts = {address, state: "live", labels: {"dori.lane": lane},
        ...(mode === "observe-only" ? {} : {created_ms: 1234})};
      const get = rpc.method === "terminal.get";
      if (!get) {
        observe = rpc.params.observe;
        wheel = observe === false && rpc.params.history === 0;
        if (rpc.method !== "terminal.attach" || typeof observe !== "boolean" ||
            rpc.params.history !== (wheel ? 0 : ${LANE_TERMINAL_SCROLLBACK_LINES}) ||
            (wheel && rpc.params.resumed !== true) ||
            (mode === "observe-only" && !observe && !wheel) ||
            (observe && (rpc.params.resize_notifications !== true || rpc.params.resumed !== true ||
              !Number.isInteger(rpc.params.cols) || !Number.isInteger(rpc.params.rows)))) process.exit(4);
      }
      const result = get ? (mode === "wrong-label" ? {...facts, labels: {}} : facts)
        : {channel: 7, terminal: mode === "changed-label" ? {...facts, labels: {}} :
          mode === "changed" ? {...facts, created_ms: 1235} :
          observe ? {...facts, size: {cols: 99, rows: 29}} : facts, resize_notifications: observe};
      const reply = frame(0, 0, Buffer.from(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result})));
      if (get) process.stdout.write(reply);
      else if (wheel) {
        tell({ attach: { cols: rpc.params.cols, rows: rpc.params.rows } });
        process.stdout.write(Buffer.concat([paint, reply]));
      } else if (mode === "history") {
        process.stdout.write(reply);
        historySent = 0;
        sendHistory();
      } else if (observe) process.stdout.write(Buffer.concat([
        paint, reply, frame(7, 3, Buffer.from([101, 0, 33, 0])), frame(7, 0, Buffer.from("replacement")),
        // A fullscreen agent's alternate screen switch, split across two frames.
        ...(mode === "alt" ? [frame(7, 0, Buffer.from("\\x1b[?10")), frame(7, 0, Buffer.from("49h"))] : []),
      ]));
      else {
        const secondPaint = frame(7, 0, Buffer.from(" paint"));
        paintTail = secondPaint.subarray(4);
        // Finish the partial header only after the writer's initial RESIZE.
        process.stdout.write(Buffer.concat([paint, reply, secondPaint.subarray(0, 4)]));
      }
    } else if (ch === 7) {
      if (wheel || kind === 3 || kind === 0) tell({ kind, text: data.toString(), ...(kind === 3 ? { size: [data.readUInt16LE(0), data.readUInt16LE(2)] } : {}) });
      if (kind === 2) process.exit(0);
      if (wheel) continue;
      if (observe && (kind === 0 || kind === 3)) process.exit(5);
      if (kind === 1) {
        credit += data.readUInt32LE();
        if (historySent >= 0) sendHistory();
      }
      if (kind === 3) {
        size = [data.readUInt16LE(0), data.readUInt16LE(2)];
        if (paintTail) process.stdout.write(paintTail);
        paintTail = undefined;
      }
      if (kind !== 0) continue;
      const text = data.toString();
      if (text === "eof") process.exit(0);
      const out = text === "overflow" ? Buffer.alloc(${HC_INITIAL_CREDIT} + 1) : text === "block" ? Buffer.alloc(16384, 120)
        : Buffer.from(JSON.stringify({text, size, credit}));
      process.stdout.write(frame(7, 0, out));
    }
  }
}
`;

const manual: Lane = {
  key: "wm-42-test", title: "Fixture", thread: "", brief: "", done: "", openedAt: "2026-12-03T00:00:00Z",
  pane: "hc:t7", task: 42, webManual: true, manualRequest: "test",
};
const attach = { op: "attach", laneKey: manual.key, lease: "lease", gen: 9, cols: 80, rows: 24 } as const;
const watch = { op: "watch", laneKey: manual.key, lease: "watch", cols: 80, rows: 24 } as const;
const dirs: string[] = [];
const active: WebTerminals[] = [];
const servers: { stop(force: boolean): void }[] = [];
afterEach(() => {
  for (const terminals of active.splice(0)) terminals.closeAll();
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = async (options: { lane?: Lane; mode?: string; binding?: string; now?: () => number; address?: string; laneEnded?: (key: string, task: number) => Promise<boolean>; log?: (line: string) => void } = {}) => {
  const address = options.address ?? "t7";
  const dir = mkdtempSync(join(tmpdir(), "dori-web-terminal-"));
  dirs.push(dir);
  const script = join(dir, "fake-hc.ts");
  const command = join(dir, "hc");
  writeFileSync(script, fakeHc);
  writeFileSync(command, `#!/bin/sh\nexec "$BUN_BIN" "$FAKE_HC"\n`);
  chmodSync(command, 0o700);
  const registry = new Registry(dir);
  await registry.write(options.lane ?? manual);
  const output: LaneTerminalOutput[] = [];
  const listeners = new Set<(event: LaneTerminalOutput) => void>();
  let connects = 0;
  const unsupported = async (): Promise<never> => { throw new Error("Unexpected runner operation"); };
  const machines: (string | undefined)[] = [];
  // `hold` delays a connection the test is not ready for; `connections` are the opened connections in order.
  const control: { hold?: () => Promise<void> } = {};
  const connections: HcTerminalConnection[] = [];
  type Report = { attach?: { cols: number; rows: number }; kind?: number; text?: string; size?: number[] };
  const reports: Report[] = [];
  const reportListeners = new Set<() => void>();
  const partial = new WeakMap<object, string>();
  const reportPath = join(dir, "r.sock");
  servers.push(Bun.listen({ unix: reportPath, socket: { data(socket, data) {
    const lines = ((partial.get(socket) ?? "") + data.toString()).split("\n");
    partial.set(socket, lines.pop() ?? "");
    for (const line of lines) reports.push(JSON.parse(line) as Report);
    for (const listener of reportListeners) listener();
  } } }));
  const reported = (predicate: (reports: Report[]) => boolean): Promise<void> => new Promise((resolve, reject) => {
    const listener = () => {
      if (!predicate(reports)) return;
      clearTimeout(timer);
      reportListeners.delete(listener);
      resolve();
    };
    const timer = setTimeout(() => {
      reportListeners.delete(listener);
      reject(new Error("Expected hc frames were not reported"));
    }, 1500);
    reportListeners.add(listener);
    listener();
  });
  const ops = {
    ...laneOps({ call: unsupported, query: unsupported, connected: () => true }, { now: Date.now }),
    webTerminal: options.mode === "observe-only" ? unsupported :
      async () => ({ gen: 9, pane: `hc:${address}`, terminalId: `hc:${address}@1234` }),
  };
  const terminals = new WebTerminals({
    registry, ops, now: options.now ?? Date.now, hcMachine: () => options.binding,
    laneEnded: options.laneEnded ?? (async () => false),
    ...(options.log ? { log: options.log } : {}),
    connect: async (machine) => {
      connects++;
      machines.push(machine);
      await control.hold?.();
      const connection = await HcTerminalConnection.open({
        hcPath: command, env: { ...process.env, BUN_BIN: process.execPath, FAKE_HC: script,
          MODE: options.mode, TARGET: options.binding ? `mini/${address}` : address, REPORT: reportPath },
      });
      connections.push(connection);
      return connection;
    },
    post: (event) => { output.push(event); for (const listener of listeners) listener(event); },
  });
  active.push(terminals);
  const next = (predicate: (event: LaneTerminalOutput) => boolean): Promise<LaneTerminalOutput> => {
    const result = Promise.withResolvers<LaneTerminalOutput>();
    const listener = (event: LaneTerminalOutput) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      listeners.delete(listener);
      result.resolve(event);
    };
    const timer = setTimeout(() => {
      listeners.delete(listener);
      result.reject(new Error("Expected terminal output was not posted"));
    }, 1500);
    listeners.add(listener);
    return result.promise;
  };
  const input = (seq: number, text: string) => terminals.handle({
    op: "input", lease: attach.lease, seq, bytes: new TextEncoder().encode(text),
  });
  // The writer's early paint arrives as two hc frames, posted one frame apart; join them.
  const paint = (): Promise<LaneTerminalOutput> => {
    const parts: string[] = [];
    return next((event) => {
      if (event.type === "data") parts.push(text(event));
      return parts.join("") === "\u20ac paint";
    }).then((event) => event.type === "data" ? { ...event, bytes: new TextEncoder().encode(parts.join("")) } : event);
  };
  const open = async () => {
    const joined = paint();
    const result = await terminals.handle(attach);
    expect(result.ok).toBe(true);
    return await joined;
  };
  return {
    terminals, registry, ops, output, next, paint, open, input, machines, connects: () => connects, control, connections,
    reports, reported,
  };
};
const text = (event: LaneTerminalOutput) => event.type === "data" ? new TextDecoder().decode(event.bytes) : "";

test("confirmed disappearance closes the writer and watcher once and reports one lane end", async () => {
  const ended: [string, number][] = [];
  const t = await setup({ laneEnded: async (key, task) => { ended.push([key, task]); return true; } });
  await t.open();
  expect(await t.terminals.handle(watch)).toEqual({ ok: true });
  t.ops.webTerminal = async () => { throw new Error(`RUNNER_WEB_TERMINAL_GONE ${manual.key}`); };
  const writerEnd = t.next((event) => event.type === "end" && event.lease === attach.lease);
  const watchEnd = t.next((event) => event.type === "end" && event.lease === watch.lease);
  await t.input(1, "eof");
  expect(await Promise.all([writerEnd, watchEnd])).toEqual([
    { type: "end", lease: attach.lease, reason: "ended" },
    { type: "end", lease: watch.lease, reason: "ended" },
  ]);
  expect(t.output.filter((event) => event.type === "end")).toHaveLength(2);
  expect(ended).toEqual([[manual.key, 42]]);
});

// An autopilot lane: the same hc terminal as the fixture, opened by the supervisor instead of the owner.
const autopilot: Lane = { ...manual, webManual: undefined, manualRequest: undefined, task: 2535 };
// Collects the takeover log lines and resolves `released` on the first release line.
const takeoverLog = () => {
  const lines: string[] = [];
  const released = Promise.withResolvers<void>();
  const log = (line: string) => {
    lines.push(line);
    if (line.startsWith("LANE_OWNER_RELEASED") || line.startsWith("LANE_OWNER_RELEASE_FAILED")) released.resolve();
  };
  return { lines, released: released.promise, log };
};

test("the owner's writer takes over an autopilot lane until it detaches", async () => {
  const log = takeoverLog();
  const f = await setup({ lane: autopilot, log: log.log, now: () => 1_000_000 });
  expect(await f.terminals.handle({ op: "check", laneKey: manual.key })).toEqual({ ok: true, gen: 9 });
  expect((await f.registry.read(manual.key))?.ownerTakeover).toBeUndefined();
  expect(text(await f.open())).toBe("\u20ac paint");
  expect((await f.registry.read(manual.key))?.ownerTakeover).toEqual({ since: new Date(1_000_000).toISOString(), lease: attach.lease });
  const echo = f.next((event) => event.type === "data");
  expect(await f.input(1, "typed")).toEqual({ ok: true });
  expect(JSON.parse(text(await echo)).text).toBe("typed");
  expect(await f.terminals.handle({ op: "close", lease: attach.lease })).toEqual({ ok: true });
  await log.released;
  const released = await f.registry.read(manual.key);
  expect(released?.ownerTakeover).toBeUndefined();
  // Its silence counts from the release, not from before the takeover.
  expect(released?.lastReplyAt).toBe(1_000_000);
  expect(log.lines.map((line) => line.split(" ")[0])).toEqual(["LANE_OWNER_TAKEOVER", "LANE_OWNER_RELEASED"]);
});

test("a lease's release never clears a takeover recorded by another lease", async () => {
  const log = takeoverLog();
  const f = await setup({ lane: autopilot, log: log.log });
  await f.open();
  await f.registry.patch(manual.key, { ownerTakeover: { since: "2026-12-09T00:00:00.000Z", lease: "newer" } });
  expect(await f.terminals.handle({ op: "close", lease: attach.lease })).toEqual({ ok: true });
  await log.released;
  expect((await f.registry.read(manual.key))?.ownerTakeover).toEqual({ since: "2026-12-09T00:00:00.000Z", lease: "newer" });
});

test.each([
  ["a review lane", { ...autopilot, review: true as const }],
  ["a lane without an hc terminal", { ...autopilot, pane: undefined }],
  ["a recovering lane", { ...autopilot, recoveryPending: true }],
])("%s cannot be taken over, nor write DATA or resize", async (_, lane) => {
  const f = await setup({ lane });
  expect(await f.terminals.handle({ op: "check", laneKey: manual.key })).toMatchObject({ ok: false, code: "not-eligible" });
  expect(await f.terminals.handle(attach)).toMatchObject({ ok: false, code: "not-eligible" });
  expect(await f.input(1, "x")).toMatchObject({ ok: false, code: "stale" });
  expect(await f.terminals.handle({ op: "resize", lease: attach.lease, seq: 1, cols: 90, rows: 30 }))
    .toMatchObject({ ok: false, code: "stale" });
  expect(f.connects()).toBe(0);
  expect((await f.registry.read(manual.key))?.ownerTakeover).toBeUndefined();
});

test("a web-manual lane's writer records no takeover", async () => {
  const f = await setup();
  await f.open();
  expect((await f.registry.read(manual.key))?.ownerTakeover).toBeUndefined();
});

test("clearOwnerTakeovers releases every takeover a previous worker left", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dori-web-terminal-"));
  dirs.push(dir);
  const registry = new Registry(dir);
  await registry.write({ ...autopilot, key: "ap-1-1", ownerTakeover: { since: "2026-12-09T00:00:00.000Z", lease: "old" }, lastReplyAt: 5 });
  await registry.write({ ...autopilot, key: "ap-2-1" });
  expect(await clearOwnerTakeovers(registry, 77)).toEqual(["ap-1-1"]);
  const cleared = await registry.read("ap-1-1");
  expect(cleared?.ownerTakeover).toBeUndefined();
  expect(cleared?.lastReplyAt).toBe(77);
  expect((await registry.read("ap-2-1"))?.version).toBe(1);
});

test.each(["wrong-label", "changed"])("refuses unverifiable hc identity (%s) without posting paint", async (mode) => {
  const f = await setup({ mode });
  expect(await f.terminals.handle(attach)).toMatchObject({ ok: false, code: "unavailable" });
  expect(f.output).toEqual([]);
});

test("remote control requires a binding and uses the bound machine's attested pane", async () => {
  const lane = { ...manual, runner: "remote" };
  const unbound = await setup({ lane });
  expect(await unbound.terminals.handle(attach)).toMatchObject({ ok: false, code: "unavailable" });
  expect(unbound.connects()).toBe(0);
  const bound = await setup({ lane, binding: "mini" });
  expect(await bound.terminals.handle({ op: "check", laneKey: manual.key })).toEqual({ ok: true, gen: 9 });
  expect(text(await bound.open())).toBe("\u20ac paint");
});

test("keeps early paint, routes UTF-8 DATA and RESIZE, deduplicates input, and closes on a sequence gap", async () => {
  const f = await setup();
  const firstPaint = f.paint();
  const replies = await Promise.all([f.terminals.handle(attach), f.terminals.handle({ ...attach, lease: "second" })]);
  expect(replies[0]?.ok).toBe(true);
  expect(replies[1]).toMatchObject({ ok: false, code: "busy" });
  expect(text(await firstPaint)).toBe("\u20ac paint");
  expect(await f.terminals.handle({ op: "resize", lease: attach.lease, seq: 1, cols: 91, rows: 35 })).toEqual({ ok: true });
  const echo = f.next((event) => event.type === "data");
  expect(await f.input(2, "λ")).toEqual({ ok: true });
  expect(await f.input(2, "duplicate")).toEqual({ ok: true });
  expect(JSON.parse(text(await echo))).toEqual({ text: "λ", size: [91, 35], credit: 0 });
  expect(await f.input(4, "gap")).toMatchObject({ ok: false, code: "sequence" });
  expect(f.output.at(-1)).toEqual({ type: "end", lease: attach.lease, reason: "closed" });
});

test("contiguous output replenishes hc credit only for confirmed consumption net of initial credit", async () => {
  const f = await setup();
  let through = Buffer.byteLength(text(await f.open()));
  for (let seq = 1; seq <= 13; seq++) {
    const data = f.next((event) => event.type === "data");
    expect(await f.input(seq, "block")).toEqual({ ok: true });
    const chunk = await data;
    expect(chunk).toMatchObject({ offset: through });
    expect(chunk.type === "data" ? chunk.bytes.length : 0).toBe(LANE_TERMINAL_DATA_MAX_BYTES);
    through += LANE_TERMINAL_DATA_MAX_BYTES;
    expect(await f.terminals.handle({ op: "credit", lease: attach.lease, through })).toEqual({ ok: true });
    expect(await f.terminals.handle({ op: "credit", lease: attach.lease, through })).toEqual({ ok: true });
  }
  const echo = f.next((event) => event.type === "data");
  await f.input(14, "probe");
  expect(JSON.parse(text(await echo)).credit).toBe(through + LANE_TERMINAL_WINDOW_BYTES - HC_INITIAL_CREDIT);
});

test.each([["eof", "lost"], ["overflow", "overflow"]] as const)(
  "ends and releases the lease on %s", async (input, reason) => {
    const f = await setup();
    await f.open();
    const end = f.next((event) => event.type === "end");
    await f.input(1, input);
    expect(await end).toEqual({ type: "end", lease: attach.lease, reason });
    expect(await f.input(2, "later")).toMatchObject({ ok: false, code: "stale" });
    expect(await f.terminals.handle({ op: "check", laneKey: manual.key })).toEqual({ ok: true, gen: 9 });
  },
);

test("streams a first paint larger than the browser window in order as the browser credits it", async () => {
  const f = await setup({ mode: "history" });
  const data = () => f.output.flatMap((event) => event.type === "data" ? [event] : []);
  const received = () => data().reduce((sum, event) => sum + event.bytes.length, 0);
  expect(await f.terminals.handle(watch)).toEqual({ ok: true });
  let through = 0;
  while (received() < HISTORY_BYTES) {
    expect(received()).toBeLessThanOrEqual(through + LANE_TERMINAL_WINDOW_BYTES);
    if (received() < through + LANE_TERMINAL_WINDOW_BYTES) {
      await f.next((event) => event.type !== "size");
      continue;
    }
    through = received();
    expect(await f.terminals.handle({ op: "credit", lease: watch.lease, through })).toEqual({ ok: true });
  }
  expect(f.output.some((event) => event.type === "end")).toBe(false);
  let offset = 0;
  for (const event of data()) {
    expect(event.offset).toBe(offset);
    expect(event.bytes.length).toBeLessThanOrEqual(LANE_TERMINAL_DATA_MAX_BYTES);
    offset += event.bytes.length;
  }
  const bytes = Buffer.concat(data().map((event) => event.bytes));
  expect(bytes.equals(Buffer.from(Array.from({ length: HISTORY_BYTES }, (_, i) => historyByte(i))))).toBe(true);
});

test("rejects a stale generation and invalidates an attached lease if the lane changes tasks", async () => {
  const f = await setup();
  expect(await f.terminals.handle({ ...attach, gen: 8 })).toMatchObject({ ok: false, code: "stale" });
  await f.open();
  await f.registry.write({ ...manual, task: 43 });
  expect(await f.input(1, "later")).toMatchObject({ ok: false, code: "stale" });
  expect(f.output.at(-1)).toEqual({ type: "end", lease: attach.lease, reason: "lane" });
});

test("watches an autopilot lane without attestation and emits sizes before their paints", async () => {
  const f = await setup({ lane: { ...manual, webManual: undefined, task: undefined }, mode: "observe-only" });
  const replacement = f.next((event) => text(event) === "replacement");
  expect(await f.terminals.handle(watch)).toEqual({ ok: true });
  await replacement;
  expect(f.output.map((event) => event.type === "data" ? [event.offset, text(event)] : event)).toEqual([
    { type: "size", lease: watch.lease, cols: 99, rows: 29 },
    [0, "€"],
    { type: "size", lease: watch.lease, cols: 101, rows: 33 },
    [3, "replacement"],
  ]);
  expect(await f.terminals.handle({ op: "credit", lease: watch.lease, through: 14 })).toEqual({ ok: true });
  expect(await f.terminals.handle({ op: "input", lease: watch.lease, seq: 1, bytes: new Uint8Array([120]) }))
    .toMatchObject({ ok: false, code: "stale" });
  expect(await f.terminals.handle({ op: "resize", lease: watch.lease, seq: 1, cols: 90, rows: 30 })).toEqual({ ok: true });
  f.terminals.closeAll();
  expect(f.output.at(-1)).toEqual({ type: "end", lease: watch.lease, reason: "lost" });
});

test("watches and controls a lane whose hc address has letters", async () => {
  const lane = { ...manual, pane: "hc:t16q" };
  const watched = await setup({ lane, address: "t16q", mode: "observe-only" });
  expect(await watched.terminals.handle(watch)).toEqual({ ok: true });
  const writer = await setup({ lane, address: "t16q" });
  expect(await writer.terminals.handle(attach)).toEqual({ ok: true });
});

test("posts the first output after an idle period at once and holds the next until a frame has passed", async () => {
  const f = await setup({ lane: { ...manual, webManual: undefined, task: undefined }, mode: "observe-only", now: () => 1_000_000 });
  const realSetTimeout = globalThis.setTimeout;
  const delays: unknown[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(realSetTimeout, {
    apply(target, receiver, args) {
      delays.push(args[1]);
      return Reflect.apply(target, receiver, args);
    },
  }));
  try {
    let armedAtFirstPost: unknown[] = [];
    const first = f.next((event) => {
      if (event.type === "data" && !armedAtFirstPost.length) armedAtFirstPost = [...delays, "posted"];
      return event.type === "data";
    });
    const second = f.next((event) => text(event) === "replacement");
    expect(await f.terminals.handle(watch)).toEqual({ ok: true });
    expect(text(await first)).toBe("\u20ac");
    // The paint was flushed synchronously from receive(): no frame timer was armed before it was posted.
    expect(armedAtFirstPost).not.toContain(16);
    expect(f.output.filter((event) => event.type === "data")).toHaveLength(1);
    // The next frame arrives in the same instant, so it waits one full FRAME_MS and goes out as one event.
    expect(await second).toMatchObject({ type: "data", offset: 3 });
    expect(delays).toContain(16);
    expect(f.output.filter((event) => event.type === "data")).toHaveLength(2);
  } finally {
    timer.mockRestore();
  }
});

test("holds output that follows the writer's input for the echo frame inside the echo window, the full frame after it", async () => {
  let clock = 1_000_000;
  const f = await setup({ now: () => clock });
  await f.open();
  const realSetTimeout = globalThis.setTimeout;
  const delays: unknown[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(realSetTimeout, {
    apply(target, receiver, args) {
      delays.push(args[1]);
      return Reflect.apply(target, receiver, args);
    },
  }));
  // A full buffer posts at once and stamps the frame clock; the echo of "typed" then comes after the writer's input.
  // The clock moves by `elapsed` between the two inputs and their output, which hc answers a process round trip later.
  const streamThenEcho = async (seq: number, elapsed: number) => {
    delays.length = 0;
    const echo = f.next((event) => event.type === "data" && text(event).includes("typed"));
    expect(await f.input(seq, "block")).toEqual({ ok: true });
    expect(await f.input(seq + 1, "typed")).toEqual({ ok: true });
    clock += elapsed;
    await echo;
    let through = 0;
    for (const event of f.output) if (event.type === "data") through = event.offset + event.bytes.length;
    expect(await f.terminals.handle({ op: "credit", lease: attach.lease, through })).toEqual({ ok: true });
  };
  try {
    await streamThenEcho(1, 0);
    expect(delays).toContain(1);
    expect(delays).not.toContain(16);
    // 40 ms is past the 32 ms echo window, and the full buffer was posted just now.
    await streamThenEcho(3, 40);
    expect(delays).toContain(16);
    expect(delays).not.toContain(1);
  } finally {
    timer.mockRestore();
  }
});

test("watches a remote autopilot lane through the bound hc machine", async () => {
  const lane = { ...manual, runner: "remote", webManual: undefined };
  const bound = await setup({ lane, mode: "observe-only", binding: "mini" });
  const paint = bound.next((event) => text(event) === "replacement");
  expect(await bound.terminals.handle(watch)).toEqual({ ok: true });
  await paint;
  expect(bound.machines).toEqual(["mini", "mini"]);
});

const screenSetup = async (lane: Lane = { ...manual, runner: "remote", webManual: undefined, task: undefined }) => {
  const f = await setup({ lane, mode: "observe-only" });
  const screen = { text: "one\ntwo", styled: "\x1b[31mone\ntwo" as string | undefined, fail: false, polls: 0, lines: [] as number[] };
  const polled = new Set<() => void>();
  f.ops.styledScreen = async (_ref, lines) => {
    screen.polls++;
    screen.lines.push(lines);
    for (const fn of polled) fn();
    if (screen.fail) throw new Error("runner unreachable");
    return { text: screen.text, ...(screen.styled === undefined ? {} : { styled: screen.styled }) };
  };
  const listeners = new Set<(event: LaneTerminalOutput) => void>();
  const terminals = new WebTerminals({
    registry: f.registry, ops: f.ops, now: Date.now, hcMachine: () => undefined, laneEnded: async () => false,
    connect: async () => { throw new Error("hc must not be used"); }, screenPollMs: 5,
    post: (event) => { for (const listener of listeners) listener(event); },
  });
  active.push(terminals);
  const next = (predicate: (event: LaneTerminalOutput) => boolean): Promise<LaneTerminalOutput> => new Promise((resolve, reject) => {
    const listener = (event: LaneTerminalOutput) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      listeners.delete(listener);
      resolve(event);
    };
    const timer = setTimeout(() => { listeners.delete(listener); reject(new Error("Expected terminal output was not posted")); }, 1500);
    listeners.add(listener);
  });
  const polls = (count: number): Promise<void> => new Promise((resolve, reject) => {
    const until = screen.polls + count;
    const fn = () => {
      if (screen.polls < until) return;
      clearTimeout(timer);
      polled.delete(fn);
      queueMicrotask(resolve);
    };
    const timer = setTimeout(() => { polled.delete(fn); reject(new Error("The runner screen was not polled")); }, 1500);
    polled.add(fn);
  });
  return { terminals, ops: f.ops, screen, next, polls };
};

test("watches a remote lane without an hc machine through its runner's styled screen", async () => {
  const f = await screenSetup();
  const events: LaneTerminalOutput[] = [];
  const painted = f.next((event) => { events.push(event); return event.type === "data"; });
  expect(await f.terminals.handle({ ...watch, cols: 2 })).toEqual({ ok: true });
  await painted;
  expect(events.map((event) => event.type === "data" ? text(event) : event)).toEqual([
    { type: "size", lease: watch.lease, cols: 3, rows: 24 },
    "\x1b[H\x1b[2J\x1b[31mone\x1b[0m\r\ntwo\x1b[0m",
  ]);
  expect(f.screen.lines[0]).toBe(24);
});

test("repaints a runner-polled watch only when the screen changes", async () => {
  const f = await screenSetup();
  const observer = await watchRunnerScreen(f.ops, manual, { cols: 80, rows: 24 }, 5);
  const painted: string[] = [];
  observer.onData((bytes) => painted.push(new TextDecoder().decode(bytes)));
  try {
    // Each poll starts only after the previous screen was shown, so two unchanged screens were compared here.
    await f.polls(3);
    expect(painted).toEqual(["\x1b[H\x1b[2J\x1b[31mone\x1b[0m\r\ntwo\x1b[0m"]);
    f.screen.text = "three";
    f.screen.styled = undefined;
    await f.polls(2);
    expect(painted.slice(1)).toEqual(["\x1b[H\x1b[2Jthree\x1b[0m"]);
  } finally {
    observer.detach();
  }
});

test("a failed runner screen poll ends the watch as lost", async () => {
  const f = await screenSetup();
  const painted = f.next((event) => event.type === "data");
  expect(await f.terminals.handle(watch)).toEqual({ ok: true });
  await painted;
  const end = f.next((event) => event.type === "end");
  f.screen.fail = true;
  expect(await end).toEqual({ type: "end", lease: watch.lease, reason: "lost" });
});

test("refuses a runner-polled watch whose first screen read fails, and any writer on such a runner", async () => {
  const f = await screenSetup({ ...manual, runner: "remote" });
  f.screen.fail = true;
  expect(await f.terminals.handle(watch)).toMatchObject({ ok: false, code: "unavailable" });
  f.screen.fail = false;
  expect(await f.terminals.handle(attach)).toMatchObject({ ok: false, code: "unavailable" });
  expect(await f.terminals.handle({ op: "check", laneKey: manual.key })).toMatchObject({ ok: false, code: "unavailable" });
});

test.each(["wrong-label", "changed-label"])("refuses an observer when hc does not confirm the lane label (%s)", async (mode) => {
  const f = await setup({ mode });
  expect(await f.terminals.handle(watch)).toMatchObject({ ok: false, code: "unavailable" });
  expect(f.output).toEqual([]);
});

test("reserves per-lane watch capacity without taking or releasing the writer slot", async () => {
  const f = await setup();
  const requests = Array.from({ length: LANE_WATCH_MAX_PER_LANE + 1 }, (_, i) => ({ ...watch, lease: `watch-${i}` }));
  const replies = await Promise.all(requests.map((request) => f.terminals.handle(request)));
  expect(replies.filter((reply) => reply.ok)).toHaveLength(LANE_WATCH_MAX_PER_LANE);
  expect(replies.filter((reply) => !reply.ok)).toMatchObject([{ ok: false, code: "busy" }]);
  expect(await f.terminals.handle(attach)).toEqual({ ok: true });
  const accepted = requests.find((_, i) => replies[i]?.ok);
  if (!accepted) throw new Error("No watch lease accepted");
  expect(await f.terminals.handle({ op: "close", lease: accepted.lease })).toEqual({ ok: true });
  expect(await f.terminals.handle(accepted)).toEqual({ ok: true });
  expect(await f.terminals.handle({ ...attach, lease: "other-writer" })).toMatchObject({ ok: false, code: "busy" });
});

test("refuses new observers at the supervisor-wide watch cap across lanes", async () => {
  const f = await setup({ mode: "many-lanes" });
  const requests = await Promise.all(Array.from({ length: LANE_WATCH_MAX + 1 }, async (_, i) => {
    const pane = `t${i + 8}`;
    const laneKey = `${manual.key}-${pane}`;
    await f.registry.write({ ...manual, key: laneKey, pane: `hc:${pane}` });
    return { ...watch, laneKey, lease: `watch-${i}` };
  }));
  const replies = await Promise.all(requests.map((request) => f.terminals.handle(request)));
  expect(replies.filter((reply) => reply.ok)).toHaveLength(LANE_WATCH_MAX);
  expect(replies.filter((reply) => !reply.ok)).toMatchObject([{ ok: false, code: "busy" }]);
});

test("the periodic watch recheck ends the lease when the lane closes", async () => {
  const f = await setup({ mode: "observe-only" });
  const realSetTimeout = globalThis.setTimeout;
  let recheck: (() => void) | undefined;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(realSetTimeout, {
    apply(target, receiver, args) {
      const [fn, delay, ...rest] = args;
      if (delay === 5000 && typeof fn === "function") recheck = () => Reflect.apply(fn, undefined, rest);
      return Reflect.apply(target, receiver, args);
    },
  }));
  try {
    expect(await f.terminals.handle(watch)).toEqual({ ok: true });
    await f.registry.write({ ...manual, closedAt: "2026-12-03T01:00:00Z" });
    if (!recheck) throw new Error("Watch did not schedule its periodic recheck");
    const end = f.next((event) => event.type === "end");
    recheck();
    expect(await end).toEqual({ type: "end", lease: watch.lease, reason: "lane" });
  } finally {
    timer.mockRestore();
  }
});

const wheelUp = "\x1b[<64;1;1M";
const wheelDown = "\x1b[<65;1;1M";
const scroll = (lines: number, lease: string = watch.lease) => ({ op: "scroll", lease, lines } as const);
type Setup = Awaited<ReturnType<typeof setup>>;
// Opens a watch and waits until it has shown the fullscreen agent's switch to the alternate screen.
const watchAlternate = async (f: Setup, request: Omit<typeof watch, "lease"> & { readonly lease: string } = watch): Promise<void> => {
  let seen = "";
  const shown = f.next((event) => {
    if (event.type === "data" && event.lease === request.lease) seen += text(event);
    return seen.includes("\x1b[?1049h");
  });
  expect(await f.terminals.handle(request)).toEqual({ ok: true });
  await shown;
};
const wheelData = (reports: Setup["reports"]) => reports.filter((report) => report.kind === 0).map((report) => report.text);

test("scrolls a watch switched to the alternate screen across two chunks through one watch control at the room size", async () => {
  const f = await setup({ mode: "alt" });
  await watchAlternate(f);
  expect(await f.terminals.handle(scroll(-3))).toEqual({ ok: true });
  expect(await f.terminals.handle(scroll(2))).toEqual({ ok: true });
  await f.reported((reports) => wheelData(reports).length === 2);
  expect(wheelData(f.reports)).toEqual([wheelUp.repeat(3), wheelDown.repeat(2)]);
  // Scrolling does not change the size set by the room.
  expect(f.reports.filter((report) => report.attach)).toEqual([{ attach: { cols: 80, rows: 24 } }]);
  expect(f.reports.some((report) => report.kind === 3)).toBe(false);
  expect(f.connects()).toBe(2);
});

test("refuses to scroll a watch whose pane shows the main screen", async () => {
  const f = await setup();
  const painted = f.next((event) => text(event) === "replacement");
  expect(await f.terminals.handle(watch)).toEqual({ ok: true });
  await painted;
  expect(await f.terminals.handle(scroll(-1))).toMatchObject({ ok: false, code: "not-eligible" });
  expect(f.connects()).toBe(2);
});

test("a lane's manual writer turns the wheel for its watches, and a writer lease cannot scroll", async () => {
  const f = await setup({ mode: "alt" });
  await f.open();
  await watchAlternate(f);
  expect(await f.terminals.handle(scroll(1, attach.lease))).toMatchObject({ ok: false, code: "stale" });
  const echo = f.next((event) => event.type === "data" && event.lease === attach.lease);
  expect(await f.terminals.handle(scroll(-2))).toEqual({ ok: true });
  expect(JSON.parse(text(await echo)).text).toBe(wheelUp.repeat(2));
  expect(f.connects()).toBe(2);
});

test.each([0, 1.5, Number.NaN, LANE_WATCH_SCROLL_MAX_LINES + 1, -LANE_WATCH_SCROLL_MAX_LINES - 1])(
  "refuses a scroll of %p lines as unavailable", async (lines) => {
    const f = await setup({ mode: "alt" });
    await watchAlternate(f);
    expect(await f.terminals.handle(scroll(lines))).toMatchObject({ ok: false, code: "unavailable" });
    expect(f.connects()).toBe(2);
  },
);

test("a writer reservation cancels a watch control still opening", async () => {
  const f = await setup({ mode: "alt" });
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  f.control.hold = async () => {
    if (f.connects() === 2) { entered.resolve(); await gate.promise; }
  };
  const watching = f.terminals.handle(watch);
  await entered.promise;
  const writerConnected = Promise.withResolvers<void>();
  f.control.hold = async () => { writerConnected.resolve(); };
  const writing = f.terminals.handle(attach);
  await writerConnected.promise;
  gate.resolve();
  expect(await watching).toEqual({ ok: true });
  expect(await writing).toEqual({ ok: true });
  expect(f.reports.filter(report => report.attach)).toEqual([]);
});

test("closes the lane's scroller when its last watch ends", async () => {
  const f = await setup({ mode: "alt" });
  await watchAlternate(f);
  await watchAlternate(f, { ...watch, lease: "second" });
  expect(await f.terminals.handle(scroll(-1))).toEqual({ ok: true });
  const scroller = f.connections[1];
  if (!scroller) throw new Error("The scroll opened no hc connection");
  let ended = false;
  scroller.onEnd(() => { ended = true; });
  expect(await f.terminals.handle({ op: "close", lease: watch.lease })).toEqual({ ok: true });
  expect(ended).toBe(false);
  expect(await f.terminals.handle({ op: "close", lease: "second" })).toEqual({ ok: true });
  expect(ended).toBe(true);
});

test("only the last settled watch sizes the pane, with RESIZE frames and no DATA; a released writer keeps its size", async () => {
  const f = await setup();
  const phone = { ...watch, lease: "phone", cols: 42, rows: 36 };
  expect(await f.terminals.handle(watch)).toEqual({ ok: true });
  expect(await f.terminals.handle(phone)).toEqual({ ok: true });
  const resize = (lease: string, seq: number, cols: number, rows: number) => f.terminals.handle({ op: "resize", lease, seq, cols, rows });
  const expectSize = (cols: number, rows: number) => f.reported(reports => reports.some(r => r.size?.[0] === cols && r.size[1] === rows));
  await expectSize(42, 36);
  expect(await Promise.all([resize(watch.lease, 1, 95, 30), resize(phone.lease, 1, 49, 40)])).toEqual([{ ok: true }, { ok: true }]);
  await expectSize(49, 40);
  expect(await f.terminals.handle({ ...attach, cols: 112, rows: 45 })).toEqual({ ok: true });
  await expectSize(112, 45);
  expect(await resize(phone.lease, 2, 41, 26)).toEqual({ ok: true });
  expect(await resize(attach.lease, 1, 125, 48)).toEqual({ ok: true });
  await expectSize(125, 48);
  const writerConnection = f.connections.at(-1);
  let detached = false;
  writerConnection?.onEnd(() => { detached = true; });
  expect(await f.terminals.handle({ op: "close", lease: attach.lease })).toEqual({ ok: true });
  expect(detached).toBe(false);
  expect(await f.input(2, "revoked input")).toMatchObject({ ok: false, code: "stale" });
  expect(await resize(watch.lease, 2, 101, 34)).toEqual({ ok: true });
  await expectSize(101, 34);
  expect(f.reports.flatMap(r => r.attach ? [r.attach] : [])).toEqual([{ cols: 80, rows: 24 }]);
  expect(f.reports.flatMap(r => r.size ? [r.size] : [])).toEqual([[42, 36], [49, 40], [112, 45], [125, 48], [101, 34]]);
  expect(wheelData(f.reports)).toEqual([]);
  await f.terminals.handle({ op: "close", lease: phone.lease });
  await f.terminals.handle({ op: "close", lease: watch.lease });
  expect(detached).toBe(true);
});
