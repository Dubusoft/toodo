import { fakeGitHubApi } from "./fake-github.ts";
import type { GitHubPull, GitHubRollupItem } from "../src/github-types.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { treeDigest } from "../src/lane-file-contract.ts";
import type { LaneOutputFiles } from "../src/runner/protocol.ts";

import { claimDone, claimEventId, closeLane, type FlowDeps, objectDone, watchTick, withdrawClaim } from "../src/done-flow.ts";
import type { AutoReportPost } from "../src/auto-report.ts";
import type { LaneOps } from "../src/lane-ops.ts";
import { laneDagAttachmentName } from "../src/lane-toodo.ts";
import { laneNotAdoptedFile, laneOutputDir, laneReportFile } from "../src/lane-files.ts";
import type { DoriConfig } from "../src/config.ts";
import { UNRESOLVED_FILE } from "../src/decision-obligations.ts";
import { claimGate } from "../src/ci-follow.ts";
import { eventClass, resolveEventPolicy } from "../src/event-policy.ts";
import { OUTCOME_LINE_MAX, pendingReported } from "../src/lane-outcomes.ts";
import { sendVerified } from "../src/panes.ts";
import { type Lane, Registry, statusOf, takeoverReleased, withStatus } from "../src/registry.ts";
import { LAUNCH_ACTION, ledgerRows, ledgerState } from "../src/autopilot.ts";
import { openOperations, plan, settleOperation } from "../src/operations.ts";
import { type OwnerDecision, updateDecisions } from "../src/decision-store.ts";
import { depsFor, fakePull, fakeClock, fakeLaneTaskWriter, newWorld, sent, withState, type World, WT, withSqliteStore } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const lane: Lane = { key: "demo-lane", title: "demo", thread: "chat:team/123", pane: "w:p1", brief: "/briefs/demo.md", done: "merged acme/app#1; closed acme/app#2", cwd: "/repo", openedAt: new Date(T0 - 60 * MIN).toISOString() };

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number) => depsFor(world, fakeClock(ms), state.dir);
/** The lane's pane is listed with its agent, so the close's pane-close operation has something to close (its read-back sees it gone after). */
const livePane = () => { world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }]; };
/** The lanes whose runner was asked to close them (`lane.close`). */
const closedVia = () => world.ops.filter((e) => e.op === "close").map((e) => e.key);
/** The lane.git worktree removals the close asked the lane's runner for. */
const prunes = () => world.ops.filter((e) => e.op === "git" && (e.args as { op: string }).op === "worktree-prune").map((e) => (e.args as { root: string }).root);
const removals = () => world.ops.filter((e) => e.op === "git" && (e.args as { op: string }).op === "worktree-remove").map((e) => e.args as { op: string; root: string; path: string; opts?: { cmdId?: string } });

const HELD_URL = "https://github.com/acme/app/pull/9";
/**
 * Makes `lane`'s next claim wait out the lead's window: its Done also names a `pr` signal that reads live on a PR the
 * claim bound nothing for. Returns that PR, for a test that replaces the world's PR list.
 */
const holdForWindow = async (): Promise<GitHubPull> => {
  const pr = fakePull({ number: 9, state: "MERGED", headRefName: "feat/held", headRefOid: "d".repeat(40), baseRefName: "dev", url: HELD_URL });
  world.prList = [pr];
  await at(T0).registry.patch(lane.key, { done: `${lane.done}; pr acme/app feat/held` });
  return pr;
};

beforeEach(async () => {
  state = withState();
  withSqliteStore(state.dir);
  world = newWorld();
  await at(T0).registry.write(lane);
});
// Installed lane files sit beside the state dir (laneOutputDir), outside the test's own directory.
afterEach(() => { rmSync(laneOutputDir(state.dir, "ap-12-1"), { recursive: true, force: true }); state.done(); });

test("direct claims ignore a pre-result brief but refuse bad results before admitting repeated evidence", async () => {
  const d = depsFor(world, fakeClock(T0), join(state.dir, "state"));
  const run = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
  const managed = { ...lane, fileRun: run };
  const tree = { directories: [], files: [{ path: "result.json", bytes: 2, base64: "e30=",
    sha256: createHash("sha256").update("{}").digest("hex") }] };
  world.files = { run, revision: 1, tree, sha256: treeDigest(tree) };
  await d.registry.write(managed);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await claimDone(d, managed, "same")).toStartWith("LANE_DONE_CLAIMED");
    expect(log).not.toHaveBeenCalled();
    const prior = (await d.registry.read(lane.key))?.claim;
    await d.registry.patch(lane.key, { resultBrief: { version: 1, criteria: [1, 2].map((id) =>
      ({ id, text: `Requirement ${id}`, kind: "manual", target: null })) } });
    livePane();
    expect(await claimDone(d, managed, "same")).toStartWith("LANE_DONE_NOT_CLAIMED");
    expect((await d.registry.read(lane.key))?.claim).toEqual(prior);
    const messages = sent(world).filter((m) => m.startsWith("[system] done claim not recorded"));
    expect(messages).toHaveLength(1);
    for (const id of [1, 2]) expect(messages[0]).toContain(`#${id}: add evidence or unverified`);
    for (const key of ["conclusion", "why", "limits"]) expect(log).toHaveBeenCalledWith(expect.stringContaining(key));
  } finally { log.mockRestore(); }
});

test("managed direct claims query before admission and repeated evidence updates bytes without moving the claim window", async () => {
  const d = depsFor(world, fakeClock(T0), join(state.dir, "state"));
  const run = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
  const managed = { ...lane, fileRun: run };
  await d.registry.write(managed);
  const snapshot = (text: string, revision: number): LaneOutputFiles => {
    const data = Buffer.from(text);
    const tree = { directories: [], files: [{ path: "report", bytes: data.length, base64: data.toString("base64"), sha256: createHash("sha256").update(data).digest("hex") }] };
    return { run, revision, tree, sha256: treeDigest(tree) };
  };
  world.files = snapshot("first", 1);
  expect(await claimDone(d, managed, "same")).toStartWith("LANE_DONE_CLAIMED");
  const first = (await d.registry.read(lane.key))!.claim!;
  world.files = snapshot("changed", 2);
  expect(await claimDone({ ...d, clock: fakeClock(T0 + MIN) }, managed, "same")).toContain(`LANE_DONE_ALREADY_CLAIMED ${lane.key} ${first.at}`);
  expect(readFileSync(join(state.dir, "research", lane.key, "report"), "utf8")).toBe("changed");
  expect((await d.registry.read(lane.key))!.claim).toEqual(first);
  expect(world.ops.filter((op) => op.op === "files")).toHaveLength(2);
  // A saved older row verifies the newer local revision, without querying an offline runner.
  world.runnerDown = true;
  expect(await claimDone(d, managed, "same", snapshot("first", 1))).toStartWith("LANE_DONE_ALREADY_CLAIMED");
});

test("required-empty, missing, stale and unsafe direct collections never claim or close a managed lane", async () => {
  const d = depsFor(world, fakeClock(T0), join(state.dir, "state"));
  const run = { id: "00000000-0000-4000-8000-000000000001", requiredReport: true };
  const managed = { ...lane, fileRun: run, autoClose: "machine" as const };
  await d.registry.write(managed);
  const tree = { directories: [], files: [] };
  world.files = { run, revision: 1, tree, sha256: treeDigest(tree) };
  await expect(claimDone(d, managed, "x")).rejects.toThrow(`LANE_FILES_INVALID ${lane.key}: invalid file payload (run-requirement)`);
  world.files = undefined;
  await expect(claimDone(d, managed, "x")).rejects.toThrow("LANE_REPORT_FILES_MISSING");
  world.files = { run: { ...run, id: "00000000-0000-4000-8000-000000000002" }, revision: 1, tree, sha256: treeDigest(tree) };
  await expect(claimDone(d, managed, "x")).rejects.toThrow("LANE_REPORT_STALE");
  await d.registry.patch(lane.key, { fileRun: { ...run, requiredReport: false } });
  world.files = { run: { ...run, requiredReport: false }, revision: 1, tree, sha256: treeDigest(tree) };
  mkdirSync(join(state.dir, "research")); symlinkSync(join(state.dir, "state"), join(state.dir, "research", lane.key));
  await expect(claimDone(d, managed, "x")).rejects.toThrow("LANE_REPORT_DESTINATION_UNSAFE");
  expect((await d.registry.read(lane.key))?.claim).toBeUndefined();
  expect(closedVia()).toEqual([]);
});

test("an objection inside the window keeps the lane open; the lane hears a fixed sentence and reads the reasons from its status", async () => {
  livePane();
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  await objectDone(at(T0 + MIN), (await at(T0).registry.read("demo-lane")) ?? lane, ["changelog entry missing; touch /tmp/x"]);
  await watchTick(at(T0 + 6 * MIN));
  const after = await at(T0).registry.read("demo-lane");
  expect(after && statusOf(after)).toBe("not-done");
  expect(after?.objection?.reasons).toEqual(["changelog entry missing; touch /tmp/x"]);
  expect(closedVia()).toHaveLength(0);
   expect(sent(world).at(-1)).toBe("[system] not done: the Done check of demo-lane did not pass. Read the reasons with dori lane status demo-lane, keep working on the PR you already opened, and claim again when fixed; never open a second PR for the same work: if your PR is from a branch other than the one a `pr` Done signal names, report blocked with its link instead. Confirm you got this message: dori report ack not-done-demo-lane-1767268860000");
  expect(sent(world).some((t) => t.includes("touch"))).toBe(false);
  // The reasons reach the lane's runner, where `dori lane status` reads them.
  expect(world.ops.filter((e) => e.op === "notify").map((e) => e.args)).toEqual([
    { status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "merged acme/app#1 abc123" } },
    { status: "not-done", objection: { at: new Date(T0 + MIN).toISOString(), reasons: ["changelog entry missing; touch /tmp/x"] } },
  ]);
});

test("a stale close cannot plan or run effects after the lane withdraws its claim, even with force", async () => {
  livePane();
  const d = at(T0);
  await claimDone(d, lane, "ready");
  const stale = await d.registry.read(lane.key);
  if (!stale?.claim) throw new Error("missing claim");
  await withdrawClaim(d, stale, stale.claim, "more work");

  const store = openOperations(d.config);
  try {
    const before = store.list({ lane: lane.key });
    const result = await closeLane(d, stale, "ready", { force: true });
    expect(result.closed).toBe(false);
    expect(result.lines[0]).toStartWith(`REFUSED ${lane.key}: the lane is not done`);
    expect(result.lines[0]).toContain("more work");
    expect((await d.registry.read(lane.key))?.status).toBe("not-done");
    expect(closedVia()).toEqual([]);
    expect(store.list({ lane: lane.key })).toEqual(before);
  } finally { store.close(); }
});

test("an interrupted close cannot use a different verified claim from the same instant", async () => {
  livePane();
  const d = at(T0);
  await d.registry.write({ ...lane, status: "verified-done", claim: { id: "new", at: new Date(T0).toISOString(), evidence: "ready" } });
  const store = openOperations(d.config);
  try {
    plan(store, T0, { lane: lane.key, action: "close", target: lane.key, data: JSON.stringify({ verifiedClaim: "old", finishTask: true }) });
  } finally { store.close(); }

  expect((await watchTick(d))[0]).toStartWith(`LANE_SETTLE_SKIPPED ${lane.key}`);
  expect(await watchTick(d)).toEqual([]);
  expect(closedVia()).toEqual([]);
  expect((await d.registry.read(lane.key))?.claim?.id).toBe("new");
});

test("an objection between verification and close skips settlement without another objection or a replay", async () => {
  livePane();
  await holdForWindow();
  await claimDone(at(T0), lane, "ready");
  await watchTick(at(T0));
  const d = at(T0 + 6 * MIN);
  const update = d.registry.update.bind(d.registry);
  d.registry.update = async (key, mutate) => {
    const stored = await update(key, mutate);
    if (stored?.status === "verified-done") await objectDone(at(T0 + 6 * MIN), stored, ["more work"]);
    return stored;
  };
  const finished: string[] = [];
  const deps: FlowDeps = { ...d, finishTask: async (l) => { finished.push(l.key); return { tag: "done", lines: [] }; } };
  const lines = await watchTick(deps);
  expect(lines).toEqual([`LANE_SETTLE_SKIPPED ${lane.key} is now not-done; the done claim being settled was superseded, not closed`]);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(await watchTick(deps)).toEqual([]);
  expect((await d.registry.read(lane.key))?.objection?.reasons).toEqual(["more work"]);
  expect(closedVia()).toEqual([]);
  expect(finished).toEqual([]);
});

test("the claim notice and the objection go to the lane through its runner, which alone decides whether its pane can take them", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  await objectDone(at(T0 + MIN), (await at(T0).registry.read("demo-lane")) ?? lane, [";printf PANE_INJECTION;#"]);
  expect(world.ops.filter((e) => e.op === "send").map((e) => e.key)).toEqual(["demo-lane", "demo-lane"]);
  expect(sent(world).some((text) => text.includes("PANE_INJECTION"))).toBe(false);
  expect(world.calls.filter((c) => c[0] === "hc")).toEqual([]);
  expect(statusOf((await at(T0).registry.read("demo-lane")) ?? lane)).toBe("not-done");
});

test("a done claim puts the lane's task in review and an objection moves it back; a Toodo failure changes no result, and a closed lane writes nothing", async () => {
  const tasked: Lane = { ...lane, task: 12 };
  await at(T0).registry.write(tasked);
  const { writer, calls } = fakeLaneTaskWriter();
  const d = (ms: number): FlowDeps => ({ ...at(ms), laneTaskWriter: writer });

  expect(await claimDone(d(T0), tasked, "merged acme/app#1")).toBe("LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1");
  const pulls = (await at(T0).registry.read(lane.key))?.claim?.pulls ?? [];
  expect(await objectDone(d(T0 + MIN), tasked, ["tests red"])).toBe("LANE_NOT_DONE demo-lane tests red");
  expect(calls).toEqual([
    ["review", 12, [...pulls.map((p) => `pr:https://github.com/${p.repo}/pull/${p.number}`), "lane:demo-lane"]],
    ["backToInProgress", 12, "Lane demo-lane not done: tests red"],
  ]);

  const failing = fakeLaneTaskWriter(new Error("toodo down"));
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const f = (ms: number): FlowDeps => ({ ...at(ms), laneTaskWriter: failing.writer });
    expect(await claimDone(f(T0 + 2 * MIN), tasked, "merged acme/app#1 again")).toBe("LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 again");
    expect(await objectDone(f(T0 + 3 * MIN), tasked, ["still red"])).toBe("LANE_NOT_DONE demo-lane still red");
    expect(statusOf((await at(T0).registry.read(lane.key)) as Lane)).toBe("not-done");
    expect(failing.calls.map((c) => c[0])).toEqual(["review", "backToInProgress"]);
    expect(logged.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("TOODO_TASK_STATUS_FAILED"))).toEqual([
      "TOODO_TASK_STATUS_FAILED demo-lane done-claimed: toodo down", "TOODO_TASK_STATUS_FAILED demo-lane not-done: toodo down",
    ]);
  } finally {
    logged.mockRestore();
  }

  await at(T0).registry.patch(lane.key, { closedAt: new Date(T0 + 4 * MIN).toISOString() });
  expect(await objectDone(d(T0 + 5 * MIN), tasked, ["late"])).toBe("LANE_NOT_DONE_SKIPPED demo-lane is closed; the objection was not recorded");
  expect(await claimDone(d(T0 + 5 * MIN), tasked, "late claim")).toBe("LANE_DONE_NOT_CLAIMED demo-lane is closed");
  expect(calls).toHaveLength(2);
});

