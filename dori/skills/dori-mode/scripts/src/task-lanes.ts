import type { TaskLanesReply, TaskLanesRequest } from "../../../../../src/lib/api.ts";
import type { FlowDeps } from "./done-flow.ts";
import { LIVE_LANE_STATUSES } from "./lane-toodo.ts";
import { pauseLane, resumeLane } from "./pause.ts";
import { type Lane, statusOf } from "./registry.ts";

/*
 * Pause and Resume pressed on a task in the web app, for the open lanes that work on it. The core asks before it changes
 * the task's status, so a task never shows as paused while its lane works on, nor in progress while its lane stays
 * paused. The core pauses the task once this answers `done`; `resumeLane` puts it back in progress itself. A task paused
 * any other way (a new prerequisite, `pause_task` over MCP, a wait) does not come here, and its lane keeps working.
 */

const failed = async (deps: FlowDeps, lane: Lane, detail: string): Promise<TaskLanesReply> =>
  ({ outcome: "failed", cause: (await deps.ops.connected(lane.machine)) ? "unconfirmed" : "unreachable", laneKey: lane.key, detail });

/**
 * Pauses every lane at work on `task`. One that already counts as paused is paused again: an earlier pause may have left
 * its turn running. A lane that claimed done has no turn to stop and its pull request would still be merged, so such a
 * task is `finished` rather than paused.
 */
const pauseTaskLanes = async (deps: FlowDeps, lanes: readonly Lane[]): Promise<TaskLanesReply> => {
  const starting = lanes.find((lane) => lane.launchReservation);
  if (starting) return failed(deps, starting, `lane ${starting.key} is still starting`);
  const targets = lanes.filter((lane) => LIVE_LANE_STATUSES.has(statusOf(lane)) || statusOf(lane) === "paused");
  if (targets.length === 0) return lanes.length === 0 ? { outcome: "none" } : { outcome: "finished", laneKey: lanes[0]!.key };
  for (const lane of targets) {
    const { code, lines } = await pauseLane(deps, lane, "Paused in the app", "owner");
    if (code === 0) continue;
    const now = await deps.registry.read(lane.key);
    // Closed or claimed done while it was being paused.
    if (!now || statusOf(now) === "closed") continue;
    if (code === 2) return { outcome: "finished", laneKey: lane.key };
    return failed(deps, lane, lines.join("; "));
  }
  return { outcome: "done" };
};

/** Has every paused lane of `task` go on; `none` when no lane is paused, so only the task's status is to change. */
const resumeTaskLanes = async (deps: FlowDeps, lanes: readonly Lane[]): Promise<TaskLanesReply> => {
  const paused = lanes.filter((lane) => statusOf(lane) === "paused" && !lane.launchReservation);
  if (paused.length === 0) return { outcome: "none" };
  for (const lane of paused) {
    const { code, lines } = await resumeLane(deps, lane, "Resumed in the app", undefined, "owner");
    // 2: the lane went on, or closed, by other means meanwhile.
    if (code === 3) return failed(deps, lane, lines.join("; "));
  }
  return { outcome: "done" };
};

export const moveTaskLanes = async (deps: FlowDeps, { op, task }: TaskLanesRequest): Promise<TaskLanesReply> => {
  const lanes = (await deps.registry.open()).filter((lane) => lane.task === task && statusOf(lane) !== "closed" && !lane.finished);
  return op === "pause" ? pauseTaskLanes(deps, lanes) : resumeTaskLanes(deps, lanes);
};
