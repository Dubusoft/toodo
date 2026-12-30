import type {
  PullRequestSnapshot,
  ReviewEntry,
  ReviewSummaryRequest,
  ReviewSummaryTopic,
  Task,
  TaskId,
  TaskType,
  Timestamp,
  WorkspaceId,
} from "@/lib/bindings";
import type { ReviewSummaryStatus } from "@/lib/review-summary-request";
import { activeSeconds, formatDate } from "@/lib/timeline";
import {
  dueEnd,
  dueState,
  estimatedSeconds,
  secondsPastDue,
} from "@/lib/plan";
import { en, type Messages } from "@/locales/en";
import type { Locale } from "@/lib/i18n";

export type PeriodKind = "week" | "month" | "quarter" | "year" | "custom";

/**
 * A reviewed period: the calendar days `from` to `to`, both included, as `YYYY-MM-DD`. The server
 * judges them in its review time zone, so a period covers the same time on every device.
 */
export interface ReviewPeriod {
  kind: PeriodKind;
  from: string;
  to: string;
}

function parseDay(day: string): [number, number, number] {
  const [year, month, date] = day.split("-").map(Number);
  return [year, month - 1, date];
}

function localMidnight(day: string, days = 0): Date {
  const [year, month, date] = parseDay(day);
  return new Date(year, month, date + days);
}

function dayOf(date: Date): string {
  return formatDate(date.getTime() / 1000);
}

/** The Monday of the week containing `date`, as `YYYY-MM-DD` in the local time zone. */
export function startOfWeek(date: Date): string {
  const sinceMonday = (date.getDay() + 6) % 7;
  return dayOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() - sinceMonday));
}

export function addDays(day: string, days: number): string {
  return dayOf(localMidnight(day, days));
}

export function weekStarting(day: string): ReviewPeriod {
  return { kind: "week", from: day, to: addDays(day, 6) };
}

const monthsPerPeriod = { month: 1, quarter: 3, year: 12 } as const;

function monthsPeriod(kind: "month" | "quarter" | "year", year: number, firstMonth: number): ReviewPeriod {
  const months = monthsPerPeriod[kind];
  return {
    kind,
    from: dayOf(new Date(year, firstMonth, 1)),
    to: dayOf(new Date(year, firstMonth + months, 0)),
  };
}

/**
 * The week (from its Monday), month, quarter, or year containing the day `day`. A custom
 * period becomes the single day.
 */
export function periodContaining(kind: PeriodKind, day: string): ReviewPeriod {
  const [year, month] = parseDay(day);
  switch (kind) {
    case "week":
      return weekStarting(startOfWeek(localMidnight(day)));
    case "month":
      return monthsPeriod(kind, year, month);
    case "quarter":
      return monthsPeriod(kind, year, month - (month % 3));
    case "year":
      return monthsPeriod(kind, year, 0);
    case "custom":
      return { kind, from: day, to: day };
  }
}

/** The period `steps` periods later (earlier when negative); a custom period moves by its length. */
export function shiftPeriod(period: ReviewPeriod, steps: number): ReviewPeriod {
  switch (period.kind) {
    case "week":
      return weekStarting(addDays(period.from, 7 * steps));
    case "month":
    case "quarter":
    case "year": {
      const [year, month] = parseDay(period.from);
      return monthsPeriod(period.kind, year, month + monthsPerPeriod[period.kind] * steps);
    }
    case "custom": {
      const length = periodDays(period);
      return { kind: "custom", from: addDays(period.from, length * steps), to: addDays(period.to, length * steps) };
    }
  }
}

/**
 * Whether the recap of `period` goes by its weeks, or a year's months, rather than by its tasks: a month, quarter, or
 * year, or a custom period of more than 31 days. The server's brief report draws the same line (`isLong`).
 */
function isLongPeriod(period: ReviewPeriod): boolean {
  if (period.kind === "week") return false;
  return period.kind !== "custom" || periodDays(period) > 31;
}

/** The weeks, from their Mondays, or for a year the months, that a long period touches, in full. */
function partsOf(period: ReviewPeriod): ReviewPeriod[] {
  const parts: ReviewPeriod[] = [];
  let part = periodContaining(period.kind === "year" ? "month" : "week", period.from);
  for (; part.from <= period.to; part = shiftPeriod(part, 1)) parts.push(part);
  return parts;
}

function periodDays(period: ReviewPeriod): number {
  return Math.round((localMidnight(period.to, 1).getTime() - localMidnight(period.from).getTime()) / 86_400_000);
}

