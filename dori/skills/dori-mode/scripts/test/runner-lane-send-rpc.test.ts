import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { LaneCallResult } from "../src/lane-commands.ts";
import { laneSessionsFile } from "../src/lane-sessions.ts";
import type { Ran, RunOptions } from "../src/run.ts";
import { RESUME_TEXT } from "../src/runner/lane-control.ts";
import { laneSendRpc, RunnerLanes, type RunnerLanesDeps } from "../src/runner/lanes.ts";
import { runnerEffects } from "../src/runner/main.ts";
import { omoSendKey, sendMessageId } from "../src/runner/omo-send.ts";
import { sessionDirFor } from "../src/session-id.ts";
import type { OmoAnswer, OmoDismissal, OmoResponse } from "../src/runner/omo-watch.ts";
import { fakeClock } from "./fakes.ts";
import { hcAnswer, newHcWorld, sentTo } from "./runner-hc-world.ts";

const T0 = 1_800_000_000_000;
const SESSION = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const FILES = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, tree: { directories: [], files: [] }, references: [] };
const START = { cmdId: "c1", key: "lane-a", briefText: "# brief\n", done: "x", thread: "none", cwd: "/repo", agentProfile: "omo", mode: "ulw", model: "m1", sandbox: true, expectedLaneGen: 0, files: FILES };
/** Every character the pane path refuses or a shell would expand, and a newline. */
const TRICKY = "fix `make` it's \"done\" $HOME $(rm -rf x)\nsecond line";
const OK = JSON.stringify({ kind: "ok", delivery: { kind: "steered", turn_id: "5" }, effective_mode: "steer", delivery_id: "d1", thread: SESSION, deduplicated: false, message_seq: 1, endpoint_kind: "tui" });
const NOT_FOUND = JSON.stringify({ kind: "error", error: { code: "not_found", message: "No visible thread matches" } });

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/**
 * A started omo lane over a scripted hc, whose shell (pid 100) runs `omo --session <SESSION>`; `omo` answers each
 * `omo thread send` (argv and options recorded in `omo`).
 */
const setup = async (omo: (argv: readonly string[]) => Ran | Promise<Ran>, over: Partial<RunnerLanesDeps> = {}, command = ["omo"]) => {
  const runnerDir = join(mkdtempSync(join(tmpdir(), "runner-lane-send-rpc-")), "runner");
  dirs.push(join(runnerDir, ".."));
  mkdirSync(runnerDir, { mode: 0o700 });
  const world = newHcWorld();
  const calls: string[][] = [];
  const omoCalls: { argv: string[]; opts?: RunOptions }[] = [];
  let tokens = 0;
  const lanes = new RunnerLanes({
    runnerDir, clock: fakeClock(T0), token: () => `tok-${++tokens}`, realpath: (p: string) => p, sessionsDir: join(runnerDir, "sessions"),
    policy: { agents: { omo: [...command, "--model", "{model}", "{prompt}"] }, allowedRoots: ["/repo"], sandbox: "optional", jobs: "allow", sandboxCheck: ["lane-sandbox", "--check"] },
    publish: () => {},
    ...over,
    run: async (argv, opts) => {
      calls.push([...argv]);
      if (argv[0] === "hc" && argv[2] === "send" && argv[5] === "/goal resume") world.screen = "Goal active\n❯ \n";
      if (argv[0] === "lane-sandbox") return { code: 0, out: "DORI_LANE_FILES=1\n", err: "" };
      if (argv[0] === "ps" && argv[1] === "-A") return { code: 0, out: `  100     1 -zsh\n  200   100 omo --session ${SESSION} --model m1`, err: "" };
      if (argv[0] === "omo") { omoCalls.push({ argv: [...argv], ...(opts ? { opts } : {}) }); return omo(argv); }
      return hcAnswer(world, argv) ?? { code: 0, out: "", err: "" };
    },
  });
  await lanes.start(START);
  world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  world.screen = "❯ \n";
  return { lanes, calls, omoCalls, world };
};

test("a lane with an omo session gets the text over omo thread send, byte for byte, and nothing is typed", async () => {
  const t = await setup(() => ({ code: 0, out: OK, err: "" }));
  const typedBefore = sentTo(t.calls, "hc:t1").length;
  const sent = await t.lanes.send("lane-a", TRICKY, true, { messageId: "op:lane-a/lane-message/m1" });
  expect(sent).toEqual({ detail: "sent rpc steered", result: { delivery: "delivered" } });
  expect(t.omoCalls).toHaveLength(1);
  expect(t.omoCalls[0]?.argv).toEqual([
    "omo", "thread", "send", SESSION, TRICKY, "--mode", "auto", "--idempotency-key", omoSendKey("lane-a", TRICKY, "op:lane-a/lane-message/m1"), "--json",
  ]);
  expect(t.omoCalls[0]?.opts?.cwd).toBe("/repo");
  expect(sentTo(t.calls, "hc:t1").length).toBe(typedBefore);
});

