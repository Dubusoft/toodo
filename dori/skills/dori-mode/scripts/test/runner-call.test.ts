import { describe, expect, test } from "bun:test";
import { LANE_CONVERSATION_HELD_TIMEOUT_MS, QUERY_TIMEOUT_MS, RunnerCalls, RunnerUnavailable, QueryFailed } from "../src/runner/call.ts";
import type { RunnerCallsDeps, Timers } from "../src/runner/call.ts";
import {
  LANE_DAG_PROTO, LANE_QUESTION_RESPONSE_FEATURE, MIN_PROTO, STYLED_SCREEN_PROTO,
  type AnyRunnerEvent, type RunnerControl,
} from "../src/runner/protocol.ts";

type Timer = { fn: () => void; ms: number; live: boolean };
const fakeTimers = () => {
  const timers: Timer[] = [];
  const api: Timers = {
    set: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    clear: (h) => { (h as Timer).live = false; },
  };
  return { api, timers, fire: (i = 0) => { const t = timers.filter((x) => x.live)[i]!; t.live = false; t.fn(); } };
};

const setup = (over: {
  connected?: boolean; proto?: number; lowRefusal?: Error; attemptFailure?: Error; conversation?: boolean; stream?: boolean; toolStatus?: boolean; toolTitle?: boolean;
  toolProgress?: boolean; entryTime?: boolean; thinkingTime?: boolean; sessionStatus?: boolean; liveThought?: boolean;
  thinkingText?: boolean; older?: boolean; toolOutput?: boolean; promptAnswer?: boolean; questionResponse?: boolean;
  questionDismiss?: boolean;
  keepOutput?: boolean; ownerInput?: boolean; sessions?: boolean; sessionId?: boolean; allSessions?: boolean; outputs?: boolean;
} = {}) => {
  const sent: { label: string; type: string; body: Record<string, unknown> }[] = [];
  const controls: { label: string; type: string; body: Record<string, unknown> }[] = [];
  const logs: string[] = [];
  const attempts: string[] = [], settledAttempts: string[] = [];
  const t = fakeTimers();
  let connected = over.connected ?? true;
  const deps: RunnerCallsDeps = {
    accept: {
      command: ((label: string, type: string, body: Record<string, unknown>) => { if (over.lowRefusal) throw over.lowRefusal; if (!connected) return undefined; sent.push({ label, type, body }); return sent.length; }) as never,
      control: ((label: string, type: string, body: Record<string, unknown>) => { if (!connected) return false; controls.push({ label, type, body }); return true; }) as never,
      connected: () => connected,
      laneConversationSupported: () => over.conversation ?? false,
      laneConversationStreamSupported: () => over.stream ?? false,
      laneConversationToolStatusSupported: () => over.toolStatus ?? false,
      laneConversationToolTitleSupported: () => over.toolTitle ?? false,
      laneConversationToolProgressSupported: () => over.toolProgress ?? false,
      laneConversationEntryTimeSupported: () => over.entryTime ?? false,
      laneConversationThinkingTimeSupported: () => over.thinkingTime ?? false,
      laneConversationStatusSupported: () => over.sessionStatus ?? false,
      laneConversationLiveThoughtSupported: () => over.liveThought ?? false,
      laneConversationThinkingTextSupported: () => over.thinkingText ?? false,
      laneConversationOlderSupported: () => over.older ?? false,
      laneToolOutputSupported: () => over.toolOutput ?? false,
      laneSessionsSupported: () => over.sessions ?? false,
      laneConversationSessionSupported: () => over.sessionId ?? false,
      laneConversationAllSessionsSupported: () => over.allSessions ?? false,
      laneOutputsSupported: () => over.outputs ?? false,
      lanePromptAnswerSupported: () => over.promptAnswer ?? false,
      laneQuestionResponseSupported: () => over.questionResponse ?? false,
      laneQuestionDismissSupported: () => over.questionDismiss ?? false,
      laneKeepOutputSupported: () => over.keepOutput ?? false,
      laneOwnerInputSupported: () => over.ownerInput ?? false,
    },
    proto: () => "proto" in over ? over.proto : MIN_PROTO,
    now: () => 1000,
    timers: t.api,
    log: (l) => logs.push(l),
    attempts: { record: (_label, _type, id) => { if (over.attemptFailure) throw over.attemptFailure; attempts.push(id); }, settle: (_label, id) => { settledAttempts.push(id); } },
  };
  return { calls: new RunnerCalls(deps), sent, controls, logs, attempts, settledAttempts, t, setConnected: (v: boolean) => { connected = v; } };
};
const result = (cmdId: string, state: "verified" | "failed" | "ambiguous", detail: string, res?: unknown) =>
  ({ type: "cmd.result", body: { cmdId, cmdSeq: 1, state, detail, result: res } }) as unknown as AnyRunnerEvent;
