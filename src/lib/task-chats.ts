import type { ChatThread, Task, TaskId, Timestamp } from "@/lib/bindings";

/** A task the chat lists, with its thread once it has one. */
export type TaskChat = { task: Task; thread: ChatThread | null };

/** The tasks the chat lists under its default room. */
export type TaskChats = {
  /** Tasks waiting for a person: in review (unless Dori's supervisor is still due to close it by itself), or with their thread waiting on an answer (a decision or request). */
  needsAnswer: TaskChat[];
  /** The Opened tasks, those really in progress: in progress with a lane, or in review with a lane that the supervisor is still due to close (merge, complete, or conclude) by itself. */
  inProgress: TaskChat[];
};

/** Whether `thread` waits on a person's answer to a decision or request the agent posted in it. */
export function awaitsAnswer(thread: ChatThread): boolean {
  return thread.awaitingAt !== null;
}

/** The threads that wait on a person's answer, the longest waiting first. */
export function waitingThreads(threads: readonly ChatThread[]): ChatThread[] {
  return threads.filter(awaitsAnswer).sort((a, b) => (a.awaitingAt ?? 0) - (b.awaitingAt ?? 0) || a.id - b.id);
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

/**
 * Seconds after a lane's task moved to review that the supervisor may take to merge its PR before
 * it counts as stalled: Dori waits up to 60 minutes for the merge (mergeWaitMaxMin), plus 15
 * minutes of slack (mergeStallMin).
 */
export const mergeStalledAfterSeconds = 75 * 60;

/**
 * Seconds after a lane's task without a PR moved to review that the supervisor may take to complete
 * or conclude it from the lane's report before it counts as stalled: Dori closes it about 5
 * minutes after the claim (closeAfterMin), plus 10 minutes of slack.
 */
export const closeStalledAfterSeconds = 15 * 60;

/** Whether `task` has a pull request, from its `pr:<url>` ref. */
export function hasPullRequest(task: Task): boolean {
  return task.refs.some((ref) => ref.startsWith("pr:") && ref.length > "pr:".length);
}

/**
 * Whether `task` only waits for Dori's supervisor to close it by itself: it is in review and a
 * lane worked on it, so the supervisor merges the lane's PR once CI passes, or completes or
 * concludes a lane without a PR from its report, and nothing is left for a person to do. Once that
 * has taken longer than `mergeStalledAfterSeconds` (with a PR) or `closeStalledAfterSeconds`
 * (without one) since the task moved to review, it counts as stalled and the task needs a person
 * again.
 */
export function awaitsSupervisor(task: Task, now: Timestamp): boolean {
  if (task.status !== "in_review" || laneOf(task) === null) return false;
  const reviewedAt = task.milestones.lastReviewAt ?? task.milestones.reviewAt;
  if (reviewedAt === null || reviewedAt === undefined) return false;
  return now - reviewedAt <= (hasPullRequest(task) ? mergeStalledAfterSeconds : closeStalledAfterSeconds);
}

/** When `task` last changed: its latest status change or note. */
function lastUpdateOf(task: Task): number {
  return Math.max(0, ...task.timeline.map((event) => event.at), ...task.notes.map((note) => note.at));
}

/** When a chat was last active: its thread's latest message, else its task's latest update. */
function activityOf(chat: TaskChat): number {
  return chat.thread?.lastMessageAt ?? lastUpdateOf(chat.task);
}

/** The latest activity first, then the newest task. */
function byActivity(a: TaskChat, b: TaskChat): number {
  return activityOf(b) - activityOf(a) || b.task.id - a.task.id;
}

/**
 * The tasks the chat lists with their threads: those that need an answer, and the Opened ones, the
 * in-progress ones a lane works on plus in-review lane ones the supervisor is still due to close.
 * Any other unfinished task (planned, paused, waiting, or in progress without a lane) is not listed:
 * its open thread is archived instead. Finished tasks are never listed.
 */
export function taskChats(tasks: readonly Task[], threads: readonly ChatThread[], now: Timestamp): TaskChats {
  const threadOf = new Map<TaskId, ChatThread>();
  for (const thread of threads) {
    if (thread.taskId !== null) threadOf.set(thread.taskId, thread);
  }
  const chats: TaskChats = { needsAnswer: [], inProgress: [] };
  for (const task of tasks) {
    if (task.status === "done") continue;
    const chat = { task, thread: threadOf.get(task.id) ?? null };
    if (chat.thread !== null && awaitsAnswer(chat.thread)) {
      chats.needsAnswer.push(chat);
    } else if (task.status === "in_review") {
      (awaitsSupervisor(task, now) ? chats.inProgress : chats.needsAnswer).push(chat);
    } else if (task.status === "in_progress" && laneOf(task) !== null) {
      chats.inProgress.push(chat);
    }
  }
  chats.needsAnswer.sort(byActivity);
  chats.inProgress.sort(byActivity);
  return chats;
}
