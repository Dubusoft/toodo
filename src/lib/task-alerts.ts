import { isPermissionGranted, requestPermission, sendNotification } from "@/web/notification";
import type { Task, TaskStatus } from "@/lib/bindings";
import { currentMessages } from "@/lib/i18n";
import type { Messages } from "@/locales/en";
import { knowPushState, pageShows, type PushSettings } from "@/web/push";

/** `pushedAs`: the setting under which the server also pushes the change, if any. */
export type TaskAlert = { title: string; body: string; pushedAs: keyof PushSettings | null };

/** The setting under which the server pushes a task's move to `status` (see `server/src/push/alerts.ts`). */
const pushedAs: Record<TaskStatus, keyof PushSettings | null> = {
  planned: null,
  in_progress: "started",
  in_review: "completion",
  done: "finished",
};

/** A status by the task list's name for it; a done one by the alert's, which tells completed apart. */
function statusWord(status: TaskStatus, m: Messages): string {
  return status === "done" ? m.alerts.statuses.done : m.tasks.statuses[status];
}

function statusName(task: Task, m: Messages): string {
  if (task.status === "done" && task.resolution === "completed") return m.alerts.statuses.completed;
  return task.status === "done" && task.resolution === "not_adopted" ? m.tasks.statuses.not_adopted : statusWord(task.status, m);
}

function statusTitle(was: TaskStatus, task: Task, words: Messages["alerts"]): string {
  switch (task.status) {
    case "in_progress":
      return words.started;
    case "in_review":
      return words.awaitingCompletion;
    case "done":
      return task.resolution === "not_adopted" ? words.concluded : words.done;
    case "planned":
      return was === "in_progress" ? words.paused : words.changed;
  }
}

/**
 * One alert per task whose status changed between two snapshots. A task that is new in
 * `next` or gone from it raises none, so loading the list or creating a task is silent. They are
 * in the UI language at the time they are raised.
 */
export function taskStatusAlerts(
  previous: readonly Task[],
  next: readonly Task[],
  m: Messages = currentMessages(),
): TaskAlert[] {
  const before = new Map(previous.map((task) => [task.id, task.status]));
  return next.flatMap((task) => {
    const was = before.get(task.id);
    if (was === undefined || was === task.status) {
      return [];
    }
    return [
      {
        title: statusTitle(was, task, m.alerts),
        body: `#${task.id} ${task.title}: ${statusWord(was, m)} -> ${statusName(task, m)}`,
        pushedAs: pushedAs[task.status],
      },
    ];
  });
}

/**
 * Shows the alerts this device shows from the page (see `pageShows`) as browser notifications,
 * asking for permission only when there is one to show, so a device with notifications off is
 * never asked.
 */
export async function notify(alerts: readonly TaskAlert[]): Promise<void> {
  if (alerts.length === 0) {
    return;
  }
  await knowPushState();
  const shown = alerts.filter((alert) => pageShows(alert.pushedAs));
  if (shown.length === 0) {
    return;
  }
  const granted = (await isPermissionGranted()) || (await requestPermission()) === "granted";
  if (!granted) {
    return;
  }
  for (const alert of shown) {
    sendNotification(alert);
  }
}