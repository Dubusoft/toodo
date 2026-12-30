import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { deliverLaneMessage, queueSteering } from "../src/ci-follow.ts";
import { closeLane } from "../src/done-flow.ts";
import { freshnessTick } from "../src/freshness.ts";
import { LaneOpsError, type StartInput } from "../src/lane-ops.ts";
import { openLaneMessages } from "../src/lane-messages.ts";
import { endLane, sweepManualLanes } from "../src/lane-end.ts";
import { answerLane } from "../src/lane-answer.ts";
import { sendToLane } from "../src/lane-send.ts";
import { ULW_CONTEXT_RULE } from "../src/launch-footer.ts";
import { discardManualLane, laneMachines, manualLaneKey, type ManualStartDeps, startManualLane, workspaceLaneKey } from "../src/manual-start.ts";
import { attachOwnerFile, ownerFileName } from "../src/owner-file.ts";
import { SqliteOperations } from "../src/operations.ts";
import type { Lane } from "../src/registry.ts";
import { HUB_FILE } from "../src/runner/hub.ts";
import { launchQueue } from "../src/routing.ts";
import { depsFor, fakeClock, newWorld, storePath, terminalGone, withState } from "./fakes.ts";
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
  expect(start?.briefText).not.toContain(ULW_CONTEXT_RULE);
  const lane = await h.deps.registry.read(key);
  expect(lane).toMatchObject({ webManual: true, manualRequest: REQUEST, task: 42, done: "", pane: `w-${key}:p1` });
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

/** `h` with workspace 3 to open lanes in, without a task. */
const inWorkspace = (h: { readonly deps: ManualStartDeps }, repository: string | null, machine: string | null = null): ManualStartDeps => ({
  ...h.deps, manualTask: async () => { throw new Error("no task is read"); },
  manualWorkspace: async (id) => (id === 3 ? { title: "Notes", machine, repository } : undefined),
});

test("a lane opened in a workspace records the workspace and no task, and each request opens its own", async () => {
  const h = world(), deps = inWorkspace(h, null);
  const key = workspaceLaneKey(3, REQUEST), other = workspaceLaneKey(3, OTHER);
  expect(await startManualLane(deps, { workspace: 3, requestId: REQUEST })).toEqual({ outcome: "staged", laneKey: key });
  expect(await startManualLane(deps, { workspace: 3, requestId: REQUEST })).toEqual({ outcome: "staged", laneKey: key });
  expect(await startManualLane(deps, { workspace: 3, requestId: OTHER })).toEqual({ outcome: "staged", laneKey: other });
  expect(h.starts().map((s) => ({ key: s.key, cwd: s.cwd, webManual: s.webManual, keywords: s.keywords, sandbox: s.sandbox }))).toEqual(
    [key, other].map((k) => ({ key: k, cwd: undefined, webManual: true, keywords: "", sandbox: true })));
  const lane = await h.deps.registry.read(key);
  expect(lane).toMatchObject({ webManual: true, workspace: 3, title: "Notes", done: "" });
  expect(lane?.task).toBeUndefined();
  enrollRunners(h.state.dir, "local", "mac-mini");
  const db = new Database(join(h.state.dir, HUB_FILE));
  // Placement counts only a runner heard from by the wall clock (launch-service.ts placementReports).
  db.query("UPDATE runners SET lastHeartbeatAt = ?, workspaces = ?").run(Date.now(), JSON.stringify({ declared: [], detected: [] }));
  db.close();
  const pinned = await startManualLane(inWorkspace(h, null, "mac-mini"), { workspace: 3, requestId: "req-0003-abcdef" });
  expect(pinned.outcome).toBe("staged");
  expect(h.starts().at(-1)?.machine).toBe("mac-mini");
  expect(await startManualLane(deps, { workspace: 4, requestId: REQUEST })).toEqual({ outcome: "failed", detail: "workspace 4 is not in Toodo" });
});

