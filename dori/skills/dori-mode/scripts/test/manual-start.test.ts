import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { deliverLaneMessage, queueSteering } from "../src/ci-follow.ts";
import { closeLane } from "../src/done-flow.ts";
import { closedWorktreeSweep } from "../src/closed-cleanup.ts";
import { freshnessTick } from "../src/freshness.ts";
import { LaneOpsError, type StartInput } from "../src/lane-ops.ts";
import { openLaneMessages } from "../src/lane-messages.ts";
import { discardManualLane, endManualLane, manualLaneKey, type ManualStartDeps, startManualLane, sweepManualLanes } from "../src/manual-start.ts";
import { SqliteOperations } from "../src/operations.ts";
import type { Lane } from "../src/registry.ts";
import { HUB_FILE } from "../src/runner/hub.ts";
import { closedLanesOf } from "../src/runner/cleanup.ts";
import { launchQueue } from "../src/routing.ts";
import { depsFor, fakeClock, newWorld, storePath, withState } from "./fakes.ts";
import { enrollRunners } from "./runner-guard-world.ts";

const T0 = Date.parse("2026-12-03T09:00:00Z");
const REQUEST = "req-0001-abcdef", OTHER = "req-0002-abcdef";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const world = () => {
  const state = withState();
  cleanups.push(state.done);
  storePath(state.dir);
  const w = newWorld(), clock = fakeClock(T0);
  const base = depsFor(w, clock, state.dir, { placement: { defaultMachine: "local", fallback: [], maxLanes: { local: 20 } } });
  const deps: ManualStartDeps = { ...base, manualTask: async (task) => (task === 42 ? { title: "Fix the login form", machine: null, repository: null } : undefined) };
  const starts = () => w.ops.filter((o) => o.op === "start").map((o) => o.args as StartInput);
  return { state, w, clock, deps, starts };
};

test("a manual start launches one sandboxed lane with no keywords or session, records the marker and links no task", async () => {
  const h = world();
  const reply = await startManualLane(h.deps, { task: 42, requestId: REQUEST });
  const key = manualLaneKey(42, REQUEST);
  expect(key).toMatch(/^wm-42-[0-9a-f]{10}$/);
  expect(reply).toEqual({ outcome: "staged", laneKey: key });
  const [start, ...more] = h.starts();
  expect(more).toEqual([]);
  expect(start).toMatchObject({ key, sandbox: true, keywords: "", done: "", webManual: true });
  expect(start?.session).toBeUndefined();
  const lane = await h.deps.registry.read(key);
  expect(lane).toMatchObject({ webManual: true, manualRequest: REQUEST, task: 42, done: "", pane: `w-${key}:p1` });
  expect(lane?.taskCreated).toBeUndefined();
  expect(readFileSync(lane!.brief, "utf8")).toContain("Toodo task #42");
});

/** The world with a workspace repository; with `checkout`, the local runner reports a checkout of acme/app and the worktree root /wt. */
const repoWorld = (checkout: boolean) => {
  const h = world();
  if (checkout) {
    enrollRunners(h.state.dir, "local");
    const db = new Database(join(h.state.dir, HUB_FILE));
    db.query("UPDATE runners SET workspaces = ? WHERE label = ?").run(JSON.stringify({ declared: [{ repo: "acme/app", path: "/repos/app" }], detected: [], worktreeRoot: "/wt" }), "local");
    db.close();
  }
  // `exists` answers no path, so the worktree is made fresh.
  const deps: ManualStartDeps = { ...h.deps, ops: { ...h.deps.ops, exists: async (_m, paths) => paths.map(() => false) }, manualTask: async () => ({ title: "Fix the login form", machine: null, repository: "https://github.com/acme/app" }) };
  const git = () => h.w.ops.filter((o) => o.op === "git").map((o) => o.args);
  return { ...h, deps, git };
};

test("a workspace with a repository starts the lane in its own worktree on the placed machine", async () => {
  const h = repoWorld(true);
  const key = manualLaneKey(42, REQUEST);
  expect(await startManualLane(h.deps, { task: 42, requestId: REQUEST })).toEqual({ outcome: "staged", laneKey: key });
  expect(h.git()).toEqual([
    { op: "fetch-branch", root: "/repos/app", remote: "origin", branch: "dev" },
    { op: "worktree-add", root: "/repos/app", path: `/wt/app-${key}`, ref: "refs/remotes/origin/dev" },
  ]);
  expect(h.starts().map((s) => s.cwd)).toEqual([`/wt/app-${key}`]);
});

test("a repository whose worktree cannot be made fails with the next step and launches nothing", async () => {
  const h = repoWorld(false);
  const reply = await startManualLane(h.deps, { task: 42, requestId: REQUEST });
  expect(reply.outcome).toBe("failed");
  expect(reply).toMatchObject({ detail: expect.stringContaining("add a checkout of acme/app to machine local's runner (dori placement lists them) or clear the workspace repository, then start the task again") });
  expect(h.starts()).toEqual([]);
  expect(h.git()).toEqual([]);
  expect(await h.deps.registry.read(manualLaneKey(42, REQUEST))).toBeNull();
});

