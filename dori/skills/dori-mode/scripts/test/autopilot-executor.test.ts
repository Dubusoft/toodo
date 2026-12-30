import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { autopilotLaneKey, DEFAULT_AUTOPILOT, ledgerRows, ledgerState, markOwnerEnd, settleLaneOutcome, spentResume, type ToodoTask } from "../src/autopilot.ts";
import {
  type ExecutorDeps, type ExecutorResult, LAUNCH_READBACK_GRACE_MS, liveExecutorDeps, reconcileExecutions, runExecutor, START_RETRY_DELAY_MS, START_ATTEMPTS,
} from "../src/autopilot-executor.ts";
import { REPO_MISMATCH_FIX } from "../src/autopilot-plan.ts";
import { AutopilotTick } from "../src/autopilot-tick.ts";
import { type LaunchInput, launchBrief, ProfileRefusal, SandboxRefusal } from "../src/launch.ts";
import type { PlacedLaunch } from "../src/launch-service.ts";
import { SqliteOperations, type Observed, type Operation, type OperationStore, plan, settleOperation } from "../src/operations.ts";
import type { Lane } from "../src/registry.ts";
import { type RepoFacts, repoBase } from "../src/repo-facts.ts";
import { dequeueLaunch, enqueueLaunch, launchQueue } from "../src/routing.ts";
import type { TaskContext } from "../src/task-context.ts";
import { ToodoClient, type ToodoFetch, type ToodoTaskRecord, ToodoUnreadable } from "../src/toodo-client.ts";
import { HUB_FILE, RunnerHub } from "../src/runner/hub.ts";
import { PROTO } from "../src/runner/protocol.ts";
import { RUNNER_JOURNAL_RETENTION_MS } from "../src/runner/serve.ts";
import { depsFor, fakeClock, newWorld, storePath, taskInput, writeJournal } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const KEY = "ap-12-1";
const task = (over: Partial<ToodoTask> = {}): ToodoTask => ({
  id: 12, workspaceId: 7, title: "Build the feature", description: "Ship the complete feature.", status: "planned", resolution: null,
  dependsOn: [], refs: ["owner:discord:c/m", "repo:owner/repo"], criteria: [{ id: 11, text: "tests pass", kind: "manual" }],
  wait: null, autopilot: true, dueDate: null, pausedAt: null, waitSetAt: null, ...over,
});

let dir: string;
let store: SqliteOperations;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "dori-autopilot-executor-")); store = new SqliteOperations(storePath(dir)); });
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

/** Only the store and world survive restart. Every dependency can stop at a completed step without timers or a server. */
const harness = (initial = task(), attempt = 1) => {
  let current = initial;
  let held = false;
  let remote = false;
  let observed: Observed = "unknown";
  let neverSent = false;
  let startup = "STARTUP_OK";
  let admissionError: Error | undefined;
  let validationError: Error | undefined;
  let crashAfter: string | undefined;
  let crashed = false;
  let mutateOnStart = false;
  let worktreeRoot: string | undefined = "/wt/";
  let worktreeError: Error | undefined;
  let connected = true;
  const dirs: string[] = [];
  const worktrees: { repo: string; base: string; machine?: string }[] = [];
  const calls = { start: 0, admit: 0, launch: 0, blocker: 0, pause: 0, notify: 0, reserve: 0 };
  const notes: { kind: string; body: string }[] = [];
  const startReasons: (string | undefined)[] = [];
  const pauseReasons: string[] = [];
  const lanes = new Map<string, Lane>();
  const notices = new Map<string, string>();
  const logs: string[] = [];
  const inputs: LaunchInput[] = [];
  const placements: PlacedLaunch[] = [];
  let dependencies: ToodoTask[] = [];
  let context: TaskContext | undefined;
  let workspaceRepository: string | null = "owner/repo";
  let ownerRefFailures = new Map<string, string>();
  let facts: RepoFacts | undefined;
  const factsAsked: string[] = [];
  const checkpoint = () => {
    if (!crashed && crashAfter && store.list().some((op) => op.action === `autopilot-${crashAfter}` && op.state === "verified")) {
      crashed = true;
      throw new Error(`crash after ${crashAfter}`);
    }
  };
  const record = (): ToodoTaskRecord => ({ id: current.id, status: current.status, resolution: current.resolution, refs: current.refs, notes, criteria: [] });
  const fresh = (ops: OperationStore = store): ExecutorDeps => ({
    config: { ...DEFAULT_AUTOPILOT, executor: true }, stateDir: dir, ciMergeBase: "dev", store: ops, pauseFile: join(dir, "pause.json"),
    now: () => T0, lock: async () => () => {}, out: (line) => logs.push(line), err: (line) => logs.push(line),
    toodo: () => ({
      task: async () => { checkpoint(); return current; },
      tasksByIds: async (ids) => { checkpoint(); return [current, ...dependencies].filter((t) => ids.includes(t.id)); },
      flaggedTasks: async () => { checkpoint(); calls.reserve++; return current.status === "planned" ? [current] : []; },
      workspaceRepository: async () => { checkpoint(); return workspaceRepository; },
      ownerRefFailures: async (refs) => { checkpoint(); return new Map([...ownerRefFailures].filter(([ref]) => refs.includes(ref))); },
      taskContext: async () => { checkpoint(); return context; },
    }),
    openLanes: async () => new Set(lanes.keys()),
    laneTasks: async () => new Map([...lanes].flatMap(([key, lane]) => lane.task === undefined ? [] : [[key, lane.task] as const])),
    blockingDecisionTasks: () => new Set<number>(),
    quota: async () => ({ readable: true, accounts: [{ name: "default", maxUsedPct: 10 }] }),
    hosts: async () => ({ defaultMachine: "local", machines: new Map([["local", { ok: true, slots: 10 }]]), targets: new Map() }),
    writer: {
      startTask: async (_id, opts) => {
        checkpoint(); calls.start++; startReasons.push(opts?.reason);
        expect(ops.get(`toodo:12/autopilot-start-task/${attempt}`)?.state).toBe("attempted");
        current = { ...current, status: "in_progress", refs: [...current.refs, ...(opts?.refs ?? [])], ...(mutateOnStart ? { description: "Changed scope" } : {}) };
        return { wrote: true, task: record() };
      },
      read: async () => { checkpoint(); return record(); },
      reportBlocker: async (_id, note) => { checkpoint(); calls.blocker++; notes.push({ kind: "blocker", body: note }); return { wrote: true, task: record() }; },
      pause: async (_id, reason) => { checkpoint(); calls.pause++; pauseReasons.push(reason); current = { ...current, status: "planned" }; return { wrote: true, task: record() }; },
    },
    readLane: async (key) => { checkpoint(); return lanes.get(key); },
    observeLaunch: async () => { checkpoint(); return observed; },
    launchNeverSent: async () => { checkpoint(); return neverSent; },
    releaseReservation: async (key, token) => {
      checkpoint();
      expect(lanes.get(key)?.launchReservation).toBe(token);
      lanes.delete(key);
    },
    place: async () => {
      checkpoint();
      const target = remote ? "remote" : "local";
      return {
        target, ...(remote ? { machine: target, cwd: "/runner/declared/checkout" } : {}), lines: [],
        plan: {
          placement: { machine: target, movable: false, source: "runner", cwd: "/runner/declared/checkout" },
          check: { machine: target, verdict: { ok: !held, reasons: held ? ["no room"] : [] }, summary: "" }, lines: [],
        },
      };
    },
    validate: async () => { checkpoint(); if (validationError) throw validationError; },
    admit: async (input, placed) => {
      checkpoint(); calls.admit++; inputs.push(input); placements.push(placed);
      const row = ops.get(`toodo:12/autopilot-${placed.plan.check.verdict.ok ? "admit" : "hold"}/${attempt}`)!;
      expect(row.state).toBe("attempted");
      expect(JSON.parse(row.data!).input.key).toBe(autopilotLaneKey(12, attempt));
      expect(JSON.parse(row.data!).base).toBe(current.refs.find((r) => r.startsWith("base:"))?.slice("base:".length) ?? (facts ? repoBase(facts) : "dev"));
      if (!placed.plan.check.verdict.ok) {
        const queue = enqueueLaunch(dir, { ...input, mode: undefined, queuedAt: new Date(T0).toISOString(), reasons: ["no room"] });
        return { kind: "held", target: placed.target, verdict: placed.plan.check.verdict, queued: queue.length };
      }
      if (admissionError) throw admissionError;
      calls.launch++;
      const lane: Lane = { ...input, brief: launchBrief(dir, input), thread: input.thread!, openedAt: new Date(T0).toISOString(), pane: "pane-12" };
      lanes.set(input.key, lane);
      observed = startup === "STARTUP_OK" ? "done" : "unknown";
      dequeueLaunch(dir, input.key);
      return { kind: "launched", lane, startup: `${startup} ${input.key}`, notes: [], notices: [] };
    },
    queue: () => launchQueue(dir), dropQueued: (key) => { dequeueLaunch(dir, key); },
    worktreeRoot: (label) => { expect(label).toBe("local"); return worktreeRoot; },
    makeLaneDir: async (path) => { checkpoint(); dirs.push(path); },
    // No crash point: the executor turns a failed worktree into its fallback, which would swallow it.
    makeWorktree: async (input, placed, repo, base) => {
      worktrees.push({ repo, base, ...(placed.machine ? { machine: placed.machine } : {}) });
      if (worktreeError) throw worktreeError;
      return `${placed.machine ? "/remote/wt" : "/wt"}/${repo.split("/").pop()}-${input.key}`;
    },
    notify: (id, line) => { checkpoint(); calls.notify++; notices.set(id, line); },
    connected: async (runner) => { expect(runner).toBe("local"); return connected; },
    repoFacts: async (repo) => { factsAsked.push(repo); return facts; },
  });
  return {
    fresh, calls, lanes, notices, notes, startReasons, pauseReasons, logs, inputs, placements, dirs, worktrees,
    worktreeRoot: (value: string | undefined) => { worktreeRoot = value; },
    failWorktree: (error: Error | undefined) => { worktreeError = error; },
    connected: (value: boolean) => { connected = value; },
    task: (patch: Partial<ToodoTask>) => { current = { ...current, ...patch }; },
    held: (value: boolean) => { held = value; }, remote: () => { remote = true; },
    neverSent: () => { neverSent = true; },
    observe: (value: Observed) => { observed = value; }, startup: (value: string) => { startup = value; },
    failAdmission: (error: Error | undefined) => { admissionError = error; }, failValidation: () => { validationError = new Error("checkout is shared"); },
    crashAfter: (step: string) => { crashAfter = step; }, crashed: () => crashed,
    changeOnStart: () => { mutateOnStart = true; },
    dependencies: (value: ToodoTask[]) => { dependencies = value; },
    context: (value: TaskContext) => { context = value; },
    workspaceRepository: (value: string | null) => { workspaceRepository = value; },
    ownerRefFailures: (value: Map<string, string>) => { ownerRefFailures = value; },
    repoFacts: (value: RepoFacts | undefined) => { facts = value; }, factsAsked,
  };
};

