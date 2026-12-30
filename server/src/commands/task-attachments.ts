// Commands for the files attached to a task, such as the outputs of the work done on it. They
// are uploaded as a chat message's are (`POST /api/chat/attachments`) and read back where
// those are; a task takes them instead of a message.

import type * as B from "../../../src/lib/api.ts";
import { type ChatAuthor, chatAttachmentId } from "../domain/chat.ts";
import { taskId } from "../domain/model.ts";
import { attachmentsStoredAsDocuments } from "../storage/attachment-documents.ts";
import * as files from "../storage/chat-attachments.ts";
import type { Storage } from "../storage/storage.ts";
import { attachment, attachmentIds } from "./chat-types.ts";
import { asyncCommand, command } from "./errors.ts";
import type { Args, Reply } from "./types.ts";

/** The files attached to a task, in the order they were uploaded. `dir` holds their bytes. */
export const listTaskAttachments: (
  storage: Storage, dir: string, ...args: Args<"listTaskAttachments">
) => Promise<Reply<"listTaskAttachments">> = asyncCommand(async (storage, dir, task) => {
  const listed = files.taskAttachments(storage.db, taskId(task));
  const stored = await attachmentsStoredAsDocuments(storage, dir, taskId(task));
  return listed.map((file) => ({ ...attachment(file), ...(stored.has(file.id) && { storedAsDocument: true }) }));
});

/** Attaches the free uploads `ids` of `uploader` to a task; returns the task's files. */
export const attachToTask = command(
  (storage: Storage, uploader: ChatAuthor, task: B.TaskId, ids: readonly number[]): B.ChatAttachment[] =>
    files.attachToTask(storage.db, taskId(task), uploader, attachmentIds(ids)).map(attachment),
);

/** Removes a file from a task. Returns the key of its bytes, which the caller removes. */
export const removeTaskAttachment: (storage: Storage, ...args: Args<"removeTaskAttachment">) => string = command(
  (storage, task, id) => files.removeTaskAttachment(storage.db, taskId(task), chatAttachmentId(id)),
);
