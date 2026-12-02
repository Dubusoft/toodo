// The sticky notes the owner posts for the lead, with the tasks each was registered as.

import { taskId, workspaceId, type WorkspaceId } from "../domain/model.ts";
import { chatThreadId } from "../domain/chat.ts";
import { debugString } from "../domain/rust.ts";
import {
  nextStickyNoteStatus,
  parseStickyNoteStatus,
  stickyNoteId,
  type StickyNote,
  type StickyNoteChange,
  type StickyNoteId,
  type StickyNoteStatus,
} from "../domain/sticky.ts";
import { StorageError } from "./errors.ts";
import type { Storage } from "./storage.ts";
import { getWorkspace } from "./workspaces.ts";

/** A note to post; `clientId` names it, so posting it again stores it once. */
export type NewStickyNote = Pick<StickyNote, "workspaceId" | "body" | "clientId">;

/** What the owner changes on a posted note: its body and workspace. */
export type StickyNoteEdit = Pick<StickyNote, "workspaceId" | "body">;

/** Which notes to list: the open ones, or a page of the closed ones before `before`. */
export type StickyNoteFilter = { readonly open: boolean; readonly before: StickyNoteId | null };

/** How many closed notes one list returns. */
export const CLOSED_PAGE = 50;

/** Why the owner's removal closed a note. */
export const REMOVED_BY_OWNER = "removed by owner";

type StickyNoteRow = {
  readonly id: number;
  readonly workspace_id: number | null;
  readonly body: string;
  readonly status: string;
  readonly client_id: string | null;
  readonly thread_id: number | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly taken_at: number | null;
  readonly closed_at: number | null;
  readonly close_note: string | null;
  /** The IDs of its tasks, comma separated, or `null` for none. */
  readonly task_ids: string | null;
};

const SELECT = `SELECT n.id, n.workspace_id, n.body, n.status, n.client_id, n.thread_id, n.created_at,
         n.updated_at, n.taken_at, n.closed_at, n.close_note,
         (SELECT group_concat(t.task_id, ',') FROM (SELECT task_id FROM sticky_note_tasks
            WHERE note_id = n.id ORDER BY task_id) AS t) AS task_ids
     FROM sticky_notes n`;

function stickyNote(row: StickyNoteRow): StickyNote {
  const status = parseStickyNoteStatus(row.status);
  if (status === null) {
    throw new StorageError({ kind: "invalid_data", reason: `unknown sticky note status ${debugString(row.status)}` });
  }
  return {
    id: stickyNoteId(row.id),
    workspaceId: row.workspace_id === null ? null : workspaceId(row.workspace_id),
    body: row.body,
    status,
    clientId: row.client_id,
    threadId: row.thread_id === null ? null : chatThreadId(row.thread_id),
    taskIds: row.task_ids === null ? [] : row.task_ids.split(",").map((id) => taskId(Number(id))),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    takenAt: row.taken_at,
    closedAt: row.closed_at,
    closeNote: row.close_note,
  };
}

export function getStickyNote(storage: Storage, id: StickyNoteId): StickyNote | null {
  const row = storage.db.query<StickyNoteRow, [number]>(`${SELECT} WHERE n.id = ?1`).get(id);
  return row === null ? null : stickyNote(row);
}

function requireStickyNote(storage: Storage, id: StickyNoteId): StickyNote {
  const note = getStickyNote(storage, id);
  if (note === null) throw new StorageError({ kind: "sticky_note_not_found", note: id });
  return note;
}

/** Refuses a change of the owner to a note the lead has already. */
function ownerChange(note: StickyNote, change: Extract<StickyNoteChange, "edit" | "remove">): StickyNoteStatus {
  const next = nextStickyNoteStatus(note.status, change);
  if (next === null) throw new StorageError({ kind: "sticky_note_not_posted", note: note.id, status: note.status });
  return next;
}

function ensureLiveWorkspace(storage: Storage, workspace: WorkspaceId | null): void {
  if (workspace !== null && getWorkspace(storage, workspace) === null) {
    throw new StorageError({ kind: "workspace_not_found", workspace });
  }
}

/** The open notes, oldest first, or a page of the closed ones, the latest posted first. */
export function listStickyNotes(storage: Storage, filter: StickyNoteFilter): StickyNote[] {
  if (filter.open) {
    return storage.db
      .query<StickyNoteRow, []>(`${SELECT} WHERE n.closed_at IS NULL ORDER BY n.id`)
      .all()
      .map(stickyNote);
  }
  return storage.db
    .query<StickyNoteRow, [number | null, number]>(
      `${SELECT} WHERE n.closed_at IS NOT NULL AND (?1 IS NULL OR n.id < ?1) ORDER BY n.id DESC LIMIT ?2`,
    )
    .all(filter.before, CLOSED_PAGE)
    .map(stickyNote);
}

/** Posts a note, for a live workspace or none. A note posted before with the same
 * `clientId` is returned as it is instead. */
export function createStickyNote(storage: Storage, input: NewStickyNote): StickyNote {
  return storage.transaction(() => {
    if (input.clientId !== null) {
      const row = storage.db.query<{ id: number }, [string]>("SELECT id FROM sticky_notes WHERE client_id = ?1").get(input.clientId);
      if (row !== null) return requireStickyNote(storage, stickyNoteId(row.id));
    }
    ensureLiveWorkspace(storage, input.workspaceId);
    const result = storage.db.run(
      `INSERT INTO sticky_notes (workspace_id, body, client_id, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?4)`,
      [input.workspaceId, input.body, input.clientId, storage.now()],
    );
    return requireStickyNote(storage, stickyNoteId(Number(result.lastInsertRowid)));
  }, "immediate");
}

/** Replaces the body and workspace of a posted note. */
export function updateStickyNote(storage: Storage, id: StickyNoteId, edit: StickyNoteEdit): StickyNote {
  return storage.transaction(() => {
    ownerChange(requireStickyNote(storage, id), "edit");
    ensureLiveWorkspace(storage, edit.workspaceId);
    storage.db.run(
      "UPDATE sticky_notes SET body = ?2, workspace_id = ?3, updated_at = ?4 WHERE id = ?1",
      [id, edit.body, edit.workspaceId, storage.now()],
    );
    return requireStickyNote(storage, id);
  }, "immediate");
}

/** Takes a posted note off the board: it is closed as dismissed, removed by the owner. */
export function removeStickyNote(storage: Storage, id: StickyNoteId): StickyNote {
  return storage.transaction(() => {
    const status = ownerChange(requireStickyNote(storage, id), "remove");
    const now = storage.now();
    storage.db.run(
      "UPDATE sticky_notes SET status = ?2, close_note = ?3, closed_at = ?4, updated_at = ?4 WHERE id = ?1",
      [id, status, REMOVED_BY_OWNER, now],
    );
    return requireStickyNote(storage, id);
  }, "immediate");
}
