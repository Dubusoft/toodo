import { expect, test } from "bun:test";

import { supervisorToodoSticky, toodoStickyEvent } from "../src/messenger/toodo-sticky.ts";
import { ToodoWriteFailed } from "../src/toodo-client.ts";

const note = (id: number, body: string, workspaceId: number | null = null, autopilot: boolean | undefined = true) => ({ id, workspaceId, autopilot, body, status: "posted" });

type Call = (name: string) => Promise<unknown>;

const inbound = (call: Call, journal: Map<string, string>, log: string[] = [], now = () => 0) =>
  supervisorToodoSticky({
    mcp: () => ({ call: (name: string) => call(name) }),
    enqueue: (id, line) => { if (!journal.has(id)) journal.set(id, line); },
    now, pollMs: 60_000, log: (line) => { log.push(line); },
  });

test("a pass journals the peeked notes before it takes them", async () => {
  const calls: string[] = [];
  const journal = new Map<string, string>();
  let taken = false;
  const sticky = supervisorToodoSticky({
    mcp: () => ({
      call: async (name: string) => {
        calls.push(name);
        if (name === "peek_sticky_notes") return taken ? [] : [note(3, "fix the\n  login page", 2), note(4, "  ")];
        if (name === "take_sticky_notes") { taken = true; return [note(3, "fix the\n  login page", 2), note(4, "  ")]; }
        throw new Error(`unexpected tool ${name}`);
      },
    }),
    enqueue: (id, line) => { calls.push(`enqueue ${id}`); if (!journal.has(id)) journal.set(id, line); },
    now: () => 0, pollMs: 60_000, log: () => {},
  });
  await sticky.tick();
  expect(calls.slice(0, 4)).toEqual(["peek_sticky_notes", "enqueue toodo-sticky:3", "enqueue toodo-sticky:4", "take_sticky_notes"]);
  expect([...journal.values()]).toEqual(["STICKY_NOTE #3 workspace=2 autopilot=on owner fix the login page", "STICKY_NOTE #4 workspace=none autopilot=on owner (no text)"]);
});

test("the journal line carries the note's autopilot value, and a server that omits it counts as on", async () => {
  const journal = new Map<string, string>();
  const notes = [note(5, "off note", null, false), note(6, "old server", 1, undefined)].map(({ autopilot, ...rest }) => (autopilot === undefined ? rest : { ...rest, autopilot }));
  await inbound(async (name) => (name === "peek_sticky_notes" ? notes : []), journal).tick();
  expect([...journal.values()]).toEqual(["STICKY_NOTE #5 workspace=none autopilot=off owner off note", "STICKY_NOTE #6 workspace=1 autopilot=on owner old server"]);
});

test("a note whose autopilot is not a boolean is unreadable", async () => {
  const bad = { ...note(7, "x"), autopilot: "yes" };
  await expect(inbound(async () => [bad], new Map()).tick()).rejects.toThrow("unreadable autopilot");
});

test("a note posted between the peek and the take is journaled from the take, the repeat once", async () => {
  const journal = new Map<string, string>();
  let peeks = 0;
  await inbound(async (name) => (name === "peek_sticky_notes" ? (++peeks === 1 ? [note(4, "first")] : []) : [note(4, "first"), note(5, "late")]), journal).tick();
  expect([...journal.keys()]).toEqual(["toodo-sticky:4", "toodo-sticky:5"]);
});

test("nothing is taken when journaling fails, so the notes stay posted", async () => {
  const calls: string[] = [];
  const sticky = supervisorToodoSticky({
    mcp: () => ({ call: async (name: string) => { calls.push(name); return [note(4, "x")]; } }),
    enqueue: () => { throw new Error("journal unavailable"); }, now: () => 0, pollMs: 1, log: () => {},
  });
  await expect(sticky.tick()).rejects.toThrow("journal unavailable");
  expect(calls).toEqual(["peek_sticky_notes"]);
});

test("a server without the sticky note tools is logged once and asked again only after its stream reconnects", async () => {
  const calls: string[] = [];
  const log: string[] = [];
  let hasTools = false;
  let clock = 0;
  const sticky = inbound(async (name) => {
    calls.push(name);
    if (!hasTools) throw new ToodoWriteFailed(`toodo-server ${name} failed: tool not found`);
    return [];
  }, new Map(), log, () => clock);
  await sticky.tick();
  clock += 120_000;
  await sticky.tick();
  sticky.wake("sticky-notes-changed");
  await sticky.tick();
  expect(calls).toEqual(["peek_sticky_notes"]);
  expect(log).toHaveLength(1);
  expect(log[0]).toStartWith("TOODO_STICKY_UNAVAILABLE toodo-server peek_sticky_notes failed: tool not found");
  hasTools = true;
  sticky.wake("ready");
  await sticky.tick();
  expect(calls).toEqual(["peek_sticky_notes", "peek_sticky_notes"]);
  expect(log).toHaveLength(1);
});

test("any other failure reaches the safety poll's caller and the next poll tries again", async () => {
  let clock = 0;
  let calls = 0;
  const sticky = inbound(async () => { calls += 1; throw new ToodoWriteFailed("toodo-server peek_sticky_notes answered HTTP 502"); }, new Map(), [], () => clock);
  await expect(sticky.tick()).rejects.toThrow("HTTP 502");
  clock += 60_000;
  await expect(sticky.tick()).rejects.toThrow("HTTP 502");
  expect(calls).toBe(2);
});

test("an unreadable note fails the pass instead of journaling it", async () => {
  const journal = new Map<string, string>();
  await expect(inbound(async () => [{ id: 0, workspaceId: null, body: "x" }], journal).tick()).rejects.toThrow("unreadable sticky note");
  expect(journal.size).toBe(0);
  expect(toodoStickyEvent({ id: 9, workspaceId: null, autopilot: true, body: "a\tb" })).toEqual({ id: "toodo-sticky:9", line: "STICKY_NOTE #9 workspace=none autopilot=on owner a b" });
});
