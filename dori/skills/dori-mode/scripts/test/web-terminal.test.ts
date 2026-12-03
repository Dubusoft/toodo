import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LANE_TERMINAL_DATA_MAX_BYTES, type LaneTerminalOutput } from "../../../../../src/lib/api.ts";
import { laneOps } from "../src/lane-ops.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { HcTerminalConnection } from "../src/runtime/hc-terminal.ts";
import { WebTerminals } from "../src/web-terminal.ts";

// Separate process speaking hc's captured wire contract. The first paint straddles
// the attach reply, and its first header is split across writes.
const fakeHc = `
const mode = process.env.MODE;
const target = process.env.TARGET;
const facts = {address: target, state: "live", created_ms: 1234, labels: {"dori.lane": "wm-42-test"}};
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
      if (rpc.params.terminal !== target) process.exit(3);
      const get = rpc.method === "terminal.get";
      if (!get && (rpc.method !== "terminal.attach" || rpc.params.observe !== false)) process.exit(4);
      const result = get ? (mode === "wrong-label" ? {...facts, labels: {}} : facts)
        : {channel: 7, terminal: mode === "changed" ? {...facts, created_ms: 1235} : facts};
      const reply = frame(0, 0, Buffer.from(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result})));
      if (get) process.stdout.write(reply);
      else {
        process.stdout.write(paint.subarray(0, 4));
        await Bun.sleep(5); // Force a partial header read even on a fast pipe.
        process.stdout.write(Buffer.concat([paint.subarray(4), reply, frame(7, 0, Buffer.from(" paint"))]));
      }
    } else if (ch === 7) {
      if (kind === 2) process.exit(0);
      if (kind === 1) credit += data.readUInt32LE();
      if (kind === 3) size = [data.readUInt16LE(0), data.readUInt16LE(2)];
      if (kind !== 0) continue;
      const text = data.toString();
      if (text === "eof") process.exit(0);
      const out = text === "overflow" ? Buffer.alloc(65537) : text === "block" ? Buffer.alloc(16384, 120)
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
const dirs: string[] = [];
const active: WebTerminals[] = [];
afterEach(() => {
  for (const terminals of active.splice(0)) terminals.closeAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = async (options: { lane?: Lane; mode?: string; binding?: string } = {}) => {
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
  const ops = {
    ...laneOps({ call: unsupported, query: unsupported, connected: () => true }, { now: Date.now }),
    webTerminal: async () => ({ gen: 9, pane: "hc:t7", terminalId: "hc:t7@1234" }),
  };
  const terminals = new WebTerminals({
    registry, ops, now: Date.now, hcMachine: () => options.binding,
    connect: () => {
      connects++;
      return HcTerminalConnection.open({
        hcPath: command, env: { ...process.env, BUN_BIN: process.execPath, FAKE_HC: script,
          MODE: options.mode, TARGET: options.binding ? "mini/t7" : "t7" },
      });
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
  const open = async () => {
    const result = await terminals.handle(attach);
    expect(result.ok).toBe(true);
    return await next((event) => event.type === "data");
  };
  return { terminals, registry, ops, output, next, open, input, connects: () => connects };
};
const text = (event: LaneTerminalOutput) => event.type === "data" ? new TextDecoder().decode(event.bytes) : "";

test("an autopilot lane cannot start transport, take a writer, write DATA or resize", async () => {
  const f = await setup({ lane: { ...manual, webManual: undefined } });
  expect(await f.terminals.handle({ op: "check", laneKey: manual.key })).toMatchObject({ ok: false, code: "not-eligible" });
  expect(await f.terminals.handle(attach)).toMatchObject({ ok: false, code: "not-eligible" });
  expect(await f.input(1, "x")).toMatchObject({ ok: false, code: "stale" });
  expect(await f.terminals.handle({ op: "resize", lease: attach.lease, seq: 1, cols: 90, rows: 30 }))
    .toMatchObject({ ok: false, code: "stale" });
  expect(f.connects()).toBe(0);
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
  const firstPaint = f.next((event) => event.type === "data");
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
  expect(JSON.parse(text(await echo)).credit).toBe(LANE_TERMINAL_DATA_MAX_BYTES + Buffer.byteLength("\u20ac paint"));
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

test("rejects a stale generation and invalidates an attached lease if the lane changes tasks", async () => {
  const f = await setup();
  expect(await f.terminals.handle({ ...attach, gen: 8 })).toMatchObject({ ok: false, code: "stale" });
  await f.open();
  await f.registry.write({ ...manual, task: 43 });
  expect(await f.input(1, "later")).toMatchObject({ ok: false, code: "stale" });
  expect(f.output.at(-1)).toEqual({ type: "end", lease: attach.lease, reason: "lane" });
});
