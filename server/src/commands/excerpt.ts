// The short pieces of a task's text and documents that a search shows with a hit, so an agent or a reader of the
// task list sees what was decided, or why the task matched, before reading the whole of it.

import type { NoteKind, Task } from "../domain/model.ts";
import { charCount, trim } from "../domain/rust.ts";
import { SEARCH_FIELDS, splitWhitespace } from "../storage/search.ts";
import type { SearchField } from "../storage/search.ts";

/** How many characters of the text an excerpt shows, besides the `…` where it is cut. */
export const EXCERPT_CHARS = 200;
/** The same for the passage of a match, which comes with an excerpt of the task. */
export const MATCH_CHARS = 120;
/** How many of them come before the word an excerpt is cut around. */
const LEAD_CHARS = 50;

export type Excerpt = {
  /** The text it is from: the completion note, the description, or a note of this kind. */
  from: "completionNote" | "description" | NoteKind;
  text: string;
};

/** The passage of a task's own text that matched, where its title and excerpt do not show it. */
export type TextMatch = {
  /** The text it is from: a decision in force, another note by its kind, a criterion, or as in an excerpt. */
  from: Excerpt["from"] | "criterion";
  text: string;
};

/** The document a hit came from; get_task_document reads it whole. */
export type DocumentExcerpt = {
  id: number;
  name: string;
  /** The passage that holds the most of the words that only the document has. */
  text: string;
};

