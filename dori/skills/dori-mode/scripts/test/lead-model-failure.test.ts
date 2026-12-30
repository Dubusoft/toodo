import { expect, test } from "bun:test";
import { appendFileSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { failureCause, newestCalls } from "../src/lead-model-failure.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { Supervisor } from "../src/supervise.ts";
import { BUILT_IN } from "../src/tunables.ts";
import { leadTake } from "./fakes.ts";
import { fixture, launchedSessions, quiet, restartStarts } from "./supervise-fixture.ts";

const MIN = 60_000;
const BROKEN = "Claude Code process exited with code 129";

/** One finished model call as omo records it: failed with `error`, or successful without one. */
const record = (at: number, error?: string): string => `${JSON.stringify({
  type: "message", timestamp: new Date(at).toISOString(),
  message: { role: "assistant", content: [], ...(error === undefined ? { stopReason: "stop" } : { stopReason: "error", errorMessage: error }) },
})}\n`;

const setup = (extra: Record<string, unknown> = {}) => {
  const f = fixture(extra);
  const announced: string[] = [];
  const supervisor = new Supervisor(f.deps, { announce: async (text) => { announced.push(text); } });
  const call = (error?: string): void => {
    const dir = sessionDirFor(f.deps.tunables.sessionsDir, "/repo");
    const file = join(dir, readdirSync(dir).find((name) => name.endsWith(`${f.session()}.jsonl`)) ?? `${f.session()}.jsonl`);
    appendFileSync(file, record(f.clock.at, error));
    utimesSync(file, f.clock.at / 1000, f.clock.at / 1000);
  };
  /** One supervisor round now, then `minutes` more, one a minute. */
  const run = (minutes = 0): Promise<string[]> => quiet(async () => {
    for (let i = 0; i <= minutes; i++) {
      if (i) f.clock.at += MIN;
      await supervisor.leadCheckTick();
      await supervisor.flush();
    }
    await supervisor.announcementsSettled();
  });
  return { f, supervisor, announced, call, run };
};

test("a lead whose turn a failed call ended after it took its events is woken, then restarted once at escalateMin, and the owner is told", async () => {
  const { f, supervisor, announced, call, run } = setup();
  supervisor.enqueue("toodo:chat:1", "INBOUND toodo:channel/1 1 owner hello");
  await run();
  leadTake(f.state.dir, { maxBytes: 16_384, now: f.clock.now() });
  call(BROKEN);
  await run(4);
  expect(f.log().map((event: { line: string }) => event.line.split(" ")[0])).toEqual(["INBOUND", "LEAD_TURN_FAILED"]);
  expect(restartStarts(f)).toEqual([]);
  await run(1);
  expect(launchedSessions(f)).toHaveLength(1);
  expect(f.prompt()).toContain("its model calls failed for 5 min");
  expect(announced).toEqual([expect.stringContaining("리드를 재시작합니다")]);
});

test.each([
  ["You've hit your usage limit", "사용량 한도"],
  ["401 Unauthorized: OAuth token has expired", "로그인이 만료"],
])("%s never restarts the lead, whatever arrives meanwhile, and the owner is told once", async (error, notice) => {
  const { f, supervisor, announced, call, run } = setup({ delivery: { ...BUILT_IN.delivery, tailMonitor: false } });
  call(error);
  for (let i = 0; i < 6; i++) {
    supervisor.enqueue(`toodo:chat:${i}`, `INBOUND toodo:channel/1 ${i} owner hello`);
    await run(10);
  }
  expect(restartStarts(f)).toEqual([]);
  expect(announced).toEqual([expect.stringContaining(notice)]);
});

test("a failure that outlives the restart is not restarted again until a call succeeds", async () => {
  const { f, announced, call, run } = setup();
  call(BROKEN);
  await run(6);
  call(BROKEN);
  await run(60);
  expect(launchedSessions(f)).toHaveLength(1);
  expect(announced).toEqual([expect.stringContaining("리드를 재시작합니다"), expect.stringContaining("더 재시작하지 않습니다")]);
  call();
  await run(1);
  call(BROKEN);
  await run(6);
  expect(launchedSessions(f)).toHaveLength(2);
});

test("a working lead is restarted only when its recorded failures span escalateMin, not while a call after an old failure runs", async () => {
  const { f, call, run } = setup();
  call(BROKEN);
  f.pane.agent_status = "working";
  await run(6);
  expect(f.calls.filter((argv) => argv[0] === "kill")).toEqual([]);
  call(BROKEN);
  await run(1);
  expect(launchedSessions(f)).toHaveLength(1);
});

test("a call after an old failure that has not returned for leadStuckRestartMin counts as failing", async () => {
  const { f, announced, call, run } = setup();
  call(BROKEN);
  f.pane.agent_status = "working";
  await run(14);
  expect(f.calls.filter((argv) => argv[0] === "kill")).toEqual([]);
  await run(6);
  expect(launchedSessions(f)).toHaveLength(1);
  expect(announced).toEqual([expect.stringContaining("모델 호출이 15분째 실패해")]);
});

test("newestCalls reads the failed calls since the last success, and failureCause tells what a restart cannot fix", () => {
  expect(newestCalls("{}\n")).toBeUndefined();
  expect(newestCalls(record(1, "a") + record(2))).toBe("ok");
  expect(newestCalls(`cut off "assistant"}\n${record(1, "a")}${record(2)}${record(3, "b")}{"type":"custom"}\n${record(4, "c")}`)).toEqual({ since: 3, last: 4, error: "c" });
  expect(["429 Too Many Requests", "please log in", BROKEN].map(failureCause)).toEqual(["limit", "login", "other"]);
});
