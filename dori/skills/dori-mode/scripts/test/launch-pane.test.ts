import { fakeGitHubApi } from "./fake-github.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { footer, footerDoneRules, laneCli, ULW_CONTEXT_RULE } from "../src/launch-footer.ts";
import { LANE_SKILL_PATH } from "../src/lane-skill.ts";
import { continuedSession, laneBriefPath, LaunchError, type LaunchInput, launchLane, parseLaneTask, ProfileRefusal, type TaskLaunch, SandboxRefusal, STARTUP_POLL_MS, STARTUP_POLLS, startupLine, validateLaunch } from "../src/launch.ts";
import { defaultWorktreeBase } from "../src/launch-service.ts";
import { LaneOpsError, laneOps, type StartInput } from "../src/lane-ops.ts";
import type { Lane } from "../src/registry.ts";
import type { RunnerCall } from "../src/runner/call.ts";
import type { LaneInspection } from "../src/runner/protocol.ts";
import { depsFor, fakeClock, newWorld, taskInput, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
let state: ReturnType<typeof withState>;
let world: World;
let wt: string;
beforeEach(() => {
  state = withState();
  world = newWorld();
  wt = join(state.dir, "worktree");
  mkdirSync(wt);
});
afterEach(() => state.done());

/** deps whose runner starts lanes in a new terminal `w:p3` (tab `w:t7`). */
const deps = () => {
  const base = depsFor(world, fakeClock(T0), state.dir);
  // The directories here are outside git: the placement check has nothing to compare.
  world.inspection = { git: undefined } as Partial<LaneInspection>;
  world.startResult = { pane: "w:p3", tab: "w:t7", startup: { verdict: "ok", detail: "ready" } };
  return base;
};

const input = (extra: Partial<TaskLaunch> = {}) => taskInput({ key: "pane-lane", title: "t", done: "closed acme/app#3", ...extra });
/** A relaunch of the registered pane-lane from its recorded brief file. */
const relaunch = (extra: { readonly sandbox?: true } = {}) => ({ kind: "relaunch" as const, key: "pane-lane", title: "t", brief: join(state.dir, "brief.md"), done: "closed acme/app#3", cwd: wt, ...extra });
const writeBrief = () => Bun.write(join(state.dir, "brief.md"), "goal: do it\n");
const starts = (): StartInput[] => world.ops.filter((e) => e.op === "start").map((e) => e.args as StartInput);

const expectRefused = async (d: ReturnType<typeof deps>, extra: Partial<TaskLaunch>, message: RegExp) => {
  const attempt = launchLane(d, input(extra));
  await expect(attempt).rejects.toBeInstanceOf(LaunchError);
  await expect(attempt).rejects.toThrow(message);
  expect(await d.registry.read("pane-lane")).toBeNull();
  expect(starts()).toEqual([]);
  // A refused launch writes no brief snapshot.
  expect(existsSync(laneBriefPath(state.dir, "pane-lane"))).toBe(false);
};

test("a launch starts the lane through its runner and registers the pane and tab it returns", async () => {
  const d = deps();
  const r = await launchLane(d, input({ cwd: wt }));
  expect(starts()).toHaveLength(1);
  const start = starts()[0]!;
  expect(start).not.toHaveProperty("target");
  expect(start).toMatchObject({ key: "pane-lane", keywords: "ulw set goal and work", sandbox: true, cwd: wt, done: "closed acme/app#3" });
  expect(start.machine).toBeUndefined();
  expect(start.briefText).toContain("## Lane footer (written by dori launch)");
  expect(r.lane).toMatchObject({ pane: "w:p3", tab: "w:t7", runner: "local", reportVia: "cli" });
  expect(await d.registry.read("pane-lane")).toMatchObject({ pane: "w:p3", tab: "w:t7", runner: "local" });
  expect((await d.registry.read("pane-lane"))?.launchReservation).toBeUndefined();
  expect(await Bun.file(laneBriefPath(state.dir, "pane-lane")).text()).toContain("## Lane footer (written by dori launch)");
  expect(r.startup).toBe("STARTUP_OK pane-lane w:p3");
});

test("a lane its owner ends while it starts stays closed and does not start its task again", async () => {
  const d = deps();
  expect((await launchLane(d, input({ cwd: wt }))).notes).toContainEqual(expect.stringContaining("LANE_TASK_LINK"));
  const start: typeof d.ops.start = async (s) => {
    const started = await d.ops.start(s);
    await d.registry.patch(s.key, { status: "closed", closedAt: new Date(T0).toISOString() });
    return started;
  };
  const r = await launchLane({ ...d, ops: { ...d.ops, start } }, input({ key: "ended-lane", cwd: wt }));
  expect(r.notes).not.toContainEqual(expect.stringContaining("LANE_TASK_LINK"));
  expect((await d.registry.read("ended-lane"))?.status).toBe("closed");
});

test("a sandboxed local lane reaches the runner as lane.start with agentProfile sandboxed, and the returned pane is recorded", async () => {
  const base = deps();
  const calls: { label: string; type: string; body: Record<string, unknown> }[] = [];
  const call: RunnerCall = {
    call: async (label, type, body) => {
      calls.push({ label, type, body: body as Record<string, unknown> });
      return { cmdId: "c1", state: "verified", detail: "started", result: { pane: "w:p9", tab: "w:t9", startup: { verdict: "ok", detail: "ready" } } } as never;
    },
    query: async (_label, type, body) => {
      if (type !== "q.lane.inspect") throw new Error(`no ${type} expected`);
      return { status: "missing", cwd: (body as { cwd?: string }).cwd ?? "", cwdExists: true } as never;
    },
    connected: () => true,
  };
  const ops = laneOps(call, { now: () => T0 });
  const config = { ...base.config, laneSandbox: { command: ["lane-sandbox"] } };
  const r = await launchLane({ ...base, ops, config, which: () => "/usr/local/bin/lane-sandbox" }, input({ cwd: wt }));
  expect(calls.map((c) => [c.label, c.type])).toEqual([["local", "lane.start"]]);
  expect(calls[0]?.body).toMatchObject({ key: "pane-lane", agentProfile: "sandboxed", sandbox: true, cwd: wt, mode: "ulw", heavySlots: config.heavySlots, heavyMaxLoad: config.heavyMaxLoad });
  expect(r.lane).toMatchObject({ pane: "w:p9", tab: "w:t9", sandbox: true });
  const stored = await base.registry.read("pane-lane");
  expect(stored).toMatchObject({ pane: "w:p9", tab: "w:t9" });
  expect(stored?.status).toBeUndefined();
  expect(stored?.launchReservation).toBeUndefined();
  expect(calls[0]?.body.files).toEqual({ run: stored!.fileRun, tree: { directories: [], files: [] }, references: [] });
});

/** deps for a key `laneConversation` names, on a Toodo server that has every capability; `probes` counts its probes. */
const talkDeps = () => {
  const base = deps();
  const probes: string[] = [];
  return { probes, d: { ...base, config: { ...base.config, laneConversation: ["pane-*"] },
    toodoCapabilities: async () => { probes.push("probe"); return {
      effectKey: true, statusLine: true, takeIds: true, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
    }; } } };
};

test("a first launch is a conversation lane only when its key, the server and its runner's live feature agree, and records it", async () => {
  const { d, probes } = talkDeps();
  world.laneAnswer = true;
  const r = await launchLane(d, input({ cwd: wt }));
  expect(starts()[0]?.conversation).toBe("c");
  expect(starts()[0]?.briefText).toContain(`\nRead ${LANE_SKILL_PATH} to the end before anything else`);
  expect(r.lane.conversation).toBe("c");
  expect((await d.registry.read("pane-lane"))?.conversation).toBe("c");
  expect(probes).toHaveLength(1);
  // A key the config does not name is never probed; a runner without the feature, or a server without a capability, makes a legacy lane.
  const legacy = async (key: string, patch: Partial<typeof d>) => {
    const l = await launchLane({ ...d, ...patch }, input({ key, cwd: wt }));
    const start = starts().at(-1)!;
    expect(start, key).not.toHaveProperty("conversation");
    expect(start.briefText, key).not.toContain(LANE_SKILL_PATH);
    expect(start.briefText, key).toContain("- Owner decisions go through omo's question tool ask_user_question");
    expect(l.lane.conversation, key).toBeUndefined();
  };
  await legacy("other-lane", {});
  expect(probes).toHaveLength(1);
  await legacy("pane-no-take", { toodoCapabilities: async () => ({
    effectKey: true, statusLine: true, takeIds: false, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
  }) });
  await legacy("pane-probe-fails", { toodoCapabilities: async () => { throw new Error("down"); } });
  world.laneAnswer = false;
  await legacy("pane-old-runner", {});
});

test("a runner that loses the feature before dispatch launches a first lane legacy, with no unknown field", async () => {
  const { d } = talkDeps();
  const answers = [true, true];
  const r = await launchLane({ ...d, ops: { ...d.ops, laneAnswerSupported: async () => answers.shift() ?? false } }, input({ cwd: wt }));
  expect(starts()[0]).not.toHaveProperty("conversation");
  expect(starts()[0]?.briefText).not.toContain(LANE_SKILL_PATH);
  expect(starts()[0]?.briefText).toContain("- Owner decisions go through omo's question tool ask_user_question");
  expect(r.lane.conversation).toBeUndefined();
  expect((await d.registry.read("pane-lane"))?.conversation).toBeUndefined();
});

test("a conversation lane relaunched onto a runner without the feature keeps its mode and gets the lane skill inline", async () => {
  const { d, probes } = talkDeps();
  await writeBrief();
  const talk: Lane = { key: "pane-lane", title: "t", thread: "none", brief: join(state.dir, "brief.md"), done: "closed acme/app#3", openedAt: "x", cwd: wt, reportVia: "cli", runner: "local", conversation: "c" };
  await d.registry.write(talk);
  world.laneAnswer = false;
  const r = await launchLane({ ...d, config: { ...d.config, laneConversation: [] } }, relaunch(), talk);
  expect(starts()[0]).not.toHaveProperty("conversation");
  expect(starts()[0]?.briefText).toContain("Read the lane skill below to the end before anything else");
  expect(starts()[0]?.briefText).toContain("dori report <key> reply --to <id> --token <token> --text");
  expect(r.lane.conversation).toBe("c");
  expect((await d.registry.read("pane-lane"))?.conversation).toBe("c");
  // Back on a runner with the feature, it points at the skill that runner writes again.
  world.laneAnswer = true;
  await launchLane(d, relaunch(), (await d.registry.read("pane-lane"))!);
  expect(starts()[1]?.conversation).toBe("c");
  expect(starts()[1]?.briefText).toContain(LANE_SKILL_PATH);
  expect(probes).toEqual([]);
});

/** A closed lane `old-lane` on runner `local` that recorded omo session `ses-1`, with `patch` over it. */
const closedLane = (patch: Partial<Lane> = {}): Lane => ({
  key: "old-lane", title: "t", thread: "none", brief: join(state.dir, "brief.md"), done: "closed acme/app#3", openedAt: "x", cwd: wt,
  reportVia: "cli", runner: "local", closedAt: new Date(T0).toISOString(), omoSession: "ses-1", ...patch,
});

test("--continue-from hands a closed lane's omo session to a launch on its runner, and the start carries it", async () => {
  const d = deps();
  world.sessionFork = true;
  await d.registry.write(closedLane());
  const continued = await continuedSession(d, input({ cwd: wt }), "old-lane");
  expect(continued).toEqual({ session: "ses-1", line: "LAUNCH_CONTINUES pane-lane continues lane old-lane's omo session ses-1" });
  await launchLane(d, input({ cwd: wt, session: continued.session }));
  expect(starts()[0]?.session).toBe("ses-1");
  // A remote closed lane continues on its own machine.
  await d.registry.write(closedLane({ key: "far-lane", runner: "m1", machine: "m1", omoSession: "ses-2" }));
  expect((await continuedSession(d, input({ machine: "m1" }), "far-lane")).session).toBe("ses-2");
});

test("--continue-from refuses an unknown, open, web-manual or session-less lane, another machine, and a web-manual launch", async () => {
  const d = deps();
  world.sessionFork = true;
  await d.registry.write(closedLane({ key: "open-lane", closedAt: undefined }));
  await d.registry.write(closedLane({ key: "manual-lane", webManual: true }));
  await d.registry.write(closedLane({ key: "bare-lane", omoSession: undefined }));
  await d.registry.write(closedLane({ key: "far-lane", runner: "m1", machine: "m1" }));
  await d.registry.write(closedLane());
  const refused = async (from: string, code: string, launch: LaunchInput = input({ cwd: wt })) => {
    const attempt = continuedSession(d, launch, from);
    await expect(attempt).rejects.toBeInstanceOf(LaunchError);
    await expect(attempt).rejects.toThrow(new RegExp(`^${code} pane-lane: `));
  };
  await refused("no-lane", "LAUNCH_CONTINUE_UNKNOWN");
  await refused("open-lane", "LAUNCH_CONTINUE_OPEN");
  await refused("manual-lane", "LAUNCH_CONTINUE_MANUAL");
  await refused("bare-lane", "LAUNCH_CONTINUE_NO_SESSION");
  await refused("far-lane", "LAUNCH_CONTINUE_MACHINE");
  await refused("old-lane", "LAUNCH_CONTINUE_MACHINE", input({ machine: "m1" }));
  const manual = { kind: "manual" as const, key: "pane-lane", title: "t", done: "", task: 9, brief: join(state.dir, "brief.md"), manualRequest: "r1" };
  await refused("old-lane", "LAUNCH_CONTINUE_MANUAL", manual);
});

test("--continue-from is refused on a runner without lane-session-fork-v1, and a launch that lost it starts nothing", async () => {
  const d = deps();
  await d.registry.write(closedLane());
  await expect(continuedSession(d, input({ cwd: wt }), "old-lane")).rejects.toThrow(/^LAUNCH_CONTINUE_RUNNER_OUTDATED pane-lane: runner local /);
  await expectRefused(d, { cwd: wt, session: "ses-1" }, /^LAUNCH_CONTINUE_RUNNER_OUTDATED pane-lane: runner local /);
});

test("--mode mass-ulw opens with massLaunchKeywords and records the mode; the default is ulw", async () => {
  const d = deps();
  const mass = await launchLane(d, { ...input({ cwd: wt }), mode: "mass-ulw" });
  expect(starts()[0]).toMatchObject({ keywords: "/mass-ulw set goal and work", mode: "mass-ulw" });
  expect(starts()[0]!.briefText).not.toContain(ULW_CONTEXT_RULE);
  expect(mass.lane.mode).toBe("mass-ulw");
  expect((await d.registry.read("pane-lane"))?.mode).toBe("mass-ulw");
  await d.registry.write({ ...mass.lane, closedAt: new Date(T0).toISOString() });
  const plain = await launchLane(deps(), input({ key: "pane-lane-2", cwd: wt }));
  expect(starts()[1]).toMatchObject({ keywords: "ulw set goal and work", mode: "ulw" });
  expect(starts()[1]!.briefText).toContain(ULW_CONTEXT_RULE);
  expect(plain.lane.mode).toBe("ulw");
});

test("--task records the Toodo task id on the lane", async () => {
  const d = deps();
  const linked = await launchLane(d, { ...input({ cwd: wt }), task: 949 });
  expect(linked.lane.task).toBe(949);
  expect((await d.registry.read("pane-lane"))?.task).toBe(949);
  await d.registry.write({ ...linked.lane, closedAt: new Date(T0).toISOString() });
  await launchLane(deps(), input({ key: "pane-lane-2", cwd: wt, task: 950 }));
  expect((await d.registry.read("pane-lane-2"))?.task).toBe(950);
});

test("--task takes only a positive decimal integer, and launch refuses any other task id before registering", async () => {
  expect(parseLaneTask("949")).toBe(949);
  for (const bad of ["0", "-1", "abc", "1.5", "0x10", "1e3", "", "9007199254740993"]) expect(parseLaneTask(bad)).toBeUndefined();
  for (const task of [0, -3, 1.5]) {
    await expect(launchLane(deps(), { ...input({ cwd: wt }), task })).rejects.toThrow(/--task must be a positive integer/);
  }
  expect(starts()).toEqual([]);
});

test("the lane's model reaches the runner: defaultModel unless the launch names one; leadModel never does", async () => {
  const base = deps();
  await launchLane({ ...base, config: { ...base.config, defaultModel: "test/lane-default", leadModel: "test/lead" } }, input({ cwd: wt }));
  expect(starts()[0]?.model).toBe("test/lane-default");
  await launchLane(base, input({ key: "pane-lane-2", cwd: wt, model: "test/picked" }));
  expect(starts()[1]?.model).toBe("test/picked");
});

test("every local lane runs in laneSandbox once its --check passes, and records it; --sandbox changes nothing", async () => {
  const base = deps();
  let n = 0;
  const launch = async (target: Record<string, string>, sandbox?: true) => {
      const key = `sandbox-lane-${++n}`;
    const r = await launchLane(base, { ...input({ key, ...target }), ...(sandbox ? { sandbox } : {}) });
    await base.registry.update(key, (lane) => ({ ...lane!, status: "closed", pane: undefined }));
    return { start: starts().at(-1)!, lane: r.lane, notes: r.notes };
  };
  for (const run of [await launch({}), await launch({ cwd: wt }), await launch({ cwd: wt }, true)]) {
    expect(run.start.sandbox).toBe(true);
    expect(run.lane.sandbox).toBe(true);
    expect(run.notes.filter((note) => note.startsWith("SANDBOX_SKIPPED"))).toEqual([]);
  }
  expect(world.calls.filter((c) => c[0] === "lane-sandbox")).toEqual([["lane-sandbox", "--check"], ["lane-sandbox", "--check"], ["lane-sandbox", "--check"]]);
});

test("a local lane whose wrapper is missing (SANDBOX_MISSING) or whose --check fails (SANDBOX_BROKEN) is refused before anything is written", async () => {
  const base = deps();
  await expectRefused({ ...base, which: () => null }, { cwd: wt }, /^SANDBOX_MISSING pane-lane: lane-sandbox is not on PATH; install scripts\/templates\/lane-sandbox\.sh as lane-sandbox or set laneSandbox\.command/);
  await expect(launchLane({ ...base, which: () => null }, input({ cwd: wt }))).rejects.toMatchObject({ code: "SANDBOX_MISSING" });
  world.sandboxCheck = { code: 3, out: "", err: "lane-sandbox: bwrap cannot create a user namespace\n" };
  await expectRefused(base, { cwd: wt }, /^SANDBOX_BROKEN pane-lane: lane-sandbox --check failed \(exit 3\): lane-sandbox: bwrap cannot create a user namespace;/);
  const broken = launchLane(base, input({ cwd: wt }));
  await expect(broken).rejects.toBeInstanceOf(SandboxRefusal);
  await expect(broken).rejects.toMatchObject({ code: "SANDBOX_BROKEN" });
});

test("a remote lane is sandboxed by default; a machine opted in with runners.<label>.allowUnsandboxed runs without one and says so", async () => {
  const base = deps();
  const remote = await launchLane(base, { ...input({ machine: "m1", cwd: "/home/u/app" }), sandbox: true });
  expect(starts()[0]).toMatchObject({ machine: "m1", sandbox: true });
  expect(remote.lane.sandbox).toBe(true);
  expect(remote.notes.filter((note) => note.startsWith("SANDBOX_SKIPPED"))).toEqual([]);
  // The remote runner checks its own sandbox; the lead's wrapper is neither looked up nor run.
  expect(world.calls.filter((c) => c[0] === "lane-sandbox")).toEqual([]);
  const opted = { ...base, which: () => null, config: { ...base.config, runners: { m2: { allowUnsandboxed: true } } } };
  const r = await launchLane(opted, input({ key: "pane-lane-2", machine: "m2", cwd: "/home/u/app" }));
  expect(starts()[1]).toMatchObject({ machine: "m2", sandbox: false });
  expect(r.lane.sandbox).toBeUndefined();
  expect(r.notes).toContain("SANDBOX_SKIPPED pane-lane-2: machine m2 is opted in with runners.m2.allowUnsandboxed; this lane runs WITHOUT a sandbox");
  // The footer tells each lane which permissions it got: the sandbox's table, or none.
  expect(starts()[0]!.briefText).toContain("- Sandbox permissions: a safety net ");
  expect(starts()[1]!.briefText).toContain("- Sandbox permissions: none.");
  expect(starts()[1]!.briefText).not.toContain("- Sandbox permissions: a safety net ");
});

test("a lane on a Windows runner runs without a sandbox and says so; a runner reporting another OS stays sandboxed", async () => {
  const base = { ...deps(), runnerOs: (label: string) => (label === "win" ? "win32" : label === "box" ? "linux" : undefined) };
  const win = await launchLane(base, input({ machine: "win", cwd: "C:\\work\\app" }));
  expect(starts()[0]).toMatchObject({ machine: "win", sandbox: false });
  expect(win.lane.sandbox).toBeUndefined();
  expect(win.notes).toContain("SANDBOX_SKIPPED pane-lane: machine win is a Windows runner (Windows has no lane sandbox); this lane runs WITHOUT a sandbox");
  const box = await launchLane(base, input({ key: "pane-lane-2", machine: "box", cwd: "/home/u/app" }));
  expect(starts()[1]).toMatchObject({ machine: "box", sandbox: true });
  expect(box.notes.filter((note) => note.startsWith("SANDBOX_SKIPPED"))).toEqual([]);
});

test("a runner that refuses the sandboxed start is SANDBOX_UNAVAILABLE with the fix, and the reservation is released", async () => {
  const base = deps();
  // The policy refusals, and the async sandbox check's failure as the runner's lanes.ts reports it.
  for (const detail of ["lane.start RUNNER_CMD_REJECTED sandbox-required sandbox:false", "lane.start RUNNER_CMD_FAILED RUNNER_CMD_REJECTED sandbox-unavailable lane-sandbox: bwrap is not installed"]) {
    const refusing = { ...base.ops, start: async () => { throw new LaneOpsError("LANE_OP_FAILED", "m1", detail); } };
    const attempt = launchLane({ ...base, ops: refusing }, input({ machine: "m1", cwd: "/home/u/app" }));
    await expect(attempt).rejects.toMatchObject({ code: "SANDBOX_UNAVAILABLE" });
    await expect(attempt).rejects.toThrow(`SANDBOX_UNAVAILABLE pane-lane: machine m1 refused the sandboxed start (${detail}); install lane-sandbox on that runner (dori runner install), or opt the machine in with runners.m1.allowUnsandboxed`);
    expect(await base.registry.read("pane-lane")).toBeNull();
  }
});

test.each([
  ["m1", { machine: "m1" }, "sandboxed", "dori runner setup --machine m1 --set 'agents={...}'"],
  ["win", { machine: "win" }, "default", "dori runner setup --machine win --set 'agents={...}'"],
  ["local", {}, "sandboxed", "dori runner setup --set 'agents={...}'"],
] as const)("a start refused for a missing agent profile on %s names the profile and its setting, not the sandbox", async (label, where, profile, command) => {
  const base = { ...deps(), runnerOs: (name: string) => (name === "win" ? "win32" : "linux") };
  const ops = { ...base.ops, start: async () => { throw new LaneOpsError("LANE_OP_FAILED", label, "lane.start RUNNER_CMD_REJECTED agent-profile"); } };
  const error = await launchLane({ ...base, ops }, input({ ...where, cwd: wt })).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ProfileRefusal);
  expect(error).not.toBeInstanceOf(SandboxRefusal);
  const { message } = error as ProfileRefusal;
  expect(message).toStartWith(`AGENT_PROFILE_MISSING pane-lane: runner ${label} has no agent profile "${profile}" (`);
  expect(message).toContain(`add agents.${profile} to runner-config.json on runner ${label} (${command}`);
  expect(message).not.toMatch(/lane-sandbox|allowUnsandboxed|runner install|"optional"/);
  expect(await base.registry.read("pane-lane")).toBeNull();
});

