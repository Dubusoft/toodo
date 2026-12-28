// Summaries of reviewed periods: what an agent wrote about a period, each line and topic
// with the tasks it rests on, and what changed in the period since.

import type { ReviewSummary, ReviewSummaryLine, ReviewSummaryRequest, ReviewSummaryTopic } from "../../../src/lib/api.ts";
import type { ReviewSummaryOrder } from "../../../src/lib/review-summary-request.ts";
import { changesSince, Period } from "../domain/review.ts";
import { debugString, trim } from "../domain/rust.ts";
import * as summaries from "../storage/review-summaries.ts";
import type { StoredSummary } from "../storage/review-summaries.ts";
import { setReviewSummaryRequest } from "../storage/review-summary-requests.ts";
import type { Storage } from "../storage/storage.ts";
import { command, invalidInput } from "./errors.ts";
import type { Report } from "./report/report.ts";
import { reviewed } from "./review.ts";
import type { Command } from "./types.ts";

/** A summary to save for the period and workspace it names. */
export type SaveReviewSummaryRequest = ReviewSummaryRequest & {
  readonly lines: readonly ReviewSummaryLine[];
  readonly topics: readonly ReviewSummaryTopic[];
  /** When the records it was written from were read; now when `null`. */
  readonly asOf: number | null;
};

/** The review of the period and workspace `request` names, as its summary is judged by. */
function reviewOf(storage: Storage, request: ReviewSummaryRequest): Report {
  const { period, date, from, to, workspaceId } = request;
  return reviewed(storage, { period, date, from, to, workspaceId, format: "markdown" }).report;
}

/** `stored` with what `report`, the review of its period now, adds to it. */
function shown(storage: Storage, stored: StoredSummary, { period, entries }: Report): ReviewSummary {
  const { workspaceId, asOf } = stored;
  const tasks = storage.reviewTasks().filter((task) => workspaceId === null || task.workspaceId === workspaceId);
  const { completed, reopened } = changesSince(Period.of(period.start, period.end), tasks, asOf);
  const inTopics = new Set(stored.topics.flatMap((topic) => topic.taskIds));
  return {
    ...stored,
    otherTaskIds: entries
      .filter(({ outcome, task }) => outcome === "completed" && !inTopics.has(task.id))
      .map(({ task }) => task.id),
    completedSince: completed,
    reopenedSince: reopened,
  };
}

/** Why the lines and topics cannot be saved as the summary of `report`'s period, all reasons at once so that one
 * more call can fix them; empty when they can. */
function problems(
  storage: Storage,
  { period, entries }: Report,
  workspaceId: number | null,
  lines: readonly ReviewSummaryLine[],
  topics: readonly ReviewSummaryTopic[],
): string[] {
  const inPeriod = new Set(entries.map((entry) => entry.task.id));
  const workspaceOf = new Map(storage.reviewTasks().map((task) => [task.id as number, task.workspaceId as number]));
  const unfit = (id: number) => {
    const workspace = workspaceOf.get(id);
    if (workspace === undefined) return `task ${id}, which does not exist`;
    if (workspaceId !== null && workspace !== workspaceId) {
      return `task ${id}, which is in workspace ${workspace}, not ${workspaceId}`;
    }
    return `task ${id}, which reached no milestone from ${period.from.toString()} to ${period.to.toString()}`;
  };
  const found: string[] = [];
  const checkTasks = (name: string, taskIds: readonly number[]) => {
    const missing = taskIds.filter((id) => !inPeriod.has(id));
    if (missing.length > 0) found.push(`${name} names ${missing.map(unfit).join("; ")}`);
  };
  if (lines.length === 0) found.push("it has no lines");
  lines.forEach((line, index) => {
    const name = `line ${index + 1}`;
    if (line.text === "") found.push(`${name} has no text`);
    if (line.nothingLeft && line.taskIds.length > 0) {
      found.push(`${name} says that nothing is left but names tasks; leave out its task_ids or nothing_left`);
    } else if (!line.nothingLeft && line.taskIds.length === 0) {
      found.push(`${name} names no task it rests on; only the line saying that nothing is left, with nothing_left true, may leave out task_ids`);
    }
    checkTasks(name, line.taskIds);
  });
  if (lines.filter((line) => line.nothingLeft).length > 1) found.push("more than one line has nothing_left true");
  const topicOf = new Map<number, string>();
  topics.forEach((topic, index) => {
    const name = topic.name === "" ? `topic ${index + 1}` : `topic ${debugString(topic.name)}`;
    if (topic.name === "") found.push(`${name} has no name`);
    if (topic.taskIds.length === 0) found.push(`${name} names no task`);
    checkTasks(name, topic.taskIds);
    for (const id of topic.taskIds) {
      const other = topicOf.get(id);
      if (other === undefined) topicOf.set(id, name);
      else found.push(`task ${id} is in both ${other} and ${name}; keep it in one`);
    }
  });
  return found;
}

/** Saves the summary of a period, judged in the review time zone, in place of the one it has. One that names no task
 * for a line or topic, or a task the period does not have, is rejected with every reason and changes nothing. A saved
 * one ends the request for it. */
export const saveReviewSummary = command((storage: Storage, request: SaveReviewSummaryRequest): ReviewSummary => {
  const report = reviewOf(storage, request);
  const { period, now } = report;
  const workspaceId = request.workspaceId ?? null;
  const lines = request.lines.map((line) => ({ ...line, text: trim(line.text), taskIds: [...new Set(line.taskIds)] }));
  const topics = request.topics.map((topic) => ({ name: trim(topic.name), taskIds: [...new Set(topic.taskIds)] }));
  const found = problems(storage, report, workspaceId, lines, topics);
  const asOf = request.asOf ?? now;
  if (asOf > now) found.push(`as_of ${asOf} is after now, ${now}; pass the time in seconds that the review_report you read says`);
  if (found.length > 0) {
    const read = {
      period: period.kind,
      from: period.from.toString(),
      ...(period.kind === "custom" ? { to: period.to.toString() } : {}),
      ...(workspaceId === null ? {} : { workspace_id: workspaceId }),
      format: "brief",
    };
    throw invalidInput(`the summary was not saved: ${found.join(". ")}. Take task ids from review_report ${JSON.stringify(read)}`);
  }
  const stored: StoredSummary = {
    period: period.kind,
    from: period.from.toString(),
    to: period.to.toString(),
    workspaceId,
    lines,
    topics,
    asOf,
    writtenAt: now,
  };
  storage.transaction(() => {
    summaries.saveReviewSummary(storage.db, stored);
    setReviewSummaryRequest(storage.db, stored, null, now);
  }, "immediate");
  return shown(storage, stored, report);
});

/** The period and workspace a summary is asked for, its days in the review time zone. */
export type ReviewSummaryPeriod = Omit<ReviewSummaryOrder, "requestedAt">;

export const reviewSummaryPeriod = command((storage: Storage, request: ReviewSummaryRequest): ReviewSummaryPeriod => {
  const { period } = reviewOf(storage, request);
  return { period: period.kind, from: period.from.toString(), to: period.to.toString(), workspaceId: request.workspaceId ?? null };
});

/** The summary of the period and workspace `request` names with what changed since, or `null` when none was written. */
export const getReviewSummary: Command<"getReviewSummary"> = command((storage, request) => {
  const report = reviewOf(storage, request);
  const stored = summaries.reviewSummary(storage.db, {
    workspaceId: request.workspaceId ?? null,
    from: report.period.from.toString(),
    to: report.period.to.toString(),
  });
  return stored === null ? null : shown(storage, stored, report);
});
