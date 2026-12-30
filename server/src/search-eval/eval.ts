// The search benchmark behind scripts/search-eval.ts: asks search_tasks a file of questions
// with known answers and scores where the answers rank and how long the replies are.

import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rustJson } from "../commands/review.ts";
import { charCount } from "../domain/rust.ts";
import { ArgumentError } from "../mcp/args.ts";
import { searchTasks, type SearchResult } from "../mcp/tools/queries.ts";
import * as requests from "../mcp/tools/requests.ts";
import { openConnections } from "../storage/database.ts";
import { Storage } from "../storage/storage.ts";

/** A search with the tasks that answer it. */
export type Question = { id: string; kind: string; query: string; expect: number[]; fields?: string[] };

/** How search_tasks answered one question. */
export type Score = {
  id: string;
  kind: string;
  /** The best rank of an expected task, from 1; null when none is in the first `TOP`. */
  rank: number | null;
  /** The rank of each task of `expect`, in its order; null outside the first `TOP`. */
  ranks: (number | null)[];
  /** The first `TOP` tasks found, best match first. */
  results: number[];
  /** How many tasks the reply names, listed and omitted. */
  found: number;
  /** The characters of the reply's JSON as the MCP tool sends it. */
  replyChars: number;
};

export type KindSummary = {
  kind: string;
  count: number;
  top5: number;
  top10: number;
  zeroResults: number;
  medianReplyChars: number;
  maxReplyChars: number;
};

/** How many results of a question are ranked. */
const TOP = 10;
const TIMED_REPEATS = 5;

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** The questions of a question file: a JSON array of `Question` with distinct IDs. */
export function parseQuestions(text: string): Question[] {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("the question file must hold a non-empty JSON array; see scripts/search-eval.example.json");
  }
  const ids = new Set<string>();
  return value.map((item, index) => {
    const { id, kind, query, expect, fields } = (item ?? {}) as Record<string, unknown>;
    const valid = isText(id) && isText(kind) && isText(query)
      && Array.isArray(expect) && expect.length > 0 && expect.every((task) => Number.isSafeInteger(task))
      && (fields === undefined || (Array.isArray(fields) && fields.every(isText)));
    if (!valid) {
      throw new Error(
        `question ${index + 1} needs "id", "kind", and "query" strings, a non-empty "expect" array of task IDs, `
          + `and optionally a "fields" array of strings; see scripts/search-eval.example.json`,
      );
    }
    if (ids.has(id)) throw new Error(`two questions have the id ${JSON.stringify(id)}; give each its own`);
    ids.add(id);
    return { id, kind, query, expect: expect as number[], ...(fields === undefined ? {} : { fields: fields as string[] }) };
  });
}