test("a relaunch keeps the recorded choice: a sandboxed record is checked again, one recorded without a sandbox starts unsandboxed with a note", async () => {
  await writeBrief();
  const base = deps();
  const record = (patch: Partial<Lane>): Lane => ({ key: "pane-lane", title: "t", thread: "none", brief: join(state.dir, "brief.md"), done: "closed acme/app#3", openedAt: "x", cwd: wt, reportVia: "cli", runner: "local", ...patch });
  const plain = record({});
  await base.registry.write(plain);
  const r = await launchLane(base, relaunch(), plain);
  expect(starts()[0]?.sandbox).toBe(false);
  expect(r.notes).toContain("SANDBOX_SKIPPED pane-lane: relaunch of a lane recorded without a sandbox");
  expect(world.calls.filter((c) => c[0] === "lane-sandbox")).toEqual([]);
  const boxed = { ...r.lane, sandbox: true as const };
  await base.registry.write(boxed);
  await expect(launchLane({ ...base, which: () => null }, relaunch({ sandbox: true }), boxed)).rejects.toMatchObject({ code: "SANDBOX_MISSING" });
  const again = await launchLane(base, relaunch({ sandbox: true }), boxed);
  expect(starts().at(-1)?.sandbox).toBe(true);
  expect(again.notes.filter((note) => note.startsWith("SANDBOX_SKIPPED"))).toEqual([]);
});

