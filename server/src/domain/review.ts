// Review of the work done in a period such as a week, derived from the recorded task
// milestones (see `docs/architecture.md`, Week Review).

import type { Task, TaskId } from "./model.ts";
import { milestones } from "./timeline.ts";

export class EmptyPeriod extends Error {
  constructor() {
    super("a review period must end after it starts");
    this.name = "EmptyPeriod";
  }
}

/** A half-open time range `[start, end)` in seconds since the Unix epoch. */
export class Period {
  readonly start: number;
  readonly end: number;

  private constructor(start: number, end: number) {
    this.start = start;
    this.end = end;
  }

  static of(start: number, end: number): Period {
    if (start >= end) throw new EmptyPeriod();
    return new Period(start, end);
  }

  contains(at: number): boolean {
    return this.start <= at && at < this.end;
  }
}

/** What happened to a task during a period: the most advanced milestone it reached in the
 * period. `worked_on`, no milestone in the period but commits made, comes only from reviews
 * saved while commits were recorded. */
export type Outcome = "completed" | "opened_for_review" | "started" | "worked_on" | "planned";

/** Outcomes from most to least advanced. */
export const OUTCOMES: readonly Outcome[] = [
  "completed",
  "opened_for_review",
  "started",
  "worked_on",
  "planned",
];

/** A task that had activity in a period. */
export type TaskReview = {
  readonly taskId: TaskId;
  readonly outcome: Outcome;
  /** Time of the milestone. */
  readonly at: number;
};

/** How many tasks changed what `period` completed after `asOf`: `completed` in it since then, and `reopened` since
 * then, so that it no longer counts them as completed. A task reopened and completed again in the period counts as
 * completed alone. */
export function changesSince(period: Period, tasks: readonly Task[], asOf: number): { completed: number; reopened: number } {
  const completedIn = (timeline: Task["timeline"]) => {
    const at = milestones(timeline).completedAt;
    return at !== null && period.contains(at) ? at : null;
  };
  let completed = 0;
  let reopened = 0;
  for (const { timeline } of tasks) {
    const at = completedIn(timeline);
    if (at !== null) {
      if (at > asOf) completed += 1;
    } else if (completedIn(timeline.filter((event) => event.at <= asOf)) !== null) {
      reopened += 1;
    }
  }
  return { completed, reopened };
}

/** Reviews `tasks` over `period`: every task that reached a milestone in the period, ordered
 * by outcome, then by time, then by task ID. Tasks without status history are left out;
 * their milestones are not guessed. */
export function review(period: Period, tasks: readonly Task[]): TaskReview[] {
  const reviews: TaskReview[] = [];
  for (const task of tasks) {
    const reached = milestones(task.timeline);
    const inPeriod = (at: number | null) => (at !== null && period.contains(at) ? at : null);
    const candidates: readonly (readonly [Outcome, number | null])[] = [
      ["completed", inPeriod(reached.completedAt)],
      ["opened_for_review", inPeriod(reached.reviewAt)],
      ["started", inPeriod(reached.startedAt)],
      ["planned", inPeriod(reached.plannedAt)],
    ];
    for (const [outcome, at] of candidates) {
      if (at !== null) {
        reviews.push({ taskId: task.id, outcome, at });
        break;
      }
    }
  }
  return reviews.sort(
    (a, b) =>
      OUTCOMES.indexOf(a.outcome) - OUTCOMES.indexOf(b.outcome) ||
      a.at - b.at ||
      a.taskId - b.taskId,
  );
}
