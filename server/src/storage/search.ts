import type { Database } from "bun:sqlite";
import { documentId, taskId } from "../domain/model.ts";
import type { DocumentId, TaskId, WorkspaceId } from "../domain/model.ts";
import { charCount, isWhitespace } from "../domain/rust.ts";
import type { TaskStatus } from "../domain/status.ts";
import { StorageError } from "./errors.ts";
import type { Storage } from "./storage.ts";
import { LIVE_TASK } from "./task-sql.ts";

export type TaskSearch = {
  readonly query: string;
  readonly workspace: WorkspaceId | null;
  readonly status: TaskStatus | null;
  readonly limit: number;
};

export type TaskHit = {
  readonly task: TaskId;
  /** The document that adds the most to what the task's own text matches; null when none adds a word. */
  readonly document: DocumentMatch | null;
};

export type DocumentMatch = {
  readonly id: DocumentId;
  /** The query's words, without their Korean endings, that this document holds and the task's own text does not. */
  readonly words: readonly string[];
};

export const TRIGRAM = 3;
const BM25_WEIGHTS = "10.0, 2.0, 1.0, 5.0, 5.0";
const SEARCHED_TEXT = `(task_search.title || char(10) || task_search.description
  || char(10) || task_search.notes || char(10) || task_search.branch || char(10)
  || task_search.pull_request)`;
const DOCUMENT_TEXT = "(d.name || char(10) || d.body)";
/** What a word only in a task's documents counts for, next to one in its own text. */
const DOCUMENT_WEIGHT = 0.5;

export function splitWhitespace(text: string): string[] {
  const words: string[] = [];
  let word = "";
  for (const char of text) {
    if (isWhitespace(char)) {
      if (word !== "") words.push(word);
      word = "";
    } else {
      word += char;
    }
  }
  if (word !== "") words.push(word);
  return words;
}

export function ftsString(word: string): string {
  return `"${word.replaceAll('"', '""')}"`;
}

export function likePattern(word: string): string {
  return `%${word.replaceAll(/[%_\\]/gu, "\\$&")}%`;
}

/** The number of `words` that `column` contains, as a SQL sum with one parameter per word. */
function countContained(column: string, words: readonly string[]): string {
  return words.map(() => `(${column} LIKE ? ESCAPE '\\')`).join(" + ");
}