test("a remote lane without --cwd sends no cwd (its runner uses its defaultCwd) and records the directory the runner reports", async () => {
  const d = deps();
  world.startResult = { pane: "w:p3", tab: "w:t7", startup: { verdict: "ok", detail: "ready" }, cwd: "/Users/u/work" };
  const r = await launchLane(d, input({ machine: "m1" }));
  expect(starts()[0]).toMatchObject({ machine: "m1", sandbox: true });
  expect(starts()[0]).not.toHaveProperty("cwd");
  expect(r.lane).toMatchObject({ machine: "m1", runner: "m1", remoteCwd: "/Users/u/work" });
  expect(r.lane.cwd).toBeUndefined();
});

test("a remote lane goes to its machine's runner with its remote directory and no heavy-slot settings", async () => {
  const d = deps();
  const r = await launchLane(d, input({ machine: "m1", cwd: "/home/u/app" }));
  const start = starts()[0]!;
  expect(start).toMatchObject({ machine: "m1", cwd: "/home/u/app", sandbox: true });
  expect(start.heavySlots).toBeUndefined();
  expect(start.briefText).toContain("~/.toodo/runner/bin/dori report pane-lane done");
  expect(r.lane).toMatchObject({ machine: "m1", runner: "m1", remoteCwd: "/home/u/app", reportVia: "cli" });
  expect(r.lane.cwd).toBeUndefined();
});

