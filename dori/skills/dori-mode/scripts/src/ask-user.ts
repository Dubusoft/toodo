import { createHash } from "node:crypto";

import { redactSecrets } from "./redact.ts";
import type { PromptKey } from "./runtime/types.ts";

/**
 * When the socket observer misses the start of a question, the screen is the fallback. The lane's runner
 * reads each lane's pane for such a prompt with `screenQuestion` and publishes one `lane.asking` per question
 * (runner/lanes.ts), which the supervisor raises as urgent `LANE_ASKING` (`askingLine`); the supervisor never reads
 * the screen itself (design D21). This module is the shared parser. Besides the question UI it reads omo's selection list,
 * which carries every other prompt that stops a lane: a permission prompt ("Permission required: <permission>") and an
 * extension's select or confirm, its own or one a subagent raised.
 */

/** A tracked wait without a second lead obligation: the questions travel separately as lane reports. */
export const REPORTED_QUESTION = "Question sent through the lane question tool as a question report.";

/**
 * A question prompt on screen: the current question's header, text and options, and how many questions it holds; a
 * selection list also names the option its Enter would pick (`selected`, an index into `options`). `ownAnswer` marks a
 * question that also takes an answer in the user's own words (the dialog's "Type your own answer" row, the widget's
 * "own answer" chip), and `widget` the collapsed widget, which Enter opens into the dialog before it takes an answer.
 */
export type ScreenQuestion = {
  readonly header?: string; readonly question: string; readonly options: readonly string[]; readonly pending: number; readonly tabs?: readonly string[];
  readonly selected?: number; readonly ownAnswer?: true; readonly widget?: true;
};

/** How many bottom lines of a pane are read: the prompt is part of the live UI at the bottom, never scrollback. */
export const ASK_SCREEN_LINES = 60;
/** At most this many non-empty lines (hints, editor, rules, status bar) may follow a prompt's last line. */
const BELOW_MAX = 10;

const OPTION = /^\s*(?:→\s*)?(?:\[[ x✓✔]\]\s*)?\d+\.\s+(.+?)\s*$/;
const OWN_ANSWER = /^\s*(?:→\s*)?Type your own answer/;
/**
 * The blocking dialog's key hints, its last lines ("↑↓ move  1-9 select ... esc cancel"): one line, or up to
 * DIALOG_HINT_LINES on a terminal too narrow for it, as a phone's.
 */
const DIALOG_HINT = /\b1-9 select\b.*\besc cancel\b/;
const DIALOG_HINT_LINES = 4;
const DIALOG_HEAD = /^\s*Ask user\b/;
/**
 * The collapsed widget an async question (waitForAnswer false) leaves above the editor. It starts at column 0, where the
 * transcript is indented, so a line of output that only quotes it never matches.
 */
const WIDGET_HEAD = /^\? (?:Question pending \((\d+) unanswered\)|(\d+) questions pending)/;
/** The widget's option chips: "[ seoul ]  [ tokyo ]  [ own answer… ]". */
const CHIP = /\[ (.+?) \]/g;
const CHIP_LINE = /\[ .+? \]/;
/** omo's selection list (ctx.ui.select, confirm, permission prompts) ends on this key-hint line. */
const SELECT_HINT = /^\s*↑↓ navigate\s+\S+ select\s+\S+ cancel\s*$/;
const SELECTED_ROW = /^\s*→\s+/;
const SCROLL_ROW = /^\s*… \d+ more (?:above|below)\s*$/;
/** The rules framing the list (and omo's editor). */
const RULE = /^\s*─{8,}\s*$/;

const clean = (s: string): string => s.replace(/\s+/g, " ").trim();
const nonEmptyAfter = (lines: readonly string[], i: number): number => lines.slice(i + 1).filter((l) => l.trim()).length;

const indent = (line: string): number => line.length - line.trimStart().length;