const plannedBrief = (h: { inputs: LaunchInput[] }): string => {
  const input = h.inputs[0]!;
  if (input.kind !== "task") throw new Error("expected a task launch");
  return input.briefText;
};
const row = (action: string): Operation => store.get(`toodo:12/autopilot-${action}/1`)!;
const freshStore = () => new SqliteOperations(storePath(dir));

test("a launch's brief ends with what its prerequisite recorded, and neither the contract nor its guards see it", async () => {
  const dependency = task({ id: 11, status: "done", resolution: "merged", autopilot: false });
  const plain = harness(task({ dependsOn: [11] }));
  plain.dependencies([dependency]);
  await runExecutor(plain.fresh(), [12]);
  const { contract, brief } = JSON.parse(row("execute").data!);
  store.close();
  writeJournal(dir, { events: [] });
  store = freshStore();
  const h = harness(task({ dependsOn: [11] }));
  h.dependencies([dependency]);
  const missing = join(dir, "briefs", "gone.md");
  h.context({ prerequisites: [{ id: 11, title: "Format", status: "done", resolution: "merged", conclusion: `Kept CSV, see ${missing}.`, decisions: ["No migration."] }] });
  expect(await runExecutor(h.fresh(), [12])).toMatchObject([{ kind: "launched" }]);
  expect(JSON.parse(row("execute").data!).contract).toEqual(contract);
  expect(plannedBrief(h)).toStartWith(brief);
  expect(plannedBrief(h)).toEndWith(`- #11 Format (done, merged)\n  - 결론: Kept CSV, see ${missing}.\n  - 결정: No migration.\n`);
});

test("ready contract reserves, starts, writes, launches and settles exactly once, with no thread", async () => {
  const h = harness(task({ refs: [...task().refs, "mode:mass-ulw", "model:test-model"] }));
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.calls).toEqual({ start: 1, admit: 1, launch: 1, blocker: 0, pause: 0, notify: 1, reserve: 1 });
  expect(h.inputs[0]).toMatchObject({ key: KEY, done: "pr owner/repo autopilot/12", mode: "mass-ulw", model: "test-model", task: 12, thread: "none" });
  expect(h.startReasons).toEqual([`Autopilot ${KEY}: mode mass-ulw, mode:mass-ulw ref`]);
  expect(h.inputs[0]!.cwd).toBe(`/wt/repo-${KEY}`);
  expect(h.inputs[0]!.cwd!.startsWith(dir)).toBe(false);
  expect(h.worktrees).toEqual([{ repo: "owner/repo", base: "origin/dev" }]);
  expect(h.dirs).toEqual([]);
  expect(existsSync(join(dir, "autopilot", KEY, "brief.md"))).toBe(false);
  expect(h.inputs[0]).toMatchObject({ kind: "task", task: 12, briefText: JSON.parse(row("execute").data!).brief });
  expect(plannedBrief(h)).toContain("origin/dev");
  expect(ledgerRows(store)[0]?.state).toBe("verified");
  for (const action of ["prepare", "reserve", "start-task", "admit", "settle", "notice", "execute"]) expect(row(action).state).toBe("verified");
  expect(row("thread")).toBeUndefined();
  await runExecutor(h.fresh(freshStore()), [12]);
  await reconcileExecutions(h.fresh(freshStore()));
  expect(h.calls.admit).toBe(1);
  expect(h.calls.notify).toBe(1);
});

test("a task without a mode: ref launches in the mode judged from its content and records why in the start reason", async () => {
  const h = harness(task({ title: "Investigate ways to cut relay requests", description: "Investigate first, then recommend the options." }));
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.inputs[0]).toMatchObject({ mode: "mass-ulw" });
  expect(h.startReasons).toEqual([
    `Autopilot ${KEY}: mode mass-ulw, judged from the task: title names an investigation ("Investigate"), staged work ("Investigate first"), asks for a choice among options ("recommend")`,
  ]);
});

test("review contract has no reservations, writes, or admission", async () => {
  const h = harness(task({ refs: ["owner:discord:c/m", "repo:a/b"] }));
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, kind: "review", reasons: ["repo-mismatch"] }]);
  expect(store.list()).toEqual([]);
  expect(Object.values(h.calls).every((n) => n === 0)).toBe(true);
  expect(h.worktrees).toEqual([]);
  expect(h.logs[0]).toBe(`AUTOPILOT_EXECUTOR_REVIEW #12 repo-mismatch (${REPO_MISMATCH_FIX})`);
});

test("a repo: ref in a workspace without a GitHub repository goes to review repo-mismatch and launches nothing", async () => {
  const h = harness(task({ refs: ["owner:discord:c/m", "repo:owner/repo"] }));
  h.workspaceRepository("discord:tasks");
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, kind: "review", reasons: ["repo-mismatch"] }]);
  expect(store.list()).toEqual([]);
  expect(h.inputs).toEqual([]);
  expect(h.dirs).toEqual([]);
});

test("a repo: ref matching the workspace's repository in another case launches into the workspace repository", async () => {
  const h = harness(task({ refs: ["owner:discord:c/m", "repo:Owner/Tool"] }));
  h.workspaceRepository("https://github.com/owner/tool.git");
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.inputs[0]).toMatchObject({ done: "pr owner/tool autopilot/12" });
});

test("a task with no repo ref takes its workspace's GitHub repository", async () => {
  const h = harness(task({ refs: ["owner:discord:c/m"] }));
  h.workspaceRepository("https://github.com/Owner/Tool.git");
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.inputs[0]).toMatchObject({ done: "pr owner/tool autopilot/12", cwd: `/wt/tool-${KEY}` });
});

test("a task with no repo anywhere launches repo-less in <root>/<key> with its report file as Done", async () => {
  const h = harness(task({ refs: ["owner:discord:c/m"] }));
  h.workspaceRepository("discord:tasks");
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  const report = join(dirname(dir), "research", KEY, "report.md");
  expect(h.inputs[0]).toMatchObject({ done: `file ${JSON.stringify(report)}`, cwd: `/wt/${KEY}` });
  expect(h.dirs).toEqual([`/wt/${KEY}`]);
  expect(h.worktrees).toEqual([]);
  expect(plannedBrief(h)).toContain("- deliverable: report");
  expect(ledgerRows(store)[0]?.state).toBe("verified");
});

test("a repo-less task with a machine: ref is placed on that machine, not the default", async () => {
  const h = harness(task({ refs: ["owner:discord:c/m", "machine:home-server"] }));
  const asked: LaunchInput[] = [];
  const deps = h.fresh();
  expect(await runExecutor({ ...deps, place: async (input) => { asked.push(input); return deps.place(input); } }, [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(asked.map((input) => input.machine)).toEqual(["home-server"]);
});

test("a task whose owner refs all name no owner message goes to review owner-ref-unverified with the why; one good ref launches", async () => {
  const h = harness(task({ refs: ["owner:toodo:channel/1/99", "repo:owner/repo"] }));
  h.ownerRefFailures(new Map([["owner:toodo:channel/1/99", "message 99 does not exist"]]));
  const [result] = await runExecutor(h.fresh(), [12]);
  expect(result).toMatchObject({ taskId: 12, kind: "review" });
  expect(result!.reasons).toEqual([
    "owner-ref-unverified: owner:toodo:channel/1/99 (message 99 does not exist); point the owner: ref at the owner's message with update_task, e.g. owner:toodo:channel/1/42 for the line `INBOUND toodo:channel/1 42 owner ...`",
  ]);
  expect(store.list()).toEqual([]);
  expect(h.calls.start).toBe(0);
  h.task({ refs: ["owner:toodo:channel/1/99", "owner:toodo:channel/1/42", "repo:owner/repo"] });
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
});

test("a task whose oracle slot is empty goes to review oracle-missing before reserving or starting", async () => {
  const h = harness(task({ description: "Regenerate the monthly report." }));
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, kind: "review", reasons: ["oracle-missing"] }]);
  expect(store.list()).toEqual([]);
  expect(h.calls.start).toBe(0);
});

