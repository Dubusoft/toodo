import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ServerUpdateStatus } from "../../../../../src/lib/api.ts";
import { eventClass } from "../src/event-policy.ts";
import type { Ran, Runner } from "../src/run.ts";
import {
  AUTO_UPDATE_HOLD_MS, AUTO_UPDATE_LAST, AUTO_UPDATE_LOG, AUTO_UPDATE_RESULT, AUTO_UPDATE_SCRIPT, AUTO_UPDATE_TASK, AUTO_UPDATE_UNIT, AutoUpdate, type AutoUpdateDeps, noteDevMerge,
  readAutoUpdateState, readServerUpdateStatus, RELEASE_CHECK_MS, RELEASE_UPDATE_INTERVAL_MS, releaseUpdates, writeUpdateResult,
} from "../src/auto-update.ts";

let dir = "";
let calls: string[][] = [];
let unit = "inactive";
let startCode = 0;
let events: [string, string][] = [];
let now = 1_000;
/** The lanes the supervisor reports running, the holds placed on autopilot, the times it was released, and the log lines. */
let runningLanes: string[] = [];
let holds: number[] = [];
let releases = 0;
let logs: string[] = [];

const runner: Runner = async (argv): Promise<Ran> => {
  calls.push([...argv]);
  if (argv[0] === "systemctl") return { code: unit === "active" ? 0 : 3, out: unit, err: "" };
  if (argv[0] === "systemd-run") {
    if (startCode === 0) unit = "active";
    return { code: startCode, out: "", err: startCode ? "Failed to connect to bus" : "" };
  }
  // launchd: a job never bootstrapped is unknown (113); a bootstrapped one runs until finish() and then stays loaded.
  if (argv[0] === "launchctl" && argv[1] === "print" && !argv[2]!.endsWith(`/${AUTO_UPDATE_UNIT}`)) return { code: argv[2]!.startsWith("gui/") && !gui ? 113 : 0, out: "", err: "" };
  if (argv[0] === "launchctl" && argv[1] === "print") return unit === "inactive" && !loaded ? { code: 113, out: "", err: "Could not find service" } : { code: 0, out: `gui/501/${AUTO_UPDATE_UNIT} = {\n\tstate = ${unit === "active" ? "running" : "not running"}\n}`, err: "" };
  if (argv[0] === "launchctl" && argv[1] === "bootout") return { code: loaded ? 0 : 3, out: "", err: "" };
  if (argv[0] === "launchctl" && argv[1] === "bootstrap") {
    loaded = true;
    unit = "active";
    return { code: 0, out: "", err: "" };
  }
  // Windows: the task is registered and run by one PowerShell script; it deletes itself once it ran, so a finished one is not found.
  if (argv[0] === "schtasks.exe" && argv[1] === "/Query") {
    return unit === "active" ? { code: 0, out: `"${AUTO_UPDATE_TASK}","N/A","Running"\r\n`, err: "" } : { code: 1, out: "ERROR: The system cannot find the file specified.", err: "" };
  }
  if (argv[0] === "powershell.exe") {
    if (startCode === 0) unit = "active";
    return { code: startCode, out: startCode ? "schtasks /Run exited with 1: ERROR: Access is denied." : "", err: "" };
  }
  throw new Error(`unexpected ${argv.join(" ")}`);
};
let loaded = false;
/** Whether a GUI session exists (a Mac logged in at its screen); a headless one has only the user domain. */
let gui = true;
const starts = (): string[][] => calls.filter((c) => c[0] === "systemd-run" || c[0] === "powershell.exe" || (c[0] === "launchctl" && c[1] === "bootstrap"));
const emit = async (line: string, id: string): Promise<void> => { events.push([id, line]); };
const auto = (env: Record<string, string> = { PATH: "/usr/bin", HOME: "/home/u" }, more: Partial<AutoUpdateDeps> = {}): AutoUpdate => new AutoUpdate({
  stateDir: dir, run: runner, now: () => now, env, log: (line) => { logs.push(line); }, platform: "linux",
  command: ["/bin/bun", "/dori/src/cli.ts", "update", "--dev"],
  running: async () => [...runningLanes], hold: (until) => { holds.push(until); }, releaseHold: () => { releases++; },
  ...more,
});
/** A release install running `installed`, whose channel's newest GitHub release is `latest`; the checks it made. */
let installed = "";
let latest = "";
let checks = 0;
const release = (platform = "linux"): AutoUpdate => auto({ PATH: "/usr/bin", HOME: "/home/u" }, {
  platform,
  command: ["/bin/bun", "/dori/src/cli.ts", "update"],
  release: {
    installed: async () => installed,
    check: async (current) => {
      checks++;
      return { current, channel: current.includes("-") ? "dev" : "latest", latest, newer: latest !== current, error: null };
    },
  },
});
/** systemd-run's properties that send the unit's output to the log file. */
const logProperties = (): string[] => [
  `--property=StandardOutput=append:${join(dir, AUTO_UPDATE_LOG)}`, `--property=StandardError=append:${join(dir, AUTO_UPDATE_LOG)}`,
];
/** The unit finished: it wrote its result and exited. */
const finish = (code: number, lines: string[]): void => {
  writeUpdateResult(join(dir, AUTO_UPDATE_RESULT), { at: ++now, code, lines });
  unit = "inactive";
};

beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "dori-auto-update-"));
  calls = []; unit = "inactive"; startCode = 0; events = []; now = 1_000; loaded = false; gui = true;
  runningLanes = []; holds = []; releases = 0; logs = [];
  installed = "2.0.1-dev.290"; latest = "2.0.1-dev.290"; checks = 0;
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("an npm install's release check reads npm's dist-tag of its channel, any other install GitHub's releases", async () => {
  const prefix = join(dir, "npm");
  const pkg = join(prefix, "lib", "node_modules", "@dubusoft", "toodo");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@dubusoft/toodo", version: "2.0.1-dev.290" }));
  const seen: string[] = [];
  const npm: Runner = async (argv) => {
    const line = argv.join(" ");
    seen.push(line);
    if (line === "npm prefix -g") return { code: 0, out: `${prefix}\n`, err: "" };
    if (line === "npm view @dubusoft/toodo@dev version") return { code: 0, out: "2.0.1-dev.291\n", err: "" };
    return { code: 1, out: "", err: "" };
  };
  const { check } = releaseUpdates(npm, dir);
  expect(await check("2.0.1-dev.290")).toEqual({ current: "2.0.1-dev.290", channel: "dev", latest: "2.0.1-dev.291", newer: true, error: null });
  // The global package is another version, so the bundle came from install.sh: GitHub's releases (a closed port here).
  const api = process.env.TOODO_RELEASES_API;
  process.env.TOODO_RELEASES_API = "http://127.0.0.1:1";
  try {
    expect((await check("2.0.1-dev.289")).error).toStartWith("cannot reach GitHub releases http://127.0.0.1:1");
  } finally {
    if (api === undefined) delete process.env.TOODO_RELEASES_API; else process.env.TOODO_RELEASES_API = api;
  }
  expect(seen).toEqual(["npm prefix -g", "npm view @dubusoft/toodo@dev version", "npm prefix -g"]);
});

test("the supervisor's GitHub tokens never reach the update unit", async () => {
  noteDevMerge(dir, "Dubusoft/dori-mode#7");
  await auto({ PATH: "/usr/bin", HOME: "/home/u", GH_TOKEN: "gho_secret", GITHUB_TOKEN: "" }).tick(emit);
  expect(starts()).toEqual([[
    "systemd-run", "--user", "--unit", AUTO_UPDATE_UNIT, "--collect", "--quiet", ...logProperties(), "--setenv=PATH=/usr/bin", "--setenv=HOME=/home/u",
    "--", "/bin/bun", "/dori/src/cli.ts", "update", "--dev", "--result", join(dir, AUTO_UPDATE_RESULT),
  ]]);
});