/** The score of `question`, whose reply named `found` tasks, the best being `results`. */
export function score(question: Question, results: readonly number[], found: number, replyChars: number): Score {
  const top = results.slice(0, TOP);
  const ranks = question.expect.map((task) => (top.includes(task) ? top.indexOf(task) + 1 : null));
  const best = Math.min(...ranks.map((rank) => rank ?? Infinity));
  return {
    id: question.id,
    kind: question.kind,
    rank: best === Infinity ? null : best,
    ranks,
    results: top,
    found,
    replyChars,
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The scores of each kind of question, in the order the kinds first appear. */
export function summarize(scores: readonly Score[]): KindSummary[] {
  return [...Map.groupBy(scores, (item) => item.kind)].map(([kind, items]) => {
    const replies = items.map((item) => item.replyChars);
    return {
      kind,
      count: items.length,
      top5: items.filter((item) => item.rank !== null && item.rank <= 5).length,
      top10: items.filter((item) => item.rank !== null).length,
      zeroResults: items.filter((item) => item.found === 0).length,
      medianReplyChars: median(replies),
      maxReplyChars: Math.max(...replies),
    };
  });
}

/** Calls the search_tasks tool as an agent would that passes `question` and `limit`. */
function search(storage: Storage, question: Question, limit?: number): SearchResult {
  const args = {
    query: question.query,
    ...(question.fields === undefined ? {} : { fields: question.fields }),
    ...(limit === undefined ? {} : { limit }),
  };
  try {
    return searchTasks(storage, requests.searchTasks(args));
  } catch (error) {
    if (!(error instanceof ArgumentError)) throw error;
    throw new Error(
      `question ${JSON.stringify(question.id)}: search_tasks refused it (${error.message}); `
        + `remove the argument it names from the question, or run a checkout whose search_tasks takes it`,
    );
  }
}

const namedBy = (reply: SearchResult) => [...reply.tasks.map((task) => task.id), ...reply.omitted];

/**
 * The first `TOP` tasks of `reply` best match first. A reply lists the tasks that fit and
 * omits the others, which a shorter task ranked below can follow, so with omitted tasks the
 * order is read from searches of growing limits: each adds the next task.
 */
function ranked(storage: Storage, question: Question, reply: SearchResult): number[] {
  if (reply.omitted.length === 0) return reply.tasks.slice(0, TOP).map((task) => task.id);
  const order: number[] = [];
  for (let limit = 1; limit <= Math.min(TOP, namedBy(reply).length); limit++) {
    const ids = namedBy(search(storage, question, limit));
    const added = ids.filter((id) => !order.includes(id));
    if (ids.length !== limit || added.length !== 1) {
      throw new Error(
        `question ${JSON.stringify(question.id)}: a search with limit ${limit} does not extend the one before, `
          + `so the omitted tasks cannot be ranked; make search_tasks return the reply in rank order`,
      );
    }
    order.push(added[0]);
  }
  return order;
}

/** Asks `question` with the default limit and scores the reply. */
export function ask(storage: Storage, question: Question): Score {
  const reply = search(storage, question);
  return score(question, ranked(storage, question, reply), namedBy(reply).length, charCount(rustJson(reply)));
}

/** The median milliseconds of each question's search over repeats that follow one warm-up of all. */
export function timeQuestions(
  storage: Storage,
  questions: readonly Question[],
  now: () => number = () => performance.now(),
): { id: string; ms: number }[] {
  for (const question of questions) search(storage, question);
  const times = questions.map((): number[] => []);
  for (let repeat = 0; repeat < TIMED_REPEATS; repeat++) {
    questions.forEach((question, index) => {
      const start = now();
      search(storage, question);
      times[index].push(now() - start);
    });
  }
  return questions.map((question, index) => ({ id: question.id, ms: median(times[index]) }));
}

export function formatSummary(summaries: readonly KindSummary[]): string {
  const rows = [
    ["kind", "count", "top5", "top10", "zero", "median chars", "max chars"],
    ...summaries.map((item) => [
      item.kind, item.count, item.top5, item.top10, item.zeroResults, item.medianReplyChars, item.maxReplyChars,
    ].map(String)),
  ];
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows
    .map((row) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join("  "))
    .join("\n");
}

export function formatTimes(times: readonly { id: string; ms: number }[]): string {
  return [
    ...times.map((time) => `${time.id}: ${time.ms.toFixed(2)} ms`),
    `median of queries: ${median(times.map((time) => time.ms)).toFixed(2)} ms`,
  ].join("\n");
}

/**
 * The storage of a temporary copy of the database at `path`, migrated to this checkout's
 * schema, with the read-only connection MCP searches on. `path` itself is only read.
 */
export function openCopy(path: string): { storage: Storage; close(): void } {
  if (!existsSync(path)) throw new Error(`database not found: ${path}; pass --db the path of a Toodo database file`);
  const directory = mkdtempSync(join(tmpdir(), "toodo-search-eval-"));
  const remove = () => rmSync(directory, { recursive: true, force: true });
  try {
    const copy = join(directory, "toodo.sqlite3");
    // A database in use keeps its newest rows in the write-ahead log beside it.
    for (const suffix of ["", "-wal"]) {
      if (!existsSync(path + suffix)) continue;
      copyFileSync(path + suffix, copy + suffix);
      chmodSync(copy + suffix, 0o600);
    }
    const connections = openConnections(copy);
    return {
      storage: new Storage(connections.reader),
      close() {
        connections.close();
        remove();
      },
    };
  } catch (error) {
    remove();
    throw error;
  }
}
