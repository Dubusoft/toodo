import type { Database } from "bun:sqlite";
import { isReady } from "../domain/dag.ts";
import { taskId, workspaceId } from "../domain/model.ts";
import type { TaskId, TaskResolution, WorkspaceId } from "../domain/model.ts";
import type { TaskStatus } from "../domain/status.ts";
import type { Storage } from "./storage.ts";
import { allTasks, withDependencyErrors } from "./task-query.ts";
import { invalidData, parseTaskStatus } from "./task-rows.ts";
import { LIVE_PREREQUISITE } from "./task-sql.ts";

export type StatusCursor = { readonly statusChange: number; readonly adoption: number };
export type StatusChange = {
  readonly id: number; readonly task: TaskId; readonly workspace: WorkspaceId;
  readonly from: TaskStatus | null; readonly to: TaskStatus; readonly at: number;
};
export type ReadyTask = {
  readonly task: TaskId; readonly workspace: WorkspaceId; readonly unblockedBy: TaskId; readonly at: number;
};
export type StatusChanges = {
  readonly changes: readonly StatusChange[]; readonly ready: readonly ReadyTask[]; readonly cursor: StatusCursor;
};

/** Records a move of a task to `status`, which ends its wait and answers its resume request; a move to done records the
 * resolution it ended with. */
export function recordEvent(db: Database, event: {
  readonly task: TaskId; readonly status: TaskStatus; readonly at: number; readonly reason?: string | null;
  readonly resolution?: TaskResolution;
}): void {
  db.run("INSERT INTO task_events (task_id, status, resolution, at, reason) VALUES (?1, ?2, ?3, ?4, ?5)",
    [event.task, event.status, event.resolution ?? null, event.at, event.reason ?? null]);
  db.run("UPDATE tasks SET wait_until = NULL, wait_status = NULL WHERE id = ?1 AND wait_until IS NOT NULL",
    [event.task]);
  db.run("UPDATE tasks SET resume_requested_at = NULL WHERE id = ?1 AND resume_requested_at IS NOT NULL", [event.task]);
  if (event.status === "in_progress" || event.status === "done") closeBlockers(db, event.task, event.at);
  if (event.status === "done") closeDependencyBlockers(db, { prerequisite: event.task }, event.at);
}

/** Resolves the open blockers of `task`, whose work goes on or is over. */
export function closeBlockers(db: Database, task: TaskId, at: number): void {
  db.run("UPDATE task_notes SET closed_at = ? WHERE task_id = ? AND kind = 'blocker' AND closed_at IS NULL", [at, task]);
}

/** A server blocker records unmet prerequisites, including after a wait. For pre-92 notes require
 * the matching pause event as well as its text: a person could have written the same words. */
export function closeDependencyBlockers(
  db: Database, affected: { prerequisite: TaskId } | { task: TaskId } | { archivedWorkspace: WorkspaceId }, at: number,
): void {
  const [condition, id] = "task" in affected
    ? ["b.task_id = ?1", affected.task]
    : "prerequisite" in affected
      ? ["b.task_id IN (SELECT task_id FROM task_dependencies WHERE depends_on_id = ?1)", affected.prerequisite]
      // The workspace's own tasks went with their prerequisites and come back with them, still waiting.
      : [`b.task_id IN (SELECT e.task_id FROM task_dependencies e JOIN tasks t ON t.id = e.task_id
          JOIN tasks p ON p.id = e.depends_on_id WHERE p.workspace_id = ?1 AND t.workspace_id <> ?1)`,
        affected.archivedWorkspace];
  db.run(`UPDATE task_notes AS b SET closed_at = ?2
    WHERE ${condition} AND b.kind = 'blocker' AND b.closed_at IS NULL
      AND (b.author = 'toodo' OR (b.author IS NULL AND EXISTS (
        SELECT 1 FROM task_events e WHERE e.task_id = b.task_id AND e.at = b.at AND e.status = 'planned'
          AND e.reason GLOB 'Waiting on *' AND b.body = 'Paused: w' || substr(e.reason, 2))))
      AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks prerequisite ON prerequisite.id = d.depends_on_id
        WHERE d.task_id = b.task_id AND prerequisite.status <> 'done' AND ${LIVE_PREREQUISITE})`, [id, at]);
}