test("a dev merge starts one detached update unit on the next tick; exit 0 is a digest AUTO_UPDATE_DONE", async () => {
  const a = auto();
  await a.tick(emit);
  expect(starts()).toEqual([]);
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  await a.tick(emit);
  expect(starts()).toEqual([[
    "systemd-run", "--user", "--unit", AUTO_UPDATE_UNIT, "--collect", "--quiet", ...logProperties(), "--setenv=PATH=/usr/bin", "--setenv=HOME=/home/u",
    "--", "/bin/bun", "/dori/src/cli.ts", "update", "--dev", "--result", join(dir, AUTO_UPDATE_RESULT),
  ]]);
  // Still running: nothing is started again or reported.
  await a.tick(emit);
  expect(starts()).toHaveLength(1);
  expect(events).toEqual([]);
  finish(0, ["UPDATED dev 1111111..2222222 supervisor=active", "UPDATE_SUMMARY changed: checkout 1111111..2222222, supervisor restarted; failed: none"]);
  // A restarted supervisor (a new instance) reports the result.
  await auto().tick(emit);
  expect(events.map(([, l]) => l)).toEqual(["AUTO_UPDATE_DONE after Dubusoft/dori-mode#5: UPDATED dev 1111111..2222222 supervisor=active; UPDATE_SUMMARY changed: checkout 1111111..2222222, supervisor restarted; failed: none"]);
  expect(eventClass(events[0]![1])).toBe("lead-digest");
  expect(existsSync(join(dir, AUTO_UPDATE_RESULT))).toBe(false);
  expect(readAutoUpdateState(dir)).toEqual({ pending: [] });
  await auto().tick(emit);
  expect(events).toHaveLength(1);
  expect(starts()).toHaveLength(1);
});

test("a pending merge waits while a lane runs, holding autopilot and logging the wait once", async () => {
  const a = auto();
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  runningLanes = ["lane-a", "lane-b"];
  await a.tick(emit);
  await a.tick(emit);
  expect(starts()).toEqual([]);
  expect(holds).toEqual([now + AUTO_UPDATE_HOLD_MS, now + AUTO_UPDATE_HOLD_MS]);
  expect(logs.filter((l) => l.startsWith("AUTO_UPDATE_WAITING"))).toEqual(["AUTO_UPDATE_WAITING lanes running: lane-a,lane-b"]);
  expect(readAutoUpdateState(dir)).toEqual({ pending: ["Dubusoft/dori-mode#5"] });
  runningLanes = ["lane-a"];
  await a.tick(emit);
  expect(logs.filter((l) => l.startsWith("AUTO_UPDATE_WAITING")).at(-1)).toBe("AUTO_UPDATE_WAITING lanes running: lane-a");
});

test("once the lanes finish one unit starts, the hold stays through the run, and reporting its result releases it", async () => {
  const a = auto();
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  runningLanes = ["lane-a"];
  await a.tick(emit);
  expect(starts()).toEqual([]);
  runningLanes = [];
  await a.tick(emit);
  await a.tick(emit);
  expect(starts()).toHaveLength(1);
  expect(holds).toHaveLength(1);
  expect(releases).toBe(0);
  finish(0, ["UP_TO_DATE dev 2222222"]);
  await a.tick(emit);
  expect(events).toHaveLength(1);
  expect(releases).toBe(1);
});

test("a manual start runs even while lanes run, with no hold", async () => {
  runningLanes = ["lane-a"];
  expect(await auto().startManual()).toBe("started");
  expect(starts()).toHaveLength(1);
  expect(holds).toEqual([]);
  expect(releases).toBe(0);
});

test("a failed start releases the hold", async () => {
  const a = auto();
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  runningLanes = ["lane-a"];
  await a.tick(emit);
  runningLanes = [];
  startCode = 1;
  await a.tick(emit);
  expect(releases).toBe(1);
});

