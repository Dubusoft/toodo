import type { LaneEndCause, LaneEndReply } from "../../../../../src/lib/api.ts";
import { mergeLaneKey } from "./ci-follow.ts";
import { closeLane, endWait, type FlowDeps, readClaimedPulls } from "./done-flow.ts";
import { withOperations } from "./flow-io.ts";
import { webTerminalGone } from "./lane-ops.ts";
import { errLine } from "./line-text.ts";
import { manualLock, manualSubject } from "./manual-start.ts";
import { OPEN_STATES } from "./operations.ts";
import { holdClaim } from "./owner-withdrawal.ts";
import { LANE_KEY, type Lane, statusOf } from "./registry.ts";

/*
 * Ending a lane without its Done line or the lead: the owner ends any open lane from its view in the web app, and a
 * web-manual lane ends once its agent exited. The lane closes keeping its worktree, branch and output directory, and
 * its open pull requests stay as they are. The core then pauses the lane's task (FlowDeps.laneEnded). A lane whose
 * claimed pull requests are merged already has nothing left to give up: it closes the way the supervisor closes a merged
 * lane, whose next sweep finishes the task. A lane that answered and only waits for its owner's next message
 * (continuation-end.ts heldUntil) closes as done too, and its worktree is cleaned up as after any done close.
 */

const endings = new WeakMap<FlowDeps["registry"], Map<string, Promise<LaneEndReply>>>();

/** Shares an in-flight end between the terminal, the supervisor's sweep and the owner's request. */
export const endLane = (deps: FlowDeps, laneKey: string, cause: LaneEndCause): Promise<LaneEndReply> => {
  const pending = endings.get(deps.registry) ?? new Map<string, Promise<LaneEndReply>>();
  endings.set(deps.registry, pending);
  const running = pending.get(laneKey);
  if (running) return running;
  const end = endLocked(deps, laneKey, cause).finally(() => pending.delete(laneKey));
  pending.set(laneKey, end);
  return end;
};

const unconfirmed = (detail: string): LaneEndReply => ({ outcome: "unconfirmed", detail });

const endLocked = async (deps: FlowDeps, laneKey: string, cause: LaneEndCause): Promise<LaneEndReply> => {
  if (!LANE_KEY.test(laneKey)) return { outcome: "failed", detail: "The lane key is malformed" };
  const listed = await deps.registry.read(laneKey);
  if (!listed || statusOf(listed) === "closed") return { outcome: "ended" };
  const unlock = listed.webManual ? manualLock(deps, listed) : () => {};
  if (!unlock) return unconfirmed(`Another manual lane operation for ${manualSubject(listed)} is still running`);
  if (cause === "owner") {
    try {
      // Before the claim is held below: this close is the claim's own.
      if (await endWait(deps, listed)) {
        deps.laneEnded?.({ laneKey, task: null }, cause);
        unlock();
        return { outcome: "ended" };
      }
    } catch (e) {
      unlock();
      return unconfirmed(errLine(e));
    }
  }
  const releaseClaim = holdClaim(deps.registry, laneKey);
  try {
    const lane = await deps.registry.read(laneKey);
    if (!lane || statusOf(lane) === "closed") return { outcome: "ended" };
    if (cause === "exited" && !await manualTerminalGone(deps, lane)) {
      return unconfirmed(`The agent's exit from lane ${laneKey} could not be confirmed`);
    }
    const helper = await endMergeLanes(deps, lane, cause);
    if (helper) return helper;
    const claimed = await claimedPulls(deps, lane);
    if (typeof claimed === "object") return unconfirmed(claimed.unknown);
    const reason = cause === "owner" ? "ended by its owner" : "ended once its agent exited";
    const closed = await closeLane(deps, lane, `lane ${reason}`, {
      force: true, preserveWork: true, ...(claimed === "merged" ? { finishTask: true } : { cancelled: { reason, by: cause } }),
    });
    if (!closed.closed) return unconfirmed(closed.lines.at(-1) ?? "The lane close could not be confirmed");
    if (claimed === "merged") deps.laneEnded?.({ laneKey, task: null }, cause);
    return { outcome: "ended" };
  } catch (e) {
    return unconfirmed(errLine(e));
  } finally {
    releaseClaim();
    unlock();
  }
};

/** Ends the open merge lanes that would still merge the pull requests of `lane`; the reply of one that did not end. */
const endMergeLanes = async (deps: FlowDeps, lane: Lane, cause: LaneEndCause): Promise<LaneEndReply | undefined> => {
  const keys = new Set((lane.claim?.pulls ?? []).map(mergeLaneKey));
  for (const other of await deps.registry.open()) {
    if (other.key === lane.key || !keys.has(other.key)) continue;
    const reply = await endLane(deps, other.key, cause);
    if (reply.outcome !== "ended") return reply;
  }
  return undefined;
};

/** Whether the pull requests of the lane's standing claim are all merged, or why that cannot be told now. */
const claimedPulls = async (deps: FlowDeps, lane: Lane): Promise<"merged" | "open" | { readonly unknown: string }> => {
  if (statusOf(lane) !== "done-claimed" && statusOf(lane) !== "verified-done") return "open";
  const merging = await withOperations(deps, async (store) => store.list({ lane: lane.key, states: OPEN_STATES }).some((op) => op.action === "merge"));
  if (merging) return { unknown: "The lane's pull request is being merged right now; try again in a moment" };
  const pulls = await readClaimedPulls(deps, lane);
  if (pulls.includes(undefined)) return { unknown: "The lane's pull request could not be read from GitHub; try again in a moment" };
  return pulls.length > 0 && pulls.every((pull) => pull?.state === "MERGED") ? "merged" : "open";
};

const manualTerminalGone = async (deps: Pick<FlowDeps, "ops">, lane: Lane): Promise<boolean> => {
  if (!lane.pane || lane.recoveryPending || lane.launchUnconfirmed) return false;
  try { await deps.ops.webTerminal(lane, lane.pane); return false; }
  catch (e) { return webTerminalGone(e, lane.key); }
};

/** Reconcile exited agents even when no browser had the terminal open. */
export const sweepManualLanes = async (deps: FlowDeps): Promise<string[]> => {
  await Promise.all((await deps.registry.open()).map(async (lane) => {
    if (lane.webManual && await deps.ops.connected(lane.machine) && await manualTerminalGone(deps, lane)) {
      await endLane(deps, lane.key, "exited");
    }
  }));
  return [];
};
