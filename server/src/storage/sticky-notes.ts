// The sticky notes the owner posts for the lead, with the tasks each was registered as.

import { taskId, workspaceId, type TaskId, type WorkspaceId } from "../domain/model.ts";
import { chatThreadId, type ChatThreadId } from "../domain/chat.ts";
import { debugString } from "../domain/rust.ts";
import {
  EDIT_HOLD,
  nextStickyNoteStatus,
  POSTED_HOLD,
  parseStickyNoteStatus,
  stickyNoteId,
  type StickyNote,
  type StickyNoteChange,
  type StickyNoteId,
  type StickyNoteStatus,
} from "../domain/sticky.ts";
import { taskExists, threadPlace } from "./chat-places.ts";
import { StorageError } from "./errors.ts";
import type { Storage } from "./storage.ts";
import { getWorkspace } from "./workspaces.ts";

/** A note to post; `clientId` names it, so posting it again stores it once. Without
 * `autopilot` its tasks are created with autopilot on. */
export type NewStickyNote = Pick<StickyNote, "workspaceId" | "body" | "clientId"> & { readonly autopilot?: boolean };

/** What the owner changes on an open note: its body, workspace, and, when given, autopilot. */
export type StickyNoteEdit = Pick<StickyNote, "workspaceId" | "body"> & { readonly autopilot?: boolean };

/** Which notes to list: the open ones, or a page of the closed ones before `before`; with
 * `workspace`, only the notes posted for it. */
export type StickyNoteFilter = {
  readonly open: boolean;
  readonly before: StickyNoteId | null;
  readonly workspace?: WorkspaceId;
};

/** How the lead closes a note: registered as `tasks`, or dismissed without any, with `note`. */
export type StickyNoteClose = { readonly tasks: readonly TaskId[]; readonly note: string | null };

/** How many closed notes one list returns. */
export const CLOSED_PAGE = 50;

/** Why the owner's removal closed a note. */
export const REMOVED_BY_OWNER = "removed by owner";

/** Why the owner's edit of a note the lead has closed it: `note` carries the edited text. */
export function replacedBy(note: StickyNoteId): string {
  return `replaced by sticky note #${note}`;
}

type StickyNoteRow = {
  readonly id: number;
  readonly workspace_id: number | null;
  readonly body: string;
  readonly status: string;
  readonly client_id: string | null;
  readonly thread_id: number | null;
  readonly question: string | null;
  readonly answer: string | null;
  readonly answered_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly held_until: number | null;
  readonly taken_at: number | null;
  readonly closed_at: number | null;
  readonly close_note: string | null;
  readonly autopilot: number;
  /** The IDs of its tasks, comma separated, or `null` for none. */
  readonly task_ids: string | null;
};

