import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";

import * as quota from "../src/claude-quota.ts";
import * as memoryCheck from "../src/memory-check.ts";
import { gatewayStatusPath, readGatewayStatus } from "../src/gateway-status.ts";
import { Repos } from "../src/repos.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { defaultRunnerDir } from "../src/runner/fs-safety.ts";
import { SqliteOperations } from "../src/operations.ts";
import { SqliteLaneReports } from "../src/lane-report-store.ts";
import { RUNNER_HUB_RETRY_MS, supervise, SUPERVISOR_TASKS, type SupervisorTask, TASK_ALERT_MS, WATCHDOG_STALL_MS } from "../src/supervise-loop.ts";
import { Supervisor } from "../src/supervise.ts";
import { Waits } from "../src/waits.ts";
import { depsFor, fakeClock, manualPause, newWorld, withState } from "./fakes.ts";

/** The local runner child supervise() starts: here one that runs nothing and exits when killed. */
const idleRunner = () => {
  let exit = (_code: number) => {};
  const exited = new Promise<number>((resolve) => { exit = resolve; });
  return { pid: 4242, exited, kill: () => { exit(0); } };
};


const cleanups: (() => void)[] = [];
afterEach(() => {
  mock.restore();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const T0 = 1_800_000_000_000;
const REPORT = "LANE_REPORT demo-lane journaled before the supervisor started";

/** Resolves once `check` holds, re-checked on each `subscribe` signal; rejects after `ms`. */
const until = (subscribe: (signal: () => void) => () => void, check: () => boolean, ms: number, what: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let stop = () => {};
    const timer = setTimeout(() => { stop(); reject(new Error(`timed out after ${ms} ms waiting for ${what}`)); }, ms);
    const signal = () => { if (check()) { clearTimeout(timer); stop(); resolve(); } };
    stop = subscribe(signal);
    signal();
  });

/**
 * The real supervise(), where the work of `stalled` hangs until the test ends: the Toodo inbox
 * poll, the delivery task's lead delivery pass, the notice task's report check, the memory sweep (the host guard reads the
 * local runner's sample and runs nothing), or the GitHub poll's conditional read (a wait check
 * has its own 10 s budget, so it cannot hold the polling task).
 */
const setup = (stalled: SupervisorTask, before?: (home: string) => void) => {
  const state = withState();
  cleanups.push(state.done);
  before?.(state.dir);
  const home = process.env.HOME;
  const socket = process.env.NOTIFY_SOCKET;
  process.env.HOME = state.dir;
  delete process.env.NOTIFY_SOCKET;
  cleanups.push(() => {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    if (socket === undefined) delete process.env.NOTIFY_SOCKET; else process.env.NOTIFY_SOCKET = socket;
  });
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  const errors: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); changed(); };
  cleanups.push(() => { console.error = error; });
  // Every hung call resolves at the end of the test, and nothing hangs from then on, so shutdown can finish.
  const hung: (() => void)[] = [];
  let stopping = false;
  const hang = <T>(value: T): Promise<T> => stopping ? Promise.resolve(value) : new Promise<T>((resolve) => {
    hung.push(() => { resolve(value); });
    changed();
  });
  const release = () => {
    stopping = true;
    for (const resolve of hung.splice(0)) resolve();
  };
  cleanups.push(release);
  spyOn(quota, "omoQuotaLookup").mockReturnValue(async () => ({ results: [], text: "" }));
  const clock = fakeClock(T0);
  const world = newWorld();
  world.panes.push({ pane_id: "hc:t1", workspace_id: "test", agent: "omo", agent_status: "working" });
  const tokenFile = join(state.dir, "mcp-token");
  writeFileSync(tokenFile, "test-token\n");
  const base = depsFor(world, clock, state.dir, { toodoWriter: { url: "http://127.0.0.1:47616", tokenFile }, defaultModel: "test/model" });
  const posts: { channelId: number; body: string }[] = [];
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_input: unknown, init?: RequestInit) => {
    const rpc = JSON.parse(String(init?.body));
    const args = rpc.params?.arguments;
    let result: unknown = [];
    if (rpc.params?.name === "reply_in_chat") {
      posts.push({ channelId: args.channel_id, body: args.body });
      changed();
      result = { id: 33, channelId: args.channel_id, author: "agent", body: args.body, attachments: [] };
    }
    const response = Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
    return stalled === "inbound" && rpc.params?.name === "peek_pending" ? hang(response) : response;
  }, { preconnect: fetch.preconnect }));
  const flush = Supervisor.prototype.flush;
  spyOn(Supervisor.prototype, "flush").mockImplementation(function (this: Supervisor) { return stalled === "delivery" ? hang(undefined) : flush.call(this); });
  // Hold the notices task at its report check.
  let journalTicks = 0;
  const journalTick = Supervisor.prototype.journalTick;
  spyOn(Supervisor.prototype, "journalTick").mockImplementation(async function (this: Supervisor) {
    if (stalled === "notices") return hang(undefined);
    await journalTick.call(this);
    journalTicks++;
    changed();
  });
  // Each reports pass reads the pending lane reports once.
  let reportPasses = 0;
  const pending = SqliteLaneReports.prototype.pending;
  spyOn(SqliteLaneReports.prototype, "pending").mockImplementation(function (this: SqliteLaneReports) {
    reportPasses++;
    changed();
    return pending.call(this);
  });
  const done = { sweeps: 0, pulls: 0 };
  // The memory sweep runs in the sweeps task only: it hangs there when that task is stalled.
  const memorySweep = memoryCheck.memorySweep;
  spyOn(memoryCheck, "memorySweep").mockImplementation(async (sweepDeps, sweepHome) => {
    if (stalled === "sweeps") return hang([]);
    const lines = await memorySweep(sweepDeps, sweepHome);
    done.sweeps++;
    changed();
    return lines;
  });
  const deps = {
    ...base,
    github: fakeGitHubApi({
      conditionalGet: () => hang({ ok: false, code: 1, error: "released at the end of the test" }),
      pull: async (repo, number) => {
        done.pulls++;
        changed();
        return { ok: true, value: {
          number, url: `https://github.com/${repo}/pull/${number}`, title: "Done", body: "", createdAt: "",
          headRefName: "feat", headRefOid: "a".repeat(40), baseRefName: "dev", state: "MERGED", isDraft: false,
          isCrossRepository: false, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", mergeCommit: { oid: "abc1234567890" },
        } };
      },
    }),
  };
  // Journaled before the start: an urgent lane report for delivery.
  const seed = new Supervisor(base);
  seed.enqueue("seed:report", REPORT);
  seed.close();
  new Waits(state.dir).register({ key: "pr-1", until: "merged acme/app#1", note: "watch the PR", cwd: state.dir }, T0);
  // Only the stalled polling task has a repository to poll on GitHub.
  if (stalled === "polling") new Repos(state.dir).add("acme/app");
  clock.at += 120_000;
  // Each loop's next pass waits for the test, not for real time.
  const pauses = manualPause();
  const pause = (ms: number, signal: AbortSignal) => { const parked = pauses.pause(ms, signal); changed(); return parked; };
  const controller = new AbortController();
  const running = supervise(deps, controller.signal, { spawnRunner: idleRunner }, async () => true, undefined, pause);
  const log = join(state.dir, "lead-events.log");
  const working: Record<SupervisorTask, () => boolean> = {
    // The inbound pass ends with the gateway heartbeat.
    inbound: () => existsSync(gatewayStatusPath(state.dir)),
    delivery: () => existsSync(log) && readFileSync(log, "utf8").includes(REPORT),
    notices: () => journalTicks > 0,
    sweeps: () => done.sweeps > 0,
    polling: () => done.pulls > 0,
    reports: () => reportPasses > 0,
  };
  const subscribe = (signal: () => void) => {
    listeners.add(signal);
    const watcher = watch(state.dir, signal);
    return () => { listeners.delete(signal); watcher.close(); };
  };
  const stop = async () => { controller.abort(); release(); await running; };
  // The four auxiliary loops (runners, autopilot, lead activity and status) and the stall check also park.
  // A hung inbox request does not stall its loop, which still writes the heartbeat.
  const parked = SUPERVISOR_TASKS.length + 5 - (stalled === "inbound" ? 0 : 1);
  const next = async () => {
    await until(subscribe, () => pauses.parked() === parked, 10_000, "all non-stalled loops parked");
    pauses.tick();
  };
  return { stateDir: state.dir, clock, errors, posts, hung, working, subscribe, stop, next, reportPasses: () => reportPasses };
};

