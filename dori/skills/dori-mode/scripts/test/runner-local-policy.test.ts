import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { laneOps } from "../src/lane-ops.ts";
import { prepareLeadLaneBrief } from "../src/launch.ts";
import type { Lane } from "../src/registry.ts";
import type { Ran } from "../src/run.ts";
import { RunnerCalls, type RunnerCall } from "../src/runner/call.ts";
import { laneDagFile } from "../src/lane-dag.ts";
import { manualAgentArgv } from "../src/runner/lane-launch.ts";
import { RunnerLanes } from "../src/runner/lanes.ts";
import { localPolicy, localRunnerPolicy } from "../src/runner/local-policy.ts";
import { checkCommand, POLICY_FILE } from "../src/runner/policy.ts";
import { queryWebTerminal } from "../src/runner/queries.ts";
import { workspaceReport } from "../src/runner/workspaces.ts";
import { hcAnswer, launchLines, newHcWorld, sentTo } from "./runner-hc-world.ts";
import { depsFor, fakeClock, newWorld } from "./fakes.ts";

const FILES = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, tree: { directories: [], files: [] }, references: [] };

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "runner-local-policy-")));
  dirs.push(dir);
  return dir;
};

test("localPolicy derives default and sandboxed profiles from agentCommand, laneThinking and laneSandbox", () => {
  const cfg = { ...defaultConfig("/home/u"), leadCwd: "/data/repos/app", worktreeRoot: "/data/repos/worktrees", laneThinking: "high", laneSandbox: { command: ["lane-sandbox", "--strict"] } };
  const policy = localPolicy(cfg, { home: "/home/u", tmp: "/tmp" });
  expect(policy.agents.default).toEqual(["omo", "--model", "{model}", "--thinking", "high", "{prompt}"]);
  expect(policy.agents.sandboxed).toEqual(["lane-sandbox", "--strict", "omo", "--model", "{model}", "--thinking", "high", "{prompt}"]);
  expect(policy.allowedRoots).toEqual(["/home/u", "/tmp", "/data/repos", "/data/repos/worktrees"]);
  expect(policy).toMatchObject({ sandbox: "optional", jobs: "allow", sandboxCheck: ["lane-sandbox", "--strict", "--check"], worktreeRoot: "/data/repos/worktrees" });
  expect(policy.guard).toBeUndefined();
  expect(policy.heavyKill).toBeUndefined();
});

test("localPolicy: no laneSandbox uses lane-sandbox; a template without --model/--thinking keeps its argv; roots are not repeated", () => {
  const cfg = { ...defaultConfig("/home/u"), agentCommand: ["claude", "{prompt}"], leadCwd: "/home/u/repo", worktreeRoot: "", laneSandbox: undefined };
  const policy = localPolicy(cfg, { home: "/home/u", tmp: "/home/u" });
  expect(policy.agents.default).toEqual(["claude", "{prompt}"]);
  expect(policy.agents.sandboxed).toEqual(["lane-sandbox", "claude", "{prompt}"]);
  expect(policy.allowedRoots).toEqual(["/home/u"]);
  expect(policy).not.toHaveProperty("worktreeRoot");
});

test("the local runner's hello reports config.worktreeRoot as its worktree root", () => {
  const home = scratch();
  const report = workspaceReport(localPolicy({ ...defaultConfig(home), leadCwd: join(home, "dori"), worktreeRoot: join(home, "wt") }, { home, tmp: home }), { realpath: realpathSync, log: () => {}, os: "linux" });
  expect(report.worktreeRoot).toBe(join(home, "wt"));
  expect(workspaceReport(localPolicy({ ...defaultConfig(home), leadCwd: join(home, "dori"), worktreeRoot: "" }, { home, tmp: home }), { realpath: realpathSync, log: () => {}, os: "linux" }))
    .not.toHaveProperty("worktreeRoot");
});