test("a remote lane on its runner is told where to read the reasons with the runner's dori", async () => {
  const remote: Lane = { ...lane, key: "remote-lane", machine: "box", runner: "box", reportVia: "cli" };
  await at(T0).registry.write(remote);
  await objectDone(at(T0), remote, ["tests red"]);
   expect(sent(world).at(-1)).toBe("[system] not done: the Done check of remote-lane did not pass; the lead has the reasons. Read them with ~/.toodo/runner/bin/dori lane status remote-lane, keep working on the PR you already opened, and claim again when fixed; never open a second PR for the same work: if your PR is from a branch other than the one a `pr` Done signal names, report blocked with its link instead. Confirm you got this message: ~/.toodo/runner/bin/dori report ack not-done-remote-lane-1767268800000");
});

test("a done claim records the lane's open same-repo PRs at their live head SHA, never a fork PR, and nothing for a failed read", async () => {
  const HEAD = "a".repeat(40);
  const bound: Lane = { ...lane, done: 'merged acme/app#1; merged acme/app#5; command ["gh","pr","list","-R","acme/app","--head","feat","--json","number"]' };
  await at(T0).registry.write(bound);
  const base = at(T0);
  const github = fakeGitHubApi({
    pull: async (_repo, number) => number === 1 ? { ok: true, value: fakePull({ number, headRefOid: HEAD }) }
      : { ok: false, code: 1, error: "HTTP 502" },
    pullsByHead: async () => ({ ok: true, value: [fakePull({ number: 9, headRefOid: "b".repeat(40), isCrossRepository: true }),
      fakePull({ number: 3, headRefOid: "c".repeat(40) })] }),
  });
  await claimDone({ ...base, github }, bound, "merged acme/app#1");
  expect((await base.registry.read("demo-lane"))?.claim?.pulls).toEqual([{ repo: "acme/app", number: 1, sha: HEAD }, { repo: "acme/app", number: 3, sha: "c".repeat(40) }]);
});

test("a PR the lane opened itself on the branch of its pr Done signal is bound to the claim and linked on the lane's task", async () => {
  const sha = "a".repeat(40);
  const own: Lane = { ...lane, task: 12, done: "pr acme/app feat/x" };
  await at(T0).registry.write(own);
  const { writer, calls } = fakeLaneTaskWriter();
  const github = fakeGitHubApi({
    pullsByHead: async (_repo, head) => ({ ok: true, value: head === "feat/x" ? [fakePull({ number: 9, headRefName: head, headRefOid: sha })] : [] }),
  });
  await claimDone({ ...at(T0), github, laneTaskWriter: writer }, own, "PR open");
  expect((await at(T0).registry.read(own.key))?.claim?.pulls).toEqual([{ repo: "acme/app", number: 9, sha }]);
  expect(calls).toEqual([["review", 12, ["pr:https://github.com/acme/app/pull/9", "lane:demo-lane"]]]);
});

test("sendVerified types nothing when the pane list cannot be read", async () => {
  const deps = at(T0);
  const run = async (argv: readonly string[]) => (argv[2] === "list" ? { code: 1, out: "", err: "server down" } : deps.run(argv));
  expect(await sendVerified(run, deps.clock, "w:p1", "[LEAD] hello")).toBe("failed");
  expect(world.calls.filter((c) => c[0] === "hc" && c[2] === "send")).toEqual([]);
});

test("a lane in the directory its runner made closes with only its worktrees queued, removed from leadCwd: that directory is no checkout", async () => {
  const own = "/home/test/.toodo/runner/lanes/demo-lane";
  await at(T0).registry.write({ ...lane, cwd: own, cwdOrigin: "runner" });
  livePane();
  await claimDone(at(T0), { ...lane, cwd: own, cwdOrigin: "runner" }, "merged acme/app#1 abc123");
  expect((await watchTick(at(T0)))[1]).toBe("LANE_CLOSED demo-lane closed seen-claim");
  const after = await at(T0).registry.read("demo-lane");
  expect(after?.receipt).toMatchObject({ queue: { worktrees: [{ path: WT, root: "/repo" }] } });
  expect(JSON.stringify(after?.receipt)).not.toContain(own);
});

test("five quiet minutes after a claim is handed over the lane is closed, and the next pass removes its queued worktree", async () => {
  livePane();
  await holdForWindow();
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  expect(await watchTick(at(T0))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok"]);
  expect(await watchTick(at(T0 + 4 * MIN))).toEqual([]);
  expect(closedVia()).toHaveLength(0);
  const lines = await watchTick(at(T0 + 5 * MIN + 1));
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim ${HELD_URL}`);
  expect(closedVia()).toEqual(["demo-lane"]);
  expect(removals()).toEqual([]);
  const after = await at(T0).registry.read("demo-lane");
  expect(after && statusOf(after)).toBe("closed");
  expect(after?.receipt).toMatchObject({ queue: { worktrees: [{ path: WT, root: "/repo" }], branches: [] } });
  expect(await watchTick(at(T0 + 9 * MIN))).toEqual([`WORKTREE_CLEANED demo-lane ${WT}`]);
  expect(removals()).toEqual([{ op: "worktree-remove", root: "/repo", path: WT, opts: { cmdId: `op:demo-lane/worktree-remove/${WT}:1` } }]);
  // One prune of the repo after the removal; the pass that removes nothing prunes nothing.
  expect(prunes()).toEqual(["/repo"]);
  expect(await watchTick(at(T0 + 10 * MIN))).toEqual([]);
  expect(prunes()).toEqual(["/repo"]);
});

const TAKEOVER = { since: new Date(T0).toISOString(), lease: "lease-1" };

test("a claim made while the owner took the lane over is kept unannounced and unsettled; after the release it is announced and closes on its window", async () => {
  livePane();
  await holdForWindow();
  await at(T0).registry.patch(lane.key, { ownerTakeover: TAKEOVER });
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  for (const min of [0, 10]) expect(await watchTick(at(T0 + min * MIN))).toEqual([]);
  const held = await at(T0).registry.read(lane.key);
  expect(held && statusOf(held)).toBe("done-claimed");
  expect(held?.claim?.emitted).toBe(false);
  expect(closedVia()).toEqual([]);
  await at(T0).registry.patch(lane.key, (current) => takeoverReleased(current, T0 + 11 * MIN));
  expect(await watchTick(at(T0 + 11 * MIN))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok"]);
  expect(await watchTick(at(T0 + 15 * MIN))).toEqual([]);
  expect((await watchTick(at(T0 + 16 * MIN + 1)))[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim ${HELD_URL}`);
});

