// Pause and Resume of a task in the web app. A task with a lane at work pauses only once the supervisor has stopped that
// lane, and a paused lane goes on before its task is in progress again; when either cannot be confirmed the task keeps
// its status and the command fails with the reason, so the app shows what is true and the user can try again.

import type { CommandErrorCode, TaskLanesReply, TaskLanesRequest } from "../../../src/lib/api.ts";
import { asyncCommand, CommandError } from "../commands/errors.ts";
import * as tasks from "../commands/tasks.ts";
import { type Reply, task as taskView } from "../commands/types.ts";
import { type Task, taskId } from "../domain/model.ts";
import { requireTask } from "../storage/task-query.ts";
import type { LaneBridge } from "./lane-terminal.ts";
import type { Services } from "./services.ts";

const failure = (op: TaskLanesRequest["op"], cause: "unreachable" | "unconfirmed"): CommandErrorCode =>
  cause === "unreachable" ? "laneUnreachable" : op === "pause" ? "laneNotPaused" : "laneNotResumed";

/** Has the supervisor pause or resume the lanes of `task`; throws unless they did or it has none to move. */
async function moveLanes(lanes: LaneBridge | null, op: TaskLanesRequest["op"], task: Task): Promise<void> {
  let reply: TaskLanesReply;
  try {
    if (lanes === null) throw new Error("this server runs no Dori supervisor");
    reply = await lanes.ofTask({ op, task: task.id });
  } catch (error) {
    // Without the supervisor nobody can tell whether a lane named on the task still works; a task without one has none.
    if (!task.refs.some((ref) => ref.startsWith("lane:"))) return;
    const why = error instanceof Error ? error.message : String(error);
    throw new CommandError("laneUnavailable", `task ${task.id} was not changed: its lane could not be asked to ${op} (${why}); try again once Dori runs`);
  }
  if (reply.outcome === "finished") {
    throw new CommandError("laneFinished", `task ${task.id} was not paused: lane ${reply.laneKey} finished its work and waits for its merge; message the lane to have it work on, or end it`);
  }
  if (reply.outcome === "failed") {
    throw new CommandError(failure(op, reply.cause), `task ${task.id} was not changed: its lane did not ${op} (${reply.detail}); try again`);
  }
}

/** `pause_task` of the app: stops the task's lanes, then pauses the task. */
export const pauseTask = asyncCommand(async (s: Services, lanes: LaneBridge | null, id: number): Promise<Reply<"pauseTask">> => {
  const task = requireTask(s.storage.db, taskId(id));
  if (task.status !== "planned") {
    await moveLanes(lanes, "pause", task);
    const now = requireTask(s.storage.db, task.id);
    // Paused by something else, such as a new prerequisite, while its lanes stopped.
    if (now.status === "planned") return taskView(now);
  }
  return tasks.pauseTask(s.storage, id);
});

/** `start_task` of the app: a paused task's paused lanes go on, then the task is in progress. */
export const startTask = asyncCommand(async (
  s: Services, lanes: LaneBridge | null, id: number, reason: string | null, refs: string[] | null,
): Promise<Reply<"startTask">> => {
  const task = requireTask(s.storage.db, taskId(id));
  if (lanes !== null && task.status === "planned" && task.timeline.some((event) => event.status === "in_progress")) {
    s.storage.ensureReady(task.id);
    await moveLanes(lanes, "resume", task);
    // The supervisor puts the task of a lane that went on in progress itself.
    const now = requireTask(s.storage.db, task.id);
    if (now.status === "in_progress") return taskView(now);
  }
  return tasks.startTask(s.storage, id, reason, refs);
});
