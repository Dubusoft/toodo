import type { Database } from "bun:sqlite";
import type { NewCriterion } from "../domain/criteria.ts";
import { taskId } from "../domain/model.ts";
import type { DecidedBy, NoteAuthor, NoteKind, Task, TaskId, TaskNote } from "../domain/model.ts";
import { insertCriteria } from "./criteria.ts";
import { StorageError } from "./errors.ts";
import { linkRelated } from "./search.ts";
import type { Storage } from "./storage.ts";
import { insertDependency } from "./task-dependencies.ts";
import { recordEvent } from "./task-events.ts";
import { dependencyGraph, requireTask, withDependencyErrors } from "./task-query.ts";

export type NewTask = Pick<Task, "workspaceId" | "taskType" | "title" | "description" | "estimate" | "dueDate"> & {
  readonly autopilot: boolean;
  readonly criteria: readonly NewCriterion[];
};

export type PlanLink =
  | { readonly kind: "existing"; readonly id: TaskId }
  | { readonly kind: "new"; readonly index: number };

export type NewPlanTask = {
  readonly task: NewTask;
  readonly labels: readonly string[];
  readonly refs: readonly string[];
  readonly dependsOn: readonly PlanLink[];
  readonly related: readonly PlanLink[];
};

function insertTask(db: Database, input: NewTask, at: number): TaskId {
  const result = db.run(`INSERT INTO tasks (workspace_id, type, title, description, status,
      estimate_unit, estimate_amount, due_date, autopilot, autopilot_at)
    SELECT id, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 FROM workspaces
    WHERE id = ?1 AND archived_at IS NULL`,
    [input.workspaceId, input.taskType, input.title, input.description, "planned",
    input.estimate?.unit ?? null, input.estimate?.amount ?? null, input.dueDate?.toString() ?? null,
    Number(input.autopilot), input.autopilot ? at : null]);
  if (result.changes === 0) throw new StorageError({ kind: "workspace_not_found", workspace: input.workspaceId });
  const id = taskId(Number(result.lastInsertRowid));
  recordEvent(db, { task: id, status: "planned", at });
  insertCriteria(db, id, input.criteria);
  return id;
}

export function createTask(storage: Storage, input: NewTask): Task {
  const { db } = storage;
  const at = storage.now();
  return storage.transaction(() => requireTask(db, insertTask(db, input, at)), "deferred");
}

function resolveLink(link: PlanLink, ids: readonly TaskId[]): TaskId {
  switch (link.kind) {
    case "existing": return link.id;
    case "new": {
      const id = ids[link.index];
      if (id === undefined) throw new StorageError({ kind: "plan_link_out_of_range", index: link.index, tasks: ids.length });
      return id;
    }
    default: return link satisfies never;
  }
}

function writeLabels(db: Database, id: TaskId, labels: readonly string[]): void {
  for (const label of labels) {
    db.run("INSERT OR IGNORE INTO task_labels (task_id, label) VALUES (?1, ?2)", [id, label]);
  }
}

export function writeRefs(db: Database, id: TaskId, refs: readonly string[]): void {
  db.run("DELETE FROM task_refs WHERE task_id = ?1", [id]);
  const insert = db.query("INSERT INTO task_refs (task_id, position, ref) VALUES (?1, ?2, ?3)");
  refs.forEach((ref, position) => insert.run(id, position, ref));
}

export function createTasks(storage: Storage, plan: readonly NewPlanTask[]): Task[] {
  const { db } = storage;
  const at = storage.now();
  return storage.transaction(() => {
    const items = plan.map((item) => {
      const id = insertTask(db, item.task, at);
      writeLabels(db, id, item.labels);
      if (item.refs.length > 0) writeRefs(db, id, item.refs);
      return { item, id };
    });
    const ids = items.map(({ id }) => id);
    const graph = dependencyGraph(db);
    for (const { item, id } of items) {
      for (const link of item.dependsOn) {
        const prerequisite = resolveLink(link, ids);
        withDependencyErrors(() => graph.add(id, prerequisite));
        insertDependency(db, id, prerequisite);
      }
      for (const link of item.related) linkRelated(db, id, resolveLink(link, ids));
    }
    return ids.map((id) => requireTask(db, id));
  }, "deferred");
}

/** Writes the editable fields of `task`; taking it off autopilot drops its resume request. */
export function updateTask(storage: Storage, task: Task): void {
  const { changes } = storage.db.run(`UPDATE tasks
    SET type = ?2, title = ?3, description = ?4, estimate_unit = ?5, estimate_amount = ?6,
        due_date = ?7, autopilot = ?8, autopilot_at = ?9,
        resume_requested_at = CASE WHEN ?9 IS NULL THEN NULL ELSE resume_requested_at END WHERE id = ?1`,
    [task.id, task.taskType, task.title, task.description, task.estimate?.unit ?? null,
    task.estimate?.amount ?? null, task.dueDate?.toString() ?? null, Number(task.autopilotAt !== null),
    task.autopilotAt]);
  if (changes === 0) throw new StorageError({ kind: "task_not_found", task: task.id });
}