// Strip sentence boundaries, not punctuation inside refs, paths or URLs. A symbol alone is searchable.
function unpunctuate(word: string): string {
  return word.replace(/^[([`"'“‘「『【]+|[.,!?;:)\]`"'”’」』】。！？、]+$/gu, "") || word;
}

// Match one complete Korean ending, starting as far left as possible.
const particle = /[\uc740\ub294\uc774\uac00\uc744\ub97c\uc5d0\ub3c4\uc640\uacfc\uc758\ub85c\ub9cc\ub791]/u;
const endings = [
  // Case particles (optional plural), location, recipient, direction and range.
  `\ub4e4?${particle.source}`,
  /(?:\uc5d0\uc11c|\uc5d0\uac8c|\uc73c\ub85c|\uae4c\uc9c0|\ubd80\ud130|\ub85c)(?:[\ub294\ub3c4\ub9cc]|\ubd80\ud130)?/u.source,
  // Source, comparison, accompaniment, copula and type.
  /\uc5d0\uac8c\uc11c|\ubcf4\ub2e4|\ucc98\ub7fc|\ud558\uace0|\uc774\ub791|\uc778\ub370|\uc778\uac00|\ud615/u.source,
  // Fused do/become modifiers, nominalizations, past and polite forms.
  /[\ud55c\ub41c\ud568\ub428]|\ud560\uc9c0|\ub418\ub294|\ub410\ub294\uc9c0|\ub418\uc5c8\ub2e4/u.source,
  /\ud588(?:[\ub2e4\ub358]|\ub098\uc694?|\uc744(?:\uae4c\uc694)?|\uc2b5\ub2c8\ub2e4)|\ud574\uc11c|\ud569\ub2c8\ub2e4/u.source,
  // Noun + do and honorific requests.
  /\ud558(?:\ub294[\uc9c0\ub370]?|\ub3c4\ub85d|\uae30\ub97c?|[\ub358\ub2e4\uac8c\uba74])/u.source,
  /(?:\ud558|\ud574\uc8fc)(?:\uc138\uc694|\uc168\ub2e4\uba74|\uc2dc\uaca0\uc5b4\uc694|\uc600\uc2b5\ub2c8\ub2e4)/u.source,
  // Regular past, conditional, connective and nominal endings.
  /[\uc558\uc5c8](?:\ub2e4|\uc5b4\uc694|\ub294\ub370|\uc73c\uba74|\ub358)/u.source,
  /\ub2e4\uba74|\uc73c\uba74|\ub2c8\uae4c|\uc9c0\ub9cc|[\uace0\uba74\uae30\uc74c]/u.source,
];
const suffix = new RegExp(`(?:${endings.join("|")})$`, "u");

function stem(word: string): string {
  const bare = word.replace(suffix, "");
  return charCount(bare) >= 2 ? bare : word;
}

// Only after a miss, try the edges of unspaced Korean compounds or the parts of compound names.
// Never split a ref, file path or URL, or expand a long word into an unbounded number of LIKE scans.
function compoundParts(word: string): string[] {
  if (/^[\uac00-\ud7a3]{3,}$/u.test(word)) return [word.slice(0, 2), word.slice(-2)];
  if (!/^[\p{L}\d_-]+$/u.test(word)) return [];
  const parts = word.split(/[-_]+|(?<=[a-z])(?=[A-Z])/u);
  return parts.length > 1 ? parts.filter((part) => charCount(part) >= TRIGRAM) : [];
}

// English function words can be rare in a multilingual corpus. Keep them, but downweight them
// in partial matches so a question's phrasing does not outweigh its subject.
const functionWords = new Set(
  "a an the did does do it what how when was were who why are is after from to for in and of or about on at with as we can there though even".split(" "),
);

export function searchTasks(storage: Storage, search: TaskSearch): TaskId[] {
  return searchTaskHits(storage, search).map(({ task }) => task);
}

/**
 * Tasks whose own text has every word keep their order and come first. The remaining places go to tasks that have
 * some of the words in their own text and documents together, by inverse document frequency and title hits.
 */
export function searchTaskHits(storage: Storage, search: TaskSearch): TaskHit[] {
  const words = [...new Set(splitWhitespace(search.query).map(unpunctuate))];
  const indexed = words.filter((word) => charCount(word) >= TRIGRAM);
  const short = words.filter((word) => charCount(word) < TRIGRAM);
  if (words.length === 0) return [];

  const filters = [LIVE_TASK];
  const filterParameters: (number | string)[] = [];
  if (search.workspace !== null) {
    filters.push("t.workspace_id = ?");
    filterParameters.push(search.workspace);
  }
  if (search.status !== null) {
    filters.push("t.status = ?");
    filterParameters.push(search.status);
  }
  const conditions = [...filters];
  const parameters = [...filterParameters];
  if (indexed.length > 0) {
    conditions.push("task_search MATCH ?");
    parameters.push(indexed.map(ftsString).join(" "));
  }
  for (const word of short) {
    conditions.push(`${SEARCHED_TEXT} LIKE ? ESCAPE '\\'`);
    parameters.push(likePattern(word));
  }
  let order = `bm25(task_search, ${BM25_WEIGHTS}), t.id DESC`;
  if (indexed.length === 0) {
    order = `${countContained("task_search.title", short)} DESC, t.id DESC`;
    parameters.push(...short.map(likePattern));
  }
  parameters.push(search.limit);
  const full = storage.db.query<{ readonly id: number }, (number | string)[]>(`
    SELECT t.id FROM task_search JOIN tasks t ON t.id = task_search.rowid
    WHERE ${conditions.join(" AND ")} ORDER BY ${order} LIMIT ?
  `).all(...parameters).map(({ id }): TaskHit => ({ task: taskId(id), document: null }));
  if (full.length >= search.limit) return full;
  const ranked = (candidates: string[]) =>
    partialMatches(storage, searchTerms(candidates), filters, filterParameters, full, search.limit - full.length);
  const partial = ranked(words);
  if (full.length || partial.length) return [...full, ...partial];
  const parts = [...new Set(words.flatMap(compoundParts))];
  return parts.length ? ranked(parts) : [];
}

function searchTerms(candidates: string[]) {
  return candidates.map((word) => {
    const bare = stem(word);
    return {
      word: bare,
      phrase: charCount(bare) >= TRIGRAM ? ftsString(bare) : null,
      pattern: likePattern(bare),
      original: bare === word ? null : likePattern(word),
      weight: functionWords.has(word.toLowerCase()) ? 0.05 : 1,
    };
  });
}

// One posting per (word, task), even when both forms match or several texts of the task have it. Separate MATCH
// and LIKE so that SQLite can drive long words from the trigram index.
function partialMatches(
  storage: Storage,
  terms: ReturnType<typeof searchTerms>,
  filters: string[],
  filterParameters: (number | string)[],
  full: TaskHit[],
  limit: number,
): TaskHit[] {
  const postings = (condition: string) => `
    SELECT term, pattern, task_search.rowid AS id, NULL AS document, weight,
      task_search.title LIKE pattern ESCAPE '\\' AS in_title,
      (CASE WHEN original IS NULL OR ${SEARCHED_TEXT} LIKE original ESCAPE '\\' THEN 1 ELSE 0.5 END) AS boost
    FROM terms CROSS JOIN task_search WHERE ${condition}`;
  const documentPostings = (source: string, condition: string) => `
    SELECT term, pattern, d.task_id, d.id, weight, 0,
      (CASE WHEN original IS NULL OR ${DOCUMENT_TEXT} LIKE original ESCAPE '\\' THEN 1 ELSE 0.5 END)
    FROM terms CROSS JOIN ${source} WHERE ${condition}`;
  // Rarity alone would put one rare word ahead of nearly the whole query, so tasks with most of its words as
  // written in their own text, or all of them together with their documents, come first. A long report has most words
  // of many queries by chance. Two words as written, or three distinct stems, in the title raise the score;
  // inflections of one stem count once.
  const most = terms.length > 2 ? Math.ceil(terms.length * 0.75) : terms.length;
  return storage.db.query<{ readonly id: number; readonly documents: string }, (number | string)[]>(`
    WITH terms AS MATERIALIZED (
      SELECT key AS term, value ->> 'phrase' AS phrase, value ->> 'pattern' AS pattern,
        value ->> 'original' AS original, value ->> 'weight' AS weight
      FROM json_each(?)
    ), postings AS (
      ${postings("phrase IS NOT NULL AND task_search MATCH phrase")}
      UNION ALL
      ${postings(`phrase IS NULL AND ${SEARCHED_TEXT} LIKE pattern ESCAPE '\\'`)}
      UNION ALL
      ${documentPostings("task_document_search CROSS JOIN task_documents d ON d.id = task_document_search.rowid",
        "phrase IS NOT NULL AND task_document_search MATCH phrase")}
      UNION ALL
      ${documentPostings("task_documents d", `phrase IS NULL AND ${DOCUMENT_TEXT} LIKE pattern ESCAPE '\\'`)}
    ), hits AS (
      SELECT term, id, pattern, weight, max(in_title) AS in_title, max(boost) AS boost,
        CASE WHEN count(*) = count(document) THEN json_group_array(document) END AS documents
      FROM postings GROUP BY term, id
    ), scored AS (
      SELECT id, term, documents, CASE WHEN in_title AND weight = 1 THEN pattern END AS subject, boost,
        weight * boost * (CASE WHEN in_title THEN 1.8 WHEN documents IS NULL THEN 1 ELSE ${DOCUMENT_WEIGHT} END)
          AS relevance,
        ln(1.0 + (SELECT count(*) FROM tasks) / (1.0 + count(*) OVER (PARTITION BY term))) AS idf
      FROM hits
    )
    SELECT t.id, json_group_array(json_object('term', term, 'documents', json(documents)))
      FILTER (WHERE documents IS NOT NULL) AS documents
    FROM scored JOIN tasks t ON t.id = scored.id
    WHERE ${filters.join(" AND ")} AND t.id NOT IN (SELECT value FROM json_each(?))
    GROUP BY t.id
    ORDER BY (sum(boost = 1 AND documents IS NULL) >= ? OR sum(boost = 1) = (SELECT count(*) FROM terms)) DESC,
      sum(relevance * idf * idf) * (1 + 0.2 * max(0, count(DISTINCT subject) FILTER (WHERE boost = 1) - 1)
        + 0.2 * max(0, count(DISTINCT subject) - 2)) DESC, t.id DESC LIMIT ?
  `).all(
    JSON.stringify(terms),
    ...filterParameters,
    JSON.stringify(full.map(({ task }) => task)),
    most,
    limit,
  ).map(({ id, documents }) => ({
    task: taskId(id), document: bestDocument(JSON.parse(documents) as DocumentWord[], terms),
  }));
}

type DocumentWord = { readonly term: number; readonly documents: readonly number[] };

/** The document with the most of the words that only documents have, the newest among equals. */
function bestDocument(found: readonly DocumentWord[], terms: ReturnType<typeof searchTerms>): DocumentMatch | null {
  const words = new Map<number, Set<string>>();
  for (const { term, documents } of found) {
    for (const id of documents) words.set(id, (words.get(id) ?? new Set()).add(terms[term]!.word));
  }
  let best: DocumentMatch | null = null;
  for (const [id, held] of [...words].sort(([a], [b]) => b - a)) {
    if (best === null || held.size > best.words.length) best = { id: documentId(id), words: [...held] };
  }
  return best;
}

function requireTask(db: Database, id: TaskId): void {
  if (db.query("SELECT 1 FROM tasks WHERE id = ?1").get(id) === null) {
    throw new StorageError({ kind: "task_not_found", task: id });
  }
}

export function linkRelated(db: Database, task: TaskId, related: TaskId): void {
  if (task === related) throw new StorageError({ kind: "self_relation", task });
  requireTask(db, task);
  requireTask(db, related);
  db.run("INSERT OR IGNORE INTO task_relations (task_id, related_id) VALUES (?1, ?2)",
    [Math.min(task, related), Math.max(task, related)]);
}

export function addRelated(storage: Storage, task: TaskId, related: TaskId): void {
  storage.transaction(() => linkRelated(storage.db, task, related), "deferred");
}

export function removeRelated(storage: Storage, task: TaskId, related: TaskId): void {
  storage.transaction(() => {
    requireTask(storage.db, task);
    const { changes } = storage.db.run("DELETE FROM task_relations WHERE task_id = ?1 AND related_id = ?2",
      [Math.min(task, related), Math.max(task, related)]);
    if (changes === 0) throw new StorageError({ kind: "relation_not_found", task, related });
  }, "deferred");
}

export function listRelations(storage: Storage): [TaskId, TaskId][] {
  return storage.db.query<{ readonly task_id: number; readonly related_id: number }, []>(`
    SELECT r.task_id, r.related_id FROM task_relations r
    WHERE EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.task_id AND ${LIVE_TASK})
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.related_id AND ${LIVE_TASK})
    ORDER BY r.task_id, r.related_id
  `).all().map(({ task_id, related_id }) => [taskId(task_id), taskId(related_id)]);
}