/** The day of `at` as `YYYY-MM-DD` in the IANA time zone `timeZone`. */
export function dayIn(at: Timestamp, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at * 1000);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function formatReviewDay(day: string, locale: Locale): string {
  return locale === "en" ? day : localMidnight(day).toLocaleDateString(locale, { dateStyle: "medium" });
}

export function formatReviewMonth(month: string, locale: Locale): string {
  return locale === "en" ? month : localMidnight(`${month}-01`).toLocaleDateString(locale, { year: "numeric", month: "short" });
}

export function periodLabel(period: ReviewPeriod, { m, locale }: { readonly m: Messages; readonly locale: Locale } = { m: en, locale: "en" }): string {
  const [year, month] = parseDay(period.from);
  switch (period.kind) {
    case "month":
      return formatReviewMonth(period.from.slice(0, 7), locale);
    case "quarter":
      return m.review.quarterLabel(year, Math.floor(month / 3) + 1);
    case "year":
      return m.review.yearLabel(year);
    case "week":
    case "custom":
      return m.review.dateRange(formatReviewDay(period.from, locale), formatReviewDay(period.to, locale));
  }
}

const reviewSections = ["changed", "fixed", "learned", "maintained", "unchanged"] as const;

/** What a completed task meant for the product, by its type and whether its result was adopted. */
export type ReviewSection = (typeof reviewSections)[number];

/** A completed task with the completed tasks that followed up on it. */
export interface ReviewThread {
  entry: ReviewEntry;
  followUps: ReviewEntry[];
}

const sectionOfType: Record<TaskType, ReviewSection> = {
  feat: "changed",
  modify: "changed",
  fix: "fixed",
  rnd: "learned",
  refactor: "maintained",
  docs: "maintained",
  test: "maintained",
  chore: "maintained",
};

function sectionOf({ task }: ReviewEntry): ReviewSection {
  return task.resolution === "not_adopted" ? "unchanged" : sectionOfType[task.taskType];
}

/**
 * The completed entries by section, each follow-up folded under the task it follows up on; empty sections are left
 * out. A follow-up names that task in its title as `#<number>`, and only a lower number counts, so that no chain
 * can loop. It joins the farthest adopted task up that chain, in that task's section whatever its own type, while a
 * task that was not adopted stands alone. `tasks` counts the threads' heads and follow-ups.
 */
