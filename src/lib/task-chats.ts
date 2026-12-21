import type { ChatThread, Task } from "@/lib/bindings";
import type { SupervisorLane } from "@/lib/supervisor-status";

/** Whether `thread` waits on a person's answer to a decision or request the agent posted in it. */
export function awaitsAnswer(thread: ChatThread): boolean {
  return thread.awaitingAt !== null;
}

/**
 * Whether `thread`, task `task`'s, is finished: the task is done and the thread waits on no answer, which the owner
 * must still be able to give, so it takes no more messages.
 */
export function finishedThread(task: Pick<Task, "status"> | undefined, thread: ChatThread): boolean {
  return task?.status === "done" && !awaitsAnswer(thread);
}

/** The threads that wait on a person's answer, the longest waiting first. */
export function waitingThreads(threads: readonly ChatThread[]): ChatThread[] {
  return threads.filter(awaitsAnswer).sort((a, b) => (a.awaitingAt ?? 0) - (b.awaitingAt ?? 0) || a.id - b.id);
}

/**
 * Which lanes wait on the owner's answer, given the chat's `threads`: a lane whose screen shows a question or approval
 * prompt (`asking`), and one whose task's thread waits on the answer to a decision or request posted in it.
 */
export function lanesAwaitingAnswer(threads: readonly ChatThread[]): (lane: Pick<SupervisorLane, "asking" | "task">) => boolean {
  const waiting = new Set(waitingThreads(threads).flatMap((thread) => (thread.taskId === null ? [] : [thread.taskId])));
  return (lane) => lane.asking === true || (lane.task !== null && waiting.has(lane.task));
}

/**
 * The open lane of `thread`'s task among the `open` lanes, a working one first (the choice of a task's details), or
 * `undefined` for a thread without a task or a task with no open lane.
 */
export function laneOfThread(thread: Pick<ChatThread, "taskId">, open: readonly SupervisorLane[]): SupervisorLane | undefined {
  if (thread.taskId === null) return undefined;
  const lanes = open.filter((lane) => lane.task === thread.taskId);
  return lanes.find((lane) => (lane.status ?? "working") === "working") ?? lanes[0];
}

/** The lane a task is worked on in, from its `lane:<key>` ref. */
export function laneOf(task: Task): string | null {
  const ref = task.refs.find((candidate) => candidate.startsWith("lane:") && candidate.length > "lane:".length);
  return ref === undefined ? null : ref.slice("lane:".length);
}

/** The key of a lane the web app opened for a manual start (`startManualLane`), as opposed to an autopilot lane. */
const MANUAL_LANE_KEY = /^wm-\d{1,15}-[0-9a-f]{10}$/;

/** Whether `task` carries the ref of an autopilot (non-manual) lane, which resumes the task by itself when paused. */
export function hasAutopilotLane(task: Task): boolean {
  const lane = laneOf(task);
  return lane !== null && !MANUAL_LANE_KEY.test(lane);
}

