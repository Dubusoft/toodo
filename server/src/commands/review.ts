// Commands for reviewing the work done in a period, such as a week or a year; saved reviews
// are in `snapshots.ts`, summaries of periods in `review-summaries.ts`.

import type * as B from "../../../src/lib/api.ts";
import type { Task } from "../domain/model.ts";
import { changesSince, EmptyPeriod, Period, review, type TaskReview } from "../domain/review.ts";
import { debugString, trim } from "../domain/rust.ts";
import { StorageError } from "../storage/errors.ts";
import { reviewSummariesTouching, type StoredSummary } from "../storage/review-summaries.ts";
import * as reviews from "../storage/reviews.ts";
import type { Storage } from "../storage/storage.ts";
import { command, internal, invalidInput } from "./errors.ts";
import { parseDay, systemZone, zoned, zoneName } from "./report/calendar.ts";
import type { Day, TimeZone } from "./report/calendar.ts";
import { brief } from "./report/brief.ts";
import { csv } from "./report/csv.ts";
import { ReportPeriod } from "./report/period.ts";
import { Report } from "./report/report.ts";
import { task, type Command } from "./types.ts";

/** A reviewed task as the API carries it. Only reviews saved while the Rust server recorded
 * pull requests and commits have them; a review now has neither. */
function reviewEntry(reviewed: TaskReview, reviewedTask: Task, archived: boolean): B.ReviewEntry {
  return {
    pullRequest: null,
    task: task(reviewedTask),
    outcome: reviewed.outcome,
    at: reviewed.at,
    commits: [],
    archived,
  };
}

/** `value` as `serde_json` writes it, the fields in the order of the Rust structs as the
 * conversions build them: like `JSON.stringify`, except that an estimate amount, the only
 * float the shapes hold, keeps a decimal point (`4.0`). */
export function rustJson(value: unknown): string {
  return JSON.stringify(value).replace(/"amount":(-?\d+)(?=[,}])/g, '"amount":$1.0');
}

/** [`rustJson`] as `serde_json::to_string_pretty` writes it, indented by two spaces. */
export function rustJsonPretty(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/^(\s*"amount": -?\d+)(?=,?$)/gm, "$1.0");
}

/** The time zone reviews are judged in, with its IANA name: the one set, else the server's
 * own, else UTC when the server's has no IANA name to record. */
function effectiveTimeZone(storage: Storage): [TimeZone, string] {
  const name = reviews.reviewTimeZone(storage.db);
  if (name === null) {
    const system = systemZone();
    return [system, system];
  }
  const zone = zoneName(name);
  if (zone === null) {
    throw internal(
      `the review time zone ${debugString(name)} saved on the server is unknown to it; set another one under Settings, Review, or with set_review_time_zone`,
    );
  }
  return [zone, name];
}

/** The IANA name of the time zone a caller named, or an invalid input error. */
function requireZone(name: string): TimeZone {
  const zone = zoneName(name);
  if (zone === null) {
    throw invalidInput(
      `unknown time zone ${debugString(name)}; pass an IANA time zone name such as Europe/Berlin or America/New_York, or leave it out to use the server's`,
    );
  }
  return zone;
}

function reviewTimeZone(storage: Storage): B.ReviewTimeZone {
  return { timeZone: effectiveTimeZone(storage)[1], configured: reviews.reviewTimeZone(storage.db) };
}

/** Every task that reached a milestone in `[start, end)`, archived ones included, ordered
 * by outcome, then by time. */