export function completedSections(
  entries: ReviewEntry[],
): { section: ReviewSection; tasks: number; threads: ReviewThread[] }[] {
  const completed = new Map(
    entries.filter((entry) => entry.outcome === "completed").map((entry) => [entry.task.id, entry]),
  );
  const parentOf = ({ task }: ReviewEntry) => {
    for (const [, number] of task.title.matchAll(/#(\d+)/g)) {
      const parent = Number(number) < task.id ? completed.get(Number(number)) : undefined;
      if (parent) return parent;
    }
  };
  const headOf = (entry: ReviewEntry) => {
    let head = entry;
    if (entry.task.resolution === "not_adopted") return head;
    for (let ancestor = parentOf(entry); ancestor; ancestor = parentOf(ancestor)) {
      if (ancestor.task.resolution !== "not_adopted") head = ancestor;
    }
    return head;
  };
  const followUpsByHead = new Map<ReviewEntry, ReviewEntry[]>();
  for (const entry of completed.values()) {
    const head = headOf(entry);
    const followUps = followUpsByHead.get(head) ?? [];
    if (head !== entry) followUps.push(entry);
    followUpsByHead.set(head, followUps);
  }
  const threads = [...followUpsByHead]
    .map(([entry, followUps]) => ({ entry, followUps: followUps.sort((a, b) => a.at - b.at || a.task.id - b.task.id) }))
    .sort(
      (a, b) =>
        b.followUps.length - a.followUps.length || b.entry.at - a.entry.at || b.entry.task.id - a.entry.task.id,
    );
  return reviewSections.flatMap((section) => {
    const matching = threads.filter(({ entry }) => sectionOf(entry) === section);
    const tasks = matching.reduce((total, { followUps }) => total + 1 + followUps.length, 0);
    return matching.length === 0 ? [] : [{ section, tasks, threads: matching }];
  });
}

/** The entries of work still open at the end of the review: neither completed, done since, nor archived. */
export function remainingEntries(entries: ReviewEntry[]): ReviewEntry[] {
  return entries.filter(
    ({ outcome, task, archived }) => outcome !== "completed" && task.status !== "done" && !archived,
  );
}

/** A sentence ends at punctuation before a space, unless a digit precedes it as in a list number, or at `。`. */
const sentenceEnd = /(?<!\d)[.!?](?=\s)|。/;

/**
 * The first sentence of a task's completion note, to say what came of it; `null` without a note. A first line that
 * only names the task and its result, such as `Task #12: merged.`, is passed over when another line follows.
 */
export function noteLead(task: Pick<Task, "id" | "title" | "completionNote">): string | null {
  const [first, second] = (task.completionNote ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (first === undefined) return null;
  const namesTask = first.startsWith(`${task.title}:`) || new RegExp(`^[^#:.]{0,20}#${task.id}:`).test(first);
  const line = namesTask && second !== undefined ? second : first;
  const end = sentenceEnd.exec(line);
  return end === null ? line : line.slice(0, end.index + 1);
}

export function commitSubject(message: string): string {
  return message.split("\n", 1)[0];
}

/** The pull request number of a GitHub pull request URL. */
export function pullRequestNumber(url: string): string | null {
  return /\/pull\/(\d+)/.exec(url)?.[1] ?? null;
}

/** The number, size, and reviews of a merged pull request, e.g. `#12, +10/-3 in 2 files, 1 review`. */
export function pullRequestStats(pullRequest: PullRequestSnapshot, m: Messages): string {
  return m.review.pullRequestStats(pullRequest);
}

/** Size of the merged pull requests of completed tasks, summed. */
export interface ChangeStat {
  pullRequests: number;
  additions: number;
  deletions: number;
  changedFiles: number;
}

/** The median of durations in seconds over the tasks that reached both milestones. */
export interface DurationStat {
  median: number;
  tasks: number;
}

/** A week or month of a longer period, with the tasks completed in the days `from` to `to` they share. */
export interface PeriodPart {
  /** The whole week or month, which may reach out of the longer period. */
  period: ReviewPeriod;
  from: string;
  to: string;
  completed: number;
}

export interface ReviewSummary {
  completed: number;
  /** Completed tasks that were concluded without merging, e.g. research that was not adopted. */
  notAdopted: number;
  /** Tasks of the period that are still open, as `remainingEntries` lists them. */
  remaining: number;
  commits: number;
  /** Planned to completed. */
  leadTime: DurationStat | null;
  /** Started to completed. */
  cycleTime: DurationStat | null;
  /** Time spent in progress or in review, leaving out pauses. */
  activeTime: DurationStat | null;
  /** Opened for review to merged, or to completed when the merge time is unknown. */
  reviewTime: DurationStat | null;
  /** Tasks completed in each week of a long period, or each month of a year; `null` for a short one. */
  parts: PeriodPart[] | null;
  /** Merged pull requests of completed tasks; `null` when none was recorded. */
  changes: ChangeStat | null;
}

function median(values: number[]): DurationStat | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return { median: value, tasks: sorted.length };
}

function durations(entries: ReviewEntry[], span: (entry: ReviewEntry) => [Timestamp | null, Timestamp | null]) {
  return entries.flatMap((entry) => {
    const [from, to] = span(entry);
    return from === null || to === null ? [] : [to - from];
  });
}

/** A bare GitHub pull request URL, also with a path, query, or fragment after the number. */
const githubPullRequestUrl = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+(?:[/?#].*)?$/i;

/**
 * The pull request URL a task references: the first ref, in ref order, that is either
 * `pr:<url>` (returned without the prefix) or a bare GitHub pull request URL such as
 * `https://github.com/acme/toodo/pull/7`; `null` when it has none.
 */
export function pullRequestRef(task: Pick<Task, "refs">): string | null {
  for (const ref of task.refs) {
    if (ref.startsWith("pr:") && /^https?:\/\//.test(ref.slice(3))) return ref.slice(3);
    if (githubPullRequestUrl.test(ref)) return ref;
  }
  return null;
}

/**
 * Counts and durations of the reviewed period, from the recorded milestones of its entries;
 * completions are counted per week or month in `timeZone`, the one the period was judged in.
 */
export function summarize(period: ReviewPeriod, entries: ReviewEntry[], timeZone: string): ReviewSummary {
  const completed = entries.filter((entry) => entry.outcome === "completed");
  const completedDays = completed.map(({ at }) => dayIn(at, timeZone));
  const pullRequests = completed.flatMap(({ pullRequest }) => (pullRequest ? [pullRequest] : []));
  return {
    completed: completed.length,
    notAdopted: completed.filter(({ task }) => task.resolution === "not_adopted").length,
    remaining: remainingEntries(entries).length,
    commits: entries.reduce((total, entry) => total + entry.commits.length, 0),
    leadTime: median(durations(completed, ({ task, at }) => [task.milestones.plannedAt, at])),
    cycleTime: median(durations(completed, ({ task, at }) => [task.milestones.startedAt, at])),
    activeTime: median(
      completed.flatMap(({ task, at }) => {
        const active = activeSeconds(task.timeline, at);
        return active === null ? [] : [active];
      }),
    ),
    reviewTime: median(
      durations(completed, ({ task, at }) => [task.milestones.reviewAt, at]),
    ),
    parts: isLongPeriod(period)
      ? partsOf(period).map((part) => {
          const from = part.from < period.from ? period.from : part.from;
          const to = part.to > period.to ? period.to : part.to;
          return { period: part, from, to, completed: completedDays.filter((day) => from <= day && day <= to).length };
        })
      : null,
    changes:
      pullRequests.length === 0
        ? null
        : pullRequests.reduce(
            (total, pullRequest) => ({
              pullRequests: total.pullRequests + 1,
              additions: total.additions + pullRequest.additions,
              deletions: total.deletions + pullRequest.deletions,
              changedFiles: total.changedFiles + pullRequest.changedFiles,
            }),
            { pullRequests: 0, additions: 0, deletions: 0, changedFiles: 0 },
          ),
  };
}

/** A task that was done after its due date, or was still open after it. */
export interface LateTask {
  task: Task;
  dueDate: string;
  done: boolean;
  /** Seconds from the end of the due day to completion, or to the end of the period for an open task. */
  secondsLate: number;
}

/** How the work of a period went against its plan: estimates and due dates. */
export interface PlanVsActual {
  /** Completed tasks with an estimate and a recorded active time; durations in seconds. */
  time: { tasks: number; estimated: number; actual: number } | null;
  /** Completed tasks with a due date, and how many of them were done by it. */
  dueDates: { tasks: number; onTime: number } | null;
  /** Completed tasks done late and open tasks past their due date, the latest first. */
  late: LateTask[];
}

/**
 * Estimates and due dates of the reviewed tasks against what happened. An open task counts
 * as late when its due date passed before `periodEnd`, the end of the period, or before `now`
 * while the period is still under way. Null when there is nothing to compare: no completed task with both an estimate
 * and an active time, none with a due date, and no late task.
 */
export function planVsActual(periodEnd: Timestamp, entries: ReviewEntry[], now: Timestamp): PlanVsActual | null {
  const cutoff = Math.min(now, periodEnd);
  const completed = entries.filter((entry) => entry.outcome === "completed");
  const timed = completed.flatMap(({ task, at }) => {
    const estimated = estimatedSeconds(task.estimate);
    const actual = activeSeconds(task.timeline, at);
    return estimated === null || actual === null ? [] : [{ estimated, actual }];
  });
  const due = completed.flatMap(({ task }) => {
    const state = dueState(task, now);
    return state === "on_time" || state === "late" ? [state] : [];
  });
  const late = entries
    .flatMap(({ task, outcome }): LateTask[] => {
      if (task.dueDate === null) return [];
      if (task.status === "done") {
        return outcome === "completed" && dueState(task, now) === "late"
          ? [{ task, dueDate: task.dueDate, done: true, secondsLate: secondsPastDue(task, now) }]
          : [];
      }
      const end = dueEnd(task.dueDate);
      return cutoff >= end ? [{ task, dueDate: task.dueDate, done: false, secondsLate: cutoff - end }] : [];
    })
    .sort((a, b) => b.secondsLate - a.secondsLate || a.task.id - b.task.id);
  if (timed.length === 0 && due.length === 0 && late.length === 0) return null;
  return {
    time:
      timed.length === 0
        ? null
        : {
            tasks: timed.length,
            estimated: timed.reduce((total, { estimated }) => total + estimated, 0),
            actual: timed.reduce((total, { actual }) => total + actual, 0),
          },
    dueDates:
      due.length === 0 ? null : { tasks: due.length, onTime: due.filter((state) => state === "on_time").length },
    late,
  };
}

/** Estimated against active time, e.g. `12h estimated, 15h active (4 tasks, 1.25x)`. */
export function formatEstimateAccuracy(time: NonNullable<PlanVsActual["time"]>, m: Messages): string {
  return m.review.estimateAccuracy({
    estimated: formatDuration(time.estimated, m),
    actual: formatDuration(time.actual, m),
    tasks: time.tasks,
    ratio: (time.actual / time.estimated).toFixed(2),
  });
}

/** Share of due dates met, e.g. `3 of 4 (75%)`. */
export function formatDueRate(dueDates: NonNullable<PlanVsActual["dueDates"]>, m: Messages): string {
  return m.review.dueRate(dueDates.onTime, dueDates.tasks, Math.round((dueDates.onTime / dueDates.tasks) * 100));
}

/** Why a late task is late, e.g. `due 2026-10-10, done 2026-10-12, 1.5d late`. */
export function lateDetails({ task, dueDate, done, secondsLate }: LateTask, m: Messages, locale: Locale): string {
  const completedAt = task.milestones.completedAt;
  const finish = done && completedAt !== null
    ? m.review.lateCompleted(formatReviewDay(formatDate(completedAt), locale))
    : m.review.stillOpen;
  const detail = done ? m.review.lateDetails : m.review.overdueDetails;
  return detail(formatReviewDay(dueDate, locale), finish, formatDuration(secondsLate, m));
}

/** Merged pull requests of completed tasks with their size and reviews, summed. */
export interface PullRequestTotals extends ChangeStat {
  /** Submitted reviews by anyone but the author, over all pull requests. */
  reviews: number;
  /** Pull requests with at least one such review. */
  reviewed: number;
}

/** A completed research (`rnd`) task and whether its result was adopted. */
export interface ResearchConclusion {
  task: Task;
  at: Timestamp;
  adopted: boolean;
}

/** A completed task that took more active time than its estimate; durations in seconds. */
export interface Overrun {
  task: Task;
  estimated: number;
  actual: number;
}

/** The highlights of a year: merged pull request snapshots, research conclusions, and estimate overruns. */
export interface YearInReview {
  /** `null` when no completed task recorded a pull request snapshot. */
  pullRequests: PullRequestTotals | null;
  /** The merged pull requests with the most changed lines, largest first, at most three. */
  largest: { task: Task; pullRequest: PullRequestSnapshot }[];
  /** Completed research tasks, oldest first. */
  research: ResearchConclusion[];
  /** The tasks that overran their estimate the most, largest first, at most three. */
  overruns: Overrun[];
}

const largestPullRequests = 3;
const largestOverruns = 3;

/**
 * Pull request snapshots, research conclusions, and estimate overruns of the tasks
 * completed in `entries`; `null` when there are none.
 */
export function yearInReview(entries: ReviewEntry[]): YearInReview | null {
  const completed = entries.filter((entry) => entry.outcome === "completed");
  const merged = completed.flatMap(({ task, pullRequest }) => (pullRequest ? [{ task, pullRequest }] : []));
  const research = completed
    .filter(({ task }) => task.taskType === "rnd")
    .map(({ task, at }) => ({ task, at, adopted: task.resolution !== "not_adopted" }))
    .sort((a, b) => a.at - b.at || a.task.id - b.task.id);
  const overruns = completed
    .flatMap(({ task, at }) => {
      const estimated = estimatedSeconds(task.estimate);
      const actual = activeSeconds(task.timeline, at);
      return estimated === null || actual === null || actual <= estimated ? [] : [{ task, estimated, actual }];
    })
    .sort((a, b) => b.actual - b.estimated - (a.actual - a.estimated) || a.task.id - b.task.id)
    .slice(0, largestOverruns);
  if (merged.length === 0 && research.length === 0 && overruns.length === 0) return null;
  const size = ({ pullRequest }: (typeof merged)[number]) => pullRequest.additions + pullRequest.deletions;
  return {
    pullRequests:
      merged.length === 0
        ? null
        : merged.reduce(
            (total, { pullRequest }) => ({
              pullRequests: total.pullRequests + 1,
              additions: total.additions + pullRequest.additions,
              deletions: total.deletions + pullRequest.deletions,
              changedFiles: total.changedFiles + pullRequest.changedFiles,
              reviews: total.reviews + pullRequest.reviewCount,
              reviewed: total.reviewed + (pullRequest.reviewCount > 0 ? 1 : 0),
            }),
            { pullRequests: 0, additions: 0, deletions: 0, changedFiles: 0, reviews: 0, reviewed: 0 },
          ),
    largest: [...merged]
      .sort((a, b) => size(b) - size(a) || a.task.id - b.task.id)
      .slice(0, largestPullRequests),
    research,
    overruns,
  };
}

/** Reviews of merged pull requests, e.g. `5 reviews on 3 of 4 pull requests`. */
export function formatReviews(totals: PullRequestTotals, m: Messages): string {
  return m.review.pullRequestReviews(totals);
}

/** The summed size of merged pull requests, e.g. `+120/-30 in 9 files (3 pull requests)`. */
export function formatChanges(changes: ChangeStat, m: Messages): string {
  return m.review.pullRequestChanges(changes);
}

/** A duration in seconds as hours below a day, otherwise as days with one decimal. */
export function formatDuration(seconds: number, m: Messages = en): string {
  const hours = seconds / 3600;
  if (hours < 1) return m.review.underOneHour;
  if (Math.round(hours) < 24) return m.review.hours(Math.round(hours));
  return m.review.days((hours / 24).toFixed(1));
}

export const durationKeys = ["leadTime", "cycleTime", "activeTime", "reviewTime"] as const;

/** Which reviewed tasks to show: those of one workspace and with one label; `null` for any. */
export type ReviewFilter = { workspaceId: WorkspaceId | null; label: string | null };

export const noReviewFilter: ReviewFilter = { workspaceId: null, label: null };

export function filterEntries(entries: ReviewEntry[], filter: ReviewFilter): ReviewEntry[] {
  return entries.filter(
    ({ task }) =>
      (filter.workspaceId === null || task.workspaceId === filter.workspaceId) &&
      (filter.label === null || task.labels.includes(filter.label)),
  );
}

/** The labels of the reviewed tasks, sorted, to filter them by. */
export function reviewLabels(entries: ReviewEntry[]): string[] {
  return [...new Set(entries.flatMap(({ task }) => task.labels))].sort();
}

/** The summary of `period` to read or ask for: `to` only for a custom period, `workspaceId` only for one workspace. */
export function summaryRequest(period: ReviewPeriod, workspaceId: WorkspaceId | null): ReviewSummaryRequest {
  return {
    period: period.kind,
    from: period.from,
    ...(period.kind === "custom" ? { to: period.to } : {}),
    ...(workspaceId === null ? {} : { workspaceId }),
  };
}

/** How often the status of a summary request is read again while the recap shows it, in milliseconds. */
const summaryStatusRefreshMs = 30_000;

/**
 * When to read the status of a summary request again, in milliseconds: every 30 seconds, and a second after a request
 * the lead is still writing runs out, when that comes sooner, so its failure shows by itself. It counts on the
 * server's `secondsLeft`, never on this device's clock.
 */
export function summaryStatusRefresh(status: ReviewSummaryStatus | undefined): number {
  const pending = status?.pending;
  if (pending?.state !== "writing") return summaryStatusRefreshMs;
  return Math.min(summaryStatusRefreshMs, (Math.max(pending.secondsLeft, 0) + 1) * 1000);
}

/** The entries of the tasks `ids`, in that order and each once; a task no longer among `entries` is left out. */
export function entriesOf(ids: readonly TaskId[], entries: readonly ReviewEntry[]): ReviewEntry[] {
  const byId = new Map(entries.map((entry) => [entry.task.id, entry]));
  return [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);
}

/** A topic of a written summary with its completed entries; `name` is null for the completed tasks no topic has. */
export interface TopicGroup {
  name: string | null;
  entries: ReviewEntry[];
}

/**
 * The completed entries by the topics of a written summary, each in the order of `entries`: the topics in their order,
 * leaving out those with no completed entry, then the completed entries no topic has.
 */
export function topicGroups(entries: readonly ReviewEntry[], topics: readonly ReviewSummaryTopic[]): TopicGroup[] {
  const topicOf = new Map<TaskId, number>();
  topics.forEach(({ taskIds }, index) => {
    for (const id of taskIds) if (!topicOf.has(id)) topicOf.set(id, index);
  });
  const groups: TopicGroup[] = topics.map(({ name }) => ({ name, entries: [] }));
  const other: TopicGroup = { name: null, entries: [] };
  for (const entry of entries) {
    if (entry.outcome !== "completed") continue;
    const index = topicOf.get(entry.task.id);
    (index === undefined ? other : groups[index]).entries.push(entry);
  }
  return [...groups, other].filter((group) => group.entries.length > 0);
}
