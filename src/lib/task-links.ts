import type { TaskId } from "@/lib/bindings";

/** A task number found in text: its id and the `#N` it was written as. */
export interface TaskNumber {
  id: TaskId;
  text: string;
}

export type TaskTextPart = string | TaskNumber;

// `#` and 1-9 digits, standing alone: not after a word character, `&` (an HTML entity like `&#12;`),
// `/` (a path or URL fragment), or another `#`, and not running on into a word. Word characters are
// ASCII, so a number followed by Hangul (a counter word after it) still counts.
const taskNumber = /(?<![A-Za-z0-9_&/#])#(\d{1,9})(?![A-Za-z0-9_])/g;

// Web addresses in plain text, whose `#fragment` is never a task number.
const url = /https?:\/\/\S+/g;

/** `text` split into its runs of text and the task numbers between them. */
export function taskTextParts(text: string): TaskTextPart[] {
  const parts: TaskTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(taskNumber)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push({ id: Number(match[1]), text: match[0] });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Like `taskTextParts`, for plain text that may hold web addresses: those stay text. */
export function plainTaskTextParts(text: string): TaskTextPart[] {
  const parts: TaskTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(url)) {
    parts.push(...taskTextParts(text.slice(last, match.index)), match[0]);
    last = match.index + match[0].length;
  }
  parts.push(...taskTextParts(text.slice(last)));
  return parts;
}

/** The distinct task ids among `parts`. */
export function taskIdsOf(parts: readonly TaskTextPart[]): TaskId[] {
  return [...new Set(parts.flatMap((part) => (typeof part === "string" ? [] : [part.id])))];
}