test("a sandboxed local autopilot launch gets a worktree path and can write repo Git metadata before the runner reports a root", async () => {
  const home = scratch(), root = join(home, ".toodo");
  mkdirSync(root);
  writeFileSync(join(root, ".layout"), "");
  const cfg = defaultConfig(home), clock = fakeClock(0);
  const key = "ap-1", cwd = join(cfg.worktreeRoot, `app-${key}`);
  const runnerDir = join(root, "runner"), repos = join(root, "repos"), brief = join(cfg.stateDir, "brief.md");
  for (const dir of [cfg.stateDir, cwd, runnerDir, join(repos, "app", ".git")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(brief, "Work on acme/app.");
  const lane: Lane = { key, cwd, brief, done: 'command ["true"]', thread: "none", title: "app", openedAt: new Date(0).toISOString(), sandbox: true };
  const deps = { ...depsFor(newWorld(), clock, cfg.stateDir, cfg), runnerWorktreeRoot: () => undefined };
  const prepared = await prepareLeadLaneBrief(deps, lane, FILES.run.id);
  expect(prepared.briefText).toContain(`Create every git worktree this lane needs under ${cfg.worktreeRoot}, as ${cfg.worktreeRoot}/<repo name>-${key}`);
  expect((await prepareLeadLaneBrief(deps, { ...lane, machine: "worker" }, FILES.run.id)).briefText).not.toContain("Create every git worktree");

  const policy = localPolicy(cfg, { home, tmp: home });
  expect(policy.reposRoot).toBeUndefined();
  const calls: string[][] = [], world = newHcWorld();
  const lanes = new RunnerLanes({
    runnerDir, clock, policy, token: () => "tok", publish: () => {}, startup: async () => ({ verdict: "ok", detail: "ready" }),
    run: async (argv) => {
      calls.push([...argv]);
      return hcAnswer(world, argv) ?? { code: 0, out: "DORI_LANE_FILES=1\n", err: "" };
    },
  });
  await lanes.start({
    cmdId: `lane-start:${key}:1`, key, cwd, done: lane.done, thread: lane.thread, ...prepared, agentProfile: "sandboxed",
    mode: "ulw", model: "m1", sandbox: true, expectedLaneGen: 0,
  });
  expect(launchLines(calls)[0]).toContain(` LANE_SANDBOX_REPOS=${repos} LANE_SANDBOX_WORKTREES=${cfg.worktreeRoot};`);
});

test("acceptance: a local RunnerLanes over localPolicy(cfg) starts a lane with the sandboxed profile; the policy admits the cwd and refuses one outside the roots", async () => {
  const home = scratch();
  const repo = join(home, "repos", "app");
  mkdirSync(repo, { recursive: true });
  const outside = scratch();
  const cfg = { ...defaultConfig(home), leadCwd: repo, worktreeRoot: "", laneThinking: "medium" };
  const policy = localPolicy(cfg, { home, tmp: home });
  const start = {
    cmdId: "lane-start:lane-a:1", key: "lane-a", briefText: "# brief\n", done: "x", thread: "none", cwd: repo, agentProfile: "sandboxed",
    mode: "ulw", model: "m1", sandbox: true, expectedLaneGen: 0, files: FILES, keywords: "ulw set goal and work",
  };
  const frame = (body: object) => ({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq: 1, type: "lane.start", body });
  expect(checkCommand(policy, frame(start), realpathSync).ok).toBe(true);
  expect(checkCommand(policy, frame({ ...start, cwd: outside }), realpathSync)).toMatchObject({ ok: false, rule: "cwd-outside-roots" });

  const runnerDir = join(home, ".dori", "runner");
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  const calls: string[][] = [];
  const world = newHcWorld();
  const lanes = new RunnerLanes({
    runnerDir, clock: fakeClock(0), policy, token: () => "tok", publish: () => {}, startup: async () => ({ verdict: "ok", detail: "ready" }),
    run: async (argv) => {
      calls.push([...argv]);
      if (argv[0] === "lane-sandbox" && argv.includes("--check")) return { code: 0, out: "DORI_LANE_FILES=1\n", err: "" } as Ran;
      return hcAnswer(world, argv) ?? ({ code: 0, out: "", err: "" } as Ran);
    },
  });
  const started = await lanes.start(start);
  expect(started.result).toEqual({ pane: "hc:t1", tab: "", startup: { verdict: "ok", detail: "ready" }, cwd: start.cwd, model: start.model });
  const command = launchLines(calls)[0] ?? "";
  expect(command).toStartWith(`export DO_NOT_TRACK=1 DORI_LANE_KEY=lane-a DORI_LANE_DAG=${laneDagFile("lane-a")} DORI_LANE_TOKEN_FILE=${lanes.tokenPath("lane-a")} DORI_LANE_OUT=${join(runnerDir, "briefs", "lane-a.out")} OMO_PROFILE="\${OMO_PROFILE:-dori-lane}"; eval "$(DORI_SECRET_ENV_LOAD=1 dori secret env)"; lane-sandbox omo --extension ${join(runnerDir, "bin", "omo-dag-bridge.js")} --model m1 --thinking medium --permission-preset full-access --tui-mode fullscreen 'ulw set goal and work. Read and execute the lane brief at `);
  expect(lanes.records()["lane-a"]?.profile).toBe("sandboxed");
  // The wrapper's check ran before anything else of the launch.
  expect(calls[0]).toEqual(["lane-sandbox", "--check"]);
});

test("a sandboxed lane.start whose sandboxCheck fails is refused sandbox-unavailable and starts nothing; an unsandboxed one skips the check", async () => {
  const home = scratch();
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  const runnerDir = join(home, ".dori", "runner");
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  const policy = localPolicy({ ...defaultConfig(home), leadCwd: repo, worktreeRoot: "" }, { home, tmp: home });
  const calls: string[][] = [];
  const published: string[] = [];
  const world = newHcWorld();
  const lanes = new RunnerLanes({
    runnerDir, clock: fakeClock(0), policy, token: () => "tok", publish: (type) => { published.push(type); }, startup: async () => ({ verdict: "ok", detail: "ready" }),
    run: async (argv) => {
      calls.push([...argv]);
      if (argv[0] === "lane-sandbox") return { code: 3, out: "", err: "lane-sandbox: bwrap not found on PATH\n" } as Ran;
      return hcAnswer(world, argv) ?? ({ code: 0, out: "", err: "" } as Ran);
    },
  });
  const start = {
    cmdId: "lane-start:lane-a:1", key: "lane-a", briefText: "# brief\n", done: "x", thread: "none", cwd: repo, agentProfile: "sandboxed",
    mode: "ulw", model: "m1", sandbox: true, expectedLaneGen: 0, files: FILES,
  };
  await expect(lanes.start(start)).rejects.toThrow("RUNNER_CMD_REJECTED sandbox-unavailable lane-sandbox: bwrap not found on PATH");
  expect(calls).toEqual([["lane-sandbox", "--check"]]);
  expect(lanes.records()).toEqual({});
  expect(existsSync(lanes.briefPath("lane-a"))).toBe(false);
  expect(published).toEqual([]);

  calls.length = 0;
  await lanes.start({ ...start, agentProfile: "default", sandbox: false });
  expect(calls.some((a) => a[0] === "lane-sandbox")).toBe(false);
  expect(lanes.records()["lane-a"]?.profile).toBe("default");
});

test("a local runner-config.json with reposRoot/worktreeRoot layers them and adds both roots to allowedRoots without repeats", () => {
  const dir = scratch();
  const cfg = { ...defaultConfig("/home/u"), leadCwd: "/data/dori", worktreeRoot: "/data/wt" };
  const env = { home: "/home/u", tmp: "/tmp" };
  const local = localPolicy(cfg, env);
  writeFileSync(join(dir, POLICY_FILE), JSON.stringify({ reposRoot: "~/src" }));
  expect(localRunnerPolicy(dir, cfg, env)).toEqual({ ...local, reposRoot: "/home/u/src", worktreeRoot: "/home/u/src/worktrees", allowedRoots: [...local.allowedRoots, "/home/u/src", "/home/u/src/worktrees"] });
  writeFileSync(join(dir, POLICY_FILE), JSON.stringify({ reposRoot: "/srv/src", worktreeRoot: "/data/wt" }));
  expect(localRunnerPolicy(dir, cfg, env)).toEqual({ ...local, reposRoot: "/srv/src", worktreeRoot: "/data/wt", allowedRoots: [...local.allowedRoots, "/srv/src"] });
});

test("a whole-policy runner-config.json inherits the config's worktree root and the sandbox repos root unless it sets its own", () => {
  const home = scratch(), dir = scratch();
  mkdirSync(join(home, ".toodo"));
  writeFileSync(join(home, ".toodo", ".layout"), "");
  const cfg = { ...defaultConfig(home), leadCwd: join(home, "dori"), worktreeRoot: join(home, "wt") };
  const env = { home, tmp: home };
  const local = localPolicy(cfg, env);
  expect(local.sandboxReposRoot).toBe(join(home, ".toodo", "repos"));
  const whole = { agents: { default: ["omo", "{prompt}"] }, allowedRoots: ["/srv"], sandbox: "optional" };
  writeFileSync(join(dir, POLICY_FILE), JSON.stringify(whole));
  const inherited = localRunnerPolicy(dir, cfg, env);
  expect(inherited).toMatchObject({ agents: whole.agents, sandbox: "optional", worktreeRoot: join(home, "wt"), sandboxReposRoot: local.sandboxReposRoot });
  expect(inherited.allowedRoots).toContain(join(home, "wt"));
  expect(inherited.reposRoot).toBeUndefined();
  writeFileSync(join(dir, POLICY_FILE), JSON.stringify({ ...whole, worktreeRoot: "/srv/wt" }));
  expect(localRunnerPolicy(dir, cfg, env)).toMatchObject({ worktreeRoot: "/srv/wt", sandboxReposRoot: local.sandboxReposRoot });
  writeFileSync(join(dir, POLICY_FILE), JSON.stringify({ ...whole, reposRoot: "/srv/src" }));
  const own = localRunnerPolicy(dir, cfg, env);
  expect(own).toMatchObject({ reposRoot: "/srv/src" });
  expect(own.worktreeRoot).toBeUndefined();
  expect(own.sandboxReposRoot).toBeUndefined();
});

/** A local RunnerLanes over the scripted hc world, with the sandboxed profile and a web-manual start body for it. */
const manualSetup = (psArgs?: string) => {
  const home = scratch();
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  const runnerDir = join(home, ".dori", "runner");
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  const policy = localPolicy({ ...defaultConfig(home), leadCwd: repo, worktreeRoot: "", laneThinking: "medium" }, { home, tmp: home });
  const world = newHcWorld();
  const calls: string[][] = [];
  const published: [string, unknown][] = [];
  const lanes = new RunnerLanes({
    runnerDir, clock: fakeClock(0), policy, token: () => "tok", publish: (type, body) => { published.push([type, body]); }, procs: async () => [],
    run: async (argv) => {
      calls.push([...argv]);
      if (argv[0] === "lane-sandbox") return { code: 0, out: "DORI_LANE_FILES=1\n", err: "" } as Ran;
      if (argv[0] === "ps" && psArgs !== undefined) return { code: 0, out: `${psArgs}\n`, err: "" } as Ran;
      return hcAnswer(world, argv) ?? ({ code: 0, out: "", err: "" } as Ran);
    },
  });
  const start = {
    cmdId: "lane-start:wm-1:1", key: "wm-1", briefText: "# brief\n", done: "", thread: "none", cwd: repo, agentProfile: "sandboxed",
    mode: "ulw", model: "m1", sandbox: true, expectedLaneGen: 0, files: FILES, webManual: true,
  };
  return { runnerDir, policy, world, calls, published, lanes, start };
};
/** The launch line `exec` turned the terminal's shell (pid 100) into: the wrapper script under its interpreter. */
const EXECED = { pid: 100, argv: ["/bin/bash", "/opt/bin/lane-sandbox", "omo", "--model", "m1"] };

test("a web-manual lane.start leaves out the prompt, checks the secret env loader and execs the sandbox wrapper; ok means an idle agent and its own process", async () => {
  const t = manualSetup();
  t.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  t.world.proc.t1 = EXECED;
  const started = await t.lanes.start(t.start);
  expect(started.result.startup).toEqual({ verdict: "ok", detail: "idle" });
  expect(launchLines(t.calls)).toEqual([
    `export DO_NOT_TRACK=1 DORI_LANE_KEY=wm-1 DORI_LANE_DAG=${laneDagFile("wm-1")} DORI_LANE_TOKEN_FILE=${t.lanes.tokenPath("wm-1")} DORI_LANE_OUT=${join(t.runnerDir, "briefs", "wm-1.out")} OMO_PROFILE="\${OMO_PROFILE:-dori-lane}"; `
      + `__dori_secret_env="$(DORI_SECRET_ENV_LOAD=1 dori secret env)" || exit 1; eval "$__dori_secret_env"; unset __dori_secret_env; `
      + `exec lane-sandbox omo --extension ${join(t.runnerDir, "bin", "omo-dag-bridge.js")} --model m1 --thinking medium --tui-mode fullscreen`,
  ]);
  expect(t.lanes.records()["wm-1"]).toMatchObject({ webManual: true, gen: 1, sandbox: true });
  expect(t.lanes.records()["wm-1"]).not.toHaveProperty("keywords");
});

test("a web-manual start with no hc foreground entry is proven from the OS process table: ps showing the agent is ok, a plain shell is not", async () => {
  const agent = manualSetup("/Users/u/.omo/bin/omo --model m1");
  agent.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  expect((await agent.lanes.start(agent.start)).result.startup).toEqual({ verdict: "ok", detail: "idle" });
  expect(agent.calls).toContainEqual(["ps", "-o", "args=", "-p", "100"]);
  const shell = manualSetup("-zsh");
  shell.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  const unproven = (await shell.lanes.start(shell.start)).result.startup;
  expect(unproven.verdict).toBe("unconfirmed");
  expect(unproven.detail).toContain("lane process was not proven");
  expect(unproven.detail).toContain("process probe saw: hc root pid 100 runs no foreground entry; ps -p 100 exited 0: -zsh; looking for");
});

test("a web-manual start whose profile argv begins with env NAME=value still proves the agent from the OS process table", async () => {
  const t = manualSetup("/Users/u/.omo/binary-runtime/5.1.92/omo --model m1 --thinking medium");
  (t.policy.agents as Record<string, readonly string[]>).sandboxed = ["env", "ANDROID_USER_HOME=/Users/u/.android", "lane-sandbox", "omo", "--model", "{model}", "--thinking", "medium", "{prompt}"];
  t.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  expect((await t.lanes.start(t.start)).result.startup).toEqual({ verdict: "ok", detail: "idle" });
});

test("a web-manual start fails closed: unproven process, a working agent, unsandboxed or steered bodies, prompt-typing templates, and runners below proto 13", async () => {
  const shell = manualSetup();
  shell.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  shell.world.proc.t1 = { pid: 100, argv: ["-zsh"] };
  expect((await shell.lanes.start(shell.start)).result.startup).toMatchObject({ verdict: "unconfirmed", detail: expect.stringContaining("lane process was not proven") });
  const working = manualSetup();
  working.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "working" }];
  working.world.proc.t1 = EXECED;
  expect((await working.lanes.start(working.start)).result.startup).toMatchObject({ verdict: "unconfirmed", detail: expect.stringContaining("seen working") });

  const frame = (body: object) => ({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq: 1, type: "lane.start", body });
  const { policy, start } = manualSetup();
  expect(checkCommand(policy, frame(start), realpathSync).ok).toBe(true);
  expect(checkCommand(policy, frame({ ...start, sandbox: false, agentProfile: "default" }), realpathSync)).toMatchObject({ ok: false, rule: "web-manual-unsandboxed" });
  expect(checkCommand(policy, frame({ ...start, keywords: "ulw" }), realpathSync)).toMatchObject({ ok: false, rule: "web-manual-steered" });
  expect(checkCommand(policy, frame({ ...start, session: "s1" }), realpathSync)).toMatchObject({ ok: false, rule: "web-manual-steered" });

  const values = { model: "m1", brief: "/b.md" };
  const agents = (argv: string[]) => ({ ...policy, agents: { p: argv } });
  expect(manualAgentArgv(agents(["omo", "--model", "{model}", "{prompt}"]), "p", values)).toEqual(["omo", "--model", "m1", "--tui-mode", "fullscreen"]);
  expect(manualAgentArgv(agents(["omo", "--tui-mode=fullscreen", "{prompt}"]), "p", values)).toEqual(["omo", "--tui-mode=fullscreen"]);
  for (const argv of [["omo", "say {prompt}"], ["omo", "{prompt}", "{prompt}"], ["omo"], ["omo", "--no-ask-user=true", "{prompt}"], ["omo", "--permission-preset", "full-access", "{prompt}"], ["omo", "--resume", "{prompt}"]]) {
    expect(() => manualAgentArgv(agents(argv), "p", values)).toThrow("RUNNER_LANE_MANUAL_TEMPLATE");
  }

  const sent: string[] = [];
  const calls = new RunnerCalls({
    accept: { command: (_label, type) => { sent.push(type); return undefined; }, control: (_label, type) => { sent.push(type); return true; }, connected: () => true },
    proto: () => 12, now: () => 0, timers: { set: () => 0, clear: () => {} }, log: () => {},
  });
  const { cmdId: _id, ...body } = start;
  await expect(calls.call("local", "lane.start", body)).rejects.toMatchObject({ code: "RUNNER_UNAVAILABLE", why: "outdated" });
  await expect(calls.query("local", "q.lane.web-terminal", { key: "wm-1" })).rejects.toMatchObject({ why: "outdated" });
  expect(sent).toEqual([]);
});

