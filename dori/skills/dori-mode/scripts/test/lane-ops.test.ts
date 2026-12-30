import { describe, expect, test } from "bun:test";

import { LaneOpsError, laneOps, type LaneOps, type LaneRef, machineRunner, runnerOf } from "../src/lane-ops.ts";
import { type CallOptions, type CallResult, type RunnerCall, RunnerUnavailable } from "../src/runner/call.ts";
import type { JsonValue } from "../src/runner/protocol.ts";
import { LOCAL_RUNNER } from "../src/runner/serve.ts";
import { fakeLaneOps, newWorld, sent, WT } from "./fakes.ts";
import {
  LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX, LANE_CONVERSATION_TITLE_MAX, LANE_STATUS_NAMES_MAX, LANE_STATUS_TEXT_MAX,
} from "../../../../../src/lib/lane-conversation.ts";

type Invocation =
  | { readonly fn: "call"; readonly label: string; readonly type: string; readonly body: unknown; readonly opts?: CallOptions }
  | { readonly fn: "query"; readonly label: string; readonly type: string; readonly body: unknown };

/** A RunnerCall that records every invocation and answers from a script keyed by type. */
const recording = (answers: {
  readonly calls?: Record<string, () => CallResult<unknown>>;
  readonly queries?: Record<string, () => unknown>;
  readonly connected?: (label: string) => boolean;
  readonly conversation?: (label: string) => boolean;
  readonly stream?: (label: string) => boolean;
  readonly older?: (label: string) => boolean;
  readonly promptAnswer?: (label: string) => boolean;
  readonly dir?: (label: string) => boolean;
  readonly commands?: (label: string) => boolean;
  readonly toolOutput?: (label: string) => boolean;
} = {}): RunnerCall & { readonly seen: Invocation[] } => {
  const seen: Invocation[] = [];
  return {
    seen,
    call: async (label, type, body, opts) => {
      seen.push({ fn: "call", label, type, body, ...(opts ? { opts } : {}) });
      const answer = answers.calls?.[type];
      if (!answer) throw new Error(`no scripted answer for ${type}`);
      return answer() as never;
    },
    query: async (label, type, body) => {
      seen.push({ fn: "query", label, type, body });
      const answer = answers.queries?.[type];
      if (!answer) throw new Error(`no scripted answer for ${type}`);
      return answer() as never;
    },
    connected: (label) => answers.connected?.(label) ?? true,
    laneConversationSupported: (label) => answers.conversation?.(label) ?? true,
    laneConversationStreamSupported: (label) => answers.stream?.(label) ?? false,
    laneConversationOlderSupported: (label) => answers.older?.(label) ?? false,
    lanePromptAnswerSupported: (label) => answers.promptAnswer?.(label) ?? true,
    laneToolOutputSupported: (label) => answers.toolOutput?.(label) ?? true,
    laneDirSupported: (label) => answers.dir?.(label) ?? true,
    laneCommandsSupported: (label) => answers.commands?.(label) ?? true,
  };
};

const verified = (result: JsonValue | Record<string, unknown>) => (): CallResult<unknown> => ({ cmdId: "c1", state: "verified", detail: "ok", result });
const failed = (detail: string) => (): CallResult<unknown> => ({ cmdId: "c1", state: "failed", detail });
const ambiguous = (detail: string) => (): CallResult<unknown> => ({ cmdId: "c1", state: "ambiguous", detail });
const down = (label: string, why: "disconnected" | "timeout" | "outdated" = "disconnected") => (): never => {
  throw new RunnerUnavailable(label, why, "no admitted connection");
};

const local: LaneRef = { key: "demo", pane: "w1:p1", tab: "w1:t1", cwd: "/repo/demo", mode: "ulw", model: "m" };
const remote: LaneRef = { key: "far", machine: "box", runner: "box", pane: "w9:p2", tab: "w9:t2", remoteCwd: "/srv/far", mode: "ulw", model: "m" };
const PANE = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent_status: "working" };
const INSPECTION = { status: "working", cwd: "/repo/demo", cwdExists: true };
const OBSERVATION = { os: "linux", sampledAt: 5, sample: { load1: 0.1, memFreePct: 50, diskFreeGb: 10, swapFreeGb: 0, swapTotalGb: 0, panes: 1 }, panes: [PANE],
  accounts: [{
    id: "anthropic-subscription", name: "Anthropic Subscription", authType: "oauth", configured: true, source: "stored", envName: null, accounts: 1,
    blocked: null, needsSignIn: ["work"],
    signedIn: [{ name: "work", displayName: null, email: "ana@example.com", plan: "max", state: "needs-sign-in", environment: false }],
    canAdd: true,
  }] };
const TOOL_JOB = {
  state: "running", log: "$ omo --mode rpc (sign in anthropic-subscription)\n", signIn: { url: "https://claude.com/cai/oauth/authorize", ask: "Paste the code", options: null, secret: false },
  exitCode: null, version: null,
};

const WEB_TERMINAL = { gen: 1, pane: "hc:t1", terminalId: "hc:t1@0" };
const DAG = {
  at: 5,
  runs: [{
    runId: "dag_1", name: "probe", status: "running", createdAt: "2026-12-08T01:06:13.112Z", updatedAt: "2026-12-08T01:06:20.000Z",
    counts: { total: 2, running: 1, pending: 1 },
    nodes: [{ id: "a", state: "running", dependsOn: [], attempt: 1 }, { id: "b", state: "pending", dependsOn: ["a"], attempt: 0 }],
    waves: [["a"], ["b"]],
  }],
};

const COMMANDS = [{ name: "goal", description: "Set the goal" }, { name: "todo" }];
const DIR = { entries: [{ name: "src", dir: true as const }, { name: "README.md" }], more: false };
const CONVERSATION = {
  entries: [
    { kind: "user", id: "0123456789abcdef", text: "fix it" },
    { kind: "assistant", id: "1123456789abcdef", text: "on it", truncated: true },
    { kind: "tool", id: "2123456789abcdef", name: "bash", output: null },
  ],
  more: true, state: "running",
};

const OMO_VIEW = {
  where: "/home/u/.omo/omo.jsonc", present: true, error: null, models: ["a/b"], modelsError: null,
  categories: [{ category: "quick", model: "a/b", reasoning: "high", extraModels: 0, builtIn: true }],
};

const clock = () => { const c = { at: 1_000_000, now: () => c.at }; return c; };

/** Runs one facade method against a recording RunnerCall answering every type. */
const ALL = {
  calls: {
    "lane.start": verified({ pane: "w1:p1", tab: "w1:t1", startup: { verdict: "ok", detail: "" } }),
    "lane.adopt": verified({ pane: "w1:p1", tab: "w1:t1", tokenFile: "/t" }),
    "lane.close": verified({ closed: "tab", gone: true }),
    "lane.pause": verified({ goal: "confirmed", working: false, stopped: true }),
    "lane.resume": verified({ goal: "confirmed" }),
    "lane.recover": verified({ pane: "w1:p3", tab: "w1:t3", relaunched: true, resumed: true }),
    "lane.send": verified({ delivery: "delivered" }),
    "lane.notify": verified({}),
    "lane.attach": verified({ dir: "/r/briefs/far.files/a0001" }),
    "lane.git": verified({ code: 0, out: "removed", err: "" }),
    "job.run": verified({ exitCode: 1, timedOut: false, output: "", err: "registry unavailable" }),
    "lane.observe": verified({ status: "idle" }),
    "guard.kill": verified({ killed: [{ pid: 42, lane: "demo", comm: "node", rssKb: 100 }] }),
    "tool.job": verified({ command: "omo update" }),
    "tool.answer": verified({}),
    "lane.answer": verified({ outcome: "stale", detail: "the lane's screen shows another prompt" }),
    "tool.cancel": verified({}),
    "runner.upgrade": verified({ received: 6, installed: true }),
    "omo.config.set": verified(OMO_VIEW),
  },
  queries: {
    "q.panes": () => ({ panes: [PANE] }),
    "q.screen": () => ({ text: "screen text" }),
    "q.process": () => ({ info: { shell_pid: 7 } }),
    "q.stat": () => ({ exists: [true, false] }),
    "q.lane.inspect": () => INSPECTION,
    "q.machine.observe": () => OBSERVATION,
    "q.lane.files": () => ({}),
    "q.lane.outputs": () => ({ list: { files: [{ path: "plan.md", bytes: 4 }], more: false } }),
    "q.lane.dag": () => ({ dag: DAG }),
    "q.lane.conversation": () => CONVERSATION,
    "q.lane.sessions": () => ({ sessions: [{ session: "01a2532f", at: 5 }] }),
    "q.lane.tool-output": () => ({ output: "built" }),
    "q.lane.dir": () => DIR,
    "q.lane.commands": () => ({ commands: COMMANDS }), "q.lane.command-run": () => ({ run: { outcome: "running" } }),
    "q.tool.job": () => TOOL_JOB,
    "q.omo.config": () => OMO_VIEW,
    "q.lane.web-terminal": () => WEB_TERMINAL,
  },
};

