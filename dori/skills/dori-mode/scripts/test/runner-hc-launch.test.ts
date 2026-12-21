import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ran } from "../src/run.ts";
import { laneDagFile } from "../src/lane-dag.ts";
import { RunnerLanes } from "../src/runner/lanes.ts";
import { LANE_WITHHELD_ENV } from "../src/runner/local-child.ts";
import { fakeClock } from "./fakes.ts";
import { closes, hcAnswer, launchLines, newHcWorld, sentTo } from "./runner-hc-world.ts";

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

test("a POSIX terminal unsets the withheld names the runner was given before its exports, keeping the GitHub tokens", async () => {
  expect(process.env[LANE_WITHHELD_ENV]).toBeUndefined();
  const plain = setup();
  await plain.lanes.start(START);
  expect(typed(plain.calls)).toStartWith("export DO_NOT_TRACK=1 ");
  expect(typed(plain.calls)).not.toContain("unset ");

  process.env[LANE_WITHHELD_ENV] = "DORI_EXAMPLE_TOKEN,GH_TOKEN,GITHUB_TOKEN,bad name,DORI_OTHER_TOKEN";
  try {
    const withheld = setup();
    await withheld.lanes.start(START);
    // launchLines picks lines by their leading `export`, so the unset line is read from every send.
    const line = sentTo(withheld.calls).find((text) => text.startsWith("unset ")) ?? "";
    expect(line).toStartWith("unset DORI_EXAMPLE_TOKEN DORI_OTHER_TOKEN; export DO_NOT_TRACK=1 DORI_LANE_KEY=lane-a ");
    expect(line).toContain(` secret env)"; omo --extension ${withheld.bridge} --model m1 `);
  } finally { delete process.env[LANE_WITHHELD_ENV]; }
});

/** Runs `body` with process.env saying App mode (and `withheld` as LANE_WITHHELD_ENV), restoring both after. */
const inAppMode = async (body: () => Promise<void>, withheld?: string): Promise<void> => {
  expect(process.env.DORI_GITHUB_APP).toBeUndefined();
  process.env.DORI_GITHUB_APP = "1";
  if (withheld !== undefined) process.env[LANE_WITHHELD_ENV] = withheld;
  try { await body(); } finally { delete process.env.DORI_GITHUB_APP; delete process.env[LANE_WITHHELD_ENV]; }
};

const GITHUB_UNSET = "GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN";

test("in App mode a POSIX terminal unsets every GitHub token, withheld or not, and points git push at dori git-credential", async () => {
  await inAppMode(async () => {
    const t = setup();
    await t.lanes.start(START);
    const line = sentTo(t.calls).find((text) => text.startsWith("unset ")) ?? "";
    expect(line).toStartWith(`unset DORI_EXAMPLE_TOKEN ${GITHUB_UNSET}; export DO_NOT_TRACK=1 DORI_LANE_KEY=lane-a `);
    expect(line).toContain(" DORI_GITHUB_APP=1 GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0='' "
      + "GIT_CONFIG_KEY_1=credential.https://github.com.helper GIT_CONFIG_VALUE_1='!dori git-credential' "
      + "GIT_CONFIG_KEY_2=credential.https://github.com.useHttpPath GIT_CONFIG_VALUE_2=true; eval \"$(DORI_SECRET_ENV_LOAD=1 dori secret env)\"; ");

    // git itself, with those exports: an inherited helper for github.com is dropped, `dori git-credential get` is asked
    // with the repository path, and its answer is the credential; another host never reaches it.
    const dir = mkdtempSync(join(tmpdir(), "hc-launch-git-"));
    dirs.push(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // Made per run, so the repository holds nothing shaped like a credential.
    const secret = `t-${crypto.randomUUID()}`;
    writeFileSync(join(bin, "dori"), `#!/bin/sh\n{ echo "$*"; cat; } > "${join(dir, "asked")}"\nprintf 'username=x-access-token\\npassword=${secret}\\n'\n`);
    chmodSync(join(bin, "dori"), 0o755);
    // The owner's global config may name a helper for github.com (gh auth setup-git does); the lane must not use it.
    writeFileSync(join(dir, ".gitconfig"), "[credential \"https://github.com\"]\n\thelper = !echo inherited-helper >&2\n");
    const exports = line.slice(line.indexOf("export "), line.indexOf("; eval "));
    const fill = async (host: string, lane = true) => {
      const git = Bun.spawn(["sh", "-c", `${lane ? exports : "true"}; git credential fill`], {
        env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
        stdin: new Blob([`protocol=https\nhost=${host}\npath=acme/app.git\n\n`]), stdout: "pipe", stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([git.exited, new Response(git.stdout).text(), new Response(git.stderr).text()]);
      return { code, out, err };
    };
    const filled = await fill("github.com");
    expect(filled).toMatchObject({ code: 0, out: `protocol=https\nhost=github.com\npath=acme/app.git\nusername=x-access-token\npassword=${secret}\n` });
    expect(filled.err).not.toContain("inherited-helper");
    expect((await fill("github.com", false)).err).toContain("inherited-helper");
    expect(readFileSync(join(dir, "asked"), "utf8")).toBe("git-credential get\nprotocol=https\nhost=github.com\npath=acme/app.git\n");
    rmSync(join(dir, "asked"));
    expect((await fill("gitlab.example")).code).not.toBe(0);
    expect(existsSync(join(dir, "asked"))).toBe(false);
  }, "DORI_EXAMPLE_TOKEN,GH_TOKEN,GITHUB_TOKEN");
});

test("in App mode a review lane gets the GitHub tokens unset and App mode, but no credential helper", async () => {
  await inAppMode(async () => {
    const t = setup();
    await t.lanes.start({ ...START, agentProfile: "review" });
    const line = sentTo(t.calls).find((text) => text.startsWith("unset ")) ?? "";
    expect(line).toStartWith(`unset ${GITHUB_UNSET}; export DO_NOT_TRACK=1 `);
    expect(line).toContain(" DORI_GITHUB_APP=1; eval ");
    expect(line).not.toContain("GIT_CONFIG");
  });
});

test("in App mode a Windows runner removes the inherited GitHub tokens and sets App mode and the credential helper", async () => {
  await inAppMode(async () => {
    const t = setup(undefined, "win32");
    await t.lanes.start(START);
    const script = decode(typed(t.calls));
    expect(script).toStartWith(GITHUB_UNSET.split(" ").map((name) => `Remove-Item -LiteralPath Env:${name} -ErrorAction SilentlyContinue; `).join("") + "$env:DO_NOT_TRACK='1'; ");
    expect(script).toContain("; $env:DORI_GITHUB_APP='1'; $env:GIT_CONFIG_COUNT='3'; $env:GIT_CONFIG_KEY_0='credential.https://github.com.helper'; $env:GIT_CONFIG_VALUE_0=''; "
      + "$env:GIT_CONFIG_KEY_1='credential.https://github.com.helper'; $env:GIT_CONFIG_VALUE_1='!dori git-credential'; "
      + "$env:GIT_CONFIG_KEY_2='credential.https://github.com.useHttpPath'; $env:GIT_CONFIG_VALUE_2='true'; $env:PSExecutionPolicyPreference='Bypass'; ");
  });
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
  expect(script).toContain(`; $env:DORI_HEAVY_SLOTS='2'; $env:PSExecutionPolicyPreference='Bypass'; Set-Location -LiteralPath '/repo'; & 'omo' '--extension' '${t.bridge}' '--model' 'm1' 'x''y' '`);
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

