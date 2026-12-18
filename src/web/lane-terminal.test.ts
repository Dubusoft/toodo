import { beforeEach, describe, expect, it, vi } from "vitest";
import { LANE_TERMINAL_INPUT_MAX_BYTES, type LaneTerminalAction } from "@/lib/api";
import { LaneTerminalSession, fromBase64 } from "@/web/lane-terminal";

type Pending = { action: LaneTerminalAction; resolve: () => void };

const mocks = vi.hoisted(() => ({ apiRequest: vi.fn() }));

vi.mock("@/web/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/session")>()),
  apiRequest: mocks.apiRequest,
}));

let pending: Pending[] = [];

beforeEach(() => {
  pending = [];
  mocks.apiRequest.mockReset();
  mocks.apiRequest.mockImplementation((_path: string, init: { body: string }) => {
    return new Promise<Response>((resolve) => {
      pending.push({ action: JSON.parse(init.body) as LaneTerminalAction, resolve: () => resolve(new Response("{}")) });
    });
  });
});

/** Lets the promise chain of a finished request run to its next send, if there is one. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

/** Answers every request until none is left, in the order the session sends them; returns all actions sent. */
async function drain(): Promise<LaneTerminalAction[]> {
  const sent: LaneTerminalAction[] = [];
  for (let at = 0; at < pending.length; at += 1) {
    sent.push(pending[at].action);
    pending[at].resolve();
    await settle();
  }
  return sent;
}

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (action: LaneTerminalAction) => {
  if (action.type !== "input") throw new Error(`expected input, got ${action.type}`);
  return new TextDecoder().decode(fromBase64(action.bytesB64));
};

function newSession(): LaneTerminalSession {
  return new LaneTerminalSession("lane", "lease", () => {});
}

describe("LaneTerminalSession", () => {
  it("sends the first key at once, with no timer advance", () => {
    const session = newSession();
    session.input(bytes("a"));
    expect(pending.map((request) => request.action.type)).toEqual(["input"]);
    expect(text(pending[0].action)).toBe("a");
    expect(pending[0].action).toMatchObject({ seq: 1 });
  });

  it("sends keys typed while a request is in flight together in the next input, in order", async () => {
    const session = newSession();
    session.input(bytes("a"));
    session.input(bytes("b"));
    session.input(bytes("c"));
    expect(pending).toHaveLength(1);
    pending[0].resolve();
    await settle();
    expect(pending).toHaveLength(2);
    expect(pending[1].action).toMatchObject({ type: "input", seq: 2 });
    expect(text(pending[1].action)).toBe("bc");
  });

  it("loses nothing of a 200 KiB paste and the keys typed during it", async () => {
    const session = newSession();
    const paste = Uint8Array.from({ length: 204800 }, (_, at) => (at * 7 + (at >> 8)) % 251);
    const typed = [bytes("x"), bytes("yz")];
    session.input(paste);
    session.input(typed[0]);
    pending[0].resolve();
    await settle();
    session.input(typed[1]);
    const sent = await drain();

    expect(sent.every((action) => action.type === "input")).toBe(true);
    expect(sent.map((action) => ("seq" in action ? action.seq : 0))).toEqual(sent.map((_, at) => at + 1));
    const chunks = sent.map((action) => (action.type === "input" ? fromBase64(action.bytesB64) : new Uint8Array()));
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(LANE_TERMINAL_INPUT_MAX_BYTES);
    const received = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    chunks.reduce((at, chunk) => (received.set(chunk, at), at + chunk.length), 0);
    const expected = new Uint8Array([...paste, ...typed[0], ...typed[1]]);
    expect(received).toEqual(expected);
  });

  it("replaces an unsent resize with a later one queued while a request is in flight", async () => {
    const session = newSession();
    session.input(bytes("a"));
    session.resize(80, 24);
    session.resize(100, 30);
    pending[0].resolve();
    await settle();
    expect(pending).toHaveLength(2);
    expect(pending[1].action).toEqual({ type: "resize", seq: 2, cols: 100, rows: 30 });
    pending[1].resolve();
    await settle();
    expect(pending).toHaveLength(2);
  });
});