const others = (stalled: SupervisorTask): SupervisorTask[] => SUPERVISOR_TASKS.filter((task) => task !== stalled);

test("the report polling path prunes operation and report history at startup and once per hour", async () => {
  const operations = spyOn(SqliteOperations.prototype, "prune");
  const reports = spyOn(SqliteLaneReports.prototype, "prune");
  const s = setup("sweeps");
  try {
    await until(s.subscribe, () => operations.mock.calls.length === 1 && reports.mock.calls.length === 1, 10_000, "initial history pruning");
    await s.next();
    expect(operations).toHaveBeenCalledTimes(1);
    expect(reports).toHaveBeenCalledTimes(1);
    s.clock.at += 60 * 60_000;
    await s.next();
    await until(s.subscribe, () => operations.mock.calls.length === 2 && reports.mock.calls.length === 2, 10_000, "hourly history pruning");
  } finally { await s.stop(); }
}, 30_000);

const stallTest = (stalled: SupervisorTask, then?: (s: ReturnType<typeof setup>) => Promise<void>) =>
  test(`a stalled ${stalled} task leaves the others working and is reported by name, then withholds the watchdog`, async () => {
    // Given the real supervise() in task mode with the work of one task hung.
    const s = setup(stalled);
    try {
      await until(s.subscribe, () => s.hung.length > 0, 10_000, `the ${stalled} stall`);
      // When the others run beside it, each finishes its work.
      for (const task of others(stalled)) await until(s.subscribe, s.working[task], 10_000, `the ${task} task working while ${stalled} is stalled`);
      // The wait check runs beside the hung GitHub poll in the same polling pass, so only the others show no work.
      if (stalled === "polling") await until(s.subscribe, s.working.polling, 10_000, "the wait beside the hung poll");
      else expect(s.working[stalled]()).toBe(false);
      // Then the stalled task is reported by name once its pass has run past the alert budget.
      s.clock.at += TASK_ALERT_MS;
      await s.next();
      await until(s.subscribe, () => s.errors.some((line) => line.startsWith(`TASK_STALLED ${stalled} `)), 10_000, `TASK_STALLED ${stalled}`);
      await then?.(s);
      // And once it is stuck past the stall budget, the watchdog is withheld in its name, so systemd restarts the supervisor.
      s.clock.at += WATCHDOG_STALL_MS;
      await s.next();
      await until(s.subscribe, () => s.errors.some((line) => line.startsWith(`WATCHDOG_WITHHELD task:${stalled} `)), 10_000, `WATCHDOG_WITHHELD task:${stalled}`);
    } finally {
      await s.stop();
    }
  }, 60_000);

