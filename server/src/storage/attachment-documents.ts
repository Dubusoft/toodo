// Copies the Markdown and plain text files attached to tasks into documents, whose text can be searched. The
// attachments stay. A copy is recognized by its source, `attachment:<id>`, so a later run, also one after a crash,
// goes on with the rest. Also tells which attachments a task's documents already hold.

import { join } from "node:path";
import { maskCredentials } from "../../../src/lib/credentials.ts";
import { type ChatAttachmentId, chatAttachmentId, chatAuthorAsStr } from "../domain/chat.ts";
import { taskId, workspaceId } from "../domain/model.ts";
import type { TaskId, WorkspaceId } from "../domain/model.ts";
import { trim } from "../domain/rust.ts";
import { StorageError } from "./errors.ts";
import type { Storage } from "./storage.ts";
import { MAX_DOCUMENT_BYTES } from "./task-documents.ts";

type AttachmentRow = {
  readonly id: number;
  readonly task_id: number;
  readonly workspace_id: number;
  readonly file_key: string;
  readonly name: string;
  readonly content_type: string;
};

/** Why an attachment was not copied, as the log names it. */
export type SkipReason =
  | "already a document"
  | "archived"
  | "credential"
  | "empty"
  | "invalid name"
  | "not UTF-8 text"
  | "task full"
  | "too large"
  | "unreadable file";

export type AttachmentCopy = {
  readonly copied: number;
  readonly skipped: ReadonlyMap<SkipReason, number>;
  /** The workspaces of the tasks that got a document. */
  readonly workspaces: ReadonlySet<WorkspaceId>;
};

/** Whether an attachment is a text to read. Data files such as CSV and logs, often sent as plain text, are not. */
export function isTextAttachment(name: string, contentType: string): boolean {
  if (/\.(?:md|markdown|txt)$/i.test(name)) return true;
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  return !name.includes(".") && (type === "text/markdown" || type === "text/plain");
}

/** `bytes` as UTF-8 text without a byte order mark, or `null` when they are something else. */
function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The text of the file at `path`, or why it cannot be a document. */
async function readText(path: string): Promise<{ readonly text: string } | { readonly skip: SkipReason }> {
  let bytes: Uint8Array;
  try {
    const file = Bun.file(path);
    if (file.size > MAX_DOCUMENT_BYTES) return { skip: "too large" };
    bytes = await file.bytes();
  } catch {
    return { skip: "unreadable file" };
  }
  const text = utf8(bytes);
  if (text === null || text.includes("\0")) return { skip: "not UTF-8 text" };
  if (trim(text) === "") return { skip: "empty" };
  return maskCredentials(text) === text ? { text } : { skip: "credential" };
}

/** Stores `text` as the document of an attachment; returns why not when it is refused. */
function store(storage: Storage, row: AttachmentRow, text: string): SkipReason | null {
  const task: TaskId = taskId(row.task_id);
  // Dori may attach a report it also stores as a document.
  const stored = storage.db.query<{ 1: number }, [TaskId, string]>(
    "SELECT 1 FROM task_documents WHERE task_id = ?1 AND body = ?2 AND source NOT LIKE 'attachment:%'",
  ).get(task, text);
  if (stored !== null) return "already a document";
  try {
    storage.putDocument(task, { name: row.name, source: `attachment:${row.id}`, body: text });
    return null;
  } catch (error) {
    if (!(error instanceof StorageError)) throw error;
    switch (error.failure.kind) {
      case "task_not_found": return "archived";
      case "documents_full": return "task full";
      case "document_invalid": return "invalid name";
      default: throw error;
    }
  }
}

/**
 * The files in `dir` that the agent attached to task `task` and that a document of the task has under the same name
 * with the same text, such as a lane's report, which Dori sends as both. A person's file is never one of them, nor a
 * file whose bytes cannot be read.
 */
export async function attachmentsStoredAsDocuments(
  { db }: Storage,
  dir: string,
  task: TaskId,
): Promise<ReadonlySet<ChatAttachmentId>> {
  // Only a file of the document's size, give or take the byte order mark a document is stored without, is read.
  const pairs = db.query<{ readonly id: number; readonly file_key: string; readonly body: string }, [TaskId, string]>(`
    SELECT a.id, a.file_key, d.body
    FROM chat_attachments a JOIN task_documents d ON d.task_id = a.task_id AND d.name = a.name
    WHERE a.task_id = ?1 AND a.uploader = ?2 AND a.size - length(CAST(d.body AS BLOB)) IN (0, 3)`)
    .all(task, chatAuthorAsStr("agent"));
  const stored = new Set<ChatAttachmentId>();
  await Promise.all(pairs.map(async ({ id, file_key, body }) => {
    const bytes = await Bun.file(join(dir, file_key)).bytes().catch(() => null);
    if (bytes !== null && utf8(bytes) === body) stored.add(chatAttachmentId(id));
  }));
  return stored;
}

/**
 * Copies the text attachments in `dir` that have no document yet, one at a time so that requests are served in between,
 * until `stopped` says so.
 */
export async function copyTextAttachments(
  storage: Storage,
  dir: string,
  stopped: () => boolean = () => false,
): Promise<AttachmentCopy> {
  const rows = storage.db.query<AttachmentRow, []>(`
    SELECT a.id, a.task_id, t.workspace_id, a.file_key, a.name, a.content_type
    FROM chat_attachments a JOIN tasks t ON t.id = a.task_id
    WHERE NOT EXISTS (
      SELECT 1 FROM task_documents d WHERE d.task_id = a.task_id AND d.source = 'attachment:' || a.id)
    ORDER BY a.id`).all();
  let copied = 0;
  const skipped = new Map<SkipReason, number>();
  const workspaces = new Set<WorkspaceId>();
  for (const row of rows) {
    if (!isTextAttachment(row.name, row.content_type)) continue;
    const read = await readText(join(dir, row.file_key));
    if (stopped()) break;
    const skip = "skip" in read ? read.skip : store(storage, row, read.text);
    if (skip === null) {
      copied += 1;
      workspaces.add(workspaceId(row.workspace_id));
    } else {
      skipped.set(skip, (skipped.get(skip) ?? 0) + 1);
    }
  }
  return { copied, skipped, workspaces };
}

/** The log line of a run, e.g. `copied 12 task attachments to documents, skipped 3 (2 credential, 1 too large)`. */
export function copySummary({ copied, skipped }: AttachmentCopy): string {
  const total = [...skipped.values()].reduce((sum, count) => sum + count, 0);
  const reasons = [...skipped].map(([reason, count]) => `${count} ${reason}`).join(", ");
  return `copied ${copied} task attachments to documents, skipped ${total}${total === 0 ? "" : ` (${reasons})`}`;
}
