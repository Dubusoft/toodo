import { randomUUID } from "node:crypto";

import type { FlowDeps } from "./done-flow.ts";
import { type CommandResults, type GoalOutcome } from "./runner/protocol.ts";
import { LaneOpsError, type LaneOps } from "./lane-ops.ts";
import { latestLaneReports } from "./lane-report-store.ts";
import { type LaneSendResult, sendToLane } from "./lane-send.ts";
import { type Lane, type LaneStatus, statusOf, withStatus } from "./registry.ts";
import { laneAgentGone, recoverLanes, type RecoveryLane } from "./recover.ts";
import { recordLaneTransition } from "./lane-toodo.ts";
import { passthroughView, type SweepView } from "./sweep-view.ts";

/**
 * One state for "wait": a paused lane is skipped by the freshness sweep and its agent's goal is paused,
 * so goal continuation does not wake it until it is resumed (issue #11). The lane is marked
 * paused only once the pane shows the goal paused: a silenced lane whose goal still runs is the bug itself.
 */
export type PauseResult = { readonly lane: Lane; readonly lines: readonly string[]; readonly code: 0 | 2 | 3 };
/**
 * `resuming`: the claim of a resume whose goal command is in flight; a pause in the meantime removes it. `resumingAt`:
 * when it was claimed, so the paused-lane sweep leaves the turn the resume starts alone while the claim is fresh.
 */
type ResumingLane = Lane & { readonly resuming?: string; readonly resumingAt?: number };
/** How long a resume claim keeps the paused-lane sweep off the lane; a resumer that died leaves it stale. */
const RESUME_CLAIM_MS = 2 * 60_000;

const PAUSABLE: ReadonlySet<LaneStatus> = new Set(["working", "not-done"]);
/** The pause/resume steps run on the lane's runner (`ops.pause` / `ops.resume`); a runner that cannot be reached confirms nothing. */
type Ops = { readonly ops: LaneOps };

const goalPause = async (ops: LaneOps, lane: Lane): Promise<GoalOutcome> => {
  try { return (await ops.pause(lane, "goal")).goal ?? "unconfirmed"; }
  catch (e) { if (e instanceof LaneOpsError) return "failed"; throw e; }
};
const goalResume = async (ops: LaneOps, lane: Lane): Promise<CommandResults["lane.resume"]> => {
  try { return await ops.resume(lane); }
  catch (e) { if (e instanceof LaneOpsError) return { goal: "failed" }; throw e; }
};
/** Escape, read back by the runner until the turn has stopped; an unreachable runner stops nothing. */
const stopTurn = async (ops: LaneOps, lane: Lane): Promise<boolean> => {
  try { return (await ops.pause(lane, "stop")).stopped === true; }
  catch (e) { if (e instanceof LaneOpsError) return false; throw e; }
};
const isWorking = async (ops: LaneOps, lane: Lane): Promise<boolean> => (await ops.status(lane)).status === "working";
/** Whether a turn may still run: a status that cannot be read rules nothing out, so a pause stops it all the same. */
const mayBeWorking = async (ops: LaneOps, lane: Lane): Promise<boolean> => {
  const { status, error } = await ops.status(lane);
  return status === "working" || error !== undefined;
};

/** Records on a paused lane whether its turn still runs (`Lane.stillWorking`); a lane that left its pause is left alone. */
const markTurn = async (deps: FlowDeps, lane: Lane, stopped: boolean): Promise<void> => {
  await deps.registry.patch(lane.key, (current) => (statusOf(current) === "paused" ? { stillWorking: stopped ? undefined : true } : undefined));
};

/** Who asked for a pause or a resume: a web-manual lane takes either only from its owner. */
type AskedBy = "lead" | "owner";
/** `deps` whose pause and resume steps on `lane` say its owner asks; only a web-manual lane's runner needs to know. */
const askedBy = (deps: FlowDeps & Ops, lane: Lane, by: AskedBy): FlowDeps & Ops => {
  const { ops } = deps;
  if (by !== "owner" || !lane.webManual) return deps;
  return { ...deps, ops: { ...ops, pause: (ref, step) => ops.pause(ref, step, true), resume: (ref) => ops.resume(ref, true) } };
};

/** Tells the lane's runner the lane's status (for `dori lane status` inside the lane); never throws. */
const notifyStatus = (ops: LaneOps, lane: Lane): Promise<void> => ops.notify(lane, { status: statusOf(lane) });

