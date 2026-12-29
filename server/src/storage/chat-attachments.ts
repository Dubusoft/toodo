// Files attached to chat messages or to tasks, whose bytes the server keeps on disk under
// `file_key`. An upload is free until a message or a task takes it, and is then on that one
// alone. Functions that write take the time they act at (`at`, Unix seconds) from the caller.

import type { Database } from "bun:sqlite";

import {
  type ChatAttachment,
  type ChatAttachmentId,
  type ChatAuthor,
  type ChatMessageId,
  chatAttachmentId,
  chatAuthorAsStr,
  chatMessageId,
  parseChatAuthor,
} from "../domain/chat.ts";
import type { TaskId } from "../domain/model.ts";
import { debugString } from "../domain/rust.ts";
import { StorageError } from "./errors.ts";

export const ATTACHMENT_COLUMNS = "id, uploader, name, content_type, size, message_id, created_at, file_key";

export interface AttachmentRow {
  id: number;
  uploader: string;
  name: string;
  content_type: string;
  size: number;
  message_id: number | null;
  created_at: number;
  file_key: string;
}

/** An upload with the key its bytes are stored under. */
export interface StoredChatAttachment {
  attachment: ChatAttachment;
  fileKey: string;
}

export function storedAttachment(row: AttachmentRow): StoredChatAttachment {
  const uploader = parseChatAuthor(row.uploader);
  if (uploader === null) {
    throw new StorageError({
      kind: "invalid_data",
      reason: `unknown attachment uploader ${debugString(row.uploader)}`,
    });
  }
  return {
    attachment: {
      id: chatAttachmentId(row.id),
      uploader,
      name: row.name,
      contentType: row.content_type,
      size: row.size,
      messageId: row.message_id === null ? null : chatMessageId(row.message_id),
      createdAt: row.created_at,
    },
    fileKey: row.file_key,
  };
}

/**
 * Attaches the uploads `attachments` of `author` to message `message`; each must be free:
 * not on a message yet and uploaded by the same side of the chat.
 */
export function attach(
  db: Database,
  message: ChatMessageId,
  author: ChatAuthor,
  attachments: readonly ChatAttachmentId[],
): void {
  for (const attachment of attachments) {
    take(db, attachment, author, "message_id", message);
  }
}

/** Puts the free upload `attachment` of `author` on the message or task `id` names. */
function take(
  db: Database,
  attachment: ChatAttachmentId,
  author: ChatAuthor,
  column: "message_id" | "task_id",
  id: number,
): void {
  // RETURNING tells whether the row changed, which Bun's `changes` may misreport after a trigger.
  const taken = db.query<{ id: number }, [number, number, string]>(
    `UPDATE chat_attachments SET ${column} = ?2
     WHERE id = ?1 AND message_id IS NULL AND task_id IS NULL AND uploader = ?3 RETURNING id`,
  ).get(attachment, id, chatAuthorAsStr(author));
  if (taken === null) {
    const exists = db
      .query<{ 1: number }, [number]>("SELECT 1 FROM chat_attachments WHERE id = ?1")
      .get(attachment);
    throw new StorageError(
      exists === null
        ? { kind: "chat_attachment_not_found", attachment }
        : { kind: "chat_attachment_not_free", attachment },
    );
  }
}

/**
 * Attaches the uploads `attachments` of `author` to task `task`; each must be free, as for a
 * message. Returns the task's files.
 */
export function attachToTask(
  db: Database,
  task: TaskId,
  author: ChatAuthor,
  attachments: readonly ChatAttachmentId[],
): ChatAttachment[] {
  return db.transaction(() => {
    if (db.query<{ 1: number }, [number]>("SELECT 1 FROM tasks WHERE id = ?1").get(task) === null) {
      throw new StorageError({ kind: "task_not_found", task });
    }
    for (const attachment of attachments) take(db, attachment, author, "task_id", task);
    return taskAttachments(db, task);
  })();
}

/** The files attached to task `task`, in the order they were uploaded. */
export function taskAttachments(db: Database, task: TaskId): ChatAttachment[] {
  return db
    .query<AttachmentRow, [number]>(`SELECT ${ATTACHMENT_COLUMNS} FROM chat_attachments WHERE task_id = ?1 ORDER BY id`)
    .all(task)
    .map((row) => storedAttachment(row).attachment);
}

/**
 * Removes file `attachment` from task `task` and forgets it; returns the key its bytes are
 * stored under, for removing them.
 */
export function removeTaskAttachment(db: Database, task: TaskId, attachment: ChatAttachmentId): string {
  const removed = db
    .query<{ file_key: string }, [number, number]>(
      "DELETE FROM chat_attachments WHERE id = ?1 AND task_id = ?2 RETURNING file_key",
    )
    .get(attachment, task);
  if (removed === null) throw new StorageError({ kind: "task_attachment_not_found", task, attachment });
  return removed.file_key;
}

/** An upload, before a message takes it. */
export interface NewChatAttachment {
  /** The key its bytes are stored under. */
  fileKey: string;
  uploader: ChatAuthor;
  name: string;
  contentType: string;
  /** Bytes. */
  size: number;
}

/**
 * Records an upload whose bytes are stored under `upload.fileKey`; it is free until a
 * message of the same side is sent with it.
 */
export function createChatAttachment(db: Database, upload: NewChatAttachment, at: number): ChatAttachment {
  const id = chatAttachmentId(
    Number(
      db.run(
        `INSERT INTO chat_attachments (file_key, uploader, name, content_type, size, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        [upload.fileKey, chatAuthorAsStr(upload.uploader), upload.name, upload.contentType, upload.size, at],
      ).lastInsertRowid,
    ),
  );
  const created = chatAttachment(db, id);
  if (created === null) {
    throw new StorageError({ kind: "chat_attachment_not_found", attachment: id });
  }
  return created.attachment;
}

/** An upload with the key its bytes are stored under. */
export function chatAttachment(db: Database, id: ChatAttachmentId): StoredChatAttachment | null {
  const row = db
    .query<AttachmentRow, [number]>(`SELECT ${ATTACHMENT_COLUMNS} FROM chat_attachments WHERE id = ?1`)
    .get(id);
  return row === null ? null : storedAttachment(row);
}

/**
 * Forgets the uploads no message or task took that were made before `before`, and returns the keys
 * their bytes are stored under, for removing them.
 */
export function removeStaleChatAttachments(db: Database, before: number): string[] {
  return db.transaction(() =>
    db
      .query<{ file_key: string }, [number]>(
        `DELETE FROM chat_attachments WHERE message_id IS NULL AND task_id IS NULL AND created_at < ?1
         RETURNING file_key`,
      )
      .all(before)
      .map((row) => row.file_key),
  )();
}
