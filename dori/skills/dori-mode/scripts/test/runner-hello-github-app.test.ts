import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import type { Ran } from "../src/run.ts";
import { realClock } from "../src/run.ts";
import { RunnerClient } from "../src/runner/client.ts";
import { RunnerHub } from "../src/runner/hub.ts";
import { RunnerLanes } from "../src/runner/lanes.ts";
import { Outbox } from "../src/runner/outbox.ts";
import { acceptRunners } from "../src/runner/serve.ts";
import { RunnerState } from "../src/runner/state.ts";
import { connectUnix, listenUnix } from "../src/runner/unix-transport.ts";
import { fakeClock, withState } from "./fakes.ts";
import { hcAnswer, newHcWorld, sentTo } from "./runner-hc-world.ts";

const LABEL = "r1";
const FILES = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, tree: { directories: [], files: [] }, references: [] };
const START = { cmdId: "c1", key: "lane-a", briefText: "# brief\n", done: "x", thread: "none", cwd: "/repo", agentProfile: "omo", mode: "ulw", model: "m1", sandbox: true, expectedLaneGen: 0, files: FILES };

let tmp: ReturnType<typeof withState>;
const cleanups: (() => void)[] = [];
beforeEach(() => { tmp = withState("/tmp"); });
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
  tmp.done();
});

/**
 * A supervisor on a unix control socket. `serveGitHub` false predates the github.op frames (its hello.ok says neither
 * `githubOps` nor `githubApp`); true says both.
 */
const supervisor = (name: string, serveGitHub: boolean): string => {
  const dir = join(tmp.dir, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hub = new RunnerHub({ stateDir: dir, now: realClock.now, monotonic: () => performance.now(), epoch: 2, commit: () => true });
  const listener = listenUnix(join(dir, "control"));
  const stop = acceptRunners(hub, listener, { log: () => {}, ...(serveGitHub ? { onGitHubOp: () => {} } : {}) });
  cleanups.push(() => { stop(); listener.close(); hub.close(); });
  return join(dir, "control");
};

/** A freshly started runner (new state and outbox, as after a restart), connected once. */
const restartedRunner = async (control: string): Promise<void> => {
  const runnerDir = join(tmp.dir, `runner-${crypto.randomUUID()}`);
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  const state = new RunnerState(runnerDir, { now: realClock.now });
  state.boot();
  const outbox = new Outbox(runnerDir, { now: realClock.now });
  const client = new RunnerClient({ label: LABEL, hostId: "host-1" }, {
    connect: connectUnix(control), outbox, state, clock: realClock, log: () => {},
  });
  expect(await client.connectOnce()).toMatchObject({ ok: true });
  cleanups.push(() => { client.rehello(); outbox.close(); state.close(); });
};

/** The launch line of the first lane a fresh RunnerLanes over a scripted hc starts, `<runnerDir>` for its dir. */
const firstLaunchLine = async (): Promise<string> => {
  const runnerDir = join(realpathSync(tmp.dir), `lanes-${crypto.randomUUID()}`, "runner");
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  const calls: string[][] = [];
  const world = newHcWorld();
  const agent = ["omo", "--model", "{model}", "{prompt}"];
  const lanes = new RunnerLanes({
    runnerDir, clock: fakeClock(1_800_000_000_000), token: () => "tok", realpath: (p: string) => p, platform: "linux",
    legacyMcp: async () => false, startup: async () => ({ verdict: "ok", detail: "ready" }),
    policy: { agents: { omo: agent, review: agent }, allowedRoots: ["/repo"], sandbox: "optional", jobs: "allow", sandboxCheck: ["lane-sandbox", "--check"] },
    publish: () => {},
    run: async (argv) => {
      calls.push([...argv]);
      if (argv[0] === "lane-sandbox" && argv.includes("--check")) return { code: 0, out: "DORI_LANE_FILES=1\n", err: "" } as Ran;
      return hcAnswer(world, argv) ?? ({ code: 0, out: "", err: "" } as Ran);
    },
  });
  await lanes.start(START);
  return (sentTo(calls).find((text) => text.includes(" DORI_LANE_KEY=lane-a ")) ?? "").replaceAll(runnerDir, "<runnerDir>");
};

/** What every lane launch line holds, whatever the supervisor said or the runner inherited. */
const expectWithoutGitHubTokens = (line: string): void => {
  expect(line).toContain(" GIT_CONFIG_COUNT=5 GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0='' "
    + "GIT_CONFIG_KEY_1=credential.https://github.com.helper GIT_CONFIG_VALUE_1='!dori git-credential' "
    + "GIT_CONFIG_KEY_2=credential.https://github.com.useHttpPath GIT_CONFIG_VALUE_2=true "
    + "GIT_CONFIG_KEY_3=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_3=git@github.com: "
    + "GIT_CONFIG_KEY_4=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_4=ssh://git@github.com/;");
  expect(line).toStartWith("unset ");
  expect(line.slice(0, line.indexOf(";"))).toContain(" GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN");
  expect(line).not.toMatch(/\b(GH_TOKEN|GITHUB_TOKEN)=/);
  expect(line).not.toContain("DORI_GITHUB_APP");
};

test("before any hello or grant, the first lane already gets the credential helper and no GitHub token", async () => {
  expectWithoutGitHubTokens(await firstLaunchLine());
});

test("neither an older supervisor's hello.ok nor a current one's changes how the next lane gets GitHub credentials", async () => {
  await restartedRunner(supervisor("older", false));
  const afterOlder = await firstLaunchLine();
  expectWithoutGitHubTokens(afterOlder);
  await restartedRunner(supervisor("current", true));
  expect(await firstLaunchLine()).toBe(afterOlder);
});

test("an inherited DORI_GITHUB_APP of any value is no switch: the launch line stays the same", async () => {
  const before = process.env.DORI_GITHUB_APP;
  const lines: string[] = [];
  try {
    for (const value of [undefined, "0", "1"]) {
      if (value === undefined) delete process.env.DORI_GITHUB_APP;
      else process.env.DORI_GITHUB_APP = value;
      lines.push(await firstLaunchLine());
    }
  } finally {
    if (before === undefined) delete process.env.DORI_GITHUB_APP;
    else process.env.DORI_GITHUB_APP = before;
  }
  expectWithoutGitHubTokens(lines[0] ?? "");
  expect(new Set(lines).size).toBe(1);
});