/** The status a paused lane had before its pause. */
const beforePause = (lane: Lane): LaneStatus => (lane.pausedFrom && PAUSABLE.has(lane.pausedFrom) ? lane.pausedFrom : "working");

/**
 * Pauses `lane` and its task. When the `owner` asks, by pausing the task in the app, only the lane is paused here: the
 * core pauses the task once all of its lanes are still (task-lanes.ts).
 */
export const pauseLane = async (given: FlowDeps & Ops, lane: Lane, note: string, by: AskedBy = "lead"): Promise<PauseResult> => {
  const deps = askedBy(given, lane, by);
  const status = statusOf(lane);
  if (status === "paused") {
    const fields: Pick<ResumingLane, "resuming" | "resumingAt"> = { resuming: undefined, resumingAt: undefined };
    let interrupted = false;
    lane = await deps.registry.update(lane.key, (current) => {
      if (!current || statusOf(current) !== "paused") return undefined;
      interrupted = (current as ResumingLane).resuming !== undefined;
      return withStatus({ ...current, ...fields }, "paused", note, new Date(deps.clock.now()).toISOString());
    }) ?? lane;
    if (lane.pane && !interrupted && (await mayBeWorking(deps.ops, lane))) {
      // Paused but woken since: a repeat pause stops the turn again.
      const stopped = await stopTurn(deps.ops, lane);
      await markTurn(deps, lane, stopped);
      return stopped
        ? { lane, lines: [`PAUSED ${lane.key} already; its running turn was interrupted again`], code: 0 }
        : { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} paused, but its running turn did not stop after Escape`], code: 3 };
    }
    if (!interrupted) await markTurn(deps, lane, true);
    if (!interrupted || !lane.pane) return { lane, lines: [`PAUSED ${lane.key} already`], code: 0 };
    // A resume was in flight: its `/goal resume` may already have run, and the resumer may die before its commit
    // pauses the goal again. Pause it here too (outside the lock; a second `/goal pause` is harmless).
    const goal = await goalPause(deps.ops, lane);
    return goal === "confirmed"
      ? { lane, lines: [`PAUSED ${lane.key} already; a resume in flight was stopped, goal paused`], code: 0 }
      : { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} a resume was in flight; /goal pause ${goal}; lane left paused`], code: 3 };
  }
  if (!PAUSABLE.has(status)) return { lane, lines: [`NOT_PAUSED ${lane.key} is ${status}, not working`], code: 2 };
  if (!lane.pane) return { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} has no pane, so its goal cannot be paused`], code: 3 };
  // The goal first: stopping the running turn must not hand off to a goal continuation.
  const goal = await goalPause(deps.ops, lane);
  // An agent that is gone runs nothing: the pause keeps recovery off the lane, and a resume relaunches it.
  const gone = goal !== "confirmed" && !lane.launchReservation && (await laneAgentGone(deps, lane));
  if (goal !== "confirmed" && !gone) return { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} /goal pause ${goal}; lane left ${status}`], code: 3 };
  const running = !gone && (await mayBeWorking(deps.ops, lane));
  const at = new Date(deps.clock.now()).toISOString();
  let paused: Lane = lane;
  let closed: Lane | undefined;
  await deps.registry.update(lane.key, (current) => {
    // Closed while its goal was being paused: the archived record stays as the close left it.
    if (current?.closedAt) { closed = current; return undefined; }
    return (paused = withStatus(current ?? lane, "paused", note, at, { pausedFrom: status, pausedSeenWorking: undefined, lastFreshnessNote: undefined, stillWorking: running ? true : undefined }));
  });
  if (closed) return { lane: closed, lines: [`NOT_PAUSED ${lane.key} is closed, not working`], code: 2 };
  if (running) {
    // The goal is paused, so the lane stays paused and the freshness sweep keeps interrupting it.
    if (!(await stopTurn(deps.ops, lane))) {
      return { lane: paused, lines: [`PAUSE_UNVERIFIED ${lane.key} goal paused, but its running turn did not stop after Escape; lane left paused`], code: 3 };
    }
    await markTurn(deps, lane, true);
  }
  await notifyStatus(deps.ops, paused);
  if (by === "lead") await recordLaneTransition(deps, paused, { kind: "paused", note });
  return { lane: paused, lines: [`PAUSED ${lane.key} ${gone ? "its agent was gone" : `goal paused${running ? ", running turn interrupted" : ""}`}`], code: 0 };
};

