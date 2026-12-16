import type { Lane } from "./registry.ts";

type TaskState = { readonly status: string };

/**
 * The refusal of `dori close <key>` for an autopilot lane whose Toodo task is not concluded (status not `done`), else
 * undefined. `taskId` is the task of the lane's launch attempt (undefined: not an autopilot lane, nothing to check); a
 * task Toodo no longer has does not block, and one that cannot be read refuses.
 */
export const closeTaskRefusal = async (
  lane: Pick<Lane, "key">,
  taskId: number | undefined,
  readTask: (id: number) => Promise<TaskState | undefined>,
): Promise<string | undefined> => {
  if (taskId === undefined) return undefined;
  const cancel = `dori close ${lane.key} --cancelled --reason TEXT`;
  let task: TaskState | undefined;
  try {
    task = await readTask(taskId);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return `CLOSE_TASK_UNREADABLE ${lane.key}: task #${taskId} could not be read from Toodo (${why}); check toodo-server with dori doctor and close again, or ${cancel}`;
  }
  if (task === undefined || task.status === "done") return undefined;
  return `CLOSE_TASK_OPEN ${lane.key}: autopilot task #${taskId} is ${task.status}, not concluded; conclude it in Toodo first (complete_task, or conclude_task with a note), then dori close ${lane.key} again, or give the lane up with ${cancel}`;
};
