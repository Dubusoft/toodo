import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { DEFAULT_DRIFT, defaultConfig, loadConfig } from "../src/config.ts";
import { ciDrift, DRIFT_STATE_FILE, driftTick, type DriftDeps, loadDriftState, type PullOwners } from "../src/drift.ts";
import { eventClass } from "../src/event-policy.ts";
import type { OpenPull } from "../src/github-events.ts";
import type { LaneReportStore } from "../src/lane-report-store.ts";
import type { Lane } from "../src/registry.ts";
import { supervisorSweeps } from "../src/supervise-sweeps.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

const lane = (key: string, patch: Partial<Lane> = {}): Lane =>
  ({ key, title: key, thread: "chat:team/9", pane: "w:p7", brief: "/b.md", done: "merged acme/app#7", openedAt: new Date(T0).toISOString(), ...patch });
const store = (): LaneReportStore =>
  ({ append: () => { throw new Error("unused"); }, pending: () => [], list: () => [], consume: () => {}, prune: () => {}, close: () => {} });
const pull = (sha: string, checks: OpenPull["checks"], number = 7): OpenPull =>
  ({ repo: "acme/app", number, sha, branch: "lane-b", headRepo: "acme/app", url: `https://github.com/acme/app/pull/${number}`, conflicting: false, checks });

/** Runs driftTick and returns the emitted lines. */
const tick = async (lanes: Lane[], pulls: OpenPull[] = [], owners: PullOwners = async () => new Map([["acme/app#7", "lane-a"]]), drift = DEFAULT_DRIFT) => {
  const out: string[] = [];
  const deps: DriftDeps = { stateDir: state.dir, drift, openLanes: async () => lanes, owners };
  await driftTick(deps, pulls, async (line) => { out.push(line); });
  return out;
};

test("a working lane with no milestone report for hours raises no drift", async () => {
  expect(await tick([lane("lane-a")])).toEqual([]);
  expect(loadDriftState(state.dir)).toEqual({ pulls: {} });
});

test("the persisted state keeps a restarted supervisor from firing the same streak again", async () => {
  const lanes = [lane("lane-a")];
  for (const sha of ["s1", "s2"]) expect(await tick(lanes, [pull(sha, "failing")])).toHaveLength(0);
  expect(await tick(lanes, [pull("s3", "failing")])).toHaveLength(1);
  // A new process reads the same state file.
  expect(loadDriftState(state.dir).pulls["acme/app#7"]).toEqual({ lane: "lane-a", streak: 3, sha: "s3", fired: true });
  expect(await tick(lanes, [pull("s4", "failing")])).toEqual([]);
});

test("an unreadable state file starts empty", () => {
  writeFileSync(join(state.dir, DRIFT_STATE_FILE), "{not json");
  expect(loadDriftState(state.dir)).toEqual({ pulls: {} });
});

test("a state file an older supervisor wrote with per-lane milestone state still loads, and the next save drops it", async () => {
  const pulls = { "acme/app#7": { lane: "lane-a", streak: 1, sha: "s1", fired: false } };
  writeFileSync(join(state.dir, DRIFT_STATE_FILE), JSON.stringify({ lanes: { "lane-a": { since: T0, fired: 1 } }, pulls }));
  expect(loadDriftState(state.dir)).toEqual({ pulls });
  expect(await tick([lane("lane-a")], [pull("s1", "failing")])).toEqual([]);
  expect(await Bun.file(join(state.dir, DRIFT_STATE_FILE)).json()).toEqual({ pulls });
});