test("a failed update wakes the lead with its stop line", async () => {
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  await auto().tick(emit);
  finish(1, ["UPDATE_STASH_CONFLICT local changes did not reapply on dev; the stash is kept as abc; resolve in /dori; supervisor not restarted"]);
  await auto().tick(emit);
  expect(events).toHaveLength(1);
  expect(events[0]![1]).toStartWith("AUTO_UPDATE_FAILED exit 1 after Dubusoft/dori-mode#5: UPDATE_STASH_CONFLICT local changes did not reapply");
  expect(eventClass(events[0]![1])).toBe("lead-urgent");
});

test("a failed update also reaches the owner's alert with the lead's line; a finished one does not", async () => {
  const alerts: string[] = [];
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  await auto(undefined, { alert: (line) => { alerts.push(line); } }).tick(emit);
  finish(2, ["UPDATE_SUMMARY changed: supervisor restarted; failed: runner windows-pc upgrade"]);
  await auto(undefined, { alert: (line) => { alerts.push(line); } }).tick(emit);
  expect(alerts).toEqual([events[0]![1]]);
  expect(alerts[0]).toContain("failed: runner windows-pc upgrade");
  noteDevMerge(dir, "Dubusoft/dori-mode#6");
  await auto(undefined, { alert: (line) => { alerts.push(line); } }).tick(emit);
  finish(0, ["UPDATE_SUMMARY changed: supervisor restarted; failed: none"]);
  await auto(undefined, { alert: (line) => { alerts.push(line); } }).tick(emit);
  expect(events.at(-1)![1]).toStartWith("AUTO_UPDATE_DONE");
  expect(alerts).toHaveLength(1);
});

test("an update a step degraded (exit 2) wakes the lead with its summary", async () => {
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  await auto().tick(emit);
  finish(2, ["UPDATED dev 1111111..2222222 supervisor=active", "UPDATE_SUMMARY changed: supervisor restarted; failed: runners exit 1"]);
  await auto().tick(emit);
  expect(events[0]![1]).toStartWith("AUTO_UPDATE_FAILED exit 2 after Dubusoft/dori-mode#5: UPDATE_SUMMARY changed: supervisor restarted; failed: runners exit 1");
  expect(eventClass(events[0]![1])).toBe("lead-urgent");
});

test("merges noted before a tick run once together", async () => {
  const a = auto();
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  noteDevMerge(dir, "Dubusoft/dori-mode#6");
  noteDevMerge(dir, "Dubusoft/dori-mode#6");
  await a.tick(emit);
  await a.tick(emit);
  expect(starts()).toHaveLength(1);
  finish(0, ["UP_TO_DATE dev 2222222", "UPDATE_SUMMARY changed: none; failed: none"]);
  await a.tick(emit);
  expect(events.map(([, l]) => l)).toEqual(["AUTO_UPDATE_DONE after Dubusoft/dori-mode#5, Dubusoft/dori-mode#6: UP_TO_DATE dev 2222222; UPDATE_SUMMARY changed: none; failed: none"]);
  expect(starts()).toHaveLength(1);
});

test("a merge noted while the update runs gets its own run after it", async () => {
  const a = auto();
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  await a.tick(emit);
  noteDevMerge(dir, "Dubusoft/dori-mode#6");
  await a.tick(emit);
  expect(starts()).toHaveLength(1);
  finish(0, ["UP_TO_DATE dev 2222222"]);
  await a.tick(emit);
  expect(events.map(([, l]) => l)).toEqual(["AUTO_UPDATE_DONE after Dubusoft/dori-mode#5: UP_TO_DATE dev 2222222"]);
  expect(starts()).toHaveLength(2);
  expect(readAutoUpdateState(dir).running?.merges).toEqual(["Dubusoft/dori-mode#6"]);
});

test("a unit that ended without a result, or could not start, wakes the lead", async () => {
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  await auto().tick(emit);
  unit = "failed";
  await auto().tick(emit);
  expect(events.map(([, l]) => l)).toEqual([`AUTO_UPDATE_FAILED after Dubusoft/dori-mode#5: unit ${AUTO_UPDATE_UNIT} ended without a result; log: ${join(dir, AUTO_UPDATE_LOG)}; run dori update --dev by hand`]);
  expect(eventClass(events[0]![1])).toBe("lead-urgent");
  startCode = 1;
  noteDevMerge(dir, "Dubusoft/dori-mode#6");
  await auto().tick(emit);
  expect(events[1]![1]).toBe("AUTO_UPDATE_FAILED after Dubusoft/dori-mode#6: systemd-run exit 1: Failed to connect to bus; run dori update --dev by hand");
  expect(readAutoUpdateState(dir)).toEqual({ pending: [] });
});

