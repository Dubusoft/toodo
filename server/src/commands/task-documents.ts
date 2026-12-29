import { documentId, taskId } from "../domain/model.ts";
import { MAX_DOCUMENT_BYTES } from "../storage/task-documents.ts";
import { command, invalidInput } from "./errors.ts";
import type { Command } from "./types.ts";

const MAX_PART = 16_000;

export const listTaskDocuments: Command<"listTaskDocuments"> = command((storage, id) =>
  storage.listDocuments(taskId(id)));

export const getTaskDocument: Command<"getTaskDocument"> = command((storage, id, offset, limit) => {
  const start = offset ?? 0;
  const size = limit ?? MAX_PART;
  if (start < 0) throw invalidInput("start at offset 0 or use nextOffset from the previous part");
  if (size < 1) throw invalidInput(`set limit to a number of characters from 1 to ${MAX_PART}`);
  // Even an all-ASCII document ends by this offset. Keep large offsets within SQLite substr's range.
  return storage.readDocument(documentId(id), Math.min(start, MAX_DOCUMENT_BYTES), Math.min(size, MAX_PART));
});