test("the runner opens a new terminal and the lane records the pane it returns, with no process read beforehand", async () => {
  const d = deps();
  world.startResult = undefined;
  const r = await launchLane(d, input({ cwd: wt }));
  expect(r.lane.pane).toBe("w-pane-lane:p1");
  expect(r.lane.tab).toBe("w-pane-lane:t1");
  expect(world.ops.some((e) => e.op === "processInfo")).toBe(false);
});

test("the runner's startup verdict becomes the STARTUP line; the poll constants stay exported", async () => {
  expect(STARTUP_POLL_MS).toBe(2_000);
  expect(STARTUP_POLLS).toBe(22);
  expect(startupLine("k", "w:p9", { verdict: "ok", detail: "ready" })).toBe("STARTUP_OK k w:p9");
  expect(startupLine("k", "w:p9", { verdict: "error", detail: "No API key" })).toBe("STARTUP_ERROR k w:p9: No API key");
  expect(startupLine("k", "w:p9", { verdict: "unconfirmed", detail: "no ready agent status (idle); last lines: ❯" })).toBe("STARTUP_UNCONFIRMED k w:p9: no ready agent status (idle); last lines: ❯");
  const d = deps();
  world.startResult = { pane: "w:p3", tab: "w:t7", startup: { verdict: "error", detail: "No API key" } };
  expect((await launchLane(d, input({ cwd: wt }))).startup).toBe("STARTUP_ERROR pane-lane w:p3: No API key");
});

