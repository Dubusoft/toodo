// The lead's side of the sticky notes: it takes the notes the owner posted on the board,
// reads them, asks the owner about one on the board when it is unclear, and closes each
// as registered with the tasks it made for it or as dismissed with a note why. These tools
// stay with local agents: chat apps connected over OAuth neither see nor call them.

import type * as B from "../../../../src/lib/api.ts";
import { thread } from "../../commands/chat-types.ts";
import { invalidInput } from "../../commands/errors.ts";
import { stickyNote, stickyNoteText } from "../../commands/sticky.ts";
import { chatThreadId } from "../../domain/chat.ts";
import { taskId, workspaceId } from "../../domain/model.ts";
import type { TaskStatus } from "../../domain/status.ts";
import { trim } from "../../domain/rust.ts";
import { stickyNoteId, type StickyNote } from "../../domain/sticky.ts";
import { findThread } from "../../storage/chat-threads.ts";
import { StorageError } from "../../storage/errors.ts";
import type { Storage } from "../../storage/storage.ts";
import type * as R from "./requests.ts";

/** A task a note was registered as, as get_sticky_note names it. */
type NoteTask = { id: number; workspaceId: number; title: string; status: TaskStatus };

/** A note as get_sticky_note returns it: with its tasks and the chat thread it was asked
 * about in before questions moved to the board. */
export type StickyNoteDetails = B.StickyNote & { tasks: NoteTask[]; thread: B.ChatThread | null };

/** The posted notes the lead has not received yet, oldest first; with `take` they are marked
 * taken, handed to the lead. */
export function pendingStickyNotes(storage: Storage, take: boolean): B.StickyNote[] {
  const now = storage.now();
  return storage.pendingStickyNotes(take).map((note) => stickyNote(note, now));
}

export function listStickyNotes(storage: Storage, request: ReturnType<typeof R.listStickyNotes>): B.StickyNote[] {
  const notes = storage.listStickyNotes({
    open: request.open,
    before: request.before === null ? null : stickyNoteId(request.before),
    ...(request.workspace_id === null ? {} : { workspace: workspaceId(request.workspace_id) }),
  });
  const now = storage.now();
  return notes.map((note) => stickyNote(note, now));
}

function details(storage: Storage, note: StickyNote): StickyNoteDetails {
  const tasks = note.taskIds.flatMap((id): NoteTask[] => {
    const task = storage.getTask(id);
    return task === null ? [] : [{ id: task.id, workspaceId: task.workspaceId, title: task.title, status: task.status }];
  });
  return {
    ...stickyNote(note, storage.now()),
    tasks,
    thread: note.threadId === null ? null : thread(findThread(storage.db, note.threadId)),
  };
}

export function getStickyNote(storage: Storage, request: ReturnType<typeof R.getStickyNote>): StickyNoteDetails {
  if (request.id === null) return details(storage, storage.stickyNoteOfThread(chatThreadId(request.thread_id)));
  const note = storage.getStickyNote(stickyNoteId(request.id));
  if (note === null) throw new StorageError({ kind: "sticky_note_not_found", note: request.id });
  return details(storage, note);
}

/** Asks the owner about a taken note on the board; the note is `asking` until the owner
 * answers there. */
export function askStickyNote(storage: Storage, request: ReturnType<typeof R.askStickyNote>): B.StickyNote {
  const asked = storage.askStickyNote(stickyNoteId(request.id), stickyNoteText(request.question, "question"));
  return stickyNote(asked, storage.now());
}

/** Closes a note as registered with `task_ids`, or as dismissed without tasks, which needs a
 * `note` saying why. */
export function closeStickyNote(storage: Storage, request: ReturnType<typeof R.closeStickyNote>): StickyNoteDetails {
  const note = request.note === null ? null : trim(request.note);
  const kept = note === "" ? null : note;
  if (request.task_ids.length === 0 && kept === null) {
    throw invalidInput(
      `closing sticky note ${request.id} without task_ids dismisses it, which needs a note saying why, e.g. "duplicate of #12"; pass the tasks you created for it in task_ids to register it instead`,
    );
  }
  const closed = storage.closeStickyNote(stickyNoteId(request.id), { tasks: request.task_ids.map(taskId), note: kept });
  return details(storage, closed);
}
