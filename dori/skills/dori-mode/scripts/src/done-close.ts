/**
 * Closing a lane (done-flow.ts): the close sequence, its operations and lock, its resume after a crash, and the
 * close receipt's readers.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { LaneEndCause } from "../../../../../src/lib/api.ts";
import { claimVersion, type Lane, shownTask, statusOf, withStatus } from "./registry.ts";
import { iso, type Ran } from "./run.ts";
import { OPEN_STATES, type Operation, operationId, type OperationStore, plan, type ReadBack, settleOperation } from "./operations.ts";
import { acquireStateLock, StateLockError, tryStateLock } from "./state-lock.ts";
import { type Check, githubSignal, parseSignal } from "./signals.ts";
import { BRANCH_DELETE, type BranchPlan, planBranchCleanup, type WorktreeFact } from "./branch-cleanup.ts";
import type { EventMeta } from "./supervise-journal.ts";
import { LaneOpsError } from "./lane-ops.ts";
import { blockedOutcome } from "./task-finish.ts";
import { laneNotAdoptedFile, laneReportFile } from "./lane-files.ts";
import { type Act, actRecorded, type LaneRead, probeWorktree, readLane, type Step, withOperations } from "./flow-io.ts";
import { type CleanupQueue, QUEUED_WORKTREE, remoteWorktrees } from "./closed-cleanup.ts";
import { isLaneOutcomeLine, LANE_FAILED_EVENT, laneAttempt, laneOutcomeEventId, markLaneToodo, markOwnerEnd, settleLaneOutcome, toodoMarkOf } from "./autopilot.ts";
import { attachLaneDag } from "./lane-toodo.ts";
import type { FlowDeps, Emit } from "./done-flow.ts";
import { GitHubAuthError } from "./github-types.ts";
import { eventText, unpushedIn } from "./done-claim.ts";
import { releaseClosedFinalReport, pushClaimClose, finishSupervisorClose } from "./done-finish.ts";
import { beginClosing, claimHold } from "./owner-withdrawal.ts";
import { requestSessionRecord } from "./session-record-store.ts";

/**
 * The lane's own cwd as a worktree, when it is one the lane's worktrees do not already hold. With `linked`, a main
 * checkout (its `.git` is a directory) never qualifies: the close only ever removes linked worktrees.
 */
export const cwdWorktree = async (deps: FlowDeps, lane: Lane, read: LaneRead, linked: boolean): Promise<WorktreeFact | undefined> => {
  const cwd = lane.cwd;
  if (lane.machine || !cwd || read.cwdGone || read.worktrees.some((w) => w.path === cwd)) return undefined;
  if (linked && (await deps.ops.exists(undefined, [join(cwd, ".git", "HEAD")]))[0]) return undefined;
  return probeWorktree(deps, lane, cwd);
};

/** The line a close prints when the lane's own cwd is gone and its signals ran in leadCwd instead. */
const cwdFallbackLine = (deps: FlowDeps, lane: Lane, read: LaneRead): string | undefined =>
  read.cwdGone
    ? `SIGNAL_CWD ${lane.key}: lane cwd ${lane.cwd} no longer exists; Done signals and git ran in leadCwd ${deps.config.leadCwd}`
    : undefined;

/** A GitHub pull request URL. */
const PULL_URL = /https:\/\/\S+\/pull\/\d+/;

/**
 * The fixed close event: no receipt (the registry keeps it). The first PR URL the close note or a Done signal names is
 * kept, so the lead sees which PR the lane closed with.
 */
export const closedEvent = (key: string, note: string, lines: readonly string[]): string => {
  const pr = [note, ...lines.filter((l) => l.startsWith("SIGNAL "))].map((t) => PULL_URL.exec(t)?.[0]).find(Boolean);
  return `LANE_CLOSED ${key} closed${pr ? ` ${pr}` : ""}`;
};

type Cancellation = { readonly reason: string; readonly by?: LaneEndCause };

export type CloseOptions = {
  /** A forced cancellation may leave unpushed work. The sweep keeps worktrees until clean and pushed. */
  readonly force?: boolean;
  /**
   * `dori close --cancelled --reason`: the owner cancelled the work or its Done can never hold. The Done signals are not
   * checked; the worktree checks and cleanup run as usual, and the close is recorded with the reason as cancelled.
   * `by` is set when the lane was ended rather than cancelled by the lead (lane-end.ts): nothing about it is for the lead,
   * so its launch attempt settles without a line or a reminder, and the core hears of the end (FlowDeps.laneEnded).
   */
  readonly cancelled?: Cancellation;
  /** Ending a lane (lane-end.ts) preserves its work, including its output directory and during later archive sweeps. */
  readonly preserveWork?: boolean;
  /**
   * An autopilot lane that found nothing to change (notAdoptedConclusion): its `pr` Done signals with no PR from their
   * branch are not required, every other signal still is. `conclusion` is the lead-host path of its `not-adopted.md`;
   * the close is recorded with it and the task is concluded not adopted (task-finish.ts).
   */
  readonly notAdopted?: { readonly conclusion: string };
  /**
   * An autopilot lane that finished work whose deliverable is no PR (a report or research, noPrClose): its `pr` Done
   * signals with no PR from their branch are not required, every other signal still is. `report` is the lead-host path
   * of its `report.md`; the close is recorded with it and the task is completed on that report (task-finish.ts).
   */
  readonly reported?: { readonly report: string };
  /** A supervisor close stays planned through its task follow-up and event handoff. */
  readonly finishTask?: boolean;
  /** The claim the supervisor verified, kept across a crash so a newer claim gets its own settlement. */
  readonly verifiedClaim?: string;
  /**
   * Done checks the caller read just before (a claim's settlement): reused instead of read again. The worktrees are
   * still re-read under the close lock. Never persisted: a resumed close reads afresh.
   */
  readonly pre?: { readonly checks: readonly Check[] };
};