test("a start the runner refuses releases the reservation; one that may have happened keeps it reserved and paused", async () => {
  const base = deps();
  const refusing = { ...base.ops, start: async () => { throw new LaneOpsError("LANE_OP_FAILED", "local", "lane.start RUNNER_CMD_REJECTED cwd-outside-roots"); } };
  await expect(launchLane({ ...base, ops: refusing }, input({ cwd: wt }))).rejects.toThrow("cwd-outside-roots");
  expect(await base.registry.read("pane-lane")).toBeNull();
  const down = { ...base.ops, start: async () => { throw new LaneOpsError("RUNNER_UNAVAILABLE", "local", "disconnected: no admitted connection"); } };
  await expect(launchLane({ ...base, ops: down }, input({ cwd: wt }))).rejects.toThrow("RUNNER_UNAVAILABLE");
  expect(await base.registry.read("pane-lane")).toBeNull();
  const unsure = { ...base.ops, start: async () => { throw new LaneOpsError("LANE_OP_AMBIGUOUS", "local", "lane.start lost"); } };
  await expect(launchLane({ ...base, ops: unsure }, input({ cwd: wt }))).rejects.toThrow("the start may have happened");
  expect(await base.registry.read("pane-lane")).toMatchObject({ status: "paused", launchReservation: expect.any(String) });
});

