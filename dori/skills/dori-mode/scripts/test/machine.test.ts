import { readLane } from "../src/flow-io.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { deadPaneTick, newDeadPaneState, UNRECOGNISED_ALERT_AFTER } from "../src/dead-panes.ts";
import { claimDone, closeLane, objectDone, unpushedWork, watchTick } from "../src/done-flow.ts";
import { closedWorktreeSweep } from "../src/closed-cleanup.ts";
import { freshnessTick } from "../src/freshness.ts";
import { githubTargets } from "../src/github-events.ts";
import { type LaneOps, LaneOpsError, machineRunner, runnerOf } from "../src/lane-ops.ts";
import { adoptLane, laneBriefPath, launchLane, type TaskLaunch } from "../src/launch.ts";
import { footer } from "../src/launch-footer.ts";
import { pauseLane, resumeLane } from "../src/pause.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import type { Runner } from "../src/run.ts";
import { resolveSession } from "../src/session-id.ts";
import { syncRegistry } from "../src/sync.ts";
import { depsFor, fakeClock, newWorld, type OpsEntry, sent, taskInput, withState, type World, withSqliteStore, WT } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00Z");
const MACHINE = "build host";
let state: ReturnType<typeof withState>;
let world: World;
/** The runner label of every facade call, in order: the lane's runner for lane calls, the machine's for pane and host reads. */
let routed: string[];
beforeEach(() => { state = withState(); withSqliteStore(state.dir); world = newWorld(); routed = []; });
afterEach(() => state.done());

const lane = (patch: Partial<Lane> = {}): Lane => ({
  key: "remote-lane", title: "remote", thread: "none", pane: "w:p3", machine: MACHINE,
  brief: join(state.dir, "brief.md"), cwd: "/remote-only/repo", done: "closed acme/app#3",
  openedAt: new Date(T0).toISOString(), ...patch,
});

/** Lane `l` launched or adopted on its task, its brief `briefText` rendered in memory. */
const asTask = (l: Lane, briefText = "work\n"): TaskLaunch => taskInput({
  key: l.key, title: l.title, done: l.done, thread: l.thread, briefText, ...(l.machine ? { machine: l.machine } : {}), ...(l.cwd ? { cwd: l.cwd } : {}),
});

const labelOf = (op: string, first: unknown): string => {
  if (op === "start" || op === "adopt") return machineRunner((first as { machine?: string }).machine);
  if (first && typeof first === "object" && "key" in first) return runnerOf(first as Pick<Lane, "runner" | "machine">);
  if (first && typeof first === "object") return machineRunner((first as { machine?: string }).machine);
  return machineRunner(first as string | undefined);
};

/** Records the runner label of every call; `connected` is a probe, not a call. */
const routing = (ops: LaneOps): LaneOps => Object.fromEntries(Object.entries(ops).map(([name, fn]) => [name, (...args: unknown[]) => {
  if (name !== "connected") routed.push(labelOf(name, args[0]));
  return (fn as (...a: unknown[]) => unknown)(...args);
}])) as LaneOps;

/**
 * Deps over the World whose facade lists the World's panes on the machine only (`remote`), or on this host only, the way
 * two hosts with the same pane ids look; `patch` replaces facade methods.
 */