test("after the lane's terminal switched sessions, the text goes to the one its agent of this launch opened last", async () => {
  const home = mkdtempSync(join(tmpdir(), "runner-lane-send-home-"));
  dirs.push(home);
  const file = laneSessionsFile("lane-a", home);
  mkdirSync(dirname(file), { recursive: true });
  const t = await setup(() => ({ code: 0, out: OK, err: "" }), { home });
  const opened = "0190a1b2-c3d4-7e5f-8a9b-000000000002";
  const cases = [
    { visits: [{ session: SESSION, at: T0 }], to: SESSION },
    { visits: [{ session: SESSION, at: T0 }, { session: opened, at: T0 + 5_000 }], to: opened },
    // Left by the lane's agent before this launch, or by one that ended.
    { visits: [{ session: opened, at: T0 - 5_000 }], to: SESSION },
    { visits: [{ session: opened, at: T0 + 5_000 }, { session: "", at: T0 + 6_000 }], to: SESSION },
  ];
  for (const { visits } of cases) {
    writeFileSync(file, visits.map((visit) => `${JSON.stringify(visit)}\n`).join(""));
    expect((await t.lanes.send("lane-a", "hello", true)).result).toEqual({ delivery: "delivered" });
  }
  expect(t.omoCalls.map(({ argv }) => argv[3])).toEqual(cases.map(({ to }) => to));
});

test("current omo delivery kinds are delivered without typing into the pane", async () => {
  for (const kind of ["new_turn", "steer", "follow_up"] as const) {
    const t = await setup(() => ({
      code: 0,
      out: JSON.stringify({ kind: "ok", delivery: { kind }, deduplicated: false }),
      err: "",
    }));
    const typedBefore = sentTo(t.calls, "hc:t1").length;

    const sent = await t.lanes.send("lane-a", "hello", true);

    expect(sent).toEqual({ detail: `sent rpc ${kind}`, result: { delivery: "delivered" } });
    expect(sentTo(t.calls, "hc:t1").length).toBe(typedBefore);
  }
});

test("a deduplicated answer still reads delivered", async () => {
  const t = await setup(() => ({ code: 0, out: JSON.stringify({ kind: "ok", deduplicated: true, outcome: { kind: "applied" } }), err: "" }));
  expect((await t.lanes.send("lane-a", "hello", true)).result).toEqual({ delivery: "delivered" });
});

test("a text omo keeps for a session nothing runs is not delivered, nor is its retry until omo applied it", async () => {
  const kept = { kind: "ok", delivery: { kind: "queued_offline", queue_position: 1 } };
  const answers = [
    { ...kept, deduplicated: false }, { ...kept, deduplicated: true, outcome: { kind: "pending" } },
    { ...kept, deduplicated: true, outcome: { kind: "applied" } },
  ];
  const t = await setup(() => ({ code: 0, out: JSON.stringify(answers.shift()), err: "" }));
  const send = async () => (await t.lanes.send("lane-a", "hello", true, { messageId: "m1" })).result;
  const refused = { delivery: "failed" as const, refusal: expect.stringContaining("omo delivery queued_offline") };
  expect([await send(), await send(), await send()]).toEqual([refused, refused, { delivery: "delivered" }]);
});

test("a text first tried on another session goes to the lane's session under a key of its own, the same on each retry", async () => {
  const key = omoSendKey("lane-a", "hello", "m1");
  const t = await setup((argv) => (argv.includes(key)
    ? { code: 1, out: JSON.stringify({ kind: "error", error: { code: "idempotency_conflict", message: "used" } }), err: "" }
    : { code: 0, out: OK, err: "" }));
  for (let i = 0; i < 2; i++) {
    expect((await t.lanes.send("lane-a", "hello", true, { messageId: "m1" })).result).toEqual({ delivery: "delivered" });
  }
  const keys = t.omoCalls.map(({ argv }) => argv[argv.indexOf("--idempotency-key") + 1]);
  expect(keys).toEqual([key, keys[1], key, keys[1]]);
  expect(keys[1]).not.toBe(key);
});