test("review start selects the review profile ahead of the ordinary sandbox profile", async () => {
  const call = recording(ALL);
  await laneOps(call, clock()).start({
    key: "review-1", briefText: "Review", done: "closed a/b#1", thread: "none", sandbox: true, review: true,
    mode: "ulw", model: "m", keywords: "ulw",
  });
  expect(call.seen[0]).toMatchObject({ fn: "call", type: "lane.start", body: { agentProfile: "review", sandbox: true } });
});

describe("laneOps: one runner call per method", () => {
  const cases: readonly [keyof LaneOps, (ops: LaneOps) => Promise<unknown>, Invocation, unknown][] = [
    ["panes", (o) => o.panes("box"), { fn: "query", label: "box", type: "q.panes", body: {} }, [PANE]],
    ["screen", (o) => o.screen({ pane: "w1:p1" }), { fn: "query", label: LOCAL_RUNNER, type: "q.screen", body: { pane: "w1:p1", lines: 0, source: "visible" } }, "screen text"],
    ["screen", (o) => o.screen({ machine: "box", pane: "w9:p2" }, 200), { fn: "query", label: "box", type: "q.screen", body: { pane: "w9:p2", lines: 200, source: "recent" } }, "screen text"],
    ["styledScreen", (o) => o.styledScreen({ machine: "box", pane: "w9:p2" }, 40), { fn: "query", label: "box", type: "q.screen", body: { pane: "w9:p2", lines: 40, source: "styled" } }, { text: "screen text" }],
    ["processInfo", (o) => o.processInfo({ pane: "w1:p1" }), { fn: "query", label: LOCAL_RUNNER, type: "q.process", body: { pane: "w1:p1" } },
      { code: 0, out: JSON.stringify({ result: { process_info: { shell_pid: 7 } } }), err: "" }],
    ["status", (o) => o.status({ pane: "w1:p1" }), { fn: "query", label: LOCAL_RUNNER, type: "q.panes", body: {} }, { status: "working" }],
    ["exists", (o) => o.exists("box", ["/a", "/b"]), { fn: "query", label: "box", type: "q.stat", body: { paths: ["/a", "/b"] } }, [true, false]],
    ["worktreeJob", (o) => o.worktreeJob(remote)(["setup"], { cwd: "/wt/far", timeoutMs: 900000 }),
      { fn: "call", label: "box", type: "job.run", body: { opKey: "worktree-install:far", name: "worktree-install", command: ["setup"], cwd: "/wt/far", timeoutSec: 900, heavy: false }, opts: { timeoutMs: 930000 } },
      { code: 1, out: "", err: "registry unavailable" }],
    ["inspect", (o) => o.inspect(local, { git: true, roots: ["/repo"], branches: ["b1"], session: true, sessionsDir: "/s" }),
      { fn: "query", label: LOCAL_RUNNER, type: "q.lane.inspect", body: { key: "demo", cwd: "/repo/demo", git: true, roots: ["/repo"], branches: ["b1"], session: true, sessionsDir: "/s" } }, INSPECTION],
    ["observeMachine", (o) => o.observeMachine("box"), { fn: "query", label: "box", type: "q.machine.observe", body: {} }, OBSERVATION],
    ["outputs", (o) => o.outputs(remote), { fn: "query", label: "box", type: "q.lane.outputs", body: { key: "far" } }, { files: [{ path: "plan.md", bytes: 4 }], more: false }],
    ["files", (o) => o.files(remote), { fn: "query", label: "box", type: "q.lane.files", body: { key: "far" } }, undefined],
    ["dag", (o) => o.dag(remote), { fn: "query", label: "box", type: "q.lane.dag", body: { key: "far" } }, DAG],
    ["conversation", (o) => o.conversation(remote), { fn: "query", label: "box", type: "q.lane.conversation", body: {
      key: "far", sessionId: true, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true,
    } }, CONVERSATION],
    ["sessions", (o) => o.sessions(remote), { fn: "query", label: "box", type: "q.lane.sessions", body: { key: "far" } }, [{ session: "01a2532f", at: 5 }]],
    ["toolOutput", (o) => o.toolOutput(remote, "0123456789abcdef", 7),
      { fn: "query", label: "box", type: "q.lane.tool-output", body: { key: "far", entry: "0123456789abcdef", line: 7 } }, { output: "built" }],
    ["dir", (o) => o.dir(remote, "src"), { fn: "query", label: "box", type: "q.lane.dir", body: { key: "far", path: "src" } }, DIR],
    ["commands", (o) => o.commands(remote), { fn: "query", label: "box", type: "q.lane.commands", body: { key: "far" } }, COMMANDS],
    ["commandRun", (o) => o.commandRun(remote, "op:m1"), { fn: "query", label: "box", type: "q.lane.command-run", body: { key: "far", messageId: "op:m1" } }, { outcome: "running" }],
    ["send", (o) => o.send(remote, "hi", { mode: "guarded", refuseWhileAsking: true, inputCheck: false, cmdId: "op:9" }),
      { fn: "call", label: "box", type: "lane.send", body: { key: "far", text: "hi", verify: false, mode: "guarded", refuseWhileAsking: true }, opts: { cmdId: "op:9" } }, "delivered"],
    ["answer", (o) => o.answer(remote, { question: "k1", option: 1 }), { fn: "call", label: "box", type: "lane.answer", body: { key: "far", question: "k1", option: 1 } },
      { outcome: "stale", detail: "the lane's screen shows another prompt" }],
    ["answer", (o) => o.answer(local, { text: "own words" }), { fn: "call", label: LOCAL_RUNNER, type: "lane.answer", body: { key: "demo", text: "own words" } },
      { outcome: "stale", detail: "the lane's screen shows another prompt" }],
    ["pause", (o) => o.pause(local, "stop"), { fn: "call", label: LOCAL_RUNNER, type: "lane.pause", body: { key: "demo", step: "stop" } },
      { goal: "confirmed", working: false, stopped: true }],
    ["resume", (o) => o.resume(remote), { fn: "call", label: "box", type: "lane.resume", body: { key: "far" } }, { goal: "confirmed" }],
    ["start", (o) => o.start({
      key: "demo", machine: "box", briefText: "B", done: "merged a/b#1", thread: "t", cwd: "/srv/demo", sandbox: true, mode: "ulw", model: "m",
      keywords: "ulw", session: "s1", heavySlots: 2, heavyMaxLoad: 4, cmdId: "lane-start:demo:1",
    }), {
      fn: "call", label: "box", type: "lane.start", body: {
        key: "demo", briefText: "B", done: "merged a/b#1", thread: "t", cwd: "/srv/demo", agentProfile: "sandboxed", mode: "ulw", model: "m",
        sandbox: true, expectedLaneGen: 0, keywords: "ulw", session: "s1", heavySlots: 2, heavyMaxLoad: 4,
      }, opts: { cmdId: "lane-start:demo:1" },
    }, { pane: "w1:p1", tab: "w1:t1", startup: { verdict: "ok", detail: "" } }],
    ["adopt", (o) => o.adopt({ key: "demo", pane: "w1:p1", cwd: "/repo/demo", mode: "ulw", model: "m" }),
      { fn: "call", label: LOCAL_RUNNER, type: "lane.adopt", body: { key: "demo", pane: "w1:p1", mode: "ulw", model: "m", cwd: "/repo/demo" } },
      { pane: "w1:p1", tab: "w1:t1", tokenFile: "/t" }],
    ["recover", (o) => o.recover(local, { session: "s2" }), { fn: "call", label: LOCAL_RUNNER, type: "lane.recover", body: { key: "demo", session: "s2" }, opts: { cmdId: "recover:demo:1000000" } },
      { pane: "w1:p3", tab: "w1:t3", relaunched: true, resumed: true }],
    ["close", (o) => o.close(remote, { cmdId: "op:3" }), { fn: "call", label: "box", type: "lane.close", body: { key: "far", worktreeChecks: false }, opts: { cmdId: "op:3" } },
      { closed: "tab", gone: true }],
    ["git", (o) => o.git(local, { op: "worktree-remove", root: "/repo", path: WT }, { cmdId: "op:4" }),
      { fn: "call", label: LOCAL_RUNNER, type: "lane.git", body: { key: "demo", op: "worktree-remove", root: "/repo", path: WT }, opts: { cmdId: "op:4" } },
      { code: 0, out: "removed", err: "" }],
    ["notify", (o) => o.notify(local, { status: "not-done", objection: { at: "t", reasons: ["r1"] } }),
      { fn: "call", label: LOCAL_RUNNER, type: "lane.notify", body: { key: "demo", status: "not-done", objection: { at: "t", reasons: ["r1"] } } }, undefined],
    ["attach", (o) => o.attach(remote, { directories: [], files: [] }), { fn: "call", label: "box", type: "lane.attach", body: { key: "far", tree: { directories: [], files: [] } } },
      { dir: "/r/briefs/far.files/a0001" }],
    ["kill", (o) => o.kill(undefined, ["demo"]), { fn: "call", label: LOCAL_RUNNER, type: "guard.kill", body: { keys: ["demo"] } },
      [{ pid: 42, lane: "demo", comm: "node", rssKb: 100 }]],
    ["observe", (o) => o.observe(remote), { fn: "call", label: "box", type: "lane.observe", body: { key: "far" } }, "idle"],
    // A runner that records no turn answers none.
    ["turn", (o) => o.turn(remote), { fn: "call", label: "box", type: "lane.observe", body: { key: "far" } }, undefined],
    ["toolJob", (o) => o.toolJob("box", { job: "job-1", tool: "omo", kind: "install" }),
      { fn: "call", label: "box", type: "tool.job", body: { job: "job-1", tool: "omo", kind: "install" } }, { command: "omo update" }],
    ["toolJobState", (o) => o.toolJobState("box", "job-1"), { fn: "query", label: "box", type: "q.tool.job", body: { job: "job-1" } }, TOOL_JOB],
    ["webTerminal", (o) => o.webTerminal({ key: "lane-a", runner: "box" }), { fn: "query", label: "box", type: "q.lane.web-terminal", body: { key: "lane-a" } }, WEB_TERMINAL],
    ["toolAnswer", (o) => o.toolAnswer("box", "job-1", "code"), { fn: "call", label: "box", type: "tool.answer", body: { job: "job-1", value: "code" } }, undefined],
    ["toolCancel", (o) => o.toolCancel("box", "job-1"), { fn: "call", label: "box", type: "tool.cancel", body: { job: "job-1" } }, undefined],
    ["omoConfig", (o) => o.omoConfig("box"), { fn: "query", label: "box", type: "q.omo.config", body: {} }, OMO_VIEW],
    ["omoConfigSet", (o) => o.omoConfigSet("box", { category: "quick", model: "a/b", reasoning: "high" }),
      { fn: "call", label: "box", type: "omo.config.set", body: { category: "quick", model: "a/b", reasoning: "high" } }, OMO_VIEW],
    ["runnerUpgrade", (o) => o.runnerUpgrade("box", { sha256: "a".repeat(64), offset: 0, total: 6, data: "YnVuZGxl" }),
      { fn: "call", label: "box", type: "runner.upgrade", body: { sha256: "a".repeat(64), offset: 0, total: 6, data: "YnVuZGxl" } }, { received: 6, installed: true }],
  ];

  for (const [name, run, expected, value] of cases) {
    test(`${name} → ${expected.type} on ${expected.label}`, async () => {
      const call = recording(ALL);
      expect(await run(laneOps(call, clock()))).toEqual(value as never);
      expect(call.seen).toEqual([expected]);
    });
  }

  test("git forwards fetch-branch and worktree-add bodies", async () => {
    const call = recording({ calls: { "lane.git": verified({ code: 0, out: "", err: "" }) } });
    const ops = laneOps(call, clock());
    await ops.git(local, { op: "fetch-branch", root: "/repo", remote: "origin", branch: "feat" });
    await ops.git(local, { op: "worktree-add", root: "/repo", path: "/wt/k", ref: "refs/remotes/origin/feat" });
    expect(call.seen.map((s) => s.body)).toEqual([
      { key: "demo", op: "fetch-branch", root: "/repo", remote: "origin", branch: "feat" },
      { key: "demo", op: "worktree-add", root: "/repo", path: "/wt/k", ref: "refs/remotes/origin/feat" },
    ]);
  });

  test("git forwards a branch delete's sha; inspect forwards process", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const call = recording(ALL);
    const ops = laneOps(call, clock());
    await ops.git(local, { op: "branch-delete", root: "/repo", branch: "demo-fix", sha });
    await ops.git(remote, { op: "remote-branch-delete", root: "/srv", branch: "far-fix", remote: "origin", sha }, { cmdId: "op:5" });
    await ops.git(local, { op: "branch-delete", root: "/repo", branch: "demo-fix" });
    await ops.inspect(local, { process: true });
    await ops.inspect(local, {});
    expect(call.seen).toEqual([
      { fn: "call", label: LOCAL_RUNNER, type: "lane.git", body: { key: "demo", op: "branch-delete", root: "/repo", branch: "demo-fix", sha } },
      { fn: "call", label: "box", type: "lane.git", body: { key: "far", op: "remote-branch-delete", root: "/srv", branch: "far-fix", remote: "origin", sha }, opts: { cmdId: "op:5" } },
      { fn: "call", label: LOCAL_RUNNER, type: "lane.git", body: { key: "demo", op: "branch-delete", root: "/repo", branch: "demo-fix" } },
      { fn: "query", label: LOCAL_RUNNER, type: "q.lane.inspect", body: { key: "demo", cwd: "/repo/demo", process: true } },
      { fn: "query", label: LOCAL_RUNNER, type: "q.lane.inspect", body: { key: "demo", cwd: "/repo/demo" } },
    ]);
  });

  test("every LaneOps method is covered", () => {
    const covered = new Set([...cases.map(([n]) => n), "output", "connected", "laneAnswerSupported", "sessionForkSupported"]);
    expect(Object.keys(laneOps(recording(), clock())).filter((k) => !covered.has(k as keyof LaneOps))).toEqual([]);
  });

  test("answer sends nothing to a runner that does not announce lane-prompt-answer-v1, or is not connected", async () => {
    const outdated = recording({ ...ALL, promptAnswer: () => false });
    await expect(laneOps(outdated, clock()).answer(remote, { option: 0 })).rejects.toMatchObject({ code: "RUNNER_OUTDATED", label: "box" });
    const away = recording({ ...ALL, promptAnswer: () => false, connected: () => false });
    await expect(laneOps(away, clock()).answer(remote, { option: 0 })).rejects.toMatchObject({ code: "RUNNER_UNAVAILABLE", label: "box" });
    expect([...outdated.seen, ...away.seen]).toEqual([]);
  });

  test("connected asks about the machine's runner; a call that cannot tell answers false", async () => {
    const asked: string[] = [];
    const ops = laneOps(recording({ connected: (l) => { asked.push(l); if (l === "gone") throw new Error("relay down"); return l === "box"; } }), clock());
    expect([await ops.connected("box"), await ops.connected(), await ops.connected("gone")]).toEqual([true, false, false]);
    expect(asked).toEqual(["box", LOCAL_RUNNER, "gone"]);
  });

  test("laneAnswerSupported asks the machine's runner live; a call without that view or a failing one answers false", async () => {
    const asked: string[] = [];
    const live = { ...recording(), laneAnswerSupported: async (l: string) => { asked.push(l); if (l === "gone") throw new Error("relay down"); return l === "box"; } };
    const ops = laneOps(live, clock());
    expect([await ops.laneAnswerSupported("box"), await ops.laneAnswerSupported(), await ops.laneAnswerSupported("gone")]).toEqual([true, false, false]);
    expect(asked).toEqual(["box", LOCAL_RUNNER, "gone"]);
    expect(await laneOps(recording(), clock()).laneAnswerSupported("box")).toBe(false);
  });

  test("sessionForkSupported asks the machine's runner live; a call without that view or a failing one answers false", async () => {
    const asked: string[] = [];
    const live = { ...recording(), laneSessionForkSupported: async (l: string) => { asked.push(l); if (l === "gone") throw new Error("relay down"); return l === "box"; } };
    const ops = laneOps(live, clock());
    expect([await ops.sessionForkSupported("box"), await ops.sessionForkSupported(), await ops.sessionForkSupported("gone")]).toEqual([true, false, false]);
    expect(asked).toEqual(["box", LOCAL_RUNNER, "gone"]);
    expect(await laneOps(recording(), clock()).sessionForkSupported("box")).toBe(false);
  });
});