test("base mismatch refuses before reserving or starting", async () => {
  const h = harness();
  expect(await runExecutor({ ...h.fresh(), ciMergeBase: "main" }, [12])).toEqual([{ taskId: 12, kind: "review", reasons: ["merge-base-mismatch"] }]);
  expect(store.list()).toEqual([]);
  expect(h.calls.start).toBe(0);
});

const facts = (over: Partial<RepoFacts>): RepoFacts =>
  ({ repo: "owner/repo", defaultBranch: "main", mergeBase: "dev", hasMergeBase: true, hasCi: true, ...over });

test("a repo without the merge base launches from its default branch, and its brief names origin/main", async () => {
  const h = harness();
  h.repoFacts(facts({ hasMergeBase: false, hasCi: false }));
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.factsAsked[0]).toBe("owner/repo");
  expect(h.worktrees).toEqual([{ repo: "owner/repo", base: "origin/main" }]);
  const brief = plannedBrief(h)!;
  expect(brief).toContain("origin/main에서 브랜치 autopilot/12를 만들어 main 브랜치로 PR을 연다");
  expect(brief).toContain("이 저장소에는 CI 워크플로가 없어");
  expect(JSON.parse(row("execute").data!).contract).toMatchObject({ base: "main", ci: false });
});

test("a repo that has the merge base still refuses a merge base other than the CI's", async () => {
  const h = harness();
  h.repoFacts(facts({}));
  expect(await runExecutor({ ...h.fresh(), ciMergeBase: "main" }, [12])).toEqual([{ taskId: 12, kind: "review", reasons: ["merge-base-mismatch"] }]);
  expect(store.list()).toEqual([]);
});

test("a task that names a feature base plans and launches from it, not merge-base-mismatch", async () => {
  const h = harness(task({ refs: ["owner:discord:c/m", "repo:owner/repo", "base:feature/x"] }));
  h.repoFacts(facts({}));
  expect(await runExecutor({ ...h.fresh(), ciMergeBase: "main" }, [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.worktrees).toEqual([{ repo: "owner/repo", base: "origin/feature/x" }]);
  expect(JSON.parse(row("execute").data!).contract).toMatchObject({ base: "feature/x" });
  expect(plannedBrief(h)).toContain("origin/feature/x에서 브랜치 autopilot/12를 만들어 feature/x 브랜치로 PR을 연다");
});

test("a repo without the merge base launches a task that names develop from origin/develop", async () => {
  const h = harness(task({ refs: ["owner:discord:c/m", "repo:owner/repo", "base:develop"] }));
  h.repoFacts(facts({ defaultBranch: "main", hasMergeBase: false }));
  expect(await runExecutor({ ...h.fresh(), ciMergeBase: "main" }, [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.worktrees).toEqual([{ repo: "owner/repo", base: "origin/develop" }]);
});

test("unreadable repo facts keep the configured base", async () => {
  const h = harness();
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(plannedBrief(h)).toContain("origin/dev에서");
  expect(JSON.parse(row("execute").data!).contract.ci).toBeUndefined();
});

test("remote placement drops its declared checkout and starts in the worktree made on that machine", async () => {
  const h = harness(); h.remote();
  await runExecutor(h.fresh(), [12]);
  expect(h.worktrees).toEqual([{ repo: "owner/repo", base: "origin/dev", machine: "remote" }]);
  expect(h.inputs[0]).toMatchObject({ machine: "remote", cwd: `/remote/wt/repo-${KEY}` });
  expect(h.placements[0]!.cwd).toBe(`/remote/wt/repo-${KEY}`);
  expect(JSON.parse(row("admit").data!).input.cwd).toBe(`/remote/wt/repo-${KEY}`);
});

test("a local worktree that cannot be made goes to review before any lane directory or launch", async () => {
  const h = harness();
  h.failWorktree(new Error("LAUNCH_WORKTREE_NO_CHECKOUT ap-12-1: no checkout of owner/repo"));
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "review", reasons: ["worktree-failed: LAUNCH_WORKTREE_NO_CHECKOUT ap-12-1: no checkout of owner/repo"] }]);
  expect([h.inputs.length, h.dirs.length, h.calls.admit, h.calls.launch]).toEqual([0, 0, 0, 0]);
  expect(h.logs).toContain(`AUTOPILOT_WORKTREE_FAILED ${KEY}: LAUNCH_WORKTREE_NO_CHECKOUT ap-12-1: no checkout of owner/repo`);
});

test("a remote worktree that cannot be made goes to review instead of a cwd-less start", async () => {
  const h = harness(); h.remote();
  h.failWorktree(new Error("LAUNCH_WORKTREE_FAILED ap-12-1: git fetch failed"));
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "review", reasons: ["worktree-failed: LAUNCH_WORKTREE_FAILED ap-12-1: git fetch failed"] }]);
  expect([h.inputs.length, h.dirs.length, h.calls.admit, h.calls.launch]).toEqual([0, 0, 0, 0]);
  expect(h.logs).toContain(`AUTOPILOT_WORKTREE_FAILED ${KEY}: LAUNCH_WORKTREE_FAILED ap-12-1: git fetch failed`);
});

test("local placement without a known worktree root goes to review before any lane directory or admission", async () => {
  const h = harness(); h.worktreeRoot(undefined);
  expect((await runExecutor(h.fresh(), [12]))[0]).toMatchObject({ kind: "review", reasons: ["worktree-root-missing"] });
  expect([h.calls.admit, h.dirs.length, h.worktrees.length]).toEqual([0, 0, 0]);
  expect(ledgerRows(store)[0]?.state).toBe("failed");
  expect([h.calls.start, h.calls.pause]).toEqual([1, 1]);
  expect(h.pauseReasons).toEqual([`Autopilot ${KEY} did not start: worktree-root-missing`]);
  expect((await h.fresh().writer.read(12)).status).toBe("planned");
});

test("a stop before start-task does not pause the task", async () => {
  const h = harness(task({ dependsOn: [3] }));
  h.dependencies([task({ id: 3, status: "in_progress", resolution: null })]);
  await runExecutor(h.fresh(), [12]);
  expect([h.calls.start, h.calls.pause]).toEqual([0, 0]);
});

test("HOLD keeps its queue and reservation, then resumes under the same lane key", async () => {
  const h = harness(); h.held(true);
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("held");
  expect(launchQueue(dir).map((q) => q.key)).toEqual([KEY]);
  expect(ledgerRows(store)[0]?.state).toBe("planned");
  expect(row("admit")).toBeUndefined();
  await reconcileExecutions(h.fresh(freshStore()));
  expect(h.calls.admit).toBe(1);
  h.held(false);
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("launched");
  expect(h.inputs.map((input) => input.key)).toEqual([KEY, KEY]);
  expect(h.calls.launch).toBe(1);
  expect([h.calls.start, h.calls.reserve]).toEqual([1, 1]);
  expect(launchQueue(dir)).toEqual([]);
  expect(ledgerRows(store)).toHaveLength(1);
});

test("binding admission HOLD after a successful placement stays held and resumes instead of failing", async () => {
  const h = harness(), deps = h.fresh();
  const result = await runExecutor({
    ...deps, admit: async (input, placed) => {
      expect(placed.plan.check.verdict.ok).toBe(true);
      const verdict = { ok: false, reasons: ["launch slots 0 on machine local: 1 pending launch(es) fill the pane cap 2"] };
      const queue = enqueueLaunch(dir, { ...input, mode: undefined, queuedAt: new Date(T0).toISOString(), reasons: verdict.reasons });
      return { kind: "held", target: placed.target, verdict, queued: queue.length };
    },
  }, [12]);
  expect(result).toEqual([{ taskId: 12, laneKey: KEY, kind: "held" }]);
  expect(ledgerRows(store)[0]?.state).toBe("planned");
  expect(row("execute").state).toBe("planned");
  expect(h.calls.blocker).toBe(0);
  expect(h.notices.size).toBe(0);
  // A restart after the queue write but before the operation result also retains the HOLD outcome.
  store.put({ ...row("admit"), state: "attempted" });
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("launched");
  expect(launchQueue(dir)).toEqual([]);
  expect(h.calls.launch).toBe(1);
  expect(h.calls.blocker).toBe(0);
});

test("a held key launched by hand is never admitted again", async () => {
  const h = harness(); h.held(true);
  await runExecutor(h.fresh(), [12]);
  h.lanes.set(KEY, { key: KEY, title: "t", brief: "b", thread: "discord:c/x", openedAt: new Date(T0).toISOString() } as Lane);
  dequeueLaunch(dir, KEY); h.held(false);
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("ambiguous");
  expect([h.calls.admit, h.calls.launch, h.calls.notify]).toEqual([1, 0, 1]);
});

test("a held key dropped by hand goes to review and is not admitted", async () => {
  const dropped = harness(); dropped.held(true);
  await runExecutor(dropped.fresh(), [12]);
  dequeueLaunch(dir, KEY); dropped.held(false);
  expect((await reconcileExecutions(dropped.fresh(freshStore())))[0]).toMatchObject({ kind: "review", reasons: ["hold-dropped"] });
  expect(dropped.calls.admit).toBe(1);
  expect(ledgerRows(store)[0]?.state).toBe("failed");
});