test("omo not finding the thread retries once across scopes, then refuses without typing", async () => {
  const t = await setup(() => ({ code: 1, out: NOT_FOUND, err: "" }));
  const sent = await t.lanes.send("lane-a", "hello", false, { mode: "guarded" });
  expect(sent.result).toMatchObject({ delivery: "failed", refusal: expect.stringContaining("RUNNER_LANE_RPC_ONLY lane-a not typed: rpc unavailable: omo not_found") });
  expect(sent.detail).toBe("refused rpc-only; rpc unavailable: omo not_found");
  expect(t.omoCalls.map((c) => c.argv.includes("--all-scope"))).toEqual([false, true]);
  expect(sentTo(t.calls, "hc:t1")).not.toContain("hello");
});

test("omo denying the thread's scope retries once across scopes and the text is delivered without typing", async () => {
  const denied = JSON.stringify({ kind: "error", error: { code: "scope_denied", message: `Thread ${SESSION} exists outside this workspace.` } });
  const taken = JSON.stringify({ kind: "ok", delivery: { kind: "new_turn" }, deduplicated: false });
  const t = await setup((argv) => ({ code: argv.includes("--all-scope") ? 0 : 1, out: argv.includes("--all-scope") ? taken : denied, err: "" }));
  const typedBefore = sentTo(t.calls, "hc:t1").length;
  const sent = await t.lanes.send("lane-a", "hello", true);
  expect(sent).toEqual({ detail: "sent rpc new_turn", result: { delivery: "delivered" } });
  expect(t.omoCalls.map((c) => c.argv.includes("--all-scope"))).toEqual([false, true]);
  expect(sentTo(t.calls, "hc:t1").length).toBe(typedBefore);
});

test("a failing or missing omo refuses guarded sends without typing", async () => {
  for (const [omo, reason] of [
    [() => ({ code: 1, out: JSON.stringify({ kind: "error", error: { code: "host_unavailable", message: "rpc.sock is missing" } }), err: "" }), "omo host_unavailable"],
    [() => ({ code: 1, out: JSON.stringify({ kind: "error", error: { code: "not_resumable", message: "closed" } }), err: "" }), "omo not_resumable"],
    [() => ({ code: 0, out: JSON.stringify({ kind: "ok", delivery: { kind: "conflict" }, deduplicated: false }), err: "" }), "omo delivery conflict"],
    [() => ({ code: 124, out: "", err: "timed out", timedOut: true }), "omo thread send timed out after 10000 ms"],
    [() => ({ code: 2, out: "", err: "host unavailable" }), "omo exit 2: host unavailable"],
    [() => ({ code: 127, out: "", err: "Executable not found in $PATH: \"omo\"" }), "omo exit 127"],
    [() => { throw new Error("spawn failed"); }, "omo not run: spawn failed"],
    [() => ({ code: 0, out: "not json", err: "" }), "omo answered no ok JSON"],
    [() => ({ code: 0, out: JSON.stringify({ kind: "ok", delivery: { kind: "hold" }, deduplicated: false }), err: "" }), "omo delivery hold"],
  ] as const) {
    const t = await setup(omo);
    const sent = await t.lanes.send("lane-a", "hello", false, { mode: "guarded" });
    expect(sent.result).toMatchObject({ delivery: "failed", refusal: expect.stringContaining(`RUNNER_LANE_RPC_ONLY lane-a not typed: rpc unavailable: ${reason}`) });
    expect(sent.detail).toStartWith(`refused rpc-only; rpc unavailable: ${reason}`);
    expect(sentTo(t.calls, "hc:t1")).not.toContain("hello");
  }
});

test("host_unavailable refuses verified delivery after one omo call", async () => {
  const t = await setup(() => ({ code: 1, out: JSON.stringify({ kind: "error", error: { code: "host_unavailable", message: "rpc.sock is missing" } }), err: "" }));
  const sent = await t.lanes.send("lane-a", "hello", true);
  expect(sent.result).toEqual({ delivery: "failed", refusal: "RUNNER_LANE_RPC_ONLY lane-a not typed: rpc unavailable: omo host_unavailable; check the lane's omo session and retry over RPC" });
  expect(t.omoCalls).toHaveLength(1);
  expect(t.omoCalls[0]?.opts?.timeoutMs).toBe(10_000);
  expect(sentTo(t.calls, "hc:t1")).not.toContain("hello");
});