const qresult = (qid: string, ok: boolean, detail: string, res?: unknown) => ({ type: "q.result", body: { qid, ok, detail, result: res } }) as unknown as RunnerControl<"q.result">;
const never = Symbol("pending");
const settled = async (p: Promise<unknown>): Promise<unknown> => Promise.race([p, Promise.resolve().then(() => Promise.resolve()).then(() => never)]);

describe("RunnerCalls.call", () => {
  test("throws RunnerUnavailable at once for an unconnected label and sends nothing", async () => {
    const s = setup({ connected: false });
    const err = await s.calls.call("local", "lane.stop", { key: "a" }).catch((e) => e);
    expect(err).toBeInstanceOf(RunnerUnavailable);
    expect(err.why).toBe("disconnected");
    expect(s.sent).toHaveLength(0);
    expect(s.calls.pending()).toBe(0);
  });

  test("resolves on the matching cmd.result with the structured result", async () => {
    const s = setup();
    const p = s.calls.call("local", "lane.stop", { key: "a" });
    expect(s.sent[0]!.type).toBe("lane.stop");
    const cmdId = s.sent[0]!.body.cmdId as string;
    expect(cmdId).toBe("lane.stop:a:1000:1");
    s.calls.onEvent("local", result("other", "verified", "x", {}));
    s.calls.onEvent("w1", result(cmdId, "verified", "wrong runner", {}));
    expect(await settled(p)).toBe(never);
    s.calls.onEvent("local", result(cmdId, "verified", "closed", { closed: "tab", gone: true }));
    expect(await p).toEqual({ cmdId, state: "verified", detail: "closed", result: { closed: "tab", gone: true } });
    expect(s.calls.pending()).toBe(0);
  });

  test("failed and ambiguous resolve as data; opts.cmdId is used", async () => {
    const s = setup();
    const a = s.calls.call("local", "lane.close", { key: "a", worktreeChecks: false }, { cmdId: "op:1" });
    s.calls.onEvent("local", result("op:1", "failed", "RUNNER_LANE_PANE_MISSING"));
    expect(await a).toEqual({ cmdId: "op:1", state: "failed", detail: "RUNNER_LANE_PANE_MISSING" });
    const b = s.calls.call("local", "lane.close", { key: "a", worktreeChecks: false }, { cmdId: "op:2" });
    s.calls.onEvent("local", result("op:2", "ambiguous", "unknown"));
    expect((await b).state).toBe("ambiguous");
  });

  test("lane.start uses the lane-start id shape and its own timeout; timeout rejects via the injected timer", async () => {
    const s = setup();
    const p = s.calls.call("local", "lane.start", { key: "a" } as never);
    expect(s.sent[0]!.body.cmdId).toBe("lane-start:a:1000");
    expect(s.t.timers[0]!.ms).toBe(90_000);
    s.t.fire();
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(RunnerUnavailable);
    expect(err.why).toBe("timeout");
    expect(s.calls.pending()).toBe(0);
    s.calls.onEvent("local", result("lane-start:a:1000", "verified", "late", {}));
    s.calls.onEvent("local", result("lane-start:a:1000", "verified", "late", {}));
    expect(s.logs).toEqual(["RUNNER_CALL_LATE cmdId=lane-start:a:1000 runner=local"]);
  });

  test("a disconnect keeps a pending call waiting for the replayed result", async () => {
    const s = setup();
    const p = s.calls.call("local", "lane.stop", { key: "a" });
    s.calls.disconnected("local");
    expect(s.calls.pending()).toBe(1);
    s.calls.onEvent("local", result(s.sent[0]!.body.cmdId as string, "verified", "ok", {}));
    expect((await p).state).toBe("verified");
  });
});

