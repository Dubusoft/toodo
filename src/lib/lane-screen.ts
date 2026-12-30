import type { TaskId, WorkspaceId } from "@/lib/bindings";

/**
 * A request to show lane `laneKey` on the Agents page's lane screen, the one place a lane's work shows: from a task's
 * details (Open work, a Start from this app, or a request to show the task's thread), where `task` is the lane's task,
 * named so that the screen can head the lane with it before the Dori status lists the lane, or once it no longer does.
 * `start` marks a lane a Start from this app just opened: the screen says it is starting until the status lists it
 * working, then takes control of its terminal once, as Take control does. `workspace` is the workspace of a lane the
 * owner just opened to work in without a task: its conversation shows at once, ready to type in.
 */
export type LaneScreenRequest = {
  readonly laneKey: string;
  readonly task: TaskId | null;
  readonly start: boolean;
  readonly workspace?: WorkspaceId;
};

const listeners = new Set<(request: LaneScreenRequest) => void>();
/** The requests not yet settled by the lane screen, by lane, so that the screen reads them after the move. */
const pending = new Map<string, LaneScreenRequest>();

/** Asks the app to show `request`'s lane on the Agents page (`listenForLaneScreen`), keeping the request for it. */
export function showLaneScreen(request: LaneScreenRequest): void {
  pending.set(request.laneKey, request);
  for (const listener of listeners) listener(request);
}

/** Calls `listener` with each request to show a lane; the app moves to the Agents page on it. Returns the unsubscribe. */
export function listenForLaneScreen(listener: (request: LaneScreenRequest) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The request to show lane `laneKey` that the lane screen has not settled yet, if any. */
export function laneScreenRequest(laneKey: string): LaneScreenRequest | undefined {
  return pending.get(laneKey);
}

/** Drops the request to show lane `laneKey` once the lane screen has done what it asked. */
export function settleLaneScreenRequest(laneKey: string): void {
  pending.delete(laneKey);
}