/**
 * Resume in three steps so the lane lock is never held across pane I/O (a goal command can take many seconds, longer
 * than another writer waits for the lock): claim the paused lane under the lock, send `/goal resume` outside it, then
 * commit under the lock only if the claim still stands. A pause (or a change of `owns`) in the meantime wins: the
 * lane stays paused and its goal is paused again. A newer resume's claim makes this one step aside.
 */
export const resumeLane = async (
  given: FlowDeps & Ops, lane: Lane, note: string, owns?: (current: Lane) => boolean, by: AskedBy = "lead",
): Promise<PauseResult> => {
  const deps = askedBy(given, lane, by);
  const token = randomUUID();
  let result: PauseResult = { lane, lines: [`NOT_RESUMED ${lane.key} ownership changed`], code: 2 };
  const claimed: ResumingLane | null = await deps.registry.update(lane.key, (current) => {
    const fresh = current ?? lane;
    if (owns && (!current || !owns(current))) return undefined;
    if (statusOf(fresh) !== "paused") {
      result = { lane: fresh, lines: [`NOT_RESUMED ${lane.key} is ${statusOf(fresh)}, not paused`], code: 2 };
      return undefined;
    }
    if (!fresh.pane) {
      result = { lane: fresh, lines: [`RESUME_UNVERIFIED ${lane.key} has no pane, so its goal cannot be resumed`], code: 3 };
      return undefined;
    }
    const claim: ResumingLane = { ...fresh, resuming: token, resumingAt: deps.clock.now() };
    return claim;
  });
  if (!claimed?.pane || claimed.resuming !== token) return result;
  const ours = (current: Lane | null): current is ResumingLane => !!current && (current as ResumingLane).resuming === token;
  const unclaim = (): Promise<unknown> =>
    deps.registry.update(lane.key, (current) => (ours(current) ? { ...current, resuming: undefined, resumingAt: undefined } as ResumingLane : undefined));
  const { goal, execution } = await goalResume(deps.ops, claimed);
  if (goal !== "confirmed") {
    // No goal command reaches an agent that is gone (its pane missing, or left with only its shell): a lane paused from
    // working is relaunched instead, as the same attempt. A launch reservation is paused only to keep recovery off it.
    if (beforePause(claimed) === "working" && !claimed.launchReservation && (await laneAgentGone(deps, claimed))) {
      return relaunchResumed(deps, claimed, note, owns);
    }
    await unclaim();
    return { lane: claimed, lines: [`RESUME_UNVERIFIED ${lane.key} /goal resume ${goal}; lane left paused`], code: 3 };
  }
  // An active goal is not a running lane: a held session stays idle after it. A runner that does not read the turn
  // back (older than `execution`) is read here once.
  const turn = execution ?? ((await isWorking(deps.ops, claimed)) ? "running" : "held");
  if (turn === "held") {
    await unclaim();
    const again = await goalPause(deps.ops, claimed);
    return { lane: (await deps.registry.read(lane.key)) ?? claimed, lines: [`RESUME_UNVERIFIED ${lane.key} goal resumed, but no turn ran after it (session held); /goal pause ${again}; lane left paused`], code: 3 };
  }
  let repause = false;
  await deps.registry.update(lane.key, (current) => {
    if (!current || statusOf(current) !== "paused") {
      result = { lane: current ?? claimed, lines: [`NOT_RESUMED ${lane.key} is ${current ? statusOf(current) : "gone"}, not paused`], code: 2 };
      return undefined;
    }
    const other = (current as ResumingLane).resuming;
    if (!ours(current) || (owns && !owns(current))) {
      // Paused again meanwhile (the claim is gone or ownership moved): that pause stands. A newer resume owns the goal.
      repause = other === undefined || other === token;
      return other === token ? { ...current, resuming: undefined, resumingAt: undefined } as ResumingLane : undefined;
    }
    const now = deps.clock.now();
    // Quiet time starts again at the resume: a long pause must not turn into an instant IDLE-ESCALATE.
    const resumed = withStatus({ ...current, resuming: undefined, resumingAt: undefined } as ResumingLane, beforePause(current), note, new Date(now).toISOString(), { lastReplyAt: now, pausedFrom: undefined, pausedSeenWorking: undefined, lastFreshnessNote: undefined });
    result = { lane: resumed, lines: [`RESUMED ${lane.key} as ${statusOf(resumed)}, goal resumed, ${turn === "running" ? "turn running" : "waiting for its owner"}`], code: 0 };
    return resumed;
  });
  if (result.code === 0) {
    await notifyStatus(deps.ops, result.lane);
    await recordLaneTransition(deps, result.lane, { kind: "resumed" });
  }
  if (repause) {
    const again = await goalPause(deps.ops, claimed);
    result = { lane: (await deps.registry.read(lane.key)) ?? claimed, lines: [`NOT_RESUMED ${lane.key} was paused again during the resume; /goal pause ${again}`], code: 2 };
  }
  return result;
};

