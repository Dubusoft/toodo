import { expect, test } from "bun:test";
import { appendFileSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { newestTurn, stallOf } from "../src/lead-stall.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { Supervisor } from "../src/supervise.ts";
import { fixture, launchedSessions, lifecycle, quiet, restartStarts } from "./supervise-fixture.ts";

const MIN = 60_000;
const LIMIT = 15;

const entry = (at: number, message: object): string => `${JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message })}\n`;
const user = (at: number): string => entry(at, { role: "user", content: "go" });
const calls = (at: number, ...ids: string[]): string =>
  entry(at, { role: "assistant", stopReason: "toolUse", content: ids.map((id) => ({ type: "toolCall", id, name: "x" })) });
const result = (at: number, toolCallId: string): string => entry(at, { role: "toolResult", toolCallId, content: [] });
const stop = (at: number): string => entry(at, { role: "assistant", stopReason: "stop", content: [] });
const failed = (at: number, errorMessage: string): string => entry(at, { role: "assistant", stopReason: "error", errorMessage, content: [] });

/** A lead with `status` whose terminal and omo session take every push without starting a turn. */
const setup = (status: string) => {
  const f = fixture();
  f.pane.agent_status = status;
  const inner = f.deps.run;
  const run: typeof inner = async (argv, opts) =>
    argv[0] === "omo" && argv[1] === "thread" ? { code: 0, out: JSON.stringify({ kind: "ok", delivery: "started" }), err: "" } : inner(argv, opts);
  const announced: string[] = [];
  const supervisor = new Supervisor({ ...f.deps, run }, { announce: async (text) => { announced.push(text); } });
  const write = (text: string): void => {
    const dir = sessionDirFor(f.deps.tunables.sessionsDir, "/repo");
    const file = join(dir, readdirSync(dir).find((name) => name.endsWith(`${f.session()}.jsonl`)) ?? `${f.session()}.jsonl`);
    appendFileSync(file, text);
    utimesSync(file, f.clock.at / 1000, f.clock.at / 1000);
  };
  /** One supervisor round now, then `minutes` more, one a minute; `each` runs before every later round. */
  const pass = (minutes: number, each: () => void = () => {}): Promise<string[]> => quiet(async () => {
    for (let i = 0; i <= minutes; i++) {
      if (i) { f.clock.at += MIN; each(); }
      await supervisor.leadCheckTick();
      await supervisor.flush();
    }
    await supervisor.announcementsSettled();
  });
  const ownerWrites = (): void => { supervisor.enqueue("toodo:chat:1", "INBOUND toodo:channel/1 1 owner hello"); };
  return { f, announced, write, pass, ownerWrites };
};

test.each([
  ["a model call that never returns", "working", (at: number) => user(at), "모델 응답"],
  ["an approval prompt nobody answers", "blocked", (at: number) => calls(at, "c1"), "승인 창"],
])("%s restarts the lead at leadStuckRestartMin and tells the owner", async (_, status, records, notice) => {
  const { f, announced, write, pass } = setup(status);
  write(records(f.clock.at));
  await pass(LIMIT - 1);
  expect(launchedSessions(f)).toEqual([]);
  await pass(1);
  expect(launchedSessions(f)).toHaveLength(1);
  expect(f.prompt()).toContain("so the supervisor restarted it");
  expect(announced).toEqual([expect.stringContaining(notice)]);
});

test("an idle lead whose session takes pushes but starts no turn is restarted", async () => {
  const { f, write, pass, ownerWrites } = setup("idle");
  write(stop(f.clock.at));
  f.clock.at += MIN;
  ownerWrites();
  await pass(LIMIT + 1);
  expect(launchedSessions(f)).toHaveLength(1);
});

test("a lead that hung while it idled past cacheTtlMin restarts once it hears none of the pushes for an owner message", async () => {
  const { f, write, pass, ownerWrites } = setup("idle");
  write(stop(f.clock.at));
  f.clock.at += 60 * MIN;
  ownerWrites();
  await pass(1);
  expect(restartStarts(f)).toEqual([]);
  const lines = await pass(3);
  expect(restartStarts(f)).toHaveLength(1);
  expect(lines.filter((line) => line.startsWith("LEAD_RESTART_TRIGGER "))).toEqual([expect.stringContaining("LEAD_RESTART_TRIGGER stale idle ")]);
});

test("a stuck lead is restarted once until a turn finishes, however long the next lead stays stuck", async () => {
  const { f, announced, write, pass } = setup("working");
  write(user(f.clock.at));
  await pass(LIMIT);
  f.pane.agent_status = "working";
  write(calls(f.clock.at, "c1") + result(f.clock.at, "c1"));
  await pass(200);
  expect(launchedSessions(f)).toHaveLength(1);
  expect(announced).toEqual([expect.stringContaining("재시작합니다"), expect.stringContaining("더 재시작하지 않습니다")]);
  write(stop(f.clock.at));
  await pass(1);
  write(user(f.clock.at));
  await pass(LIMIT + 1);
  expect(launchedSessions(f)).toHaveLength(2);
});

test("a long tool call is never restarted; the owner is told once, only while an owner message waits", async () => {
  const { f, announced, write, pass, ownerWrites } = setup("working");
  write(calls(f.clock.at, "c1", "c2") + result(f.clock.at, "c1"));
  await pass(60);
  expect(announced).toEqual([]);
  ownerWrites();
  await pass(60);
  expect(launchedSessions(f)).toEqual([]);
  expect(announced).toEqual([expect.stringContaining("재시작하지 않습니다")]);
});

test("a lead waiting on its subagents, or making slow calls that do return, is left alone", async () => {
  const waiting = setup("working");
  waiting.write(stop(waiting.f.clock.at) + lifecycle(2, waiting.f.clock.at));
  await waiting.pass(120);
  const slow = setup("working");
  slow.write(user(slow.f.clock.at));
  let minute = 0;
  await slow.pass(120, () => { if (++minute % (LIMIT - 1) === 0) slow.write(calls(slow.f.clock.at, "c1") + result(slow.f.clock.at, "c1")); });
  for (const { f, announced } of [waiting, slow]) {
    expect(launchedSessions(f)).toEqual([]);
    expect(announced).toEqual([]);
  }
});

test("an open question to the owner holds the restart up to leadChildWaitMaxMin, and the owner is told", async () => {
  const { f, announced, write, pass } = setup("blocked");
  write(calls(f.clock.at, "q1") + lifecycle(0, f.clock.at, [], ["q1"]));
  await pass(59);
  expect(launchedSessions(f)).toEqual([]);
  expect(announced).toEqual([expect.stringContaining("아직 재시작하지 않습니다")]);
  await pass(1);
  expect(launchedSessions(f)).toHaveLength(1);
});

test("time the supervisor did not see pass, as while the machine slept, does not make a lead stuck", async () => {
  const { f, write, pass } = setup("working");
  write(user(f.clock.at));
  await pass(5);
  f.clock.at += 8 * 60 * MIN;
  await pass(5);
  expect(launchedSessions(f)).toEqual([]);
});

test("a retry that hangs after a failed call is judged by that failure: a usage limit is only told to the owner", async () => {
  const { f, announced, write, pass } = setup("working");
  write(failed(f.clock.at, "You've hit your usage limit"));
  await pass(60);
  expect(launchedSessions(f)).toEqual([]);
  expect(announced).toEqual([expect.stringContaining("사용량 한도")]);
});

test("newestTurn tells a turn waiting for the model, inside a tool, or finished", () => {
  expect(newestTurn("{}\n")).toBeUndefined();
  expect(newestTurn(stop(1) + user(2))).toEqual({ at: 2, answeredAt: 1, waits: "model" });
  expect(newestTurn(calls(1, "a", "b") + result(2, "a"))).toEqual({ at: 2, answeredAt: 1, waits: "tool" });
  expect(newestTurn(calls(1, "a") + result(2, "a"))?.waits).toBe("model");
  expect(newestTurn(`cut off "message"}\n${user(1)}${stop(2)}{"type":"custom"}\n`)).toEqual({ at: 2, answeredAt: 2, waits: "nothing" });
  expect(stallOf("idle", newestTurn(user(1)), false)).toBeUndefined();
});