test("a wrapped omo without a resolvable session never types", async () => {
  const t = await setup(() => ({ code: 0, out: OK, err: "" }), {}, ["/bin/lane-sandbox", "/bin/omo"]);
  t.world.panes = [{ pane_id: "hc:t1", shellPid: 999, agent: "omo", agent_status: "idle" }];
  const sent = await t.lanes.send("lane-a", "hello", true);
  expect(sent.result).toMatchObject({ delivery: "failed", refusal: expect.stringContaining("RUNNER_LANE_RPC_ONLY lane-a not typed: rpc unavailable: no omo session") });
  expect(t.omoCalls).toHaveLength(0);
  expect(sentTo(t.calls, "hc:t1")).not.toContain("hello");
});

test("on Windows, where no ps lists the pane's tree, the lane's session file written since launch carries the send", async () => {
  for (const [platform, writtenAt, session] of [
    ["win32", T0 + 1_000, SESSION], ["win32", T0 - 1_000, undefined], ["linux", T0 + 1_000, undefined],
  ] as const) {
    const steered: string[] = [];
    const steer: NonNullable<RunnerLanesDeps["steer"]> = async (id) => { steered.push(id); return { kind: "delivered", delivery: "steer", deduplicated: false }; };
    const t = await setup(() => ({ code: 0, out: OK, err: "" }), { platform, steer });
    // No process below the pane's shell, as on a Windows runner: ps finds no agent there.
    t.world.panes = [{ pane_id: "hc:t1", shellPid: 999, agent: "omo", agent_status: "idle" }];
    const dir = sessionDirFor(join(dirs.at(-1) ?? "", "runner", "sessions"), "/repo");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `2027-01-15T08-00-00-000Z_${SESSION}.jsonl`);
    writeFileSync(file, "{}\n");
    utimesSync(file, writtenAt / 1000, writtenAt / 1000);
    const sent = await t.lanes.send("lane-a", "hello", true);
    // omo refuses `omo thread` on Windows, so the session is steered through its endpoint instead.
    if (session) {
      expect(sent).toEqual({ detail: "sent rpc steer", result: { delivery: "delivered" } });
      expect(steered).toEqual([session]);
    } else {
      expect(sent.result).toMatchObject({ delivery: "failed", refusal: expect.stringContaining("rpc unavailable: no omo session") });
      expect(steered).toHaveLength(0);
    }
    expect(t.omoCalls).toHaveLength(0);
    expect(sentTo(t.calls, "hc:t1")).not.toContain("hello");
  }
});

/**
 * A Windows lane whose session is found by the session file written since launch (no process tree there), steering
 * through `steer`.
 */
const windows = async (steer: NonNullable<RunnerLanesDeps["steer"]>) => {
  const t = await setup(() => ({ code: 0, out: OK, err: "" }), { platform: "win32", steer });
  t.world.panes = [{ pane_id: "hc:t1", shellPid: 999, agent: "omo", agent_status: "idle" }];
  const dir = sessionDirFor(join(dirs.at(-1) ?? "", "runner", "sessions"), "/repo");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2027-01-15T08-00-00-000Z_${SESSION}.jsonl`);
  writeFileSync(file, "{}\n");
  utimesSync(file, (T0 + 1_000) / 1000, (T0 + 1_000) / 1000);
  return t;
};

test("on Windows the text goes through the omo endpoint steer under the message's key, and no omo command runs", async () => {
  const steered: { session: string; text: string; key: string }[] = [];
  const t = await windows(async (session, text, key) => {
    steered.push({ session, text, key });
    return { kind: "delivered", delivery: "steer", deduplicated: false };
  });
  const typedBefore = sentTo(t.calls, "hc:t1").length;
  const sent = await t.lanes.send("lane-a", TRICKY, true, { messageId: "op:lane-a/lane-message/m1" });
  expect(sent).toEqual({ detail: "sent rpc steer", result: { delivery: "delivered" } });
  expect(steered).toEqual([{ session: SESSION, text: TRICKY, key: omoSendKey("lane-a", TRICKY, "op:lane-a/lane-message/m1") }]);
  expect(t.omoCalls).toHaveLength(0);
  expect(sentTo(t.calls, "hc:t1").length).toBe(typedBefore);
});

test("on Windows an endpoint steer that is unavailable refuses the send, and nothing is typed", async () => {
  const t = await windows(async () => ({ kind: "unavailable", reason: "omo endpoint refused" }));
  const typedBefore = sentTo(t.calls, "hc:t1").length;
  const sent = await t.lanes.send("lane-a", "hello", true);
  const why = "rpc unavailable: omo endpoint refused";
  expect(sent).toEqual({
    detail: `refused rpc-only; ${why}`,
    result: { delivery: "failed", refusal: `RUNNER_LANE_RPC_ONLY lane-a not typed: ${why}; check the lane's omo session and retry over RPC` },
  });
  expect(t.omoCalls).toHaveLength(0);
  expect(sentTo(t.calls, "hc:t1").length).toBe(typedBefore);
});