/**
 * The resume of a paused lane whose agent is gone: under the claim the lane goes back to working (its recovery count
 * starts over, since the owner asked for it), then recovery relaunches it at once through its runner: same key, worktree
 * and brief, continuing its own session when it has one. The relaunched session may still hold the goal the pause
 * stopped, so `/goal resume` follows. Without a confirmed relaunch the lane stays working and the recovery sweep retries.
 */
const relaunchResumed = async (deps: FlowDeps & Ops, claimed: ResumingLane, note: string, owns?: (current: Lane) => boolean): Promise<PauseResult> => {
  const { key } = claimed;
  const committed = await deps.registry.update(key, (current) => {
    if (!current || statusOf(current) !== "paused" || (current as ResumingLane).resuming !== claimed.resuming || (owns && !owns(current))) return undefined;
    const now = deps.clock.now();
    const fresh: ResumingLane & RecoveryLane = { ...current, resuming: undefined, resumingAt: undefined, recoveryExhausted: undefined };
    return withStatus(fresh, "working", note, new Date(now).toISOString(), {
      lastReplyAt: now, pausedFrom: undefined, pausedSeenWorking: undefined, lastFreshnessNote: undefined, recoveryAttempts: undefined, recoveryPending: undefined,
    });
  });
  if (!committed) {
    await deps.registry.update(key, (current) => (current && (current as ResumingLane).resuming === claimed.resuming ? { ...current, resuming: undefined, resumingAt: undefined } as ResumingLane : undefined));
    const current = await deps.registry.read(key);
    return { lane: current ?? claimed, lines: [`NOT_RESUMED ${key} is ${current ? statusOf(current) : "gone"}, changed during the resume; its agent is gone, nothing relaunched`], code: 2 };
  }
  const events = await recoverLanes(deps, key);
  const recovered = events.find((line) => line.startsWith(`LANE_RECOVERED ${key} `));
  const lane = (await deps.registry.read(key)) ?? committed;
  if (!recovered) {
    return { lane, lines: [`RESUME_UNVERIFIED ${key} its agent was gone; lane set working, but its relaunch is not confirmed (the recovery sweep retries it)`, ...events], code: 3 };
  }
  const { goal } = await goalResume(deps.ops, lane);
  await notifyStatus(deps.ops, lane);
  await recordLaneTransition(deps, lane, { kind: "resumed" });
  return { lane, lines: [`RESUMED ${key} as working, its agent was gone and was relaunched in ${lane.pane ?? "-"}; /goal resume ${goal}`, ...events], code: 0 };
};

/** Lower-cased with runs of whitespace collapsed to one space: the form `--blocker` text and blocked reports compare in. */
const squash = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * `dori resume --blocker TEXT`: resumes every open lane whose newest report is a `blocked` report containing TEXT, so a
 * shared blocker never resumes only a remembered subset. A paused lane is resumed; a working or not-done lane (idle, waiting
 * on the lead after its report) is sent the lead's message; any other status has a stale blocked report and is left alone.
 * Exit code: 0 all acted ok, 3 one failed or was unverified, 2 nothing matched or acted.
 */