/** The close sequence's own operation (its intent and resume data); its effects are separate operations of the lane. */
export const CLOSE_ACTION = "close";
export const closeId = (key: string): string => operationId({ lane: key, action: CLOSE_ACTION, target: key });
type ClosePlan = Omit<CloseOptions, "pre"> & { readonly note?: string };
export const closePlan = (op?: Operation): ClosePlan => JSON.parse(op?.data ?? "{}") as ClosePlan;
export const pendingTaskFinish = (op?: Operation): boolean => op?.state === "planned" && closePlan(op).finishTask === true;
/** Held for a whole close of one lane; a killed holder releases it, so a resumer can tell a live close. */
export const closeLockPath = (deps: FlowDeps, key: string): string => join(deps.registry.dir, `${key}.close.lock.sqlite`);

/** A close of lane `key` holds its lock right now (in this or another process). */
export const closeRunning = (deps: FlowDeps, key: string): boolean => {
  const release = tryStateLock(closeLockPath(deps, key));
  if (!release) return true;
  release();
  return false;
};

/** Gone from the pane list of the lane's machine (its runner's) is done; listed is not; an unreadable list cannot tell. */
const paneGone = (deps: FlowDeps, lane: Lane, match: (pane: { readonly pane_id: string; readonly tab_id?: string }) => boolean): ReadBack => async () =>
  (await deps.ops.panes(lane.machine)).some(match) ? "not-done" : "done";

/** The error of a `lane.close` its runner answered with the lane's pane still listed (`gone: false`). */
const STILL_LISTED = "still listed after closing";

/** The lane's runner closes its tab (else its pane), `lane.close`; a refusal or an ambiguous answer is data for the read-back. */
const closeEffect = (deps: FlowDeps, lane: Lane, keepOutput = false) => async (cmdId: string): Promise<Ran> => {
  try {
    const r = await deps.ops.close(lane, { cmdId, ...(keepOutput ? { keepOutput } : {}) });
    return r.gone ? { code: 0, out: `closed ${r.closed}`, err: "" } : { code: 1, out: "", err: `${STILL_LISTED} ${r.closed}` };
  } catch (e) {
    if (e instanceof LaneOpsError) return { code: 1, out: "", err: e.message };
    throw e;
  }
};

type CloseResult = {
  readonly githubAuth?: string; readonly closed: boolean; readonly lines: string[]; readonly superseded?: string;
  /** The claim stands, but its lane is back at work or owed an owner message: it reads done-claimed again and waits. */
  readonly held?: true;
};

/** A recovery may close working lanes, but a pending claim belongs to the watcher and a pause stops either close. */
const supersededClose = (fresh: Lane, opts: CloseOptions): CloseResult | undefined => {
  if (opts.cancelled || opts.preserveWork) return;
  const status = statusOf(fresh);
  if (status === "not-done") {
    const reason = fresh.objection?.reasons.join("; ") || fresh.history?.at(-1)?.note;
    const detail = reason ? `: ${eventText(reason.replace(/\s+/g, " "))}` : "";
    return { closed: false, superseded: status, lines: [
      `REFUSED ${fresh.key}: the lane is not done (its claim was withdrawn or objected to${detail}); it closes once it claims done again and the claim reads back live`,
    ] };
  }
  if (opts.verifiedClaim !== undefined
    ? status !== "verified-done" || claimVersion(fresh.claim) !== opts.verifiedClaim
    : opts.finishTask && status !== "working" && status !== "verified-done") {
    return { closed: false, superseded: status, lines: [`REFUSED ${fresh.key}: the close was superseded; the lane is now ${status}`] };
  }
};

/**
 * The last check before the runner closes the lane. A close on a verified claim also asks whether the owner replied
 * since or the lane is back at work (owner-withdrawal.ts claimHold); a claim that only waits goes back to done-claimed,
 * so the watcher settles it again. The lane is marked closing (`mark`) before the messages are read, so a text of the
 * owner's is either seen here or waits for the close.
 */