const deps = (remote = true, patch: Partial<LaneOps> = {}) => {
  const base = depsFor(world, fakeClock(T0), state.dir);
  const panes: LaneOps["panes"] = async (machine) => {
    const all = await base.ops.panes(machine);
    return (machine === MACHINE) === remote ? all : [];
  };
  world.panes = [{ pane_id: "w:p3", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  return { ...base, ops: routing({ ...base.ops, panes, ...patch }) };
};

/** An idle shell pane: launch may start a lane in it. */
const shellPane = (cwd?: string) => {
  world.panes = [{ pane_id: "w:p3", workspace_id: "w", ...(cwd ? { cwd } : {}) }];
  world.inspection = { process: { shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [] } as never };
  world.startResult = { pane: "w:p3", tab: "w:t3", startup: { verdict: "ok", detail: "" } };
};

const opsOf = (op: OpsEntry["op"]) => world.ops.filter((e) => e.op === op);
const startInput = () => opsOf("start")[0]?.args as Record<string, unknown> | undefined;
const expectLeadProbeThenRemote = () => {
  expect(routed[0]).toBe("local");
  expect(opsOf("inspect")[0]?.args).toEqual({ lane: { key: "remote-lane", cwd: "/repo" }, want: {} });
  expect(routed.slice(1)).toEqual(Array(routed.length - 1).fill(MACHINE));
};
const expectRemote = () => {
  expect(routed.length).toBeGreaterThan(0);
  for (const label of routed) expect(label).toBe(MACHINE);
};

test("a remote launch starts the lane through the machine's runner and persists machine", async () => {
  const d = deps();
  shellPane();
  const input = lane();
  // An identical local pane ID must not make the remote pane owned.
  await d.registry.write(lane({ key: "local-owner", machine: undefined }));
  const result = await launchLane(d, asTask(input, "execute the requested work\n"));
  expectRemote();
  expect(result.startup).toStartWith("STARTUP_OK remote-lane w:p3");
  expect(await d.registry.read(input.key)).toMatchObject({ machine: MACHINE, runner: MACHINE, pane: "w:p3", tab: "w:t3", remoteCwd: "/remote-only/repo" });
  expect(startInput()).toMatchObject({ machine: MACHINE, cwd: "/remote-only/repo" });
  // Heavy slots are the lead host's; a remote lane's runner keeps its own.
  expect(startInput()).not.toHaveProperty("heavySlots");
  expect(opsOf("processInfo")).toEqual([]);
  // A remote directory is never checked as a local checkout.
  expect(opsOf("inspect")).toEqual([]);
  // Only the footer's GitHub reads of the Done repo run on the lead; nothing local.
  expect(world.calls).toEqual([]);
});

test("a plain remote launch without --cwd names no directory (the runner's defaultCwd), never the lead's leadCwd", async () => {
  const d = deps();
  world.startResult = { pane: "w:p7", tab: "w:t7", startup: { verdict: "ok", detail: "" } };
  const bare = await launchLane(d, asTask(lane({ pane: undefined, cwd: undefined })));
  expect(startInput()).toMatchObject({ machine: MACHINE });
  expect(startInput()).not.toHaveProperty("cwd");
  expect(bare.lane.cwd).toBeUndefined();
  expect(bare.lane.remoteCwd).toBeUndefined();
});

test("plain remote launch never sends the lead's leadCwd", async () => {
  const d = deps();
  const config = { ...d.config, leadCwd: "/lead-only-dir" };
  world.startResult = { pane: "w:p8", tab: "w:t8", startup: { verdict: "ok", detail: "" } };
  expect((await launchLane({ ...d, config }, asTask(lane({ pane: undefined })))).lane.tab).toBe("w:t8");
  expectRemote();
  expect(startInput()).toMatchObject({ machine: MACHINE, cwd: "/remote-only/repo" });
  expect(startInput()).not.toHaveProperty("target");
  expect(JSON.stringify(startInput())).not.toContain("/lead-only-dir");
  expect(await d.registry.read("remote-lane")).toMatchObject({ remoteCwd: "/remote-only/repo" });
  expect((await d.registry.read("remote-lane"))?.cwd).toBeUndefined();
});

test("a remote launch hands the complete brief text to the machine's runner, never a lead-local path", async () => {
  const d = deps();
  shellPane();
  const input = lane({ key: `remote-posix-${process.pid}` });
  await launchLane(d, asTask(input, "literal ' quote and $(printf INJECTED) and `printf INJECTED`\n"));
  const shipped = await Bun.file(laneBriefPath(state.dir, input.key)).text();
  const start = startInput();
  expect(start?.briefText).toBe(shipped);
  expect(String(start?.briefText)).toContain(`~/.toodo/runner/bin/dori report ${input.key} done`);
  expect(JSON.stringify(start)).not.toContain(state.dir);
});

test("remote footer reports through the runner's lane CLI; local footer through dori report; neither types into a pane", () => {
  const remote = footer(lane());
  expect(remote).toContain('~/.toodo/runner/bin/dori report remote-lane done --text "<one line>"');
  expect(remote).not.toContain("dori claim-done remote-lane");
  expect(remote).not.toContain("[REPORT]");
  expect(remote).not.toContain("hc:t1");
  const local = footer(lane({ machine: undefined }));
  expect(local).toContain('When done: dori report remote-lane done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version>"');
  expect(local).not.toContain("~/.toodo/runner/bin/dori");
  expect(local).not.toContain("[REPORT]");
  for (const text of [local, remote]) {
    expect(text).toContain("Rewritten paths under briefs/<key>.files are read-only snapshots of lead files; do not edit them. Write every output to DORI_LANE_OUT, including updated versions of an attached file.");
    expect(text).toContain('Write report files in DORI_LANE_OUT (POSIX: "$DORI_LANE_OUT"; PowerShell: "$env:DORI_LANE_OUT"). Finish writing before claiming done. dori ships that entire directory to the lead when you run claim-done or report done; files elsewhere are not collected. Keep each file at or below 262144 bytes and the directory at or below 393216 bytes total, with at most 64 files.');
  }
});

test("close runs a remote lane's command signals in the local leadCwd, also for entries that stored the remote path", async () => {
  for (const entry of [lane({ cwd: undefined, remoteCwd: "D:\\dev\\app" }), lane({ cwd: "D:\\dev\\app" })]) {
    world.ops = [];
    const d = deps();
    await d.registry.write(entry);
    const result = await closeLane(d, { ...entry, done: 'command ["gh","pr","list"] stdout~"MERGED"' }, "verified");
    expect(result.closed).toBe(false);
    expect(result.lines[0]).toContain("gh commands are unsupported");
    expect(world.calls.some(([cmd]) => cmd === "gh")).toBe(false);
    const allowed = await closeLane(d, { ...entry, done: 'command ["notify"]' }, "verified");
    expect(allowed.closed).toBe(true);
    const asked = opsOf("inspect").map((e) => (e.args as { want: Record<string, unknown> }).want).filter((want) => want.done !== undefined);
    expect(asked).toEqual([{ done: 'command ["notify"]', doneCwd: d.config.leadCwd }]);
  }
});

test("adopt --machine keeps the given directory as the remote path, never as a local cwd", async () => {
  const d = deps();
  const adopted = await adoptLane(d, { ...asTask(lane({ cwd: "D:\\dev\\app" })), pane: "w:p3" });
  expect(adopted).toMatchObject({ remoteCwd: "D:\\dev\\app", runner: MACHINE });
  expect(adopted.cwd).toBeUndefined();
  expect(opsOf("adopt")[0]?.args).toMatchObject({ key: "remote-lane", machine: MACHINE, pane: "w:p3", cwd: "D:\\dev\\app" });
  expect((await adoptLane(d, { ...asTask(lane({ key: "local-adopted", machine: undefined, cwd: "/repo/x" })), pane: "w:p4" })).cwd).toBe("/repo/x");
});

test("adopt without --machine refuses a pane id the local runner does not list; with --machine the same id is adopted", async () => {
  let d = deps();
  const adopt = d.ops.adopt;
  d = deps(true, {
    adopt: async (input) => {
      if (!input.machine) throw new LaneOpsError("LANE_OP_FAILED", "local", "RUNNER_LANE_PANE_MISSING pane w:p3 not found");
      return adopt(input);
    },
  });
  await expect(adoptLane(d, { ...asTask(lane({ machine: undefined })), pane: "w:p3" })).rejects.toThrow("needs --machine");
  expect(await d.registry.read("remote-lane")).toBeNull();
  expect((await adoptLane(d, { ...asTask(lane()), pane: "w:p3" })).machine).toBe(MACHINE);
});

test("a remote start the runner refuses is not registered as a launched lane", async () => {
  const d = deps(true, { start: async () => { throw new LaneOpsError("LANE_OP_FAILED", MACHINE, "RUNNER_LANE_START_FAILED machine disconnected"); } });
  const input = lane({ pane: undefined });
  await expect(launchLane(d, asTask(input))).rejects.toThrow("machine disconnected");
  expect(await d.registry.read(input.key)).toBeNull();
});

test("a remote startup failure the runner reports becomes the STARTUP_ERROR line", async () => {
  const d = deps();
  world.startResult = { pane: "w:p3", tab: "w:t3", startup: { verdict: "error", detail: "Error: No API key" } };
  const input = lane({ pane: undefined });
  expect((await launchLane(d, asTask(input))).startup).toBe("STARTUP_ERROR remote-lane w:p3: Error: No API key");
  expectRemote();
});

test("adopt records machine and sync reads its inventory and session through the machine's runner", async () => {
  const d = deps();
  await adoptLane(d, { ...asTask(lane()), pane: "w:p3" });
  expect((await d.registry.read("remote-lane"))?.machine).toBe(MACHINE);
  world.inspection = { session: { id: "remote-session", via: "argv" } };
  const result = await syncRegistry(d, true);
  expect(result.drift).toEqual([]);
  expect(result.rows[0]?.session).toBe("remote-session (argv)");
  expect((await d.registry.read("remote-lane"))?.session).toBe("remote-session");
  expect(opsOf("panes").map((e) => e.args)).toContainEqual({ machine: MACHINE });
  const asked = opsOf("inspect").at(-1)?.args as { lane: Lane; want: Record<string, unknown> };
  expect(asked.lane).toMatchObject({ key: "remote-lane", machine: MACHINE, pane: "w:p3" });
  expect(asked.want).toMatchObject({ session: true });
});

test("local entries stay local without machine: every call goes to the local runner", async () => {
  const d = deps(false);
  const input = lane({ machine: undefined });
  await adoptLane(d, { ...asTask(input), pane: "w:p3" });
  await syncRegistry(d, false);
  expect((await d.registry.read(input.key))?.machine).toBeUndefined();
  expect(routed.length).toBeGreaterThan(0);
  // sync lists every machine a lane is on; with no remote lane that is only this host.
  expect(routed.every((label) => label === "local")).toBe(true);
});

test("remote pause pauses the goal and interrupts only the remote turn, through the machine's runner", async () => {
  const d = deps();
  const input = lane();
  for (const pane of world.panes) pane.agent_status = "working";
  world.onEscapeStatus = "idle";
  const result = await pauseLane(d, input, "wait");
  expect(result.code).toBe(0);
  expect(result.lane.status).toBe("paused");
  expectRemote();
  expect(opsOf("pause").map((e) => (e.args as { step?: string }).step)).toEqual(["goal", "stop"]);
});

test("remote resume reads back the remote goal before restoring lane state", async () => {
  const d = deps();
  const result = await resumeLane(d, lane({ status: "paused" }), "go");
  expect(result.code).toBe(0);
  expect(result.lane.status).toBe("working");
  expect(opsOf("resume")).toHaveLength(1);
  expectRemote();
});

test("claim and objection messages route to the remote lane's runner", async () => {
  const d = deps();
  await claimDone(d, lane(), "verified");
  await objectDone(d, lane(), ["not yet"]);
  expectRemote();
  expect(opsOf("send")).toHaveLength(2);
});

test("an objection tells a remote lane to read the reasons with its runner's dori, and never types them", async () => {
  const d = deps();
  await d.registry.write(lane());
  await claimDone(d, lane(), "closed acme/app#3");
  await objectDone(d, (await d.registry.read("remote-lane")) ?? lane(), ["changelog missing"]);
  const objection = sent(world).at(-1) ?? "";
  expect(objection).toBe("[LEAD] not done: the Done check of remote-lane did not pass; the lead has the reasons. Read them with ~/.toodo/runner/bin/dori lane status remote-lane, keep working on the PR you already opened, and claim again when fixed; never open a second PR for the same work: if your PR is from a branch other than the one a `pr` Done signal names, report blocked with its link instead. Confirm you got this message: ~/.toodo/runner/bin/dori report ack not-done-remote-lane-1767268800000");
  expectRemote();
});

test("freshness nudges a quiet remote lane through its runner without touching the local namesake", async () => {
  const d = deps();
  await d.registry.write(lane({ openedAt: new Date(T0 - 16 * 60_000).toISOString() }));
  expect((await freshnessTick(d)).map((act) => act.kind)).toEqual(["nudged"]);
  expectRemote();
  expect(opsOf("send")[0]?.args).toMatchObject({ text: expect.stringContaining("~/.toodo/runner/bin/dori report remote-lane"), opts: { refuseWhileAsking: true } });
});

test("dead-panes scopes remote reads and state independently from local IDs", async () => {
  const d = deps();
  world.panes = [{ pane_id: "w:p3", workspace_id: "w" }, { pane_id: "w:p9", workspace_id: "w" }];
  world.screen = "agent has stopped";
  const seen = new Set<string>();
  const memory = newDeadPaneState();
  expect(await deadPaneTick(d.ops, d.config, seen, "hour", memory, [lane()])).toEqual([]);
  const result = await deadPaneTick(d.ops, d.config, seen, "hour", memory, [lane()]);
  expect(result).toEqual([`DEAD_PANE w:p3 machine=${MACHINE}`]);
  const reads = opsOf("screen").map((e) => e.args as { machine?: string; pane?: string; lines?: number });
  expect(reads).toContainEqual({ machine: MACHINE, pane: "w:p3", lines: 6 });
  expect(reads.some((r) => r.pane === "w:p9")).toBe(false);
});

test("dead-panes reads a remote lane pane in any workspace", async () => {
  const d = deps();
  world.panes = [{ pane_id: "w:p3", workspace_id: "w" }];
  world.screen = "agent has stopped";
  const config = d.config;
  const seen = new Set<string>();
  const memory = newDeadPaneState();
  expect(await deadPaneTick(d.ops, config, seen, "hour", memory, [lane()])).toEqual([]);
  expect(await deadPaneTick(d.ops, config, seen, "hour", memory, [lane()])).toEqual([`DEAD_PANE w:p3 machine=${MACHINE}`]);
});

test("dead-panes never alerts on a remote host's own panes over several sweeps", async () => {
  const d = deps();
  // The machine's runner lists the lane's working pane plus panes no lane owns: a plain shell and another workspace's pane.
  world.panes = [
    { pane_id: "w:p3", workspace_id: "w", agent: "pi", agent_status: "working" },
    { pane_id: "w:p9", workspace_id: "w" },
    { pane_id: "x:p1", workspace_id: "x" },
  ];
  world.screen = "user@build:~$ ";
  const seen = new Set<string>();
  const memory = newDeadPaneState();
  for (let tick = 0; tick <= UNRECOGNISED_ALERT_AFTER; tick++) expect(await deadPaneTick(d.ops, d.config, seen, "hour", memory, [lane()])).toEqual([]);
  expect(opsOf("screen")).toEqual([]);
  // With no lane registered on the machine, the sweep does not ask its runner at all.
  routed = [];
  for (let tick = 0; tick <= UNRECOGNISED_ALERT_AFTER; tick++) expect(await deadPaneTick(d.ops, d.config, seen, "hour", memory, [])).toEqual([]);
  expect(routed).not.toContain(MACHINE);
});

test("remote worktree checks and cleanup skip explicitly and never ask for git", async () => {
  const d = deps();
  const input = lane({ worktrees: ["/remote-only/repo"] });
  expect(await unpushedWork(d, input)).toEqual([]);
  expect(await closedWorktreeSweep(d, { ...input, closedAt: new Date(T0).toISOString(), receipt: { cleanup: ["worktree /data/repos/worktrees/x kept: dirty"] } })).toEqual([]);
  const result = await closeLane(d, input, "verified");
  expect(result.closed).toBe(true);
  expect(result.lines.some((line) => line.startsWith("WORKTREE_CHECK SKIPPED"))).toBe(true);
  expect((await d.registry.read(input.key))?.receipt).toMatchObject({ worktreeCheck: { status: "skipped" } });
  expect(opsOf("git")).toEqual([]);
  expect(opsOf("inspect").some((e) => (e.args as { want: { git?: boolean } }).want.git)).toBe(false);
  expect(world.calls.some((argv) => argv[0] === "git")).toBe(false);
  expectLeadProbeThenRemote();
});

test("a closed remote lane's worktrees under its runner's root are queued at the close and removed once clean and pushed", async () => {
  const d = { ...deps(), runnerWorktreeRoot: (label: string) => (label === MACHINE ? "/repo/.wt" : undefined) };
  world.aheadCount = "1";
  expect((await closeLane(d, lane(), "verified")).closed).toBe(true);
  const closed = (await d.registry.read("remote-lane")) as Lane;
  expect(closed.receipt).toMatchObject({ worktreeCheck: { status: "skipped" } });
  // Only the lane's worktree under the root: the checkout at /repo is outside it.
  expect((closed.receipt as { cleanup: string[] }).cleanup.filter((l) => l.startsWith("worktree /"))).toEqual([`worktree ${WT} queued: remote lane, removed by the closed-lane cleanup once clean and pushed`]);
  expect(closed.receipt).toMatchObject({ queue: { worktrees: [{ path: WT, root: WT }], branches: [] } });
  expect(opsOf("git")).toEqual([]);
  // A commit no remote has keeps it, and so does any change.
  expect(await closedWorktreeSweep(d, closed)).toEqual([]);
  world.aheadCount = "0";
  world.dirty = " M file.ts\n";
  expect(await closedWorktreeSweep(d, closed)).toEqual([]);
  expect(opsOf("git")).toEqual([]);
  world.dirty = "";
  expect(await closedWorktreeSweep(d, closed)).toEqual([`WORKTREE_CLEANED remote-lane ${WT}`]);
  expect(opsOf("git").map((e) => e.args)).toEqual([{ op: "worktree-remove", root: WT, path: WT, opts: { cmdId: `op:remote-lane/worktree-remove/${WT}:1` } }]);
  expect(opsOf("exists").every((e) => (e.args as { machine?: string }).machine === MACHINE)).toBe(true);
  // The queue is marked done: the next pass reads nothing back and removes nothing.
  expect(await closedWorktreeSweep(d, (await d.registry.read("remote-lane")) as Lane)).toEqual([]);
  expect(opsOf("git")).toHaveLength(1);
  expectLeadProbeThenRemote();
});

test("a remote close whose cwd is no checkout queues <root>/<repo name>-<key> of each checkout its runner reported that exists there", async () => {
  const base = deps();
  // The lane's cwd is the runner's lane directory, no checkout: its runner lists no worktree from it.
  const inspect: LaneOps["inspect"] = async (l, want) => ({ ...(await base.ops.inspect(l, want)), git: { worktrees: [] } });
  const d = {
    ...base, ops: { ...base.ops, inspect },
    runnerWorktreeRoot: (label: string) => (label === MACHINE ? "/repo/.wt" : undefined),
    runnerCheckouts: (label: string) => (label === MACHINE ? [{ repo: "acme/App", path: "/repo" }, { repo: "acme/gone", path: "/gone" }] : []),
  };
  world.removed.push("/repo/.wt/gone-remote-lane");
  expect((await closeLane(d, lane(), "verified")).closed).toBe(true);
  const closed = (await d.registry.read("remote-lane")) as Lane;
  expect(closed.receipt).toMatchObject({ queue: { worktrees: [{ path: "/repo/.wt/app-remote-lane", root: "/repo/.wt/app-remote-lane" }], branches: [] } });
  expect(opsOf("exists").map((e) => e.args)).toContainEqual({ machine: MACHINE, paths: ["/repo/.wt/app-remote-lane", "/repo/.wt/gone-remote-lane"] });
  expectLeadProbeThenRemote();
});

test("a closed remote lane's own directory is its remoteCwd: swept under its runner's root, from inside itself, once clean and pushed", async () => {
  const d = { ...deps(), runnerWorktreeRoot: (label: string) => (label === MACHINE ? "/repo/.wt" : undefined) };
  const closed = lane({ remoteCwd: WT, status: "closed", closedAt: new Date(T0).toISOString(), receipt: { cleanup: [] } });
  await d.registry.write(closed);
  expect(await closedWorktreeSweep(d, closed)).toEqual([`WORKTREE_CLEANED remote-lane ${WT}`]);
  expect(opsOf("git").map((e) => e.args)).toEqual([{ op: "worktree-remove", root: WT, path: WT, opts: { cmdId: `op:remote-lane/worktree-remove/${WT}:1` } }]);
  expectRemote();
});

test("an open remote lane working in a closed lane's worktree (its remoteCwd) keeps that worktree", async () => {
  const d = { ...deps(), runnerWorktreeRoot: (label: string) => (label === MACHINE ? "/repo/.wt" : undefined) };
  const closed = lane({ status: "closed", closedAt: new Date(T0).toISOString(), receipt: { cleanup: [], queue: { worktrees: [{ path: WT, root: WT }], branches: [] } } });
  await d.registry.write(closed);
  await d.registry.write(lane({ key: "next-lane", pane: "w:p4", cwd: undefined, remoteCwd: WT }));
  expect(await closedWorktreeSweep(d, closed)).toEqual([]);
  expect(opsOf("git")).toEqual([]);
});

test("watch settles a remote claim using remote close and records skipped worktree detail", async () => {
  const d = deps();
  await d.registry.write(lane({ status: "done-claimed", claim: { at: new Date(T0 - 6 * 60_000).toISOString(), evidence: "verified", emitted: true } }));
  expect((await watchTick(d))[0]).toStartWith("LANE_CLOSED");
  expect((await d.registry.read("remote-lane"))?.receipt).toMatchObject({ worktreeCheck: { status: "skipped" } });
  expect(opsOf("close")).toHaveLength(1);
  expectLeadProbeThenRemote();
});

test("no remote lane is read from its screen for a report, whatever footer it was launched with", async () => {
  for (const registered of [lane({ reportVia: "cli", runner: MACHINE }), lane()]) {
    const d = deps();
    await d.registry.write(registered);
    world.screen = "[REPORT] remote-lane | question | which base branch?\n[REPORT] remote-lane | done | closed acme/app#3\n❯ ";
    expect(await watchTick(d)).toEqual([]);
    expect(opsOf("screen")).toEqual([]);
    const after = await d.registry.read("remote-lane");
    expect(after && statusOf(after)).toBe("working");
    expect(after?.remoteReportsSeen).toBeUndefined();
  }
});

test("remote session lookup cannot mistake a local matching PID for its session", async () => {
  const calls: string[][] = [];
  const run: Runner = async (argv) => {
    calls.push([...argv]);
    return { code: 0, err: "", out: JSON.stringify({ address: "t3", state: "live", pid: 100 }) };
  };
  const result = await resolveSession("hc:t3", "/repo", [{ pid: 200, ppid: 100, cmd: "omo --session-id wrong-local" }], {
    run, sessionsDir: "/local/sessions", listDir: () => { throw new Error("must not read local sessions"); },
  }, { machine: MACHINE });
  expect(result).toEqual({ id: "", via: "none" });
  expect(calls).toEqual([["hc", "--json", "get", "t3"]]);
});

test("GitHub supervision keeps remote signal targets without asking any runner for remote paths", async () => {
  const d = deps();
  const targets = await githubTargets([lane({ done: 'merged acme/app#7; command ["gh","pr","list","-R","other/repo","--head","remote-branch"]' })], d.ops);
  expect([...targets.get("acme/app")?.numbers ?? []]).toEqual([7]);
  expect([...targets.get("other/repo")?.branches ?? []]).toEqual(["remote-branch"]);
  expect(world.ops).toEqual([]);
  expect(world.calls).toEqual([]);
});

test("sync's session update re-reads the lane, so an objection written while sync ran survives", async () => {
  const objection = { at: new Date(T0).toISOString(), reasons: ["unpushed work"] };
  let d = deps();
  const inspect = d.ops.inspect;
  const registry = d.registry;
  d = deps(true, {
    inspect: async (l, want) => {
      const current = await registry.read("remote-lane");
      if (want.session && current && !current.objection) await registry.write({ ...current, status: "not-done", objection });
      return inspect(l, want);
    },
  });
  await adoptLane(d, { ...asTask(lane()), pane: "w:p3" });
  world.inspection = { session: { id: "remote-session", via: "argv" } };
  await syncRegistry(d, true);
  const after = await d.registry.read("remote-lane");
  expect(after?.session).toBe("remote-session");
  expect(after?.objection).toEqual(objection);
  expect(after?.status).toBe("not-done");
});

test("mixed remote Done preserves duplicate checks and quoted separators without sending GitHub commands", async () => {
  const d = deps();
  const cmd = 'command ["notify","a;b"]';
  const legacy = `command ${JSON.stringify(["C:\\tools\\GH.EXE", "pr", "list"])}`;
  const parts = [cmd, "closed acme/app#3", cmd, legacy, 'pr acme/app "a;b"', "closed acme/app#3"];
  const read = await readLane(d, lane({ done: parts.join("; ") }), { done: true });
  expect(read.checks?.map((c) => c.signal)).toEqual(parts);
  expect(read.checks?.map((c) => c.ok)).toEqual([true, true, true, false, false, true]);
  expect(read.checks?.[3]?.error).toContain("unsupported");
  expect(world.calls).toEqual([["notify", "a;b"], ["notify", "a;b"]]);
  expect(opsOf("inspect")[0]?.args).toMatchObject({ want: { done: `${cmd}; ${cmd}`, doneCwd: d.config.leadCwd } });
});

test("an absent, short or mismatched runner answer cannot pass mixed Done", async () => {
  const cmd = 'command ["notify"]';
  const ok = { signal: cmd, ok: true, detail: "ok" };
  for (const checks of [undefined, [ok], [ok, { ...ok, signal: "wrong" }]]) {
    world.inspection = { done: checks && { cwd: "/repo", fallback: false, checks } };
    const read = await readLane(deps(), lane({ done: `${cmd}; closed acme/app#3; ${cmd}` }), { done: true });
    expect(read.checks?.[1]?.ok).toBe(true);
    expect(read.checks?.[2]?.error).toContain("runner check");
  }
});