test("a corrupt result is moved aside and its run ends as AUTO_UPDATE_FAILED instead of failing every tick", async () => {
  const errors: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  try {
    noteDevMerge(dir, "Dubusoft/dori-mode#5");
    await auto().tick(emit);
    writeFileSync(join(dir, AUTO_UPDATE_RESULT), '{"at":');
    unit = "failed";
    await auto().tick(emit);
    await auto().tick(emit);
    expect(events.map(([, l]) => l)).toEqual([`AUTO_UPDATE_FAILED after Dubusoft/dori-mode#5: unit ${AUTO_UPDATE_UNIT} ended without a result; log: ${join(dir, AUTO_UPDATE_LOG)}; run dori update --dev by hand`]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toStartWith(`AUTO_UPDATE_RESULT_CORRUPT moved ${join(dir, AUTO_UPDATE_RESULT)} to `);
    expect(existsSync(join(dir, AUTO_UPDATE_RESULT))).toBe(false);
  } finally { spy.mockRestore(); }
});

test("a state file left by an older supervisor with lanes recorded as blockers still starts the pending update", async () => {
  writeFileSync(join(dir, "auto-update.json"), JSON.stringify({ pending: ["Dubusoft/dori-mode#5"], blocked: { "lane-a": { since: 1, escalated: true } } }));
  await auto().tick(emit);
  expect(starts()).toHaveLength(1);
  expect(readAutoUpdateState(dir)).toEqual({ pending: [], running: { at: 1_000, merges: ["Dubusoft/dori-mode#5"], trigger: "auto" } });
});

test("a release install starts dori update --dev once the dev channel has a newer release, and tries each version once", async () => {
  const a = release();
  await a.tick(emit);
  expect(starts()).toEqual([]);
  latest = "2.0.1-dev.292";
  // Checked at most once per RELEASE_CHECK_MS.
  await a.tick(emit);
  expect(checks).toBe(1);
  now += RELEASE_CHECK_MS;
  await a.tick(emit);
  expect(starts()).toEqual([[
    "systemd-run", "--user", "--unit", AUTO_UPDATE_UNIT, "--collect", "--quiet", ...logProperties(), "--setenv=PATH=/usr/bin", "--setenv=HOME=/home/u",
    "--", "/bin/bun", "/dori/src/cli.ts", "update", "--dev", "--result", join(dir, AUTO_UPDATE_RESULT),
  ]]);
  finish(1, ["UPDATE_FAILED npm install -g @dubusoft/toodo@2.0.1-dev.292 exited 243: npm error code EACCES"]);
  await release().tick(emit);
  expect(events.map(([, l]) => l)).toEqual([
    `AUTO_UPDATE_FAILED exit 1 after @dubusoft/toodo@2.0.1-dev.292: UPDATE_FAILED npm install -g @dubusoft/toodo@2.0.1-dev.292 exited 243: npm error code EACCES; log: ${join(dir, AUTO_UPDATE_LOG)}; run toodo update by hand once fixed`,
  ]);
  expect(eventClass(events[0]![1])).toBe("lead-urgent");
  // The version that failed is not tried again; the next one is.
  now += RELEASE_CHECK_MS;
  await release().tick(emit);
  expect(starts()).toHaveLength(1);
  latest = "2.0.1-dev.293";
  now += RELEASE_UPDATE_INTERVAL_MS;
  const second = now;
  await release().tick(emit);
  expect(starts()).toHaveLength(2);
  finish(0, ["UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.293", "UPDATE_SUMMARY changed: release v2.0.1-dev.290..v2.0.1-dev.293; failed: none"]);
  installed = "2.0.1-dev.293";
  await release().tick(emit);
  expect(events[1]![1]).toBe("AUTO_UPDATE_DONE after @dubusoft/toodo@2.0.1-dev.293: UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.293; UPDATE_SUMMARY changed: release v2.0.1-dev.290..v2.0.1-dev.293; failed: none");
  expect(eventClass(events[1]![1])).toBe("lead-digest");
  expect(readAutoUpdateState(dir)).toEqual({ pending: [], tried: "2.0.1-dev.293", lastRelease: second });
});

test("versions published within RELEASE_UPDATE_INTERVAL_MS of the last release update wait and then install as one update", async () => {
  latest = "2.0.1-dev.291";
  await release().tick(emit);
  expect(starts()).toHaveLength(1);
  finish(0, ["UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.291"]);
  installed = "2.0.1-dev.291";
  for (const version of ["2.0.1-dev.292", "2.0.1-dev.293", "2.0.1-dev.294"]) {
    latest = version;
    now += RELEASE_CHECK_MS;
    await release().tick(emit);
  }
  expect(starts()).toHaveLength(1);
  now = 1_000 + RELEASE_UPDATE_INTERVAL_MS;
  await release().tick(emit);
  expect(starts()).toHaveLength(2);
  expect(readAutoUpdateState(dir).running?.merges).toEqual(["@dubusoft/toodo@2.0.1-dev.292", "@dubusoft/toodo@2.0.1-dev.293", "@dubusoft/toodo@2.0.1-dev.294"]);
});

test("a stable release follows the latest channel: its update runs without --dev", async () => {
  installed = "2.0.1";
  latest = "2.0.2";
  await release().tick(emit);
  expect(starts()[0]!.slice(-4)).toEqual(["/dori/src/cli.ts", "update", "--result", join(dir, AUTO_UPDATE_RESULT)]);
});

test("on macOS the update runs as a one-shot launchd job outside the supervisor's agent", async () => {
  latest = "2.0.1-dev.292";
  await release("darwin").tick(emit);
  const uid = process.getuid?.() ?? 0;
  const plist = join(dir, `${AUTO_UPDATE_UNIT}.plist`);
  expect(calls.filter((c) => c[0] === "launchctl" && c[1] !== "print")).toEqual([
    ["launchctl", "bootout", `gui/${uid}/${AUTO_UPDATE_UNIT}`],
    ["launchctl", "bootstrap", `gui/${uid}`, plist],
  ]);
  const text = readFileSync(plist, "utf8");
  expect(text).toContain(`<key>ProgramArguments</key><array><string>/bin/bun</string><string>/dori/src/cli.ts</string><string>update</string><string>--dev</string><string>--result</string><string>${join(dir, AUTO_UPDATE_RESULT)}</string></array>`);
  expect(text).toContain("<key>RunAtLoad</key><true/>");
  expect(text).not.toContain("KeepAlive");
  // Still running: nothing is started again.
  await release("darwin").tick(emit);
  expect(starts()).toHaveLength(1);
  finish(0, ["UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.292"]);
  await release("darwin").tick(emit);
  expect(events.map(([, l]) => l)).toEqual(["AUTO_UPDATE_DONE after @dubusoft/toodo@2.0.1-dev.292: UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.292"]);
});

test("on a Mac with no GUI session the job goes to the user domain", async () => {
  gui = false;
  latest = "2.0.1-dev.292";
  await release("darwin").tick(emit);
  const uid = process.getuid?.() ?? 0;
  expect(starts()).toEqual([["launchctl", "bootstrap", `user/${uid}`, join(dir, `${AUTO_UPDATE_UNIT}.plist`)]]);
});

test("on Windows the update runs as a one-shot task beside the logon task, which deletes itself once it ran", async () => {
  latest = "2.0.1-dev.292";
  await release("win32").tick(emit);
  expect(starts()).toHaveLength(1);
  const register = Buffer.from(starts()[0]!.at(-1)!, "base64").toString("utf16le");
  expect(register).toContain(`schtasks.exe /Create /TN '${AUTO_UPDATE_TASK}' /XML $File /F`);
  expect(register).toContain(`schtasks.exe /Run /TN '${AUTO_UPDATE_TASK}'`);
  const script = readFileSync(join(dir, AUTO_UPDATE_SCRIPT), "utf8").split("\r\n");
  expect(script).toContain("$env:PATH = '/usr/bin'");
  expect(script).toContain(`$Line = '"/bin/bun" "/dori/src/cli.ts" "update" "--dev" "--result" "${join(dir, AUTO_UPDATE_RESULT)}" >> "${join(dir, AUTO_UPDATE_LOG)}" 2>&1'`);
  expect(script.filter(Boolean).at(-1)).toBe(`& schtasks.exe /Delete /TN '${AUTO_UPDATE_TASK}' /F 2>&1 | Out-Null`);
  // Still running: nothing is started again.
  await release("win32").tick(emit);
  expect(starts()).toHaveLength(1);
  finish(0, ["UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.292"]);
  await release("win32").tick(emit);
  expect(events.map(([, l]) => l)).toEqual(["AUTO_UPDATE_DONE after @dubusoft/toodo@2.0.1-dev.292: UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.292"]);
});

test("on Windows a task that could not start, or ended without a result, wakes the lead", async () => {
  latest = "2.0.1-dev.292";
  startCode = 1;
  await release("win32").tick(emit);
  expect(events.map(([, l]) => l)).toEqual(["AUTO_UPDATE_FAILED after @dubusoft/toodo@2.0.1-dev.292: schtasks exit 1: schtasks /Run exited with 1: ERROR: Access is denied.; run toodo update by hand"]);
  startCode = 0;
  latest = "2.0.1-dev.293";
  now += RELEASE_CHECK_MS;
  await release("win32").tick(emit);
  unit = "inactive";
  await release("win32").tick(emit);
  expect(events.at(-1)![1]).toBe(`AUTO_UPDATE_FAILED after @dubusoft/toodo@2.0.1-dev.293: task ${AUTO_UPDATE_TASK} ended without a result; log: ${join(dir, AUTO_UPDATE_LOG)}; run toodo update by hand`);
});

test("on macOS a job that ended without a result points at its log file", async () => {
  latest = "2.0.1-dev.292";
  await release("darwin").tick(emit);
  unit = "inactive";
  await release("darwin").tick(emit);
  expect(events.map(([, l]) => l)).toEqual([`AUTO_UPDATE_FAILED after @dubusoft/toodo@2.0.1-dev.292: unit ${AUTO_UPDATE_UNIT} ended without a result; log: ${join(dir, AUTO_UPDATE_LOG)}; run toodo update by hand`]);
});

test("a manual start runs the automatic update's command now, and a second one while it runs starts nothing", async () => {
  writeFileSync(join(dir, AUTO_UPDATE_LOG), "the previous run's output\n");
  expect(await auto().startManual()).toBe("started");
  expect(starts()).toEqual([[
    "systemd-run", "--user", "--unit", AUTO_UPDATE_UNIT, "--collect", "--quiet", ...logProperties(), "--setenv=PATH=/usr/bin", "--setenv=HOME=/home/u",
    "--", "/bin/bun", "/dori/src/cli.ts", "update", "--dev", "--result", join(dir, AUTO_UPDATE_RESULT),
  ]]);
  expect(readFileSync(join(dir, AUTO_UPDATE_LOG), "utf8")).toBe("");
  expect(readAutoUpdateState(dir)).toEqual({ pending: [], running: { at: 1_000, merges: [], trigger: "manual" } });
  expect(await auto().startManual()).toBe("running");
  // A unit that runs without a record (started just before a crash) is not started again either.
  writeFileSync(join(dir, "auto-update.json"), JSON.stringify({ pending: [] }));
  expect(await auto().startManual()).toBe("running");
  expect(starts()).toHaveLength(1);
});

test("a manual start and the sweep's pass never start two runs at once", async () => {
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  const a = auto();
  const [, outcome] = await Promise.all([a.tick(emit), a.startManual()]);
  expect(outcome).toBe("running");
  expect(starts()).toHaveLength(1);
});

test("the update's status is read from the state dir, so a restarted supervisor serves the same", async () => {
  expect(readServerUpdateStatus(dir)).toEqual({ supported: true, state: "idle", trigger: null, startedAt: null, endedAt: null, exitCode: null, log: "" });
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  expect(await auto().startManual()).toBe("started");
  // The manual run covers the pending merge, so the sweep starts no second run after it.
  expect(readAutoUpdateState(dir).running).toEqual({ at: 1_000, merges: ["Dubusoft/dori-mode#5"], trigger: "manual" });
  writeFileSync(join(dir, AUTO_UPDATE_LOG), `${"x".repeat(40_000)}UPDATED dev 1111111..2222222\n`);
  const running = readServerUpdateStatus(dir);
  expect(running).toMatchObject({ supported: true, state: "running", trigger: "manual", startedAt: 1_000, endedAt: null, exitCode: null });
  expect(running.log).toHaveLength(32_000);
  expect(running.log).toEndWith("UPDATED dev 1111111..2222222\n");
  // Finished but not yet reported: the result is the run's end.
  finish(0, ["UPDATED dev 1111111..2222222", "UPDATE_SUMMARY changed: checkout 1111111..2222222; failed: none"]);
  const ended: ServerUpdateStatus = { supported: true, state: "succeeded", trigger: "manual", startedAt: 1_000, endedAt: 1_001, exitCode: 0, log: "UPDATED dev 1111111..2222222\nUPDATE_SUMMARY changed: checkout 1111111..2222222; failed: none" };
  expect(readServerUpdateStatus(dir)).toEqual(ended);
  // The restarted supervisor reports it to the lead and keeps it.
  await auto().tick(emit);
  expect(events.map(([, l]) => l)).toEqual(["AUTO_UPDATE_DONE after a manual start from the app covering Dubusoft/dori-mode#5: UPDATED dev 1111111..2222222; UPDATE_SUMMARY changed: checkout 1111111..2222222; failed: none"]);
  expect(existsSync(join(dir, AUTO_UPDATE_RESULT))).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, AUTO_UPDATE_LAST), "utf8"))).toMatchObject({ at: 1_001, code: 0, startedAt: 1_000, trigger: "manual" });
  expect(readServerUpdateStatus(dir)).toEqual(ended);
  expect(starts()).toHaveLength(1);
});