const lastCheck = async (deps: FlowDeps, lane: Lane, opts: CloseOptions, mark: () => void): Promise<CloseResult | undefined> => {
  mark();
  const fresh = (await deps.registry.read(lane.key)) ?? lane;
  const refused = supersededClose(fresh, opts);
  if (refused || opts.cancelled || opts.preserveWork || opts.verifiedClaim === undefined) return refused;
  const hold = await claimHold(deps, fresh);
  if (!hold) return undefined;
  if (hold !== "moved") {
    await deps.registry.update(lane.key, (current) =>
      (current && !supersededClose(current, opts) ? withStatus(current, "done-claimed", `close held: ${hold}`, iso(deps.clock)) : undefined));
    return { closed: false, held: true, lines: [`REFUSED ${lane.key}: ${hold}; the claim is settled again once that is over`] };
  }
  return supersededClose((await deps.registry.read(lane.key)) ?? lane, opts);
};

/**
 * Close a lane: every Done signal must read back live, and (unless `force`) no worktree may hold unpushed, uncommitted
 * or untracked work. Nothing is removed at the close: the worktrees and SHA-bound branches it may drop are queued in its
 * receipt (`receipt.queue`, with each worktree's repository root and each branch's binding), and the watcher's
 * closedWorktreeSweep removes them once they read clean and pushed again. The lane's thread is left open.
 *
 * The close holds a per-lane lock, records its intent (a `close` operation with the note and
 * force flag) and runs every effect as an operation: a crash anywhere is resumed by `resumeOperations` without
 * repeating an effect, and an operation whose read-back cannot tell stops the close as OPERATION_AMBIGUOUS.
 */
export const closeLane = async (deps: FlowDeps, lane: Lane, note: string, opts: CloseOptions = {}): Promise<CloseResult> => {
  let release: () => void;
  try { release = await acquireStateLock(closeLockPath(deps, lane.key)); } catch (e) {
    if (e instanceof StateLockError) return { closed: false, lines: [`REFUSED ${lane.key}: another close of this lane is still running`] };
    throw e;
  }
  let opened = (): void => {};
  const mark = (): void => { opened = beginClosing(deps.registry, lane.key); };
  try {
    // A close with a task follow-up to run releases a final report once that follow-up ran (finishSupervisorClose).
    let finishing = false;
    const closed = await withOperations(deps, async (store) => {
      const id = closeId(lane.key);
      const prior = store.get(id);
      // A close that finished while this one waited for the lock (the CLI and the supervisor resuming the same lane).
      const fresh = (await deps.registry.read(lane.key)) ?? lane;
      if (statusOf(fresh) === "closed") {
        finishing = pendingTaskFinish(prior);
        if (finishing) return { closed: true, lines: [`CLOSED ${lane.key} already closed`] };
        if (prior?.state === "planned") settleOperation(store, deps.clock.now(), id, "verified", "lane recorded closed");
        return { closed: true, lines: [`CLOSED ${lane.key} already closed`, ...autopilotOutcome(deps, store, fresh)] };
      }
      const { force, cancelled, notAdopted, reported, preserveWork } = opts;
      const finishTask = !cancelled && (opts.finishTask || pendingTaskFinish(prior));
      const verifiedClaim = opts.verifiedClaim ?? (statusOf(lane) === "verified-done" ? claimVersion(lane.claim) ?? undefined : undefined);
      const intent = { ...opts, finishTask, verifiedClaim };
      const refused = supersededClose(fresh, intent);
      if (refused) {
        // Settlement may already have saved its intent. Do not replay a withdrawn claim on the next sweep.
        if (prior && OPEN_STATES.includes(prior.state) && !closePlan(prior).cancelled) {
          settleOperation(store, deps.clock.now(), id, "failed", `superseded: lane is ${statusOf(fresh)}`);
        }
        return refused;
      }
      finishing = finishTask;
      // Asked for before the lane ends, so a crash in between loses no record; it starts only once the lane is closed.
      if (fresh.webManual) requestSessionRecord(deps.config.stateDir, fresh.key, deps.clock.now());
      const data = JSON.stringify({ note, force: Boolean(force), cancelled, notAdopted, reported, preserveWork, verifiedClaim, ...(finishTask ? { finishTask } : {}) });
      if (!prior) plan(store, deps.clock.now(), { lane: lane.key, action: CLOSE_ACTION, target: lane.key, data });
      else store.put({ ...prior, state: "planned", detail: "close planned", data, updatedAt: deps.clock.now() });
      let result: CloseResult;
      try {
        result = preserveWork
          ? await closePreservingWork(deps, fresh, note, cancelled, store.get(id)?.updatedAt ?? deps.clock.now(), mark)
          : await closeSequence(deps, lane, note, intent, actRecorded(deps, store, lane), store, mark);
      } catch (e) {
        if (!(e instanceof GitHubAuthError)) throw e;
        if (!verifiedClaim) settleOperation(store, deps.clock.now(), id, "failed", e.message);
        return { closed: false, githubAuth: e.message, lines: [`REFUSED ${lane.key}: ${e.message}; the lane is left open`] };
      }
      const now = deps.clock.now();
      if (result.closed) {
        const outcomes = autopilotOutcome(deps, store, lane, cancelled ?? null);
        if (cancelled?.by) await announceEnd(deps, store, lane, cancelled.by);
        if (!finishTask) settleOperation(store, now, id, "verified", "lane recorded closed");
        // A pending finish emits the settled outcome only after its task follow-up rewrites it.
        return { closed: true, lines: [...result.lines, ...(finishTask ? [] : outcomes)] };
      }
      if (store.get(id)?.state === "planned") settleOperation(store, now, id, "failed", result.lines.at(-1) ?? "refused");
      return result;
    });
    // A close with no task follow-up, such as the lead's cancellation, makes no merged post.
    if (closed.closed && !finishing) await releaseClosedFinalReport(deps, lane.key);
    return await blockFailedAttempt(deps, lane, closed);
  } finally { opened(); release(); }
};

