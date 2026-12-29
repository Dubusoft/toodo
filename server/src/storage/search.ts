import type { Database } from "bun:sqlite";
import { documentId, taskId } from "../domain/model.ts";
import type { DocumentId, TaskId, WorkspaceId } from "../domain/model.ts";
import { charCount, isWhitespace } from "../domain/rust.ts";
import type { TaskStatus } from "../domain/status.ts";
import { StorageError } from "./errors.ts";
import type { Storage } from "./storage.ts";
import { LIVE_TASK } from "./task-sql.ts";

/** What can be searched: the parts of a task's own text, best first, and the documents it has. */
export const SEARCH_FIELDS = [
  "title", "conclusion", "decisions", "description", "criteria", "notes", "refs", "documents",
] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];
type Column = Exclude<SearchField, "documents">;

export type TaskSearch = {
  readonly query: string;
  /** The fields to search; every one when omitted. */
  readonly fields?: readonly SearchField[] | null;
  readonly workspace: WorkspaceId | null;
  readonly status: TaskStatus | null;
  readonly limit: number;
};

export type TaskHit = {
  readonly task: TaskId;
  /** The query's words, without their Korean endings, that the searched part of the task's own text holds. */
  readonly words: readonly string[];
  /** The document that adds the most to what the task's own text matches; null when none adds a word. */
  readonly document: DocumentMatch | null;
};

export type DocumentMatch = {
  readonly id: DocumentId;
  /** The query's words, without their Korean endings, that this document holds and the task's own text does not. */
  readonly words: readonly string[];
};

export const TRIGRAM = 3;

/**
 * The columns of `task_search`, in its order. `bm25` ranks the tasks with every word; `word` is what one word there
 * counts for in the others, where a word in several columns counts as in the best of them.
 */
const COLUMNS: Readonly<Record<Column, { readonly bm25: number; readonly word: number }>> = {
  title: { bm25: 10, word: 1.8 },
  conclusion: { bm25: 5, word: 1 },
  decisions: { bm25: 5, word: 1 },
  description: { bm25: 2, word: 1 },
  criteria: { bm25: 1, word: 0.1 },
  notes: { bm25: 1, word: 0.9 },
  refs: { bm25: 5, word: 1 },
};
const BM25_WEIGHTS = Object.values(COLUMNS).map(({ bm25 }) => bm25.toFixed(1)).join(", ");
/** What a word only in a task's documents counts for, next to one in its own text. */
const DOCUMENT_WEIGHT = 0.5;
/** What a word counts for that is not there as written. Below 1 / the title's weight, so that the word as written comes
 * first even when the bare one is in a title. */
const STEM_WEIGHT = 0.5;
/** In how many tasks a word may be to be looked for by its start too: that of a common word adds little but noise. */
const COMMON_TASKS = 200;
/** How many tasks with some of the words are ranked again by how close together the words are. */
const NEAR_TASKS = 50;
/** Within how many characters words are close. */
const NEAR_CHARS = 100;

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

// Only when the whole query misses, try the edges of unspaced Korean compounds or the parts of compound names.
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
 * Tasks whose own text has every word come first, by bm25. The remaining places go to tasks that have some of the
 * words in their own text and documents together, by inverse document frequency, field, and closeness of the words.
 */
export function searchTaskHits(storage: Storage, search: TaskSearch): TaskHit[] {
  const words = [...new Set(splitWhitespace(search.query).map(unpunctuate))];
  const fields = search.fields ?? SEARCH_FIELDS;
  const scope = searchScope(fields);
  // Criteria, like documents, do not make a task lead: their evidence has the common words of many queries.
  const leading = searchScope(fields.filter((field) => field !== "criteria"));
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
    parameters.push(`${leading.match}(${indexed.map(ftsString).join(" ")})`);
  }
  for (const word of short) {
    conditions.push(`${leading.text} LIKE ? ESCAPE '\\'`);
    parameters.push(likePattern(word));
  }
  let order = `bm25(task_search, ${BM25_WEIGHTS}), t.id DESC`;
  if (indexed.length === 0) {
    order = `${countContained("task_search.title", short)} DESC, t.id DESC`;
    parameters.push(...short.map(likePattern));
  }
  parameters.push(search.limit);
  const full = leading.text === null ? [] : storage.db.query<{ readonly id: number }, (number | string)[]>(`
    SELECT t.id FROM task_search JOIN tasks t ON t.id = task_search.rowid
    WHERE ${conditions.join(" AND ")} ORDER BY ${order} LIMIT ?
  `).all(...parameters).map(({ id }): TaskHit => ({ task: taskId(id), words, document: null }));
  if (full.length >= search.limit) return full;
  const ranked = (terms: Term[]) =>
    partialMatches(storage, scope, terms, filters, filterParameters, full, search.limit - full.length);
  const partial = ranked(words.flatMap((word, index) =>
    searchTerms(storage, word, index, (phrase) => words.length > 1 && !isCommon(storage, scope, phrase))));
  if (full.length || partial.length) return [...full, ...partial];
  const parts = [...new Set(words.flatMap(compoundParts))];
  return parts.length ? ranked(parts.flatMap((part, index) => searchTerms(storage, part, index, () => false))) : [];
}