test("off Windows the text still goes over omo thread send and the endpoint steer is never called", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    let steers = 0;
    const t = await setup(() => ({ code: 0, out: OK, err: "" }), { platform, steer: async () => { steers++; return { kind: "delivered", delivery: "steer", deduplicated: false }; } });
    expect(await t.lanes.send("lane-a", "hello", true)).toEqual({ detail: "sent rpc steered", result: { delivery: "delivered" } });
    expect(t.omoCalls).toHaveLength(1);
    expect(steers).toBe(0);
  }
});

test("a non-omo command still types messages and resume releases even under a profile named omo", async () => {
  const t = await setup(() => ({ code: 0, out: OK, err: "" }), {}, ["codex"]);
  expect((await t.lanes.send("lane-a", "hello", false, { mode: "guarded" })).result).toEqual({ delivery: "sent" });
  await t.lanes.resume("lane-a");
  expect(sentTo(t.calls, "hc:t1").slice(1)).toEqual(["hello", "/goal resume", RESUME_TEXT]);
  expect(t.omoCalls).toHaveLength(0);
});

test("resume types the goal command but releases an omo lane only over RPC, even on failure", async () => {
  for (const success of [true, false]) {
    const t = await setup((): Ran => {
      if (success) t.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "working" }];
      return { code: success ? 0 : 1, out: success ? OK : "", err: "" };
    });
    const resumed = await t.lanes.resume("lane-a", "resume-1");
    expect(resumed.result).toEqual({ goal: "confirmed", execution: success ? "running" : "held" });
    expect(t.omoCalls.map(({ argv }) => argv)).toEqual([
      ["omo", "thread", "send", SESSION, RESUME_TEXT, "--mode", "auto", "--idempotency-key", omoSendKey("lane-a", RESUME_TEXT, "resume-1"), "--json"],
    ]);
    expect(sentTo(t.calls, "hc:t1").slice(1)).toEqual(["/goal resume"]);
  }
});

test("the kill switch skips omo and types as before", async () => {
  expect(laneSendRpc({ DORI_LANE_SEND_RPC: "off" })).toBe(false);
  expect(laneSendRpc({})).toBe(true);
  const t = await setup(() => ({ code: 0, out: OK, err: "" }), { sendRpc: false });
  const sent = await t.lanes.send("lane-a", "hello", false, { mode: "guarded" });
  expect(sent).toEqual({ detail: "sent sent", result: { delivery: "sent" } });
  expect(t.omoCalls).toHaveLength(0);
  expect(t.calls.some((a) => a[0] === "ps" && a[1] === "-A")).toBe(false);
});

test("an omo lane's send goes over omo thread send, and one omo does not take is refused, never typed into the pane", async () => {
  const ok = await setup(() => ({ code: 0, out: OK, err: "" }));
  expect(await ok.lanes.send("lane-a", "hello", true)).toEqual({ detail: "sent rpc steered", result: { delivery: "delivered" } });
  for (const [omo, over, why] of [
    [() => ({ code: 1, out: JSON.stringify({ kind: "error", error: { code: "host_unavailable", message: "rpc.sock is missing" } }), err: "" }), {}, "rpc unavailable: omo host_unavailable"],
    [() => ({ code: 124, out: "", err: "timed out", timedOut: true }), {}, "rpc unavailable: omo thread send timed out after 10000 ms"],
  ] as const) {
    const t = await setup(omo, over);
    const typedBefore = sentTo(t.calls, "hc:t1").length;
    const sent = await t.lanes.send("lane-a", "hello", true);
    const next = "check the lane's omo session and retry over RPC";
    expect(sent).toEqual({ detail: `refused rpc-only; ${why}`, result: { delivery: "failed", refusal: `RUNNER_LANE_RPC_ONLY lane-a not typed: ${why}; ${next}` } });
    expect(sentTo(t.calls, "hc:t1").length).toBe(typedBefore);
  }
});