describe("laneOps routing", () => {
  test("start and recover explicitly forward fresh file pairs while files queries the owning runner", async () => {
    const call = recording(ALL), ops = laneOps(call, clock());
    const files = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: true }, tree: { directories: [], files: [] }, references: [] };
    await ops.start({ key: "k", briefText: "body", files, done: "d", thread: "none", cwd: "/repo", sandbox: true, mode: "ulw", model: "m", keywords: "ulw", cmdId: "start" });
    await ops.recover(remote, { briefText: "fresh", files, cmdId: "recover" });
    // A conversation lane's start and recover carry the mode; every other body stays as it was.
    await ops.start({ key: "k", briefText: "body", files, done: "d", thread: "none", cwd: "/repo", sandbox: true, mode: "ulw", model: "m", keywords: "ulw", cmdId: "talk", conversation: "c" });
    await ops.recover(remote, { briefText: "fresh", files, cmdId: "talk-recover", conversation: "c" });
    expect(call.seen.map((s) => [s.label, s.type, s.body, "opts" in s ? s.opts : undefined])).toEqual([
      ["local", "lane.start", { key: "k", briefText: "body", files, done: "d", thread: "none", cwd: "/repo", agentProfile: "sandboxed", mode: "ulw", model: "m", sandbox: true, expectedLaneGen: 0, keywords: "ulw" }, { cmdId: "start" }],
      ["box", "lane.recover", { key: "far", briefText: "fresh", files }, { cmdId: "recover" }],
      ["local", "lane.start", { key: "k", briefText: "body", files, done: "d", thread: "none", cwd: "/repo", agentProfile: "sandboxed", mode: "ulw", model: "m", sandbox: true, expectedLaneGen: 0, keywords: "ulw", conversation: "c" }, { cmdId: "talk" }],
      ["box", "lane.recover", { key: "far", briefText: "fresh", files, conversation: "c" }, { cmdId: "talk-recover" }],
    ]);
  });

  test("files rejects unknown query fields and malformed nested manifests", async () => {
    for (const value of [{ files: null }, { extra: true }, { files: { run: {}, tree: {} } }]) {
      const call = recording({ queries: { "q.lane.files": () => value } });
      await expect(laneOps(call, clock()).files(remote)).rejects.toThrow("malformed q.result q.lane.files");
    }
  });

  test("output asks for one file of the folder, and rejects another file or bytes that do not match their hash", async () => {
    const file = { path: "plan.md", bytes: 4, sha256: new Bun.CryptoHasher("sha256").update("plan").digest("hex"), base64: Buffer.from("plan").toString("base64") };
    const call = recording({ queries: { "q.lane.outputs": () => ({ file }) } });
    expect(await laneOps(call, clock()).output(remote, "plan.md")).toEqual(file);
    expect(call.seen).toEqual([{ fn: "query", label: "box", type: "q.lane.outputs", body: { key: "far", path: "plan.md" } }]);
    await expect(laneOps(call, clock()).output(remote, "other.md")).rejects.toThrow("malformed q.result q.lane.outputs");
    const altered = recording({ queries: { "q.lane.outputs": () => ({ file: { ...file, base64: Buffer.from("nalp").toString("base64") } }) } });
    await expect(laneOps(altered, clock()).output(remote, "plan.md")).rejects.toThrow("malformed q.result q.lane.outputs");
  });

  test("dag reads none from a lane without one or a runner too old for the query, and rejects a malformed dag", async () => {
    expect(await laneOps(recording({ queries: { "q.lane.dag": () => ({}) } }), clock()).dag(remote)).toBeUndefined();
    expect(await laneOps(recording({ queries: { "q.lane.dag": down("box", "outdated") } }), clock()).dag(remote)).toBeUndefined();
    await expect(laneOps(recording({ queries: { "q.lane.dag": down("box") } }), clock()).dag(remote)).rejects.toThrow("RUNNER_UNAVAILABLE");
    for (const value of [{ dag: null }, { extra: true }, { dag: { at: 5, runs: [{ runId: "r" }] } }]) {
      const call = recording({ queries: { "q.lane.dag": () => value } });
      await expect(laneOps(call, clock()).dag(remote)).rejects.toThrow("malformed q.result q.lane.dag");
    }
  });

  test("dir is refused unsupported without the runner's feature, and rejects a malformed answer", async () => {
    const unsupported = recording({ queries: { "q.lane.dir": () => DIR }, dir: () => false });
    await expect(laneOps(unsupported, clock()).dir(remote, "")).rejects.toThrow(/^RUNNER_DIR_UNSUPPORTED runner=box the runner does not announce/);
    expect(unsupported.seen).toEqual([]);
    const gone = recording({ connected: () => false, dir: () => false });
    await expect(laneOps(gone, clock()).dir(remote, "")).rejects.toThrow("RUNNER_DIR_UNSUPPORTED runner=box the runner is not connected");
    const raced = recording({ queries: { "q.lane.dir": down("box", "outdated") } });
    await expect(laneOps(raced, clock()).dir(remote, "")).rejects.toThrow("RUNNER_DIR_UNSUPPORTED");
    for (const value of [{ entries: [{ name: "a", dir: false }], more: false }, { entries: [], more: false, extra: 1 }, { entries: [] }]) {
      const call = recording({ queries: { "q.lane.dir": () => value } });
      await expect(laneOps(call, clock()).dir(remote, "")).rejects.toThrow("malformed q.result q.lane.dir");
    }
  });

  test("commands are refused unsupported without the runner's feature, and a malformed list is rejected", async () => {
    const unsupported = recording({ commands: () => false });
    await expect(laneOps(unsupported, clock()).commands(remote)).rejects.toThrow(/^RUNNER_COMMANDS_UNSUPPORTED runner=box the runner does not announce/);
    expect(unsupported.seen).toEqual([]);
    for (const value of [{ commands: [{ name: "" }] }, { commands: [{ name: "goal", path: "/x" }] }, {}]) {
      const call = recording({ queries: { "q.lane.commands": () => value } });
      await expect(laneOps(call, clock()).commands(remote)).rejects.toThrow("malformed q.result q.lane.commands");
    }
  });

  test("a tool's output is asked for only of a runner that answers it, and entries without outputs of the same one", async () => {
    const entry = "0123456789abcdef";
    const ended = { ...CONVERSATION, todos: [{ name: "Work", tasks: [{ content: "Ship it", status: "in_progress" }] }], entries: [
      { kind: "tool", id: entry, name: "bash", output: null, result: "text", failed: true, line: 7 },
    ] };
    const answering = recording({
      queries: { "q.lane.tool-output": () => ({ output: "x", truncated: true }), "q.lane.conversation": () => ended }, toolOutput: () => true,
    });
    expect(await laneOps(answering, clock()).toolOutput(remote, entry)).toEqual({ output: "x", truncated: true });
    expect<unknown>(await laneOps(answering, clock()).conversation(remote, undefined, undefined, true)).toEqual(ended);
    expect(answering.seen.map((s) => s.body)).toEqual([
      { key: "far", entry }, { key: "far", sessionId: true, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true, outputOnDemand: true },
    ]);
    const older = recording({ queries: { "q.lane.tool-output": () => ({ output: "x" }) }, toolOutput: () => false });
    await expect(laneOps(older, clock()).toolOutput(remote, entry)).rejects.toThrow(/^RUNNER_TOOL_OUTPUT_UNSUPPORTED runner=box the runner does not announce/);
    expect(older.seen).toEqual([]);
    for (const value of [{}, { output: 1 }, { output: "x", more: 1 }, { output: "x".repeat(LANE_CONVERSATION_OUTPUT_MAX + 1) }]) {
      const call = recording({ queries: { "q.lane.tool-output": () => value }, toolOutput: () => true });
      await expect(laneOps(call, clock()).toolOutput(remote, entry)).rejects.toThrow("malformed q.result q.lane.tool-output");
    }
    for (const bad of [{ output: "x", result: "text" }, { output: null, result: "none" }, { output: null, line: -1 }]) {
      const call = recording({ queries: { "q.lane.conversation": () => ({ ...ended, entries: [{ kind: "tool", id: entry, name: "bash", ...bad }] }) } });
      await expect(laneOps(call, clock()).conversation(remote)).rejects.toThrow("malformed q.result q.lane.conversation");
    }
  });

  test("conversation is refused unsupported without the runner's feature, and rejects a malformed answer", async () => {
    const unsupported = recording({ queries: { "q.lane.conversation": () => CONVERSATION }, conversation: () => false });
    await expect(laneOps(unsupported, clock()).conversation(remote)).rejects.toThrow(/^RUNNER_CONVERSATION_UNSUPPORTED runner=box the runner does not announce/);
    expect(unsupported.seen).toEqual([]);
    const gone = recording({ connected: () => false, conversation: () => false });
    await expect(laneOps(gone, clock()).conversation(remote)).rejects.toThrow("RUNNER_CONVERSATION_UNSUPPORTED runner=box the runner is not connected");
    const { laneConversationSupported: _view, ...blind } = recording({ queries: { "q.lane.conversation": () => CONVERSATION } });
    await expect(laneOps(blind, clock()).conversation(remote)).rejects.toThrow("RUNNER_CONVERSATION_UNSUPPORTED");
    const raced = recording({ queries: { "q.lane.conversation": down("box", "outdated") } });
    await expect(laneOps(raced, clock()).conversation(remote)).rejects.toThrow("RUNNER_CONVERSATION_UNSUPPORTED");
    const failing = recording({ queries: { "q.lane.conversation": () => { throw new Error("RUNNER_QUERY_FAILED q.lane.conversation omo host_unavailable"); } } });
    await expect(laneOps(failing, clock()).conversation(remote)).rejects.toThrow("LANE_OP_FAILED runner=box RUNNER_QUERY_FAILED q.lane.conversation omo host_unavailable");
    const entry = CONVERSATION.entries[0]!;
    for (const value of [
      { ...CONVERSATION, extra: 1 }, { ...CONVERSATION, state: undefined }, { ...CONVERSATION, more: "yes" },
      { ...CONVERSATION, entries: [{ ...entry, arguments: {} }] }, { ...CONVERSATION, entries: [{ ...entry, kind: "system" }] },
      { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash" }] }, { ...CONVERSATION, entries: [{ ...entry, truncated: false }] },
      { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash", output: "boom", failed: false }] },
      { ...CONVERSATION, entries: [{ ...entry, failed: true }] },
      { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash", title: 7, output: null }] },
      { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash", title: "t".repeat(LANE_CONVERSATION_TITLE_MAX + 1), output: null }] },
      { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash", output: "done", progress: "half" }] },
      { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash", output: null, progress: 7 }] },
      { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash", output: null, progress: "p".repeat(LANE_CONVERSATION_OUTPUT_MAX + 1) }] },
      { ...CONVERSATION, entries: Array.from({ length: 201 }, () => entry) },
    ]) {
      const call = recording({ queries: { "q.lane.conversation": () => value } });
      await expect(laneOps(call, clock()).conversation(remote)).rejects.toThrow("malformed q.result q.lane.conversation");
    }
  });

  test("conversation takes a running tool entry's progress of at most the longest an output may be", async () => {
    const running = {
      ...CONVERSATION,
      entries: [{ kind: "tool", id: "x", name: "bash", output: null, progress: "p".repeat(LANE_CONVERSATION_OUTPUT_MAX) }],
    };
    const call = recording({ queries: { "q.lane.conversation": () => running } });
    expect<unknown>(await laneOps(call, clock()).conversation(remote)).toEqual(running);
  });

  test("conversation takes a tool entry marked failed", async () => {
    const failed = { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash", output: "boom", failed: true }] };
    const call = recording({ queries: { "q.lane.conversation": () => failed } });
    expect<unknown>(await laneOps(call, clock()).conversation(remote)).toEqual(failed);
  });

  test("conversation takes a tool entry with a title of at most the longest a title may be", async () => {
    const titled = { ...CONVERSATION, entries: [{ kind: "tool", id: "x", name: "bash", title: "t".repeat(LANE_CONVERSATION_TITLE_MAX), output: null }] };
    const call = recording({ queries: { "q.lane.conversation": () => titled } });
    expect<unknown>(await laneOps(call, clock()).conversation(remote)).toEqual(titled);
  });

  test("conversation takes entries with the time their session recorded them, and refuses one that is not a time", async () => {
    const timed = { ...CONVERSATION, entries: [
      { kind: "user", id: "u", text: "hi", at: 1_797_000_000_000 },
      { kind: "tool", id: "x", at: 1_797_000_000_500, name: "bash", output: null },
    ] };
    const call = recording({ queries: { "q.lane.conversation": () => timed } });
    expect<unknown>(await laneOps(call, clock()).conversation(remote)).toEqual(timed);
    for (const at of [-1, 1.5, "1797000000000"]) {
      const bad = { ...CONVERSATION, entries: [{ kind: "assistant", id: "a", text: "hi", at }] };
      const refusing = recording({ queries: { "q.lane.conversation": () => bad } });
      await expect(laneOps(refusing, clock()).conversation(remote)).rejects.toThrow("malformed q.result q.lane.conversation");
    }
  });

  test("conversation takes the session's status line, and refuses a malformed one", async () => {
    const jobs = { count: 0, names: [] };
    const status = {
      cwd: "~/worktree/toodo", model: "Claude Opus 5.5", thinking: "medium", context: { percent: 14.7, tokens: 147_036, window: 1_000_000 },
      cost: 1.11, monitors: { count: 2, names: ["ci watch"] }, background: jobs, goal: "active",
    };
    for (const value of [{ ...CONVERSATION, version: 4, status }, { ...CONVERSATION, status: { monitors: jobs, background: jobs } }]) {
      const call = recording({ queries: { "q.lane.conversation": () => value } });
      expect<unknown>(await laneOps(call, clock()).conversation(remote)).toEqual(value);
    }
    for (const bad of [
      { ...status, monitors: undefined }, { ...status, goal: "running" }, { ...status, cost: -1 }, { ...status, screen: "text" },
      { ...status, cwd: "x".repeat(LANE_STATUS_TEXT_MAX + 1) }, { ...status, context: { percent: 1, tokens: 1.5, window: 10 } },
      { ...status, monitors: { count: 1, names: Array(LANE_STATUS_NAMES_MAX + 1).fill("m") } },
      { ...status, background: { count: -1, names: [] } },
    ]) {
      const refusing = recording({ queries: { "q.lane.conversation": () => ({ ...CONVERSATION, status: bad }) } });
      await expect(laneOps(refusing, clock()).conversation(remote)).rejects.toThrow("malformed q.result q.lane.conversation");
    }
  });

  test("conversation takes thinking entries and how long the lane thinks now, and refuses malformed ones", async () => {
    const frozen = { ...CONVERSATION, version: 4, live: "Writing", liveThought: 0 };
    expect<unknown>(await laneOps(recording({ queries: { "q.lane.conversation": () => frozen } }), clock()).conversation(remote))
      .toEqual(frozen);
    const thought = { ...CONVERSATION, version: 3, thinking: 1_250, entries: [
      { kind: "thinking", id: "t", at: 1_797_000_000_000, ms: 20 }, { kind: "thinking", id: "z", ms: 0 },
    ] };
    const call = recording({ queries: { "q.lane.conversation": () => thought } });
    expect<unknown>(await laneOps(call, clock()).conversation(remote)).toEqual(thought);
    for (const bad of [
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t", ms: -1 }] },
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t", ms: "20" }] },
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t", ms: Number.POSITIVE_INFINITY }] },
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t" }] },
      { ...CONVERSATION, entries: [{ kind: "thinking", id: 7, ms: 20 }] },
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t", ms: 20, thinking: "what it thought" }] },
      { ...CONVERSATION, thinking: -5 }, { ...CONVERSATION, thinking: "5" },
      { ...CONVERSATION, liveThought: -1 }, { ...CONVERSATION, liveThought: "5" },
      { ...CONVERSATION, liveThought: Number.NaN },
    ]) {
      const refusing = recording({ queries: { "q.lane.conversation": () => bad } });
      await expect(laneOps(refusing, clock()).conversation(remote)).rejects.toThrow("malformed q.result q.lane.conversation");
    }
  });

  test("conversation takes what the lane thought, and refuses over-long or non-string thought texts", async () => {
    const longest = "x".repeat(LANE_CONVERSATION_TEXT_MAX);
    const thought = { ...CONVERSATION, version: 5, thinking: 40, thinkingText: longest, entries: [
      { kind: "thinking", id: "t", ms: 20, text: "**Checking files**" },
      { kind: "thinking", id: "cut", ms: 30, text: longest, truncated: true },
      { kind: "thinking", id: "none", ms: 10 },
    ] };
    const call = recording({ queries: { "q.lane.conversation": () => thought } });
    expect<unknown>(await laneOps(call, clock()).conversation(remote)).toEqual(thought);
    for (const bad of [
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t", ms: 20, text: `${longest}x` }] },
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t", ms: 20, text: 7 }] },
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t", ms: 20, text: null }] },
      { ...CONVERSATION, entries: [{ kind: "thinking", id: "t", ms: 20, text: "Weighing it", truncated: false }] },
      { ...CONVERSATION, thinkingText: `${longest}x` }, { ...CONVERSATION, thinkingText: 7 },
    ]) {
      const refusing = recording({ queries: { "q.lane.conversation": () => bad } });
      await expect(laneOps(refusing, clock()).conversation(remote))
        .rejects.toThrow("malformed q.result q.lane.conversation");
    }
  });

  test("conversation sends after only to a runner that announced the stream, and takes its version and live text", async () => {
    const window = { ...CONVERSATION, version: 9, live: "Writing the tab" };
    const stream = recording({ queries: { "q.lane.conversation": () => window }, stream: () => true });
    expect<unknown>(await laneOps(stream, clock()).conversation(remote, 8)).toEqual(window);
    expect<unknown>(await laneOps(stream, clock()).conversation(remote)).toEqual(window);
    const older = recording({ queries: { "q.lane.conversation": () => CONVERSATION } });
    expect<unknown>(await laneOps(older, clock()).conversation(remote, 8)).toEqual(CONVERSATION);
    const throwing = recording({ queries: { "q.lane.conversation": () => CONVERSATION }, stream: () => { throw new Error("hub closed"); } });
    await laneOps(throwing, clock()).conversation(remote, 8);
    expect([...stream.seen, ...older.seen, ...throwing.seen].map((s) => s.body)).toEqual([
      {
        key: "far", after: 8, sessionId: true, toolStatus: true, toolTitle: true, toolProgress: true, entryTime: true,
        thinkingTime: true,
        thinkingText: true, sessionStatus: true, liveThought: true,
      },
      { key: "far", sessionId: true, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true },
      { key: "far", sessionId: true, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true },
      { key: "far", sessionId: true, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true },
    ]);
    for (const value of [
      { ...CONVERSATION, version: -1 }, { ...CONVERSATION, version: 1.5 }, { ...CONVERSATION, version: "9" },
      { ...CONVERSATION, live: 7 }, { ...CONVERSATION, live: "x".repeat(LANE_CONVERSATION_TEXT_MAX + 1) },
    ]) {
      const call = recording({ queries: { "q.lane.conversation": () => value } });
      await expect(laneOps(call, clock()).conversation(remote)).rejects.toThrow("malformed q.result q.lane.conversation");
    }
  });

  test("conversation asks where older entries start and sends before only to a runner that announced older pages", async () => {
    const window = { ...CONVERSATION, more: true, older: 4096 };
    const paging = recording({ queries: { "q.lane.conversation": () => window }, stream: () => true, older: () => true });
    expect<unknown>(await laneOps(paging, clock()).conversation(remote)).toEqual(window);
    expect<unknown>(await laneOps(paging, clock()).conversation(remote, 8)).toEqual(window);
    expect<unknown>(await laneOps(paging, clock()).conversation(remote, undefined, 4096)).toEqual(window);
    expect(paging.seen.map((s) => s.body)).toEqual([
      { key: "far", sessionId: true, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true, olderPages: true },
      {
        key: "far", after: 8, sessionId: true, toolStatus: true, toolTitle: true, toolProgress: true, entryTime: true,
        thinkingTime: true,
        thinkingText: true, sessionStatus: true, liveThought: true, olderPages: true,
      },
      {
        key: "far", before: 4096, sessionId: true, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true,
        olderPages: true,
      },
    ]);

    const older = recording({ queries: { "q.lane.conversation": () => CONVERSATION } });
    const refused = laneOps(older, clock()).conversation(remote, undefined, 4096);
    await expect(refused).rejects.toBeInstanceOf(LaneOpsError);
    await expect(refused).rejects.toMatchObject({ code: "RUNNER_CONVERSATION_UNSUPPORTED" });
    expect(older.seen).toEqual([]);
    // The connection changed between the check and the send.
    const changed = recording({ queries: { "q.lane.conversation": down("box", "outdated") }, older: () => true });
    await expect(laneOps(changed, clock()).conversation(remote, undefined, 4096)).rejects.toMatchObject({ code: "RUNNER_CONVERSATION_UNSUPPORTED" });

    for (const value of [{ ...CONVERSATION, older: -1 }, { ...CONVERSATION, older: 1.5 }, { ...CONVERSATION, older: "5" }]) {
      const call = recording({ queries: { "q.lane.conversation": () => value }, older: () => true });
      await expect(laneOps(call, clock()).conversation(remote)).rejects.toThrow("malformed q.result q.lane.conversation");
    }
  });

  test("runnerOf prefers Lane.runner, then the machine, then the local runner", () => {
    expect(runnerOf({ runner: "r", machine: "m" })).toBe("r");
    expect(runnerOf({ machine: "m" })).toBe("m");
    expect(runnerOf({})).toBe(LOCAL_RUNNER);
    expect(machineRunner(undefined)).toBe(LOCAL_RUNNER);
  });

  test("a remote lane's Done checks run on the local runner in doneCwd (D10)", async () => {
    const call = recording(ALL);
    await laneOps(call, clock()).inspect(remote, { done: "merged a/b#1", doneCwd: "/repo" });
    expect(call.seen).toEqual([{ fn: "query", label: LOCAL_RUNNER, type: "q.lane.inspect", body: { key: "far", cwd: "/repo", done: "merged a/b#1", doneCwd: "/repo" } }]);
  });

  test("a remote lane's other reads go to its runner with its remote cwd", async () => {
    const call = recording(ALL);
    await laneOps(call, clock()).inspect(remote, { git: true });
    expect(call.seen).toEqual([{ fn: "query", label: "box", type: "q.lane.inspect", body: { key: "far", cwd: "/srv/far", git: true } }]);
  });

  test("an unsandboxed start names the default profile and omits unset options", async () => {
    const call = recording(ALL);
    await laneOps(call, clock()).start({ key: "k", briefText: "B", done: "d", thread: "t", cwd: "/c", sandbox: false, mode: "mass-ulw", model: "m", keywords: "mass-ulw" });
    expect(call.seen).toEqual([{ fn: "call", label: LOCAL_RUNNER, type: "lane.start", body: {
      key: "k", briefText: "B", done: "d", thread: "t", cwd: "/c", agentProfile: "default", mode: "mass-ulw", model: "m", sandbox: false, expectedLaneGen: 0, keywords: "mass-ulw",
    }, opts: { cmdId: "lane-start:k:1000000" } }]);
  });

  test("send verifies by default and pause sends no step when none is asked", async () => {
    const call = recording(ALL);
    const ops = laneOps(call, clock());
    await ops.send(local, "x");
    await ops.pause(local);
    expect(call.seen.map((s) => s.body)).toEqual([{ key: "demo", text: "x", verify: true }, { key: "demo" }]);
  });
});

describe("laneOps failures", () => {
  test("send on RunnerUnavailable returns failed and logs once per lane per minute", async () => {
    const lines: string[] = [];
    const c = clock();
    const ops = laneOps(recording({ calls: { "lane.send": down("local") } }), { now: c.now, log: (l) => lines.push(l) });
    expect(await ops.send(local, "a")).toBe("failed");
    c.at += 30_000;
    expect(await ops.send(local, "b")).toBe("failed");
    c.at += 30_000;
    expect(await ops.send(local, "c")).toBe("failed");
    expect(lines).toEqual([
      "LANE_SEND_FAILED demo runner=local RUNNER_UNAVAILABLE runner=local disconnected: no admitted connection",
      "LANE_SEND_FAILED demo runner=local RUNNER_UNAVAILABLE runner=local disconnected: no admitted connection",
    ]);
  });

  test("a send with a question answer carries it as labels per question id, the text alone as its comment", async () => {
    const call = recording({ calls: { "lane.send": verified({ delivery: "delivered" }) } });
    const answer = { questions: ["Where?", "When?"], answers: { q1: { selected: ["West"] } } };
    expect(await laneOps(call, clock()).send(local, "n", { answer })).toBe("delivered");
    expect(call.seen.map((s) => s.body)).toEqual([
      { key: "demo", text: "n", verify: true, answer: { questions: ["Where?", "When?"], answers: [{ id: "q1", selected: ["West"] }] } },
    ]);
  });

  test("send tells the caller when the runner answered the lane's question on screen, and refuses a malformed flag", async () => {
    let heard = 0;
    const onAnsweredOnScreen = () => { heard++; };
    const send = (result: Record<string, unknown>) =>
      laneOps(recording({ calls: { "lane.send": verified(result) } }), clock()).send(local, "x", { onAnsweredOnScreen });
    expect(await send({ delivery: "delivered", answeredOnScreen: true })).toBe("delivered");
    expect(heard).toBe(1);
    expect(await send({ delivery: "delivered" })).toBe("delivered");
    expect(heard).toBe(1);
    expect(await send({ delivery: "delivered", answeredOnScreen: false })).toBe("failed");
    expect(await send({ delivery: "delivered", answeredOnScreen: "yes" })).toBe("failed");
    expect(heard).toBe(1);
  });

  test("send distinguishes a missing verdict from a runner's own uncertainty and an unsent request", async () => {
    let pending = 0;
    const send = (answer: () => CallResult<unknown>) =>
      laneOps(recording({ calls: { "lane.send": answer } }), clock()).send(local, "x", {
        onPending: () => { pending++; },
      });
    expect(await send(down("local", "timeout"))).toBe("unconfirmed");
    expect(pending).toBe(1);
    expect(await send(() => { throw new RunnerUnavailable("local", "lost", "relay closed"); })).toBe("unconfirmed");
    expect(pending).toBe(2);
    expect(await send(ambiguous("interrupted"))).toBe("unconfirmed");
    expect(await send(verified({ delivery: "unconfirmed" }))).toBe("unconfirmed");
    expect(await send(down("local"))).toBe("failed");
    expect(pending).toBe(2);
  });

  test("send: a failed result is failed, an ambiguous one unconfirmed, a refusal failed", async () => {
    const one = async (answer: () => CallResult<unknown>) => laneOps(recording({ calls: { "lane.send": answer } }), clock()).send(local, "x");
    expect(await one(failed("RUNNER_LANE_PANE_MISSING"))).toBe("failed");
    expect(await one(ambiguous("lost"))).toBe("unconfirmed");
    expect(await one(verified({ delivery: "failed", refusal: "asking" }))).toBe("failed");
    expect(await one(verified({ delivery: "sent" }))).toBe("sent");
    expect(await one(verified({ nonsense: 1 }))).toBe("failed");
  });

  test("reads and effects of a disconnected runner throw RUNNER_UNAVAILABLE, of an outdated one RUNNER_OUTDATED", async () => {
    const off = laneOps(recording({ queries: { "q.panes": down("box") }, calls: { "lane.close": down("box") } }), clock());
    const old = laneOps(recording({ queries: { "q.screen": down("box", "outdated") }, calls: { "lane.pause": down("box", "outdated") } }), clock());
    const codeOf = async (p: Promise<unknown>) => p.then(() => "resolved", (e: LaneOpsError) => `${e.code} ${e.label}`);
    expect(await codeOf(off.panes("box"))).toBe("RUNNER_UNAVAILABLE box");
    expect(await codeOf(off.close(remote))).toBe("RUNNER_UNAVAILABLE box");
    expect(await codeOf(old.screen({ machine: "box", pane: "p" }))).toBe("RUNNER_OUTDATED box");
    expect(await codeOf(old.pause(remote))).toBe("RUNNER_OUTDATED box");
  });

  test("a styled screen from a runner too old for it is its plain recent screen; any other failure still throws", async () => {
    let asked = 0;
    const call = recording({ queries: { "q.screen": () => (asked++ === 0 ? down("box", "outdated")() : { text: "plain" }) } });
    expect(await laneOps(call, clock()).styledScreen({ machine: "box", pane: "p" }, 40)).toEqual({ text: "plain" });
    expect(call.seen.map((seen) => (seen.body as { source?: string }).source)).toEqual(["styled", "recent"]);
    const off = laneOps(recording({ queries: { "q.screen": down("box") } }), clock());
    await expect(off.styledScreen({ machine: "box", pane: "p" }, 40)).rejects.toMatchObject({ code: "RUNNER_UNAVAILABLE" });
  });

  test("an effect that failed throws LANE_OP_FAILED with the runner's detail; an ambiguous close throws LANE_OP_AMBIGUOUS", async () => {
    const ops = laneOps(recording({ calls: { "lane.start": failed("RUNNER_CMD_REJECTED cwd-outside-roots"), "lane.close": ambiguous("no read-back") } }), clock());
    const start = ops.start({ key: "k", briefText: "B", done: "d", thread: "t", cwd: "/x", sandbox: false, mode: "ulw", model: "m", keywords: "ulw" });
    await expect(start).rejects.toMatchObject({ code: "LANE_OP_FAILED", detail: "lane.start RUNNER_CMD_REJECTED cwd-outside-roots" });
    await expect(ops.close(local)).rejects.toMatchObject({ code: "LANE_OP_AMBIGUOUS", label: LOCAL_RUNNER });
  });

  test("git maps failed to code 1 and ambiguous to code 2", async () => {
    const op = { op: "branch-delete", root: "/repo", branch: "b" } as const;
    expect(await laneOps(recording({ calls: { "lane.git": failed("not merged") } }), clock()).git(local, op)).toEqual({ code: 1, out: "", err: "not merged" });
    expect(await laneOps(recording({ calls: { "lane.git": ambiguous("lost") } }), clock()).git(local, op)).toEqual({ code: 2, out: "", err: "ambiguous: lost" });
  });

  test("a malformed q.result is LANE_OP_FAILED", async () => {
    const ops = laneOps(recording({ queries: { "q.panes": () => ({ panes: [{ id: 1 }] }), "q.lane.inspect": () => ({ status: "zombie" }), "q.stat": () => ({ exists: [true] }) } }), clock());
    await expect(ops.panes()).rejects.toMatchObject({ code: "LANE_OP_FAILED", detail: "malformed q.result q.panes" });
    await expect(ops.inspect(local, {})).rejects.toMatchObject({ code: "LANE_OP_FAILED", detail: "malformed q.result q.lane.inspect" });
    await expect(ops.exists(undefined, ["/a", "/b"])).rejects.toMatchObject({ code: "LANE_OP_FAILED" });
  });

  test("a malformed omo config view is LANE_OP_FAILED, as a query result and as a command result", async () => {
    const bad = { ...OMO_VIEW, categories: [{ category: "quick", model: 3 }] };
    const ops = laneOps(recording({ queries: { "q.omo.config": () => bad }, calls: { "omo.config.set": verified(bad) } }), clock());
    await expect(ops.omoConfig("box")).rejects.toMatchObject({ code: "LANE_OP_FAILED", detail: "malformed q.result q.omo.config" });
    await expect(ops.omoConfigSet("box", { category: "quick", model: "", reasoning: "" })).rejects.toMatchObject({
      code: "LANE_OP_FAILED", detail: "malformed cmd.result omo.config.set",
    });
  });

  test("a malformed cmd.result is LANE_OP_FAILED", async () => {
    const ops = laneOps(recording({ calls: { "lane.resume": verified({ goal: "maybe" }) } }), clock());
    await expect(ops.resume(local)).rejects.toMatchObject({ code: "LANE_OP_FAILED", detail: "malformed cmd.result lane.resume" });
  });

  test("a verified lane.start without a result is LANE_OP_AMBIGUOUS, since the runner says the agent was started", async () => {
    const recovered = (): CallResult<unknown> => ({ cmdId: "c1", state: "verified", detail: "interrupted lane.start; observed present", result: undefined });
    const ops = laneOps(recording({ calls: { "lane.start": recovered } }), clock());
    const start = ops.start({ key: "k", briefText: "B", done: "d", thread: "t", cwd: "/x", sandbox: false, mode: "ulw", model: "m", keywords: "ulw" });
    await expect(start).rejects.toMatchObject({ code: "LANE_OP_AMBIGUOUS", detail: "malformed cmd.result lane.start (interrupted lane.start; observed present)" });
  });

  test("status and notify never throw", async () => {
    const lines: string[] = [];
    const ops = laneOps(recording({ queries: { "q.panes": down("local") }, calls: { "lane.notify": down("local") } }), { now: () => 0, log: (l) => lines.push(l) });
    expect(await ops.status({ pane: "w1:p1" })).toEqual({ error: "RUNNER_UNAVAILABLE runner=local disconnected: no admitted connection" });
    await ops.notify(local, { status: "working" });
    expect(lines).toEqual(["LANE_NOTIFY_FAILED demo runner=local RUNNER_UNAVAILABLE runner=local disconnected: no admitted connection"]);
  });

  test("a q.process error comes back as code 1", async () => {
    const ops = laneOps(recording({ queries: { "q.process": () => ({ error: "pane not found" }) } }), clock());
    expect(await ops.processInfo({ pane: "x" })).toEqual({ code: 1, out: "", err: "pane not found" });
  });
});

describe("fakeLaneOps", () => {
  test("records ops, applies onEnterStatus on send and feeds sent()", async () => {
    const w = newWorld();
    w.panes = [{ ...PANE, agent_status: "idle" }];
    w.onEnterStatus = "working";
    const ops = fakeLaneOps(w);
    expect(await ops.send(local, "hello")).toBe("delivered");
    expect(w.panes[0]?.agent_status).toBe("working");
    expect(sent(w)).toEqual(["hello"]);
    expect(w.ops.map((e) => [e.op, e.key])).toEqual([["send", "demo"]]);
  });

  test("close drops the pane; git worktree-remove marks the worktree removed and inspect no longer lists it", async () => {
    const w = newWorld();
    w.panes = [{ ...PANE }];
    const ops = fakeLaneOps(w);
    expect((await ops.inspect(local, { git: true })).git?.worktrees.map((t) => t.path)).toEqual(["/repo", WT]);
    await ops.git(local, { op: "worktree-remove", root: "/repo", path: WT });
    expect(await ops.exists(undefined, [WT])).toEqual([false]);
    expect((await ops.inspect(local, { git: true })).git?.worktrees.map((t) => t.path)).toEqual(["/repo"]);
    expect(await ops.close(local)).toEqual({ closed: "tab", gone: true });
    expect(await ops.panes()).toEqual([]);
  });

  test("inspect runs Done checks through the fake runner, which has no GitHub App", async () => {
    const w = newWorld();
    const r = await fakeLaneOps(w).inspect(local, { done: 'command ["git","status"]; merged owner/repo#1' });
    expect(r.done?.checks.map((c) => [c.ok, c.detail])).toEqual([
      [true, "exit 0"],
      [false, "GitHub signals are checked by the supervisor, not the runner"],
    ]);
    expect(w.calls).toEqual([["git", "status"]]);
  });

  test("runnerDown: effects throw RUNNER_UNAVAILABLE, send fails, status reports an error", async () => {
    const w = newWorld();
    w.runnerDown = true;
    const ops = fakeLaneOps(w);
    await expect(ops.close(local)).rejects.toBeInstanceOf(LaneOpsError);
    await expect(ops.panes()).rejects.toMatchObject({ code: "RUNNER_UNAVAILABLE" });
    expect(await ops.send(local, "x")).toBe("failed");
    expect((await ops.status({ pane: "w1:p1" })).error).toContain("RUNNER_UNAVAILABLE");
    expect(await ops.connected()).toBe(false);
  });
});