test("a failed start whose lane.started already gave the reservation a pane keeps the lane, confirmed and working", async () => {
  const base = deps();
  // As a runner restarted mid-start answers: its lane.started landed (onStarted wrote the pane), then it said failed.
  const interrupted = { ...base.ops, start: async (s: StartInput): Promise<never> => {
    await base.registry.update(s.key, (current) => (current ? { ...current, pane: "hc:t45", tab: "hc:t45" } : undefined));
    throw new LaneOpsError("LANE_OP_FAILED", "local", "lane.start interrupted lane.start; observed absent");
  } };
  await expect(launchLane({ ...base, ops: interrupted }, input({ cwd: wt }))).rejects.toThrow("its lane.started already recorded pane hc:t45; the lane is kept and working");
  const kept = await base.registry.read("pane-lane");
  expect(kept).toMatchObject({ pane: "hc:t45" });
  expect(kept?.launchReservation).toBeUndefined();
  expect(kept?.launchUnconfirmed).toBeUndefined();
  expect(kept?.status).not.toBe("paused");
});

test("releaseReservation with keepStarted keeps a reservation that has a pane and releases a paneless one", async () => {
  const { registry } = deps();
  const reserved = (pane?: string): Lane => ({ key: "pane-lane", title: "t", thread: "none", brief: "/b.md", done: "d", openedAt: "x", status: "paused", launchReservation: "tok", ...(pane ? { pane } : {}) });
  await registry.update("pane-lane", () => reserved("hc:t45"));
  expect(await registry.releaseReservation("pane-lane", "other", { keepStarted: true })).toBe(false);
  expect(await registry.releaseReservation("pane-lane", "tok", { keepStarted: true })).toBe(true);
  expect(await registry.read("pane-lane")).toMatchObject({ pane: "hc:t45", launchReservation: "tok" });
  // An adoption's release takes no option: its draft carried the pane all along.
  expect(await registry.releaseReservation("pane-lane", "tok")).toBe(false);
  expect(await registry.read("pane-lane")).toBeNull();
  await registry.update("pane-lane", () => reserved());
  expect(await registry.releaseReservation("pane-lane", "tok", { keepStarted: true })).toBe(false);
  expect(await registry.read("pane-lane")).toBeNull();
});

const footerLane = (patch: Partial<Lane> = {}): Lane => ({ key: "k-1", title: "t", thread: "th-9", brief: "/b.md", done: "closed acme/app#3", openedAt: "x", ...patch });