test("the runner ignores an older supervisor's rpcOnly on a lane.send", async () => {
  const seen: Record<string, unknown>[] = [];
  const lanes = { send: async (_k: string, _t: string, _v: boolean, opts: Record<string, unknown>) => { seen.push(opts); return { detail: "", result: { delivery: "delivered" } }; } };
  const effects = runnerEffects({ lanes: lanes as unknown as RunnerLanes, guard: { killLanes: async () => [] }, run: async () => ({ code: 0, out: "", err: "" }) });
  await effects!["lane.send"]!({ type: "lane.send", body: { cmdId: "c", key: "lane-a", text: "hi", verify: true, rpcOnly: true } } as never);
  expect(seen).toEqual([{ messageId: "c" }]);
});

const WHERE = { question: "Where?", options: ["East", "West"], truncated: false };
const ANSWER = { questions: ["Where?"], answers: { q1: { selected: ["West"] } } };

/**
 * A lane whose open question call `call-1` asks `questions`, with omo's answer to `respond` scripted, and `omo`
 * answering each `omo thread send`.
 */
const asking = async (questions: readonly (typeof WHERE)[], response: OmoResponse, omo: () => Ran = () => ({ code: 0, out: OK, err: "" })) => {
  const responses: { session: string; call: string; answer: OmoAnswer | OmoDismissal }[] = [];
  const logs: string[] = [];
  const t = await setup(omo, {
    respond: async (session, call, answer) => { responses.push({ session, call, answer }); return response; },
    log: (line) => { logs.push(line); },
  });
  const record = t.lanes.records()["lane-a"];
  if (!record) throw new Error("missing lane");
  t.lanes.sampleQuestions("lane-a", { id: SESSION, record, calls: new Map([["call-1", questions]]) });
  return { ...t, responses, logs };
};

test("an answer to the lane's open question call closes it in omo, with the text as the comment, and steers nothing", async () => {
  const t = await asking([WHERE], { ok: true });
  const sent = await t.lanes.send("lane-a", "[dori] Owner answered d1", true, { answer: ANSWER, messageId: "op:m1" });
  expect(sent).toEqual({ detail: "answered in omo", result: { delivery: "delivered" } });
  expect(t.responses).toEqual([{ session: SESSION, call: "call-1", answer: { answers: ANSWER.answers, comment: "[dori] Owner answered d1" } }]);
  expect(t.omoCalls).toHaveLength(0);
  expect(t.logs).toEqual(["LANE_QUESTION_ANSWERED lane-a call-1: closed in omo"]);
});

test("the owner's dismissal dismisses the lane's open question call in omo, and the text still follows it", async () => {
  for (const response of [{ ok: true } as const, { ok: false, reason: "unknown_request" } as const]) {
    const t = await asking([WHERE], response);
    const sent = await t.lanes.send("lane-a", "[LEAD] Your question d1 was cancelled.", true, { answer: { ...ANSWER, answers: {}, cancelled: true } });
    expect(sent).toEqual({ detail: "sent rpc steered", result: { delivery: "delivered" } });
    expect(t.responses).toEqual([{ session: SESSION, call: "call-1", answer: { cancelled: true } }]);
    expect(t.omoCalls).toHaveLength(1);
  }
});

test("an answer omo refuses, or one no open call asks, is steered as before", async () => {
  const refused = await asking([WHERE], { ok: false, reason: "unknown_request" });
  expect(await refused.lanes.send("lane-a", "answer", true, { answer: ANSWER })).toEqual({ detail: "sent rpc steered", result: { delivery: "delivered" } });
  expect([refused.responses.length, refused.omoCalls.length]).toEqual([1, 1]);
  expect(refused.logs).toEqual(["LANE_QUESTION_ANSWER_STEERED lane-a call-1: omo answer failed (unknown_request)"]);
  // Another question, or the same one in a call that asks more, is not the call the decision answers.
  for (const questions of [[{ ...WHERE, question: "Where now?" }], [WHERE, { ...WHERE, question: "When?" }]]) {
    const other = await asking(questions, { ok: true });
    expect((await other.lanes.send("lane-a", "answer", true, { answer: ANSWER })).detail).toBe("sent rpc steered");
    expect([other.responses.length, other.omoCalls.length]).toEqual([0, 1]);
    expect(other.logs).toEqual(["LANE_QUESTION_ANSWER_STEERED lane-a -: no open question call matches"]);
  }
});

// The real omo question dialog (test/ask-user.test.ts DIALOG), asking "Where?" with East and West.
const WHERE_DIALOG = readFileSync(join(import.meta.dir, "fixtures", "omo-ask-user-dialog.txt"), "utf8")
  .replace("QA442 which target should I deploy to?", "Where?").replace("1. staging", "1. East").replace("2. production", "2. West");
