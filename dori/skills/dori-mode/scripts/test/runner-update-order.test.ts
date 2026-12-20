import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inFlightStarts } from "../src/runner/hub.ts";
import { checkRunnerPolicies, LANE_START_IN_FLIGHT_MS, staleRunnerLabels, upgradeRunners, waitForStarts } from "../src/runner/upgrade.ts";
import { updateInstall } from "../src/update.ts";
import type { Ran, Runner } from "../src/run.ts";

/** No autopilot hold and no lane.start in flight. */
const quiet = { hold: async () => {}, drain: async () => {}, release: () => {} };

test("when the second runner's install fails the third is still upgraded and RUNNER_UPGRADE_FAILED is logged once", async () => {
  const installed: string[] = [];
  const log: string[] = [];
  const result = await upgradeRunners({
    ...quiet,
    labels: ["worker-a", "worker-b", "worker-c"],
    install: async (label) => { installed.push(label); return label === "worker-b" ? { ok: false, detail: "RUNNER_INSTALL_UNREACHABLE ssh failed" } : { ok: true, version: "abc123" }; },
    confirm: async () => true,
    log: (line) => { log.push(line); },
  });
  expect(installed).toEqual(["worker-a", "worker-b", "worker-c"]);
  expect(result).toEqual({ upgraded: 2, failed: ["worker-b"] });
  expect(log.filter((l) => l.startsWith("RUNNER_UPGRADE_FAILED"))).toEqual(["RUNNER_UPGRADE_FAILED runner=worker-b RUNNER_INSTALL_UNREACHABLE ssh failed"]);
  expect(log).toContain("RUNNER_UPGRADED runner=worker-c version=abc123");
});

test("a runner that never says hello with a higher gen fails alone and the rollout goes on", async () => {
  const installed: string[] = [];
  const log: string[] = [];
  await upgradeRunners({
    ...quiet,
    labels: ["worker-a", "worker-b"], install: async (label) => { installed.push(label); return { ok: true }; },
    confirm: async (label) => label !== "worker-a", log: (line) => { log.push(line); },
  });
  expect(installed).toEqual(["worker-a", "worker-b"]);
  expect(log).toEqual(["RUNNER_UPGRADE_FAILED runner=worker-a no hello with a higher gen after the install", "RUNNER_UPGRADED runner=worker-b"]);
});

test("each runner is held then drained before its install, and the hold is released once after the last runner", async () => {
  const order: string[] = [];
  const result = await upgradeRunners({
    labels: ["worker-a", "worker-b"],
    hold: async (label) => { order.push(`hold ${label}`); },
    drain: async (label) => { order.push(`drain ${label}`); },
    release: () => { order.push("release"); },
    install: async (label) => { order.push(`install ${label}`); return { ok: true }; },
    confirm: async (label) => { order.push(`confirm ${label}`); return true; },
    log: () => {},
  });
  expect(result).toEqual({ upgraded: 2, failed: [] });
  expect(order).toEqual([
    "hold worker-a", "drain worker-a", "install worker-a", "confirm worker-a",
    "hold worker-b", "drain worker-b", "install worker-b", "confirm worker-b",
    "release",
  ]);
});

test("a drain that throws fails only its runner, the next runner still upgrades, and the hold is released once", async () => {
  const installed: string[] = [];
  const log: string[] = [];
  let released = 0;
  const result = await upgradeRunners({
    labels: ["worker-a", "worker-b"],
    hold: async () => {},
    drain: async (label) => { if (label === "worker-a") throw new Error("runners.sqlite\nunreadable"); },
    release: () => { released += 1; },
    install: async (label) => { installed.push(label); return { ok: true }; },
    confirm: async () => true,
    log: (line) => { log.push(line); },
  });
  expect(installed).toEqual(["worker-b"]);
  expect(result).toEqual({ upgraded: 1, failed: ["worker-a"] });
  expect(log).toEqual(["RUNNER_UPGRADE_FAILED runner=worker-a runners.sqlite unreadable", "RUNNER_UPGRADED runner=worker-b"]);
  expect(released).toBe(1);
});

test("an empty rollout still releases the hold once", async () => {
  let released = 0;
  await upgradeRunners({ ...quiet, labels: [], release: () => { released += 1; }, install: async () => ({ ok: true }), confirm: async () => true, log: () => {} });
  expect(released).toBe(1);
});

test("waitForStarts sleeps while a lane.start is in flight, logs the wait once, and returns once none is", async () => {
  let now = 1_000_000;
  const sinces: number[] = [];
  const sleeps: number[] = [];
  const log: string[] = [];
  const answers = [["ap-1", "ap-2"], ["ap-2"], []];
  await waitForStarts("worker-a", {
    pending: (since) => { sinces.push(since); return answers.shift()!; },
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    log: (line) => { log.push(line); },
  });
  expect(sinces).toEqual([1_000_000 - LANE_START_IN_FLIGHT_MS, 1_002_000 - LANE_START_IN_FLIGHT_MS, 1_004_000 - LANE_START_IN_FLIGHT_MS]);
  expect(sleeps).toEqual([2_000, 2_000]);
  expect(log).toEqual(["RUNNER_UPGRADE_WAITING runner=worker-a lane.start in flight: ap-1,ap-2"]);
});