test("the runner never steers a web-manual lane: send, pause and resume are refused, its question gets no Enter, and a relaunch keeps the mark without a session", async () => {
  const t = manualSetup();
  t.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  t.world.proc.t1 = EXECED;
  await t.lanes.start(t.start);
  const typed = t.calls.length;
  expect((await t.lanes.send("wm-1", "hello", true)).result).toEqual({ delivery: "failed", refusal: expect.stringMatching(/^RUNNER_WEB_MANUAL wm-1 /) });
  expect((await t.lanes.answer("wm-1", { option: 0 })).result).toEqual({ outcome: "invalid", detail: expect.stringMatching(/^RUNNER_WEB_MANUAL wm-1 /) });
  // The owner's own input is let through to the lane, which shows no prompt here.
  expect((await t.lanes.answer("wm-1", { option: 0, owner: true })).result.detail ?? "").not.toContain("RUNNER_WEB_MANUAL");
  expect((await t.lanes.send("wm-1", "hello", true, { owner: true })).result.refusal ?? "").not.toContain("RUNNER_WEB_MANUAL");
  await expect(t.lanes.pause("wm-1")).rejects.toThrow("RUNNER_WEB_MANUAL wm-1");
  await expect(t.lanes.resume("wm-1")).rejects.toThrow("RUNNER_WEB_MANUAL wm-1");
  expect((await t.lanes.pause("wm-1", "stop", true)).result).toEqual({ working: false, stopped: true });
  const rule = "─".repeat(40);
  t.world.screen = [rule, "", " Permission required: external_directory", "", " Directory: /home/u/x", "", " Patterns:", "   - /home/u/x", "",
    " → Allow once", "   Allow always", "   Deny", "   Deny with feedback", "", " ↑↓ navigate  enter select  esc/ctrl+c cancel", "", rule, "~/repo"].join("\n");
  expect(await t.lanes.askTick()).toEqual(["wm-1"]);
  expect(t.calls.slice(typed).filter((a) => a[0] === "hc" && (a[2] === "send" || a[2] === "keys"))).toEqual([]);

  t.world.panes = [];
  t.world.proc = {};
  const recovered = await t.lanes.recover("wm-1", "sess-1", "# brief\n", FILES);
  expect(recovered.result).toMatchObject({ relaunched: true, resumed: false });
  const line = sentTo(t.calls, "hc:t2")[0] ?? "";
  expect(line).toEndWith(`; exec lane-sandbox omo --extension ${join(t.runnerDir, "bin", "omo-dag-bridge.js")} --model m1 --thinking medium --tui-mode fullscreen`);
  expect(t.lanes.records()["wm-1"]).toMatchObject({ webManual: true, gen: 2, pane: "hc:t2" });
});

