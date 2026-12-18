// Commands for the sticky notes the owner posts on the board for the lead to turn into
// tasks: list them, post one, edit or remove one the lead has not closed yet, and answer the
// lead's question about one.

import type * as B from "../../../src/lib/api.ts";
import { workspaceId } from "../domain/model.ts";
import { charCount, trim } from "../domain/rust.ts";
import { isStickyNoteOverdue, stickyNoteId, type StickyNote } from "../domain/sticky.ts";
import { clientId } from "./chat-types.ts";
import { command, invalidInput } from "./errors.ts";
import type { Command } from "./types.ts";

/** The most characters a note may have, after trimming. */
export const STICKY_NOTE_BODY_LIMIT = 4000;

/** A note's body, trimmed: non-empty and at most `STICKY_NOTE_BODY_LIMIT` characters. */
export function stickyNoteBody(body: string): string {
  return stickyNoteText(body, "sticky note body");
}

/** `text`, named `what`, trimmed: non-empty and at most `STICKY_NOTE_BODY_LIMIT` characters, as
 * a note's body, the lead's question about it, and the owner's answer are. */
export function stickyNoteText(text: string, what: string): string {
  const trimmed = trim(text);
  if (trimmed === "") throw invalidInput(`${what} must not be empty`);
  const length = charCount(trimmed);
  if (length > STICKY_NOTE_BODY_LIMIT) {
    throw invalidInput(`${what} has ${length} characters, more than the limit of ${STICKY_NOTE_BODY_LIMIT}`);
  }
  return trimmed;
}

/** The note as it stands at `now`, which decides whether it is overdue. */
export function stickyNote(note: StickyNote, now: number): B.StickyNote {
  return {
    id: note.id,
    workspaceId: note.workspaceId,
    body: note.body,
    status: note.status,
    threadId: note.threadId,
    question: note.question,
    answer: note.answer,
    answeredAt: note.answeredAt,
    taskIds: [...note.taskIds],
    createdAt: note.createdAt,
    takenAt: note.takenAt,
    closedAt: note.closedAt,
    closeNote: note.closeNote,
    overdue: isStickyNoteOverdue(note, now),
    autopilot: note.autopilot,
  };
}

export const listStickyNotes: Command<"listStickyNotes"> = command((storage, filter) => {
  const notes = storage.listStickyNotes({
    open: filter.open,
    before: filter.before === undefined || filter.before === null ? null : stickyNoteId(filter.before),
  });
  const now = storage.now();
  return notes.map((note) => stickyNote(note, now));
});

export const createStickyNote: Command<"createStickyNote"> = command((storage, note) =>
  stickyNote(storage.createStickyNote({
    workspaceId: note.workspaceId === null ? null : workspaceId(note.workspaceId),
    body: stickyNoteBody(note.body),
    clientId: clientId(note.clientId),
    autopilot: note.autopilot ?? true,
  }), storage.now()));

export const updateStickyNote: Command<"updateStickyNote"> = command((storage, id, edit) =>
  stickyNote(storage.updateStickyNote(stickyNoteId(id), {
    workspaceId: edit.workspaceId === null ? null : workspaceId(edit.workspaceId),
    body: stickyNoteBody(edit.body),
    autopilot: edit.autopilot,
  }), storage.now()));

export const holdStickyNote: Command<"holdStickyNote"> = command((storage, id, held) =>
  stickyNote(storage.holdStickyNote(stickyNoteId(id), held), storage.now()));

export const removeStickyNote: Command<"removeStickyNote"> = command((storage, id) =>
  stickyNote(storage.removeStickyNote(stickyNoteId(id)), storage.now()));

export const answerStickyNote: Command<"answerStickyNote"> = command((storage, id, answer) =>
  stickyNote(storage.answerStickyNote(stickyNoteId(id), stickyNoteText(answer, "answer")), storage.now()));