test("an announced claim is not settled while the owner has the lane taken over, even past its window; the first pass after the release closes it", async () => {
  livePane();
  await holdForWindow();
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  expect(await watchTick(at(T0))).toHaveLength(1);
  await at(T0).registry.patch(lane.key, { ownerTakeover: TAKEOVER });
  expect(await watchTick(at(T0 + 10 * MIN))).toEqual([]);
  expect(closedVia()).toEqual([]);
  await at(T0).registry.patch(lane.key, (current) => takeoverReleased(current, T0 + 11 * MIN));
  expect((await watchTick(at(T0 + 11 * MIN)))[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim ${HELD_URL}`);
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("a second done with the same evidence keeps the first claim: one LANE_DONE_CLAIMED, one notice, the window unmoved", async () => {
  livePane();
  await holdForWindow();
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  expect(await watchTick(at(T0))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok"]);
  const notices = sent(world).length;
  const readCount = world.githubReads.length;
  expect(await claimDone(at(T0 + 2 * MIN), lane, "merged acme/app#1 abc123")).toBe(`LANE_DONE_ALREADY_CLAIMED demo-lane ${new Date(T0).toISOString()} merged acme/app#1 abc123`);
  const after = await at(T0).registry.read("demo-lane");
  expect(after?.claim).toMatchObject({ at: new Date(T0).toISOString(), emitted: true });
  expect(sent(world)).toHaveLength(notices);
  expect(world.githubReads).toHaveLength(readCount);
  expect(await watchTick(at(T0 + 3 * MIN))).toEqual([]);
  // New evidence is a new claim, announced again.
  await claimDone(at(T0 + 4 * MIN), lane, "merged acme/app#1 def456");
  expect(await watchTick(at(T0 + 4 * MIN))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 def456 | verified: pr=none sig=ok"]);
});

/** Puts owner decision `d` (an open blocking question of demo-lane unless it says otherwise) in the state dir's store. */
const seedDecision = (d: Partial<OwnerDecision> & { readonly id: string }): void => {
  const decision = { state: "open", lane: lane.key, source: "lane", channel: "chat:team/123", openedAt: T0, question: "Which base?", options: ["main", "dev"], recommend: 1, reason: "main is current", waiting: "the PR", blocking: true, ...d } as OwnerDecision;
  updateDecisions(state.dir, (f) => ({ file: { nextSeq: f.nextSeq + 1, decisions: [...f.decisions.filter((x) => x.id !== d.id), decision] }, result: undefined }));
};

test("a done claim is refused while a blocking owner decision of the lane waits: nothing is recorded and the lane hears why", async () => {
  livePane();
  seedDecision({ id: "d1" });
  seedDecision({ id: "d2", kind: "request" });
  seedDecision({ id: "d3", lane: "other-lane" });
  const refused = "LANE_DONE_NOT_CLAIMED demo-lane: blocking owner decision d1 d2 still waits on the owner; wait for its answer ([dori] Owner answered <id> ...), run the report ack it names, act on it, then claim done again";
  expect(await claimDone(at(T0), lane, "merged acme/app#1 abc123")).toBe(refused);
  const after = await at(T0).registry.read(lane.key);
  expect(after && statusOf(after)).not.toBe("done-claimed");
  expect(after?.claim).toBeUndefined();
  expect(world.ops.filter((e) => e.op === "notify")).toEqual([]);
  expect(sent(world)).toEqual([`[system] done claim not recorded: ${refused}. Confirm you got this message: dori report ack claim-demo-lane-${T0}`]);
  expect(await watchTick(at(T0))).toEqual([]);
});

test("a non-blocking open owner decision of the lane does not hold its done claim", async () => {
  seedDecision({ id: "d1", blocking: false });
  expect(await claimDone(at(T0), lane, "merged acme/app#1")).toBe("LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1");
});

test("a blocking decision that timed out in the lane does not hold its done claim", async () => {
  await at(T0).registry.write(lane);
  seedDecision({ id: "d1", timedOutInLane: T0 });
  expect(await claimDone(at(T0), lane, "merged acme/app#1")).toStartWith("LANE_DONE_CLAIMED demo-lane");
});

test("once the blocking decision closes, or a direct answer to it is queued, the same done claim is recorded", async () => {
  seedDecision({ id: "d1" });
  expect(await claimDone(at(T0), lane, "merged acme/app#1")).toStartWith("LANE_DONE_NOT_CLAIMED demo-lane: blocking owner decision d1 ");
  seedDecision({ id: "d1", revisions: [{ rev: 1, choice: 1, channel: "chat:team/123", message: "m1", edit: 0, hash: "h", target: { lane: lane.key, runner: "local", generation: 0 }, at: T0, delivery: { id: "decision-d1-r1", state: "queued", updatedAt: T0 } }] });
  expect(await claimDone(at(T0 + MIN), lane, "merged acme/app#1")).toBe("LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1");
  await objectDone(at(T0 + 2 * MIN), (await at(T0).registry.read(lane.key)) ?? lane, ["tests red"]);
  seedDecision({ id: "d2" });
  expect(await claimDone(at(T0 + 3 * MIN), lane, "merged acme/app#1")).toStartWith("LANE_DONE_NOT_CLAIMED demo-lane: blocking owner decision d2 ");
  seedDecision({ id: "d2", state: "closed", closedAt: T0 + 3 * MIN });
  expect(await claimDone(at(T0 + 4 * MIN), lane, "merged acme/app#1")).toBe("LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1");
});

test("a blocking decision the lane opens after its claim withdraws the claim at the settle; once it closes the next claim closes the lane", async () => {
  livePane();
  await holdForWindow();
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  expect(await watchTick(at(T0))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok"]);
  seedDecision({ id: "d1", openedAt: T0 + MIN });
  expect(await watchTick(at(T0 + 5 * MIN + 1))).toEqual(["LANE_NOT_DONE demo-lane blocking owner decision d1 still waits on the owner; once its answer reaches you ([dori] Owner answered <id> ...) and you acted on it, claim done again"]);
  expect(closedVia()).toEqual([]);
  const objected = await at(T0).registry.read(lane.key);
  expect(objected && statusOf(objected)).toBe("not-done");
  seedDecision({ id: "d1", openedAt: T0 + MIN, state: "closed", closedAt: T0 + 6 * MIN });
  expect(await claimDone(at(T0 + 6 * MIN), lane, "merged acme/app#1 abc123")).toStartWith("LANE_DONE_CLAIMED demo-lane");
  expect(await watchTick(at(T0 + 6 * MIN))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok"]);
  expect((await watchTick(at(T0 + 11 * MIN + 1)))[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim ${HELD_URL}`);
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("after an objection the same evidence claims again", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  await objectDone(at(T0 + MIN), (await at(T0).registry.read("demo-lane")) ?? lane, ["tests red"]);
  expect(await claimDone(at(T0 + 2 * MIN), lane, "merged acme/app#1")).toStartWith("LANE_DONE_CLAIMED demo-lane");
  const after = await at(T0).registry.read("demo-lane");
  expect(after && statusOf(after)).toBe("done-claimed");
  expect(after?.claim?.at).toBe(new Date(T0 + 2 * MIN).toISOString());
});

test("a claim or an objection whose lane closes just before it is written is reported closed and leaves the archived record as it was", async () => {
  livePane();
  const closedAt = new Date(T0).toISOString();
  // The close lands between the caller's read of the lane and its registry update.
  const closing = (): FlowDeps => ({ ...at(T0 + MIN), registry: new (class extends Registry {
    override async update(...args: Parameters<Registry["update"]>) {
      if (!(await this.read(lane.key))?.closedAt) await this.write(withStatus(lane, "closed", "Done", closedAt, { closedAt }));
      return super.update(...args);
    }
  })(state.dir) });
  const archive = () => readFileSync(at(T0).registry.archivePath(lane.key), "utf8");

  const claimed = closing();
  expect(await claimDone(claimed, lane, "merged acme/app#1")).toBe("LANE_DONE_NOT_CLAIMED demo-lane is closed");
  const closed = archive();
  expect(JSON.parse(closed)).toMatchObject({ status: "closed", version: 2 });
  expect(JSON.parse(closed).claim).toBeUndefined();
  expect(await objectDone(claimed, lane, ["tests red"])).toBe("LANE_NOT_DONE_SKIPPED demo-lane is closed; the objection was not recorded");
  expect(archive()).toBe(closed);

  await at(T0).registry.write({ ...lane, closedAt: undefined, status: "working" });
  expect(await objectDone(closing(), lane, ["tests red"])).toBe("LANE_NOT_DONE_SKIPPED demo-lane is closed; the objection was not recorded");
  const reclosed = JSON.parse(archive()) as Lane;
  expect(statusOf(reclosed)).toBe("closed");
  expect(reclosed.objection).toBeUndefined();
  // The lane was told nothing: no status notice, no claim or objection message.
  expect(world.ops.filter((e) => e.op === "notify" || e.op === "send")).toEqual([]);
});

test("claim evidence and objection reasons are capped at 300 chars in event lines, and kept whole in the registry", async () => {
  const evidence = "e".repeat(400);
  expect(await claimDone(at(T0), { ...lane, pane: undefined }, evidence)).toBe(`LANE_DONE_CLAIMED demo-lane - ${"e".repeat(299)}…`);
  expect((await at(T0).registry.read("demo-lane"))?.claim?.evidence).toBe(evidence);
  const reasons = ["r".repeat(400)];
  expect(await objectDone(at(T0), { ...lane, pane: undefined }, reasons)).toBe(`LANE_NOT_DONE demo-lane ${"r".repeat(299)}…`);
  expect((await at(T0).registry.read("demo-lane"))?.objection?.reasons).toEqual(reasons);
  expect(await objectDone(at(T0), { ...lane, pane: undefined }, ["x".repeat(300)])).toBe(`LANE_NOT_DONE demo-lane ${"x".repeat(300)}`);
});

test("the watcher's claim announcement is capped too, shortening the evidence so its snapshot stays inside one outcome line", async () => {
  await claimDone(at(T0), lane, "w".repeat(400));
  const lines = await watchTick(at(T0));
  expect(lines[0]).toBe(`LANE_DONE_CLAIMED demo-lane w:p1 ${"w".repeat(238)}… | verified: pr=none sig=ok`);
  expect(lines[0]!.length).toBeLessThanOrEqual(OUTCOME_LINE_MAX);
});

test("CLOSED and LANE_CLOSED carry no receipt JSON while the registry keeps the receipt", async () => {
  livePane();
  const r = await closeLane(at(T0), lane, "manual");
  expect(r.closed).toBe(true);
  expect(r.lines.at(-1)).toBe("CLOSED demo-lane");
  expect(r.lines.some((l) => l.includes("{"))).toBe(false);
  expect((await at(T0).registry.read("demo-lane"))?.receipt).toMatchObject({ note: "manual", cleanup: expect.arrayContaining(["pane w:p1 closed"]) });
});

test("LANE_CLOSED keeps the PR URL the claim names", async () => {
  livePane();
  const url = "https://github.com/acme/app/pull/1";
  await claimDone(at(T0), lane, `merged ${url} abc123`);
  const lines = await watchTick(at(T0));
  expect(lines[1]).toBe(`LANE_CLOSED demo-lane closed seen-claim ${url}`);
});

test("settling a claim reads each Done signal once on the host and reuses the checks in the close", async () => {
  livePane();
  await holdForWindow();
  await claimDone(at(T0), lane, "merged acme/app#1");
  await watchTick(at(T0));
  const start = world.githubReads.length;
  const opsStart = world.ops.length;
  expect((await watchTick(at(T0 + 5 * MIN + 1)))[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim ${HELD_URL}`);
  const doneReads = world.ops.slice(opsStart).filter((e) => e.op === "inspect" && (e.args as { want: { done?: string } }).want.done !== undefined);
  expect(doneReads).toEqual([]);
  // One PR signal read and one cleanup binding; the issue has no cleanup read.
  expect(world.githubReads.slice(start).sort()).toEqual(["head acme/app feat/held all", "issue acme/app 2", "pull acme/app 1", "pull acme/app 1"]);
});

test("a close runs through the lane's runner: inspect, then lane.close, with its worktree queued instead of removed", async () => {
  livePane();
  const r = await closeLane(at(T0), lane, "manual");
  expect(r.closed).toBe(true);
  const steps = world.ops.filter((e) => e.op === "inspect" || e.op === "git" || e.op === "close").map((e) => e.op);
  expect(steps[0]).toBe("inspect");
  expect(steps.at(-1)).toBe("close");
  expect(removals()).toEqual([]);
  expect(((await at(T0).registry.read("demo-lane"))?.receipt as { cleanup: string[] }).cleanup).toContain(`worktree ${WT} queued: removed by the closed-lane cleanup once clean and pushed`);
  expect(world.ops.find((e) => e.op === "close")?.args).toEqual({ opts: { cmdId: "op:demo-lane/pane-close/w:p1:1" } });
});

test("a pane still listed after its close leaves the lane open, and the next close retries it", async () => {
  livePane();
  const stuck = at(T0);
  const r = await closeLane({ ...stuck, ops: { ...stuck.ops, close: async () => ({ closed: "pane", gone: false }) } }, lane, "manual");
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toStartWith("REFUSED demo-lane: pane w:p1 is still listed after its close");
  expect(statusOf((await at(T0).registry.read("demo-lane"))!)).not.toBe("closed");
  const again = await closeLane(at(T0 + MIN), lane, "manual");
  expect(again.closed).toBe(true);
  expect(statusOf((await at(T0).registry.read("demo-lane"))!)).toBe("closed");
});

test("a runner lane with no recorded pane whose runner still lists its pane after lane.close is left open", async () => {
  const reserved: Lane = { ...lane, key: "reserved-lane", pane: undefined, runner: "local", status: "paused", launchReservation: "tok" };
  await at(T0).registry.write(reserved);
  const d = at(T0);
  const r = await closeLane({ ...d, ops: { ...d.ops, close: async () => ({ closed: "tab", gone: false }) } }, reserved, "cancelled", { cancelled: { reason: "launch timed out" } });
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toStartWith("REFUSED reserved-lane: runner lane reserved-lane is still listed after its close");
  expect(statusOf((await at(T0).registry.read("reserved-lane"))!)).not.toBe("closed");
});

test("cancelling a runner lane whose start never reported a pane still sends lane.close for its key", async () => {
  const reserved: Lane = { ...lane, key: "reserved-lane", pane: undefined, runner: "local", status: "paused", launchReservation: "tok" };
  await at(T0).registry.write(reserved);
  const r = await closeLane(at(T0), reserved, "cancelled", { cancelled: { reason: "launch timed out" } });
  expect(r.closed).toBe(true);
  expect(closedVia()).toEqual(["reserved-lane"]);
  expect((await at(T0).registry.read("reserved-lane"))?.receipt).toMatchObject({ cleanup: expect.arrayContaining(["runner lane reserved-lane closed none"]) });
});

/** An autopilot launch attempt of task 12 reserved for lane `ap-12-1`: planned, or settled verified when `launched`. */
const reserveAutopilot = (launched: boolean): void => {
  const store = openOperations(at(T0).config);
  try {
    const op = plan(store, T0, { lane: "toodo:12", action: LAUNCH_ACTION, target: "1", data: JSON.stringify({ laneKey: "ap-12-1" }) });
    if (launched) settleOperation(store, T0, op.id, "verified", "launched ap-12-1");
  } finally { store.close(); }
};
const autopilotRow = () => {
  const store = openOperations(at(T0).config);
  try { return ledgerRows(store)[0]; } finally { store.close(); }
};
const apLane: Lane = { ...lane, key: "ap-12-1", pane: undefined, runner: "local" };

test("a cancelled close of an autopilot lane settles its attempt failed once and tells the lead; the task is never relaunched", async () => {
  await at(T0).registry.write(apLane);
  reserveAutopilot(true);
  const r = await closeLane(at(T0), apLane, "cancelled", { cancelled: { reason: "lane start failed on the runner" } });
  expect(r.closed).toBe(true);
  expect(r.lines.filter((l) => l.startsWith("AUTOPILOT_"))).toEqual([
    "AUTOPILOT_LANE_FAILED #12 lane=ap-12-1 attempt=1 cancelled: lane start failed on the runner: tell the owner; autopilot retries it once the task's description, refs or criteria change (up to 3 attempts since the last re-arm)",
  ]);
  const row = autopilotRow()!;
  expect([row.state, JSON.parse(row.data!)]).toEqual(["failed", { laneKey: "ap-12-1", outcome: "failed", followUp: "due" }]);
  expect(ledgerState([row], 12, new Set()).attempts).toBe(1);
  // Closing it again says nothing new.
  expect((await closeLane(at(T0 + MIN), apLane, "again")).lines).toEqual(["CLOSED ap-12-1 already closed"]);
  expect(autopilotRow()!.updatedAt).toBe(row.updatedAt);
});

test("a done close of an autopilot lane marks its attempt done; a lane no attempt names settles nothing", async () => {
  await at(T0).registry.write(apLane);
  reserveAutopilot(false);
  const r = await closeLane(at(T0), apLane, "Done: merged acme/app#1", { pre: { checks: [] } });
  expect(r.lines.at(-1)).toBe("AUTOPILOT_LANE_DONE #12 lane=ap-12-1 attempt=1: complete toodo task #12");
  const row = autopilotRow()!;
  expect([row.state, JSON.parse(row.data!).outcome]).toEqual(["verified", "done"]);
  const other = await closeLane(at(T0), { ...lane, pane: undefined, runner: "local" }, "manual", { pre: { checks: [] } });
  expect(other.lines.some((l) => l.startsWith("AUTOPILOT_"))).toBe(false);
});

test("a supervisor-resumed cancelled close of an autopilot lane hands the lead its outcome under the lane's stable id", async () => {
  await at(T0).registry.write(apLane);
  reserveAutopilot(true);
  const store = openOperations(at(T0).config);
  try {
    plan(store, T0, { lane: "ap-12-1", action: "close", target: "ap-12-1", data: JSON.stringify({ note: "cancelled", force: false, cancelled: { reason: "start failed" } }) });
  } finally { store.close(); }
  const emitted: [string, string | undefined][] = [];
  await watchTick(at(T0), async (line, id) => { emitted.push([line, id]); });
  expect(emitted.filter(([line]) => line.startsWith("LANE_CLOSED") || line.startsWith("AUTOPILOT_"))).toEqual([
    ["LANE_CLOSED ap-12-1 closed", undefined],
    ["AUTOPILOT_LANE_FAILED #12 lane=ap-12-1 attempt=1 cancelled: start failed: tell the owner; autopilot retries it once the task's description, refs or criteria change (up to 3 attempts since the last re-arm)", "autopilot-outcome:ap-12-1"],
  ]);
});

test("an autopilot close that recorded the lane closed before settling its attempt settles it from the receipt on the next close", async () => {
  reserveAutopilot(true);
  const at0 = new Date(T0).toISOString();
  await at(T0).registry.write(withStatus(apLane, "closed", "cancelled", at0, { closedAt: at0, receipt: { cancelled: { reason: "owner dropped it" } } }));
  const r = await closeLane(at(T0), apLane, "again");
  expect(r.lines).toEqual(["CLOSED ap-12-1 already closed", "AUTOPILOT_LANE_FAILED #12 lane=ap-12-1 attempt=1 cancelled: owner dropped it: tell the owner; autopilot retries it once the task's description, refs or criteria change (up to 3 attempts since the last re-arm)"]);
  expect(eventClass("AUTOPILOT_LANE_FAILED #12 lane=ap-12-1 attempt=1", resolveEventPolicy(undefined))).toBe("lead-urgent");
  expect(eventClass("AUTOPILOT_LANE_DONE #12 lane=ap-12-1 attempt=1", resolveEventPolicy(undefined))).toBe("lead-urgent");
});

test("with the lane's runner down a close is refused RUNNER_UNAVAILABLE and the lane stays open, its worktree and pane untouched", async () => {
  livePane();
  world.runnerDown = true;
  const r = await closeLane(at(T0), lane, "manual");
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toStartWith("REFUSED demo-lane: RUNNER_UNAVAILABLE runner=local ");
  expect(world.ops.filter((e) => e.op === "git" || e.op === "close")).toEqual([]);
  expect(statusOf((await at(T0).registry.read("demo-lane")) ?? lane)).toBe("working");
  world.runnerDown = false;
  expect((await closeLane(at(T0), lane, "manual")).closed).toBe(true);
});

test("commits that reached no remote block the close and name the worktree", async () => {
  world.aheadCount = "2";
  await claimDone(at(T0), lane, "merged acme/app#1");
  await watchTick(at(T0));
  await watchTick(at(T0 + 6 * MIN));
  const after = await at(T0).registry.read("demo-lane");
  expect(after?.objection?.reasons).toEqual([`unpushed work in ${WT}`]);
  expect(closedVia()).toHaveLength(0);
});

test("uncommitted tracked changes also block the close", async () => {
  world.dirty = " M src/app.ts";
  await claimDone(at(T0), lane, "merged acme/app#1");
  await watchTick(at(T0));
  await watchTick(at(T0 + 6 * MIN));
  expect((await at(T0).registry.read("demo-lane"))?.objection?.reasons).toEqual([`unpushed work in ${WT}`]);
  expect(closedVia()).toHaveLength(0);
});

test("a Done signal that does not read back live becomes the objection", async () => {
  world.issueState = "OPEN";
  await claimDone(at(T0), lane, "merged acme/app#1");
  await watchTick(at(T0));
  await watchTick(at(T0 + 6 * MIN));
  const after = await at(T0).registry.read("demo-lane");
  expect(after && statusOf(after)).toBe("not-done");
  expect(after?.objection?.reasons).toEqual(["closed acme/app#2 -> OPEN"]);
  expect(closedVia()).toHaveLength(0);
});

const rollup = (checks: { status: string; conclusion?: string; name?: string; startedAt?: string }[]): GitHubRollupItem[] =>
  checks.map((c, index) => ({ __typename: "CheckRun", name: c.name ?? `ci-${index}`, workflowName: "ci", status: c.status,
    conclusion: c.conclusion ?? "", startedAt: c.startedAt ?? "", completedAt: "" }));

/** A lane whose Done is one `merged` PR the claim binds at HEAD; its live view follows `pr` (checks, head, state). */
const mergeOnly = (pr: { state: GitHubPull["state"]; head?: string; checks: { status: string; conclusion?: string }[] }) => {
  const HEAD = "a".repeat(40);
  const bound: Lane = { ...lane, done: "merged acme/app#1" };
  const deps = (ms: number): FlowDeps => {
    const base = at(ms);
    return { ...base, github: fakeGitHubApi({ pull: async () => ({ ok: true, value: fakePull({
      number: 1, state: pr.state, headRefOid: pr.head ?? HEAD, mergeStateStatus: "BLOCKED",
      mergeCommit: pr.state === "MERGED" ? { oid: "abc1234567890" } : null, statusCheckRollup: rollup(pr.checks),
    }) }) }) };
  };
  return { bound, deps, HEAD };
};

test("a Done=merged claim whose CI outlasts the window stays claimed, stays mergeable for the supervisor, and closes once the PR merges", async () => {
  livePane();
  world.prState = "OPEN";
  const pr: { state: GitHubPull["state"]; checks: { status: string; conclusion?: string }[] } = { state: "OPEN", checks: [{ status: "IN_PROGRESS" }] };
  const { bound, deps, HEAD } = mergeOnly(pr);
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0), bound, "PR acme/app#1 pushed");
  // Running CI is not a failure: the claim wakes the lead with it as pending.
  expect(await watchTick(deps(T0))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 PR acme/app#1 pushed | verified: pr=#1 head=aaaaaaa checks=pending conflict=no sig=0/1"]);
  // The window ends with CI still running: no objection, the claim and its bound head stand.
  expect(await watchTick(deps(T0 + 6 * MIN))).toEqual([]);
  pr.checks = [{ status: "COMPLETED", conclusion: "SUCCESS" }];
  expect(await watchTick(deps(T0 + 20 * MIN))).toEqual([]);
  const waiting = (await at(T0).registry.read("demo-lane")) ?? bound;
  expect(statusOf(waiting)).toBe("done-claimed");
  expect(claimGate(waiting, { repo: "acme/app", number: 1, sha: HEAD })).toEqual({ ok: true, why: "claimed at this head" });
  expect(closedVia()).toHaveLength(0);
  // The supervisor merges it: the next pass reads the signal live and closes the lane.
  world.prState = "MERGED";
  pr.state = "MERGED";
  const lines = await watchTick(deps(T0 + 21 * MIN));
  expect(lines[0]).toStartWith("LANE_CLOSED demo-lane closed seen-claim");
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("a Done=merged claim objects with the reason once a check fails, the head moves, or the merge wait passes mergeWaitMaxMin", async () => {
  world.prState = "OPEN";
  const pr: { state: GitHubPull["state"]; head?: string; checks: { status: string; conclusion?: string }[] } = { state: "OPEN", checks: [{ status: "QUEUED" }] };
  const { bound, deps } = mergeOnly(pr);
  const objection = async () => ((await at(T0).registry.read("demo-lane")) ?? bound).objection?.reasons;
  // Each change lands after the claim's announcement, so the settle at the window's end (not the pre-check) objects.
  const claimAndSettle = async (ms: number, afterAnnounce = () => {}): Promise<string[]> => {
    await deps(ms).registry.write(bound);
    await claimDone(deps(ms), bound, `claim ${ms}`);
    await watchTick(deps(ms));
    afterAnnounce();
    return watchTick(deps(ms + 6 * MIN));
  };
  expect((await claimAndSettle(T0, () => { pr.checks = [{ status: "COMPLETED", conclusion: "FAILURE" }]; }))[0]).toStartWith("LANE_NOT_DONE demo-lane");
  expect(await objection()).toEqual(["merged acme/app#1 -> OPEN", "acme/app#1 has 1 failed check(s)"]);
  pr.checks = [{ status: "QUEUED" }];
  // A push after the claim: the PR's head is no longer the one the claim recorded.
  await claimAndSettle(T0 + 10 * MIN, () => { pr.head = "b".repeat(40); });
  expect((await objection())?.[1]).toStartWith("acme/app#1 head moved to bbbbbbbbbb after the claim");
  delete pr.head;
  await claimAndSettle(T0 + 20 * MIN);
  expect(statusOf((await at(T0).registry.read("demo-lane")) ?? bound)).toBe("done-claimed");
  // Handed over at T0+20: still waiting at T0+79, refused at T0+80 (mergeWaitMaxMin 60).
  expect(await watchTick(deps(T0 + 79 * MIN))).toEqual([]);
  expect((await watchTick(deps(T0 + 80 * MIN)))[0]).toStartWith("LANE_NOT_DONE demo-lane");
  expect((await objection())?.[1]).toStartWith("not merged within 60 min of the claim");
});

test("a fresh claim is read once before it wakes the lead: a conflict, a failed check, a moved head or unpushed work is objected to instead", async () => {
  world.prState = "OPEN";
  const view: { mergeable: GitHubPull["mergeable"]; head: string; checks: Parameters<typeof rollup>[0] } = {
    mergeable: "MERGEABLE", head: "a".repeat(40), checks: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
  };
  const { bound, deps } = mergeOnly({ state: "OPEN", checks: [] });
  const live = (ms: number): FlowDeps => {
    const base = deps(ms);
    return { ...base, github: fakeGitHubApi({ pull: async (_repo, number, opts) => ({ ok: true,
      value: fakePull({ number, headRefOid: opts?.checks ? view.head : "a".repeat(40), mergeable: view.mergeable,
        mergeStateStatus: view.mergeable === "CONFLICTING" ? "DIRTY" : "BLOCKED", statusCheckRollup: rollup(view.checks) }),
    }) }) };
  };
  const claim = async (ms: number): Promise<string[]> => {
    await deps(ms).registry.write(bound);
    await claimDone(live(ms), bound, `claim ${ms}`);
    return watchTick(live(ms));
  };
  const reasons = async () => (await at(T0).registry.read("demo-lane"))?.objection?.reasons;
  view.mergeable = "CONFLICTING";
  expect(await claim(T0)).toEqual(["LANE_NOT_DONE demo-lane acme/app#1 conflicts with its base"]);
  expect(statusOf((await at(T0).registry.read("demo-lane"))!)).toBe("not-done");
  view.mergeable = "MERGEABLE";
  view.checks = [{ status: "COMPLETED", conclusion: "FAILURE" }, { status: "IN_PROGRESS" }];
  await claim(T0 + MIN);
  expect(await reasons()).toEqual(["acme/app#1 has 1 failed check(s)"]);
  view.checks = [];
  view.head = "b".repeat(40);
  await claim(T0 + 2 * MIN);
  expect((await reasons())?.[0]).toStartWith("acme/app#1 head moved to bbbbbbbbbb after the claim at aaaaaaaaaa");
  view.head = "a".repeat(40);
  world.aheadCount = "1";
  await claim(T0 + 3 * MIN);
  expect(await reasons()).toEqual([`unpushed work in ${WT}`]);
  // None of these woke the lead with a claim; a clean read does, with its snapshot. A check that ran twice at the head
  // reads by its newest run, so the CANCELLED run a later SUCCESS replaced is no failed check.
  world.aheadCount = "0";
  view.checks = [{ name: "preview", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-01-01T12:00:00Z" }, { name: "preview", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T12:00:05Z" }];
  expect(await claim(T0 + 4 * MIN)).toEqual([`LANE_DONE_CLAIMED demo-lane w:p1 claim ${T0 + 4 * MIN} | verified: pr=#1 head=aaaaaaa checks=green conflict=no sig=0/1`]);
});

test("a PR GitHub cannot be read for at the claim is UNREAD in the snapshot, never green and never an objection", async () => {
  world.prState = "OPEN";
  const { bound, deps } = mergeOnly({ state: "OPEN", checks: [] });
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0), bound, "claim");
  const base = deps(T0);
  const unread: FlowDeps = { ...base, github: fakeGitHubApi({ pull: async () => ({ ok: false, code: 1, error: "HTTP 502" }) }) };
  expect(await watchTick(unread)).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 claim | verified: pr=#1 head=aaaaaaa checks=UNREAD conflict=UNREAD sig=0/1"]);
  expect(statusOf((await at(T0).registry.read("demo-lane"))!)).toBe("done-claimed");
});

/**
 * A lane whose Done is `pr acme/app feat/x`: its green PR #7 (into `base`) reads live while open; the claim binds it at
 * HEAD. `checks` and `head` replace the PR's green check and its head.
 */
const greenPrLane = (pr: { state: GitHubPull["state"]; base: string; mergeable?: GitHubPull["mergeable"]; checks?: Parameters<typeof rollup>[0]; head?: string }) => {
  const HEAD = "c".repeat(40);
  const bound: Lane = { ...lane, done: "pr acme/app feat/x" };
  const deps = (ms: number): FlowDeps => {
    world.prList = [fakePull({ state: pr.state, headRefName: "feat/x", headRefOid: pr.head ?? HEAD, baseRefName: pr.base,
      mergeable: pr.mergeable ?? "MERGEABLE", mergeStateStatus: pr.mergeable === "CONFLICTING" ? "DIRTY" : "CLEAN",
      statusCheckRollup: rollup(pr.checks ?? [{ status: "COMPLETED", conclusion: "SUCCESS" }]), createdAt: "2026-01-01T11:00:00Z" })];
    return at(ms);
  };
  return { bound, deps, HEAD };
};

test("a lane that stops at its green PR into the merge base stays claimed past the window until the supervisor merges it, then closes", async () => {
  livePane();
  const pr: { state: GitHubPull["state"]; base: string } = { state: "OPEN", base: "dev" };
  const { bound, deps, HEAD } = greenPrLane(pr);
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0), bound, "https://github.com/acme/app/pull/7 green");
  expect(await watchTick(deps(T0))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 https://github.com/acme/app/pull/7 green | verified: pr=#7 head=ccccccc checks=green conflict=no sig=ok"]);
  // Its `pr` signal reads live, but closing now would leave the PR unmerged: the claim (and its bound head) stands.
  expect(await watchTick(deps(T0 + 6 * MIN))).toEqual([]);
  expect(await watchTick(deps(T0 + 30 * MIN))).toEqual([]);
  const waiting = (await at(T0).registry.read("demo-lane")) ?? bound;
  expect(statusOf(waiting)).toBe("done-claimed");
  expect(claimGate(waiting, { repo: "acme/app", number: 7, sha: HEAD })).toEqual({ ok: true, why: "claimed at this head" });
  expect(closedVia()).toHaveLength(0);
  pr.state = "MERGED";
  expect((await watchTick(deps(T0 + 31 * MIN)))[0]).toStartWith("LANE_CLOSED demo-lane closed seen-claim");
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("a Done=pr claim whose CI outlasts the window stays claimed until the supervisor merges its PR, then closes", async () => {
  livePane();
  const pr: Parameters<typeof greenPrLane>[0] = { state: "OPEN", base: "dev", checks: [{ status: "IN_PROGRESS" }] };
  const { bound, deps, HEAD } = greenPrLane(pr);
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0), bound, "PR pushed");
  expect(await watchTick(deps(T0))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 PR pushed | verified: pr=#7 head=ccccccc checks=pending conflict=no sig=0/1"]);
  expect(await watchTick(deps(T0 + 6 * MIN))).toEqual([]);
  const waiting = (await at(T0).registry.read("demo-lane")) ?? bound;
  expect(statusOf(waiting)).toBe("done-claimed");
  expect(claimGate(waiting, { repo: "acme/app", number: 7, sha: HEAD })).toEqual({ ok: true, why: "claimed at this head" });
  pr.state = "MERGED";
  expect((await watchTick(deps(T0 + 20 * MIN)))[0]).toStartWith("LANE_CLOSED demo-lane closed seen-claim");
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("a Done=pr claim whose running check fails is objected to, and the claim of the fixed head waits again until merged", async () => {
  livePane();
  const pr: Parameters<typeof greenPrLane>[0] = { state: "OPEN", base: "dev", checks: [{ status: "IN_PROGRESS" }] };
  const { bound, deps } = greenPrLane(pr);
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0), bound, "PR pushed");
  await watchTick(deps(T0));
  pr.checks = [{ status: "COMPLETED", conclusion: "FAILURE" }];
  expect((await watchTick(deps(T0 + 6 * MIN)))[0]).toStartWith("LANE_NOT_DONE demo-lane");
  const refused = (await at(T0).registry.read("demo-lane"))!;
  expect(statusOf(refused)).toBe("not-done");
  expect(refused.objection?.reasons.at(-1)).toBe("acme/app#7 has 1 failed check(s)");

  const fixed = "e".repeat(40);
  pr.head = fixed;
  pr.checks = [{ status: "IN_PROGRESS" }];
  await claimDone(deps(T0 + 10 * MIN), refused, "fix pushed");
  expect(await watchTick(deps(T0 + 10 * MIN))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 fix pushed | verified: pr=#7 head=eeeeeee checks=pending conflict=no sig=0/1"]);
  expect(await watchTick(deps(T0 + 16 * MIN))).toEqual([]);
  const waiting = (await at(T0).registry.read("demo-lane"))!;
  expect(statusOf(waiting)).toBe("done-claimed");
  expect(claimGate(waiting, { repo: "acme/app", number: 7, sha: fixed })).toEqual({ ok: true, why: "claimed at this head" });
  pr.state = "MERGED";
  expect((await watchTick(deps(T0 + 20 * MIN)))[0]).toStartWith("LANE_CLOSED demo-lane closed seen-claim");
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("a Done=pr claim made after a check already failed is objected to at once", async () => {
  livePane();
  const { bound, deps } = greenPrLane({ state: "OPEN", base: "dev", checks: [{ status: "COMPLETED", conclusion: "FAILURE" }] });
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0), bound, "PR pushed");
  expect(await watchTick(deps(T0))).toEqual(["LANE_NOT_DONE demo-lane acme/app#7 has 1 failed check(s)"]);
});

test("a green PR the supervisor never merges (another base) does not hold the close, nor does one past mergeWaitMaxMin", async () => {
  livePane();
  const pr: { state: GitHubPull["state"]; base: string } = { state: "OPEN", base: "main" };
  const { bound, deps } = greenPrLane(pr);
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0), bound, "PR into main green");
  await watchTick(deps(T0));
  expect((await watchTick(deps(T0 + 6 * MIN)))[0]).toStartWith("LANE_CLOSED demo-lane");
  pr.base = "dev";
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0 + 10 * MIN), bound, "PR into dev green");
  await watchTick(deps(T0 + 10 * MIN));
  expect(await watchTick(deps(T0 + 69 * MIN))).toEqual([]);
  expect((await watchTick(deps(T0 + 70 * MIN)))[0]).toStartWith("LANE_CLOSED demo-lane");
});

test("a claimed PR that conflicts with its base by the settle is objected to, never closed verified-done, whatever its base or the merge wait", async () => {
  livePane();
  const pr: { state: GitHubPull["state"]; base: string; mergeable?: GitHubPull["mergeable"] } = { state: "OPEN", base: "dev" };
  const { bound, deps } = greenPrLane(pr);
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0), bound, "https://github.com/acme/app/pull/7 green");
  await watchTick(deps(T0));
  // Clean at the claim; another merge into dev makes it conflict inside the window.
  pr.mergeable = "CONFLICTING";
  expect(await watchTick(deps(T0 + 6 * MIN))).toEqual(["LANE_NOT_DONE demo-lane acme/app#7 conflicts with its base"]);
  expect(statusOf((await at(T0).registry.read("demo-lane"))!)).toBe("not-done");
  // Neither a base the supervisor never merges into nor a claim past mergeWaitMaxMin closes a conflicting PR.
  pr.base = "main";
  pr.mergeable = undefined;
  await deps(T0).registry.write(bound);
  await claimDone(deps(T0 + 10 * MIN), bound, "PR into main green");
  await watchTick(deps(T0 + 10 * MIN));
  pr.mergeable = "CONFLICTING";
  expect(await watchTick(deps(T0 + 80 * MIN))).toEqual(["LANE_NOT_DONE demo-lane acme/app#7 conflicts with its base"]);
  expect(closedVia()).toHaveLength(0);
});