const HOST_UNAVAILABLE = (): Ran => ({ code: 1, out: JSON.stringify({ kind: "error", error: { code: "host_unavailable", message: "rpc.sock is missing" } }), err: "" });
const REFUSED_RPC = "RUNNER_LANE_RPC_ONLY lane-a not typed: rpc unavailable: omo host_unavailable; check the lane's omo session and retry over RPC";

/** A lane omo neither answers nor steers, whose screen shows `screen` until a key is pressed, then the idle editor. */
const unreachable = async (screen: string) => {
  const t = await asking([WHERE], { ok: false, reason: "unknown_request" }, HOST_UNAVAILABLE);
  const keys = () => t.calls.filter((a) => a[0] === "hc" && a[2] === "keys").map((a) => a.slice(4));
  Object.defineProperty(t.world, "screen", { get: () => keys().length ? "❯ \n" : screen });
  return { ...t, keys };
};

test("an answer omo neither closes nor steers is keyed into the same question on the lane's screen, and no text is typed", async () => {
  const t = await unreachable(WHERE_DIALOG);
  const sent = await t.lanes.send("lane-a", "[dori] Owner answered d1", true, { answer: ANSWER });
  expect(sent).toEqual({ detail: "answered on screen", result: { delivery: "delivered", answeredOnScreen: true } });
  expect(t.keys()).toEqual([["2"]]);
  expect(t.omoCalls).toHaveLength(0);
  expect(sentTo(t.calls, "hc:t1")).not.toContain("[dori] Owner answered d1");
  expect(t.logs).toContain("LANE_QUESTION_ANSWERED_ON_SCREEN lane-a: 1 question(s) keyed");
});

test("no prompt or another question on the lane's screen presses nothing and refuses as before", async () => {
  for (const screen of ["❯ \n", WHERE_DIALOG.replace("Where?", "Where now?")]) {
    const t = await unreachable(screen);
    const sent = await t.lanes.send("lane-a", "[dori] Owner answered d1", true, { answer: ANSWER });
    expect(sent).toEqual({ detail: "refused rpc-only; rpc unavailable: omo host_unavailable", result: { delivery: "failed", refusal: REFUSED_RPC } });
    expect(t.keys()).toEqual([]);
    expect(sentTo(t.calls, "hc:t1")).not.toContain("[dori] Owner answered d1");
  }
});

test("a screen read that comes back empty, as a timed-out hc read does, is read again before the answer is keyed", async () => {
  const t = await unreachable(WHERE_DIALOG);
  const reads = () => t.calls.filter((a) => a[0] === "hc" && a[2] === "read").length;
  const failing = reads() + 1;
  Object.defineProperty(t.world, "screen", { get: () => (t.keys().length ? "❯ \n" : reads() <= failing ? "" : WHERE_DIALOG) });
  const sent = await t.lanes.send("lane-a", "[dori] Owner answered d1", true, { answer: ANSWER });
  expect(sent).toEqual({ detail: "answered on screen", result: { delivery: "delivered", answeredOnScreen: true } });
  expect(t.keys()).toEqual([["2"]]);
});

test("a screen that never reads presses nothing, says so, and refuses as before", async () => {
  const t = await unreachable("");
  const sent = await t.lanes.send("lane-a", "[dori] Owner answered d1", true, { answer: ANSWER });
  expect(sent).toEqual({ detail: "refused rpc-only; rpc unavailable: omo host_unavailable", result: { delivery: "failed", refusal: REFUSED_RPC } });
  expect(t.keys()).toEqual([]);
  expect(t.logs).toContain("LANE_QUESTION_SCREEN_SKIPPED lane-a: the lane's screen could not be read");
});

test("an answer without a single label is never keyed, even when its question shows", async () => {
  for (const answers of [{}, { q1: { selected: ["East", "West"] } }] as OmoAnswer["answers"][]) {
    const t = await unreachable(WHERE_DIALOG);
    const sent = await t.lanes.send("lane-a", "[dori] Owner answered d1", true, { answer: { ...ANSWER, answers } });
    expect(sent.result).toEqual({ delivery: "failed", refusal: REFUSED_RPC });
    expect(t.keys()).toEqual([]);
    expect(t.logs).toContain("LANE_QUESTION_SCREEN_SKIPPED lane-a: the answer has no single label for question 1");
  }
});