describe("RunnerCalls.query", () => {
  test("throws at once when not connected", async () => {
    expect((await setup({ connected: false }).calls.query("local", "q.panes", {}).catch((e) => e)).why).toBe("disconnected");
  });

  test("resolves on q.result and sends a control frame with a qid", async () => {
    const s = setup();
    const p = s.calls.query("local", "q.screen", { pane: "p1", lines: 5, source: "recent" });
    const c = s.controls[0]!;
    expect(c.type).toBe("q.screen");
    expect(c.body).toMatchObject({ pane: "p1", lines: 5, source: "recent" });
    s.calls.onControl("local", qresult(c.body.qid as string, true, "ok", { text: "hello" }));
    expect(await p).toEqual({ text: "hello" });
    expect(s.calls.pending()).toBe(0);
  });

  test("ok:false rejects with QueryFailed carrying the detail", async () => {
    const s = setup();
    const p = s.calls.query("local", "q.panes", {});
    s.calls.onControl("local", qresult(s.controls[0]!.body.qid as string, false, "hc down"));
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(QueryFailed);
    expect(err.message).toBe("hc down");
  });

  test("times out on the injected timer and rejects on disconnect", async () => {
    const s = setup();
    const p = s.calls.query("local", "q.panes", {});
    expect(s.t.timers[0]!.ms).toBe(15_000);
    s.t.fire();
    expect((await p.catch((e) => e)).why).toBe("timeout");
    const q = s.calls.query("local", "q.panes", {});
    const r = s.calls.query("w1", "q.panes", {});
    s.calls.disconnected("local");
    expect((await q.catch((e) => e)).why).toBe("disconnected");
    expect(s.calls.pending()).toBe(1);
    s.calls.onControl("w1", qresult(s.controls[2]!.body.qid as string, true, "ok", { panes: [] }));
    expect(await r).toEqual({ panes: [] });
  });

  test("a late q.result is logged once", () => {
    const s = setup();
    s.calls.onControl("local", qresult("q:1:9", true, "ok"));
    s.calls.onControl("local", qresult("q:1:9", true, "ok"));
    expect(s.logs).toHaveLength(1);
  });
});

test("file operations fail closed for an unknown proto before attempts, sends or timers", async () => {
  const s = setup({ proto: undefined });
  const detail = "lane files need the runner's proto (unknown); wait for its hello and retry";
  for (const type of ["lane.start", "lane.recover", "q.lane.files"] as const) {
    const p = type === "q.lane.files" ? s.calls.query("box", type, { key: "a" }) : s.calls.call("box", type, { key: "a" } as never);
    await expect(p).rejects.toMatchObject({ why: "outdated", message: `RUNNER_UNAVAILABLE runner=box outdated: ${detail}` });
  }
  expect([s.sent.length, s.controls.length, s.attempts.length, s.t.timers.length, s.calls.pending()]).toEqual([0, 0, 0, 0, 0]);
});

test("a styled screen is refused as outdated before a send or timer for a runner older than it, and sent to one that has it", async () => {
  for (const proto of [STYLED_SCREEN_PROTO - 1, undefined]) {
    const old = setup({ proto });
    await expect(old.calls.query("box", "q.screen", { pane: "p", lines: 40, source: "styled" })).rejects.toMatchObject({ why: "outdated" });
    expect([old.controls.length, old.t.timers.length, old.calls.pending()]).toEqual([0, 0, 0]);
    void old.calls.query("box", "q.screen", { pane: "p", lines: 40, source: "recent" });
    expect(old.controls.map((c) => c.body.source)).toEqual(["recent"]);
  }
  const current = setup({ proto: STYLED_SCREEN_PROTO });
  void current.calls.query("box", "q.screen", { pane: "p", lines: 40, source: "styled" });
  expect(current.controls.map((c) => c.body.source)).toEqual(["styled"]);
});