test("a watcher restarted inside the window keeps the original deadline and announces the claim once", async () => {
  livePane();
  await holdForWindow();
  await claimDone(at(T0), lane, "merged acme/app#1");
  // Handed over at T0+2: the window ends at T0+7, not five minutes after the restart.
  const first = await watchTick(at(T0 + 2 * MIN));
  const afterRestart = await watchTick(at(T0 + 3 * MIN));
  const settled = await watchTick(at(T0 + 7 * MIN + 1));
  expect(first).toHaveLength(1);
  expect(afterRestart).toEqual([]);
  expect(settled[0]).toStartWith("LANE_CLOSED demo-lane");
  expect(closedVia()).toHaveLength(1);
});

test("closing directly refuses while a signal is not live and leaves the pane alone", async () => {
  world.prState = "OPEN";
  const r = await closeLane(at(T0), lane, "manual");
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toBe("REFUSED demo-lane: a Done signal is not live (to give the lane up: dori close demo-lane --cancelled --reason TEXT)");
  expect(closedVia()).toHaveLength(0);
});

test("delivery is confirmed by the pane's agent status moving to working, with exactly one Enter", async () => {
  world.panes = [{ pane_id: "hc:t1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  world.onEnterStatus = "working";
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", "[LEAD] please report")).toBe("delivered");
  // hc pastes the text and presses Enter in one send.
  expect(world.calls.filter((c) => c[0] === "hc" && (c[2] === "send" || c[2] === "keys"))).toHaveLength(1);
});

test("text still in the input line gets exactly one more Enter, and still there after it the send failed", async () => {
  world.panes = [{ pane_id: "hc:t1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  world.screens = ["❯ ", ...Array<string>(10).fill("❯ [LEAD] stuck text still here")];
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", "[LEAD] stuck text still here")).toBe("failed");
  expect(sent(world)).toEqual(["[LEAD] stuck text still here"]);
  expect(world.calls.filter((c) => c[0] === "hc" && c[2] === "keys")).toHaveLength(1);
});

test("other text in the input line (maybe the owner's) is never typed into or submitted", async () => {
  world.panes = [{ pane_id: "hc:t1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  world.screen = "❯ half a sentence";
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", "[LEAD] please report")).toBe("failed");
  world.screen = "an ask-user dialog, no prompt";
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", "[LEAD] please report")).toBe("failed");
  expect(world.calls.filter((c) => c[0] === "hc" && (c[2] === "send" || c[2] === "keys"))).toEqual([]);
});

test("the same text left unsubmitted by an earlier send only gets Enter, never a second copy", async () => {
  world.panes = [{ pane_id: "hc:t1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  world.onEnterStatus = "working";
  world.screens = ["❯ [LEAD] please report"];
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", "[LEAD] please report")).toBe("delivered");
  expect(sent(world)).toEqual([]);
  expect(world.calls.filter((c) => c[0] === "hc" && c[2] === "keys")).toHaveLength(1);
});

test("a pane that was already working cannot show a change, so the send is unconfirmed, not delivered", async () => {
  world.panes = [{ pane_id: "hc:t1", workspace_id: "w", agent: "pi", agent_status: "working" }];
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", "[LEAD] queued while busy")).toBe("unconfirmed");
  expect(world.calls.filter((c) => c[0] === "hc" && (c[2] === "send" || c[2] === "keys"))).toHaveLength(1);
});

test("a working agent that lists the text as queued above its input box confirms it; the same line already there does not", async () => {
  world.panes = [{ pane_id: "hc:t1", workspace_id: "w", agent: "omo", agent_status: "working" }];
  const text = "[LEAD] keep going with the current step and do not open a pull request yet. Confirm with: dori report demo-lane ack lane-send-demo-lane-1";
  const box = "── • Working (2s • esc to interrupt) ────\n❯ \n────────\n/work/demo • claude-opus";
  const queued = " Steering: [LEAD] keep going with the current step and do not open a pull re...\n ↳ Option+Up to edit all queued messages\n";
  world.screens = [` $ sleep 40\n${box}`, ` $ sleep 40\n${box}`, ` $ sleep 40\n${queued}${box}`];
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", text)).toBe("delivered");
  world.screens = [];
  world.screen = ` $ sleep 40\n${queued}${box}`;
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", text)).toBe("unconfirmed");
  expect(sent(world)).toEqual([text, text]);
});

test("text with backticks, quotes, $ and a line break reaches a live agent's empty input box unchanged", async () => {
  world.panes = [{ pane_id: "hc:t1", workspace_id: "w", agent: "omo", agent_status: "idle" }];
  world.onEnterStatus = "working";
  const text = "[LEAD] run `make test` with 'single' \"double\" $HOME $(id)\nthen push";
  expect(await sendVerified(at(T0).run, at(T0).clock, "hc:t1", text)).toBe("delivered");
  expect(sent(world)).toEqual([text]);
});

const KEPT_WT = "/data/repos/worktrees/demo/feat-x";
const closedKept = (paths: readonly string[] = [KEPT_WT], patch: Partial<Lane> = {}): Lane => ({
  ...lane, done: "merged acme/app#1", worktrees: [...paths], status: "closed", closedAt: new Date(T0).toISOString(),
  receipt: { cleanup: paths.map((p) => `worktree ${p} kept: fatal: '${p}' contains modified or untracked files`) }, ...patch,
});
/** The runner's git facts of `paths` (merged over every inspection), each clean or dirty. */
const facts = (paths: readonly string[], dirty: boolean) => {
  world.inspection = { git: { worktrees: paths.map((path) => ({ path, exists: true, dirty, ahead: 0 })) } };
};

test("a closed lane's worktree its close had to keep is removed once clean, under worktreeRoot, with one digest line", async () => {
  await at(T0).registry.write(closedKept());
  facts([KEPT_WT], true);
  expect(await watchTick(at(T0))).toEqual([]);
  facts([KEPT_WT], false);
  expect(await watchTick(at(T0))).toEqual([`WORKTREE_CLEANED demo-lane ${KEPT_WT}`]);
  expect(removals()).toEqual([{ op: "worktree-remove", root: "/repo", path: KEPT_WT, opts: { cmdId: `op:demo-lane/worktree-remove/${KEPT_WT}:1` } }]);
  expect(prunes()).toEqual(["/repo"]);
});

test("a failed worktree prune is one LANE_WATCH_WARN line and does not undo the removal; nothing removed, nothing pruned", async () => {
  await at(T0).registry.write(closedKept());
  facts([KEPT_WT], true);
  expect(await watchTick(at(T0))).toEqual([]);
  expect(prunes()).toEqual([]);
  facts([KEPT_WT], false);
  const base = at(T0);
  const failing: FlowDeps = { ...base, ops: { ...base.ops, git: async (l, op, o) => (op.op === "worktree-prune" ? { code: 128, out: "", err: "fatal: not a git repository" } : base.ops.git(l, op, o)) } };
  expect(await watchTick(failing)).toEqual([`WORKTREE_CLEANED demo-lane ${KEPT_WT}`, "LANE_WATCH_WARN demo-lane worktree prune in /repo failed: fatal: not a git repository"]);
  const throwing: FlowDeps = { ...base, ops: { ...base.ops, git: async (l, op, o) => { if (op.op === "worktree-prune") throw new Error("RUNNER_OUTDATED unknown op"); return base.ops.git(l, op, o); } } };
  const second = "/data/repos/worktrees/demo/feat-y";
  await at(T0).registry.write(closedKept([second], { key: "demo-lane-2" }));
  facts([second], false);
  expect((await watchTick(throwing)).filter((l) => l.startsWith("LANE_WATCH_WARN"))).toEqual(["LANE_WATCH_WARN demo-lane-2 worktree prune in /repo failed: RUNNER_OUTDATED unknown op"]);
});

test("a local lane's kept worktree with commits no remote has stays, and one whose unpushed commits are unreadable stays with a warning", async () => {
  await at(T0).registry.write(closedKept());
  world.inspection = { git: { worktrees: [{ path: KEPT_WT, exists: true, dirty: false, ahead: 2 }] } };
  expect(await watchTick(at(T0))).toEqual([]);
  world.inspection = { git: { worktrees: [{ path: KEPT_WT, exists: true, dirty: false }] } };
  expect(await watchTick(at(T0))).toEqual([`LANE_WATCH_WARN demo-lane kept 1 worktree it cannot prove safe to remove: ${KEPT_WT} (cannot read its unpushed commits)`]);
  // Held for the same reason, it is not reported again on the next pass.
  expect(await watchTick(at(T0))).toEqual([]);
  expect(removals()).toHaveLength(0);
});

test("a queued path git lists no worktree at goes under the root only while omo's files are all it holds; otherwise it is held with one line, again only when a reason changes", async () => {
  const LEFT = "/data/repos/worktrees/demo-left";
  const OUT = "/elsewhere/demo-out";
  await at(T0).registry.write({ ...lane, done: "merged acme/app#1", status: "closed", closedAt: new Date(T0).toISOString(),
    receipt: { cleanup: [], queue: { worktrees: [{ path: LEFT, root: "/repo" }, { path: OUT, root: "/repo" }], branches: [] } } });
  world.inspection = { git: { worktrees: [] } };
  const leftovers = () => world.ops.filter((e) => e.op === "git" && (e.args as { op: string }).op === "leftover-remove").map((e) => (e.args as { path: string }).path);
  // An open lane working there keeps it untouched.
  await at(T0).registry.write({ ...lane, key: "next-lane", pane: "w:p4", cwd: LEFT, status: "working" });
  const outside = `${OUT} (git lists no worktree there, outside the worktree root)`;
  expect(await watchTick(at(T0))).toEqual([`LANE_WATCH_WARN demo-lane kept 1 worktree it cannot prove safe to remove: ${outside}`]);
  expect(leftovers()).toEqual([]);
  await at(T0).registry.patch("next-lane", () => ({ status: "closed", cwd: "/repo", closedAt: new Date(T0).toISOString(), receipt: { cleanup: [] } }));
  const base = at(T0);
  let refusal = `RUNNER_LANE_GIT_REFUSED ${LEFT} is no worktree and holds report.md`;
  const holding: FlowDeps = { ...base, ops: { ...base.ops, git: async (l, op, o) => (op.op === "leftover-remove" ? { code: 1, out: "", err: refusal } : base.ops.git(l, op, o)) } };
  const warn = () => `LANE_WATCH_WARN demo-lane kept 2 worktrees it cannot prove safe to remove: ${LEFT} (git lists no worktree there, not removed: ${refusal}); ${outside}`;
  expect(await watchTick(holding)).toEqual([warn()]);
  expect(await watchTick(holding)).toEqual([]);
  refusal = `RUNNER_LANE_GIT_REFUSED ${LEFT} is no worktree and holds report.md, notes.md`;
  expect(await watchTick(holding)).toEqual([warn()]);
  // Emptied of all but omo's files (the runner checks), it is removed through its recorded operation; the path outside stays, not reported again.
  expect(await watchTick(at(T0))).toEqual([`WORKTREE_CLEANED demo-lane ${LEFT}`]);
  expect(leftovers()).toEqual([LEFT]);
  expect(removals()).toEqual([]);
  // The leftover went without `git worktree remove`: its repo is pruned once, and not by the passes that removed nothing.
  expect(prunes()).toEqual(["/repo"]);
  const closed = (await at(T0).registry.read("demo-lane")) as Lane;
  expect(closed.receipt).toMatchObject({ queue: { worktrees: [{ path: LEFT, removed: true }, { path: OUT }], held: { [OUT]: "git lists no worktree there, outside the worktree root" } } });
  expect(await watchTick(at(T0))).toEqual([]);
});

test("working, not-done and paused lanes keep their worktrees even after their PR merged", async () => {
  facts([KEPT_WT], false);
  for (const status of ["working", "not-done", "paused"] as const) {
    await at(T0).registry.write({ ...lane, done: "merged acme/app#1", worktrees: [KEPT_WT], status });
    expect(await watchTick(at(T0))).toEqual([]);
  }
  expect(removals()).toHaveLength(0);
});

test("a closed lane's own empty directory under the root, where git lists no worktree, is removed by leftover-remove; one the runner refuses is held with its reason", async () => {
  const EMPTY = "/data/repos/worktrees/demo-empty";
  await at(T0).registry.write({ ...lane, cwd: EMPTY, worktrees: [], done: "merged acme/app#1", status: "closed", closedAt: new Date(T0).toISOString(), receipt: { cleanup: [] } });
  world.inspection = { git: { worktrees: [] } };
  const base = at(T0);
  const refusal = `RUNNER_LANE_GIT_REFUSED ${EMPTY} is no worktree and holds report.md`;
  const holding: FlowDeps = { ...base, ops: { ...base.ops, git: async (l, op, o) => (op.op === "leftover-remove" ? { code: 1, out: "", err: refusal } : base.ops.git(l, op, o)) } };
  expect(await watchTick(holding)).toEqual([`LANE_WATCH_WARN demo-lane kept 1 worktree it cannot prove safe to remove: ${EMPTY} (git lists no worktree there, not removed: ${refusal})`]);
  expect(await watchTick(base)).toEqual([`WORKTREE_CLEANED demo-lane ${EMPTY}`]);
  expect(world.ops.filter((e) => e.op === "git" && (e.args as { op: string }).op === "leftover-remove").map((e) => (e.args as { path: string }).path)).toEqual([EMPTY]);
  expect(removals()).toEqual([]);
});

test("the root comes from config, a path outside it is never removed, and a failed removal is held and reported once, not on every pass", async () => {
  await at(T0).registry.write(closedKept(["/repo/.wt/other", "/data/repos/worktrees/../escape"]));
  expect(await watchTick(at(T0))).toEqual([]);
  facts(["/repo/.wt/other"], false);
  const custom = depsFor(world, fakeClock(T0), state.dir, { worktreeRoot: "/repo/.wt" });
  const failing = { ...custom, ops: { ...custom.ops, git: async () => ({ code: 128, out: "", err: "fatal: locked" }) } };
  expect(await watchTick(failing)).toEqual(["LANE_WATCH_WARN demo-lane kept 1 worktree it cannot prove safe to remove: /repo/.wt/other (not removed: fatal: locked)"]);
  expect(await watchTick(failing)).toEqual([]);
  expect(await watchTick(custom)).toEqual(["WORKTREE_CLEANED demo-lane /repo/.wt/other"]);
});

test("the local runner's reported worktree root replaces config.worktreeRoot for the sweep; the config's is used only before a report", async () => {
  const reportedWt = "/srv/wt/app-demo-lane";
  facts([reportedWt, KEPT_WT], false);
  await at(T0).registry.write(closedKept([reportedWt, KEPT_WT]));
  const reported = { ...at(T0), runnerWorktreeRoot: (label: string) => (label === "local" ? "/srv/wt/" : undefined) };
  expect(await watchTick(reported)).toEqual([`WORKTREE_CLEANED demo-lane ${reportedWt}`]);
  expect(await watchTick({ ...at(T0), runnerWorktreeRoot: () => undefined })).toEqual([`WORKTREE_CLEANED demo-lane ${KEPT_WT}`]);
});

test("LANE_DONE_CLAIMED is handed over before the claim is marked announced, and a failed hand-over keeps it unannounced", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  const failing = async (): Promise<void> => { throw new Error("journal disk full"); };
  await expect(watchTick(at(T0 + MIN), failing)).rejects.toThrow("journal disk full");
  expect((await at(T0).registry.read("demo-lane"))?.claim?.emitted).toBe(false);
  const got: string[] = [];
  await watchTick(at(T0 + 2 * MIN), async (line) => { got.push(line); });
  expect(got[0]).toBe("LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok");
  expect((await at(T0).registry.read("demo-lane"))?.claim?.emitted).toBe(true);
});

test("one lane's failure is a LANE_WATCH_WARN line and the other lanes are still watched", async () => {
  await at(T0).registry.write({ ...lane, key: "a-broken", status: "done-claimed", claim: { at: new Date(T0 - 10 * MIN).toISOString(), evidence: "x", emitted: true }, done: "merged acme/app#1" });
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  const base = at(T0 + MIN);
  const registry = Object.assign(Object.create(base.registry) as typeof base.registry, {
    update: async (key: string, mutate: Parameters<typeof base.registry.update>[1]) => { if (key === "a-broken") throw new Error("registry write failed"); return base.registry.update(key, mutate); },
  });
  const lines = await watchTick({ ...base, registry });
  expect(lines.filter((l) => !l.startsWith("LANE_CLOSED ")).sort()).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok", "LANE_WATCH_WARN a-broken registry write failed"]);
});

/** `received` is the supervisor's answer for journaled ids (absent: `dori watch`, no supervisor). */
const onDelivery = (ms: number, received?: (id: string) => boolean, digestClaims = false): FlowDeps => ({
  ...depsFor(world, fakeClock(ms), state.dir, {
    ...(digestClaims ? { eventPolicy: resolveEventPolicy({ kinds: { LANE_DONE_CLAIMED: "lead-digest" } }) } : {}),
  }),
  ...(received ? { leadDelivered: received } : {}),
});

test("with claims made digest, a claim is the supervisor's to settle: it closes on the pass that hands it over, even while the lead never receives it", async () => {
  livePane();
  await claimDone(onDelivery(T0, undefined, true), lane, "merged acme/app#1 abc123");
  expect(sent(world).at(-1)).toContain("closes automatically as soon as its Done signals read back live unless the lead objects");
  const never = () => false;
  const lines = await watchTick(onDelivery(T0 + MIN, never, true));
  expect(lines[0]).toBe("LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok");
  expect(lines[1]).toStartWith("LANE_CLOSED demo-lane closed");
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("by default a claim the lead receives 40 minutes late still gets the full window from that delivery, and its close wakes the lead", async () => {
  livePane();
  await holdForWindow();
  let received = false;
  await claimDone(onDelivery(T0), lane, "merged acme/app#1 abc123");
  const claim = (await at(T0).registry.read("demo-lane"))!.claim!;
  // The claim's event id is its version: the id the claim got when it was made.
  expect(claim.id).toBeString();
  const lead = (id: string) => received && id === claimEventId("demo-lane", claim);
  expect(sent(world).at(-1)).toContain("closes automatically as soon as its Done signals read back live when the supervisor settles this claim itself, or as soon as, with no PR, every Done signal reads back live and none is a pr signal, or its report.md or not-adopted.md is confirmed, else 5 minutes after the lead receives it, unless");
  const ids: (string | undefined)[] = [];
  expect(await watchTick(onDelivery(T0 + MIN, lead), async (_line, id) => { ids.push(id); })).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok"]);
  expect(ids).toEqual([`done-claim:demo-lane:${claim.id}`]);
  // Undelivered (the lead is down): the claim waits, however old.
  expect(await watchTick(onDelivery(T0 + 39 * MIN, lead))).toEqual([]);
  received = true;
  expect(await watchTick(onDelivery(T0 + 40 * MIN, lead))).toEqual([]);
  expect((await at(T0).registry.read("demo-lane"))?.claim?.deliveredAt).toBe(new Date(T0 + 40 * MIN).toISOString());
  expect(await watchTick(onDelivery(T0 + 44 * MIN, lead))).toEqual([]);
  expect(closedVia()).toHaveLength(0);
  const lines = await watchTick(onDelivery(T0 + 45 * MIN + 1, lead));
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim ${HELD_URL}`);
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("with no supervisor (dori watch) the window starts when the claim is handed over", async () => {
  await holdForWindow();
  await claimDone(onDelivery(T0), lane, "merged acme/app#1");
  expect(await watchTick(onDelivery(T0 + 20 * MIN))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 | verified: pr=none sig=ok"]);
  expect(await watchTick(onDelivery(T0 + 24 * MIN))).toEqual([]);
  expect((await watchTick(onDelivery(T0 + 25 * MIN)))[0]).toStartWith("LANE_CLOSED demo-lane");
});

test("a close whose claim the lead already received is marked seen-claim and wakes the lead; so does a merge that closes the lane before the lead received its claim", async () => {
  livePane();
  await holdForWindow();
  await claimDone(onDelivery(T0), lane, "merged acme/app#1");
  await watchTick(onDelivery(T0, () => true));
  const seen = (await watchTick(onDelivery(T0 + 5 * MIN + 1, () => true)))[0] ?? "";
  expect(seen).toStartWith("LANE_CLOSED demo-lane closed seen-claim");
  expect(eventClass(seen)).toBe("lead-urgent");

  await at(T0).registry.write(lane);
  livePane();
  const held = await holdForWindow();
  await claimDone(onDelivery(T0), lane, "merged acme/app#1");
  // The lead never receives the claim: its window never starts, so the lane stays open however long it waits.
  expect(await watchTick(onDelivery(T0, () => false))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 | verified: pr=none sig=ok"]);
  expect(await watchTick(onDelivery(T0 + 60 * MIN, () => false))).toEqual([]);
  expect(statusOf((await at(T0).registry.read("demo-lane")) ?? lane)).toBe("done-claimed");
  // Its PR then reads merged: the lane closes at once, before the lead got the claim, so this close wakes the lead.
  const base = onDelivery(T0 + 61 * MIN, () => false);
  world.prList = [held, fakePull({ number: 1, state: "MERGED", headRefName: "demo-lane", headRefOid: "a".repeat(40),
    baseRefName: "dev", mergeCommit: { oid: "abc1234567890" } })];
  const unseen = (await watchTick(base))[0] ?? "";
  expect(unseen).toStartWith("LANE_CLOSED demo-lane closed");
  expect(unseen).not.toContain("seen-claim");
  expect(eventClass(unseen)).toBe("lead-urgent");
});

test("a claim announced by an older dori (no event id) keeps its window from the claim", async () => {
  await at(T0).registry.write({ ...lane, status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "merged acme/app#1", emitted: true } });
  await holdForWindow();
  expect((await watchTick(onDelivery(T0 + 5 * MIN + 1, () => false)))[0]).toStartWith("LANE_CLOSED demo-lane");
});

test("an autoClose: machine lane claims and closes as LANE_AUTO_* lines on the pass that announces the claim, never waiting for the lead", async () => {
  livePane();
  const machine: Lane = { ...lane, autoClose: "machine" };
  await at(T0).registry.write(machine);
  await claimDone(onDelivery(T0), machine, "merged acme/app#1");
  expect(sent(world).at(-1)).toContain("closes automatically as soon as its Done signals read back live unless the lead objects");
  const ids: (string | undefined)[] = [];
  const lines = await watchTick(onDelivery(T0 + MIN, () => false), async (_line, id) => { ids.push(id); });
  expect(lines).toHaveLength(2);
  expect(lines[0]).toBe("LANE_AUTO_CLAIMED demo-lane w:p1 merged acme/app#1");
  expect(ids[0]).toBeUndefined();
  expect(lines[1]).toStartWith("LANE_AUTO_CLOSED demo-lane ");
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("a claim that wakes the lead does not close before its window, though every Done signal reads back live", async () => {
  livePane();
  await holdForWindow();
  await claimDone(onDelivery(T0), lane, "merged acme/app#1");
  expect(await watchTick(onDelivery(T0, () => true))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 | verified: pr=none sig=ok"]);
  expect(await watchTick(onDelivery(T0 + 5 * MIN - 1, () => true))).toEqual([]);
  expect(statusOf((await at(T0).registry.read("demo-lane")) ?? lane)).toBe("done-claimed");
  expect(closedVia()).toHaveLength(0);
  expect((await watchTick(onDelivery(T0 + 5 * MIN, () => true)))[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim ${HELD_URL}`);
});

test("events about a lane carry its meta: the claim announcement gets lane, thread and cwd", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  const got: [string, unknown][] = [];
  await watchTick(at(T0 + MIN), async (line, _id, meta) => { got.push([line, meta]); });
  expect(got[0]).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok", { lane: "demo-lane", thread: "chat:team/123", cwd: "/repo" }]);
});

/** The supervisor's auto report (config autoReport): autopilot lane ap-12-1, whose claim carries a Korean done text. */
const reportedAp: Lane = { ...lane, key: "ap-12-1", task: 12 };
const KO_TEXT = "로그인 버그를 고친 PR을 열었고 CI가 통과했습니다";
/** A post that records what it was asked to post and answers message m-1, or throws `fails`. */
const recordingPost = (fails?: string) => {
  const posts: { key: string; text?: string }[] = [];
  const post: AutoReportPost = async (l, c) => {
    if (fails) throw new Error(fails);
    posts.push({ key: l.key, ...(c.text ? { text: c.text } : {}) });
    return "m-1";
  };
  return { posts, post };
};
/** Deps with the auto report `post`, pinned to autoReport `all` (the claim-time post) unless `patch` names another scope. */
const reporting = (base: FlowDeps, post: AutoReportPost, patch: Partial<DoriConfig> = {}, delivered?: (id: string) => boolean): FlowDeps =>
  ({ ...base, config: { ...base.config, ownerLanguage: "Korean", autoReport: "all", ...patch }, autoReport: post, ...(delivered ? { leadDelivered: delivered } : {}) });
/** Registers `ap` (an autopilot lane unless `autopilot` is false), records its claim with `text` and runs one watch pass. */
const claimAp = async (post: AutoReportPost, text: string | undefined, opts: { patch?: Partial<DoriConfig>; ap?: Lane; autopilot?: boolean } = {}): Promise<string[]> => {
  if (opts.autopilot !== false) reserveAutopilot(true);
  const ap = opts.ap ?? reportedAp;
  await at(T0).registry.write(ap);
  await claimDone(reporting(at(T0), post, opts.patch), ap, "merged acme/app#1 abc123", undefined, text);
  return watchTick(reporting(at(T0), post, opts.patch));
};

/** The evidence and announcement of a claim bound to green open PR #7 (greenPrLane). */
const PR7_EVIDENCE = "https://github.com/acme/app/pull/7 green";
const PR7_SNAPSHOT = "verified: pr=#7 head=ccccccc checks=green conflict=no sig=ok";

/** Registers autopilot lane ap-12-1 bound to green open PR #7, records its claim with a Korean done text and runs one watch pass. */
const claimApPr = async (post: AutoReportPost, patch: Partial<DoriConfig> = {}, opts: { autopilot?: boolean; lane?: Partial<Lane> } = {}): Promise<string[]> => {
  const green = greenPrLane({ state: "OPEN", base: "dev" });
  const ap: Lane = { ...green.bound, key: "ap-12-1", task: 12, ...opts.lane };
  if (opts.autopilot !== false) reserveAutopilot(true);
  await at(T0).registry.write(ap);
  await claimDone(reporting(green.deps(T0), post, patch), ap, PR7_EVIDENCE, undefined, KO_TEXT);
  return watchTick(reporting(green.deps(T0), post, patch));
};

test("a clean PR claim of an autopilot lane is posted by the supervisor, reaches the lead as digest, and closes as seen once its PR merges without waiting for the lead", async () => {
  livePane();
  const { posts, post } = recordingPost();
  const never = () => false;
  const pr: { state: GitHubPull["state"]; base: string } = { state: "OPEN", base: "dev" };
  const green = greenPrLane(pr);
  const ap: Lane = { ...green.bound, key: "ap-12-1", task: 12 };
  reserveAutopilot(true);
  await at(T0).registry.write(ap);
  await claimDone(reporting(green.deps(T0), post), ap, PR7_EVIDENCE, undefined, KO_TEXT);
  const lines = await watchTick(reporting(green.deps(T0), post, {}, never));
  expect(lines).toEqual([`LANE_DONE_AUTO_REPORTED ap-12-1 w:p1 ${PR7_EVIDENCE} | ${PR7_SNAPSHOT} report=m-1`]);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(posts).toEqual([{ key: "ap-12-1", text: KO_TEXT }]);
  const claim = (await at(T0).registry.read("ap-12-1"))?.claim;
  expect(claim).toMatchObject({ text: KO_TEXT, autoReported: "m-1", emitted: true, event: `done-claim:ap-12-1:${claim?.id}` });
  // Never posted twice, and the open PR waits for the supervisor's merge, not for the lead.
  expect(await watchTick(reporting(green.deps(T0 + MIN), post, {}, never))).toEqual([]);
  expect(posts).toHaveLength(1);
  pr.state = "MERGED";
  // No window: the lead never took the line, yet the close follows the merge and is seen.
  const closed = await watchTick(reporting(green.deps(T0 + 2 * MIN), post, {}, never));
  expect(closed[0]).toBe("LANE_CLOSED ap-12-1 closed seen-claim https://github.com/acme/app/pull/7");
  expect(closedVia()).toEqual(["ap-12-1"]);
});

/** Autopilot lane ap-12-1 with no PR (its `pr` signal finds none), with `file` written as its installed report.md or not-adopted.md. */
const noPrAp = (file?: "report" | "not-adopted"): { readonly ap: Lane; readonly path?: string } => {
  const ap: Lane = { ...reportedAp, done: "pr acme/app autopilot/12" };
  world.prList = [];
  reserveAutopilot(true);
  rmSync(laneOutputDir(at(T0).config.stateDir, ap.key), { recursive: true, force: true });
  if (!file) return { ap };
  const path = (file === "report" ? laneReportFile : laneNotAdoptedFile)(at(T0).config.stateDir, ap.key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "# Report\n- Investigated: no PR is needed.\n");
  return { ap, path };
};

test("a clean claim of an autopilot lane with no PR and its report.md is not auto-reported: it wakes the lead, and closes on that report at once", async () => {
  livePane();
  const { posts, post } = recordingPost();
  const { ap, path: report } = noPrAp("report");
  await at(T0).registry.write(ap);
  await claimDone(reporting(at(T0), post), ap, "investigation complete", undefined, KO_TEXT);
  const lines = await watchTick(reporting(at(T0), post, {}, () => true));
  expect(lines[0]).toBe("LANE_DONE_CLAIMED ap-12-1 w:p1 investigation complete | verified: pr=none sig=reported");
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(posts).toEqual([]);
  // No closeAfterMin wait: the pass that confirms the report closes the lane, at the claim's own time.
  expect(lines.find((l) => l.startsWith("LANE_CLOSED "))).toStartWith("LANE_CLOSED ap-12-1 closed");
  expect(closedVia()).toEqual(["ap-12-1"]);
  const closed = await at(T0).registry.read("ap-12-1");
  expect(closed?.claim?.autoReported).toBeUndefined();
  expect(closed?.receipt).toMatchObject({ reported: { report } });
  expect((closed?.receipt as { note?: string } | undefined)?.note).toContain("(closed at once: completed on its report)");
  expect(posts).toEqual([]);
});

test("a claim of an autopilot lane with no PR and its not-adopted.md wakes the lead and closes not adopted at once", async () => {
  livePane();
  const { post } = recordingPost();
  const { ap, path: conclusion } = noPrAp("not-adopted");
  await at(T0).registry.write(ap);
  await claimDone(reporting(at(T0), post), ap, "nothing to change", undefined, KO_TEXT);
  const lines = await watchTick(reporting(at(T0), post, {}, () => true));
  expect(lines[0]).toBe("LANE_DONE_CLAIMED ap-12-1 w:p1 nothing to change | verified: pr=none sig=not-adopted");
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(closedVia()).toEqual(["ap-12-1"]);
  const closed = await at(T0).registry.read("ap-12-1");
  expect(closed?.receipt).toMatchObject({ notAdopted: { conclusion } });
  expect((closed?.receipt as { note?: string } | undefined)?.note).toContain("(closed at once: not adopted on its conclusion)");
});

test("a claim of an autopilot lane with no PR and neither report.md nor not-adopted.md waits out the lead's window, then is objected to", async () => {
  livePane();
  const { post } = recordingPost();
  const { ap } = noPrAp();
  await at(T0).registry.write(ap);
  await claimDone(reporting(at(T0), post), ap, "investigation complete", undefined, KO_TEXT);
  expect(await watchTick(reporting(at(T0), post, {}, () => true))).toEqual(["LANE_DONE_CLAIMED ap-12-1 w:p1 investigation complete | verified: pr=none sig=0/1"]);
  expect(await watchTick(reporting(at(T0 + 5 * MIN - 1), post, {}, () => true))).toEqual([]);
  expect(statusOf((await at(T0).registry.read("ap-12-1")) ?? ap)).toBe("done-claimed");
  expect((await watchTick(reporting(at(T0 + 5 * MIN), post, {}, () => true)))[0]).toStartWith("LANE_NOT_DONE ap-12-1 ");
  expect(statusOf((await at(T0).registry.read("ap-12-1")) ?? ap)).toBe("not-done");
  expect(closedVia()).toEqual([]);
});

test("a no-PR claim with its report.md but unpushed work is objected to, never closed at once", async () => {
  livePane();
  const { post } = recordingPost();
  const { ap: base } = noPrAp("report");
  const ap: Lane = { ...base, worktrees: [WT] };
  world.aheadCount = "1";
  await at(T0).registry.write(ap);
  // Read at the claim: objected to before it wakes the lead.
  await claimDone(reporting(at(T0), post), ap, "investigation complete", undefined, KO_TEXT);
  const lines = await watchTick(reporting(at(T0), post, {}, () => true));
  expect(lines).toEqual([`LANE_NOT_DONE ap-12-1 unpushed work in ${WT}`]);
  // Unpushed after the claim was announced: the claim waits out the lead's window, then is objected to.
  world.aheadCount = "0";
  await claimDone(reporting(at(T0 + MIN), post), ap, "investigation complete again", undefined, KO_TEXT);
  world.aheadCount = "1";
  await at(T0).registry.patch("ap-12-1", (current) => ({ claim: { ...current.claim!, emitted: true, event: claimEventId("ap-12-1", current.claim!), deliveredAt: new Date(T0 + MIN).toISOString() } }));
  expect(await watchTick(reporting(at(T0 + MIN), post, {}, () => true))).toEqual([]);
  expect(statusOf((await at(T0).registry.read("ap-12-1")) ?? ap)).toBe("done-claimed");
  expect(await watchTick(reporting(at(T0 + 6 * MIN), post, {}, () => true))).toEqual([`LANE_NOT_DONE ap-12-1 unpushed work in ${WT}`]);
  expect(closedVia()).toEqual([]);
});

/** Lane demo-lane with no PR whose Done is one file in the state dir, written unless `written` is false. */
const fileLane = (written = true): Lane => {
  const path = join(state.dir, "report.md");
  if (written) writeFileSync(path, "# Report\n");
  return { ...lane, done: `file ${JSON.stringify(path)}` };
};

test("a no-PR claim whose Done signals all read back live wakes the lead and closes on the pass that announces it", async () => {
  livePane();
  const { post } = recordingPost();
  const subject = fileLane();
  await at(T0).registry.write(subject);
  await claimDone(reporting(at(T0), post), subject, "report written", undefined, KO_TEXT);
  const lines = await watchTick(reporting(at(T0), post, {}, () => true));
  expect(lines[0]).toBe("LANE_DONE_CLAIMED demo-lane w:p1 report written | verified: pr=none sig=ok");
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(lines.find((l) => l.startsWith("LANE_CLOSED "))).toStartWith("LANE_CLOSED demo-lane closed");
  expect(closedVia()).toEqual(["demo-lane"]);
  const closed = await at(T0).registry.read("demo-lane");
  expect((closed?.receipt as { note?: string } | undefined)?.note).toContain("(closed at once: every Done signal holds)");
});

/** Claims `subject` done at T0 (bindings read with `claiming`) and passes the watcher at T0 and at the window's last instant: it must stay claimed. */
const expectHeldInWindow = async (subject: Lane, deps: (ms: number) => FlowDeps = at, claiming: FlowDeps = deps(T0)): Promise<void> => {
  livePane();
  await deps(T0).registry.write(subject);
  await claimDone(claiming, subject, "finished");
  expect((await watchTick(deps(T0))).map((l) => l.split(" ")[0])).toEqual(["LANE_DONE_CLAIMED"]);
  expect(await watchTick(deps(T0 + 5 * MIN - 1))).toEqual([]);
  expect(statusOf((await at(T0).registry.read(subject.key)) ?? subject)).toBe("done-claimed");
  expect(closedVia()).toEqual([]);
};

test("a no-PR claim with no Done signal waits out the lead's window", async () => {
  await expectHeldInWindow({ ...lane, done: "" });
});

test("a no-PR claim with a Done signal that does not hold waits out the lead's window", async () => {
  await expectHeldInWindow(fileLane(false));
});

test("an all-live no-PR claim with work left uncommitted after its announcement is not closed inside the window", async () => {
  livePane();
  const subject: Lane = { ...fileLane(), worktrees: [WT] };
  await at(T0).registry.write(subject);
  await claimDone(at(T0), subject, "finished");
  await at(T0).registry.patch("demo-lane", (current) => ({ claim: { ...current.claim!, emitted: true, event: claimEventId("demo-lane", current.claim!), deliveredAt: new Date(T0).toISOString() } }));
  world.dirty = " M src/a.ts";
  expect(await watchTick(at(T0))).toEqual([]);
  expect(statusOf((await at(T0).registry.read("demo-lane")) ?? subject)).toBe("done-claimed");
  expect(closedVia()).toEqual([]);
});

test("a claim whose live pr signal has an open PR it bound waits out the lead's window", async () => {
  const green = greenPrLane({ state: "OPEN", base: "main" });
  await expectHeldInWindow(green.bound, green.deps);
  expect((await at(T0).registry.read("demo-lane"))?.claim?.pulls).toHaveLength(1);
});

test("a claim whose live pr signal has an open PR the claim could not read waits out the lead's window", async () => {
  const green = greenPrLane({ state: "OPEN", base: "main" });
  const base = green.deps(T0);
  const unread: FlowDeps = { ...base, github: { ...base.github!, pullsByHead: async () => ({ ok: false, code: 1, error: "unavailable" }) } };
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expectHeldInWindow(green.bound, green.deps, unread);
  } finally { logged.mockRestore(); }
  expect((await at(T0).registry.read("demo-lane"))?.claim?.pulls).toEqual([]);
});

test("an auto-reported claim whose bound PR is open and green is kept, neither closed nor objected to, until the supervisor merges it", async () => {
  livePane();
  const { post } = recordingPost();
  const pr: { state: GitHubPull["state"]; base: string } = { state: "OPEN", base: "dev" };
  const green = greenPrLane(pr);
  const all = { autoReport: "all" } as const;
  await green.deps(T0).registry.write(green.bound);
  await claimDone(reporting(green.deps(T0), post, all), green.bound, "https://github.com/acme/app/pull/7 green", undefined, KO_TEXT);
  expect(await watchTick(reporting(green.deps(T0), post, all))).toEqual(["LANE_DONE_AUTO_REPORTED demo-lane w:p1 https://github.com/acme/app/pull/7 green | verified: pr=#7 head=ccccccc checks=green conflict=no sig=ok report=m-1"]);
  expect(await watchTick(reporting(green.deps(T0 + 10 * MIN), post, all))).toEqual([]);
  const waiting = (await at(T0).registry.read("demo-lane")) ?? green.bound;
  expect(statusOf(waiting)).toBe("done-claimed");
  expect(waiting.objection).toBeUndefined();
  expect(closedVia()).toHaveLength(0);
  pr.state = "MERGED";
  expect((await watchTick(reporting(green.deps(T0 + 11 * MIN), post, all)))[0]).toBe("LANE_CLOSED demo-lane closed seen-claim https://github.com/acme/app/pull/7");
  expect(closedVia()).toEqual(["demo-lane"]);
});

test("a claim whose auto report was posted before a crash is announced with that message and never posted twice", async () => {
  const { posts, post } = recordingPost();
  reserveAutopilot(true);
  await at(T0).registry.write(reportedAp);
  await claimDone(reporting(at(T0), post), reportedAp, "merged acme/app#1 abc123", undefined, KO_TEXT);
  await at(T0).registry.patch("ap-12-1", (current) => ({ claim: { ...current.claim!, autoReported: "m-0" } }));
  expect((await watchTick(reporting(at(T0), post)))[0]).toBe("LANE_DONE_AUTO_REPORTED ap-12-1 w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok report=m-0");
  expect(posts).toEqual([]);
});

test("a failed auto post wakes the lead with LANE_AUTO_REPORT_FAILED and the usual LANE_DONE_CLAIMED", async () => {
  const { post } = recordingPost("toodo 503");
  const lines = await claimApPr(post);
  expect(lines).toEqual([
    "LANE_AUTO_REPORT_FAILED ap-12-1 toodo 503: the claim was not reported to the owner; run dori reported ap-12-1 --text SUBJECT --owner TEXT|none --next TEXT|none to post the outcome to the owner in its thread",
    `LANE_DONE_CLAIMED ap-12-1 w:p1 ${PR7_EVIDENCE} | ${PR7_SNAPSHOT}`,
  ]);
  expect(lines.map((l) => eventClass(l))).toEqual(["lead-urgent", "lead-urgent"]);
  expect((await at(T0).registry.read("ap-12-1"))?.claim?.autoReported).toBeUndefined();
});

test("an auto report that publishes nothing (refused, or a server that cannot dedupe it) leaves the claim to the lead", async () => {
  const asked: string[] = [];
  const post: AutoReportPost = async (l) => { asked.push(l.key); return undefined; };
  expect(await claimApPr(post)).toEqual([`LANE_DONE_CLAIMED ap-12-1 w:p1 ${PR7_EVIDENCE} | ${PR7_SNAPSHOT}`]);
  expect(asked).toEqual(["ap-12-1"]);
  expect((await at(T0).registry.read("ap-12-1"))?.claim?.autoReported).toBeUndefined();
});

const URGENT_CLAIM = "LANE_DONE_CLAIMED ap-12-1 w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok";
const URGENT_PR_CLAIM = `LANE_DONE_CLAIMED ap-12-1 w:p1 ${PR7_EVIDENCE} | ${PR7_SNAPSHOT}`;
// Each case but the first carries a clean PR claim, so the one condition it names is what keeps it from the auto report.
const notReported: [string, (post: AutoReportPost) => Promise<string[]>, string][] = [
  ["a claim with no PR", async (post) => (await claimAp(post, KO_TEXT)).slice(0, 1), URGENT_CLAIM],
  ["under autoReport autopilot, a lane no autopilot attempt names", (post) => claimApPr(post, { autoReport: "autopilot" }, { autopilot: false }), URGENT_PR_CLAIM],
  ["autoReport off", (post) => claimApPr(post, { autoReport: "off" }), URGENT_PR_CLAIM],
  ["a lane with an objection on record", (post) => claimApPr(post, {}, { lane: { objection: { at: new Date(T0 - MIN).toISOString(), reasons: ["tests red"] } } }), URGENT_PR_CLAIM],
  ["a lane with an unresolved question", (post) => {
    writeFileSync(join(state.dir, UNRESOLVED_FILE), JSON.stringify([{ id: "lane-report:q1", since: T0, line: "LANE_REPORT ap-12-1 question 어느 쪽으로 할까요?" }]));
    return claimApPr(post);
  }, URGENT_PR_CLAIM],
];
for (const [name, claim, urgent] of notReported) {
  test(`${name} is not auto-reported: its claim wakes the lead as LANE_DONE_CLAIMED`, async () => {
    const { posts, post } = recordingPost();
    expect(await claim(post)).toEqual([urgent]);
    expect(posts).toEqual([]);
  });
}

test("a lane an old reportQuietLanes setting names is handled like any other: its PR-less claim wakes the lead and its PR claim is auto-reported", async () => {
  livePane();
  const { posts, post } = recordingPost();
  // The key is no longer read (config-keys.ts warns it is ignored); a stale config may still carry it.
  const stale: Partial<DoriConfig> = Object.assign({ autoReport: "all" as const }, { reportQuietLanes: ["blog-topics-*", "blog-draft-*"] });
  const never = () => false;
  const blog: Lane = { ...lane, key: "blog-draft-20261120" };
  await holdForWindow();
  await at(T0).registry.write({ ...blog, done: (await at(T0).registry.read(lane.key))!.done });
  await claimDone(reporting(at(T0), post, stale), blog, "merged acme/app#1 abc123", undefined, "draft preview posted");
  const lines = await watchTick(reporting(at(T0), post, stale, never));
  expect(lines).toEqual(["LANE_DONE_CLAIMED blog-draft-20261120 w:p1 merged acme/app#1 abc123 | verified: pr=none sig=ok"]);
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(posts).toEqual([]);
  // Nothing is recorded reported and the claim waits for the lead: no quiet close.
  expect(pendingReported(state.dir)).toEqual([]);
  expect(closedVia()).toEqual([]);
  // The same pattern on a clean PR claim takes the default autoReport path: it is posted.
  const green = greenPrLane({ state: "OPEN", base: "dev" });
  const pulled: Lane = { ...green.bound, key: "blog-draft-20261121" };
  await at(T0).registry.write(pulled);
  await claimDone(reporting(green.deps(T0), post, stale), pulled, PR7_EVIDENCE, undefined, "draft preview posted");
  expect(await watchTick(reporting(green.deps(T0), post, stale, never))).toContain(`LANE_DONE_AUTO_REPORTED blog-draft-20261121 w:p1 ${PR7_EVIDENCE} | ${PR7_SNAPSHOT} report=m-1`);
  expect(posts.map((p) => p.key)).toEqual(["blog-draft-20261121"]);
});

test("autoReport all covers any lane: a clean PR snapshot is auto-reported, pending checks wake the lead", async () => {
  const { posts, post } = recordingPost();
  const green = greenPrLane({ state: "OPEN", base: "dev" });
  await green.deps(T0).registry.write(green.bound);
  await claimDone(reporting(green.deps(T0), post, { autoReport: "all" }), green.bound, "https://github.com/acme/app/pull/7 green", undefined, KO_TEXT);
  expect(await watchTick(reporting(green.deps(T0), post, { autoReport: "all" }))).toEqual(["LANE_DONE_AUTO_REPORTED demo-lane w:p1 https://github.com/acme/app/pull/7 green | verified: pr=#7 head=ccccccc checks=green conflict=no sig=ok report=m-1"]);
  const pending = mergeOnly({ state: "OPEN", checks: [{ status: "IN_PROGRESS" }] });
  world.prState = "OPEN";
  await pending.deps(T0 + MIN).registry.write(pending.bound);
  await claimDone(reporting(pending.deps(T0 + MIN), post, { autoReport: "all" }), pending.bound, "PR acme/app#1 pushed", undefined, KO_TEXT);
  expect(await watchTick(reporting(pending.deps(T0 + MIN), post, { autoReport: "all" }))).toEqual(["LANE_DONE_CLAIMED demo-lane w:p1 PR acme/app#1 pushed | verified: pr=#1 head=aaaaaaa checks=pending conflict=no sig=0/1"]);
  expect(posts).toHaveLength(1);
});

/** A task finisher that records the lanes it finished and answers with a completed task whose merged post was appended. */
const recordingFinish = () => {
  const finished: string[] = [];
  const finishTask: FlowDeps["finishTask"] = async (l, task) => {
    finished.push(l.key);
    return { tag: "done", lines: [`TOODO_TASK_COMPLETED ${l.key} #${task} https://github.com/acme/app/pull/7 merge=m; report appended (toodo:9)`] };
  };
  return { finished, finishTask };
};
/** Under autoReport `final`, with a task finisher: ap-12-1 bound to green PR #7 (`pr`), claimed with a Korean done text. */
const finalAp = async (pr: { state: GitHubPull["state"]; base: string }, post: AutoReportPost) => {
  const green = greenPrLane(pr);
  const finish = recordingFinish();
  const deps = (ms: number): FlowDeps => ({ ...reporting(green.deps(ms), post, { autoReport: "final" }, () => false), finishTask: finish.finishTask });
  const ap: Lane = { ...green.bound, key: "ap-12-1", task: 12 };
  reserveAutopilot(true);
  await at(T0).registry.write(ap);
  await claimDone(deps(T0), ap, PR7_EVIDENCE, undefined, KO_TEXT);
  return { deps, ap, finished: finish.finished };
};
const FINAL_CLAIM = `LANE_DONE_AUTO_REPORTED ap-12-1 w:p1 ${PR7_EVIDENCE} | ${PR7_SNAPSHOT} report=final`;
const claimOf = async () => (await at(T0).registry.read("ap-12-1"))?.claim;

test("autoReport final posts nothing at a clean PR claim, hands it to the lead as digest report=final, and the merged close is its one result", async () => {
  livePane();
  const { posts, post } = recordingPost();
  const pr: { state: GitHubPull["state"]; base: string } = { state: "OPEN", base: "dev" };
  const { deps, finished } = await finalAp(pr, post);
  const lines = await watchTick(deps(T0));
  expect(lines).toEqual([FINAL_CLAIM]);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(posts).toEqual([]);
  expect(await claimOf()).toMatchObject({ finalReport: "owed", emitted: true });
  expect((await claimOf())?.autoReported).toBeUndefined();
  // The open PR waits for the supervisor's merge, not for the lead, and nothing is posted meanwhile.
  expect(await watchTick(deps(T0 + MIN))).toEqual([]);
  pr.state = "MERGED";
  const closed = await watchTick(deps(T0 + 2 * MIN));
  expect(closed[0]).toStartWith("LANE_CLOSED ap-12-1 closed seen-claim toodo=done");
  expect(finished).toEqual(["ap-12-1"]);
  expect(posts).toEqual([]);
  // The close released the claim: its merged post's receipt settles the report, or the lead owes it.
  expect(await claimOf()).toMatchObject({ finalReport: "released" });
});

test("autoReport final: a PR not merged within mergeStallMin of the claim gets the claim-time report once, as the fallback", async () => {
  const { posts, post } = recordingPost();
  const { deps } = await finalAp({ state: "OPEN", base: "dev" }, post);
  expect(await watchTick(deps(T0))).toEqual([FINAL_CLAIM]);
  const stall = at(T0).tunables.mergeStallMin * MIN;
  expect(await watchTick(deps(T0 + stall - 1))).toEqual([]);
  expect(posts).toEqual([]);
  expect(await watchTick(deps(T0 + stall))).toEqual([]);
  expect(posts).toEqual([{ key: "ap-12-1", text: KO_TEXT }]);
  expect(await claimOf()).toMatchObject({ finalReport: "released", autoReported: "m-1" });
  expect(await watchTick(deps(T0 + stall + MIN))).toEqual([]);
  expect(posts).toHaveLength(1);
});

test("autoReport final: a fallback post that fails wakes the lead with LANE_AUTO_REPORT_FAILED and releases the claim to it", async () => {
  const { post } = recordingPost("toodo 503");
  const { deps } = await finalAp({ state: "OPEN", base: "dev" }, post);
  expect(await watchTick(deps(T0))).toEqual([FINAL_CLAIM]);
  const lines = await watchTick(deps(T0 + at(T0).tunables.mergeStallMin * MIN));
  expect(lines).toEqual(["LANE_AUTO_REPORT_FAILED ap-12-1 toodo 503: the claim was not reported to the owner; run dori reported ap-12-1 --text SUBJECT --owner TEXT|none --next TEXT|none to post the outcome to the owner in its thread"]);
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  const claim = await claimOf();
  expect(claim).toMatchObject({ finalReport: "released" });
  expect(claim?.autoReported).toBeUndefined();
});

test("autoReport final: a pending review that holds the merge gets the claim-time report at once", async () => {
  const { posts, post } = recordingPost();
  const { deps } = await finalAp({ state: "OPEN", base: "dev" }, post);
  const held = (ms: number): FlowDeps => ({ ...deps(ms), reviewHold: async () => true });
  expect(await watchTick(held(T0))).toEqual([FINAL_CLAIM]);
  expect(posts).toEqual([{ key: "ap-12-1", text: KO_TEXT }]);
  expect(await claimOf()).toMatchObject({ finalReport: "released", autoReported: "m-1" });
});

test("autoReport final: a close with no task follow-up (the lead's close) releases the claim, so its report is the lead's", async () => {
  livePane();
  const { posts, post } = recordingPost();
  const { deps } = await finalAp({ state: "OPEN", base: "dev" }, post);
  expect(await watchTick(deps(T0))).toEqual([FINAL_CLAIM]);
  const current = (await at(T0).registry.read("ap-12-1"))!;
  const { finishTask: _finish, ...lead } = deps(T0 + MIN);
  expect((await closeLane(lead, current, "closed by the lead", { force: true })).closed).toBe(true);
  expect(await claimOf()).toMatchObject({ finalReport: "released" });
  expect(posts).toEqual([]);
});

test("autoReport final without a task finisher (dori watch) posts at the claim as all does", async () => {
  const { posts, post } = recordingPost();
  expect(await claimApPr(post, { autoReport: "final" })).toEqual([`LANE_DONE_AUTO_REPORTED ap-12-1 w:p1 ${PR7_EVIDENCE} | ${PR7_SNAPSHOT} report=m-1`]);
  expect(posts).toHaveLength(1);
  expect((await claimOf())?.finalReport).toBeUndefined();
});

test("autoReport all with a task finisher still posts at the claim and never marks a final report", async () => {
  const { posts, post } = recordingPost();
  const green = greenPrLane({ state: "OPEN", base: "dev" });
  const { finishTask } = recordingFinish();
  const deps: FlowDeps = { ...reporting(green.deps(T0), post), finishTask };
  const ap: Lane = { ...green.bound, key: "ap-12-1", task: 12 };
  reserveAutopilot(true);
  await at(T0).registry.write(ap);
  await claimDone(deps, ap, PR7_EVIDENCE, undefined, KO_TEXT);
  expect(await watchTick(deps)).toEqual([`LANE_DONE_AUTO_REPORTED ap-12-1 w:p1 ${PR7_EVIDENCE} | ${PR7_SNAPSHOT} report=m-1`]);
  expect(posts).toHaveLength(1);
  expect((await claimOf())?.finalReport).toBeUndefined();
});

type LaneDag = NonNullable<Awaited<ReturnType<LaneOps["dag"]>>>;

const laneDag: LaneDag = {
  at: T0,
  runs: [{ runId: "run-1", name: "fix", status: "completed", createdAt: new Date(T0 - MIN).toISOString(), updatedAt: new Date(T0).toISOString(), counts: { completed: 1, total: 1 }, nodes: [], waves: [["n1"]] }],
  tasks: [{ id: "st_1", state: "completed" }],
};

/**
 * A toodo-server MCP endpoint for one task (#12) that already has `attachments`: records every request, each upload
 * with its name, content type and body, and each `attach_to_task`.
 */
const fakeToodo = (attachments: unknown[] = []) => {
  const tokenFile = join(state.dir, "mcp-token");
  writeFileSync(tokenFile, "mcp-1\n");
  const requests: string[] = [];
  const uploads: { name: string; contentType: string | null; body: string }[] = [];
  const attached: unknown[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/mcp/attachments") {
      const name = url.searchParams.get("name") ?? "";
      const body = await req.text();
      requests.push("upload");
      uploads.push({ name, contentType: req.headers.get("content-type"), body });
      return Response.json({ id: uploads.length, name, contentType: req.headers.get("content-type"), size: Buffer.byteLength(body) }, { status: 201 });
    }
    const rpc = (await req.json()) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    const { name, arguments: args } = rpc.params;
    requests.push(name);
    let result: unknown;
    if (name === "get_task" && args.id === 12) result = { task: { id: 12 }, attachments };
    else if (name === "attach_to_task") { attached.push(args); result = { task: { id: 12 }, attachments: [] }; }
    else return new Response(null, { status: 400 });
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
  } });
  return { toodoWriter: { url: server.url.href, tokenFile }, requests, uploads, attached, [Symbol.dispose]: () => { void server.stop(true); } };
};

/** Deps whose lane runner answers `dag` with `read`, recording how many lanes the runner had closed at that moment. */
const withDag = (toodoWriter: { url: string; tokenFile: string }, read: () => Promise<LaneDag | undefined>) => {
  const base = depsFor(world, fakeClock(T0), state.dir, { toodoWriter });
  const closesAtRead: number[] = [];
  const deps: FlowDeps = { ...base, ops: { ...base.ops, dag: async () => { closesAtRead.push(closedVia().length); return read(); } } };
  return { deps, closesAtRead };
};

const taskLane: Lane = { ...lane, task: 12 };

test("a close attaches the lane's last workflow DAG to its task as lane-dag-<key>.json before its runner closes the lane", async () => {
  livePane();
  await at(T0).registry.write(taskLane);
  using toodo = fakeToodo();
  const { deps, closesAtRead } = withDag(toodo.toodoWriter, async () => laneDag);
  const r = await closeLane(deps, taskLane, "manual");
  expect(r.closed).toBe(true);
  expect(closesAtRead).toEqual([0]);
  expect(closedVia()).toEqual(["demo-lane"]);
  expect(laneDagAttachmentName("demo-lane")).toBe("lane-dag-demo-lane.json");
  expect(toodo.uploads).toEqual([{ name: "lane-dag-demo-lane.json", contentType: "application/json", body: JSON.stringify(laneDag) }]);
  expect(toodo.attached).toEqual([{ task_id: 12, attachments: [1] }]);
});

test("a close that preserves the lane's work attaches its DAG before the runner close too", async () => {
  await at(T0).registry.write(taskLane);
  using toodo = fakeToodo();
  const { deps, closesAtRead } = withDag(toodo.toodoWriter, async () => laneDag);
  const r = await closeLane(deps, taskLane, "ended", { preserveWork: true, cancelled: { reason: "ended by hand" } });
  expect(r.closed).toBe(true);
  expect(closesAtRead).toEqual([0]);
  expect(toodo.uploads.map((u) => u.name)).toEqual(["lane-dag-demo-lane.json"]);
  expect(toodo.attached).toEqual([{ task_id: 12, attachments: [1] }]);
});

test("a close writes no DAG attachment for a DAG with no run and no task, or for a lane without a task", async () => {
  livePane();
  await at(T0).registry.write(taskLane);
  using toodo = fakeToodo();
  const empty = withDag(toodo.toodoWriter, async () => ({ at: T0, runs: [], tasks: [] }));
  expect((await closeLane(empty.deps, taskLane, "manual")).closed).toBe(true);
  expect(empty.closesAtRead).toEqual([0]);
  livePane();
  const untasked = withDag(toodo.toodoWriter, async () => laneDag);
  expect((await closeLane(untasked.deps, lane, "manual")).closed).toBe(true);
  expect(untasked.closesAtRead).toEqual([]);
  expect(toodo.requests).toEqual([]);
});

test("a close does not attach a DAG file the task already has by name and size", async () => {
  livePane();
  await at(T0).registry.write(taskLane);
  const size = Buffer.byteLength(JSON.stringify(laneDag));
  using toodo = fakeToodo([{ id: 90, name: "lane-dag-demo-lane.json", contentType: "application/json", size }]);
  const { deps } = withDag(toodo.toodoWriter, async () => laneDag);
  expect((await closeLane(deps, taskLane, "manual")).closed).toBe(true);
  expect(toodo.requests).toEqual(["get_task"]);
});

test("a DAG read that fails is logged and does not stop the close", async () => {
  livePane();
  await at(T0).registry.write(taskLane);
  using toodo = fakeToodo();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { deps } = withDag(toodo.toodoWriter, async () => { throw new Error("runner went away"); });
    const r = await closeLane(deps, taskLane, "manual");
    expect(r.closed).toBe(true);
    expect(closedVia()).toEqual(["demo-lane"]);
    expect(toodo.requests).toEqual([]);
    expect(logged.mock.calls.map((c) => String(c[0]))).toContain("TOODO_LANE_DAG_ATTACH_FAILED demo-lane: runner went away");
  } finally { logged.mockRestore(); }
});

test("a conversation lane's clean claim with a PR is auto-reported whatever its done text's language", async () => {
  livePane();
  const { posts, post } = recordingPost();
  const green = greenPrLane({ state: "OPEN", base: "dev" });
  const all = { autoReport: "all" } as const;
  const cBound: Lane = { ...green.bound, conversation: "c" };
  await green.deps(T0).registry.write(cBound);
  await claimDone(reporting(green.deps(T0), post, all), cBound, "https://github.com/acme/app/pull/7 green", undefined, "Fixed it");
  expect(await watchTick(reporting(green.deps(T0), post, all))).toEqual(["LANE_DONE_AUTO_REPORTED demo-lane w:p1 https://github.com/acme/app/pull/7 green | verified: pr=#7 head=ccccccc checks=green conflict=no sig=ok report=m-1"]);
  expect(posts).toEqual([{ key: "demo-lane", text: "Fixed it" }]);
});

test("a conversation lane's clean claim with no PR is never auto-reported: it wakes the lead", async () => {
  const { posts, post } = recordingPost();
  expect((await claimAp(post, KO_TEXT, { ap: { ...reportedAp, conversation: "c" } }))[0]).toBe(URGENT_CLAIM);
  expect(posts).toEqual([]);
});

test("when gh is signed out a new claim, forced close and watch are refused but a duplicate is preserved", async () => {
  const pull = async () => ({ ok: false, code: 1, error: "gh is not ready: run gh auth login" } as const);
  const local = { ...at(T0), github: fakeGitHubApi({ pull }) };
  expect(await claimDone(local, lane, "ready")).toStartWith("LANE_DONE_NOT_CLAIMED demo-lane: GitHub access failed: gh is not ready: run gh auth login");
  expect((await local.registry.read(lane.key))?.claim).toBeUndefined();
  expect((await closeLane(local, lane, "close", { force: true })).lines[0]).toStartWith("REFUSED demo-lane: gh is not ready: run gh auth login");
  expect(await claimDone(at(T0), lane, "ready")).toStartWith("LANE_DONE_CLAIMED ");
  expect(await claimDone(local, lane, "ready")).toStartWith("LANE_DONE_ALREADY_CLAIMED ");
  expect((await watchTick(local))[0]).toStartWith("LANE_WATCH_WARN demo-lane gh is not ready: run gh auth login");
  expect((await local.registry.read(lane.key))?.claim?.emitted).toBe(false);
  expect(closedVia()).toEqual([]);
});

test("an expired merge wait keeps its claim on auth failure and waits for a new observation", async () => {
  const base = at(T0);
  const atClaim = new Date(T0 - 24 * 60 * MIN).toISOString();
  const claim = { at: atClaim, evidence: "ready", emitted: true, pulls: [{ repo: "acme/app", number: 1, sha: "a".repeat(40) }] };
  await base.registry.write({ ...lane, done: "merged acme/app#1", status: "done-claimed", claim });
  let reads = 0, revision = 0;
  const github = fakeGitHubApi({ pull: async () => {
    reads++;
    return { ok: false, code: 1, error: "gh is not ready: run gh auth login" };
  } });
  const deps = { ...base, github, claimChecks: new Map<string, string>(), claimRevision: () => String(revision) };
  expect(await watchTick(deps)).toEqual(["LANE_WATCH_WARN demo-lane gh is not ready: run gh auth login"]);
  expect(await watchTick(deps)).toEqual([]);
  expect(reads).toBe(1);
  revision++;
  await watchTick(deps);
  expect(reads).toBe(2);
  expect(await base.registry.read(lane.key)).toMatchObject({ status: "done-claimed", claim });
  expect(closedVia()).toEqual([]);
});