/** The SQL that limits a search to `fields`. Column names are the only text it puts in the SQL. */
type Scope = {
  readonly columns: readonly Column[];
  /** The searched columns of `task_search` as one text; null when only documents are searched. */
  readonly text: string | null;
  /** The FTS5 column filter that goes before a phrase; empty when every column is searched. */
  readonly match: string;
  readonly documents: boolean;
};

function searchScope(fields: readonly SearchField[]): Scope {
  const all = Object.keys(COLUMNS) as Column[];
  const columns = all.filter((column) => fields.includes(column));
  return {
    columns,
    text: columns.length === 0 ? null : `(${columns.map((column) => `task_search.${column}`).join(" || ")})`,
    match: columns.length === 0 || columns.length === all.length ? "" : `{${columns.join(" ")}} : `,
    documents: fields.includes("documents"),
  };
}

/** One form of a word to look for. A task has the word when it has any of its forms, the best of which counts. */
type Term = {
  /** The place of the word in the query. */
  readonly query: number;
  readonly word: string;
  /** What finds the word in `task_search`, and in `task_document_search`. */
  readonly phrase: string;
  readonly documentPhrase: string;
  /** What finds the word as written, when `word` is only its start. */
  readonly original: string | null;
  readonly weight: number;
};

/** The FTS5 query for `word` in `index`: itself, or for a word without a trigram, any trigram that starts with it. */
function phraseOf(storage: Storage, index: "task_search" | "task_document_search", word: string): string {
  if (charCount(word) >= TRIGRAM) return ftsString(word);
  const trigrams = storage.db.query<{ readonly term: string }, [string]>(
    `SELECT term FROM ${index}_vocabulary WHERE term >= ?1 AND term < ?1 || char(1114111)`,
  ).all(word.toLowerCase());
  // A word that no trigram starts with is nowhere; as a phrase it has no trigram and matches nothing.
  return trigrams.length === 0 ? ftsString(word) : `(${trigrams.map(({ term }) => ftsString(term)).join(" OR ")})`;
}

function isCommon(storage: Storage, scope: Scope, phrase: string): boolean {
  const index = scope.text === null ? "task_document_search" : "task_search";
  return storage.db.query<{ readonly tasks: number }, [string, number]>(
    `SELECT count(*) AS tasks FROM (SELECT 1 FROM ${index} WHERE ${index} MATCH '${scope.match}' || ?1 LIMIT ?2)`,
  ).get(phrase, COMMON_TASKS + 1)!.tasks > COMMON_TASKS;
}

/**
 * The word without its ending and, when `start` allows it for that phrase, the first two syllables of a longer Korean
 * one, where most inflected words keep their root whatever follows.
 */
function searchTerms(storage: Storage, word: string, query: number, start: (phrase: string) => boolean): Term[] {
  const bare = stem(word);
  const forms = /^[\uac00-\ud7a3]{3,}$/u.test(bare) && start(ftsString(bare)) ? [bare, bare.slice(0, 2)] : [bare];
  return forms.map((form) => ({
    query,
    word: form,
    phrase: phraseOf(storage, "task_search", form),
    documentPhrase: phraseOf(storage, "task_document_search", form),
    original: form === word ? null : ftsString(word),
    weight: functionWords.has(word.toLowerCase()) ? 0.05 : 1,
  }));
}