export function setTaskLabels(storage: Storage, id: TaskId, labels: readonly string[]): Task {
  const { db } = storage;
  return storage.transaction(() => {
    requireTask(db, id);
    db.run("DELETE FROM task_labels WHERE task_id = ?1", [id]);
    writeLabels(db, id, labels);
    return requireTask(db, id);
  }, "deferred");
}

export function setTaskRefs(storage: Storage, id: TaskId, refs: readonly string[]): Task {
  const { db } = storage;
  return storage.transaction(() => {
    requireTask(db, id);
    writeRefs(db, id, refs);
    return requireTask(db, id);
  }, "deferred");
}

export type NewNote = {
  readonly kind: NoteKind;
  readonly body: string;
  readonly author: NoteAuthor;
  readonly decidedBy?: DecidedBy | null;
  readonly supersedes?: number | null;
  readonly effectKey?: string | null;
};

function insertNote(db: Database, id: TaskId, note: NewNote, at: number): number {
  const written = db.query<{ id: number }, [TaskId, NoteKind, string, number, NoteAuthor, DecidedBy | null, string | null]>(
    `INSERT INTO task_notes
    (task_id, kind, body, at, author, decided_by, effect_key)
    SELECT id, ?2, ?3, ?4, ?5, ?6, ?7 FROM tasks WHERE id = ?1 RETURNING id`,
  ).get(id, note.kind, note.body, at, note.author, note.decidedBy ?? null, note.effectKey ?? null);
  if (written === null) throw new StorageError({ kind: "task_not_found", task: id });
  return written.id;
}

/** Automatic note in the transaction that recorded the corresponding task change. */
export function addNote(db: Database, id: TaskId, note: Pick<TaskNote, "kind" | "body" | "at">): void {
  insertNote(db, id, { ...note, author: "toodo" }, note.at);
}

export type NoteWrite = { readonly task: Task; readonly note: TaskNote; readonly changed: boolean };

function noteRejected(problem: string): never {
  throw new StorageError({ kind: "note_rejected", problem });
}

export function writeTaskNote(storage: Storage, id: TaskId, input: NewNote): NoteWrite {
  const { db } = storage;
  return storage.transaction(() => {
    if (input.effectKey != null) {
      const existing = db.query<{ id: number }, [number, string]>(
        "SELECT id FROM task_notes WHERE task_id = ? AND effect_key = ?",
      ).get(id, input.effectKey);
      if (existing) {
        const task = requireTask(db, id);
        return { task, note: task.notes.find((n) => n.id === existing.id)!, changed: false };
      }
    }
    if (input.kind !== "decision" && (input.decidedBy != null || input.supersedes != null)) {
      noteRejected("only decisions take decided_by or supersedes; use kind decision or omit both fields");
    }
    const at = storage.now();
    const next = insertNote(db, id, input, at);
    if (input.supersedes != null) {
      // Bun's change count can include pending writes by the search index.
      const replaced = db.query(`UPDATE task_notes SET closed_at = ?1, closed_by = ?2
        WHERE task_id = ?3 AND id = ?4 AND id <> ?2 AND kind = 'decision' AND closed_at IS NULL
        RETURNING id`).get(at, next, id, input.supersedes);
      if (!replaced) {
        noteRejected(`note ${input.supersedes} is not an open decision of task ${id}; ` +
          `choose an open decision from get_task ${id} or omit supersedes to add a new decision`);
      }
    }
    const task = requireTask(db, id);
    return { task, note: task.notes.at(-1)!, changed: true };
  }, "immediate");
}

/** Adds a note the server words itself, such as the decision that keeps a removed criterion. */
export function addTaskNote(storage: Storage, id: TaskId, kind: Exclude<NoteKind, "blocker">, body: string): Task {
  return writeTaskNote(storage, id, { kind, body, author: "toodo" }).task;
}

export function closeTaskNote(storage: Storage, id: TaskId, noteId: number, text: string | null = null): TaskNote {
  return storage.transaction(() => {
    const note = requireTask(storage.db, id).notes.find((n) => n.id === noteId);
    if (!note) {
      noteRejected(`task ${id} has no note with id ${noteId}; pass the id of one of its notes from get_task ${id} ` +
        "(noteId in a receipt is a position; note.id is the id)");
    }
    if (note.kind === "progress") {
      noteRejected(`progress notes cannot be closed; choose an open blocker or decision from get_task ${id}`);
    }
    const written = storage.db.query<Pick<TaskNote, "closedAt" | "closedNote">, [number, string | null, number]>(
      `UPDATE task_notes SET closed_at = ?, closed_note = ? WHERE id = ? AND closed_at IS NULL
       RETURNING closed_at AS closedAt, closed_note AS closedNote`,
    ).get(storage.now(), text, noteId);
    if (written === null) {
      noteRejected(`note ${noteId} is already closed; use get_task ${id} to see its resolution or add a new note`);
    }
    return { ...note, ...written };
  }, "immediate");
}