/**
 * Options listed from `from` on, up to the own-answer row (or the first line that is no option once some were seen).
 * A line indented deeper than the option above it is that option's description, which the dialog draws under its label.
 */
const optionsFrom = (lines: readonly string[], from: number, to: number): string[] => {
  const options: string[] = [];
  let optionIndent = 0;
  for (let i = from; i < to; i++) {
    const line = lines[i] ?? "";
    if (OWN_ANSWER.test(line)) break;
    const hit = OPTION.exec(line);
    if (hit?.[1]) { options.push(clean(hit[1])); optionIndent = indent(line); }
    else if (options.length && line.trim() && indent(line) <= optionIndent) break;
  }
  return options;
};

/** Whether an own-answer row follows the options listed from `from` on, before `to`. */
const ownAnswerFrom = (lines: readonly string[], from: number, to: number): boolean => lines.slice(from, to).some((l) => OWN_ANSWER.test(l));

/** The blocking question dialog (waitForAnswer true): "Ask user", a tab row "→ <header>  ...  Submit", the question, its options. */
const dialog = (lines: readonly string[]): ScreenQuestion | null => {
  const hint = lines.findLastIndex((l, i) => l.includes("1-9 select") && DIALOG_HINT.test(lines.slice(i, i + DIALOG_HINT_LINES).join(" ")));
  if (hint < 0 || nonEmptyAfter(lines, hint) > BELOW_MAX) return null;
  const head = lines.slice(0, hint).findLastIndex((l) => DIALOG_HEAD.test(l));
  if (head < 0) return null;
  const tabs = lines.findIndex((l, i) => i > head && i < hint && /^\s*\S.*\bSubmit\s*$/.test(l));
  const firstOption = lines.findIndex((l, i) => i > Math.max(head, tabs) && i < hint && (OPTION.test(l) || OWN_ANSWER.test(l)));
  if (tabs < 0 || firstOption < 0) return null;
  const tabNames = lines[tabs]?.replace(/\bSubmit\s*$/, "").split(/\s{2,}/).map(clean).filter(Boolean) ?? [];
  const header = tabNames.find((t) => t.startsWith("→"))?.replace(/^→\s*/, "");
  const question = clean(lines.slice(tabs + 1, firstOption).join(" "));
  if (!question) return null;
  return {
    ...(header ? { header } : {}), question, options: optionsFrom(lines, firstOption, hint), pending: Math.max(tabNames.length, 1),
    ...(tabNames.length > 1 ? { tabs: tabNames.map((t) => t.replace(/^→\s*/, "")) } : {}), ...(ownAnswerFrom(lines, firstOption, hint) ? { ownAnswer: true as const } : {}),
  };
};

/** The collapsed widget: "? Question pending (N unanswered) · 30m", "  <header> - <question>", then its option chips. */
const widget = (lines: readonly string[]): ScreenQuestion | null => {
  const head = lines.findLastIndex((l) => WIDGET_HEAD.test(l));
  if (head < 0 || nonEmptyAfter(lines, head) > BELOW_MAX + 3) return null;
  const counted = WIDGET_HEAD.exec(lines[head] ?? "");
  const pending = Number(counted?.[1] ?? counted?.[2] ?? 1);
  const at = lines.findIndex((l, i) => i > head && l.trim() !== "");
  if (at < 0) return null;
  let chipAt = -1;
  const questionLines: string[] = [];
  for (let i = at; i < lines.length && questionLines.length < 4; i++) {
    const line = lines[i] ?? "";
    if (!line.trim() || CHIP_LINE.test(line) || OPTION.test(line) || OWN_ANSWER.test(line)) { chipAt = i; break; }
    questionLines.push(clean(line));
  }
  const first = questionLines[0] ?? "";
  if (!first) return null;
  const chipLine = chipAt < 0 ? -1 : lines.slice(chipAt, chipAt + 3).findIndex((line) => CHIP_LINE.test(line));
  const chipTexts = chipLine < 0 ? [] : [...(lines[chipAt + chipLine] ?? "").matchAll(CHIP)].map((m) => clean(m[1] ?? ""));
  const chips = chipTexts.filter((c) => !/^own answer/.test(c));
  const listedFrom = chipAt >= 0 ? chipAt : at + questionLines.length;
  const options = chips.length ? chips : optionsFrom(lines, listedFrom, lines.length);
  const ownAnswer = chips.length ? chipTexts.length > chips.length : ownAnswerFrom(lines, listedFrom, lines.length);
  const split = /^(.+?) - (.+)$/.exec(first);
  const question = [split?.[2] ?? first, ...questionLines.slice(1)].join(" ");
  return { ...(split?.[1] ? { header: split[1] } : {}), question: clean(question), options, pending, ...(ownAnswer ? { ownAnswer: true as const } : {}), widget: true };
};