/** The Toodo task that ends with `lane`: none while another open lane works on it. */
const endedTask = async (deps: FlowDeps, lane: Lane): Promise<number | null> => {
  if (lane.task === undefined) return null;
  const others = (await deps.registry.open()).filter((l) => l.key !== lane.key && statusOf(l) !== "closed");
  return others.some((l) => shownTask(l) === lane.task) ? null : lane.task;
};

/**
 * Tells the core that a lane ended, so it pauses the lane's task. An owner's end is recorded on the task's launch attempt
 * first, so marking the task for autopilot again starts it again (autopilot.ts markOwnerEnd).
 */
const announceEnd = async (deps: FlowDeps, store: OperationStore, lane: Lane, by: LaneEndCause): Promise<void> => {
  const task = await endedTask(deps, lane);
  if (by === "owner" && task !== null) markOwnerEnd(store, deps.clock.now(), task);
  deps.laneEnded?.({ laneKey: lane.key, task }, by);
};

/**
 * Whether the runner's failed close still leaves no agent behind: its machine answers and no longer lists the lane's pane,
 * e.g. a lane whose runner lost its record. A pane the runner saw outlive the close is still running.
 */
const agentGone = async (deps: FlowDeps, lane: Lane, err: string): Promise<boolean> => {
  if (err.startsWith(STILL_LISTED)) return false;
  try { return await paneGone(deps, lane, (p) => p.pane_id === lane.pane)() === "done"; } catch (e) {
    if (e instanceof LaneOpsError) return false;
    throw e;
  }
};

/** Even a vanished pane needs a runner close to retire its files, token and runner record. */
const closePreservingWork = async (
  deps: FlowDeps, lane: Lane, note: string, cancelled: CloseOptions["cancelled"], attempt: number, mark: () => void,
): Promise<{ readonly closed: boolean; readonly lines: string[] }> => {
  // The lane's last workflow graph goes to its task before the runner close retires the DAG file (never fails the close).
  await attachLaneDag(deps, lane);
  mark();
  const result = await closeEffect(deps, lane, true)(`lane-end:${lane.key}:${attempt}`);
  if (result.code !== 0 && !await agentGone(deps, lane, result.err)) return { closed: false, lines: [`REFUSED ${lane.key}: ${result.err}; the lane is left open`] };
  const at = iso(deps.clock);
  const receipt = { note, cancelled, preserveWork: true, checks: [], cleanup: [result.code === 0 ? result.out : `agent already gone: ${result.err}`] };
  await deps.registry.update(lane.key, (current) => withStatus(current ?? lane, "closed", note, at, { closedAt: at, receipt }));
  return { closed: true, lines: [`CLOSED ${lane.key} cancelled`] };
};

/**
 * A close that settled an autopilot attempt failed (AUTOPILOT_LANE_FAILED): the attempt's task gets a blocker note
 * (deps.blockTask, read back) and is paused back to planned, and the line says what was recorded. Marked on the attempt once, so a resumed close never
 * writes it again. The Toodo write runs outside the operation store.
 */
