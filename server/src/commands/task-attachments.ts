// Commands for the files attached to a task, such as the outputs of the work done on it. They
// are uploaded as a chat message's are (`POST /api/chat/attachments`) and read back where
// those are; a task takes them instead of a message.

import type * as B from "../../../src/lib/api.ts";
import { type ChatAuthor, chatAttachmentId } from "../domain/chat.ts";
import { taskId } from "../domain/model.ts";
import * as files from "../storage/chat-attachments.ts";
import type { Storage } from "../storage/storage.ts";
import { attachment, attachmentIds } from "./chat-types.ts";
import { command } from "./errors.ts";
import type { Args, Command } from "./types.ts";

/** The files attached to a task, in the order they were uploaded. */
export const listTaskAttachments: Command<"listTaskAttachments"> = command((storage, task) =>
  files.taskAttachments(storage.db, taskId(task)).map(attachment));

/** Attaches the free uploads `ids` of `uploader` to a task; returns the task's files. */
export const attachToTask = command(
  (storage: Storage, uploader: ChatAuthor, task: B.TaskId, ids: readonly number[]): B.ChatAttachment[] =>
    files.attachToTask(storage.db, taskId(task), uploader, attachmentIds(ids)).map(attachment),
);

/** Removes a file from a task. Returns the key of its bytes, which the caller removes. */
export const removeTaskAttachment: (storage: Storage, ...args: Args<"removeTaskAttachment">) => string = command(
  (storage, task, id) => files.removeTaskAttachment(storage.db, taskId(task), chatAttachmentId(id)),
);