export const resumeBlocked = async (
  deps: FlowDeps & Ops, match: string, note: string,
  send: (deps: FlowDeps, lane: Lane, text: string) => Promise<LaneSendResult> = sendToLane,
): Promise<{ readonly lines: readonly string[]; readonly code: 0 | 2 | 3 }> => {
  const needle = squash(match);
  if (!needle) return { lines: ["BLOCKER_USAGE --blocker needs words from a blocked report's text; list blocked lanes with dori status, then run dori resume --blocker TEXT"], code: 2 };
  const latest = latestLaneReports(deps.config);
  const blocked = (await deps.registry.open()).filter((lane) => statusOf(lane) !== "closed" && latest.get(lane.key)?.kind === "blocked").sort((a, b) => (a.key < b.key ? -1 : 1));
  const text = (lane: Lane): string => latest.get(lane.key)?.text ?? "";
  const matched = blocked.filter((lane) => squash(text(lane)).includes(needle));
  const others = blocked.filter((lane) => !matched.includes(lane)).map((lane) => `BLOCKED_NOT_MATCHED ${lane.key} ${text(lane).replace(/\s+/g, " ").trim().slice(0, 120)}`);
  if (matched.length === 0) {
    return { lines: [`NO_BLOCKED_MATCH ${match}: no open lane's newest report is a blocked report containing it; list blocked lanes with dori status and pass words from their blocked text to --blocker`, ...others], code: 2 };
  }
  const lines = [`BLOCKER_MATCH ${matched.length} lane(s): ${matched.map((lane) => lane.key).join(", ")}`];
  let failed = false;
  let acted = 0;
  for (const lane of matched) {
    const status = statusOf(lane);
    if (status === "paused") {
      const r = await resumeLane(deps, lane, note);
      lines.push(...r.lines);
      acted++;
      if (r.code !== 0) failed = true;
    } else if (status === "working" || status === "not-done") {
      const r = await send(deps, lane, `The blocker you reported is cleared: ${note}. Continue your brief from where you stopped.`);
      lines.push(r.ok ? `RESUMED_BLOCKED ${lane.key} message sent (${r.line})` : r.line);
      acted++;
      if (!r.ok) failed = true;
    } else {
      lines.push(`NOT_RESUMED ${lane.key} is ${status}, its blocked report is not current`);
    }
  }
  return { lines: [...lines, ...others], code: failed ? 3 : acted === 0 ? 2 : 0 };
};

type PausedCheck = { readonly lane: Lane; readonly outcome: "working-while-paused"; readonly stopped: boolean } | null;

/**
 * Resume is explicit only: `dori resume`, on the owner's word. Activity never ends a pause, because a paused
 * lane can still be woken (a background result, a monitor event, a queued message) and its owner said wait.
 * Every tick that finds a paused lane working interrupts it again (Escape, read back). It is reported when it
 * was working on two ticks in a row, or at once when Escape did not stop it; it stays paused.
 * An owner-driven lane comes here only while `stillWorking`: the owner's own pause of a web-manual lane is finished for
 * them, unreported, and nothing is typed into a lane the owner took over, whose turn is only watched until it stops.
 */
export const checkPausedLane = async (deps: FlowDeps & Ops, lane: Lane, view: SweepView = passthroughView(deps.ops)): Promise<PausedCheck> => {
  // A launch reservation is paused only so recovery never starts it too: the runner records the pane before the launch
  // commits the lane as working, and that starting turn is not the owner's pause to enforce.
  if (statusOf(lane) !== "paused" || !lane.pane || lane.launchReservation) return null;
  // A resume in flight starts this turn on purpose; interrupting it would make the resume read the lane held.
  const { resuming, resumingAt } = lane as ResumingLane;
  if (resuming && resumingAt !== undefined && deps.clock.now() - resumingAt < RESUME_CLAIM_MS) return null;
  const { status, error } = await view.status(lane);
  if (status !== "working") {
    // Idle again: the next working stretch is new information and is reported again. A failed read proves no stop.
    if (lane.pausedSeenWorking || lane.lastFreshnessNote || lane.stillWorking) {
      await deps.registry.patch(lane.key, (current) => (statusOf(current) === "paused"
        ? { pausedSeenWorking: undefined, lastFreshnessNote: undefined, ...(error === undefined ? { stillWorking: undefined } : {}) } : undefined));
    }
    return null;
  }
  if (lane.ownerTakeover) return null;
  const stopped = await stopTurn(askedBy(deps, lane, "owner").ops, lane);
  await markTurn(deps, lane, stopped);
  if (lane.webManual) return null;
  if (!lane.pausedSeenWorking && stopped) {
    await deps.registry.patch(lane.key, (current) => (statusOf(current) === "paused" ? { pausedSeenWorking: true } : undefined));
    return null;
  }
  return { lane, outcome: "working-while-paused", stopped };
};
