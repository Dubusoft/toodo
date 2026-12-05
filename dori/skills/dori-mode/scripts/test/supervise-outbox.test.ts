import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Supervisor } from "../src/supervise.ts";
import { journalBytes, readJournal, writeJournal } from "./fakes.ts";
import { resolveEventPolicy } from "../src/event-policy.ts";
import { fixture, muted } from "./supervise-fixture.ts";

const journal = (f: ReturnType<typeof fixture>) => readJournal(f.state.dir);

test("owner message bodies and lane reports are redacted before durable journal and log writes", async () => {
  // Given secrets in inbound and lane-report event payloads.
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  const secret = "ghp_1234567890123456789012345";
  supervisor.enqueue("toodo:chat:22", `INBOUND 11 22 owner ${secret} ${"x".repeat(4_000)}`);
  supervisor.enqueue("report:alpha", `LANE_REPORT alpha password=hunter2\n${secret}`);
  await supervisor.flush();
  for (const text of [journalBytes(f.state.dir), readFileSync(join(f.state.dir, "lead-events.log"), "utf8")]) {
    expect(text).not.toContain(secret);
    expect(text).not.toContain("hunter2");
    expect(text).toContain("[REDACTED]");
  }
});

test("an owner announcement that fails to post is kept and posted by the next supervisor", async () => {
  const f = fixture();
  writeJournal(f.state.dir, { events: [], outbox: [{ id: "lead-stuck:1", text: "The lead is stuck." }] });
  const failing = new Supervisor(f.deps, { announce: async () => { throw new Error("chat unavailable"); } });
  const error = console.error;
  console.error = () => {};
  try {
    await muted(() => failing.flush());
    await failing.announcementsSettled();
  } finally { console.error = error; }
  expect(journal(f).outbox).toHaveLength(1);
  f.clock.at += 60_000;
  const posted: string[] = [];
  const next = new Supervisor(f.deps, { announce: async (text) => { posted.push(text); } });
  await next.announcementsSettled();
  expect(posted).toEqual(["The lead is stuck."]);
  expect(journal(f).outbox).toEqual([]);
});

test("an owner-only event is no longer posted: it is journaled for the lead, and a leftover owner-only outbox row is dropped with one log line", async () => {
  const f = fixture({ eventPolicy: resolveEventPolicy({ kinds: { CUSTOM: "lead-digest" } }) });
  writeJournal(f.state.dir, {
    events: [],
    outbox: [
      { id: "owner-only:x", text: "CUSTOM old owner notice", retryAt: f.clock.now() + 60_000 },
      { id: "lead-stuck:1", text: "The lead is stuck." },
    ],
  });
  const posted: { text: string; id: string }[] = [];
  const logged: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    const supervisor = new Supervisor(f.deps, { announce: async (text, id) => { posted.push({ text, id }); } });
    supervisor.enqueue("custom", "CUSTOM new notice");
    await supervisor.flush();
    await supervisor.announcementsSettled();
    supervisor.close();
  } finally { console.error = error; }
  expect(posted).toEqual([{ text: "The lead is stuck.", id: "lead-stuck:1" }]);
  expect(journal(f).outbox ?? []).toEqual([]);
  expect(logged.filter((line) => line.includes("owner-only:x"))).toEqual(["OWNER_ANNOUNCE_DROPPED owner-only:x: owner-only events are no longer posted"]);
  expect(journal(f).events.map((event: { id: string }) => event.id)).toEqual(["custom"]);
});