const SELECT = `SELECT n.id, n.workspace_id, n.body, n.status, n.client_id, n.thread_id, n.question, n.answer,
         n.answered_at, n.created_at, n.updated_at, n.held_until, n.taken_at, n.closed_at, n.close_note, n.autopilot,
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
    question: row.question,
    answer: row.answer,
    answeredAt: row.answered_at,
    taskIds: row.task_ids === null ? [] : row.task_ids.split(",").map((id) => taskId(Number(id))),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    heldUntil: row.held_until,
    takenAt: row.taken_at,
    closedAt: row.closed_at,
    closeNote: row.close_note,
    autopilot: row.autopilot !== 0,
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

/** Refuses a change of the lead that does not apply to the note's status. */
function leadChange(note: StickyNote, change: Extract<StickyNoteChange, "take" | "ask" | "register" | "dismiss">): StickyNoteStatus {
  const next = nextStickyNoteStatus(note.status, change);
  if (next === null) {
    throw new StorageError({ kind: "sticky_note_not_open", note: note.id, status: note.status, change: change === "ask" ? "ask" : "close" });
  }
  return next;
}

/** Refuses a change of the owner to a note that is closed already, and an answer to an open
 * note the lead is not asking about. */
function ownerChange(note: StickyNote, change: Extract<StickyNoteChange, "edit" | "replace" | "remove" | "answer">): StickyNoteStatus {
  const next = nextStickyNoteStatus(note.status, change);
  if (next !== null) return next;
  if (note.closedAt === null && change === "answer") {
    throw new StorageError({ kind: "sticky_note_not_asking", note: note.id, status: note.status });
  }
  throw new StorageError({ kind: "sticky_note_closed", note: note.id, status: note.status });
}

/** Closes `note` with `status` and the close note `why` at `now`, and the chat thread it was
 * asked about in before questions moved to the board, if any, so that thread waits on nobody
 * any more. */
function closeNote(storage: Storage, note: StickyNote, status: StickyNoteStatus, why: string | null, now: number): void {
  storage.db.run(
    "UPDATE sticky_notes SET status = ?2, close_note = ?3, closed_at = ?4, updated_at = ?4 WHERE id = ?1",
    [note.id, status, why, now],
  );
  if (note.threadId !== null) {
    storage.db.run(
      `UPDATE chat_threads SET status = 'closed', closed_at = coalesce(closed_at, ?2), awaiting_at = NULL,
           awaiting_question = NULL
       WHERE id = ?1`,
      [note.threadId, now],
    );
  }
}

/** Inserts a posted note, held on the board until `heldUntil`, and returns its ID. */
function insertStickyNote(storage: Storage, input: NewStickyNote, heldUntil: number | null): StickyNoteId {
  const result = storage.db.run(
    `INSERT INTO sticky_notes (workspace_id, body, client_id, created_at, updated_at, held_until, autopilot)
     VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6)`,
    [input.workspaceId, input.body, input.clientId, storage.now(), heldUntil, input.autopilot ?? true],
  );
  return stickyNoteId(Number(result.lastInsertRowid));
}

function ensureLiveWorkspace(storage: Storage, workspace: WorkspaceId | null): void {
  if (workspace !== null && getWorkspace(storage, workspace) === null) {
    throw new StorageError({ kind: "workspace_not_found", workspace });
  }
}

/** The open notes, oldest first, or a page of the closed ones, the latest posted first. */
export function listStickyNotes(storage: Storage, filter: StickyNoteFilter): StickyNote[] {
  const workspace = filter.workspace ?? null;
  if (filter.open) {
    return storage.db
      .query<StickyNoteRow, [number | null]>(
        `${SELECT} WHERE n.closed_at IS NULL AND (?1 IS NULL OR n.workspace_id = ?1) ORDER BY n.id`,
      )
      .all(workspace)
      .map(stickyNote);
  }
  return storage.db
    .query<StickyNoteRow, [number | null, number, number | null]>(
      `${SELECT} WHERE n.closed_at IS NOT NULL AND (?1 IS NULL OR n.id < ?1)
         AND (?3 IS NULL OR n.workspace_id = ?3) ORDER BY n.id DESC LIMIT ?2`,
    )
    .all(filter.before, CLOSED_PAGE, workspace)
    .map(stickyNote);
}

/** The posted notes the lead has not received yet and the board no longer holds, oldest
 * first. With `take` they are marked taken in the same transaction, so a note posted or let
 * go meanwhile is either among them or left posted for the next take. */
export function pendingStickyNotes(storage: Storage, take: boolean): StickyNote[] {
  const posted = () =>
    storage.db
      .query<StickyNoteRow, [number]>(
        `${SELECT} WHERE n.status = 'posted' AND (n.held_until IS NULL OR n.held_until <= ?1) ORDER BY n.id`,
      )
      .all(storage.now())
      .map(stickyNote);
  if (!take) return posted();
  return storage.transaction(() => {
    const notes = posted();
    const now = storage.now();
    for (const note of notes) {
      storage.db.run("UPDATE sticky_notes SET status = ?2, held_until = NULL, taken_at = ?3, updated_at = ?3 WHERE id = ?1", [
        note.id,
        leadChange(note, "take"),
        now,
      ]);
    }
    return notes.map((note) => requireStickyNote(storage, note.id));
  }, "immediate");
}

/** The note asked about in `thread`, before questions moved to the board. */
export function stickyNoteOfThread(storage: Storage, thread: ChatThreadId): StickyNote {
  const row = storage.db.query<StickyNoteRow, [number]>(`${SELECT} WHERE n.thread_id = ?1`).get(thread);
  if (row !== null) return stickyNote(row);
  threadPlace(storage.db, thread);
  throw new StorageError({ kind: "chat_thread_without_sticky_note", thread });
}

/** Asks the owner `question` about a taken note on the board, where the owner answers it;
 * the note waits on the answer as `asking`. An earlier answer is cleared. */
export function askStickyNote(storage: Storage, id: StickyNoteId, question: string): StickyNote {
  return storage.transaction(() => {
    const status = leadChange(requireStickyNote(storage, id), "ask");
    storage.db.run(
      `UPDATE sticky_notes SET status = ?2, question = ?3, answer = NULL, answered_at = NULL, updated_at = ?4
       WHERE id = ?1`,
      [id, status, question, storage.now()],
    );
    return requireStickyNote(storage, id);
  }, "immediate");
}

/** Stores the owner's `answer` to the lead's question about an asking note and posts the
 * note again, held by nothing, so the next take hands it to the lead with the answer. */
export function answerStickyNote(storage: Storage, id: StickyNoteId, answer: string): StickyNote {
  return storage.transaction(() => {
    const status = ownerChange(requireStickyNote(storage, id), "answer");
    storage.db.run(
      `UPDATE sticky_notes SET status = ?2, answer = ?3, answered_at = ?4, held_until = NULL, updated_at = ?4
       WHERE id = ?1`,
      [id, status, answer, storage.now()],
    );
    return requireStickyNote(storage, id);
  }, "immediate");
}

/** Closes a taken or asking note: registered as `close.tasks`, or dismissed when there are
 * none. A chat thread it was asked about in before is closed with it and waits on nobody any
 * more. */
export function closeStickyNote(storage: Storage, id: StickyNoteId, close: StickyNoteClose): StickyNote {
  return storage.transaction(() => {
    const note = requireStickyNote(storage, id);
    const status = leadChange(note, close.tasks.length > 0 ? "register" : "dismiss");
    for (const task of close.tasks) taskExists(storage.db, task);
    const now = storage.now();
    for (const task of close.tasks) {
      storage.db.run("INSERT OR IGNORE INTO sticky_note_tasks (note_id, task_id) VALUES (?1, ?2)", [id, task]);
    }
    closeNote(storage, note, status, close.note, now);
    return requireStickyNote(storage, id);
  }, "immediate");
}

/** When the earliest hold on a posted note ends, after `now`, or `null` when none is held. */
export function nextStickyNoteRelease(storage: Storage): number | null {
  return storage.db
    .query<{ at: number | null }, [number]>(
      "SELECT min(held_until) AS at FROM sticky_notes WHERE status = 'posted' AND held_until > ?1",
    )
    .get(storage.now())?.at ?? null;
}

/** Posts a note, for a live workspace or none, held on the board for `POSTED_HOLD` so the
 * owner can still change it before the lead takes it. A note posted before with the same
 * `clientId` is returned as it is instead. */
export function createStickyNote(storage: Storage, input: NewStickyNote): StickyNote {
  return storage.transaction(() => {
    if (input.clientId !== null) {
      const row = storage.db.query<{ id: number }, [string]>("SELECT id FROM sticky_notes WHERE client_id = ?1").get(input.clientId);
      if (row !== null) return requireStickyNote(storage, stickyNoteId(row.id));
    }
    ensureLiveWorkspace(storage, input.workspaceId);
    return requireStickyNote(storage, insertStickyNote(storage, input, storage.now() + POSTED_HOLD));
  }, "immediate");
}

/**
 * Changes the body, workspace, and autopilot (kept when `edit` omits it) of an open note and
 * returns the note with the change. A
 * posted note, which the lead has not received, is changed in place and no longer held, so
 * the lead takes the saved text. A note the lead has (taken or asking) is replaced instead:
 * a new posted note carries the edit, so the lead receives it as a note of its own, and the
 * old one is closed as dismissed, replaced by it, with the chat thread it was asked about in
 * before, if any.
 */
export function updateStickyNote(storage: Storage, id: StickyNoteId, edit: StickyNoteEdit): StickyNote {
  return storage.transaction(() => {
    const note = requireStickyNote(storage, id);
    if (note.status !== "posted") {
      const status = ownerChange(note, "replace");
      ensureLiveWorkspace(storage, edit.workspaceId);
      const replacement = insertStickyNote(
        storage,
        { ...edit, clientId: null, autopilot: edit.autopilot ?? note.autopilot },
        null,
      );
      closeNote(storage, note, status, replacedBy(replacement), storage.now());
      return requireStickyNote(storage, replacement);
    }
    ownerChange(note, "edit");
    ensureLiveWorkspace(storage, edit.workspaceId);
    storage.db.run(
      `UPDATE sticky_notes SET body = ?2, workspace_id = ?3, held_until = NULL, updated_at = ?4, autopilot = ?5
       WHERE id = ?1`,
      [id, edit.body, edit.workspaceId, storage.now(), edit.autopilot ?? note.autopilot],
    );
    return requireStickyNote(storage, id);
  }, "immediate");
}

/**
 * Holds a posted note on the board for `EDIT_HOLD` while the owner edits it, so the lead does
 * not take the text being changed, or with `held` false lets it go when the edit is closed.
 * A note the lead has already, or a closed one, is returned unchanged: its edit replaces it.
 */
export function holdStickyNote(storage: Storage, id: StickyNoteId, held: boolean): StickyNote {
  return storage.transaction(() => {
    const note = requireStickyNote(storage, id);
    if (note.status === "posted") {
      storage.db.run("UPDATE sticky_notes SET held_until = ?2 WHERE id = ?1", [
        id,
        held ? storage.now() + EDIT_HOLD : null,
      ]);
    }
    return requireStickyNote(storage, id);
  }, "immediate");
}

/** Takes an open note off the board, whether or not the lead has it: it is closed as
 * dismissed, removed by the owner, with the chat thread it was asked about in before, if any. */
export function removeStickyNote(storage: Storage, id: StickyNoteId): StickyNote {
  return storage.transaction(() => {
    const note = requireStickyNote(storage, id);
    closeNote(storage, note, ownerChange(note, "remove"), REMOVED_BY_OWNER, storage.now());
    return requireStickyNote(storage, id);
  }, "immediate");
}