test("a manual worktree reports the dependency error instead of staging an idle agent", async () => {
  const h = repoWorld(true);
  const reply = await startManualLane({ ...h.deps, ops: {
    ...h.deps.ops, exists: async (_m, paths) => paths.map((p) => p.endsWith("bun.lock")),
    worktreeJob: () => async () => ({ code: 1, out: "", err: "frozen lockfile mismatch" }),
  } }, { task: 42, requestId: REQUEST });
  expect(reply).toMatchObject({ outcome: "failed", detail: expect.stringContaining("frozen lockfile mismatch") });
  expect(h.starts()).toEqual([]);
});

test("manual dependency setup uses the time remaining after placement, not the unattended job budget", async () => {
  const h = repoWorld(true);
  const reply = await startManualLane({ ...h.deps, ops: {
    ...h.deps.ops, exists: async (_m, paths) => {
      if (paths.some((p) => p.endsWith("package-lock.json"))) h.clock.at += 30_000;
      return paths.map((p) => p.endsWith("package-lock.json"));
    },
    worktreeJob: () => async () => ({ code: 124, out: "", err: "", timedOut: true }),
  } }, { task: 42, requestId: REQUEST });
  expect(reply).toMatchObject({ outcome: "failed", detail: expect.stringContaining("timed out after 65 seconds") });
  expect(h.starts()).toEqual([]);
});

test("an admission failure with no lane registered removes the worktree this call made", async () => {
  const h = repoWorld(true);
  const key = manualLaneKey(42, REQUEST);
  expect((await startManualLane({ ...h.deps, which: () => null }, { task: 42, requestId: REQUEST })).outcome).toBe("failed");
  expect(h.git().map((g) => (g as { op: string }).op)).toEqual(["fetch-branch", "worktree-add", "worktree-remove"]);
  expect(h.git().at(-1)).toMatchObject({ path: `/wt/app-${key}` });
});

test("a workspace without a repository starts in the runner's default folder, with no worktree", async () => {
  const h = world();
  await startManualLane(h.deps, { task: 42, requestId: REQUEST });
  expect(h.starts().map((s) => s.cwd)).toEqual([undefined]);
  expect(h.w.ops.some((o) => o.op === "git")).toBe(false);
});

test("a retry of the same request answers its lane again, and a new request reuses the live lane and owns its discard", async () => {
  const h = world();
  const key = manualLaneKey(42, REQUEST);
  await startManualLane(h.deps, { task: 42, requestId: REQUEST });
  expect(await startManualLane(h.deps, { task: 42, requestId: REQUEST })).toEqual({ outcome: "staged", laneKey: key });
  expect(await startManualLane(h.deps, { task: 42, requestId: OTHER })).toEqual({ outcome: "staged", laneKey: key });
  expect(h.starts()).toHaveLength(1);
  expect((await h.deps.registry.read(key))?.manualRequest).toBe(OTHER);
  expect(await discardManualLane(h.deps, { laneKey: key, requestId: REQUEST })).toEqual({ outcome: "closed" });
  expect((await h.deps.registry.read(key))?.closedAt).toBeUndefined();
  expect(await discardManualLane(h.deps, { laneKey: key, requestId: OTHER })).toEqual({ outcome: "closed" });
  expect((await h.deps.registry.read(key))?.closedAt).toBeDefined();
  expect(h.w.ops.filter((o) => o.op === "close").map((o) => o.key)).toEqual([key]);
});

test("a machine without room answers held and queues nothing; an unreadable task or a missing sandbox fails with nothing started", async () => {
  const h = world();
  h.w.runnerDown = true;
  expect((await startManualLane(h.deps, { task: 42, requestId: REQUEST })).outcome).toBe("held");
  expect(launchQueue(h.state.dir)).toEqual([]);
  h.w.runnerDown = false;
  expect(await startManualLane(h.deps, { task: 7, requestId: REQUEST })).toEqual({ outcome: "failed", detail: "task #7 or its workspace is not in Toodo" });
  const unsandboxed = await startManualLane({ ...h.deps, which: () => null }, { task: 42, requestId: REQUEST });
  expect(unsandboxed.outcome).toBe("failed");
  expect(h.starts()).toEqual([]);
  expect(await h.deps.registry.read(manualLaneKey(42, REQUEST))).toBeNull();
  expect((await startManualLane(h.deps, { task: 42, requestId: "bad id" })).outcome).toBe("failed");
});