// One hit per (word, task), the best of its forms, even when several texts of the task have it.
function partialMatches(
  storage: Storage,
  scope: Scope,
  terms: Term[],
  filters: string[],
  filterParameters: (number | string)[],
  full: TaskHit[],
  limit: number,
): TaskHit[] {
  // Only the index is read, not the texts: one query per weight tells where a word is, and one whether as written.
  const written = `CASE WHEN original IS NULL THEN 1 ELSE ${STEM_WEIGHT} END`;
  const own = (columns: readonly Column[], phrase: string, place: number, boost: string) => `
    SELECT term, query, word, task_search.rowid AS id, NULL AS document, weight, ${place} AS place,
      ${columns.includes("title") && boost === written} AS in_title, ${boost} AS boost
    FROM terms CROSS JOIN task_search
    WHERE ${phrase} IS NOT NULL AND task_search MATCH '{${columns.join(" ")}} : ' || ${phrase}`;
  const documents = (phrase: string, boost: string) => `
    SELECT term, query, word, d.task_id AS id, d.id AS document, weight, ${DOCUMENT_WEIGHT} AS place, 0 AS in_title,
      ${boost} AS boost
    FROM terms CROSS JOIN task_document_search CROSS JOIN task_documents d ON d.id = task_document_search.rowid
    WHERE ${phrase} IS NOT NULL AND task_document_search MATCH ${phrase}`;
  const sources = [
    ...[...Map.groupBy(scope.columns, (column) => COLUMNS[column].word)].map(([place, columns]) =>
      own(columns, "phrase", place, written)),
    ...(scope.columns.length === 0 ? [] : [own(scope.columns, "original", 0, "1")]),
    ...(scope.documents ? [documents("document_phrase", written), documents("original", "1")] : []),
  ];
  // Rarity alone would put one rare word ahead of nearly the whole query, so tasks with most of its words as
  // written in their own text, or all of them together with their documents, come first. A long report has most words
  // of many queries by chance. Two words as written, or three distinct stems, in the title raise the score;
  // inflections of one stem count once.
  const count = new Set(terms.map(({ query }) => query)).size;
  const most = count > 2 ? Math.ceil(count * 0.75) : count;
  type Row = {
    readonly id: number; readonly own: string; readonly documents: string; readonly rarities: string;
    readonly leads: number; readonly score: number;
  };
  const rows = storage.db.query<Row, (number | string)[]>(`
    WITH terms AS MATERIALIZED (
      SELECT key AS term, value ->> 'query' AS query, value ->> 'phrase' AS phrase,
        value ->> 'documentPhrase' AS document_phrase, value ->> 'word' AS word,
        value ->> 'original' AS original, value ->> 'weight' AS weight
      FROM json_each(?)
    ), postings AS (
      ${sources.join("\n      UNION ALL")}
    ), hits AS (
      SELECT term, query, id, word, weight, max(place) AS place, max(in_title) AS in_title, max(boost) AS boost,
        CASE WHEN count(*) = count(document) THEN json_group_array(document) END AS documents
      FROM postings GROUP BY term, id
    ), rated AS (
      SELECT *, ln(1.0 + (SELECT count(*) FROM tasks) / (1.0 + count(*) OVER (PARTITION BY term))) AS idf FROM hits
    ), best AS (
      -- SQLite takes the other columns from the row with the highest score.
      SELECT id, query, term, documents, boost, weight * idf AS rarity,
        documents IS NULL AND place > ${COLUMNS.criteria.word} AS leading,
        CASE WHEN in_title AND weight = 1 THEN word END AS subject, max(weight * boost * place * idf * idf) AS score
      FROM rated GROUP BY query, id
    )
    SELECT t.id, json_group_array(term) FILTER (WHERE documents IS NULL) AS own,
      json_group_array(json_object('term', term, 'documents', json(documents)))
        FILTER (WHERE documents IS NOT NULL) AS documents,
      json_group_object(query, rarity) AS rarities,
      sum(boost = 1 AND leading) >= ? OR sum(boost = 1) = ? AS leads,
      sum(score) * (1 + 0.2 * max(0, count(DISTINCT subject) FILTER (WHERE boost = 1) - 1)
        + 0.2 * max(0, count(DISTINCT subject) - 2)) AS score
    FROM best JOIN tasks t ON t.id = best.id
    WHERE ${filters.join(" AND ")} AND t.id NOT IN (SELECT value FROM json_each(?))
    GROUP BY t.id ORDER BY leads DESC, score DESC, t.id DESC LIMIT ?
  `).all(
    JSON.stringify(terms),
    most,
    count,
    ...filterParameters,
    JSON.stringify(full.map(({ task }) => task)),
    Math.max(limit, NEAR_TASKS),
  );
  const near = count > 2 ? nearness(storage, scope, terms, rows.slice(0, NEAR_TASKS)) : new Map<number, number>();
  const score = (row: Row) => row.score * (1 + (near.get(row.id) ?? 0));
  const again = rows.slice(0, NEAR_TASKS).sort((a, b) => b.leads - a.leads || score(b) - score(a) || b.id - a.id);
  return [...again, ...rows.slice(NEAR_TASKS)].slice(0, limit).map(({ id, own, documents }) => ({
    task: taskId(id),
    words: (JSON.parse(own) as number[]).map((term) => terms[term]!.word),
    document: bestDocument(JSON.parse(documents) as DocumentWord[], terms),
  }));
}

