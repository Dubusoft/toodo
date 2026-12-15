// Threads under the chat's channels, which may follow a task, and whether each takes
// messages. Functions that write take the time they act at (`at`, Unix seconds) from the
// caller.

import type { Database } from "bun:sqlite";

import {
  type ChatChannelId,
  type ChatThread,
  type ChatThreadId,
  type ThreadStatus,
  chatChannelId,
  chatThreadId,
} from "../domain/chat.ts";
import { plainMarkdown } from "../../../src/lib/markdown-text.ts";
import { type TaskId, taskId } from "../domain/model.ts";
import { stickyNoteId } from "../domain/sticky.ts";
import { channelExists, taskExists, threadPlace, threadStatus } from "./chat-places.ts";
import { StorageError } from "./errors.ts";

const THREAD_SELECT = `SELECT t.id, t.channel_id, t.title, t.task_id, t.status,
         t.created_at, t.closed_at, t.awaiting_at, t.awaiting_question, t.status_line, t.status_line_at,
         (SELECT count(*) FROM chat_messages m
          WHERE m.thread_id = t.id AND m.author <> 'user' AND m.id > t.read_id) AS unread,
         (SELECT max(m.at) FROM chat_messages m WHERE m.thread_id = t.id) AS last_at,
         (SELECT m.body FROM chat_messages m WHERE m.thread_id = t.id
          ORDER BY m.id DESC LIMIT 1) AS last_body,
         (SELECT s.id FROM sticky_notes s WHERE s.thread_id = t.id) AS sticky_note_id
     FROM chat_threads t`;

/** How much of its latest message a thread carries, in characters, on one line. */
const LAST_MESSAGE_MAX = 200;

/** `body` as plain text on one line, its Markdown markers dropped, cut to `LAST_MESSAGE_MAX` characters. */
function oneLine(body: string): string {
  const line = plainMarkdown(body).replace(/\s+/g, " ").trim();
  return line.length <= LAST_MESSAGE_MAX ? line : `${line.slice(0, LAST_MESSAGE_MAX - 3)}...`;
}

interface ThreadRow {
  id: number;
  channel_id: number;
  title: string;
  task_id: number | null;
  status: string;
  created_at: number;
  closed_at: number | null;
  awaiting_at: number | null;
  awaiting_question: string | null;
  status_line: string | null;
  status_line_at: number | null;
  unread: number;
  last_at: number | null;
  last_body: string | null;
  sticky_note_id: number | null;
}

function thread(row: ThreadRow): ChatThread {
  return {
    id: chatThreadId(row.id),
    channelId: chatChannelId(row.channel_id),
    title: row.title,
    taskId: row.task_id === null ? null : taskId(row.task_id),
    status: threadStatus(row.status),
    createdAt: row.created_at,
    closedAt: row.closed_at,
    awaitingAt: row.awaiting_at,
    awaitingQuestion: row.awaiting_at === null ? null : row.awaiting_question,
    statusLine: row.status_line,
    statusLineAt: row.status_line === null ? null : row.status_line_at,
    unread: row.unread,
    lastMessageAt: row.last_at,
    lastMessage: row.last_body === null ? null : oneLine(row.last_body),
    stickyNoteId: row.sticky_note_id === null ? null : stickyNoteId(row.sticky_note_id),
  };
}

export function findThread(db: Database, id: ChatThreadId): ChatThread {
  const row = db.query<ThreadRow, [number]>(`${THREAD_SELECT} WHERE t.id = ?1`).get(id);
  if (row === null) {
    throw new StorageError({ kind: "chat_thread_not_found", thread: id });
  }
  return thread(row);
}

/** Which threads to list: of a channel, of a task, or all. */
export interface ThreadFilter {
  channel?: ChatChannelId;
  task?: TaskId;
}

/** What changes on a thread; a field left out is kept, and `task: null` unlinks its task. */
export interface ThreadEdit {
  title?: string;
  status?: ThreadStatus;
  task?: TaskId | null;
  awaiting?: boolean;
  /** What it waits on, kept while it waits: set with `awaiting: true`, which keeps the one
   * stored when left out; clearing the wait clears it. */
  question?: string;
}

/** A thread's status line as its source writes it: `line` (`null` clears it) at `version`. */
export interface StatusLineWrite {
  line: string | null;
  source: string;
  version: number;
}

/**
 * Sets the status line of thread `id` at `at`, only when `write` is newer than the stored one: from another
 * source, or from the same source at a higher version; an equal or lower version is dropped. Clearing it
 * keeps the source and version, so an older write cannot bring it back. Nothing else of the thread changes.
 * Returns whether it changed the thread.
 */