test("pause stops new executions and prevents a held launch from draining", async () => {
  const h = harness();
  writeFileSync(join(dir, "pause.json"), "{}");
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("paused");
  expect(store.list()).toEqual([]);
  rmSync(join(dir, "pause.json"));
  h.held(true); await runExecutor(h.fresh(), [12]);
  h.held(false); writeFileSync(join(dir, "pause.json"), "{}");
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("paused");
  expect(h.calls.launch).toBe(0);
  expect(launchQueue(dir)[0]?.key).toBe(KEY);
});

test("a pause that lands while the launch is placed stops before admission, and the same key launches after resume", async () => {
  const h = harness();
  const deps = h.fresh();
  const pausing: ExecutorDeps = { ...deps, place: async (input) => { writeFileSync(join(dir, "pause.json"), "{}"); return deps.place(input); } };
  expect((await runExecutor(pausing, [12]))[0]).toEqual({ taskId: 12, laneKey: KEY, kind: "paused" });
  expect(h.calls.admit).toBe(0);
  expect(store.get("toodo:12/autopilot-admit/1")).toBeUndefined();
  rmSync(join(dir, "pause.json"));
  expect((await runExecutor(h.fresh(), [12]))[0]).toEqual({ taskId: 12, laneKey: KEY, kind: "launched" });
  expect([h.calls.admit, h.calls.launch]).toEqual([1, 1]);
});

test("a scope change while held requires review and removes the queued launch", async () => {
  const h = harness(); h.held(true);
  await runExecutor(h.fresh(), [12]);
  h.task({ description: "A different feature" }); h.held(false);
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]).toMatchObject({ kind: "review", reasons: ["contract-changed"] });
  expect(h.calls.launch).toBe(0);
  expect(ledgerRows(store)[0]?.state).toBe("failed");
  expect(launchQueue(dir)).toEqual([]);
});

test("a changed merge gate is checked again before HOLD drains", async () => {
  const h = harness(); h.held(true);
  await runExecutor(h.fresh(), [12]);
  h.held(false);
  expect((await reconcileExecutions({ ...h.fresh(freshStore()), ciMergeBase: "main" }))[0]).toMatchObject({ kind: "review", reasons: ["merge-base-mismatch"] });
  expect(h.calls.launch).toBe(0);
});

test("a held execution whose stored contract has a guidelines snapshot launches once HOLD is lifted", async () => {
  const h = harness(); h.held(true);
  await runExecutor(h.fresh(), [12]);
  const row = store.get("toodo:12/autopilot-execute/1")!;
  const data = JSON.parse(row.data!) as { contract: object };
  const guidelines = { workspaceId: 7, guidelines: [{ id: 1, workspaceId: 7, kind: "rule", effect: "unrated", body: "A rule", updatedAt: 1 }], hash: "0123456789ab" };
  store.put({ ...row, data: JSON.stringify({ ...data, contract: { ...data.contract, guidelines } }) });
  h.held(false);
  expect(await reconcileExecutions(h.fresh(freshStore()))).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.calls.launch).toBe(1);
});

test("scope changing during start-task stops before admission", async () => {
  const h = harness(); h.changeOnStart();
  expect((await runExecutor(h.fresh(), [12]))[0]).toMatchObject({ kind: "review", reasons: ["contract-changed"] });
  expect([h.calls.start, h.calls.admit, h.calls.launch]).toEqual([1, 0, 0]);
});

test("a dependency re-read refuses an open prerequisite", async () => {
  const h = harness(task({ dependsOn: [3] }));
  h.dependencies([task({ id: 3, status: "in_progress" })]);
  expect((await runExecutor(h.fresh(), [12]))[0]).toMatchObject({ kind: "review", reasons: ["prerequisite-open:3"] });
  expect(h.calls.start).toBe(0);
});

test("a prerequisite added while the worktree is made stops before admission and releases the attempt", async () => {
  const h = harness();
  const deps = h.fresh();
  // The lead adds an unfinished prerequisite right after the start; toodo-server pauses the task back to planned.
  const adding: ExecutorDeps = {
    ...deps,
    makeWorktree: async (...args) => {
      h.task({ status: "planned", dependsOn: [3] });
      h.dependencies([task({ id: 3, status: "in_progress" })]);
      return deps.makeWorktree(...args);
    },
  };
  expect((await runExecutor(adding, [12]))[0]).toMatchObject({ kind: "review", reasons: ["prerequisite-open:3"] });
  expect([h.calls.start, h.calls.admit, h.calls.launch]).toEqual([1, 0, 0]);
  expect(ledgerState(ledgerRows(store), 12, new Set())).toMatchObject({ attempts: 0, last: 1 });
  expect((await runExecutor(h.fresh(), [12]))[0]).toMatchObject({ kind: "review", reasons: ["prerequisite-open:3"] });
  expect(h.calls.admit).toBe(0);
  // The prerequisite is done: the same task (as Toodo shows it now) launches as attempt 2 with no re-arm.
  const again = harness(task({ dependsOn: [3], refs: [...task().refs, `lane:${KEY}`] }), 2);
  again.dependencies([task({ id: 3, status: "done", resolution: "merged" })]);
  expect(await runExecutor(again.fresh(), [12])).toEqual([{ taskId: 12, laneKey: autopilotLaneKey(12, 2), kind: "launched" }]);
  expect([again.calls.admit, again.calls.launch]).toEqual([1, 1]);
});

test("a contract change during worktree creation stops before admission and keeps the attempt", async () => {
  const h = harness();
  const deps = h.fresh();
  const changing: ExecutorDeps = {
    ...deps,
    makeWorktree: async (...args) => { h.task({ description: "A different feature" }); return deps.makeWorktree(...args); },
  };
  expect((await runExecutor(changing, [12]))[0]).toMatchObject({ kind: "review", reasons: ["contract-changed"] });
  expect([h.calls.admit, h.calls.pause]).toEqual([0, 1]);
  expect(ledgerState(ledgerRows(store), 12, new Set()).attempts).toBe(1);
});

/**
 * The harness's Toodo served over the real client's RPC: every request is counted, and `fail(n, status)` answers the
 * n-th one (1-based) with that status once.
 */
const overRpc = (h: ReturnType<typeof harness>) => {
  const sent: string[] = [];
  const failures = new Map<number, number>();
  const tokenFile = join(dir, "toodo-token");
  writeFileSync(tokenFile, "tok\n");
  const deps = (): ExecutorDeps => {
    const base = h.fresh();
    const fetch: ToodoFetch = async (url, init) => {
      sent.push(url.split("/").pop()!);
      const status = failures.get(sent.length);
      if (status) return new Response("{}", { status });
      const args = JSON.parse(init.body as string) as { id?: number; filter?: { ids?: number[] } };
      const reader = base.toodo();
      if (url.endsWith("/get_task_context")) return new Response(JSON.stringify({ code: "unknownCommand" }), { status: 404 });
      const reply = url.endsWith("/get_task") ? await reader.task(args.id!)
        : url.endsWith("/get_workspace") ? { repository: await reader.workspaceRepository(args.id!) }
        : args.filter?.ids ? await reader.tasksByIds(args.filter.ids) : await reader.flaggedTasks();
      return new Response(JSON.stringify(reply), { status: 200 });
    };
    return { ...base, toodo: () => new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch, sleep: async () => {} }) };
  };
  return { deps, sent, fail: (n: number, status: number) => { failures.set(n, status); } };
};

// One launch reads the contract (get_task, list_tasks for prerequisites, get_workspace) four times:
// once to plan it and again before start-task, before placement and before admission. The reservation reads
// list_tasks twice and start-task reads get_task back before and after its write. The brief reads the context once.
// All of it runs under the launch lock.
const LAUNCH_READS_MAX = 4 * 3 + 2 + 2 + 1;