export function statusCursor(storage: Storage): StatusCursor {
  const row = storage.db.query<StatusCursor, []>(`
    SELECT (SELECT coalesce(max(id), 0) FROM task_events) AS statusChange,
           (SELECT coalesce(max(id), 0) FROM task_adoptions) AS adoption
  `).get();
  if (row === null) throw invalidData("status cursor query returned no row");
  return row;
}

type EventRow = {
  readonly id: number; readonly task_id: number; readonly workspace_id: number;
  readonly status: string; readonly at: number; readonly previous: string | null;
};
type AdoptionRow = { readonly id: number; readonly task_id: number; readonly at: number };
type Finish = { readonly at: number; readonly kind: 0 | 1; readonly id: number; readonly task: TaskId };

function compareFinishes(a: Finish, b: Finish): number {
  return a.at - b.at || a.kind - b.kind || a.id - b.id;
}

export function statusChangesAfter(storage: Storage, after: StatusCursor): StatusChanges {
  const { db } = storage;
  return storage.transaction(() => {
    const cursor = statusCursor(storage);
    const changes = db.query<EventRow, [number]>(`
      SELECT e.id, e.task_id, t.workspace_id, e.status, e.at,
             (SELECT p.status FROM task_events p WHERE p.task_id = e.task_id
              AND p.id < e.id ORDER BY p.id DESC LIMIT 1) AS previous
      FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE e.id > ?1 ORDER BY e.id
    `).all(after.statusChange).map(({ id, task_id, workspace_id, status, at, previous }): StatusChange => ({
      id, task: taskId(task_id), workspace: workspaceId(workspace_id),
      from: previous === null ? null : parseTaskStatus(previous), to: parseTaskStatus(status), at,
    }));
    // No adoption is recorded anymore, since every resolution of a done task releases its dependents; the rows an
    // older server recorded after `after` are still announced.
    const adoptions = db.query<AdoptionRow, [number]>(`
      SELECT id, task_id, at FROM task_adoptions WHERE id > ?1 ORDER BY id
    `).all(after.adoption);
    const finished = new Map<TaskId, Finish>();
    for (const finish of [
      ...changes.filter(({ to }) => to === "done").map(({ task, at, id }) => ({ task, at, id, kind: 0 } as const)),
      ...adoptions.map(({ task_id, at, id }) => ({ task: taskId(task_id), at, id, kind: 1 } as const)),
    ]) {
      const previous = finished.get(finish.task);
      if (previous === undefined || compareFinishes(finish, previous) > 0) finished.set(finish.task, finish);
    }
    if (finished.size === 0) return { changes, ready: [], cursor };
    const tasks = allTasks(db);
    const ready: { readonly finish: Finish; readonly readyTask: ReadyTask }[] = [];
    for (const task of tasks) {
      if (task.status !== "planned") continue;
      let last: Finish | undefined;
      for (const prerequisite of task.dependsOn) {
        const finish = finished.get(prerequisite);
        if (finish !== undefined && (last === undefined || compareFinishes(finish, last) > 0)) last = finish;
      }
      if (last !== undefined && withDependencyErrors(() => isReady(tasks, task.id))) {
        ready.push({ finish: last, readyTask: {
          task: task.id, workspace: task.workspaceId, unblockedBy: last.task, at: last.at,
        } });
      }
    }
    ready.sort((a, b) => compareFinishes(a.finish, b.finish) || a.readyTask.task - b.readyTask.task);
    return { changes, ready: ready.map(({ readyTask }) => readyTask), cursor };
  }, "deferred");
}
