// Documents: the long texts a task produced, such as reports, one per name and source.
//
// Like the rest of a task's data, the documents of an archived task are out of reach until it is
// restored, and those of a deleted task are gone.

import type { Database } from "bun:sqlite";
import { documentId, taskId } from "../domain/model.ts";
import type { DocumentId, TaskDocument, TaskDocumentPart, TaskId, WorkspaceId } from "../domain/model.ts";
import { byteLength, charCount, isControl, trim } from "../domain/rust.ts";
import { StorageError } from "./errors.ts";
import { TRIGRAM, ftsString, likePattern } from "./search.ts";
import type { Storage } from "./storage.ts";
import { LIVE_TASK } from "./task-sql.ts";

/** The longest body, in UTF-8 bytes. */
export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const MAX_TASK_DOCUMENTS = 20;
/** The longest name and the longest source, in characters. */
export const MAX_DOCUMENT_NAME_CHARS = 200;

export type NewDocument = {
  readonly name: string;
  /** Where the document comes from, e.g. `lane:<key>`; empty for none. */
  readonly source: string;
  readonly body: string;
};

export type DocumentSearch = {
  /** Non-empty words, matched as case-insensitive substrings of the name or body, never as operators. */
  readonly words: readonly string[];
  readonly workspace: WorkspaceId | null;
  readonly limit: number;
};

export type DocumentHit = {
  readonly task: TaskId;
  readonly document: DocumentId;
  /** How many of the distinct words the document contains, at least 1. */
  readonly matched: number;
  /** The bm25 rank over the words of three or more characters, lower is better; 0 when it contains none of them. */
  readonly rank: number;
};

type DocumentRow = {
  readonly id: number;
  readonly task_id: number;
  readonly name: string;
  readonly source: string;
  readonly revision: number;
  readonly length: number;
  readonly created_at: number;
  readonly updated_at: number;
};

// SQLite counts characters as code points, so neither length() nor substr() splits a surrogate pair.
const DOCUMENT_COLUMNS =
  "d.id, d.task_id, d.name, d.source, d.revision, length(d.body) AS length, d.created_at, d.updated_at";
const BM25_WEIGHTS = "5.0, 1.0";

