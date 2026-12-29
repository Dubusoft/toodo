import type { Database } from "bun:sqlite";
import { taskId } from "../domain/model.ts";
import type { TaskId, WorkspaceId } from "../domain/model.ts";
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

export const TRIGRAM = 3;
const fieldWeights = { title: 10, description: 2, notes: 1, branch: 5, pull_request: 5 };
const BM25_WEIGHTS = Object.values(fieldWeights).join(", ");
const SEARCHED_TEXT = `(task_search.title || char(10) || task_search.description
  || char(10) || task_search.notes || char(10) || task_search.branch || char(10)
  || task_search.pull_request)`;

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

/** Keep the full-match order, then fill remaining places by inverse document frequency and title hits. */
export function searchTasks(storage: Storage, search: TaskSearch): TaskId[] {
  const tokens = splitWhitespace(search.query).map(unpunctuate);
  const words = [...new Set(tokens)];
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
  `).all(...parameters).map(({ id }) => taskId(id));
  if (full.length >= search.limit) return full;
  const ranked = (candidates: string[]) =>
    partialMatches(storage, searchTerms(candidates, tokens), filters, filterParameters, full, search.limit - full.length);
  const partial = words.length === 1 && stem(words[0]!) === words[0] ? [] : ranked(words);
  if (full.length || partial.length) return [...full, ...partial];
  const parts = [...new Set(words.flatMap(compoundParts))];
  return parts.length ? ranked(parts) : [];
}

function searchTerms(candidates: string[], tokens: string[]) {
  // A one-syllable noun before a particle can provide context but cannot be searched on its own.
  const contexts = new Map<string, string>();
  for (const [index, word] of tokens.entries()) {
    const next = tokens[index + 1];
    if (next?.length === 2 && particle.test(next[1]!) && /^[\uac00-\ud7a3]{2,} [\uac00-\ud7a3]/u.test(`${word} ${next}`)) {
      contexts.set(word, likePattern(`${word} ${next[0]}`));
    }
  }
  return candidates.map((word) => {
    const bare = stem(word);
    const pattern = likePattern(bare);
    return {
      phrase: charCount(bare) >= TRIGRAM ? ftsString(bare) : null,
      pattern,
      repeated: pattern + pattern.slice(1),
      original: bare === word ? null : likePattern(word),
      context: contexts.get(word),
      weight: functionWords.has(word.toLowerCase()) ? 0.05 : 1,
    };
  });
}

// Count at most two occurrences per field. A repeated note should not outweigh the subject
// of the task, and both checks use the same literal, case-insensitive LIKE as short words.
const weightedFrequency = Object.entries(fieldWeights).map(([column, weight]) => `
  CASE WHEN task_search.${column} LIKE pattern ESCAPE '\\'
    THEN ${weight} * (1 + (task_search.${column} LIKE repeated ESCAPE '\\')) ELSE 0 END`).join(" + ");

// One posting per (word, task), even when both forms match. Separate MATCH and LIKE so
// that SQLite can drive long words from the trigram index.
function partialMatches(
  storage: Storage,
  terms: ReturnType<typeof searchTerms>,
  filters: string[],
  filterParameters: (number | string)[],
  full: TaskId[],
  limit: number,
): TaskId[] {
  const postings = (condition: string) => `
    SELECT term, pattern, task_search.rowid AS id, weight, task_search.title LIKE pattern ESCAPE '\\' AS in_title,
      ${weightedFrequency} AS frequency, length(${SEARCHED_TEXT}) AS size,
      (CASE WHEN task_search.title LIKE context ESCAPE '\\' THEN 2.5 ELSE 1 END) AS proximity,
      CASE WHEN original IS NOT NULL THEN ${SEARCHED_TEXT} LIKE original ESCAPE '\\' END AS original_hit
    FROM terms CROSS JOIN task_search WHERE ${condition}`;
  // BM25-style saturation with k=2, b=0.6 and a 1,000-character reference length. FTS5 can fold
  // non-ASCII case that LIKE cannot, so an indexed posting always counts at least once.
  // Separate original and stem-only scores at 0.7, then reward distinct subject words in the title.
  return storage.db.query<{ readonly id: number }, (number | string)[]>(`
    WITH terms AS MATERIALIZED (
      SELECT key AS term, value ->> 'phrase' AS phrase, value ->> 'pattern' AS pattern, value ->> 'repeated' AS repeated,
        value ->> 'original' AS original, value ->> 'weight' AS weight, value ->> 'context' AS context
      FROM json_each(?)
    ), hits AS (
      ${postings("phrase IS NOT NULL AND task_search MATCH phrase")}
      UNION ALL
      ${postings(`phrase IS NULL AND ${SEARCHED_TEXT} LIKE pattern ESCAPE '\\'`)}
    ), scored AS (
      SELECT id, CASE WHEN in_title AND weight = 1 THEN pattern END AS subject, original_hit,
        weight * proximity AS relevance,
        max(1, frequency) / (max(1, frequency) + 0.8 + 0.0012 * size) AS saturation,
        ln(1.0 + (SELECT count(*) FROM tasks) / (1.0 + count(*) OVER (PARTITION BY term))) AS idf
      FROM hits
    )
    SELECT t.id FROM scored JOIN tasks t ON t.id = scored.id
    WHERE ${filters.join(" AND ")} AND t.id NOT IN (SELECT value FROM json_each(?))
    GROUP BY t.id
    ORDER BY sum(relevance * idf * idf * CASE original_hit
      WHEN 1 THEN max(0.7, saturation) WHEN 0 THEN 0.7 * saturation ELSE saturation END) * (
      1 + 0.2 * max(0, count(DISTINCT subject) FILTER (WHERE original_hit IS NOT 0) - 1)
        + 0.2 * max(0, count(DISTINCT subject) - 2)
    ) DESC, t.id DESC LIMIT ?
  `).all(
    JSON.stringify(terms),
    ...filterParameters,
    JSON.stringify(full),
    limit,
  ).map(({ id }) => taskId(id));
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