test("q.lane.web-terminal attests any lane's generation and live terminal this runner started, and LaneOps rejects any other answer shape", async () => {
  const t = manualSetup();
  t.world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  t.world.proc.t1 = EXECED;
  await t.lanes.start(t.start);
  await t.lanes.start({ ...t.start, cmdId: "c2", key: "ap-1", webManual: undefined, keywords: "ulw" });
  const deps = {
    run: async (argv: readonly string[]) => hcAnswer(t.world, argv) ?? ({ code: 0, out: "", err: "" } as Ran),
    lane: (key: string) => {
      const r = t.lanes.records()[key];
      return r ? { pane: r.pane, cwd: r.cwd, ...(r.webManual ? { webManual: r.webManual } : {}), ...(r.gen !== undefined ? { gen: r.gen } : {}) } : undefined;
    },
    currentPane: async (key: string, panes: Parameters<RunnerLanes["currentPane"]>[1]) => {
      const r = t.lanes.records()[key];
      return r ? t.lanes.currentPane(r, panes) : undefined;
    },
  };
  t.world.panes = [{ pane_id: "hc:t1" }, { pane_id: "hc:t2" }];
  expect(await queryWebTerminal(deps, { key: "wm-1" })).toEqual({ gen: 1, pane: "hc:t1", terminalId: "hc:t1@0" });
  // An autopilot lane is attested too, so the owner can take it over.
  expect(await queryWebTerminal(deps, { key: "ap-1" })).toMatchObject({ gen: 1, pane: t.lanes.records()["ap-1"]?.pane });
  await expect(queryWebTerminal(deps, { key: "ap-9" })).rejects.toThrow("RUNNER_WEB_TERMINAL_REFUSED ap-9 is not a lane this runner started with a terminal; open the terminal again once the lane is running here");
  t.world.panes = [{ pane_id: "hc:t2" }];
  await expect(queryWebTerminal(deps, { key: "wm-1", expectedPane: "hc:t1" })).rejects.toThrow("RUNNER_WEB_TERMINAL_GONE wm-1");
  await expect(queryWebTerminal(deps, { key: "wm-1", expectedPane: "hc:t3" })).rejects.toThrow("RUNNER_WEB_TERMINAL_REFUSED wm-1");
  const unreadable = { ...deps, run: async () => ({ code: 1, out: "", err: "hc unavailable" }) };
  await expect(queryWebTerminal(unreadable, { key: "wm-1" })).rejects.toThrow("RUNNER_WEB_TERMINAL_REFUSED wm-1");
  t.world.panes = [{ pane_id: "hc:t1" }, { pane_id: "hc:t2" }];
  const partial = { ...deps, run: async (argv: readonly string[]) =>
    argv[2] === "get" ? { code: 1, out: "", err: "hc get failed" } : deps.run(argv) };
  await expect(queryWebTerminal(partial, { key: "wm-1" })).rejects.toThrow("RUNNER_WEB_TERMINAL_REFUSED wm-1");

  let answer: unknown = { gen: 1, pane: "hc:t1", terminalId: "hc:t1@0" };
  const call: RunnerCall = { call: async () => { throw new Error("unused"); }, query: async () => answer as never, connected: () => true };
  const ops = laneOps(call, { now: () => 0 });
  expect(await ops.webTerminal({ key: "wm-1" })).toEqual({ gen: 1, pane: "hc:t1", terminalId: "hc:t1@0" });
  for (const bad of [{ gen: 1, pane: "hc:t1", terminalId: "hc:t1@0", extra: 1 }, { gen: -1, pane: "hc:t1", terminalId: "x" }, { gen: 1, pane: "", terminalId: "x" }]) {
    answer = bad;
    await expect(ops.webTerminal({ key: "wm-1" })).rejects.toThrow("malformed q.result q.lane.web-terminal");
  }
});
