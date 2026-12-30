// Search benchmark: asks search_tasks the questions of a file against a copy of a database and
// prints, per kind of question, the hits in the top 5 and 10, the questions without results, and
// the reply lengths. --json writes each question's ranks, result IDs, and reply length; both are
// the same on every run. --time prints search times instead of adding them to that output.
// Usage: bun scripts/search-eval.ts --db <file> --questions <file.json> [--json <out>] [--time]
// Questions: see scripts/search-eval.example.json.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import {
  ask, formatSummary, formatTimes, openCopy, parseQuestions, summarize, timeQuestions,
} from "../server/src/search-eval/eval.ts";

const USAGE = "usage: bun scripts/search-eval.ts --db <file> --questions <file.json> [--json <out>] [--time]";

function readOptions() {
  try {
    const { values } = parseArgs({
      options: {
        db: { type: "string" },
        questions: { type: "string" },
        json: { type: "string" },
        time: { type: "boolean", default: false },
      },
    });
    const { db, questions } = values;
    if (db !== undefined && questions !== undefined) return { ...values, db, questions };
  } catch (error) {
    console.error((error as Error).message);
  }
  console.error(USAGE);
  process.exit(2);
}

const options = readOptions();
const questions = parseQuestions(readFileSync(options.questions, "utf8"));
const { storage, close } = openCopy(options.db);
try {
  const scores = questions.map((question) => ask(storage, question));
  const kinds = summarize(scores);
  console.log(formatSummary(kinds));
  if (options.json !== undefined) writeFileSync(options.json, `${JSON.stringify({ kinds, questions: scores }, null, 2)}\n`);
  if (options.time) console.log(`\n${formatTimes(timeQuestions(storage, questions))}`);
} finally {
  close();
}