test("a runner hub that cannot open at startup wakes the lead, and the runners task opens it once the cause is gone", async () => {
  // Given a runner directory the hub refuses (not 0700), as a busy socket or a bad directory would at a restart.
  let runnerDir = "";
  const s = setup("polling", (home) => {
    runnerDir = defaultRunnerDir(home);
    mkdirSync(runnerDir, { recursive: true });
    chmodSync(runnerDir, 0o755);
  });
  const logs: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  cleanups.push(() => { console.log = log; });
  try {
    // When the supervisor starts, the failure is not swallowed: it reaches the lead's events, not only stderr.
    const leadLog = join(process.env.HOME ?? "", "lead-events.log");
    const leadSaw = (text: string) => existsSync(leadLog) && readFileSync(leadLog, "utf8").includes(text);
    await until(s.subscribe, () => leadSaw("RUNNER_HUB_DISABLED "), 10_000, "RUNNER_HUB_DISABLED delivered to the lead");
    expect(s.errors.some((line) => line.startsWith("RUNNER_HUB_DISABLED "))).toBe(true);
    // Then once the directory is fixed and the retry interval has passed, the next runners pass opens the hub.
    chmodSync(runnerDir, 0o700);
    s.clock.at += RUNNER_HUB_RETRY_MS;
    await s.next();
    await until(s.subscribe, () => logs.includes("RUNNER_HUB_OPENED"), 10_000, "RUNNER_HUB_OPENED");
    expect(existsSync(join(runnerDir, "sock"))).toBe(true);
  } finally {
    await s.stop();
  }
}, 60_000);

test("a pending Toodo inbox poll does not hold up the next supervisor heartbeat", async () => {
  const s = setup("inbound");
  try {
    await until(s.subscribe, () => s.hung.length === 1 && s.working.inbound(), 10_000, "the inbox poll and initial heartbeat");
    s.clock.at += WATCHDOG_STALL_MS;
    await s.next();
    await until(s.subscribe, () => readGatewayStatus(s.stateDir)?.at === s.clock.now(), 10_000, "the next heartbeat");
    expect(s.hung).toHaveLength(1);
    expect(s.errors.filter((line) => line.startsWith("WATCHDOG_WITHHELD task:inbound ") || line.startsWith("TASK_STALLED inbound "))).toEqual([]);
  } finally { await s.stop(); }
}, 30_000);

// A stalled delivery task cannot hand TASK_STALLED to the lead, so the owner is told in the Toodo default room.
stallTest("delivery", (s) => until(s.subscribe, () => s.posts.some(({ channelId, body }) => channelId === 1 && body.startsWith("도리 경고: ") && body.includes("TASK_STALLED delivery")), 10_000, "the TASK_STALLED delivery notice"));
stallTest("notices");
stallTest("sweeps");
stallTest("polling");

test("lane reports are routed again in the next pass while a GitHub poll hangs", async () => {
  // Given the real supervise() whose GitHub poll never answers.
  const s = setup("polling");
  try {
    await until(s.subscribe, () => s.hung.length > 0, 10_000, "the hung GitHub poll");
    await until(s.subscribe, s.working.reports, 10_000, "the first reports pass");
    const first = s.reportPasses();
    // When the next 5 s pass is due, the hung poll still holds its polling pass.
    await s.next();
    // Then the reports task routes again without waiting for it.
    await until(s.subscribe, () => s.reportPasses() > first, 10_000, "a second reports pass beside the hung poll");
    expect(s.hung.length).toBeGreaterThan(0);
  } finally { await s.stop(); }
}, 30_000);
