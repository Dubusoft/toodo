// The to-do list of a lane's agent, as its omo `todo` tool last showed it in the lane's conversation
// (`lane-conversation.ts`). Every call of the tool that succeeds answers with the whole list at the end of its output,
// after whatever the call printed first and before any lines the session added after it, so the newest such answer
// holds the list as it stands; the Conversation tab pins it under the conversation, as the terminal pins its todo
// panel. The list reads:
//
//   Overall: 2/4 done, 2 open.
//   Active phase 1/2 "Survey" (1/2).
//     Survey:
//       - [X] Read the conversation tab
//       - [ ] Read its entries (in progress)
//     Build:
//       - [ ] Pin the list
//       - [ ] Fold it on a phone (dropped)
//
// An emptied list says "Todo list cleared." or "Todo list is empty." instead.

// The web app reads the list from the entries, and a lane's runner (`dori/`) from the outputs it leaves out of them.

import type { LaneConversationEntry } from "./lane-conversation.ts";

/** Where a to-do stands: not started, under way, done, or dropped (omo's `abandoned`). */
export type LaneTodoStatus = "pending" | "in_progress" | "completed" | "dropped";

/** One to-do of the list: its text, as the agent wrote it, and where it stands. */
export type LaneTodo = { readonly content: string; readonly status: LaneTodoStatus };

/** One phase of the list: its name, and its to-dos in their order. */
export type LaneTodoPhase = { readonly name: string; readonly tasks: readonly LaneTodo[] };

/** A phase's line: two spaces, then its name and a colon. */
const PHASE_LINE = /^ {2}(?<name>\S.*):$/;

/** A to-do's line: four spaces, then a box, checked once the to-do is done, and its text. */
const TODO_LINE = /^ {4}- \[(?<box>[X ])\] (?<text>.*)$/;

/** The marks after an open to-do's text that say it is under way or dropped; one without either is pending. */
const OPEN_MARKS: readonly (readonly [mark: string, status: LaneTodoStatus])[] = [
  [" (in progress)", "in_progress"],
  [" (dropped)", "dropped"],
];

/** What the tool answers in place of the list once the list holds nothing. */
const EMPTY_LIST = ["Todo list cleared.", "Todo list is empty."];

/** The to-do of a line with box `box` (`X` or a space) and text `text`. */
function todoOf(box: string, text: string): LaneTodo {
  if (box === "X") return { content: text, status: "completed" };
  for (const [mark, status] of OPEN_MARKS) {
    if (text.endsWith(mark)) return { content: text.slice(0, -mark.length), status };
  }
  return { content: text, status: "pending" };
}

/**
 * The to-do list an output of omo's `todo` tool ends with, by phase. The list is the tree of phase and to-do lines
 * right under the line that names the active phase, or, without that line (as when no phase is open), the first such
 * tree; it ends at the first line that is neither, so that the lines after it are not read as to-dos. `[]` when the
 * output says the list was cleared or is empty, and `null` when it holds no list at all, as an error's output does.
 */
export function parseTodoOutput(output: string): readonly LaneTodoPhase[] | null {
  const lines = output.split(/\r?\n/);
  // The last such line, as the lines before the list may hold anything.
  let start = lines.length;
  while (start > 0 && !lines[start - 1]?.startsWith("Active phase ")) start--;
  if (start === 0) start = Math.max(0, lines.findIndex((line) => PHASE_LINE.test(line)));
  const phases: { readonly name: string; readonly tasks: LaneTodo[] }[] = [];
  for (const line of lines.slice(start)) {
    const { name } = PHASE_LINE.exec(line)?.groups ?? {};
    if (name !== undefined) {
      phases.push({ name, tasks: [] });
      continue;
    }
    const { box, text } = TODO_LINE.exec(line)?.groups ?? {};
    const phase = phases.at(-1);
    if (box === undefined || text === undefined || phase === undefined) break;
    phase.tasks.push(todoOf(box, text));
  }
  if (phases.length > 0) return phases;
  return EMPTY_LIST.some((text) => output.includes(text)) ? [] : null;
}

/**
 * The lane's to-do list as the newest answer of its `todo` tool among `entries` (oldest first) shows it: `[]` once the
 * list was emptied, and `null` while no answer shows one. An answer that does not hold the whole list is passed over
 * for an older one: a call that runs, one that failed, and an output the runner cut, which it cuts at its end
 * (LANE_CONVERSATION_OUTPUT_MAX), where the list is.
 */
export function laneTodos(entries: readonly LaneConversationEntry[]): readonly LaneTodoPhase[] | null {
  for (const entry of [...entries].reverse()) {
    if (entry.kind !== "tool" || entry.name !== "todo" || entry.output === null) continue;
    if (entry.truncated === true || entry.failed === true) continue;
    const phases = parseTodoOutput(entry.output);
    if (phases !== null) return phases;
  }
  return null;
}