/**
 * The selection list: a rule, its title (a permission prompt adds its path or tool and patterns), the options with "→" on
 * the selected one, then the key hints. Its whole title is the question.
 */
const selection = (lines: readonly string[]): ScreenQuestion | null => {
  const hint = lines.findLastIndex((l) => SELECT_HINT.test(l));
  if (hint < 0 || nonEmptyAfter(lines, hint) > BELOW_MAX) return null;
  let i = hint - 1;
  while (i >= 0 && !lines[i]?.trim()) i--;
  const rows: string[] = [];
  for (; i >= 0 && lines[i]?.trim() && !RULE.test(lines[i] ?? ""); i--) rows.unshift(lines[i] ?? "");
  const top = lines.slice(0, i + 1).findLastIndex((l) => RULE.test(l));
  if (!rows.some((r) => SELECTED_ROW.test(r)) || top < 0) return null;
  const question = clean(lines.slice(top + 1, i + 1).join(" "));
  if (!question) return null;
  const listed = rows.filter((r) => !SCROLL_ROW.test(r));
  return { question, options: listed.map((r) => clean(r.replace(SELECTED_ROW, ""))), pending: 1, selected: listed.findIndex((r) => SELECTED_ROW.test(r)) };
};

/**
 * Whether `q` is omo's `external_directory` permission prompt with "Allow once" selected. omo raises it even under
 * `full-access` and against every `--permission` rule for a path whose metadata the lane sandbox hides (EPERM): it
 * cannot resolve the path, so it asks. Answering "Allow once" lets the call run into the sandbox, which refuses it
 * with an error the agent reads; "Deny" and cancel abort the agent's whole turn instead. A subagent's prompt (a task
 * child or workflow node) reaches the lane's pane through omo's task relay, which puts `<label>: ` (the child's name,
 * summary, description or id) before its title.
 */
export const sandboxOutsidePrompt = (q: ScreenQuestion): boolean =>
  /^(?:.*?: )?Permission required: external_directory\b/.test(q.question) && q.selected !== undefined && q.options[q.selected] === "Allow once";

/** The prompt waiting at the bottom of `screen` (a question or a selection list), or null when there is none. */
export const screenQuestion = (screen: string): ScreenQuestion | null => {
  const lines = screen.split("\n").slice(-ASK_SCREEN_LINES).map((l) => l.trimEnd());
  return dialog(lines) ?? widget(lines) ?? selection(lines);
};

/**
 * One question across screen reads: its header, text and options (a batch by its tabs), not the pending count. The
 * runner remembers the question it published by it, and an answer names the question it is for by it, so the key the
 * status panel shows (status-panel.ts) is the key the runner checks before it presses anything.
 */
export const questionKey = (q: ScreenQuestion): string =>
  createHash("sha256").update(JSON.stringify(q.tabs && q.tabs.length > 1 ? [q.tabs] : [q.header ?? "", q.question, q.options])).digest("hex").slice(0, 16);