test("a lane opened in a workspace is prepared as a started task's is, or says which part failed and starts nowhere else", async () => {
  const h = repoWorld(true), key = workspaceLaneKey(3, REQUEST);
  const deps = { ...inWorkspace(h, "acme/app"), ops: h.deps.ops };
  const broken = await startManualLane({ ...deps, ops: {
    ...deps.ops, exists: async (_m, paths) => paths.map((p) => p.endsWith("bun.lock")),
    worktreeJob: () => async () => ({ code: 1, out: "", err: "frozen lockfile mismatch" }),
  } }, { workspace: 3, requestId: OTHER });
  expect(broken).toMatchObject({ outcome: "failed", cause: "install", detail: expect.stringContaining("frozen lockfile mismatch") });
  const absent = await startManualLane({ ...inWorkspace(h, "acme/absent"), ops: h.deps.ops }, { workspace: 3, requestId: OTHER });
  expect(absent).toMatchObject({ outcome: "failed", cause: "worktree", detail: expect.stringContaining("then open the lane again") });
  expect(h.starts()).toEqual([]);
  h.w.ops.length = 0;
  expect(await startManualLane(deps, { workspace: 3, requestId: REQUEST })).toEqual({ outcome: "staged", laneKey: key });
  expect(h.git()).toEqual([
    { op: "fetch-branch", root: "/repos/app", remote: "origin", branch: "dev" },
    { op: "worktree-add", root: "/repos/app", path: `/wt/app-${key}`, ref: "refs/remotes/origin/dev" },
  ]);
  expect(h.starts().map((s) => s.cwd)).toEqual([`/wt/app-${key}`]);
});

/**
 * `repoWorld` with four more runners: "ready" and "full" have acme/app, "full" with no memory left, "gone" lost its
 * connection after it reported the repository too, and "bare" has no checkout.
 */
const machinesWorld = () => {
  const h = repoWorld(true);
  enrollRunners(h.state.dir, "ready", "full", "gone", "bare");
  const db = new Database(join(h.state.dir, HUB_FILE));
  const report = (declared: unknown[]) => JSON.stringify({ declared, detected: [], worktreeRoot: "/wt" });
  const now = Date.now();
  const row = db.query("UPDATE runners SET lastHeartbeatAt = ?, workspaces = ? WHERE label = ?");
  for (const label of ["local", "ready", "full"]) row.run(now, report([{ repo: "acme/app", path: "/repos/app" }]), label);
  row.run(1, report([{ repo: "acme/app", path: "/repos/app" }]), "gone");
  row.run(now, report([]), "bare");
  db.close();
  const { observeMachine } = h.deps.ops;
  const deps: ManualStartDeps = { ...h.deps, ops: { ...h.deps.ops, observeMachine: async (machine, opts) => {
    if (machine === "gone") throw new LaneOpsError("RUNNER_UNAVAILABLE", machine, "disconnected");
    const seen = await observeMachine(machine, opts);
    return machine === "full" ? { ...seen, sample: { ...seen.sample, memFreePct: 0 } } : seen;
  } } };
  return { ...h, deps };
};

test("each workspace is told where its lane opens and why a machine cannot open one, as a start places it", async () => {
  const h = machinesWorld();
  const [repo, plain, lost] = await laneMachines(h.deps, { workspaces: [
    { id: 3, machine: "ready", repository: "acme/app" }, { id: 4, machine: null, repository: null }, { id: 5, machine: "gone", repository: null },
  ] });
  const codes = (at: typeof repo) => Object.fromEntries(at!.machines.map(({ label, blocked }) => [label, blocked?.code ?? null]));
  expect([repo?.machine, codes(repo)]).toEqual(["ready", { local: null, ready: null, full: "no-room", gone: "disconnected", bare: "no-repository" }]);
  expect([plain?.machine, codes(plain)]).toEqual(["local", { local: null, ready: null, full: "no-room", gone: "disconnected", bare: null }]);
  // A workspace's own machine is only preferred: while it is away the lane opens on the default one.
  expect(lost?.machine).toBe("local");
  expect(h.starts()).toEqual([]);
  expect(h.w.ops.filter((o) => o.op === "observeMachine")).toHaveLength(4);
  expect((await startManualLane(inWorkspace(h, null, "gone"), { workspace: 3, requestId: REQUEST })).outcome).toBe("staged");
  expect(h.starts().at(-1)?.machine).toBeUndefined();
});

