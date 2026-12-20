import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { replaceFileDurable } from "./durable-write.ts";
import type { DriftConfig } from "./config.ts";
import type { Emit } from "./done-flow.ts";
import { githubTargets, type OpenPull, sameRepoHead } from "./github-events.ts";
import { type Lane, statusOf } from "./registry.ts";
import type { LaneOps } from "./lane-ops.ts";

/**
 * Lane drift (urgent LANE_DRIFT): a machine-detectable deviation of a working lane, raised by the supervisor itself. The
 * lead has no periodic obligation; it hears only when a lane drifts.
 * - ci-failing: the lane's PR failed its checks on `ciFailStreak` head SHAs in a row (no green between), once per streak.
 *   Read from the GitHub poll the supervisor already runs (GitHubEvents.openPulls); no extra GitHub call.
 * A lane that is merely quiet is not drift: the owner watches lane conversations live, so no milestone deadline is kept.
 */
/** Per PR (`repo#n`, repo lowercased): failing head SHAs in a row, the last one counted, and whether this streak alerted. */
type CiState = { readonly lane: string; readonly streak: number; readonly sha: string; readonly fired: boolean };
export type DriftState = { readonly pulls: Readonly<Record<string, CiState>> };

export const DRIFT_STATE_FILE = "drift-state.json";
const EMPTY: DriftState = { pulls: {} };

/**
 * The saved drift state; a missing or unreadable file starts empty. A file an older supervisor wrote may also hold the
 * retired per-lane milestone state (`lanes`); it is not read, and the next save drops it.
 */
export const loadDriftState = (stateDir: string): DriftState => {
  const path = join(stateDir, DRIFT_STATE_FILE);
  if (!existsSync(path)) return EMPTY;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DriftState>;
    return { pulls: raw.pulls ?? {} };
  } catch (e) {
    console.error(`DRIFT_STATE_UNREADABLE ${path}: ${e instanceof Error ? e.message : String(e)}; starting empty`);
    return EMPTY;
  }
};

export const saveDriftState = (stateDir: string, state: DriftState): void => {
  const path = join(stateDir, DRIFT_STATE_FILE);
  replaceFileDurable(path, JSON.stringify(state), 0o600, `${path}.${process.pid}.tmp`);
};

type Out = { readonly id: string; readonly line: string };

/** PR key -> owning lane key, for the given open pulls. */
export type PullOwners = (lanes: readonly Lane[], pulls: readonly OpenPull[]) => Promise<Map<string, string>>;

const pullKey = (pull: Pick<OpenPull, "repo" | "number">): string => `${pull.repo.toLowerCase()}#${pull.number}`;

/** The same ownership rule as CI follow-up: oldest open lane whose Done signal or local worktree branch names the same-repo PR. */
export const pullOwners = (ops: Pick<LaneOps, "inspect">): PullOwners => async (lanes, pulls) => {
  const owner = new Map<string, string>();
  const sorted = [...lanes].sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.key.localeCompare(b.key));
  const targetsByLane = await Promise.all(sorted.map(async (lane) => await githubTargets([lane], ops)));
  for (const [index, lane] of sorted.entries()) {
    for (const [repo, targets] of targetsByLane[index]!) {
      for (const pull of pulls) {
        if (pull.repo.toLowerCase() !== repo || !sameRepoHead(pull) || !(targets.numbers.has(pull.number) || targets.branches.has(pull.branch))) continue;
        if (!owner.has(pullKey(pull))) owner.set(pullKey(pull), lane.key);
      }
    }
  }
  return owner;
};

/**
 * CI drift over the last poll's open pulls. A failing check at a head SHA not yet counted adds one to its PR's streak
 * (only when a working lane owns it); green ends the streak; pending or none leaves it. A PR no longer open drops out.
 * Owners are looked up only when a new failing SHA needs counting.
 */
export const ciDrift = async (
  state: DriftState["pulls"], lanes: readonly Lane[], pulls: readonly OpenPull[], streakAt: number, owners: PullOwners,
): Promise<{ readonly pulls: Record<string, CiState>; readonly out: Out[] }> => {
  const next: Record<string, CiState> = {};
  const out: Out[] = [];
  const fresh = pulls.filter((p) => p.checks === "failing" && state[pullKey(p)]?.sha !== p.sha);
  const working = lanes.filter((l) => statusOf(l) === "working");
  const owner = fresh.length ? await owners(working, fresh) : new Map<string, string>();
  for (const pull of pulls) {
    const key = pullKey(pull);
    const prior = state[key];
    if (pull.checks === "green") continue;
    if (pull.checks !== "failing" || prior?.sha === pull.sha) {
      if (prior) next[key] = prior;
      continue;
    }
    const lane = owner.get(key);
    if (!lane) { if (prior) next[key] = prior; continue; }
    const streak = prior && prior.lane === lane ? prior.streak + 1 : 1;
    let fired = prior && prior.lane === lane ? prior.fired : false;
    if (!fired && streak >= streakAt) {
      fired = true;
      out.push({ id: `lane-drift:${lane}:ci:${key}:${pull.sha}`, line: `LANE_DRIFT ${lane} ci-failing ${streak} consecutive failures ${pull.url}` });
    }
    next[key] = { lane, streak, sha: pull.sha, fired };
  }
  return { pulls: next, out };
};

export type DriftDeps = {
  readonly stateDir: string;
  readonly drift: DriftConfig;
  readonly openLanes: () => Promise<readonly Lane[]>;
  readonly owners: PullOwners;
};

/**
 * One drift pass: emits each new LANE_DRIFT line (stable ids, so a crash between emit and save does not double it in the
 * journal), then saves the state, so a restarted supervisor does not fire the same streak again.
 */
export const driftTick = async (deps: DriftDeps, pulls: readonly OpenPull[], emit: Emit): Promise<void> => {
  if (!deps.drift.enabled) return;
  const state = loadDriftState(deps.stateDir);
  const ci = await ciDrift(state.pulls, await deps.openLanes(), pulls, deps.drift.ciFailStreak, deps.owners);
  for (const { id, line } of ci.out) await emit(line, id);
  saveDriftState(deps.stateDir, { pulls: ci.pulls });
};
