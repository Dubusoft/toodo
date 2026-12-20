/**
 * The runner half of `dori update` (design 6.3). The supervisor is always updated and restarted first (it accepts the
 * runner protocol it speaks and the one before), then the runners one at a time: install the new bundle on one runner,
 * wait for its hello with a higher gen (the restarted process), and only then go to the next. A runner that fails logs
 * one `RUNNER_UPGRADE_FAILED runner=<label> ...` line, keeps the old version and stays connected on the previous
 * protocol; the rollout goes on with the next runner.
 * Before each install the rollout holds autopilot launches and waits until no `lane.start` sent to that runner is in
 * flight: a runner restart that lands on a lane.start orphans the lane. A hold or wait that fails fails that runner
 * alone (still stale, so the next update retries it), and the hold is lifted once when the rollout ends, however it
 * ends.
 */

import { createHash } from "node:crypto";

import { COMMAND_TIMEOUTS } from "./call.ts";
import type { CommandResults, SupervisorCommandBodies } from "./protocol.ts";

export type UpgradeStep = { readonly ok: true; readonly version?: string } | { readonly ok: false; readonly detail: string };

/** Bytes of bundle per `runner.upgrade` part: 192 KiB, 256 KiB as base64, far below the 1 MiB frame limit. */
export const LINK_UPGRADE_PART_BYTES = 192 * 1024;

/**
 * The install of a worker the supervisor has no ssh or hc access to (added by a pasted command, or linked over the
 * relay): the bundle goes over the runner's own link as `runner.upgrade` parts, in order. The runner replaces its
 * bundle on the last part and restarts on it; `version` is the bundle's, as an ssh install reports it.
 */