const WORD_CHAR = /[\p{L}\p{N}]/u;
/** What may come before a repeated title: Markdown marks, punctuation, and "#id". */
const BEFORE_TITLE = /^(?:#\d+|[^\p{L}\p{N}])*/u;
/** What may follow it: the marks attached to it, then words made of marks and "#id" alone. */
const AFTER_TITLE = /^(?:#\d+|[^\p{L}\p{N}\s])*(?:\s+(?:#\d+|[^\p{L}\p{N}\s])+(?=\s|$))*\s*/u;

const letters = (text: string) => [...text].filter((char) => WORD_CHAR.test(char)).join("").toLowerCase();

/** Where the title spelled `name` by its letters and digits ends, if `text` starts with it; else null. */
function titleEnd(text: string, name: string): number | null {
  let end = BEFORE_TITLE.exec(text)![0].length;
  let read = "";
  for (const char of text.slice(end)) {
    end += char.length;
    read += letters(char);
    if (!name.startsWith(read)) return null;
    // A longer word that merely begins like the title is not a repetition of it.
    if (read === name) return WORD_CHAR.test(text.charAt(end)) ? null : end;
  }
  return null;
}

/** `text` without the repetitions of `title` it starts with, however they are marked up. */
function untitled(text: string, title: string): string {
  const name = letters(title.replace(BEFORE_TITLE, ""));
  if (name === "") return text;
  let rest = text;
  for (let end = titleEnd(rest, name); end !== null; end = titleEnd(rest, name)) {
    rest = rest.slice(end).replace(AFTER_TITLE, "");
  }
  return rest;
}

/** `text` on one line, cut to `limit` characters with character `at` among them. */
function cut(text: string, at: number, title: string, limit = EXCERPT_CHARS): string {
  const chars = [...text];
  if (chars.length <= limit) return text;
  const start = Math.max(0, Math.min(at - LEAD_CHARS, chars.length - limit));
  const end = start + limit;
  // A cut can begin at a later repetition of the title.
  const shown = untitled(trim(chars.slice(start, end).join("")), title);
  return `${start > 0 ? "…" : ""}${shown}${end < chars.length ? "…" : ""}`;
}

/** `body` on one line, without the repetitions of `title` it starts with. */
function shown(body: string, title: string): string {
  return untitled(splitWhitespace(body).join(" "), title);
}

/**
 * The part of `body` that holds the most of `words`, the first among equals, and how many it holds; its start when it
 * has none of them, as when only a document's name does.
 */
export function passage(
  body: string, words: readonly string[], title: string, limit = EXCERPT_CHARS,
): { text: string; held: number } {
  const text = shown(body, title);
  const lower = text.toLowerCase();
  const places = words.map((word) => word.toLowerCase())
    .flatMap((word) => [...lower.matchAll(new RegExp(RegExp.escape(word), "gu"))].map(({ index }) => ({ word, index })))
    .sort((a, b) => a.index - b.index);
  let at = 0;
  let most = 0;
  for (const [n, { index }] of places.entries()) {
    if (most === words.length) break;
    const held = new Set<string>();
    for (let next = n; next < places.length; next++) {
      const { word, index: start } = places[next]!;
      if (start + word.length > index + limit - LEAD_CHARS) break;
      held.add(word);
    }
    if (held.size > most) [at, most] = [index, held.size];
  }
  return { text: cut(text, charCount(lower.slice(0, at)), title, limit), held: most };
}

/** The texts of `task` that a match can be shown from, each with the field that searches it, the first preferred. */
function texts(task: Task): { field: SearchField; from: TextMatch["from"]; body: string }[] {
  const notes = task.notes.toReversed().map(({ kind, body, closedAt, author }) => ({
    field: kind === "decision" && closedAt === null && author !== "toodo" ? "decisions" as const : "notes" as const,
    from: kind,
    body,
  }));
  return [
    { field: "conclusion", from: "completionNote", body: task.completionNote ?? "" },
    ...notes.filter(({ field }) => field === "decisions"),
    { field: "description", from: "description", body: task.description },
    ...notes.filter(({ field }) => field === "notes"),
    ...task.criteria.map(({ text, evidence }) => ({
      field: "criteria" as const, from: "criterion" as const, body: `${text}\n${evidence ?? ""}`,
    })),
  ];
}

/**
 * The passage of `task`'s text in `fields` that holds the most of `words`, leaving out the words that its title or
 * `shownExcerpt` already show from a searched field. Null when nothing is left to show.
 */
export function textMatch(
  task: Task, words: readonly string[], fields: readonly SearchField[] | null, shownExcerpt: Excerpt | null,
): TextMatch | null {
  const searched = texts(task).filter(({ field }) => (fields ?? SEARCH_FIELDS).includes(field));
  const visible = [
    fields === null || fields.includes("title") ? task.title : "",
    searched.some(({ from }) => from === shownExcerpt?.from) ? shownExcerpt!.text : "",
  ].join("\n").toLowerCase();
  const left = words.filter((word) => !visible.includes(word.toLowerCase()));
  let best: TextMatch | null = null;
  let most = 0;
  for (const { from, body } of left.length === 0 ? [] : searched) {
    const { text, held } = passage(body, left, task.title, MATCH_CHARS);
    if (held > most) [best, most] = [{ from, text }, held];
  }
  return best;
}

/**
 * What to show of `task`, found with `query`: the start of its completion note, which is its
 * conclusion. Without one, the part of its notes or description that contains the most words of
 * the query, the newest note first among equals; when only its title or refs match, the start of
 * its newest note, else of its description. A leading repetition of the title is left out of each
 * text, and a text that holds nothing else is passed over. Null when the task has no other text.
 */
export function excerpt(task: Task, query: string): Excerpt | null {
  const conclusion = shown(task.completionNote ?? "", task.title);
  if (conclusion !== "") return { from: "completionNote", text: cut(conclusion, 0, task.title) };
  const words = [...new Set(splitWhitespace(query.toLowerCase()))];
  let best: Excerpt | null = null;
  let most = -1;
  for (const { kind, body } of [...task.notes.toReversed(), { kind: "description" as const, body: task.description }]) {
    const text = shown(body, task.title);
    if (text === "") continue;
    const lower = text.toLowerCase();
    const contained = words.filter((word) => lower.includes(word));
    if (contained.length <= most) continue;
    most = contained.length;
    // The longest word tells the most about why the task matched.
    const longest = contained.reduce((a, b) => (charCount(b) > charCount(a) ? b : a), "");
    best = { from: kind, text: cut(text, charCount(lower.slice(0, lower.indexOf(longest))), task.title) };
  }
  return best;
}
