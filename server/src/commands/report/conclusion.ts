// What came of a task, as the reports show it: the first sentence of its completion note.

import type { Task } from "../../../../src/lib/api.ts";
import { trim } from "../../domain/rust.ts";

const HEADING = /^#{1,6}\s/;
const ITEM = /^(?:[-*+>]|\d+[.)])\s+/;
/** A line that does not carry on the paragraph before it. */
const NEW_BLOCK = /^(?:$|#{1,6}\s|[-*+>]\s|\d+[.)]\s|\||```)/;
const BARE_URL = /^<?https?:\/\/\S+$/;
/** Punctuation that may end a sentence: before a space or the end, past closing quotes and emphasis, or full width. */
const END = /[.!?]+["'”’)\]*_`]*(?=\s|$)|[。！？]/g;
const ABBREVIATION = /(?:^|[\s(])(?:[Ee]\.g|[Ii]\.e|[Cc]f|vs|approx|Mr|Mrs|Ms|Dr|Prof)$/;

/** The paragraph or list item that starts at `lines[start]`, on one line. */
function block(lines: readonly string[], start: number): string {
  let text = (lines[start] ?? "").replace(ITEM, "");
  for (const line of lines.slice(start + 1)) {
    if (NEW_BLOCK.test(line)) break;
    text += ` ${line}`;
  }
  return text;
}

/** `text` up to the end of its first sentence, or all of it without one. A period after an abbreviation, or before a
 * word in lower case, ends none. */
function sentence(text: string): string {
  for (const match of text.matchAll(END)) {
    const end = match.index + match[0].length;
    if (match[0].startsWith(".") && (ABBREVIATION.test(text.slice(0, match.index)) || /^\s+(?!https?:)[a-z]/.test(text.slice(end)))) {
      continue;
    }
    return text.slice(0, end);
  }
  return text;
}

/** The first sentence of the first paragraph or list item of the task's Markdown completion note, headings aside; empty
 * without one. A first line that only names the task and its result, such as `Task #12: merged.`, is passed over when
 * a line of text follows it, as the Recap screen does. */
export function conclusion({ id, title, completionNote }: Pick<Task, "id" | "title" | "completionNote">): string {
  const lines = (completionNote ?? "").split("\n").map(trim);
  const text = lines.flatMap((line, index) => (line === "" || HEADING.test(line) ? [] : [index]));
  const [first, second] = text;
  if (first === undefined) return "";
  const line = lines[first] ?? "";
  const namesTask = line.startsWith(`${title}:`) || new RegExp(`^[^#:.]{0,20}#${id}:`).test(line);
  const passOver = namesTask && second !== undefined && !BARE_URL.test(lines[second] ?? "");
  return sentence(block(lines, passOver ? second : first));
}