test("footer puts the shared done rules first and every lane value after '### This lane'; no lane types into the lead pane", () => {
  const variants: [string, Lane][] = [
    ["local", footerLane()],
    ["cli", footerLane({ reportVia: "cli" })],
    ["remote", footerLane({ machine: "m1", runner: "m1" })],
    ["autoClose", footerLane({ reportVia: "cli", autoClose: "machine" })],
  ];
  for (const [name, lane] of variants) {
    const text = footer(lane, "Korean");
    const rules = footerDoneRules(lane, "Korean");
    const at = text.indexOf("### This lane");
    expect(at, name).toBeGreaterThan(text.indexOf(rules));
    expect(text.indexOf(rules), name).toBeGreaterThanOrEqual(0);
    for (const v of ["k-1", "th-9", "closed acme/app#3"]) {
      expect(rules, `${name} ${v}`).not.toContain(v);
      expect(text.indexOf(v), `${name} ${v}`).toBeGreaterThan(at);
    }
    // Each shared rule is present, whatever its wording: done claim and re-claim, the dirty-worktree refusal, no quotes or
    // ids or usage numbers in repo text, no decision records in the repo, owner decisions only through a question report.
    expect(rules, name).toMatch(/`Done =` signal/);
    expect(rules, name).toContain("[system] not done");
    expect(rules, name).toMatch(/uncommitted or unpushed/);
    expect(rules, name).toMatch(/no owner quotes, chat ids, usage or cost numbers/);
    expect(rules, name).toMatch(/decision logs or chat records/);
    expect(rules, name).toMatch(/Owner decisions go through omo's question tool ask_user_question/);
    expect(rules, name).toMatch(/ask_user_question/);
    expect(rules, name).toContain(`When the deliverable is a review or gate review, run it through the omo gate reviewer subagent via the review-work skill`);
    expect(rules, name).toContain(`do not review by yourself instead: send \`${laneCli(lane)} report <key> blocked`);
    expect(rules, name).toContain(`do not copy or pull it here: send \`${laneCli(lane)} report <key> blocked`);
    expect(rules, name).toContain("`machine:<label>` ref pins it");
    expect(text, name).not.toContain("[REPORT]");
    expect(text, name).not.toContain("sent to pane");
  }
  expect(footerDoneRules(footerLane())).toContain("only through `dori heavy <label> -- <command>`");
  expect(footerDoneRules(footerLane({ machine: "m1", runner: "m1" }))).toContain("only through `~/.toodo/runner/bin/dori heavy <label> -- <command>`");
  // laneRules lines follow the shared rules, in config order, for every lane; none adds nothing.
  for (const [, lane] of variants) {
    const rules = footerDoneRules(lane, "Korean", ["Stop at an open PR with CI green; do not merge.", "CI runs the typecheck only."]);
    expect(rules).toContain("- Stop at an open PR with CI green; do not merge.\n- CI runs the typecheck only.");
    expect(footerDoneRules(lane, "Korean", [])).toBe(footerDoneRules(lane, "Korean"));
  }
  expect(footer(footerLane())).toContain('dori report k-1 done --text "<one line>"');
  expect(footer(footerLane({ machine: "m1", runner: "m1" }))).toContain('~/.toodo/runner/bin/dori report k-1 done --text "<one line>"');
  expect(footer(footerLane({ machine: "m1", runner: "m1" }))).not.toContain("claim-done k-1");
  expect(footerDoneRules(footerLane({ reportVia: "cli", autoClose: "machine" }))).toContain("autoClose: machine");
});

test("footer places the lane's git worktrees under its machine's reported worktree root, and says nothing without one", () => {
  const line = "- Create every git worktree this lane needs under /srv/wt, as /srv/wt/<repo name>-k-1 (<repo name>: the last segment of owner/repo).";
  for (const lane of [footerLane(), footerLane({ machine: "m1", runner: "m1" })]) {
    const text = footer(lane, "Korean", [], "/srv/wt/");
    expect(text).toContain(line);
    expect(text.indexOf(line)).toBeGreaterThan(text.indexOf("### This lane"));
    expect(text.replace(`${line}\n`, "")).toBe(footer(lane, "Korean", []));
    expect(footer(lane, "Korean", [], undefined)).not.toContain("Create every git worktree");
  }
});

test("every lane carries the login order, and its Browser line names the machine's capability and the machines that have a browser", () => {
  const browserLine = (text: string): string => text.split("\n").filter((l) => l.startsWith("- Browser: ")).join("\n");
  for (const lane of [footerLane(), footerLane({ machine: "m1", runner: "m1" }), footerLane({ webManual: true })]) {
    const rule = footerDoneRules(lane).split("\n").filter((l) => l.startsWith("- Logins (web consoles, dashboards, stores): follow this order."));
    expect(rule).toHaveLength(1);
    expect(rule[0]).toContain(`${laneCli(lane)} report <key> blocked --text`);
    expect(rule[0]).not.toContain("--secret");
    const text = footer(lane, undefined, [], undefined, [], { here: true, machines: ["mini"] });
    expect(text.indexOf("- Browser: ")).toBeGreaterThan(text.indexOf("### This lane"));
  }
  const lane = footerLane();
  const yes = browserLine(footer(lane, undefined, [], undefined, [], { here: true, machines: ["mini"] }));
  expect(yes).toContain("this machine runs BrowserSkill");
  expect(yes).not.toContain("mini");
  const no = browserLine(footer(lane, undefined, [], undefined, [], { here: false, machines: ["mini", "studio"] }));
  expect(no).toContain("this machine has no browser");
  expect(no).toContain("a machine with a browser: mini, studio.");
  expect(browserLine(footer(lane, undefined, [], undefined, [], { here: false, machines: [] }))).toContain("a machine with a browser: none reported.");
  const unknown = browserLine(footer(lane, undefined, [], undefined, [], { machines: ["mini"] }));
  expect(unknown).toContain("has not reported browser support");
  expect(unknown).toContain("(machines with a browser: mini)");
  expect(browserLine(footer(lane))).toContain("(machines with a browser: none reported)");
});

test("only a lane whose Done names a merged PR is told to claim without waiting for its CI", () => {
  const line = "claim done once the PR is pushed and open, without waiting for its CI";
  expect(footerDoneRules(footerLane({ done: "merged acme/app#1; closed acme/app#3" }))).toContain(line);
  expect(footerDoneRules(footerLane())).not.toContain(line);
});

test("only a lane whose Done names a PR signal is told to open it from that exact branch", () => {
  const line = "A `pr <repo> <branch>` signal counts only a PR from that exact branch: push your work to it and open the PR from it";
  expect(footerDoneRules(footerLane({ done: "pr acme/app feature/branch" }))).toContain(line);
  expect(footerDoneRules(footerLane({ done: "command test" }))).not.toContain(line);
});

test("footer corrects the owner's rules with each deviating repo's facts, and a lane with no PR signal is told to open none", () => {
  const facts = { repo: "acme/app", defaultBranch: "main", mergeBase: "dev", hasMergeBase: true, hasCi: true };
  const rules = ["Branch from origin/dev and open the PR into dev."];
  const lane = footerLane({ done: "pr acme/app feat/x" });
  const noDev = footerDoneRules(lane, undefined, rules, [{ ...facts, hasMergeBase: false, hasCi: false }]);
  expect(noDev).toContain("- Repo facts for acme/app (read at launch): default branch main; no dev branch; no CI workflows, so its PRs get no checks. These facts override any rule above that names dev or CI: branch from origin/main and open the PR into main unless the brief's execution contract names another base branch; an open PR is this repo's finished state (do not add CI workflows or tests to create checks; the owner merges it).");
  expect(noDev.indexOf("Repo facts")).toBeGreaterThan(noDev.indexOf(rules[0]!));
  expect(footerDoneRules(lane, undefined, rules, [{ ...facts, hasCi: false }])).toContain("default branch main; no CI workflows, so its PRs get no checks. These facts override any rule above that names CI: branch from origin/dev and open the PR into dev unless the brief's execution contract names another base branch; do not add CI workflows or tests to create checks. Claim done once the PR is open: with no check to wait for, the supervisor merges a claimed PR into dev");
  expect(footerDoneRules(lane, undefined, rules, [{ ...facts, hasCi: false }])).not.toContain("the owner merges it");
  expect(footerDoneRules(lane, undefined, rules, [{ ...facts, hasMergeBase: false }])).toContain("default branch main; no dev branch. These facts override any rule above that names dev: branch from origin/main and open the PR into main unless the brief's execution contract names another base branch.");
  expect(footerDoneRules(lane, undefined, rules, [facts])).toBe(footerDoneRules(lane, undefined, rules));
  expect(footer(lane, undefined, rules, undefined, [{ ...facts, hasCi: false }])).toContain("Repo facts for acme/app");
  const none = "- This lane's Done names no PR: the PR, merge and CI rules above do not apply to it; open no PR.";
  expect(footerDoneRules(footerLane(), undefined, rules)).toContain(none);
  expect(footerDoneRules(footerLane({ done: "file /out/report.md" }), undefined, rules)).toContain(none);
  expect(footerDoneRules(footerLane({ done: "file /out/report.md" }))).not.toContain(none);
  expect(footerDoneRules(lane, undefined, rules)).not.toContain(none);
  expect(footerDoneRules(footerLane({ done: "merged acme/app#1" }), undefined, rules)).not.toContain(none);
});

test("a lane whose Done names a pr signal opens the PR only for a change to ship, and closes on not-adopted.md or report.md otherwise", () => {
  const rules = ["Open a PR into the repo's dev branch, then claim done right away and stop."];
  const noChange = "open no PR, push no branch, write $DORI_LANE_OUT/not-adopted.md (or $DORI_LANE_OUT/report.md for a no-change report) and claim done: the watcher closes the lane on that file instead of the PR.";
  const owner = "- The PR rules above apply only when the work changes the repo: a lane with nothing to change opens no PR and closes on not-adopted.md or report.md, as the Done rules say.";
  const pr = footerLane({ done: "pr acme/app feature/branch" });
  const out = footerDoneRules(pr, undefined, rules);
  expect(out).toContain("Open the PR only when there is a change to ship.");
  expect(out).toContain(noChange);
  expect(out).toContain(owner);
  expect(out.indexOf(owner)).toBeGreaterThan(out.indexOf(rules[0]!));
  expect(footerDoneRules(pr)).not.toContain(owner);
  for (const done of ["merged acme/app#1", "command test"]) {
    const other = footerDoneRules(footerLane({ done }), undefined, rules);
    expect(other).not.toContain(noChange);
    expect(other).not.toContain(owner);
  }
});

const factsApi = (opts: { dev: boolean; ci: boolean } | undefined) => !opts ? fakeGitHubApi({}) : fakeGitHubApi({
  defaultBranch: async () => ({ ok: true, value: "main" }),
  branchExists: async () => ({ ok: true, value: opts.dev }),
  hasActiveWorkflow: async () => ({ ok: true, value: opts.ci }),
});

test("--worktree's default base is origin/<the repo's base>: dev when it has one, else its default branch, else origin/dev", async () => {
  const base = (facts: Parameters<typeof factsApi>[0], worktree: string) => defaultWorktreeBase({ ...deps(), github: factsApi(facts) }, worktree, "pr acme/app feat/x");
  expect(await base({ dev: true, ci: true }, "acme/app")).toBe("origin/dev");
  expect(await base({ dev: false, ci: false }, "acme/app")).toBe("origin/main");
  expect(await base({ dev: false, ci: false }, "app")).toBe("origin/main");
  expect(await base({ dev: false, ci: false }, "other")).toBe("origin/dev");
  expect(await base(undefined, "acme/app")).toBe("origin/dev");
});

test("a mass-ulw launch refuses keywords or a brief path that omo would not bind", async () => {
  const base = deps();
  // A task lane's brief path is its snapshot under stateDir, so a '?' there is refused too.
  const mass = (massLaunchKeywords: string, stateDir = base.config.stateDir) =>
    validateLaunch({ ...base, config: { ...base.config, stateDir }, tunables: { ...base.tunables, massLaunchKeywords } }, { ...input({ cwd: wt }), mode: "mass-ulw" });
  await expect(mass("mass-ulw set goal and work")).rejects.toThrow(LaunchError);
  await expect(mass("/mass-ulw set goal and work?")).rejects.toThrow(LaunchError);
  await expect(mass("/mass-ulw set goal and work", join(state.dir, "what?"))).rejects.toThrow(LaunchError);
  await mass("/mass-ulw set goal and work");
});

test("a launch refuses an explicit lane model that is not provider/model or an opengateway model that is not DeepSeek", async () => {
  const base = deps();
  const launch = (model: string) => validateLaunch(base, { ...input({ cwd: wt }), model });
  await expect(launch("opengateway/openai/gpt-6.1")).rejects.toThrow("LAUNCH_MODEL_PROVIDER pane-lane: model opengateway/openai/gpt-6.1");
  await expect(launch("gpt-6.1")).rejects.toThrow("LAUNCH_MODEL_UNQUALIFIED pane-lane: model gpt-6.1");
  await expect(launch("gpt-6.1")).rejects.toBeInstanceOf(LaunchError);
  await launch("chatgpt-subscription/gpt-6.1-sol");
  await launch("opengateway/deepseek/deepseek-v4.1-flash-ultrafast");
});

test("--grant names travel on the start, the lane record and the footer; an old runner or an unknown name starts nothing and says why", async () => {
  const base = deps();
  const r = await launchLane(base, { ...input({ machine: "m1", cwd: "/home/u/app" }), grants: ["blog-topic"] });
  expect(starts()[0]).toMatchObject({ machine: "m1", sandbox: true, grants: ["blog-topic"] });
  expect(starts()[0]!.briefText).toContain("- Path grants: blog-topic ");
  expect(r.lane.grants).toEqual(["blog-topic"]);

  const refusals: [string, string][] = [
    ["lane.start RUNNER_CMD_REJECTED unknown-field", "LAUNCH_GRANT_UNSUPPORTED pane-lane-2: machine m1 predates --grant"],
    ["lane.start RUNNER_CMD_REJECTED grant-unknown", "LAUNCH_GRANT_REFUSED pane-lane-2: machine m1 refused --grant blog-topic (RUNNER_CMD_REJECTED grant-unknown)"],
  ];
  for (const [detail, message] of refusals) {
    const refusing = { ...base.ops, start: async () => { throw new LaneOpsError("LANE_OP_FAILED", "m1", detail); } };
    const attempt = launchLane({ ...base, ops: refusing }, { ...input({ key: "pane-lane-2", machine: "m1", cwd: "/home/u/app" }), grants: ["blog-topic"] });
    await expect(attempt).rejects.toBeInstanceOf(LaunchError);
    await expect(attempt).rejects.toThrow(message);
    expect(await base.registry.read("pane-lane-2")).toBeNull();
  }
});