export const upgradeOverLink = async (
  bundle: string,
  send: (part: Omit<SupervisorCommandBodies["runner.upgrade"], "cmdId">) => Promise<CommandResults["runner.upgrade"]>,
): Promise<UpgradeStep> => {
  const bytes = Buffer.from(bundle, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  for (let offset = 0; offset < bytes.length; offset += LINK_UPGRADE_PART_BYTES) {
    const data = bytes.subarray(offset, offset + LINK_UPGRADE_PART_BYTES).toString("base64");
    const reply = await send({ sha256, offset, total: bytes.length, data });
    if (reply.installed) return { ok: true, version: sha256.slice(0, 12) };
  }
  return { ok: false, detail: `the runner took all ${bytes.length} bytes over its link but did not install the bundle` };
};

/**
 * How long a `lane.start` counts as in flight. The supervisor gives up on its answer after the call's timeout, and the
 * runner keeps its reply within that same 90 s budget; the 30 s margin covers the record and the reply in transit. A
 * lane.start recorded earlier than this has been answered or given up on by both sides.
 */
export const LANE_START_IN_FLIGHT_MS = COMMAND_TIMEOUTS["lane.start"]! + 30_000;

/** How long one runner's hold on autopilot launches lasts before it lapses by itself; renewed before each runner. */
export const UPGRADE_HOLD_MS = 15 * 60_000;

/** The interval at which `waitForStarts` reads the in-flight lane.start commands again. */
const START_POLL_MS = 2_000;

/**
 * Returns once no `lane.start` sent to runner `label` is in flight (`pending` reads the ones recorded since a time). It
 * logs one `RUNNER_UPGRADE_WAITING` line the first time it has to wait, and always ends: a recorded lane.start leaves
 * the window `LANE_START_IN_FLIGHT_MS` after it was sent, answered or not.
 */
export const waitForStarts = async (
  label: string,
  d: { pending: (since: number) => readonly string[]; now: () => number; sleep: (ms: number) => Promise<void>; log: (line: string) => void },
): Promise<void> => {
  for (let logged = false; ; logged = true) {
    const keys = d.pending(d.now() - LANE_START_IN_FLIGHT_MS);
    if (keys.length === 0) return;
    if (!logged) d.log(`RUNNER_UPGRADE_WAITING runner=${label} lane.start in flight: ${keys.join(",")}`);
    await d.sleep(START_POLL_MS);
  }
};

export type UpgradeDeps = {
  readonly labels: readonly string[];
  /** Holds autopilot launches (renewing the hold) and returns once a launch already under way has finished. */
  readonly hold: (label: string) => Promise<void>;
  /** Returns once no `lane.start` sent to runner `label` is in flight. */
  readonly drain: (label: string) => Promise<void>;
  /** Lifts the hold on autopilot launches. */
  readonly release: () => void;
  readonly install: (label: string) => Promise<UpgradeStep>;
  /** Resolves true once the runner said hello with a gen above the one it had before the install. */
  readonly confirm: (label: string) => Promise<boolean>;
  readonly log: (line: string) => void;
};

/**
 * The worker runners a rollout installs: every runner but `local` whose last hello did not report `want` (the supervisor
 * checkout's version). A runner that already runs `want` is skipped, so the rollout can run on every `dori update` and
 * finishes one that an earlier update left halfway. Without a known `want` every worker is installed.
 */
export const staleRunnerLabels = (rows: readonly { readonly label: string; readonly version?: string }[], local: string, want: string | undefined): string[] =>
  rows.filter((r) => r.label !== local && (want === undefined || r.version !== want)).map((r) => r.label);

export type PolicyCheckDeps = {
  readonly labels: readonly string[];
  /** `dori runner setup --new` on that runner: 0 ok, 2 runner-config.json or a required key missing, else failed. */
  readonly check: (label: string) => Promise<number>;
  readonly log: (line: string) => void;
};

/**
 * The policy pass that follows the rollout: every runner's runner-config.json is checked whatever its version, because a
 * runner the rollout skipped (already on `want`) can still lack its file or a required key. One failing runner never
 * stops the others; the pass ends with one `RUNNER_POLICY_CHECKED` line.
 */
export const checkRunnerPolicies = async (deps: PolicyCheckDeps): Promise<{ readonly missing: readonly string[]; readonly failed: readonly string[] }> => {
  const missing: string[] = [];
  const failed: string[] = [];
  for (const label of deps.labels) {
    const code = await deps.check(label).catch((e: unknown) => {
      deps.log(`RUNNER_POLICY_CHECK_FAILED runner=${label} ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ")}`);
      return undefined;
    });
    if (code === undefined) failed.push(label);
    else if (code === 2) { missing.push(label); deps.log(`RUNNER_POLICY_MISSING runner=${label}; run: dori runner setup${label === "local" ? "" : ` --machine ${label}`}`); }
    else if (code !== 0) { failed.push(label); deps.log(`RUNNER_POLICY_CHECK_FAILED runner=${label} exit ${code}`); }
  }
  const list = (xs: readonly string[]): string => (xs.length ? xs.join(",") : "none");
  deps.log(`RUNNER_POLICY_CHECKED runners=${deps.labels.length} missing=${list(missing)} failed=${list(failed)}`);
  return { missing, failed };
};

export const upgradeRunners = async (deps: UpgradeDeps): Promise<{ readonly upgraded: number; readonly failed: readonly string[] }> => {
  let upgraded = 0;
  const failed: string[] = [];
  const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const fail = (label: string, detail: string): void => {
    deps.log(`RUNNER_UPGRADE_FAILED runner=${label} ${detail.replace(/\s+/g, " ")}`);
    failed.push(label);
  };
  try {
    for (const label of deps.labels) {
      const quiet = await deps.hold(label).then(() => deps.drain(label)).then(() => undefined, message);
      if (quiet !== undefined) { fail(label, quiet); continue; }
      const step = await deps.install(label).catch((e: unknown): UpgradeStep => ({ ok: false, detail: message(e) }));
      const detail = !step.ok ? step.detail : (await deps.confirm(label)) ? undefined : "no hello with a higher gen after the install";
      if (detail !== undefined) { fail(label, detail); continue; }
      upgraded += 1;
      deps.log(`RUNNER_UPGRADED runner=${label}${step.ok && step.version ? ` version=${step.version}` : ""}`);
    }
  } finally {
    deps.release();
  }
  return { upgraded, failed };
};