type Word = { readonly word: string; readonly weight: number };

/**
 * How much of the query stands close together in each of `rows`: the share, by rarity, of its words within
 * `NEAR_CHARS` characters of one text or document or in the title, which tells the subject of them all. Words
 * scattered over a long text say less about its subject, and a word alone is close to nothing.
 */
function nearness(
  storage: Storage,
  scope: Scope,
  terms: readonly Term[],
  rows: readonly { readonly id: number; readonly rarities: string }[],
): Map<number, number> {
  const rarity = new Map<number, number>();
  for (const { rarities } of rows) {
    for (const [query, value] of Object.entries(JSON.parse(rarities) as Record<string, number>)) {
      rarity.set(Number(query), Math.max(rarity.get(Number(query)) ?? 0, value));
    }
  }
  // A word's last form is its shortest, so it is found wherever a longer one is.
  const words = [...new Map(terms.map(({ query, word }) => [query, word.toLowerCase()]))]
    .flatMap(([query, word]) => (rarity.has(query) ? [{ word, weight: rarity.get(query)! }] : []));
  const whole = words.reduce((sum, { weight }) => sum + weight, 0);
  const sources = [
    ...scope.columns.map((column) => `
      SELECT rowid AS id, ${column} AS text, ${column === "title"} AS titled FROM task_search WHERE rowid IN ids`),
    ...(scope.documents ? ["SELECT task_id AS id, body AS text, 0 AS titled FROM task_documents WHERE task_id IN ids"] : []),
  ];
  type Text = { readonly id: number; readonly text: string; readonly titled: number };
  const found = storage.db.query<Text, [string]>(
    `WITH ids AS (SELECT value FROM json_each(?)) ${sources.join(" UNION ALL ")}`,
  ).all(JSON.stringify(rows.map(({ id }) => id)));
  return new Map([...Map.groupBy(found, ({ id }) => id)].map(([id, texts]) => {
    const title = texts.find(({ titled }) => titled === 1)?.text.toLowerCase() ?? "";
    const named = words.filter(({ word }) => title.includes(word));
    const others = words.filter((word) => !named.includes(word));
    return [id, Math.max(...texts.map(({ text }) => closest(text.toLowerCase(), named, others))) / whole];
  }));
}

/** The most weight that `named` and different words of `others` within `NEAR_CHARS` characters of `text` reach. */
function closest(text: string, named: readonly Word[], others: readonly Word[]): number {
  const places = others.flatMap((word) => {
    const found: { readonly at: number; readonly word: Word }[] = [];
    for (let at = text.indexOf(word.word); at >= 0; at = text.indexOf(word.word, at + 1)) found.push({ at, word });
    return found;
  }).sort((a, b) => a.at - b.at);
  const counts = new Map<Word, number>(named.map((word) => [word, 1]));
  let sum = named.reduce((total, { weight }) => total + weight, 0);
  let most = named.length > 1 ? sum : 0;
  let first = 0;
  for (const { at, word } of places) {
    if (!counts.has(word)) sum += word.weight;
    counts.set(word, (counts.get(word) ?? 0) + 1);
    for (; at - places[first]!.at > NEAR_CHARS; first++) {
      const left = places[first]!.word;
      const count = counts.get(left)! - 1;
      counts.set(left, count);
      if (count === 0) {
        counts.delete(left);
        sum -= left.weight;
      }
    }
    if (counts.size > 1) most = Math.max(most, sum);
  }
  return most;
}

type DocumentWord = { readonly term: number; readonly documents: readonly number[] };

/** The document with the most of the words that only documents have, the newest among equals. */
function bestDocument(found: readonly DocumentWord[], terms: readonly Term[]): DocumentMatch | null {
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