// The review report in brief, which an agent reads to summarize a period: each task's ID, title, and the first
// sentence of its completion note.

import { OUTCOMES } from "../../domain/review.ts";
import { trim } from "../../domain/rust.ts";
import { outcomeLabel, typeName } from "./format.ts";
import type { Report } from "./report.ts";

const SENTENCES = new Intl.Segmenter("en", { granularity: "sentence" });

/** The first sentence of the first line of the Markdown `note` that is not blank or a heading; empty without one. */
function firstSentence(note: string): string {
  const line = note.split("\n").map(trim).find((text) => text !== "" && !/^#{1,6}\s/.test(text)) ?? "";
  const [first] = SENTENCES.segment(line.replace(/^(?:[-*+>]|\d+\.)\s+/, ""));
  return first === undefined ? "" : trim(first.segment);
}

export function brief(report: Report): string {
  const { period, entries, now } = report;
  const severalWorkspaces = new Set(entries.map((entry) => entry.task.workspaceId)).size > 1;
  const lines = [`# ${period.title()}: ${period.label()}`, "", `Records as of ${now} (${report.dateTime(now)}).`, ""];
  if (entries.length === 0) lines.push("No recorded activity.", "");
  for (const outcome of OUTCOMES) {
    const group = entries.filter((entry) => entry.outcome === outcome);
    if (group.length === 0) continue;
    lines.push(`## ${outcomeLabel(outcome)} (${group.length})`, "");
    for (const { task } of group) {
      const details = [
        ...(severalWorkspaces ? [report.workspace(task)] : []),
        ...(task.resolution === "not_adopted" ? ["not adopted"] : []),
      ];
      const note = firstSentence(task.completionNote ?? "");
      lines.push(
        `- #${task.id} [${typeName(task.taskType)}] ${task.title}${details.length > 0 ? ` (${details.join(", ")})` : ""}${note === "" ? "" : `: ${note}`}`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}
