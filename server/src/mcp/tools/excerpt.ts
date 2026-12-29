// The short piece of a task's text that search_tasks shows with a hit, so an agent sees what
// was decided, or why the task matched, before it reads the whole task.

import type { NoteKind, Task } from "../../domain/model.ts";
import { charCount, trim } from "../../domain/rust.ts";
import { splitWhitespace } from "../../storage/search.ts";

/** How many characters of the text an excerpt shows, besides the `…` where it is cut. */
export const EXCERPT_CHARS = 200;
/** How many of them come before the word an excerpt is cut around. */
const LEAD_CHARS = 50;

export type Excerpt = {
  /** The text it is from: the completion note, the description, or a note of this kind. */
  from: "completionNote" | "description" | NoteKind;
  text: string;
};

/** `text` on one line, cut to `EXCERPT_CHARS` characters with character `at` among them. */
function cut(text: string, at: number): string {
  const chars = [...text];
  if (chars.length <= EXCERPT_CHARS) return text;
  const start = Math.max(0, Math.min(at - LEAD_CHARS, chars.length - EXCERPT_CHARS));
  const end = start + EXCERPT_CHARS;
  return `${start > 0 ? "…" : ""}${trim(chars.slice(start, end).join(""))}${end < chars.length ? "…" : ""}`;
}

/**
 * What to show of `task`, found with `query`: the start of its completion note, which is its
 * conclusion. Without one, the part of its notes or description that contains the most words of
 * the query, the newest note first among equals; when only its title or refs match, the start of
 * its newest note, else of its description. Null when the task has none of these.
 */
export function excerpt(task: Task, query: string): Excerpt | null {
  const oneLine = (text: string) => splitWhitespace(text).join(" ");
  if (task.completionNote !== null) return { from: "completionNote", text: cut(oneLine(task.completionNote), 0) };
  const words = [...new Set(splitWhitespace(query.toLowerCase()))];
  let best: Excerpt | null = null;
  let most = -1;
  for (const { kind, body } of [...task.notes.toReversed(), { kind: "description" as const, body: task.description }]) {
    const text = oneLine(body);
    if (text === "") continue;
    const lower = text.toLowerCase();
    const contained = words.filter((word) => lower.includes(word));
    if (contained.length <= most) continue;
    most = contained.length;
    // The longest word tells the most about why the task matched.
    const longest = contained.reduce((a, b) => (charCount(b) > charCount(a) ? b : a), "");
    best = { from: kind, text: cut(text, charCount(lower.slice(0, lower.indexOf(longest)))) };
  }
  return best;
}
