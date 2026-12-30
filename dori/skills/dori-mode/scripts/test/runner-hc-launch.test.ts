import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ran } from "../src/run.ts";
import { laneDagFile } from "../src/lane-dag.ts";
import { RunnerLanes } from "../src/runner/lanes.ts";
import { LANE_WITHHELD_ENV } from "../src/runner/local-child.ts";
import { fakeClock } from "./fakes.ts";
import { closes, hcAnswer, launchLines, newHcWorld } from "./runner-hc-world.ts";

const FILES = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, tree: { directories: [], files: [] }, references: [] };

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const START = { cmdId: "c1", key: "lane-a", briefText: "# brief\n", done: "x", thread: "none", cwd: "/repo", agentProfile: "omo", mode: "ulw", model: "m1", sandbox: true, expectedLaneGen: 0, files: FILES };

/** A RunnerLanes over a scripted hc. */
const setup = (agent = ["omo", "--model", "{model}", "{prompt}"], platform: NodeJS.Platform = "linux") => {
  const runnerDir = join(mkdtempSync(join(tmpdir(), "hc-launch-")), "runner");
  dirs.push(join(runnerDir, ".."));
  mkdirSync(runnerDir, { mode: 0o700 });
  const calls: string[][] = [];
  const world = newHcWorld();
  const lanes = new RunnerLanes({
    runnerDir, clock: fakeClock(1_800_000_000_000), token: () => "tok", realpath: (p: string) => p, platform,
    legacyMcp: async () => false, startup: async () => ({ verdict: "ok", detail: "ready" }),
    policy: { agents: { omo: agent, review: agent }, allowedRoots: ["/repo"], sandbox: "optional", jobs: "allow", sandboxCheck: ["lane-sandbox", "--check"] },
    publish: () => {},
    run: async (argv) => {
      calls.push([...argv]);
      if (argv[0] === "lane-sandbox" && argv.includes("--check")) return { code: 0, out: "DORI_LANE_FILES=1\n", err: "" } as Ran;
      return hcAnswer(world, argv) ?? ({ code: 0, out: "", err: "" } as Ran);
    },
  });
  return { lanes, calls, world, bridge: join(runnerDir, "bin", "omo-dag-bridge.js") };
};

const typed = (calls: string[][]): string => launchLines(calls)[0] ?? "";

test("the lane record stores the terminal's shell pid", async () => {
  const t = setup();
  t.world.panes = [{ pane_id: "hc:t1", shellPid: 4242 }];
  await t.lanes.start(START);
  expect(t.lanes.records()["lane-a"]?.shellPid).toBe(4242);
});

test("the hc launch line preserves spaces, quotes and literal dollar signs in agent arguments", async () => {
  const t = setup(["omo", "a b", "x'y", 'say "hi"', "$HOME", "{prompt}"]);
  await t.lanes.start(START);
  expect(typed(t.calls)).toContain(`; omo --extension ${t.bridge} 'a b' 'x'\\''y' 'say "hi"' '$HOME' `);
});

test("a POSIX terminal exports its environment and pulls secrets", async () => {
  const posix = setup();
  await posix.lanes.start(START);
  expect(typed(posix.calls)).toStartWith(`export DO_NOT_TRACK=1 DORI_LANE_KEY=lane-a DORI_LANE_DAG=${laneDagFile("lane-a")} DORI_LANE_TOKEN_FILE=`);
  expect(typed(posix.calls)).toContain(` secret env)"; omo --extension ${posix.bridge} --model m1 `);
});

/** Runs `body` with `withheld` as LANE_WITHHELD_ENV (none when absent), restoring it after. */
const withWithheld = async (body: () => Promise<void>, withheld?: string): Promise<void> => {
  expect(process.env[LANE_WITHHELD_ENV]).toBeUndefined();
  if (withheld !== undefined) process.env[LANE_WITHHELD_ENV] = withheld;
  try { await body(); } finally { delete process.env[LANE_WITHHELD_ENV]; }
};