test("owner end closes only the named task's manual lane and excludes its work from cleanup", async () => {
  const h = world();
  const key = manualLaneKey(42, REQUEST);
  await startManualLane(h.deps, { task: 42, requestId: REQUEST });
  await h.deps.registry.patch(key, { worktrees: [`${h.deps.config.worktreeRoot}/kept`] });
  const manual = (await h.deps.registry.open())[0]!;
  await h.deps.registry.write({ ...manual, key: "plain-42", webManual: undefined });
  expect((await endManualLane(h.deps, { task: 42, laneKey: "plain-42" }, "owner")).outcome).toBe("failed");
  expect((await endManualLane(h.deps, { task: 7, laneKey: key }, "owner")).outcome).toBe("failed");
  expect(await endManualLane(h.deps, { task: 42, laneKey: key }, "owner")).toEqual({ outcome: "ended" });
  expect(await endManualLane(h.deps, { task: 42, laneKey: key }, "owner")).toEqual({ outcome: "ended" });
  expect((await h.deps.registry.open()).map((lane) => lane.key)).toEqual(["plain-42"]);
  expect(h.w.ops.filter((op) => op.op === "close").map((op) => op.key)).toEqual([key]);
  const archived = await h.deps.registry.archived();
  expect(closedLanesOf(archived, undefined)).toEqual([]);
  expect(await closedWorktreeSweep(h.deps, archived[0]!)).toEqual([]);
});

test("the viewer-independent sweep closes only on confirmed pane absence", async () => {
  const h = world();
  const key = manualLaneKey(42, REQUEST);
  await startManualLane(h.deps, { task: 42, requestId: REQUEST });
  await sweepManualLanes(h.deps);
  expect((await h.deps.registry.open()).map((lane) => lane.key)).toEqual([key]);
  h.w.panes = [];
  const ended: string[] = [];
  const deps = {
    ...h.deps,
    ops: { ...h.deps.ops, webTerminal: async () => { throw new LaneOpsError("LANE_OP_FAILED", "local", `RUNNER_WEB_TERMINAL_GONE ${key}`); } },
    manualLaneEnded: (end: { laneKey: string }, cause: string) => { ended.push(`${end.laneKey}:${cause}`); },
  };
  await sweepManualLanes(deps);
  expect(await deps.registry.open()).toEqual([]);
  expect(ended).toEqual([`${key}:exited`]);
  expect(h.w.ops.filter((op) => op.op === "close").map((op) => op.key)).toEqual([key]);
  expect(h.starts()).toHaveLength(1);
});

test("a start that is not idle-ready closes its candidate and fails; an ambiguous one keeps the key reserved and unconfirmed", async () => {
  const h = world();
  const failedKey = manualLaneKey(42, REQUEST);
  h.w.startResult = { pane: "w-x:p1", tab: "", startup: { verdict: "error", detail: "no ready agent status" } };
  expect((await startManualLane(h.deps, { task: 42, requestId: REQUEST })).outcome).toBe("failed");
  expect((await h.deps.registry.read(failedKey))?.closedAt).toBeDefined();
  h.w.startResult = undefined;
  const ambiguous = { ...h.deps, ops: { ...h.deps.ops, start: async () => { throw new LaneOpsError("LANE_OP_AMBIGUOUS", "local", "no answer in time"); } } };
  const key = manualLaneKey(42, OTHER);
  const first = await startManualLane(ambiguous, { task: 42, requestId: OTHER });
  expect(first).toMatchObject({ outcome: "unconfirmed", laneKey: key });
  expect((await h.deps.registry.read(key))?.launchReservation).toBeDefined();
  expect(await startManualLane(h.deps, { task: 42, requestId: OTHER })).toMatchObject({ outcome: "unconfirmed", laneKey: key });
  expect(h.starts()).toHaveLength(1);
});

test("the supervisor never nudges or types queued steering into a web-manual lane, and its close checks no Done line", async () => {
  const h = world();
  const lane = (key: string, patch: Partial<Lane> = {}): Lane => ({
    key, title: key, thread: "none", brief: "/b.md", done: "closed acme/app#1", openedAt: new Date(T0).toISOString(), status: "working",
    pane: `${key}:p1`, reportVia: "cli", ...patch,
  });
  const plain = lane("plain-1"), manual = lane("wm-42-0123456789", { webManual: true, manualRequest: REQUEST, task: 42, done: "" });
  for (const l of [plain, manual]) {
    await h.deps.registry.write(l);
    h.w.panes.push({ pane_id: l.pane!, workspace_id: "w", agent: "omo", agent_status: "idle" });
  }
  h.clock.at = T0 + 60 * 60_000;
  await freshnessTick(h.deps);
  const ops = new SqliteOperations(storePath(h.state.dir)), messages = openLaneMessages(h.deps.config);
  cleanups.push(() => { ops.close(); messages.close(); });
  for (const l of [plain, manual]) {
    const queued = queueSteering(messages, h.clock.at, l, { id: `steer-${l.key}`, subject: `${l.key} steer`, text: "[LEAD] continue" });
    await deliverLaneMessage(h.deps, ops, messages, l, queued);
  }
  expect([...new Set(h.w.ops.filter((o) => o.op === "send").map((o) => o.key))]).toEqual(["plain-1"]);
  expect(messages.get(`steer-${manual.key}`)).toMatchObject({ state: "queued", blocked: "web-manual lane, driven by its owner" });
  const closed = await closeLane(h.deps, manual, "owner finished");
  expect(closed.closed).toBe(true);
  expect(closed.lines).toContain(`SIGNAL SKIPPED ${manual.key}: web-manual lane, its owner completes the task`);
});