const blockFailedAttempt = async (deps: FlowDeps, lane: Lane, result: CloseResult): Promise<CloseResult> => {
  const at = result.lines.findIndex((line) => line.startsWith(`${LANE_FAILED_EVENT} `));
  const line = result.lines[at];
  const task = line === undefined ? NaN : Number(/^\S+ #(\d+) /.exec(line)?.[1]);
  if (!deps.blockTask || line === undefined || !Number.isSafeInteger(task)) return result;
  const told = (said: string) => ({ ...result, lines: result.lines.map((l, i) => (i === at ? blockedOutcome(l, said) : l)) });
  // The lane is closed by now: a ledger failure is said on the line instead of thrown.
  const failure = (e: unknown) => `launch ledger: ${e instanceof Error ? e.message : String(e)}`;
  let unmarked: boolean;
  try {
    unmarked = await withOperations(deps, async (store) => { const op = laneAttempt(store, lane.key); return op !== undefined && toodoMarkOf(op) === undefined; });
  } catch (e) { return told(`blocker not recorded: ${failure(e)}`); }
  if (!unmarked) return result;
  const said = await deps.blockTask(lane, task, line.slice(LANE_FAILED_EVENT.length + 1).replace(/: tell the owner;.*$/, ""), true);
  try {
    await withOperations(deps, async (store) => markLaneToodo(store, deps.clock.now(), lane.key, said.startsWith("blocker recorded") ? "blocked" : "failed"));
  } catch (e) { return told(`${said}; attempt not marked: ${failure(e)}`); }
  return told(said);
};

/**
 * A Done check that failed only because no PR from its `pr` signal's branch exists at all. Keep this comparison exact:
 * signals.ts appends "; open at this worktree's head from another branch: ..." when the lane opened its PR from another
 * branch. That lane did open a PR, so it must not close as not adopted or reported.
 */
const noPrYet = (check: Check): boolean => {
  if (check.ok || check.error !== undefined) return false;
  try {
    const signal = parseSignal(check.signal);
    return signal.kind === "pr" && check.detail === `no PR from ${signal.branch}`;
  } catch { return false; }
};

/** A manual task lane: launched on a Toodo task of its own, not a review lane and not a merge lane (which only records its parent task). */
export const taskLane = (lane: Lane): boolean => lane.task !== undefined && !lane.review && lane.parentTask === undefined;

/** How a lane with no PR closes: not adopted on its conclusion, or completed on its report. */
type NoPrClose = Pick<CloseOptions, "notAdopted" | "reported">;

/**
 * How the claim of an autopilot lane with no PR closes instead of being objected to, when the lane is an autopilot launch
 * attempt and every Done signal that does not hold is a `pr` signal with no PR from its branch (a lane that opened a PR
 * settles on that PR): with the `not-adopted.md` its claim installed, it investigated and adopted no change, so it closes
 * not adopted; else with its installed `report.md`, it finished work whose deliverable is no PR, so it closes on that
 * report and its task is completed. A lane that continues a closed one closes the same way, with no task of its own to
 * finish. Undefined with neither file.
 */
export const noPrClose = async (deps: FlowDeps, lane: Lane, checks: readonly Check[]): Promise<NoPrClose | undefined> => {
  const failing = checks.filter((c) => !c.ok);
  if (!failing.length || !failing.every(noPrYet)) return undefined;
  const conclusion = laneNotAdoptedFile(deps.config.stateDir, lane.key);
  const report = laneReportFile(deps.config.stateDir, lane.key);
  const close: NoPrClose | undefined = existsSync(conclusion) ? { notAdopted: { conclusion } } : existsSync(report) ? { reported: { report } } : undefined;
  if (!close) return undefined;
  return taskLane(lane) || lane.continues !== undefined || (await withOperations(deps, async (store) => laneAttempt(store, lane.key) !== undefined)) ? close : undefined;
};

/** The path a closed lane's receipt records under `field.key` (`notAdopted.conclusion`, `reported.report`), else undefined. */
export const receiptPath = (lane: Lane, field: "notAdopted" | "reported", key: "conclusion" | "report"): string | undefined => {
  const receipt = lane.receipt;
  if (typeof receipt !== "object" || receipt === null || !(field in receipt)) return undefined;
  const value: unknown = (receipt as Record<string, unknown>)[field];
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  const path: unknown = (value as Record<string, unknown>)[key];
  return typeof path === "string" ? path : undefined;
};

/** The supervisor's close note or the lead's cancellation note from the receipt, if present. */
const closeNote = (lane: Lane): string | undefined => {
  const receipt = lane.receipt;
  return typeof receipt === "object" && receipt !== null && "note" in receipt && typeof receipt.note === "string" ? receipt.note : undefined;
};

/** How a closed lane's receipt says it was cancelled (`dori close --cancelled`) or ended (lane-end.ts), else undefined. */
export const cancellationOf = (lane: Lane): Cancellation | undefined => {
  const receipt = lane.receipt;
  if (typeof receipt !== "object" || receipt === null || !("cancelled" in receipt)) return undefined;
  const cancelled = receipt.cancelled;
  if (typeof cancelled !== "object" || cancelled === null || !("reason" in cancelled) || typeof cancelled.reason !== "string") return undefined;
  const by = "by" in cancelled && (cancelled.by === "owner" || cancelled.by === "exited") ? cancelled.by : undefined;
  return { reason: cancelled.reason, ...(by ? { by } : {}) };
};

/** The cancel reason a closed lane's receipt records, else undefined. */
export const cancelledReason = (lane: Lane): string | undefined => cancellationOf(lane)?.reason;

/**
 * Settles the autopilot launch attempt of a lane that is now closed (autopilot.ts settleLaneOutcome): a cancelled close
 * failed, any other done. `cancelled` is the close's own cancellation, null for a close that was not cancelled; undefined
 * reads it from the closed lane's receipt (a close finished earlier). Returns the line for the lead, if any.
 */
export const autopilotOutcome = (deps: FlowDeps, store: OperationStore, lane: Lane, cancelled?: Cancellation | null): string[] => {
  const how = cancelled === undefined ? cancellationOf(lane) : cancelled ?? undefined;
  const line = settleLaneOutcome(store, deps.clock.now(), lane.key, how && (how.by ? how.reason : `cancelled: ${how.reason}`), how?.by !== undefined);
  return line ? [line] : [];
};

/** The autopilot outcome lines of a close, each handed over under its lane's stable outcome id. */
export const pushOutcomes = async (push: Emit, lane: Lane, lines: readonly string[]): Promise<void> => {
  for (const line of lines.filter(isLaneOutcomeLine)) await push(line, laneOutcomeEventId(lane.key), laneMeta(lane));
};

const closeSequence = async (
  deps: FlowDeps, lane: Lane, note: string, opts: CloseOptions, act: Act, store: OperationStore, mark: () => void,
): Promise<CloseResult> => {
  const cancelled = opts.cancelled;
  const notAdopted = opts.notAdopted;
  const reported = opts.reported;
  // A web-manual lane has no Done line: its owner completes the task in Toodo, so nothing is checked here.
  const ownerDone = lane.webManual === true && !lane.done.trim();
  let read: LaneRead;
  try {
    read = await readLane(deps, lane, { done: !cancelled && !opts.pre && !ownerDone });
  } catch (e) {
    // Fail closed (D7): with the lane's runner away nothing is checked, removed or closed.
    if (e instanceof LaneOpsError) return { closed: false, lines: [`REFUSED ${lane.key}: ${e.message}; the lane is left open`] };
    throw e;
  }
  const checks = cancelled ? [] : opts.pre?.checks ?? read.checks ?? [];
  if (!cancelled && !opts.pre && !checks.some((c) => githubSignal(c.signal))) {
    const bound = lane.claim?.pulls?.[0];
    if (bound) GitHubAuthError.check(await deps.github.pull(bound.repo, bound.number));
  }
  const fallback = cancelled ? undefined : cwdFallbackLine(deps, lane, read);
  const lines = [
    ...(fallback ? [fallback] : []),
    ...(cancelled ? [`SIGNAL SKIPPED ${lane.key}: cancelled by the lead: ${cancelled.reason}`] : []),
    ...(ownerDone && !cancelled ? [`SIGNAL SKIPPED ${lane.key}: web-manual lane, its owner completes the task`] : []),
    ...checks.map((c) => `SIGNAL ${c.ok ? "OK " : "NOT"} ${c.signal} -> ${c.detail}`),
    ...(notAdopted ? [`SIGNAL SKIPPED ${lane.key}: not adopted, no PR needed: ${notAdopted.conclusion}`] : []),
    ...(reported ? [`SIGNAL SKIPPED ${lane.key}: completed with no PR, on its report: ${reported.report}`] : []),
  ];
  if (checks.some((c) => !c.ok && !((notAdopted || reported) && noPrYet(c)))) return { closed: false, lines: [...lines, `REFUSED ${lane.key}: a Done signal is not live (to give the lane up: dori close ${lane.key} --cancelled --reason TEXT)`] };
  if (!opts.force) {
    const unpushed = unpushedIn(read.worktrees);
    if (unpushed.length) return { closed: false, lines: [...lines, `REFUSED ${lane.key}: ${unpushed.join("; ")} (commit and push it, or give the lane up with dori close ${lane.key} --cancelled --reason TEXT --force)`] };
  }
  const cleanup: string[] = [];
  const ambiguous = (step: Step) => {
    settleOperation(store, deps.clock.now(), closeId(lane.key), "ambiguous", `stopped at ${step.id}`);
    return { closed: false, lines: [...lines, ...cleanup, `OPERATION_AMBIGUOUS ${step.id} ${step.detail}`,
      `REFUSED ${lane.key}: the close stopped at an operation that may or may not have happened; check it, run dori ops resolve ${step.id} --as verified|retry, then close again`] };
  };
  // Nothing is removed here: each worktree and branch the close may drop is queued in its receipt, and the watcher's
  // closedWorktreeSweep removes it once it is clean with nothing unpushed (two stages, the same for local and remote lanes).
  const queue: CleanupQueue = { worktrees: [], branches: [] };
  if (lane.machine) {
    const remote = await remoteWorktrees(deps, lane);
    cleanup.push(remoteWorktreeNote(lane), ...remote.lines);
    queue.worktrees.push(...remote.queued.map((path) => ({ path, root: path })));
  }
  const root = read.root;
  // A worktree an interrupted close already removed is no longer found; its operation still has to settle.
  const pending = store.list({ lane: lane.key }).filter((op) => op.action === "worktree-remove" && op.state !== "verified").map((op) => op.target);
  const present = read.worktrees.filter((wt) => wt.exists);
  const worktrees = [...new Set([...present.map((wt) => wt.path), ...pending])];
  // A lane worktree removed before the close (removed by hand or by another tool) is already cleaned, never a refusal.
  const gone = lane.machine ? [] : [...new Set([...(read.cwdGone && lane.cwd ? [lane.cwd] : []), ...read.worktrees.filter((wt) => !wt.exists).map((wt) => wt.path)])].filter((wt) => !pending.includes(wt));
  cleanup.push(...gone.map((wt) => `worktree ${wt} already removed`));
  // Bound before any worktree goes: a worktree whose branch moved past the merged head stays with its branch.
  // The lane's own cwd, when it is a linked worktree, goes too once it sits exactly at a PR merged into the merge base.
  let branches: BranchPlan | undefined;
  let candidate: WorktreeFact | undefined;
  if (!lane.machine) {
    candidate = await cwdWorktree(deps, lane, read, true);
    branches = await planBranchCleanup(deps.ops, lane, present, store, deps.clock.now, {
      base: deps.config.ciMergeBase, candidates: candidate ? [candidate] : [], roots: [deps.config.leadCwd, root],
      github: deps.github,
    }).catch((e: unknown) => {
      if (!cancelled || !(e instanceof GitHubAuthError)) throw e;
      cleanup.push(`branch cleanup skipped: ${e.message}`);
      return undefined;
    });
  }
  cleanup.push(...(branches?.notes ?? []));
  const adopted = new Set(branches?.adopted ?? []);
  for (const wt of [...worktrees, ...adopted]) {
    const hold = branches?.holds.get(wt);
    if (hold) { cleanup.push(`branch-bound worktree ${wt} kept: ${hold}`); continue; }
    queue.worktrees.push({ path: wt, root });
    cleanup.push(`worktree ${wt} queued: ${QUEUED_WORKTREE}`);
  }
  // Each branch target is also a planned operation (planBranchCleanup), so a close resumed before it records the lane
  // closed finds it again; once closed, the receipt's queue is what the sweep works from.
  const facts = [...present, ...(candidate ? [candidate] : [])];
  for (const target of branches?.targets ?? []) {
    // A branch a worktree of the lane shows past its merged head stays for good (that worktree stays too: a branch hold).
    const tip = facts.find((w) => w.exists && w.branch === target.branch && w.head)?.head;
    if (tip && tip !== target.sha) {
      const why = `tip ${tip.slice(0, 10)} is not the merged head ${target.sha.slice(0, 10)} of ${target.repo}#${target.n} (a commit after the merge)`;
      settleOperation(store, deps.clock.now(), operationId({ lane: lane.key, action: BRANCH_DELETE, target: `${target.repo}#${target.n}@${target.sha}` }), "failed", `kept: ${why}`);
      cleanup.push(`branch ${target.branch} kept: ${why}`);
      continue;
    }
    queue.branches.push(target);
    cleanup.push(`branch ${target.branch} queued: deleted by the closed-lane cleanup after its worktrees go, only while it is at ${target.repo}#${target.n} merged head ${target.sha.slice(0, 10)}`);
  }
  // A lane whose agent may still run is never recorded closed: it would be left with no record to report through or
  // to close again. The failed close operation stays retryable, so the next close tries it again.
  const stillListed = (what: string, detail: string) => ({ closed: false, lines: [...lines, ...cleanup,
    `REFUSED ${lane.key}: ${what} is still listed after its close (${detail.slice(0, 120)}); the lane is left open, close it again`] });
  // Nothing refuses the close before its runner effect: the lane's last workflow graph goes to its task now, while the
  // runner still has the DAG file the close retires (attachLaneDag never fails the close).
  await attachLaneDag(deps, lane);
  // Signal checks and the DAG upload can outlast a claim. Check again before touching the runner.
  const refused = await lastCheck(deps, lane, opts, mark);
  if (refused) return refused;
  // The lane's thread stays open: only the owner closes it, with the button on the lead's report.
  if (lane.tab) {
    const tab = lane.tab;
    const step = await act("tab-close", tab, closeEffect(deps, lane), paneGone(deps, lane, (p) => p.tab_id === tab));
    if (step.state === "ambiguous") return ambiguous(step);
    if (step.state !== "verified") return stillListed(`tab ${tab}`, step.err);
    cleanup.push(`tab ${tab} closed`);
  } else if (lane.pane) {
    const pane = lane.pane;
    const step = await act("pane-close", pane, closeEffect(deps, lane), paneGone(deps, lane, (p) => p.pane_id === pane));
    if (step.state === "ambiguous") return ambiguous(step);
    if (step.state !== "verified") return stillListed(`pane ${pane}`, step.err);
    cleanup.push(`pane ${pane} closed`);
  } else if (lane.runner) {
    // No pane yet: a start may still be out (a cancelled reservation). lane.close by key stops a lane the runner
    // already recorded; a start that lands after the close is stopped by the supervisor (LANE_STARTED_AFTER_CLOSE).
    const r = await closeEffect(deps, lane)(`close-by-key:${lane.key}:${deps.clock.now()}`);
    if (r.err.startsWith(STILL_LISTED)) return stillListed(`runner lane ${lane.key}`, r.err);
    cleanup.push(r.code === 0 ? `runner lane ${lane.key} ${r.out}` : `runner lane ${lane.key} not closed: ${r.err.slice(0, 120)}`);
  }
  const at = iso(deps.clock);
  const operations = store.list({ lane: lane.key }).filter((op) => op.action !== CLOSE_ACTION).map((op) => ({ id: op.id, state: op.state }));
  const receipt = { checks, note, cleanup, ...(cancelled ? { cancelled } : {}), ...(notAdopted ? { notAdopted } : {}), ...(reported ? { reported } : {}), ...(lane.machine ? { worktreeCheck: { status: "skipped", detail: remoteWorktreeNote(lane) } } : {}), operations,
    ...(queue.worktrees.length || queue.branches.length ? { queue } : {}) };
  let superseded: CloseResult | undefined;
  await deps.registry.update(lane.key, (current) => {
    superseded = supersededClose(current ?? lane, opts);
    return superseded ? undefined : withStatus(current ?? lane, "closed", note, at, { closedAt: at, receipt });
  });
  if (superseded) return superseded;
  return { closed: true, lines: [...lines, ...(lane.machine ? [`WORKTREE_CHECK SKIPPED ${lane.key}: ${remoteWorktreeNote(lane)}`] : []), `CLOSED ${lane.key}${cancelled ? " cancelled" : notAdopted ? " not-adopted" : reported ? " reported" : ""}`] };
};

/**
 * Supervisor and `dori watch`: resumes a close a crash interrupted, leaving live closes alone. A lane not yet closed
 * retries with its recorded plan; verified effects are skipped and ambiguous ones stop the close. A supervisor close
 * also resumes its pending task follow-up, even when the registry already records the lane closed.
 */
export const resumeOperations = async (deps: FlowDeps, push: Emit): Promise<void> => {
  const open = await withOperations(deps, async (store) => store.list({ states: OPEN_STATES }).filter((op) => op.action === CLOSE_ACTION));
  for (const op of open) {
    const release = tryStateLock(closeLockPath(deps, op.lane));
    if (!release) continue;
    release();
    const lane = await deps.registry.read(op.lane);
    const { note, ...opts } = closePlan(op);
    if (lane && statusOf(lane) === "closed" && pendingTaskFinish(op)) {
      await finishSupervisorClose(deps, lane, [], (closed, finish, outcomes) =>
        pushClaimClose(deps, push, closed, closedEvent(closed.key, closeNote(closed) ?? note ?? "", []), finish, outcomes));
      continue;
    }
    if (!lane || statusOf(lane) === "closed") {
      const by = lane && cancellationOf(lane)?.by;
      const outcome = await withOperations(deps, async (store) => {
        if (by) await announceEnd(deps, store, lane, by);
        settleOperation(store, deps.clock.now(), op.id, lane ? "verified" : "failed", lane ? "lane recorded closed" : "lane not registered");
        return lane ? autopilotOutcome(deps, store, lane) : [];
      });
      if (lane) await pushOutcomes(push, lane, outcome);
      continue;
    }
    const result = await closeLane(deps, lane, note ?? "closed after an interrupted close", opts);
    const last = result.lines.at(-1) ?? "";
    if (result.closed) {
      if (opts.cancelled?.by) continue;
      const line = closedEvent(lane.key, note ?? "", result.lines);
      if (opts.finishTask) {
        await finishSupervisorClose(deps, lane, result.lines, (closed, finish, outcomes) =>
          pushClaimClose(deps, push, closed, line, finish, outcomes));
      } else {
        await push(line, undefined, laneMeta(lane));
        await pushOutcomes(push, lane, result.lines);
      }
    } else if (result.held) {
      // The claim stands: this pass's watcher settles it, or waits on.
    } else if (result.superseded) {
      await push(settleSkipped(lane.key, result.superseded), undefined, laneMeta(lane));
    } else {
      const ambiguousLines = result.lines.filter((line) => line.startsWith("OPERATION_AMBIGUOUS "));
      for (const line of ambiguousLines.length ? ambiguousLines : [`OPERATION_FAILED ${op.id} the interrupted close was not finished: ${last}`]) await push(line, undefined, laneMeta(lane));
    }
  }
};

export const settleSkipped = (key: string, status: string): string =>
  `LANE_SETTLE_SKIPPED ${key} is now ${status}; the done claim being settled was superseded, not closed`;

const remoteWorktreeNote = (lane: Lane): string =>
  `worktree checks (unpushed/uncommitted) skipped on machine ${lane.machine}: a remote lane closes without them (D10); its worktrees under its runner's worktree root are left to the closed-lane cleanup`;

/** The meta of an event about `lane`: its key, thread (when it has one) and cwd (when known). */
export const laneMeta = (lane: Lane): EventMeta => ({
  lane: lane.key,
  ...(lane.thread && lane.thread !== "none" ? { thread: lane.thread } : {}),
  ...(lane.cwd ? { cwd: lane.cwd } : {}),
});