test("a POSIX terminal unsets only the withheld names the runner was given, before its exports, and gets no git configuration", async () => {
  await withWithheld(async () => {
    const plain = setup();
    await plain.lanes.start(START);
    expect(typed(plain.calls)).toStartWith(`export DO_NOT_TRACK=1 `);
    expect(typed(plain.calls)).not.toContain("GIT_CONFIG");
  });
  await withWithheld(async () => {
    const withheld = setup();
    await withheld.lanes.start(START);
    const line = typed(withheld.calls);
    expect(line).toStartWith("unset DORI_EXAMPLE_TOKEN GH_TOKEN GITHUB_TOKEN DORI_OTHER_TOKEN; "
      + "export DO_NOT_TRACK=1 DORI_LANE_KEY=lane-a ");
    expect(line).toContain(` secret env)"; omo --extension ${withheld.bridge} --model m1 `);
  }, "DORI_EXAMPLE_TOKEN,GH_TOKEN,GITHUB_TOKEN,bad name,DORI_OTHER_TOKEN");
});

test("a Windows runner removes the withheld names before it sets the lane env", async () => {
  await withWithheld(async () => {
    const t = setup(undefined, "win32");
    await t.lanes.start(START);
    expect(decode(typed(t.calls))).toStartWith("Remove-Item -LiteralPath Env:DORI_EXAMPLE_TOKEN -ErrorAction SilentlyContinue; $env:DO_NOT_TRACK='1'; ");
  }, "DORI_EXAMPLE_TOKEN");
});

const decode = (line: string): string => {
  const m = /^powershell -NoLogo -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(line);
  expect(m).not.toBeNull();
  return Buffer.from(m?.[1] ?? "", "base64").toString("utf16le");
};

test("a Windows runner types a nested Windows PowerShell command with the lane env, its cwd and the argv in order", async () => {
  const t = setup(["omo", "--model", "{model}", "x'y", "{prompt}"], "win32");
  await t.lanes.start({ ...START, heavySlots: 2 });
  const tokenFile = t.lanes.tokenPath("lane-a").replace(/'/g, "''");
  const script = decode(typed(t.calls));
  expect(script).toStartWith(`$env:DO_NOT_TRACK='1'; $env:DORI_LANE_KEY='lane-a'; $env:DORI_LANE_DAG='${laneDagFile("lane-a")}'; $env:DORI_LANE_TOKEN_FILE='${tokenFile}'; $env:DORI_LANE_OUT='`);
  expect(script).toContain(`; $env:DORI_HEAVY_SLOTS='2'; $env:OMO_PROFILE='dori-lane'; $env:PSExecutionPolicyPreference='Bypass'; Set-Location -LiteralPath '/repo'; & 'omo' '--extension' '${t.bridge}' '--model' 'm1' 'x''y' '`);
  expect(script).toEndWith("'; exit $LASTEXITCODE");
  expect(script).not.toContain("secret env");
  expect(t.lanes.records()["lane-a"]?.pane).toBe("hc:t1");
});

test("a Windows runner refuses a double quote in argv and a review lane: the terminal is closed and no lane is recorded", async () => {
  const quoted = setup(["omo", 'say "hi"', "{prompt}"], "win32");
  await expect(quoted.lanes.start(START)).rejects.toThrow("RUNNER_LANE_ARGV_UNSAFE");
  expect(typed(quoted.calls)).toBe("");
  expect(closes(quoted.calls)).toEqual(["hc:t1"]);
  expect(quoted.lanes.records()["lane-a"]).toBeUndefined();

  const review = setup(undefined, "win32");
  await expect(review.lanes.start({ ...START, agentProfile: "review" })).rejects.toThrow("RUNNER_LANE_REVIEW_UNSANDBOXED");
  expect(typed(review.calls)).toBe("");
  expect(review.lanes.records()["lane-a"]).toBeUndefined();
});

