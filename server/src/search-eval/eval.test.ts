import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDatabase, insertTask, insertWorkspace } from "../storage/testing.ts";
import { ask, openCopy, parseQuestions, score, summarize, timeQuestions, type Question } from "./eval.ts";

const EXAMPLE = join(import.meta.dir, "../../../scripts/search-eval.example.json");

const question = (id: string, kind: string, query: string, expected: number[]): Question =>
  ({ id, kind, query, expect: expected });

let directory = "";
let path = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "search-eval-test-"));
  path = join(directory, "toodo.sqlite3");
  createDatabase(path);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** Stores tasks with `titles` in one workspace and returns their IDs. */
function seed(titles: readonly string[]): number[] {
  const db = new Database(path, { strict: true });
  try {
    const workspace = insertWorkspace(db, "demo");
    return titles.map((title) => insertTask(db, workspace, title));
  } finally {
    db.close();
  }
}

test("ranks the expected tasks of the first ten results", () => {
  const results = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21];
  expect(score(question("a", "topic", "q", [21, 16, 12]), results, 11, 500)).toEqual({
    id: "a", kind: "topic", rank: 2, ranks: [null, 6, 2], results: results.slice(0, 10), found: 11, replyChars: 500,
  });
  expect(score(question("b", "topic", "q", [99]), [], 0, 20).rank).toBeNull();
});

test("summarizes each kind of question", () => {
  const scores = [
    score(question("a", "topic", "q", [1]), [1], 1, 100),
    score(question("b", "sentence", "q", [1]), [], 0, 20),
    score(question("c", "topic", "q", [7]), [2, 3, 4, 5, 6, 7], 6, 401),
  ];
  expect(summarize(scores)).toEqual([
    { kind: "topic", count: 2, top5: 1, top10: 2, zeroResults: 0, medianReplyChars: 250.5, maxReplyChars: 401 },
    { kind: "sentence", count: 1, top5: 0, top10: 0, zeroResults: 1, medianReplyChars: 20, maxReplyChars: 20 },
  ]);
});

test("reads the example questions and rejects a malformed file", () => {
  expect(parseQuestions(readFileSync(EXAMPLE, "utf8")).length).toBeGreaterThan(0);
  expect(() => parseQuestions(`[{"id":"a","kind":"topic","query":"q","expect":[]}]`)).toThrow("question 1 needs");
  const twice = JSON.stringify([question("a", "topic", "q", [1]), question("a", "topic", "r", [2])]);
  expect(() => parseQuestions(twice)).toThrow("two questions have the id");
});

test("asks the MCP search on a copy and leaves the given database unchanged", () => {
  const [wanted] = seed(["Limit the reconnect backoff", "Export keeps the last row"]);
  const before = readFileSync(path);
  const copy = openCopy(path);
  try {
    const found = ask(copy.storage, question("a", "topic", "reconnect backoff", [wanted]));
    expect(found.rank).toBe(1);
    expect(found.results).toEqual([wanted]);
    expect(found.replyChars).toBeGreaterThan(0);
    expect(ask(copy.storage, question("b", "topic", "nonexistent", [wanted])).found).toBe(0);
  } finally {
    copy.close();
  }
  expect(readFileSync(path).equals(before)).toBe(true);
});

test("ranks tasks the reply omitted where they belong", () => {
  // Tasks with more of the words come first. The second one's title alone is longer than a
  // whole reply, so the reply omits it and still lists the third.
  const [first, huge, third] = seed(["alpha beta gamma delta", `alpha beta gamma ${"x".repeat(25_000)}`, "alpha beta"]);
  const copy = openCopy(path);
  try {
    const found = ask(copy.storage, question("a", "sentence", "alpha beta gamma delta", [third]));
    expect(found.results).toEqual([first, huge, third]);
    expect(found.rank).toBe(3);
    expect(found.found).toBe(3);
  } finally {
    copy.close();
  }
});

test("names the question whose argument search_tasks does not take", () => {
  const copy = openCopy(path);
  try {
    const narrowed = { ...question("narrow", "topic", "backoff", [1]), fields: ["title"] };
    expect(() => ask(copy.storage, { ...narrowed, fields: ["no-such-field"] })).toThrow(`question "narrow"`);
  } finally {
    copy.close();
  }
});

test("times each question by the median of its repeats after a warm-up", () => {
  const copy = openCopy(path);
  try {
    // Every repeat reads the clock twice: the n-th timed search takes n milliseconds.
    let reads = 0;
    let time = 0;
    const now = () => {
      if (reads++ % 2 === 1) time += Math.ceil(reads / 2);
      return time;
    };
    expect(timeQuestions(copy.storage, [question("a", "topic", "backoff", [1])], now)).toEqual([{ id: "a", ms: 3 }]);
    expect(reads).toBe(10);
  } finally {
    copy.close();
  }
});