test("one launch reads Toodo at most LAUNCH_READS_MAX times", async () => {
  const h = harness(task({ dependsOn: [3] }));
  h.dependencies([task({ id: 3, status: "done", resolution: "merged" })]);
  const rpc = overRpc(h);
  expect(await runExecutor(rpc.deps(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(rpc.sent.length).toBeLessThanOrEqual(LAUNCH_READS_MAX);
});

test("one 5xx from Toodo under the launch lock is read again and the launch goes on", async () => {
  const h = harness();
  const rpc = overRpc(h);
  rpc.fail(1, 503);
  expect(await runExecutor(rpc.deps(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.calls.launch).toBe(1);
});

test("a lead file the description names but cannot ship stops the task before it starts", async () => {
  const file = join(dir, "briefs", "evidence.md");
  const h = harness(task({ description: `Work from \`${file}\`.` }));
  expect((await runExecutor(h.fresh(), [12]))[0]).toMatchObject({ kind: "review", reasons: [`lane-file-missing:${file}`] });
  expect([h.calls.start, h.calls.admit]).toEqual([0, 0]);
});

test("the launched brief names the plan file a prerequisite's lane left", async () => {
  const plan = join(dir, "research", "ap-3-1", "plan.md");
  mkdirSync(dirname(plan), { recursive: true });
  writeFileSync(plan, "the plan");
  const h = harness(task({ dependsOn: [3] }));
  h.dependencies([task({ id: 3, status: "done", resolution: "completed", refs: ["lane:ap-3-1"] })]);
  expect(await runExecutor({ ...h.fresh(), stateDir: join(dir, "state") }, [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.inputs[0]).toMatchObject({ briefText: expect.stringContaining(`\`${plan}\``) });
});

test("an unmatched research glob in the description does not hold the task", async () => {
  const path = join(dirname(dir), "research", "ap-999-*");
  const h = harness(task({ description: `Use any reports at \`${path}\`.` }));
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect([h.calls.start, h.calls.admit]).toEqual([1, 1]);
});

for (const boundary of ["prepare", "reserve", "start-task", "admit", "settle"]) {
  test(`crash after ${boundary}: fresh executor resumes each effect once`, async () => {
    const h = harness(); h.crashAfter(boundary);
    await runExecutor(h.fresh(), [12]);
    expect(h.crashed()).toBe(true);
    expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("launched");
    expect([h.calls.start, h.calls.admit, h.calls.launch, h.calls.notify]).toEqual([1, 1, 1, 1]);
    expect(ledgerRows(store)).toHaveLength(1);
    expect(row("execute").state).toBe("verified");
  });
}

test("a throw inside an open execution is that task's interrupted result, and the next pass resumes it", async () => {
  const h = harness(); h.crashAfter("start-task");
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "interrupted", reasons: ["crash after start-task"] }]);
  expect(row("execute").state).toBe("planned");
  expect(await runExecutor(h.fresh(freshStore()), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.calls.start).toBe(1);
});

test("an execution row without its required fields is that task's interrupted result naming them, and nothing launches", async () => {
  const h = harness();
  plan(store, T0, { lane: "toodo:12", action: "autopilot-execute", target: "1", data: JSON.stringify({ taskId: 12, title: "older shape" }) });
  expect(await reconcileExecutions(h.fresh())).toEqual([
    { taskId: 12, kind: "interrupted", reasons: ["AUTOPILOT_EXECUTION_MALFORMED toodo:12/autopilot-execute/1 data has no valid laneKey, contract"] },
  ]);
  expect([h.calls.start, h.calls.launch]).toEqual([0, 0]);
});

test("attempted launch with unknown read-back becomes ambiguous and never admits again", async () => {
  const h = harness(); h.held(true);
  await runExecutor(h.fresh(), [12]);
  const data = JSON.parse(row("execute").data!);
  const attempted = plan(store, T0, { lane: "toodo:12", action: "autopilot-admit", target: "1", data: JSON.stringify({ input: data.input, base: "dev" }) });
  store.put({ ...attempted, state: "attempted", attempts: 1 });
  h.held(false);
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("ambiguous");
  await reconcileExecutions(h.fresh(freshStore()));
  await runExecutor(h.fresh(), [12]);
  expect(h.calls.admit).toBe(1); // Only the earlier HOLD admission.
  expect(h.calls.launch).toBe(0);
  expect(h.calls.notify).toBe(1);
  expect(ledgerRows(store)[0]?.state).toBe("ambiguous");
});

/** A restart that interrupted the admit step after the runner registered the lane, still paused on its reservation. */
const interruptedWithLane = async (updatedAt = T0) => {
  const h = harness(); h.held(true);
  await runExecutor(h.fresh(), [12]);
  const attempted = plan(store, T0, { lane: "toodo:12", action: "autopilot-admit", target: "1", data: row("hold").data });
  store.put({ ...attempted, state: "attempted", attempts: 1, updatedAt });
  h.held(false);
  h.lanes.set(KEY, { key: KEY, title: "t", brief: "b", thread: "none", openedAt: new Date(T0).toISOString(), status: "paused", launchReservation: "tok" } as Lane);
  return h;
};

test("an interrupted launch whose lane is registered waits for its read-back, then settles launched without another admission", async () => {
  const h = await interruptedWithLane();
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]).toMatchObject({ taskId: 12, laneKey: KEY, kind: "interrupted" });
  expect(row("admit").state).toBe("attempted");
  expect(row("execute").state).toBe("planned");
  expect(h.calls.notify).toBe(0);
  // The runner's late answer lands: the lane started with STARTUP_OK.
  h.observe("done");
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("launched");
  expect([h.calls.admit, h.calls.launch, h.calls.notify]).toEqual([1, 0, 1]);
  expect(ledgerRows(store)[0]?.state).toBe("verified");
});

test("an interrupted launch whose registered lane never confirms is settled ambiguous after the grace", async () => {
  const h = await interruptedWithLane(T0 - LAUNCH_READBACK_GRACE_MS);
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("ambiguous");
  expect([h.calls.admit, h.calls.launch, h.calls.notify]).toEqual([1, 0, 1]);
});

/** A restart that interrupted the admit step of a first pass, before the lane was reserved. */
const interruptedAdmission = async (updatedAt = T0) => {
  const h = harness();
  const deps = h.fresh();
  const killed = Promise.withResolvers<never>();
  const admitting = Promise.withResolvers<void>();
  // The process dies inside admit: nothing after it runs, so the row stays attempted.
  void runExecutor({ ...deps, admit: () => { admitting.resolve(); return killed.promise; } }, [12]);
  await admitting.promise;
  store.put({ ...row("admit"), updatedAt });
  expect(row("admit").state).toBe("attempted");
  return h;
};
const RESERVED = {
  key: KEY, title: "t", brief: "b", thread: "none", openedAt: new Date(T0).toISOString(), runner: "local",
  status: "paused", launchReservation: "tok",
} as Lane;

test("a launch interrupted before its reservation is launched once under the same key", async () => {
  const h = await interruptedAdmission(); h.neverSent();
  expect(await reconcileExecutions(h.fresh(freshStore()))).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  await reconcileExecutions(h.fresh(freshStore()));
  expect(h.calls).toEqual({ start: 1, admit: 1, launch: 1, blocker: 0, pause: 0, notify: 1, reserve: 1 });
  expect(h.inputs.map((input) => input.key)).toEqual([KEY]);
  expect(h.logs.filter((line) => line.startsWith(`AUTOPILOT_LAUNCH_AGAIN ${KEY}:`))).toHaveLength(1);
  expect(ledgerRows(store).map((op) => [op.target, op.state])).toEqual([["1", "verified"]]);
});

test("an interrupted launch that was never sent waits out a pause, then launches", async () => {
  const h = await interruptedAdmission(); h.neverSent();
  writeFileSync(join(dir, "pause.json"), "{}");
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("paused");
  expect(h.calls.launch).toBe(0);
  rmSync(join(dir, "pause.json"));
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("launched");
  expect(h.calls.launch).toBe(1);
});

test("a refusal recorded by the interrupted admission does not fail the launch that replaces it", async () => {
  const h = await interruptedAdmission(); h.neverSent();
  store.put({ ...row("execute"), data: JSON.stringify({ ...JSON.parse(row("execute").data!), notStarted: true }) });
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("launched");
  expect(h.calls.launch).toBe(1);
});

/** The live launch evidence of a restarted supervisor over a real hub database that knows the local runner. */
const liveEvidence = (h: ReturnType<typeof harness>) => {
  const hub = new RunnerHub({ stateDir: dir, commit: () => true, now: () => T0, monotonic: () => T0, epoch: 1 });
  const hello = hub.hello({
    v: 1, runner: "local", gen: 1, epoch: 0, type: "hello",
    body: { proto: PROTO, label: "local", hostId: "host-a", gen: 1, cmdAck: 0 },
  } as Parameters<RunnerHub["hello"]>[0]);
  expect(hello.ok).toBe(true);
  const flow = depsFor(newWorld(), fakeClock(T0), dir);
  const deps = (): ExecutorDeps => {
    const base = h.fresh(freshStore());
    const { launchNeverSent, observeLaunch, releaseReservation } = liveExecutorDeps(flow, store, () => {}, () => {});
    return {
      ...base, launchNeverSent, releaseReservation,
      readLane: async (key) => (await flow.registry.read(key)) ?? base.readLane(key),
      // The harness launches into its own lanes; before that, the live journal answers.
      observeLaunch: async (input) => (h.calls.launch > 0 ? base.observeLaunch(input) : observeLaunch(input)),
    };
  };
  return { hub, flow, deps, reserve: (over: Partial<Lane> = {}) => flow.registry.write({ ...RESERVED, ...over }) };
};

test("live evidence: a launch interrupted before its reservation is launched once under the same key", async () => {
  const h = await interruptedAdmission();
  const { hub, deps } = liveEvidence(h);
  expect(await reconcileExecutions(deps())).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(h.calls.launch).toBe(1);
  hub.close();
});

test("live evidence: a dead reservation is released and its lane launched once under the same key", async () => {
  const h = await interruptedAdmission();
  const { hub, flow, deps, reserve } = liveEvidence(h);
  await reserve();
  expect(await reconcileExecutions(deps())).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }]);
  expect(await flow.registry.read(KEY)).toBeNull();
  await reconcileExecutions(deps());
  expect([h.calls.admit, h.calls.launch, h.calls.notify]).toEqual([1, 1, 1]);
  hub.close();
});