test("inFlightStarts reads only the lane.start rows of that runner at or after since, and [] without a database", () => {
  const dir = mkdtempSync(join(tmpdir(), "in-flight-starts-"));
  try {
    expect(inFlightStarts(dir, "worker-a", 0)).toEqual([]);
    const db = new Database(join(dir, "runners.sqlite"));
    db.run(`CREATE TABLE runner_attempts (
      cmdId TEXT PRIMARY KEY, label TEXT NOT NULL, type TEXT NOT NULL, key TEXT, body TEXT NOT NULL, epoch INTEGER NOT NULL, at INTEGER NOT NULL
    )`);
    const insert = db.query("INSERT INTO runner_attempts (cmdId, label, type, key, body, epoch, at) VALUES (?, ?, ?, ?, '{}', 1, ?)");
    insert.run("c-old", "worker-a", "lane.start", "ap-old", 90);
    insert.run("c-late", "worker-a", "lane.start", "ap-late", 300);
    insert.run("c-edge", "worker-a", "lane.start", null, 100);
    insert.run("c-close", "worker-a", "lane.close", "ap-close", 200);
    insert.run("c-other", "worker-b", "lane.start", "ap-other", 200);
    db.close();
    expect(inFlightStarts(dir, "worker-a", 100)).toEqual(["c-edge", "ap-late"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the rollout skips the local runner and workers already on the wanted version", () => {
  const rows = [{ label: "local", version: "old" }, { label: "worker-a", version: "new" }, { label: "worker-b", version: "old" }, { label: "worker-c" }];
  expect(staleRunnerLabels(rows, "local", "new")).toEqual(["worker-b", "worker-c"]);
  expect(staleRunnerLabels(rows, "local", undefined)).toEqual(["worker-a", "worker-b", "worker-c"]);
});

test("the policy pass checks every runner, reports a missing config and goes on after a failed check", async () => {
  const checked: string[] = [];
  const log: string[] = [];
  const codes: Record<string, number> = { local: 0, "worker-a": 2, "worker-c": 0 };
  const result = await checkRunnerPolicies({
    labels: ["local", "worker-a", "worker-b", "worker-c"],
    check: async (label) => { checked.push(label); if (label === "worker-b") throw new Error("RUNNER_SETUP_REMOTE_FAILED worker-b: ssh\nrefused"); return codes[label]!; },
    log: (line) => { log.push(line); },
  });
  expect(checked).toEqual(["local", "worker-a", "worker-b", "worker-c"]);
  expect(result).toEqual({ missing: ["worker-a"], failed: ["worker-b"] });
  expect(log).toEqual([
    "RUNNER_POLICY_MISSING runner=worker-a; run: dori runner setup --machine worker-a",
    "RUNNER_POLICY_CHECK_FAILED runner=worker-b RUNNER_SETUP_REMOTE_FAILED worker-b: ssh refused",
    "RUNNER_POLICY_CHECKED runners=4 missing=worker-a failed=worker-b",
  ]);
});

test("an up-to-date dori update still runs the runner rollout, without restarting the supervisor", async () => {
  const order: string[] = [];
  const run: Runner = async (argv) => {
    const a = argv.join(" ");
    if (a.startsWith("git rev-parse --show-toplevel")) return { code: 0, out: "/repo", err: "" };
    if (a === "git rev-parse HEAD") return { code: 0, out: "same", err: "" };
    if (a === "git branch --show-current") return { code: 0, out: "dev", err: "" };
    if (argv[0] === "systemctl") order.push(a);
    return { code: 0, out: "", err: "" };
  };
  const log: string[] = [];
  const code = await updateInstall(
    { run, sleep: async () => {}, log: (l) => { log.push(l); }, upgradeRunners: async () => { order.push("runners"); return { code: 0, output: "" }; } },
    { packageDir: "/repo/skills/dori-mode/scripts", branch: "dev", force: false },
  );
  expect(code).toBe(0);
  expect(log).toEqual(["UP_TO_DATE dev same", "UPDATE_SUMMARY changed: none; failed: none"]);
  expect(order).toEqual(["runners"]);
});

test("dori update restarts the supervisor before it upgrades any runner", async () => {
  const order: string[] = [];
  const git = (args: readonly string[]): Ran => {
    const a = args.join(" ");
    if (a.startsWith("rev-parse --show-toplevel")) return { code: 0, out: "/repo", err: "" };
    if (a === "rev-parse HEAD") return { code: 0, out: order.includes("merge") ? "new" : "old", err: "" };
    if (a === "branch --show-current") return { code: 0, out: "dev", err: "" };
    if (a === "diff --name-only old new -- /repo") return { code: 0, out: "skills/dori-mode/scripts/src/cli.ts", err: "" };
    return { code: 0, out: "", err: "" };
  };
  const run: Runner = async (argv) => {
    if (argv[0] === "git") { if (argv[1] === "merge") order.push("merge"); return git(argv.slice(1)); }
    if (argv.join(" ") === "systemctl --user restart dori-supervisor.service") { order.push("supervisor-restart"); return { code: 0, out: "", err: "" }; }
    if (argv.join(" ") === "systemctl --user is-active dori-supervisor.service") return { code: 0, out: "active", err: "" };
    return { code: 0, out: "", err: "" };
  };
  const code = await updateInstall(
    { run, sleep: async () => {}, log: () => {}, upgradeRunners: async () => { order.push("runners"); return { code: 0, output: "" }; } },
    { packageDir: "/repo/skills/dori-mode/scripts", branch: "dev", force: false },
  );
  expect(code).toBe(0);
  expect(order).toEqual(["merge", "supervisor-restart", "runners"]);
});