export function setThreadStatusLine(db: Database, id: ChatThreadId, write: StatusLineWrite, at: number): boolean {
  return db.transaction(() => {
    threadPlace(db, id);
    // RETURNING tells whether the row changed, which Bun's `changes` may misreport after a trigger.
    const written = db
      .query<{ id: number }, [number, string | null, string, number, number]>(
        `UPDATE chat_threads SET status_line = ?2, status_line_at = CASE WHEN ?2 IS NULL THEN NULL ELSE ?5 END,
             status_line_source = ?3, status_line_version = ?4
         WHERE id = ?1 AND (status_line_source IS NOT ?3 OR status_line_version IS NULL OR status_line_version < ?4)
         RETURNING id`,
      )
      .get(id, write.line, write.source, write.version, at);
    return written !== null;
  })();
}

/** A thread to open. */
export interface NewChatThread {
  channel: ChatChannelId;
  title: string;
  /** The task it follows, if any. */
  task: TaskId | null;
}

/** Refuses to link `task` to a thread other than `except` when it already has its thread. */
function taskThreadFree(db: Database, task: TaskId, except: ChatThreadId | null): void {
  const row = db
    .query<{ id: number }, [number, number | null]>("SELECT id FROM chat_threads WHERE task_id = ?1 AND id IS NOT ?2")
    .get(task, except);
  if (row !== null) {
    throw new StorageError({ kind: "chat_thread_task_taken", task, thread: row.id });
  }
}

/** The threads `filter` selects, newest waiting first, then latest active. */
export function listChatThreads(db: Database, filter: ThreadFilter): ChatThread[] {
  return db
    .query<ThreadRow, [number | null, number | null]>(
      `SELECT * FROM (${THREAD_SELECT}
           WHERE (?1 IS NULL OR t.channel_id = ?1) AND (?2 IS NULL OR t.task_id = ?2))
       ORDER BY awaiting_at IS NOT NULL DESC, awaiting_at DESC, coalesce(last_at, created_at) DESC, id DESC`,
    )
    .all(filter.channel ?? null, filter.task ?? null)
    .map(thread);
}

/** Opens a thread titled `created.title` under `created.channel`, following its task if
 * given, which must not have a thread yet: a task has one thread. */
export function createChatThread(db: Database, created: NewChatThread, at: number): ChatThread {
  return db.transaction(() => {
    channelExists(db, created.channel);
    if (created.task !== null) {
      taskExists(db, created.task);
      taskThreadFree(db, created.task, null);
    }
    const id = Number(
      db.run(
        `INSERT INTO chat_threads (channel_id, title, task_id, created_at)
         VALUES (?1, ?2, ?3, ?4)`,
        [created.channel, created.title, created.task, at],
      ).lastInsertRowid,
    );
    return findThread(db, chatThreadId(id));
  })();
}

/**
 * Edits a thread's title, linked task, status, or waiting state. A task it links must have
 * no other thread. Closing keeps the first closed time, and reopening clears it. Marking a
 * thread as waiting keeps its first waiting time until the mark is cleared. A waiting thread
 * is always open: asking to close it leaves it open (unless the same edit clears the wait),
 * and marking a closed thread waiting reopens it. A `question` goes with `awaiting: true` and
 * replaces the one stored; clearing the wait clears it. The other edits still apply.
 */
export function updateChatThread(db: Database, id: ChatThreadId, edit: ThreadEdit, at: number): ChatThread {
  return db.transaction(() => {
    threadPlace(db, id);
    if (edit.task !== undefined && edit.task !== null) {
      taskExists(db, edit.task);
      taskThreadFree(db, edit.task, id);
    }
    if (edit.title !== undefined) {
      db.run("UPDATE chat_threads SET title = ?2 WHERE id = ?1", [id, edit.title]);
    }
    if (edit.task !== undefined) {
      db.run("UPDATE chat_threads SET task_id = ?2 WHERE id = ?1", [id, edit.task]);
    }
    if (edit.awaiting !== undefined) {
      db.run(
        "UPDATE chat_threads SET awaiting_at = CASE WHEN ?2 THEN coalesce(awaiting_at, ?3) END WHERE id = ?1",
        [id, edit.awaiting, at],
      );
      if (!edit.awaiting || edit.question !== undefined) {
        db.run("UPDATE chat_threads SET awaiting_question = ?2 WHERE id = ?1", [
          id,
          edit.awaiting ? (edit.question ?? null) : null,
        ]);
      }
    }
    if (edit.status !== undefined) {
      db.run(
        `UPDATE chat_threads SET status = ?2,
             closed_at = CASE WHEN ?3 THEN NULL ELSE coalesce(closed_at, ?4) END
         WHERE id = ?1`,
        [id, edit.status, edit.status === "open", at],
      );
    }
    // A waiting thread is always open, whichever edit above closed it or left it closed.
    db.run(
      "UPDATE chat_threads SET status = 'open', closed_at = NULL WHERE id = ?1 AND awaiting_at IS NOT NULL",
      [id],
    );
    return findThread(db, id);
  })();
}