test("live evidence: a recorded lane.start with no answer keeps the launch pending and reserved", async () => {
  const h = await interruptedAdmission();
  const { hub, flow, deps, reserve } = liveEvidence(h);
  await reserve();
  hub.recordAttempt("local", "lane.start", `lane-start:${KEY}:${T0}`, KEY, {});
  expect((await reconcileExecutions(deps()))[0]).toMatchObject({ laneKey: KEY, kind: "interrupted" });
  expect(row("admit").state).toBe("attempted");
  expect(await flow.registry.read(KEY)).toMatchObject({ launchReservation: "tok" });
  expect(h.calls.admit).toBe(0);
  hub.close();
});

test("live evidence: a lane marked launchUnconfirmed is not launched again", async () => {
  const h = await interruptedAdmission();
  const { hub, flow, deps, reserve } = liveEvidence(h);
  await reserve({ launchUnconfirmed: true });
  expect((await reconcileExecutions(deps()))[0]).toMatchObject({ laneKey: KEY, kind: "interrupted" });
  expect(await flow.registry.read(KEY)).toMatchObject({ launchReservation: "tok", launchUnconfirmed: true });
  expect(h.calls.admit).toBe(0);
  hub.close();
});

test("live evidence: a closed or started lane, a journaled start, and lost records refuse a relaunch", async () => {
  const { hub, flow, reserve } = liveEvidence(harness());
  const { launchNeverSent } = liveExecutorDeps(flow, store, () => {}, () => {});
  const input = taskInput({ key: KEY, done: "closed owner/repo#12" });
  expect(await launchNeverSent(input, T0)).toBe(true);
  expect(await launchNeverSent(input, T0 - RUNNER_JOURNAL_RETENTION_MS)).toBe(false);
  expect(await launchNeverSent({ ...input, machine: "removed" }, T0)).toBe(false);
  await reserve({ pane: "hc:t45" });
  expect(await launchNeverSent(input, T0)).toBe(false);
  await flow.registry.releaseReservation(KEY, "tok");
  const db = new Database(join(dir, HUB_FILE));
  db.run(`CREATE TABLE runner_events (
    position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, line TEXT NOT NULL, at INTEGER NOT NULL
  )`);
  for (const [type, body] of [
    ["lane.started", { key: KEY, pane: "hc:t45", tab: "hc:t45", session: "s1" }],
    ["cmd.result", { cmdId: `lane-start:${KEY}:${T0}`, state: "failed", detail: "refused" }],
  ] as const) {
    const line = `RUNNER_EVENT runner=local seq=1 type=${type} ${JSON.stringify(body)}`;
    db.query("INSERT INTO runner_events (id, line, at) VALUES (?, ?, ?)").run(type, line, T0);
    expect(await launchNeverSent(input, T0)).toBe(false);
    db.run("DELETE FROM runner_events");
  }
  db.close();
  expect(await launchNeverSent(input, T0)).toBe(true);
  await reserve({ status: "closed", closedAt: new Date(T0).toISOString() });
  expect(await launchNeverSent(input, T0)).toBe(false);
  hub.close();
});

/** start_task commits, then its confirmation and every Toodo read time out until `readable` is set. */
const halfStart = async () => {
  const h = harness();
  let unreadable = false;
  let reads = 0;
  const deps = (ops: OperationStore = store): ExecutorDeps => {
    const base = h.fresh(ops);
    return {
      ...base,
      toodo: () => ({ ...base.toodo(), task: async (id) => { reads++; if (unreadable) throw new Error("get_task timed out"); return base.toodo().task(id); } }),
      writer: { ...base.writer, startTask: async (id, opts) => { await base.writer.startTask(id, opts); unreadable = true; throw new Error("get_task timed out"); } },
    };
  };
  expect((await runExecutor(deps(), [12]))[0]?.kind).toBe("ambiguous");
  expect(h.notices.get(`toodo:12/autopilot-notice/1`)).toContain("at start-task, before any lane launched");
  return { h, deps, readable: () => { unreadable = false; }, reads: () => reads };
};
const orphanNotices = (h: ReturnType<typeof harness>) => [...h.notices.values()].filter((line) => line.startsWith("AUTOPILOT_EXECUTOR_ORPHAN "));

test("an ambiguous start with no lane is reported orphaned once it reads back, once across ticks and restarts", async () => {
  const { h, deps, readable } = await halfStart();
  await reconcileExecutions(deps());
  expect(orphanNotices(h)).toEqual([]);
  readable();
  await reconcileExecutions(deps());
  await reconcileExecutions(deps(freshStore()));
  expect(orphanNotices(h)).toHaveLength(1);
  expect(orphanNotices(h)[0]).toContain(`#12 lane=${KEY} Toodo shows the task in_progress with lane:${KEY}`);
  expect(orphanNotices(h)[0]).toContain("dori autopilot rearm 12");
  expect([h.calls.start, h.calls.admit, h.calls.blocker, h.calls.notify]).toEqual([1, 0, 0, 2]);
  expect(row("execute").state).toBe("ambiguous");
});

for (const [name, setup] of [
  ["a registered lane", (h) => { h.lanes.set(KEY, { key: KEY, title: "t", brief: "b", thread: "discord:c/x", openedAt: new Date(T0).toISOString() } as Lane); }],
  ["a queued launch", () => { enqueueLaunch(dir, { key: KEY, title: "t", brief: "b", done: "pr owner/repo autopilot/12", queuedAt: new Date(T0).toISOString(), reasons: ["no room"] }); }],
  ["an admit row", () => { store.put({ ...plan(store, T0, { lane: "toodo:12", action: "autopilot-admit", target: "1" }), state: "attempted" }); }],
  ["a task back in planned", (h) => { h.task({ status: "planned" }); }],
  ["a task without the lane ref", (h) => { h.task({ refs: task().refs }); }],
] as const satisfies readonly (readonly [string, (h: ReturnType<typeof harness>) => void])[]) {
  test(`an ambiguous start with ${name} is not reported orphaned`, async () => {
    const { h, deps, readable } = await halfStart();
    readable(); setup(h);
    await reconcileExecutions(deps());
    expect(orphanNotices(h)).toEqual([]);
  });
}

test("an ambiguous start that read back as not orphaned is not read again on later ticks", async () => {
  const { h, deps, readable, reads } = await halfStart();
  readable(); h.task({ status: "planned" });
  await reconcileExecutions(deps());
  const after = reads();
  await reconcileExecutions(deps());
  await reconcileExecutions(deps(freshStore()));
  expect(reads()).toBe(after);
  expect(orphanNotices(h)).toEqual([]);
});

test("attempted launch with confirmed startup reconciles without another admission", async () => {
  const h = harness(); h.held(true);
  await runExecutor(h.fresh(), [12]);
  const attempted = plan(store, T0, { lane: "toodo:12", action: "autopilot-admit", target: "1", data: row("hold").data });
  store.put({ ...attempted, state: "attempted", attempts: 1 });
  h.observe("done");
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("launched");
  expect(h.calls.admit).toBe(1);
  expect(ledgerRows(store)[0]?.state).toBe("verified");
});

test("positive proof an attempted launch never started fails with one blocker, without retry", async () => {
  const h = harness(); h.held(true);
  await runExecutor(h.fresh(), [12]);
  const attempted = plan(store, T0, { lane: "toodo:12", action: "autopilot-admit", target: "1", data: row("hold").data });
  store.put({ ...attempted, state: "attempted", attempts: 1 });
  h.observe("not-done");
  expect((await reconcileExecutions(h.fresh(freshStore())))[0]?.kind).toBe("failed");
  await reconcileExecutions(h.fresh(freshStore()));
  expect([h.calls.admit, h.calls.blocker, h.calls.notify]).toEqual([1, 1, 1]);
  expect(h.notes[0]?.kind).toBe("blocker");
  expect(launchQueue(dir)).toEqual([]);
});

test("a sandbox refusal proves no startup and records a blocker; uncertain startup stays ambiguous", async () => {
  const h = harness(); h.failAdmission(new SandboxRefusal("SANDBOX_MISSING", KEY, "not installed"));
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("failed");
  expect(h.calls.blocker).toBe(1);
  expect(ledgerRows(store)[0]?.state).toBe("failed");
});