test("a lane whose workspace machine has no room opens where the repository is, and nowhere when no such machine has room", async () => {
  const h = machinesWorld();
  // The default machine is the one without the repository.
  const at = (maxLanes: Record<string, number>): ManualStartDeps => ({ ...h.deps, config: { ...h.deps.config, placement: { ...h.deps.config.placement, defaultMachine: "bare", maxLanes } } });
  const shown = async (deps: ManualStartDeps, machine: string, repository: string | null) => (await laneMachines(deps, { workspaces: [{ id: 3, machine, repository }] }))[0]?.machine;
  const open = (deps: ManualStartDeps, machine: string, repository: string | null, requestId: string) => startManualLane({ ...inWorkspace(h, repository, machine), config: deps.config, ops: deps.ops }, { workspace: 3, requestId });
  // This host and ready each have room for one lane: the first two lanes take them, and the third is held.
  const tight = at({ local: 1, ready: 1 });
  expect(await shown(tight, "full", "acme/app")).toBe("local");
  expect(await shown(tight, "gone", "acme/app")).toBe("local");
  expect((await open(tight, "gone", "acme/app", "req-1001-abcdef")).outcome).toBe("staged");
  expect(await shown(tight, "full", "acme/app")).toBe("ready");
  expect((await open(tight, "full", "acme/app", "req-1002-abcdef")).outcome).toBe("staged");
  expect(await shown(tight, "full", "acme/app")).toBe("full");
  expect(await open(tight, "full", "acme/app", "req-1003-abcdef")).toMatchObject({ outcome: "held", detail: expect.stringContaining("machine=full") });
  // A lane that needs no repository still moves to the default machine.
  expect(await shown(tight, "full", null)).toBe("bare");
  expect((await open(tight, "full", null, "req-1004-abcdef")).outcome).toBe("staged");
  expect(h.starts().map((s) => s.machine)).toEqual([undefined, "ready", "bare"]);
});

test("a lane opens on the machine its owner picked or on none, and one without room gets no worktree", async () => {
  const h = machinesWorld(), deps = inWorkspace(h, "acme/app", "local");
  expect(await startManualLane(deps, { workspace: 3, requestId: REQUEST, machine: "full" })).toMatchObject({ outcome: "held", detail: expect.stringContaining("machine=full") });
  expect(await startManualLane(deps, { workspace: 3, requestId: REQUEST, machine: "gone" })).toMatchObject({ outcome: "held", detail: expect.stringContaining("machine=gone") });
  expect(await startManualLane(deps, { workspace: 3, requestId: REQUEST, machine: "bare" })).toMatchObject({ outcome: "failed", cause: "worktree" });
  expect([h.git(), h.starts()]).toEqual([[], []]);
  expect((await startManualLane(deps, { workspace: 3, requestId: REQUEST, machine: "ready" })).outcome).toBe("staged");
  expect((await startManualLane(deps, { workspace: 3, requestId: OTHER, machine: "local" })).outcome).toBe("staged");
  expect(h.starts().map((s) => s.machine)).toEqual(["ready", undefined]);
  expect((await h.deps.registry.read(workspaceLaneKey(3, REQUEST)))?.runner).toBe("ready");
});