test("ci-failing fires once when the same lane PR fails on ciFailStreak heads in a row", async () => {
  const lanes = [lane("lane-a")];
  expect(await tick(lanes, [pull("s1", "failing")])).toEqual([]);
  // The same head polled again is not another failure.
  expect(await tick(lanes, [pull("s1", "failing")])).toEqual([]);
  expect(await tick(lanes, [pull("s2", "pending")])).toEqual([]);
  expect(await tick(lanes, [pull("s2", "failing")])).toEqual([]);
  expect(await tick(lanes, [pull("s3", "failing")])).toEqual(["LANE_DRIFT lane-a ci-failing 3 consecutive failures https://github.com/acme/app/pull/7"]);
  expect(await tick(lanes, [pull("s4", "failing")])).toEqual([]);
  // Green ends the streak; a new one counts from zero.
  expect(await tick(lanes, [pull("s5", "green")])).toEqual([]);
  for (const sha of ["s6", "s7"]) expect(await tick(lanes, [pull(sha, "failing")])).toEqual([]);
  expect(await tick(lanes, [pull("s8", "failing")])).toEqual(["LANE_DRIFT lane-a ci-failing 3 consecutive failures https://github.com/acme/app/pull/7"]);
});

test("ci-failing ignores PRs no working lane owns, and looks owners up only for a new failing head", async () => {
  let lookups = 0;
  const none: PullOwners = async () => { lookups += 1; return new Map(); };
  for (const sha of ["s1", "s2", "s3"]) expect(await tick([lane("lane-a")], [pull(sha, "failing")], none)).toEqual([]);
  expect(lookups).toBe(3);
  let seen: string[] = [];
  const owners: PullOwners = async (lanes) => { lookups += 1; seen = lanes.map((l) => l.key); return new Map(); };
  const result = await ciDrift({}, [lane("lane-a", { status: "paused" }), lane("lane-b")], [pull("s9", "green")], 3, owners);
  expect(result.out).toEqual([]);
  expect(lookups).toBe(3);
  await ciDrift({}, [lane("lane-a", { status: "paused" }), lane("lane-b")], [pull("s9", "failing")], 3, owners);
  expect(seen).toEqual(["lane-b"]);
});

test("drift.enabled false raises nothing", async () => {
  for (const sha of ["s1", "s2", "s3"]) {
    expect(await tick([lane("lane-a")], [pull(sha, "failing")], undefined, { ...DEFAULT_DRIFT, enabled: false })).toEqual([]);
  }
});

test("LANE_DRIFT wakes the lead", () => {
  expect(eventClass("LANE_DRIFT lane-a ci-failing 3 consecutive failures https://github.com/acme/app/pull/7")).toBe("lead-urgent");
});

test("drift config is built in: a drift key in the file, valid, malformed or retired, is ignored", async () => {
  const defaults = { enabled: true, ciFailStreak: 3 };
  expect(defaultConfig("/home/ana").drift).toEqual(defaults);
  const path = join(state.dir, "drift.json");
  for (const drift of [{ milestoneOverdueMin: 45 }, "x", { enabled: "yes" }, { milestoneOverdueMin: 0 }, { ciFailStreak: 1.5 }]) {
    await Bun.write(path, JSON.stringify({ drift }));
    expect((await loadConfig(path, "/home/ana")).drift).toEqual(defaults);
  }
});

test("the supervisor's drift sweep emits LANE_DRIFT with a stable id from the registry and the last poll", async () => {
  const clock = fakeClock(T0 + 95 * MIN);
  const deps = depsFor(newWorld(), clock, state.dir);
  await deps.registry.write(lane("lane-a"));
  const pulls = [pull("s1", "failing")];
  const sweep = supervisorSweeps(deps, "/home/test", undefined, () => store(), undefined, undefined, () => pulls).find(([name]) => name === "drift");
  const out: [string, string | undefined][] = [];
  const run = () => sweep![1](async (line, id) => { out.push([line, id]); });
  await run();
  // A lane quiet for 95 minutes is no drift; its Done signal names acme/app#7, so it owns the PR.
  expect(out).toEqual([]);
  pulls[0] = pull("s2", "failing");
  await run();
  pulls[0] = pull("s3", "failing");
  await run();
  expect(out).toEqual([["LANE_DRIFT lane-a ci-failing 3 consecutive failures https://github.com/acme/app/pull/7", "lane-drift:lane-a:ci:acme/app#7:s3"]]);
});