test("a run that ended without a result is kept as failed with exit -1", async () => {
  noteDevMerge(dir, "Dubusoft/dori-mode#5");
  await auto().tick(emit);
  unit = "failed";
  now = 5_000;
  await auto().tick(emit);
  expect(readServerUpdateStatus(dir)).toEqual({
    supported: true, state: "failed", trigger: "auto", startedAt: 1_000, endedAt: 5_000, exitCode: -1, log: "ended without a result",
  });
});

test("a release's manual start follows the installed version's channel and waits for no newer release", async () => {
  expect(await release().startManual()).toBe("started");
  expect(starts()[0]!.slice(-5)).toEqual(["/dori/src/cli.ts", "update", "--dev", "--result", join(dir, AUTO_UPDATE_RESULT)]);
  expect(checks).toBe(0);
  finish(0, ["UP_TO_DATE release v2.0.1-dev.290"]);
  await release().tick(emit);
  installed = "2.0.1";
  expect(await release().startManual()).toBe("started");
  expect(starts()[1]!.slice(-4)).toEqual(["/dori/src/cli.ts", "update", "--result", join(dir, AUTO_UPDATE_RESULT)]);
});

test("a manual start the launcher refuses ends at once as a failed run", async () => {
  startCode = 1;
  expect(await auto().startManual()).toBe("started");
  expect(readAutoUpdateState(dir).running).toBeUndefined();
  expect(readServerUpdateStatus(dir)).toMatchObject({ state: "failed", trigger: "manual", exitCode: 1, log: "systemd-run exit 1: Failed to connect to bus" });
});