test("the runner hands a lane.send's answer to its lanes as labels per question id", async () => {
  const seen: unknown[] = [];
  const lanes = { send: async (_k: string, _t: string, _v: boolean, opts: { answer?: unknown }) => { seen.push(opts.answer); return { detail: "", result: { delivery: "delivered" } }; } };
  const effects = runnerEffects({ lanes: lanes as unknown as RunnerLanes, guard: { killLanes: async () => [] }, run: async () => ({ code: 0, out: "", err: "" }) });
  const answer = { questions: ["Where?", "When?"], answers: [{ id: "q1", selected: ["West"] }, { id: "q2", selected: ["Now"] }] };
  await effects!["lane.send"]!({ type: "lane.send", body: { cmdId: "c", key: "lane-a", text: "hi", verify: true, answer } } as never);
  await effects!["lane.send"]!({ type: "lane.send", body: { cmdId: "c", key: "lane-a", text: "hi", verify: true } } as never);
  await effects!["lane.send"]!({ type: "lane.send", body: { cmdId: "c", key: "lane-a", text: "hi", verify: true, answer: { questions: ["Where?"], answers: [], cancelled: true } } } as never);
  expect(seen).toEqual([{ questions: ["Where?", "When?"], answers: { q1: { selected: ["West"] }, q2: { selected: ["Now"] } } }, undefined,
    { questions: ["Where?"], answers: {}, cancelled: true }]);
});

test("every attempt of one lane message carries the same idempotency key", async () => {
  expect(sendMessageId("op:lane-a/lane-message/m1:0")).toBe("op:lane-a/lane-message/m1");
  expect(sendMessageId("op:lane-a/lane-message/m1:3")).toBe("op:lane-a/lane-message/m1");
  expect(sendMessageId("lane-send-x")).toBe("lane-send-x");
  expect(omoSendKey("lane-a", "one", "m1")).toBe(omoSendKey("lane-a", "two", "m1"));
  expect(omoSendKey("lane-a", "one", "m1")).not.toBe(omoSendKey("lane-b", "one", "m1"));
  expect(omoSendKey("lane-a", "one")).toBe(omoSendKey("lane-a", "one"));
  expect(omoSendKey("lane-a", "one")).not.toBe(omoSendKey("lane-a", "two"));

  const seen: (string | undefined)[] = [];
  const lanes = { send: async (_k: string, _t: string, _v: boolean, opts: { messageId?: string }) => { seen.push(opts.messageId); return { detail: "", result: { delivery: "delivered" } }; } };
  const effects = runnerEffects({ lanes: lanes as unknown as RunnerLanes, guard: { killLanes: async () => [] }, run: async () => ({ code: 0, out: "", err: "" }) });
  for (const cmdId of ["op:lane-a/lane-message/m1:0", "op:lane-a/lane-message/m1:1"]) {
    await effects!["lane.send"]!({ type: "lane.send", body: { cmdId, key: "lane-a", text: "hi", verify: true } } as never);
  }
  expect(seen).toEqual(["op:lane-a/lane-message/m1", "op:lane-a/lane-message/m1"]);
});

test("a text sent as a command goes as a message only when the lane's omo runs none for it", async () => {
  const results: Record<string, LaneCallResult> = {
    "/goal": { kind: "reply", reply: { run: { outcome: "ran", output: "No goal" } } },
    "/late": { kind: "unanswered" }, "/lost": { kind: "lost" },
    "/other": { kind: "reply", reply: { text: true } }, "/old": { kind: "absent" },
  };
  const ids: string[] = [];
  const t = await setup(() => ({ code: 0, out: OK, err: "" }), {
    callLane: async (_deps, _key, id, call) => { ids.push(id); return results["run" in call ? call.run : ""]!; },
  });
  const send = async (text: string, command?: true) =>
    (await t.lanes.send("lane-a", text, true, { messageId: "m1", ...(command ? { command } : {}) })).result;
  expect(await send("/goal", true)).toEqual({ delivery: "delivered", command: { outcome: "ran", output: "No goal" } });
  expect(await send("/late", true)).toMatchObject({ delivery: "failed", refusal: expect.stringContaining("did not take the command") });
  expect(await send("/lost", true)).toEqual({ delivery: "unconfirmed" });
  expect(t.omoCalls).toEqual([]);
  expect(await send("/other", true)).toEqual({ delivery: "delivered" });
  expect(await send("/old", true)).toEqual({ delivery: "delivered" });
  expect(await send("/goal")).toEqual({ delivery: "delivered" });
  expect(t.omoCalls).toHaveLength(3);
  expect(ids).toHaveLength(5);
  expect(new Set(ids).size).toBe(1);
});
