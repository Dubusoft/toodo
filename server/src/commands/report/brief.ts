// The review report in brief, which an agent reads to summarize a period. Up to 31 days it gives each task's ID, title,
// and the first sentence of its completion note. A longer period rests on the summaries already written of its weeks,
// or of a year's months, and gives only the titles of the tasks that none of them covers.

import type { ReviewEntry } from "../../../../src/lib/api.ts";
import { OUTCOMES } from "../../domain/review.ts";
import { trim } from "../../domain/rust.ts";
import type { StoredSummary } from "../../storage/review-summaries.ts";
import { addDays, midnight, readDay } from "./calendar.ts";
import { oneLine, outcomeLabel, typeName } from "./format.ts";
import type { Report } from "./report.ts";

const SENTENCES = new Intl.Segmenter("en", { granularity: "sentence" });

/** The first sentence of the first line of the Markdown `note` that is not blank or a heading; empty without one. */
function firstSentence(note: string): string {
  const line = note.split("\n").map(trim).find((text) => text !== "" && !/^#{1,6}\s/.test(text)) ?? "";
  const [first] = SENTENCES.segment(line.replace(/^(?:[-*+>]|\d+\.)\s+/, ""));
  return first === undefined ? "" : trim(first.segment);
}

/** The tasks of `entries` under their outcomes, with the first sentence of their notes when `notes` is set. */
function taskLines(report: Report, entries: readonly ReviewEntry[], notes: boolean): string[] {
  const severalWorkspaces = new Set(report.entries.map((entry) => entry.task.workspaceId)).size > 1;
  const lines: string[] = [];
  for (const outcome of OUTCOMES) {
    const group = entries.filter((entry) => entry.outcome === outcome);
    if (group.length === 0) continue;
    lines.push(`## ${outcomeLabel(outcome)} (${group.length})`, "");
    for (const { task } of group) {
      const details = [
        ...(severalWorkspaces ? [report.workspace(task)] : []),
        ...(task.resolution === "not_adopted" ? ["not adopted"] : []),
      ];
      const note = notes ? firstSentence(task.completionNote ?? "") : "";
      lines.push(
        `- #${task.id} [${typeName(task.taskType)}] ${task.title}${details.length > 0 ? ` (${details.join(", ")})` : ""}${note === "" ? "" : `: ${note}`}`,
      );
    }
    lines.push("");
  }
  return lines;
}

/** What a summary covers: a week, any seven days, or a calendar month; `null` for other days. */
function unitOf({ from, to }: StoredSummary): "week" | "month" | null {
  const [first, last] = [readDay(from), readDay(to)];
  if (first === null || last === null) return null;
  if (first.until(last).days === 6) return "week";
  return first.day === 1 && last.equals(first.with({ day: first.daysInMonth })) ? "month" : null;
}

/** The summaries a report of its period rests on, in the order they take the tasks they cover: a year's months before
 * its weeks, and weeks from a Monday before others, whose days may overlap them. */
function materials(report: Report, written: readonly StoredSummary[]): StoredSummary[] {
  const rank = (summary: StoredSummary) => {
    const unit = unitOf(summary);
    if (unit === "month") return report.period.kind === "year" ? 0 : null;
    return unit === "week" ? (readDay(summary.from)?.dayOfWeek === 1 ? 1 : 2) : null;
  };
  return written
    .flatMap((summary) => {
      const order = rank(summary);
      return order === null ? [] : [{ summary, order }];
    })
    .sort((a, b) => a.order - b.order || (a.summary.from < b.summary.from ? -1 : 1))
    .map(({ summary }) => summary);
}

const ids = (entries: readonly ReviewEntry[]) => entries.map(({ task }) => `#${task.id}`).join(", ");

/** What `summary` says of the tasks `covered`: its lines and topics that rest on any of them, each with those alone. */
function summaryLines(report: Report, summary: StoredSummary, covered: readonly ReviewEntry[]): string[] {
  const completed = covered.filter(({ outcome }) => outcome === "completed");
  const open = covered.filter(({ outcome }) => outcome !== "completed");
  const named = (group: readonly ReviewEntry[], taskIds: readonly number[]) => group.filter(({ task }) => taskIds.includes(task.id));
  const unit = unitOf(summary) === "month" ? "Month" : "Week";
  const lines = [
    `## ${unit} ${summary.from} to ${summary.to} (${completed.length} completed, ${open.length} still open)`,
    "",
    `Written from the records of ${report.dateTime(summary.asOf)}.`,
    "",
  ];
  for (const { text, taskIds } of summary.lines) {
    const [done, left] = [named(completed, taskIds), named(open, taskIds)];
    if (done.length + left.length === 0) continue;
    const others = taskIds.length - done.length - left.length;
    const rests = [
      ...(done.length > 0 ? [`completed ${ids(done)}`] : []),
      ...(left.length > 0 ? [`still open ${ids(left)}`] : []),
      ...(others > 0 ? [`${others} more not counted here`] : []),
    ];
    lines.push(`- ${oneLine(text)} (${rests.join("; ")})`);
  }
  const topics = summary.topics.flatMap(({ name, taskIds }) => {
    const done = named(completed, taskIds);
    return done.length === 0 ? [] : [`${name} (${ids(done)})`];
  });
  if (topics.length > 0) lines.push(`- Topics: ${topics.join("; ")}`);
  lines.push("");
  return lines;
}

/** A long period: each task it completed, or that it touched and is still open, counts once, in the first of the
 * summaries that covers it or else by its title. A task finished after the period belongs to the one it was finished
 * in. A summary covers its days up to the records it was written from, less the tasks reopened since. */
function longLines(report: Report, written: readonly StoredSummary[]): string[] {
  const rest = new Set(
    report.entries.filter(({ outcome, task, archived }) => outcome === "completed" || (task.status !== "done" && !archived)),
  );
  const sections: { from: string; lines: string[] }[] = [];
  for (const summary of materials(report, written)) {
    const [first, last] = [readDay(summary.from), readDay(summary.to)];
    const next = last === null ? null : addDays(last, 1);
    const start = first === null ? null : midnight(first, report.timeZone);
    const end = next === null ? null : midnight(next, report.timeZone);
    if (start === null || end === null) continue;
    const covered = [...rest].filter(
      ({ at, outcome, task }) =>
        at >= start && at < end && at <= summary.asOf &&
        (outcome === "completed" || (task.milestones.reopenedAt ?? 0) <= summary.asOf),
    );
    if (covered.length === 0) continue;
    for (const entry of covered) rest.delete(entry);
    sections.push({ from: summary.from, lines: summaryLines(report, summary, covered) });
  }
  if (sections.length === 0) return taskLines(report, [...rest], false);
  return [
    "Summaries already written of parts of this period come first, each line with the tasks it rests on. Tasks \"not"
      + " counted here\" ended in another period, or changed after the summary was written: say nothing of them from that line.",
    "",
    ...sections.sort((a, b) => (a.from < b.from ? -1 : 1)).flatMap(({ lines }) => lines),
    ...(rest.size > 0 ? ["The tasks below are in none of these summaries.", ""] : []),
    ...taskLines(report, [...rest], false),
  ];
}

/** `report` in brief; `written` are the summaries of days in its period, which a long one rests on. */
export function brief(report: Report, written: readonly StoredSummary[]): string {
  const { period, entries, now } = report;
  return [
    `# ${period.title()}: ${period.label()}`,
    "",
    `Records as of ${now} (${report.dateTime(now)}).`,
    "",
    ...(entries.length === 0
      ? ["No recorded activity.", ""]
      : period.isLong() ? longLines(report, written) : taskLines(report, entries, true)),
  ].join("\n");
}
