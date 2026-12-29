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
const BM25_WEIGHTS = "10.0, 2.0, 1.0, 5.0, 5.0";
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

// Korean suffixes. Match the whole ending from its earliest start, not just its last particle.
// Topic, subject, object, location, conjunction, possession, direction and focus.
const particle = /[\uc740\ub294\uc774\uac00\uc744\ub97c\uc5d0\ub3c4\uc640\uacfc\uc758\ub85c\ub9cc\ub791]/u;
// Location, recipient, direction and range, optionally followed by another focus particle.
const location = /\uc5d0\uc11c|\uc5d0\uac8c|\uc73c\ub85c|\uae4c\uc9c0|\ubd80\ud130|[\uc5d0\ub85c]/u;
const focus = /[\ub294\ub3c4\ub9cc]/u;
// From a place/person, comparison, accompaniment, copula and type.
const origin = /(?:\uc5d0\uc11c|\uc73c\ub85c)\ubd80\ud130|\uc5d0\uac8c\uc11c/u;
const nominal = /\ubcf4\ub2e4|\ucc98\ub7fc|\uc774\ub791|\uc778\ub370|\uc778\uac00|\ud615/u;
// Noun + do/become/cause, including contracted past and the "do for someone" auxiliary.
const verbalizer = /\ud574\uc8fc|\uc2dc[\ud0a4\ucf30]|[\ud588\ud558\ud574\ub418\ub410\ub3fc]/u;
// Honorific -(eu)si- / -(eu)syeot-, past and prospective markers.
const inflection = /(?:\uc73c?[\uc168\uc2dc\uc2ed])?[\uc5c8\uc558\uc600]?\uaca0?/u;
// Statements, questions and polite endings.
const formal = /\uc2b5?\ub2c8[\ub2e4\uae4c]|\uc73c?\uc138\uc694|\uc154\uc11c/u;
const finalEnding = /\uc744\uae4c\uc694?|[\ub098\uc5b4\uc544]\uc694|[\ub2e4\ub098\ub2c8\uc694]/u;
// Conditionals, connectives, modifiers and nominalizations (-gi, -eum).
const conditional = /\ub2e4\uba74|\uc73c?\uba74|\uc73c\ub2c8\uae4c/u;
const connective = /[\uc5b4\uc544]\uc11c|\uc9c0\ub9cc|\uba74\uc11c|\ub294[\ub370\uc9c0]|\ub3c4\ub85d/u;
const modifier = /\uae30\ub97c?|[\uace0\uc11c\ub358\uac8c\ub294\uc744\uc740\uc74c]/u;
// Fused modifiers and nominal forms of do/become, optionally followed by a particle.
const fused = /[\ud55c\ud560\ud568\ub41c\ub420\ub428]/u;
const predicateEnding = [formal, finalEnding, conditional, connective, modifier].map((part) => part.source).join("|");
const nounEnding = `${particle.source}|(?:${location.source})${focus.source}?|${origin.source}|${nominal.source}`;
const suffix = new RegExp([
  `\ub4e4?(?:${nounEnding})`, // Optional plural -deul.
  `(?:${verbalizer.source})?${inflection.source}(?:${predicateEnding})`,
  `[\ud569\ub429]\ub2c8[\ub2e4\uae4c]`, // Formal do/become with the fused -p- marker.
  `${fused.source}(?:${particle.source}|\uc9c0)?`,
].map((part) => `${part}$`).join("|"), "u");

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
  // Use the following Korean stem as title context. A one-syllable noun before a particle
  // can contribute to a phrase, but never becomes a separate substring search.
  const contexts = new Map<string, string>();
  for (const [index, word] of tokens.entries()) {
    const next = tokens[index + 1];
    if (!next || !/^[\uac00-\ud7a3]{2,} [\uac00-\ud7a3]{2,}$/u.test(`${word} ${next}`)) continue;
    const following = next.length === 2 && particle.test(next[1]!) ? next[0] : stem(next);
    contexts.set(word, likePattern(`${word} ${following}`));
  }
  return candidates.map((word) => {
    const bare = stem(word);
    return {
      phrase: charCount(bare) >= TRIGRAM ? ftsString(bare) : null,
      pattern: likePattern(bare),
      original: bare === word ? null : likePattern(word),
      context: contexts.get(word),
      weight: functionWords.has(word.toLowerCase()) ? 0.05 : 1,
    };
  });
}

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
    SELECT term, task_search.rowid AS id, weight, task_search.title LIKE pattern ESCAPE '\\' AS in_title,
      (CASE WHEN task_search.title LIKE context ESCAPE '\\' THEN 2.5 ELSE 1 END) AS proximity,
      (CASE WHEN original IS NULL OR ${SEARCHED_TEXT} LIKE original ESCAPE '\\' THEN 1 ELSE 0.5 END) AS boost
    FROM terms CROSS JOIN task_search WHERE ${condition}`;
  // Reward multiple subject words together in a title. A single title hit (1.8) still cannot
  // outweigh the original form in the body when only the stem (0.5) appears in the title.
  return storage.db.query<{ readonly id: number }, (number | string)[]>(`
    WITH terms AS MATERIALIZED (
      SELECT key AS term, value ->> 'phrase' AS phrase, value ->> 'pattern' AS pattern,
        value ->> 'original' AS original, value ->> 'weight' AS weight, value ->> 'context' AS context
      FROM json_each(?)
    ), hits AS (
      ${postings("phrase IS NOT NULL AND task_search MATCH phrase")}
      UNION ALL
      ${postings(`phrase IS NULL AND ${SEARCHED_TEXT} LIKE pattern ESCAPE '\\'`)}
    ), scored AS (
      SELECT id, in_title AND weight = 1 AND boost = 1 AS subject_in_title,
        weight * boost * proximity * (CASE WHEN in_title THEN 1.8 ELSE 1 END) AS relevance,
        ln(1.0 + (SELECT count(*) FROM tasks) / (1.0 + count(*) OVER (PARTITION BY term))) AS idf
      FROM hits
    )
    SELECT t.id FROM scored JOIN tasks t ON t.id = scored.id
    WHERE ${filters.join(" AND ")} AND t.id NOT IN (SELECT value FROM json_each(?))
    GROUP BY t.id
    ORDER BY sum(relevance * idf * idf) * (1 + 0.2 * max(0, sum(subject_in_title) - 1)) DESC, t.id DESC LIMIT ?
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