test("a q.lane.dag is refused as outdated before a send or timer for a runner older than it, and sent to one that has it", async () => {
  for (const proto of [LANE_DAG_PROTO - 1, undefined]) {
    const old = setup({ proto });
    await expect(old.calls.query("box", "q.lane.dag", { key: "a" })).rejects.toMatchObject({ why: "outdated" });
    expect([old.controls.length, old.t.timers.length, old.calls.pending()]).toEqual([0, 0, 0]);
  }
  const current = setup({ proto: LANE_DAG_PROTO });
  void current.calls.query("box", "q.lane.dag", { key: "a" });
  expect(current.controls.map((c) => c.type)).toEqual(["q.lane.dag"]);
});

test("a q.lane.conversation is refused as outdated before a send or timer unless the live connection announced the feature", async () => {
  const old = setup({ conversation: false });
  await expect(old.calls.query("box", "q.lane.conversation", { key: "a" })).rejects.toMatchObject({ why: "outdated" });
  expect([old.controls.length, old.t.timers.length, old.calls.pending()]).toEqual([0, 0, 0]);
  const current = setup({ conversation: true });
  void current.calls.query("box", "q.lane.conversation", { key: "a" });
  expect(current.controls.map((c) => c.type)).toEqual(["q.lane.conversation"]);
});

test("a lane.answer is refused as outdated before a send or timer unless the live connection announced the feature", async () => {
  const old = setup({ promptAnswer: false });
  await expect(old.calls.call("box", "lane.answer", { key: "a", option: 0 })).rejects.toMatchObject({ why: "outdated" });
  expect([old.sent.length, old.t.timers.length, old.calls.pending()]).toEqual([0, 0, 0]);
  expect(old.calls.lanePromptAnswerSupported("box")).toBe(false);
  const current = setup({ promptAnswer: true });
  void current.calls.call("box", "lane.answer", { key: "a", question: "k", option: 0 });
  expect(current.sent.map((s) => s.type)).toEqual(["lane.answer"]);
});

test("a q.lane.conversation carries after, with the held deadline, only to a connection that announced the stream", () => {
  const plain = setup({ conversation: true });
  void plain.calls.query("box", "q.lane.conversation", { key: "a", after: 5 }).catch(() => undefined);
  expect(plain.controls.map((c) => c.body)).toEqual([{ key: "a", qid: "q:1000:1" }]);
  expect(plain.t.timers.map((t) => t.ms)).toEqual([QUERY_TIMEOUT_MS]);

  const stream = setup({ conversation: true, stream: true });
  void stream.calls.query("box", "q.lane.conversation", { key: "a", after: 5 }).catch(() => undefined);
  void stream.calls.query("box", "q.lane.conversation", { key: "a" }).catch(() => undefined);
  expect(stream.controls.map((c) => c.body)).toEqual([{ key: "a", after: 5, qid: "q:1000:1" }, { key: "a", qid: "q:1000:2" }]);
  expect(stream.t.timers.map((t) => t.ms)).toEqual([LANE_CONVERSATION_HELD_TIMEOUT_MS, QUERY_TIMEOUT_MS]);
});