test("a lane without a task takes its owner's words, answers and files, and nothing of the lead's", async () => {
  const h = world(), key = workspaceLaneKey(3, REQUEST);
  await startManualLane(inWorkspace(h, null), { workspace: 3, requestId: REQUEST });
  await startManualLane(h.deps, { task: 42, requestId: REQUEST });
  const lane = (await h.deps.registry.read(key))!, tasked = (await h.deps.registry.read(manualLaneKey(42, REQUEST)))!;
  const sent: unknown[] = [];
  const deps = { ...h.deps, ops: {
    ...h.deps.ops,
    send: async (l: Lane, text: string, opts?: { readonly owner?: true }) => { sent.push([l.key, text, opts?.owner]); return "delivered" as const; },
    answer: async (l: Lane, answer: { readonly owner?: true }) => { sent.push([l.key, "answer", answer.owner]); return { outcome: "answered" as const }; },
    attach: async (l: Lane, tree: { readonly files: readonly { readonly path: string }[] }, opts?: { readonly owner?: true }) => {
      sent.push([l.key, tree.files.map((f) => f.path), opts?.owner]); return { dir: "/r/briefs/a0001" };
    },
  } } as unknown as ManualStartDeps;
  expect(await sendToLane(deps, lane, "Fix the header", "owner", "c1")).toMatchObject({ ok: true, delivery: "delivered" });
  expect(await sendToLane(deps, lane, "Report now", "lead")).toMatchObject({ ok: false });
  expect(await sendToLane(deps, tasked, "Fix the header", "owner", "c2")).toMatchObject({ ok: false });
  await answerLane(deps, lane, { question: "q", option: 0 }, "owner");
  await answerLane(deps, lane, { question: "q", option: 0 }, "lead");
  expect(await attachOwnerFile(deps, { laneKey: key, name: "my shot.png", base64: "AP+A" })).toEqual({ ok: true, path: "/r/briefs/a0001/my_shot.png" });
  expect(await attachOwnerFile(deps, { laneKey: tasked.key, name: "a.png", base64: "AP+A" })).toMatchObject({ ok: false, code: "unsupported" });
  // A lane that runs a task takes the file with the owner's answer to its question.
  await deps.registry.patch(tasked.key, { webManual: undefined });
  expect(await attachOwnerFile(deps, { laneKey: tasked.key, name: "a.png", base64: "AP+A" })).toEqual({ ok: true, path: "/r/briefs/a0001/a.png" });
  // The runner refuses an answer that is not marked the owner's (runner/lane-send.ts).
  expect(sent).toEqual([
    [key, "Fix the header", true], [key, "answer", true], [key, "answer", undefined], [key, ["my_shot.png"], true],
    [tasked.key, ["a.png"], undefined],
  ]);
});

test("a file name the owner's machine allows becomes one every runner takes, its extension kept", () => {
  expect(ownerFileName("../../etc/pass wd")).toBe("_.._etc_pass_wd");
  expect(ownerFileName("CON")).toBe("file");
  const long = ownerFileName(`${"\uAC00".repeat(200)}.png`);
  expect(long.endsWith(".png") && Buffer.byteLength(long) <= 120).toBe(true);
});

test("a lane without a task ends for its owner or once its agent exited, and keeps the workspace it worked in", async () => {
  const h = world(), deps = inWorkspace(h, null);
  const [mine, exited] = [workspaceLaneKey(3, REQUEST), workspaceLaneKey(3, OTHER)];
  for (const requestId of [REQUEST, OTHER]) await startManualLane(deps, { workspace: 3, requestId });
  const ended: unknown[] = [];
  const ops = { ...h.deps.ops, webTerminal: async (lane: { readonly key: string }) => {
    if (lane.key === exited) throw terminalGone(exited);
    return { gen: 1, target: "t", instance: "i" };
  } } as unknown as ManualStartDeps["ops"];
  const live = { ...h.deps, ops, laneEnded: (lane: unknown, cause: unknown) => { ended.push([lane, cause]); } };
  await sweepManualLanes(live);
  expect(ended).toEqual([[{ laneKey: exited, task: null }, "exited"]]);
  expect(await endLane(live, mine, "owner")).toEqual({ outcome: "ended" });
  expect(ended.at(-1)).toEqual([{ laneKey: mine, task: null }, "owner"]);
  expect(await h.deps.registry.read(mine)).toMatchObject({ workspace: 3, status: "closed", closedAt: expect.any(String) });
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

test("starting a paused manual task again resumes its lane, or fails while the lane does not go on", async () => {
  const h = world();
  const key = manualLaneKey(42, REQUEST);
  await startManualLane(h.deps, { task: 42, requestId: REQUEST });
  await h.deps.registry.patch(key, { status: "paused", pausedFrom: "working" });
  h.w.resumeResult = { goal: "confirmed", execution: "held" };
  expect(await startManualLane(h.deps, { task: 42, requestId: OTHER })).toMatchObject({ outcome: "failed" });
  expect((await h.deps.registry.read(key))?.status).toBe("paused");
  h.w.resumeResult = { goal: "confirmed", execution: "waiting" };
  expect(await startManualLane(h.deps, { task: 42, requestId: OTHER })).toEqual({ outcome: "staged", laneKey: key });
  expect((await h.deps.registry.read(key))?.status).toBe("working");
  expect(h.starts()).toHaveLength(1);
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

test("the supervisor never types queued steering into a web-manual lane, and its close checks no Done line", async () => {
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