/** The question's review page ("Review your answers", "enter submit"), where a batch or an own answer ends. */
const REVIEW_HINT = /\benter submit\b/;
const REVIEW_HEAD = /^\s*Review your answers\b/;

/**
 * Whether the bottom of `screen` shows the question dialog's review page, which `screenQuestion` does not read as a
 * prompt: the last question of a batch, or an answer in the user's own words, lands there, and Enter submits it.
 */
export const reviewShown = (screen: string): boolean => {
  const lines = screen.split("\n").slice(-ASK_SCREEN_LINES).map((l) => l.trimEnd());
  const hint = lines.findLastIndex((l) => REVIEW_HINT.test(l));
  return hint >= 0 && nonEmptyAfter(lines, hint) <= BELOW_MAX && lines.slice(0, hint).some((l) => DIALOG_HEAD.test(l) || REVIEW_HEAD.test(l));
};

/** An answer to an on-screen prompt: a 0-based index into its `options`, or a text in the user's own words. */
export type ScreenAnswer = { readonly option: number } | { readonly text: string };
/** One step of an answer: keys pressed together (`hc keys`), or a text typed into the blocked prompt and submitted. */
type AnswerStep = { readonly keys: readonly PromptKey[] } | { readonly text: string };

const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

/**
 * The steps that answer `q` with `answer`, as measured against omo's prompts, or why the prompt cannot take it. The
 * runner pauses between steps, so a step that opens something (the widget's dialog, the own-answer field) has drawn it
 * before the next one lands.
 * - A selection list (select, confirm, permission): arrows from the selected row to the option, then Enter. It takes no
 *   text of the user's own.
 * - The question dialog: the option's digit, which picks it and moves on (a single question submits at once, a batch
 *   goes to its next question). Only options 1 to 9 have a digit. An own answer goes down past the last option to
 *   "Type your own answer", Enter opens its field, and the text is typed and submitted into it.
 * - The collapsed widget: Enter opens it into the dialog first, then as the dialog.
 * A batch's last answer and an own answer land on the review page; the runner submits that with Enter (`reviewShown`).
 */
export const answerSteps = (q: ScreenQuestion, answer: ScreenAnswer): readonly AnswerStep[] | string => {
  if ("option" in answer) {
    const { option } = answer;
    if (!Number.isInteger(option) || option < 0 || option >= q.options.length) return `option ${option + 1} is not one of the prompt's ${q.options.length} options`;
    if (q.selected !== undefined) {
      const delta = option - q.selected;
      return [{ keys: [...Array<PromptKey>(Math.abs(delta)).fill(delta < 0 ? "up" : "down"), "enter"] }];
    }
    const digit = DIGITS[option];
    if (!digit) return `option ${option + 1} has no digit key; the prompt selects only options 1 to 9 by key`;
    return [...(q.widget ? [{ keys: ["enter"] } as const] : []), { keys: [digit] }];
  }
  if (q.selected !== undefined) return "a selection list takes no answer of the user's own words; pick one of its options";
  if (!q.ownAnswer) return "this question takes no answer of the user's own words; pick one of its options";
  return [
    ...(q.widget ? [{ keys: ["enter"] } as const] : []),
    { keys: [...Array<PromptKey>(q.options.length).fill("down"), "enter"] },
    { text: answer.text },
  ];
};

/** The urgent event line for `key`'s on-screen question, one line, secrets redacted. */
export const askingLine = (key: string, q: ScreenQuestion): string => {
  const options = q.options.length ? ` | options: ${q.options.join(" / ")}` : "";
  const more = q.pending > 1 ? ` | ${q.pending} questions pending` : "";
  const body = redactSecrets(clean(`${q.header ? `[${q.header}] ` : ""}${q.question}${options}${more}`)).slice(0, 400);
  return `LANE_ASKING ${key} waits on an on-screen question (the owner sees it in the lane panel; do not dismiss or re-ask it): ${body}`;
};
