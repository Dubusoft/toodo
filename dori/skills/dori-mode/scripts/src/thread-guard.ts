import { toodoRef, type ToodoChat, type ToodoPlace, type ToodoTaskLink, type ToodoThreadState } from "./messenger/toodo-chat.ts";

/**
 * Why the lead may not post at, or bind a lane to, Toodo chat place `place`; undefined when it may. A thread the owner
 * closed is refused (reopening it would undo the owner's close), and so is the thread of a done task unless the post
 * answers an owner message there (`answering`). `ownTask` is the lane's task: its own thread is always allowed. The
 * refusal names the threads of the done task's unfinished follow-up tasks, or how to make one, as where to post instead.
 */
export const threadRefusal = async (
  chat: Pick<ToodoChat, "threads" | "taskLinks">, place: ToodoPlace, use: { readonly answering: boolean; readonly ownTask?: number },
): Promise<string | undefined> => {
  if (place.kind !== "thread") return undefined;
  const threads = await chat.threads();
  const thread = threads.find((t) => t.id === place.id);
  if (!thread || (use.ownTask !== undefined && thread.taskId === use.ownTask)) return undefined;
  const closed = thread.status !== "open";
  const task = thread.taskId === undefined ? undefined : await chat.taskLinks(thread.taskId);
  const done = task?.status === "done";
  if (!closed && (!done || use.answering)) return undefined;
  const ref = toodoRef(place);
  const why = closed
    ? `${ref} is closed${task ? ` (task #${task.id})` : ""}: the owner closed it, so do not reopen it`
    : `${ref} is the thread of task #${task?.id}, which is done${task?.resolution ? ` (${task.resolution})` : ""}`;
  return `${why}; ${task ? followUpAdvice(task.id, task.followUps, threads) : "post in the thread of the task that carries the work on, or in a channel"}`;
};

const followUpAdvice = (taskId: number, followUps: readonly ToodoTaskLink[], threads: readonly ToodoThreadState[]): string => {
  const open = followUps.filter((t) => t.status !== "done").flatMap((t) => {
    const thread = threads.find((th) => th.taskId === t.id);
    if (!thread) return [`#${t.id} (no thread yet: create_thread with task_id ${t.id})`];
    return thread.status === "open" ? [`#${t.id} at toodo:thread/${thread.id}`] : [];
  });
  return open.length
    ? `post in the thread of the follow-up task that carries the work on: ${open.join(", ")}`
    : `create the follow-up task in Toodo (depends_on ${taskId} or related to it), create_thread with its task_id, and post there`;
};