function documentFromRow(row: DocumentRow): TaskDocument {
  return {
    id: documentId(row.id), taskId: taskId(row.task_id), name: row.name, source: row.source,
    revision: row.revision, length: row.length, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function invalid(problem: string): StorageError {
  return new StorageError({ kind: "document_invalid", problem });
}

function checkedLine(what: "name" | "source", text: string): string {
  const line = trim(text.toWellFormed());
  const length = charCount(line);
  if (length > MAX_DOCUMENT_NAME_CHARS) {
    throw invalid(`its ${what} has ${length} characters; shorten it to at most ${MAX_DOCUMENT_NAME_CHARS}`);
  }
  if ([...line].some(isControl)) {
    throw invalid(`its ${what} has a line break or another control character; send it as one line of plain text`);
  }
  return line;
}

function checkedDocument(input: NewDocument): NewDocument {
  const name = checkedLine("name", input.name);
  if (name === "") throw invalid("its name is empty; name it after what it holds, e.g. report");
  const source = checkedLine("source", input.source);
  // Bun's SQLite binding writes half a surrogate pair as invalid UTF-8, and only some versions keep a leading byte
  // order mark, so the body is stored without either.
  const body = input.body.replace(/^\ufeff/, "").toWellFormed();
  if (trim(body) === "") throw invalid("its body is empty; send the text to keep as the body");
  // SQLite's text functions stop at a NUL, which would hide the rest of the body.
  if (body.includes("\0")) throw invalid("its body has NUL characters; remove them and send it again");
  const bytes = byteLength(body);
  if (bytes > MAX_DOCUMENT_BYTES) {
    throw invalid(
      `its body has ${bytes} bytes of UTF-8, over the limit of ${MAX_DOCUMENT_BYTES}; shorten it, ` +
        "or split it into documents with names of their own",
    );
  }
  return { name, source, body };
}

function requireLiveTask(db: Database, id: TaskId): void {
  if (db.query(`SELECT 1 FROM tasks t WHERE t.id = ?1 AND ${LIVE_TASK}`).get(id) === null) {
    throw new StorageError({ kind: "task_not_found", task: id });
  }
}

/**
 * Stores `input` as the document of task `id` with its name and source, both trimmed. Another body replaces the
 * stored one and raises the revision; the same body changes nothing. Returns the document and whether it changed.
 */
export function putDocument(storage: Storage, id: TaskId, input: NewDocument): [TaskDocument, boolean] {
  const { db } = storage;
  const at = storage.now();
  const { name, source, body } = checkedDocument(input);
  return storage.transaction(() => {
    requireLiveTask(db, id);
    const find = db.query<DocumentRow & { readonly same: number }, [TaskId, string, string, string]>(`
      SELECT ${DOCUMENT_COLUMNS}, d.body = ?4 AS same FROM task_documents d
      WHERE d.task_id = ?1 AND d.name = ?2 AND d.source = ?3`);
    const known = find.get(id, name, source, body);
    if (known?.same === 1) return [documentFromRow(known), false];
    if (known === null) {
      const written = db.query(`INSERT INTO task_documents (task_id, name, source, body, created_at, updated_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?5 WHERE (SELECT count(*) FROM task_documents WHERE task_id = ?1) < ?6
        RETURNING id`).get(id, name, source, body, at, MAX_TASK_DOCUMENTS);
      if (written === null) throw new StorageError({ kind: "documents_full", task: id, limit: MAX_TASK_DOCUMENTS });
    } else {
      db.run("UPDATE task_documents SET body = ?2, revision = revision + 1, updated_at = ?3 WHERE id = ?1",
        [known.id, body, at]);
    }
    const stored = find.get(id, name, source, body);
    if (stored === null) throw new StorageError({ kind: "invalid_data", reason: "a stored document was not found" });
    return [documentFromRow(stored), true];
  }, "immediate");
}

/**
 * The part of document `id` of at most `limit` characters (at least 1) from `offset` (0 is the start). From the
 * end on the text is empty. A revision other than the previous part's means that the body was replaced in between.
 */
export function readDocument(storage: Storage, id: DocumentId, offset: number, limit: number): TaskDocumentPart {
  const row = storage.db.query<DocumentRow & { readonly text: string }, [DocumentId, number, number]>(`
    SELECT ${DOCUMENT_COLUMNS}, substr(d.body, ?2 + 1, ?3) AS text
    FROM task_documents d JOIN tasks t ON t.id = d.task_id WHERE d.id = ?1 AND ${LIVE_TASK}
  `).get(id, offset, limit);
  if (row === null) throw new StorageError({ kind: "document_not_found", document: id });
  const end = offset + limit;
  return { document: documentFromRow(row), text: row.text, nextOffset: end < row.length ? end : null };
}

/** The documents of task `id`, oldest first, without their bodies. */
export function listDocuments(storage: Storage, id: TaskId): TaskDocument[] {
  requireLiveTask(storage.db, id);
  return storage.db.query<DocumentRow, [TaskId]>(
    `SELECT ${DOCUMENT_COLUMNS} FROM task_documents d WHERE d.task_id = ?1 ORDER BY d.id`,
  ).all(id).map(documentFromRow);
}

/**
 * The documents of live tasks that contain any of the words: those with the most words first, then by rank, then
 * the newer document. A task has one hit per matching document.
 */
export function searchDocuments(storage: Storage, search: DocumentSearch): DocumentHit[] {
  const words = [...new Set(search.words)];
  if (words.length === 0) return [];
  const isIndexed = (word: string) => charCount(word) >= TRIGRAM;
  const indexed = words.filter(isIndexed).map(ftsString);
  const contained = words.map((word) => isIndexed(word)
    ? "(d.id IN (SELECT rowid FROM task_document_search WHERE task_document_search MATCH ?))"
    : "((d.name || char(10) || d.body) LIKE ? ESCAPE '\\')").join(" + ");
  const ranked = indexed.length === 0
    ? "SELECT NULL AS id, NULL AS rank"
    : `SELECT rowid AS id, bm25(task_document_search, ${BM25_WEIGHTS}) AS rank
       FROM task_document_search WHERE task_document_search MATCH ?`;
  const rows = storage.db.query<
    { readonly id: number; readonly task_id: number; readonly matched: number; readonly rank: number },
    (number | string)[]
  >(`
    WITH ranked AS MATERIALIZED (${ranked}),
    scored AS MATERIALIZED (
      SELECT d.id, d.task_id, ${contained} AS matched
      FROM task_documents d JOIN tasks t ON t.id = d.task_id
      WHERE ${LIVE_TASK}${search.workspace === null ? "" : " AND t.workspace_id = ?"}
    )
    SELECT s.id, s.task_id, s.matched, coalesce(r.rank, 0) AS rank
    FROM scored s LEFT JOIN ranked r ON r.id = s.id
    WHERE s.matched > 0 ORDER BY s.matched DESC, rank, s.id DESC LIMIT ?
  `).all(
    ...(indexed.length === 0 ? [] : [indexed.join(" OR ")]),
    ...words.map((word) => (isIndexed(word) ? ftsString(word) : likePattern(word))),
    ...(search.workspace === null ? [] : [search.workspace]),
    search.limit,
  );
  return rows.map((row) => ({
    task: taskId(row.task_id), document: documentId(row.id), matched: row.matched, rank: row.rank,
  }));
}
