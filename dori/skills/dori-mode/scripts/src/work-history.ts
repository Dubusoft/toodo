import type { ToodoTask } from "./autopilot.ts";
import { oneLine } from "./line-text.ts";
import { redactSecrets } from "./redact.ts";
import type { ToodoClient } from "./toodo-client.ts";

/**
 * The record of the work that a lead session's first `dori inbox take` with events prints above them, so a new lead
 * knows what is under way and what was concluded and decided lately: the open tasks with their pause reasons, blockers
 * and decisions in force, then the tasks finished in the last days with their conclusions and what the owner decided.
 * Reference only, no events.
 */

/** The most bytes it adds to a take, header included. */
export const WORK_MAX_BYTES = 8192;
/** How far back finished tasks reach. */
const FINISHED_DAYS = 3;
/** The most characters of one title, of a decision or blocker, and of a finished task's lines, which are many. */
const TITLE_CHARS = 100;
const TEXT_CHARS = 240;
const FINISHED_CHARS = 140;
/** The most paused tasks shown, latest first. */
const PAUSED = 5;
/** The most decisions in force shown for one task, latest first. */
const DECISIONS = 2;
/** The notes Toodo writes itself when criteria change: a record of an edit, not a choice about the work. */
const CRITERIA_NOTE = /^(?:Added|Removed|Reworded) completion criteria:/;
/** The progress note Toodo records with `pause_task`, with its reason. */
const PAUSE_NOTE = /^Paused: /;

const HEADER = `WORK The lines below are Toodo's record of the work under way and of what finished in the last ${FINISHED_DAYS} days, for reference only: excerpts, not events or requests. Before you say what a task decided, did or left, or build on it, read it with get_task_context {"id": N}.`;

const size = (line: string): number => Buffer.byteLength(line) + 1;

const excerpt = (text: string, max: number): string => {
  const flat = oneLine(redactSecrets(text));
  return flat.length > max ? `${flat.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…` : flat;
};

/** A conclusion without the title Dori's result posts put on a line of its own before it. */
const conclusionText = (t: ToodoTask): string => {
  const text = (t.completionNote ?? "").trim();
  const [first = "", ...rest] = text.split("\n");
  return first.startsWith(t.title) && rest.some((line) => line.trim()) ? rest.join("\n") : text;
};

const paused = (t: ToodoTask): boolean => t.status === "planned" && t.pausedAt !== null;

const taskLines = (t: ToodoTask): string[] => {
  const notes = (t.notes ?? []).filter((n) => !n.closed);
  const done = t.status === "done";
  const max = done ? FINISHED_CHARS : TEXT_CHARS;
  const blocker = done ? undefined : notes.findLast((n) => n.kind === "blocker");
  const pause = paused(t) ? notes.findLast((n) => n.kind === "progress" && PAUSE_NOTE.test(n.body)) : undefined;
  const decisions = notes.filter((n) => n.kind === "decision" && !CRITERIA_NOTE.test(n.body) && (!done || n.byOwner)).slice(-DECISIONS).reverse();
  const status = done && t.resolution === "not_adopted" ? "done, not adopted" : paused(t) ? "paused" : t.status;
  return [
    `WORK #${t.id} (${status}, workspace ${t.workspaceId}) ${excerpt(t.title, TITLE_CHARS)}`,
    ...(done ? [`  | conclusion: ${excerpt(conclusionText(t), max) || "none recorded"}`] : []),
    ...(pause ? [`  | paused: ${excerpt(pause.body.replace(PAUSE_NOTE, ""), max)}`] : []),
    ...(blocker ? [`  | blocker: ${excerpt(blocker.body, max)}`] : []),
    ...decisions.map((n) => `  | decision: ${excerpt(n.body, max)}`),
  ];
};

/** The lines to print, none when there is no such task. Throws ToodoUnreadable when Toodo cannot be read. */
export const workLines = async (reader: Pick<ToodoClient, "tasksWhere">, now: number): Promise<string[]> => {
  const [open, finished] = await Promise.all([
    reader.tasksWhere({ statuses: ["in_progress", "in_review", "planned"] }),
    reader.tasksWhere({ statuses: ["done"], completedSince: Math.floor(now / 1000) - FINISHED_DAYS * 86_400 }),
  ]);
  const started = open.filter((t) => t.status !== "planned").sort((a, b) => b.id - a.id);
  const held = open.filter(paused).sort((a, b) => (b.pausedAt ?? 0) - (a.pausedAt ?? 0)).slice(0, PAUSED);
  const tasks = [...started, ...held, ...finished.sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))];
  if (!tasks.length) return [];
  const more = (n: number): string => `WORK ${n} more not shown: list_tasks, or search_tasks {"query": "..."}`;
  const lines = [HEADER];
  let room = WORK_MAX_BYTES - size(HEADER) - size(more(tasks.length));
  for (const [i, t] of tasks.entries()) {
    const block = taskLines(t);
    room -= block.reduce((sum, line) => sum + size(line), 0);
    if (room < 0) return [...lines, more(tasks.length - i)];
    lines.push(...block);
  }
  return lines;
};