test("a start refused for a missing agent profile fails the attempt at once and tells the lead once", async () => {
  const h = harness(); h.failAdmission(new ProfileRefusal(KEY, "sandboxed", "runner m1 has no agent profile", "add agents.sandboxed"));
  h.observe("unknown");
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("failed");
  for (let i = 1; i < 6; i++) await reconcileExecutions({ ...h.fresh(), now: () => T0 + i * START_RETRY_DELAY_MS });
  expect([h.calls.admit, h.calls.blocker, h.calls.notify]).toEqual([1, 1, 1]);
  expect([...h.notices.values()]).toEqual([expect.stringMatching(/^AUTOPILOT_EXECUTOR_FAILED #12 lane=ap-12-1 .*AGENT_PROFILE_MISSING/)]);
});

const sandboxTimeout = new SandboxRefusal("SANDBOX_UNAVAILABLE", KEY,
  "machine mac-mini refused the sandboxed start (lane.start RUNNER_CMD_FAILED RUNNER_CMD_REJECTED sandbox-unavailable timed out after 30000 ms: lane-sandbox --check)");

test("a start refused by a timed-out sandbox check is admitted again by the same execution once START_RETRY_DELAY_MS has passed", async () => {
  const h = harness(); h.failAdmission(sandboxTimeout);
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("held");
  expect((await reconcileExecutions(h.fresh()))[0]?.kind).toBe("held");
  expect(h.calls.admit).toBe(1);
  h.failAdmission(undefined);
  expect((await reconcileExecutions({ ...h.fresh(), now: () => T0 + START_RETRY_DELAY_MS }))[0]?.kind).toBe("launched");
  expect([h.calls.start, h.calls.admit, h.calls.launch, h.calls.blocker]).toEqual([1, 2, 1, 0]);
  expect(ledgerRows(store)[0]?.state).toBe("verified");
});

test("a start_task toodo-server keeps refusing fails the attempt after START_ATTEMPTS and tells the lead once, even while Toodo takes no blocker", async () => {
  const h = harness();
  let starts = 0;
  let refusing = true;
  const deps = (now: number): ExecutorDeps => {
    const base = h.fresh();
    return { ...base, now: () => now, writer: {
      ...base.writer,
      startTask: async () => { starts++; throw new Error("start_task refused"); },
      reportBlocker: async (id, note) => { if (refusing) throw new Error("report_blocker refused"); return base.writer.reportBlocker(id, note); },
    } };
  };
  expect((await runExecutor(deps(T0), [12]))[0]?.kind).toBe("held");
  expect((await reconcileExecutions(deps(T0)))[0]?.kind).toBe("held");
  expect(starts).toBe(1);
  for (let i = 1; i < 6; i++) await reconcileExecutions(deps(T0 + i * START_RETRY_DELAY_MS));
  expect(starts).toBe(START_ATTEMPTS);
  expect([...h.notices.values()]).toEqual([expect.stringMatching(/^AUTOPILOT_EXECUTOR_FAILED #12 lane=ap-12-1 start-task: .*start_task refused/)]);
  refusing = false;
  await reconcileExecutions(deps(T0 + 6 * START_RETRY_DELAY_MS));
  expect([starts, h.calls.blocker, h.calls.notify, h.calls.launch]).toEqual([START_ATTEMPTS, 1, 1, 0]);
  expect([row("execute").state, ledgerRows(store)[0]?.state]).toEqual(["failed", "failed"]);
});

test("a task whose resume failed before its start runs once more, as attempt 2, only when Resume is pressed again", async () => {
  const asked = task({ pausedAt: T0 / 1000 - 120, resumeRequestedAt: T0 / 1000 - 60 });
  const h = harness(asked);
  const base = h.fresh();
  const changing = { ...base, toodo: () => ({ ...base.toodo(), task: async (id: number) => {
    if (ledgerRows(store).length > 0) h.task({ title: "Renamed meanwhile" });
    return base.toodo().task(id);
  } }) };
  expect((await runExecutor(changing, [12]))[0]?.kind).toBe("review");
  expect(h.calls.notify).toBe(1);
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("review");
  expect(spentResume(ledgerRows(store), asked, new Set())?.target).toBe("1");

  const again = harness({ ...asked, resumeRequestedAt: T0 / 1000 + 60 }, 2);
  const later = { ...again.fresh(), now: () => T0 + 120_000 };
  expect(await runExecutor(later, [12])).toEqual([{ taskId: 12, laneKey: "ap-12-2", kind: "launched" }]);
  await runExecutor(later, [12]);
  expect([again.calls.start, again.calls.launch, ledgerRows(store).length]).toEqual([1, 1, 2]);
});

test("a sandbox check that keeps timing out fails the attempt with a blocker after START_ATTEMPTS starts", async () => {
  const h = harness(); h.failAdmission(sandboxTimeout);
  const results: (string | undefined)[] = [(await runExecutor(h.fresh(), [12]))[0]?.kind];
  for (let i = 1; i < START_ATTEMPTS; i++) results.push((await reconcileExecutions({ ...h.fresh(), now: () => T0 + i * START_RETRY_DELAY_MS }))[0]?.kind);
  expect(results).toEqual([...Array<string>(START_ATTEMPTS - 1).fill("held"), "failed"]);
  expect([h.calls.admit, h.calls.blocker, h.calls.pause]).toEqual([START_ATTEMPTS, 1, 1]);
  expect((await h.fresh().writer.read(12)).status).toBe("planned");
  expect(ledgerRows(store)[0]?.state).toBe("failed");
});

const disconnected = (op: string) => `RUNNER_UNAVAILABLE runner=local disconnected: no admitted connection for ${op}`;

test("a worktree whose runner is disconnected holds the execution until the runner reconnects, then launches it", async () => {
  const h = harness(); h.failWorktree(new Error(disconnected("q.stat"))); h.connected(false);
  expect(await runExecutor(h.fresh(), [12])).toEqual([{ taskId: 12, laneKey: KEY, kind: "held", reasons: [disconnected("q.stat")] }]);
  expect(h.logs).toContain(`AUTOPILOT_RUNNER_WAIT ${KEY} runner=local: ${disconnected("q.stat")}`);
  expect([h.calls.admit, h.calls.blocker, h.calls.pause]).toEqual([0, 0, 0]);
  expect(ledgerRows(store)[0]?.state).not.toBe("failed");
  expect((await h.fresh().writer.read(12)).status).toBe("in_progress");
  expect(await reconcileExecutions(h.fresh())).toEqual([{ taskId: 12, laneKey: KEY, kind: "held", reasons: ["runner local is not connected"] }]);
  expect(h.worktrees.length).toBe(1);
  h.failWorktree(undefined); h.connected(true);
  expect((await reconcileExecutions(h.fresh()))[0]?.kind).toBe("launched");
  expect([h.calls.start, h.calls.admit, h.calls.launch, h.calls.blocker, h.calls.pause]).toEqual([1, 1, 1, 0, 0]);
  expect(ledgerRows(store)[0]?.state).toBe("verified");
});

test("a start refused because its runner is disconnected holds the execution and starts it again once the runner reconnects", async () => {
  const why = `${KEY}: ${disconnected("lane.start")}`;
  const h = harness(); h.failAdmission(new Error(why)); h.connected(false);
  const first = (await runExecutor(h.fresh(), [12]))[0];
  expect(first?.kind).toBe("held");
  expect(h.logs.some((line) => line.startsWith(`AUTOPILOT_RUNNER_WAIT ${KEY} runner=local:`))).toBe(true);
  expect([h.calls.admit, h.calls.blocker, h.calls.pause]).toEqual([1, 0, 0]);
  expect(ledgerRows(store)[0]?.state).not.toBe("failed");
  expect((await reconcileExecutions(h.fresh()))[0]?.kind).toBe("held");
  expect(h.calls.admit).toBe(1);
  h.failAdmission(undefined); h.connected(true);
  expect((await reconcileExecutions(h.fresh()))[0]?.kind).toBe("launched");
  expect([h.calls.start, h.calls.admit, h.calls.launch, h.calls.blocker, h.calls.pause]).toEqual([1, 2, 1, 0, 0]);
  expect(ledgerRows(store)[0]?.state).toBe("verified");
});

test("a start the runner refuses outright still fails the attempt with a blocker and pauses the task", async () => {
  const h = harness(); h.failAdmission(new Error("LANE_OP_FAILED runner=local lane.start refused")); h.observe("not-done");
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("failed");
  expect([h.calls.blocker, h.calls.pause]).toEqual([1, 1]);
  expect((await h.fresh().writer.read(12)).status).toBe("planned");
  expect(ledgerRows(store)[0]?.state).toBe("failed");
});

test("a registered pane without STARTUP_OK is not a verified launch", async () => {
  const h = harness(); h.startup("STARTUP_UNCONFIRMED");
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("ambiguous");
  expect(h.lanes.has(KEY)).toBe(true);
  await reconcileExecutions(h.fresh(freshStore()));
  expect(h.calls.admit).toBe(1);
});

test("validation refusal fails before admission and records a blocker", async () => {
  const h = harness(); h.failValidation();
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("failed");
  expect([h.calls.admit, h.calls.blocker, h.calls.pause]).toEqual([0, 1, 1]);
  expect((await h.fresh().writer.read(12)).status).toBe("planned");
});

test("default-off switch stops new and resumed executions", async () => {
  const h = harness();
  expect(await runExecutor({ ...h.fresh(), config: DEFAULT_AUTOPILOT }, [12])).toEqual([{ taskId: 12, kind: "disabled" }]);
  expect(store.list()).toEqual([]);
  h.held(true); await runExecutor(h.fresh(), [12]);
  expect((await reconcileExecutions({ ...h.fresh(freshStore()), config: DEFAULT_AUTOPILOT }))[0]?.kind).toBe("disabled");
  expect(h.calls.launch).toBe(0);
});

test("a CLI reservation is never adopted by the executor", async () => {
  const h = harness();
  plan(store, T0, { lane: "toodo:12", action: "autopilot-launch", target: "1", data: JSON.stringify({ laneKey: KEY }) });
  expect((await runExecutor(h.fresh(), [12]))[0]?.kind).toBe("refused");
  expect(h.calls.start).toBe(0);
});

test("one task's unreadable Toodo keeps the pass's earlier launch and the tick wakes the lead only for that task", async () => {
  const h = harness();
  const deps = (): ExecutorDeps => {
    const base = h.fresh();
    return { ...base, toodo: () => ({ ...base.toodo(), task: async (id) => { if (id === 13) throw new ToodoUnreadable("get_task timed out"); return base.toodo().task(id); } }) };
  };
  let results: ExecutorResult[] = [];
  const lines: string[] = [];
  const tick = new AutopilotTick({
    tickMs: () => 60_000, executorOn: () => true, now: () => T0, log: () => {}, enqueue: (_id, line) => { lines.push(line); },
    judge: async () => ({ paused: false, slots: 1, verdicts: [12, 13].map((taskId) => ({ taskId, verdict: "LAUNCH" as const, reasons: [] })) }),
    execute: async (ids) => (results = await runExecutor(deps(), ids)),
  });
  await tick.tick();
  expect(results).toEqual([{ taskId: 12, laneKey: KEY, kind: "launched" }, { taskId: 13, kind: "error", reasons: ["get_task timed out"] }]);
  expect(h.logs).toContain("AUTOPILOT_EXECUTOR_ERROR #13 get_task timed out");
  expect(lines).toEqual(["AUTOPILOT_READY #13 slots=1"]);
});

test("a failed execution never runs again by itself; once the owner re-arms it, the next tick runs attempt 2", async () => {
  const first = harness(); first.failValidation();
  expect((await runExecutor(first.fresh(), [12]))[0]?.kind).toBe("failed");
  expect((await runExecutor(first.fresh(), [12]))[0]?.kind).toBe("failed");
  expect(first.calls.start).toBe(1);
  settleOperation(store, T0, plan(store, T0, { lane: "toodo:12", action: "autopilot-rearm", target: "1", data: "{}" }).id, "verified", "re-armed");
  const again = harness(task(), 2);
  expect(await runExecutor(again.fresh(), [12])).toEqual([{ taskId: 12, laneKey: "ap-12-2", kind: "launched" }]);
  expect(again.inputs[0]?.key).toBe("ap-12-2");
  expect(ledgerRows(store).filter((op) => op.action === "autopilot-launch").map((op) => [op.target, op.state])).toEqual([["1", "failed"], ["2", "verified"]]);
});

test("a review before any reservation does not use up the attempt; the next tick launches attempt 2", async () => {
  const prerequisite = (status: ToodoTask["status"], resolution: ToodoTask["resolution"]) => [task({ id: 3, status, resolution })];
  const first = harness(task({ dependsOn: [3] }));
  first.dependencies(prerequisite("done", "merged"));
  const noRoom = (): ExecutorDeps => ({ ...first.fresh(), hosts: async () => ({ defaultMachine: "local", machines: new Map([["local", { ok: true, slots: 0 }]]), targets: new Map() }) });
  expect((await runExecutor(noRoom(), [12]))[0]?.kind).toBe("refused");
  expect(store.get("toodo:12/autopilot-execute/1")?.state).toBe("planned");
  first.dependencies(prerequisite("in_progress", null));
  expect((await reconcileExecutions(first.fresh()))[0]).toMatchObject({ kind: "review", reasons: ["prerequisite-open:3"] });
  expect(store.get("toodo:12/autopilot-execute/1")?.state).toBe("failed");
  expect(ledgerRows(store)).toEqual([]);
  const again = harness(task({ dependsOn: [3] }), 2);
  again.dependencies(prerequisite("done", "merged"));
  expect(await runExecutor(again.fresh(), [12])).toEqual([{ taskId: 12, laneKey: "ap-12-2", kind: "launched" }]);
  expect(ledgerRows(store).map((op) => [op.target, op.state])).toEqual([["2", "verified"]]);
  expect(await runExecutor(again.fresh(freshStore()), [12])).toEqual([{ taskId: 12, laneKey: "ap-12-2", kind: "launched" }]);
  expect(again.calls.admit).toBe(1);
});

test("a review after the reservation uses up the attempt; the paused task runs again as attempt 2 with its changed contract", async () => {
  const h = harness(); h.changeOnStart();
  expect((await runExecutor(h.fresh(), [12]))[0]).toMatchObject({ kind: "review", reasons: ["contract-changed"] });
  // The review paused the started task back to planned, so the reservation no longer refuses it.
  expect([h.calls.start, h.calls.launch, h.calls.pause]).toEqual([1, 0, 1]);
  expect((await h.fresh().writer.read(12)).status).toBe("planned");
  expect((await runExecutor(h.fresh(), [12]))[0]).toMatchObject({ laneKey: "ap-12-2" });
  expect(ledgerRows(store).filter((op) => op.action === "autopilot-launch").map((op) => [op.target, op.state])[0]).toEqual(["1", "failed"]);
  expect(ledgerRows(store).some((op) => op.action === "autopilot-rearm")).toBe(false);
});

test("a failed execution the owner paused stays done; once a wait set after the pause ends, the next tick runs attempt 2 without a re-arm", async () => {
  const first = harness(); first.failValidation();
  expect((await runExecutor(first.fresh(), [12]))[0]?.kind).toBe("failed");
  const pausedAt = T0 / 1000 + 60;
  expect((await runExecutor(harness(task({ pausedAt })).fresh(), [12]))[0]?.kind).toBe("failed");
  expect((await runExecutor(harness(task({ pausedAt, waitSetAt: pausedAt, wait: { until: pausedAt + 3600, status: "planned" } })).fresh(), [12]))[0]?.kind).toBe("failed");
  const again = harness(task({ pausedAt, waitSetAt: pausedAt }), 2);
  expect(await runExecutor(again.fresh(), [12])).toEqual([{ taskId: 12, laneKey: "ap-12-2", kind: "launched" }]);
  expect(ledgerRows(store).filter((op) => op.action === "autopilot-launch").map((op) => [op.target, op.state])).toEqual([["1", "failed"], ["2", "verified"]]);
});

for (const startup of ["STARTUP_OK", "STARTUP_UNCONFIRMED"]) {
  test(`a lane its owner ends while it starts keeps its settled attempt on ${startup}, with nothing for the lead`, async () => {
    const h = harness(), deps = h.fresh();
    await runExecutor({ ...deps, admit: async (launch, placed) => {
      const launched = await deps.admit(launch, placed);
      settleLaneOutcome(store, T0, KEY, "ended by its owner", true);
      markOwnerEnd(store, T0, 12);
      return launched.kind === "launched" ? { ...launched, startup } : launched;
    } }, [12]);
    expect(ledgerRows(store).map((op) => [op.state, op.detail])).toEqual([["failed", `lane ${KEY} closed without finishing: ended by its owner`]]);
    expect([h.calls.notify, h.calls.blocker, h.calls.pause]).toEqual([0, 0, 0]);
    expect(store.list({ states: ["planned", "attempted"] })).toEqual([]);
  });
}

test("ending the lane and marking the task again launches exactly one attempt each time, and nothing before it is marked", async () => {
  expect((await runExecutor(harness().fresh(), [12]))[0]?.kind).toBe("launched");
  for (const round of [1, 2, 3, 4]) {
    const at = T0 + round * 60_000, pausedAt = at / 1000;
    markOwnerEnd(store, at, 12);
    settleLaneOutcome(store, at, `ap-12-${round}`, "ended by its owner", true);
    const unmarked = harness(task({ pausedAt, autopilot: false, description: `round ${round}` }), round + 1);
    await runExecutor(unmarked.fresh(), [12]);
    expect(unmarked.calls.launch).toBe(0);
    const marked = harness(task({ pausedAt, autopilotAt: pausedAt + 10 }), round + 1);
    expect(await runExecutor(marked.fresh(), [12])).toEqual([{ taskId: 12, laneKey: `ap-12-${round + 1}`, kind: "launched" }]);
    await runExecutor(marked.fresh(), [12]);
    expect(marked.calls.launch).toBe(1);
  }
  expect(ledgerRows(store).filter((op) => op.action === "autopilot-launch").map((op) => op.target)).toEqual(["1", "2", "3", "4", "5"]);
});

test("the live launch read-back takes the runner's lane.started over a later failed lane.start answer when the lane holds its pane", async () => {
  // The journal of a runner restarted mid-start: its lane.started landed, then it answered the start failed.
  const hub = new Database(join(dir, HUB_FILE), { create: true });
  hub.run("CREATE TABLE runner_events (position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, line TEXT NOT NULL, at INTEGER NOT NULL)");
  const journal = (seq: number, type: string, body: unknown) =>
    hub.query("INSERT INTO runner_events (id, line, at) VALUES (?, ?, ?)").run(`e${seq}`, `RUNNER_EVENT runner=local seq=${seq} type=${type} ${JSON.stringify(body)}`, T0);
  journal(1, "lane.started", { key: KEY, pane: "hc:t45", tab: "hc:t45", session: "s1" });
  journal(2, "cmd.result", { cmdId: `lane-start:${KEY}:${T0}`, state: "failed", detail: "lane.start interrupted lane.start; observed absent" });
  hub.close();
  const flow = depsFor(newWorld(), fakeClock(T0), dir);
  const observe = liveExecutorDeps(flow, store, () => {}, () => {}).observeLaunch;
  const input = taskInput({ key: KEY, done: "closed owner/repo#12" });
  const register = (lane: Partial<Lane>) => flow.registry.update(KEY, () => ({ key: KEY, title: "t", thread: "none", brief: "/b.md", done: input.done, openedAt: "x", runner: "local", ...lane }));
  await register({ pane: "hc:t45" });
  expect(await observe(input)).toBe("done");
  // A reservation still waiting for its runner is not yet the launch's: the failed answer cannot be read either way.
  await register({ pane: "hc:t45", status: "paused", launchReservation: "tok" });
  expect(await observe(input)).toBe("unknown");
  await register({});
  expect(await observe(input)).toBe("not-done");
});