test("a q.lane.conversation asks for tool statuses only of a connection that announced them", () => {
  const ask = { key: "a", after: 5, toolStatus: true };
  const stream = setup({ conversation: true, stream: true });
  void stream.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const status = setup({ conversation: true, stream: true, toolStatus: true });
  void status.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...stream.controls, ...status.controls].map((c) => c.body)).toEqual([
    { key: "a", after: 5, qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("a q.lane.conversation asks for tool titles only of a connection that announced them", () => {
  const ask = { key: "a", toolTitle: true };
  const older = setup({ conversation: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const titled = setup({ conversation: true, toolTitle: true });
  void titled.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...older.controls, ...titled.controls].map((c) => c.body)).toEqual([
    { key: "a", qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("a q.lane.conversation asks for tool progress only of a connection that announced it", () => {
  const ask = { key: "a", toolProgress: true };
  const older = setup({ conversation: true, toolTitle: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const progressing = setup({ conversation: true, toolProgress: true });
  void progressing.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...older.controls, ...progressing.controls].map((c) => c.body)).toEqual([
    { key: "a", qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("a q.lane.conversation asks for entry times only of a connection that announced them", () => {
  const ask = { key: "a", entryTime: true };
  const older = setup({ conversation: true, toolTitle: true, toolProgress: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const timed = setup({ conversation: true, entryTime: true });
  void timed.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...older.controls, ...timed.controls].map((c) => c.body)).toEqual([
    { key: "a", qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("a q.lane.conversation asks for thinking times only of a connection that announced them", () => {
  const ask = { key: "a", entryTime: true, thinkingTime: true };
  const older = setup({ conversation: true, entryTime: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const thinking = setup({ conversation: true, entryTime: true, thinkingTime: true });
  void thinking.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...older.controls, ...thinking.controls].map((c) => c.body)).toEqual([
    { key: "a", entryTime: true, qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("a q.lane.conversation asks for the session's status line only of a connection that announced it", () => {
  const ask = { key: "a", thinkingTime: true, sessionStatus: true };
  const older = setup({ conversation: true, thinkingTime: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const status = setup({ conversation: true, thinkingTime: true, sessionStatus: true });
  void status.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...older.controls, ...status.controls].map((c) => c.body)).toEqual([
    { key: "a", thinkingTime: true, qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("a q.lane.conversation asks for the time the message being written thought only of a connection that announced it", () => {
  const ask = { key: "a", after: 3, thinkingTime: true, liveThought: true };
  const older = setup({ conversation: true, stream: true, thinkingTime: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const frozen = setup({ conversation: true, stream: true, thinkingTime: true, liveThought: true });
  void frozen.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...older.controls, ...frozen.controls].map((c) => c.body)).toEqual([
    { key: "a", after: 3, thinkingTime: true, qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("a q.lane.conversation asks for what the assistant thought only of a connection that announced it", () => {
  const ask = { key: "a", thinkingTime: true, thinkingText: true };
  const older = setup({ conversation: true, thinkingTime: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const texts = setup({ conversation: true, thinkingTime: true, thinkingText: true });
  void texts.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...older.controls, ...texts.controls].map((c) => c.body)).toEqual([
    { key: "a", thinkingTime: true, qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("a q.lane.conversation asks for older pages only of a connection that announced them, and refuses a page to any other", async () => {
  const ask = { key: "a", olderPages: true };
  const older = setup({ conversation: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const paging = setup({ conversation: true, older: true });
  void paging.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  void paging.calls.query("box", "q.lane.conversation", { ...ask, before: 4096 }).catch(() => undefined);
  expect([...older.controls, ...paging.controls].map((c) => c.body)).toEqual([
    { key: "a", qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" }, { ...ask, before: 4096, qid: "q:1000:2" },
  ]);
  const refused = setup({ conversation: true });
  const page = refused.calls.query("box", "q.lane.conversation", { ...ask, before: 4096 });
  await expect(page).rejects.toBeInstanceOf(RunnerUnavailable);
  await expect(page).rejects.toMatchObject({ why: "outdated" });
  expect(refused.controls).toEqual([]);
});

test("outputs on demand are asked, and one output read, only of a connection that announced them", async () => {
  const ask = { key: "a", outputOnDemand: true };
  const one = { key: "a", entry: "0123456789abcdef", line: 7 };
  const older = setup({ conversation: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  await expect(older.calls.query("box", "q.lane.tool-output", one)).rejects.toMatchObject({ why: "outdated" });
  const current = setup({ conversation: true, toolOutput: true });
  void current.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  void current.calls.query("box", "q.lane.tool-output", one).catch(() => undefined);
  expect([...older.controls, ...current.controls].map((c) => c.body)).toEqual([
    { key: "a", qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" }, { ...one, qid: "q:1000:2" },
  ]);
});

test("a lane's output files are asked for only over a connection that announced them", async () => {
  const older = setup();
  await expect(older.calls.query("box", "q.lane.outputs", { key: "a" })).rejects.toMatchObject({ why: "outdated" });
  expect(older.controls).toEqual([]);
  const current = setup({ outputs: true });
  void current.calls.query("box", "q.lane.outputs", { key: "a", path: "plan.md" }).catch(() => undefined);
  expect(current.controls.map((c) => c.body)).toEqual([{ key: "a", path: "plan.md", qid: "q:1000:1" }]);
});

test("a lane's sessions are listed, and one of them read, only over a connection that announced them", async () => {
  const one = { key: "a", session: "01a2532f-0000-4000-8000-000000000001" };
  const older = setup({ conversation: true });
  await expect(older.calls.query("box", "q.lane.sessions", { key: "a" })).rejects.toMatchObject({ why: "outdated" });
  await expect(older.calls.query("box", "q.lane.conversation", one)).rejects.toMatchObject({ why: "outdated" });
  expect(older.controls).toEqual([]);
  const current = setup({ conversation: true, sessions: true });
  void current.calls.query("box", "q.lane.sessions", { key: "a" }).catch(() => undefined);
  void current.calls.query("box", "q.lane.conversation", one).catch(() => undefined);
  expect(current.controls.map((c) => c.body)).toEqual([{ key: "a", qid: "q:1000:1" }, { ...one, qid: "q:1000:2" }]);
});

test("a q.lane.conversation asks which session it reads only of a connection that announced it", async () => {
  const ask = { key: "a", sessionId: true };
  const older = setup({ conversation: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  const current = setup({ conversation: true, sessionId: true });
  void current.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  expect([...older.controls, ...current.controls].map((c) => c.body)).toEqual([
    { key: "a", qid: "q:1000:1" }, { ...ask, qid: "q:1000:1" },
  ]);
});

test("all of a lane's sessions are asked, and an earlier one read, only over a connection that announced them", async () => {
  const ask = { key: "a", allSessions: true };
  const page = { ...ask, before: 9, visit: 0 };
  const output = { key: "a", entry: "0123456789abcdef", session: "01a2532f-0000-4000-8000-000000000001" };
  const older = setup({ conversation: true, older: true, toolOutput: true });
  void older.calls.query("box", "q.lane.conversation", ask).catch(() => undefined);
  await expect(older.calls.query("box", "q.lane.conversation", page)).rejects.toMatchObject({ why: "outdated" });
  await expect(older.calls.query("box", "q.lane.tool-output", output)).rejects.toMatchObject({ why: "outdated" });
  expect(older.controls.map((c) => c.body)).toEqual([{ key: "a", qid: "q:1000:1" }]);
  const current = setup({ conversation: true, older: true, toolOutput: true, allSessions: true });
  for (const body of [ask, page]) void current.calls.query("box", "q.lane.conversation", body).catch(() => undefined);
  void current.calls.query("box", "q.lane.tool-output", output).catch(() => undefined);
  expect(current.controls.map((c) => c.body)).toEqual([
    { ...ask, qid: "q:1000:1" }, { ...page, qid: "q:1000:2" }, { ...output, qid: "q:1000:3" },
  ]);
});

test("a lane.close's keepOutput reaches only a runner that announced lane-keep-output-v1; any other still closes the lane", async () => {
  const close = { key: "a", worktreeChecks: false, keepOutput: true };
  const old = setup();
  void old.calls.call("box", "lane.close", close);
  expect(old.sent.map((c) => c.body)).toEqual([{ key: "a", worktreeChecks: false, cmdId: expect.any(String) }]);
  const current = setup({ keepOutput: true });
  void current.calls.call("box", "lane.close", close);
  expect(current.sent.map((c) => c.body.keepOutput)).toEqual([true]);
});

test("the owner's input reaches only a runner that announced lane-owner-input-v1, and is refused, never sent unmarked, to any other", async () => {
  const send = { key: "a", text: "hello", verify: true, owner: true };
  const old = setup();
  await expect(old.calls.call("box", "lane.send", send)).rejects.toMatchObject({ code: "RUNNER_UNAVAILABLE", why: "outdated" });
  await expect(old.calls.call("box", "lane.attach", { key: "a", tree: { directories: [], files: [] }, owner: true })).rejects.toMatchObject({ why: "outdated" });
  expect(old.sent).toEqual([]);
  const current = setup({ ownerInput: true });
  void current.calls.call("box", "lane.send", send);
  expect(current.sent.map((c) => c.body.owner)).toEqual([true]);
});

test("a lane.send's answer reaches only a runner that announced lane-question-response-v1; any other gets the text alone", async () => {
  const answer = { questions: ["Where?"], answers: [{ id: "q1", selected: ["West"] }] };
  const old = setup();
  void old.calls.call("box", "lane.send", { key: "a", text: "n", verify: true, answer });
  expect(old.sent.map((c) => c.body)).toEqual([{ key: "a", text: "n", verify: true, cmdId: expect.any(String) }]);
  expect(old.logs).toEqual([
    `RUNNER_ANSWER_DROPPED runner=box lane=a feature=${LANE_QUESTION_RESPONSE_FEATURE}: the runner did not announce it; the text is steered instead`,
  ]);
  const current = setup({ questionResponse: true });
  void current.calls.call("box", "lane.send", { key: "a", text: "n", verify: true, answer });
  expect(current.sent.map((c) => c.body.answer)).toEqual([answer]);
  expect(current.logs).toEqual([]);
});

test("a lane.send's dismissal reaches only a runner that announced lane-question-dismiss-v1; any other gets the text alone", async () => {
  const answer = { questions: ["Where?"], answers: [], cancelled: true };
  const responding = setup({ questionResponse: true });
  void responding.calls.call("box", "lane.send", { key: "a", text: "n", verify: true, answer });
  expect(responding.sent.map((c) => c.body.answer)).toEqual([undefined]);
  const dismissing = setup({ questionResponse: true, questionDismiss: true });
  void dismissing.calls.call("box", "lane.send", { key: "a", text: "n", verify: true, answer });
  expect(dismissing.sent.map((c) => c.body.answer)).toEqual([answer]);
});

test("an unknown proto still sends commands and ordinary queries", async () => {
  const s = setup({ proto: undefined });
  const command = s.calls.call("box", "lane.observe", { key: "a" } as never);
  s.calls.onEvent("box", result(s.sent[0]!.body.cmdId as string, "verified", "ok", {}));
  expect((await command).state).toBe("verified");
  const query = s.calls.query("box", "q.panes", {});
  s.calls.onControl("box", qresult(s.controls[0]!.body.qid as string, true, "", { panes: [] }));
  expect(await query).toEqual({ panes: [] });
});

test("a low-level gate change settles the never-sent attempt and removes its waiter and timer", async () => {
  const refusal = new RunnerUnavailable("box", "disconnected", "no admitted connection for lane.start");
  const s = setup({ lowRefusal: refusal });
  await expect(s.calls.call("box", "lane.start", { key: "a" } as never)).rejects.toBe(refusal);
  expect(s.attempts).toEqual(["lane-start:a:1000"]);
  expect(s.settledAttempts).toEqual(s.attempts);
  expect(s.sent).toEqual([]);
  expect(s.calls.pending()).toBe(0);
  expect(s.t.timers.every((t) => !t.live)).toBe(true);
});

test("a failed attempt write rejects the call with no send, waiter or timer left to time out unhandled", async () => {
  const failure = new Error("disk write failed");
  const s = setup({ attemptFailure: failure });
  await expect(s.calls.call("box", "lane.start", { key: "a" } as never)).rejects.toBe(failure);
  expect(s.sent).toEqual([]);
  expect(s.calls.pending()).toBe(0);
  expect(s.t.timers).toEqual([]);
});

test("complete body preflight includes the exact cmdId and allocates nothing on overflow", async () => {
  const s = setup();
  const body = { key: "a", briefText: "" };
  const fixed = Buffer.byteLength(JSON.stringify({ ...body, cmdId: "c" }));
  const briefText = "x".repeat(786432 - fixed);
  const p = s.calls.call("box", "lane.start", { ...body, briefText } as never, { cmdId: "c" });
  s.calls.onEvent("box", result("c", "verified", "ok", {})); await p;
  const before = [s.attempts.length, s.sent.length, s.t.timers.length];
  await expect(s.calls.call("box", "lane.start", { ...body, briefText: briefText + "x" } as never, { cmdId: "c" })).rejects.toThrow("LANE_FILES_FRAME_TOO_LARGE");
  expect([s.attempts.length, s.sent.length, s.t.timers.length]).toEqual(before);
});