export function reviewEntries(storage: Storage, start: number, end: number): B.ReviewEntry[] {
  let period: Period;
  try {
    period = Period.of(start, end);
  } catch (error) {
    throw error instanceof EmptyPeriod ? invalidInput(error.message) : error;
  }
  const tasks = storage.reviewTasks();
  const live = new Set(storage.listAllTasks().map((t) => t.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return review(period, tasks).map((reviewed) => {
    const reviewedTask = byId.get(reviewed.taskId);
    if (reviewedTask === undefined) throw new Error("a review entry belongs to a reviewed task");
    return reviewEntry(reviewed, reviewedTask, !live.has(reviewedTask.id));
  });
}

/** A reviewed period with what its report is rendered from. */
export type Reviewed = {
  readonly report: Report;
  readonly timeZoneName: string;
  readonly label: string | null;
};

/** The report of `period` as `format`, with its file name and days. */
export function rendered(period: ReportPeriod, format: B.ReportFormat, contents: string): B.ReviewReport {
  return {
    fileName: period.fileName(format),
    mediaType: format === "csv" ? "text/csv" : "text/markdown",
    from: period.from.toString(),
    to: period.to.toString(),
    contents,
  };
}

/** `stored` with what `report`, the review of its period now, adds to it. */
export function withChanges(storage: Storage, stored: StoredSummary, { period, entries }: Report): B.ReviewSummary {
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

/** The written summaries that stand for tasks of the review: those of its workspace, or of all, for days of its
 * period. None with a label, whose tasks no summary sets apart, or in a time zone other than the review's. */
function writtenFor(storage: Storage, { report: { period }, timeZoneName, label }: Reviewed, workspaceId: number | null): StoredSummary[] {
  if (label !== null || timeZoneName !== effectiveTimeZone(storage)[1]) return [];
  return reviewSummariesTouching(storage.db, { workspaceId, from: period.from.toString(), to: period.to.toString() });
}

/** The period `request` names, in its time zone or else the review time zone, and the
 * tasks reviewed in it that pass its filters. */
export function reviewed(storage: Storage, request: B.ReviewReportRequest): Reviewed {
  const requested = request.timeZone === undefined || request.timeZone === null ? "" : trim(request.timeZone);
  const [timeZone, timeZoneName] = requested === "" ? effectiveTimeZone(storage) : [requireZone(requested), requested];
  const day = (field: string, value: string | null | undefined): Day | null =>
    value === undefined || value === null ? null : parseDay(field, value);
  const date = day("date", request.date);
  const from = day("from", request.from);
  const to = day("to", request.to);
  const now = storage.now();
  const period = ReportPeriod.resolve({ kind: request.period, date, from, to }, zoned(now, timeZone).toPlainDate(), timeZone);
  // Reviews keep the work of deleted workspaces, so they are named and filtered too.
  const workspaces = [...storage.listWorkspaces(), ...storage.archivedWorkspaces()];
  const workspaceId = request.workspaceId ?? null;
  if (workspaceId !== null && !workspaces.some((workspace) => workspace.id === workspaceId)) {
    throw new StorageError({ kind: "workspace_not_found", workspace: workspaceId });
  }
  const label = request.label === undefined || request.label === null ? null : trim(request.label) || null;
  const entries = reviewEntries(storage, period.start, period.end).filter(
    (entry) => (workspaceId === null || entry.task.workspaceId === workspaceId) && (label === null || entry.task.labels.includes(label)),
  );
  const names = new Map<number, string>(workspaces.map((workspace) => [workspace.id, workspace.name]));
  return { report: new Report(period, entries, names, timeZone, now), timeZoneName, label };
}

/** Tasks of every workspace that reached a milestone from midnight of the day `from` to midnight after the day `to` (both `YYYY-MM-DD`) in the review time zone of
 * the server, archived ones included, ordered by outcome, then by time. */
export const reviewPeriod: Command<"reviewPeriod"> = command((storage, from, to) => {
  const [timeZone, timeZoneName] = effectiveTimeZone(storage);
  const first = parseDay("from", from);
  const period = ReportPeriod.resolve({ kind: "custom", date: null, from: first, to: parseDay("to", to) }, first, timeZone);
  return {
    from: period.from.toString(),
    to: period.to.toString(),
    start: period.start,
    end: period.end,
    timeZone: timeZoneName,
    entries: reviewEntries(storage, period.start, period.end),
  };
});

/** The review of a period rendered as Markdown, in full or brief, or CSV, as the web app, the MCP tool
 * `review_report`, and `toodo review` show it. The full Markdown starts with the summary written of the period. */
export const reviewReport: Command<"reviewReport"> = command((storage, request) => {
  const review = reviewed(storage, request);
  const { report } = review;
  const { period } = report;
  if (request.format === "csv") return rendered(period, "csv", csv(report));
  const written = writtenFor(storage, review, request.workspaceId ?? null);
  if (request.format === "brief") return rendered(period, "brief", brief(report, written));
  const own = written.find(({ from, to }) => from === period.from.toString() && to === period.to.toString());
  return rendered(period, "markdown", report.markdown(own === undefined ? null : withChanges(storage, own, report)));
});

/** The time zone reviewed periods are judged in. */
export const getReviewTimeZone: Command<"getReviewTimeZone"> = command((storage) => reviewTimeZone(storage));

/** Sets the IANA time zone (e.g. `Europe/Berlin`) reviewed periods are judged in, on every
 * device and for MCP and `toodo review`; `null` or blank goes back to the server's own. */
export const setReviewTimeZone: Command<"setReviewTimeZone"> = command((storage, timeZone) => {
  const name = timeZone === null ? "" : trim(timeZone);
  reviews.setReviewTimeZone(storage.db, name === "" ? null : requireZone(name));
  return reviewTimeZone(storage);
});
