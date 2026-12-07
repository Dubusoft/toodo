// The live tasks' statuses as the push notifications watch them: one query over the task
// rows, without the notes, events, criteria, labels, and refs a full task carries.

import type { Database } from "bun:sqlite";

import type { TaskId, TaskResolution } from "../domain/model.ts";
import type { TaskStatus } from "../domain/status.ts";
import { LIVE_TASK } from "./task-sql.ts";

/** A task as the watch sees it. */
export type WatchedTask = {
  readonly id: TaskId;
  readonly status: TaskStatus;
  readonly resolution: TaskResolution | null;
  readonly title: string;
};

/** Every live task's status, resolution, and title. The table's CHECK constraints keep
 * `status` and `resolution` to the domain's values. */
export function watchedTasks(db: Database): WatchedTask[] {
  return db.query<WatchedTask, []>(`SELECT t.id, t.status, t.resolution, t.title FROM tasks t WHERE ${LIVE_TASK}`).all();
}
