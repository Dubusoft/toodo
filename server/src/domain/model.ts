// Core domain types: workspaces, tasks, and commit records.

import type { Criterion } from "./criteria.ts";
import type { DueDate, Estimate } from "./plan.ts";
import type { TaskStatus } from "./status.ts";
import type { TaskEvent } from "./timeline.ts";

export type WorkspaceId = number & { readonly __brand: "WorkspaceId" };
export type TaskId = number & { readonly __brand: "TaskId" };

export function workspaceId(id: number): WorkspaceId {
  return id as WorkspaceId;
}

export function taskId(id: number): TaskId {
  return id as TaskId;
}

export type Workspace = {
  readonly id: WorkspaceId;
  readonly name: string;
  readonly description: string | null;
  readonly repository: string | null;
  /** The Dori runner the workspace lives on (`local` for the server's host), `null` when unset. */
  readonly machine: string | null;
  readonly archivedAt: number | null;
};

/** Fixed set of task types. `rnd` is research and development: work whose conclusion may
 * be not to adopt it. */
export type TaskType = "feat" | "fix" | "modify" | "refactor" | "docs" | "test" | "chore" | "rnd";

/** How a `done` task ended:
 * - `merged`: its pull request was merged into the base branch.
 * - `completed`: its completion criteria were met without a pull request or a merge.
 * - `not_adopted`: the work was concluded without merging, e.g. research whose result was
 *   not adopted, or work found not to be needed. Its completion note says why; it is done, so it no longer holds
 *   back its dependents. */
export type TaskResolution = "merged" | "completed" | "not_adopted";

/** What a note left on a task records: `progress` made while working on the task, a
 * `blocker` that stops the work until someone acts on it, or a `decision` taken while
 * working on the task, and why. */
export type NoteKind = "progress" | "blocker" | "decision";

export const NOTE_KINDS: readonly NoteKind[] = ["progress", "blocker", "decision"];

/** A note an agent left on a task while working on it. */
export type TaskNote = {
  readonly kind: NoteKind;
  /** Non-empty Markdown. */
  readonly body: string;
  /** Time the note was left, in seconds since the Unix epoch. */
  readonly at: number;
};

export type Task = {
  readonly id: TaskId;
  readonly workspaceId: WorkspaceId;
  readonly taskType: TaskType;
  readonly title: string;
  readonly description: string;
  readonly status: TaskStatus;
  /** How the task ended; set exactly when it is `done`. */
  readonly resolution: TaskResolution | null;
  readonly dependsOn: ReadonlySet<TaskId>;
  /** The expected size of the task, if the user or an agent estimated it. */
  readonly estimate: Estimate | null;
  /** The day the task should be done by, if it has one. */
  readonly dueDate: DueDate | null;
  /** Labels such as a project or goal, sorted and unique (see `labels` in `plan.ts`). */
  readonly labels: readonly string[];
  /** References to where the work is tracked or discussed, e.g. `lane:search-api`,
   * `discord:<thread>`, `pr:<number>`, or a URL, in the order they were added (see
   * `mergeRefs` in `plan.ts`). */
  readonly refs: readonly string[];
  /** What the user wrote about the outcome of a `done` task, for later reviews. */
  readonly completionNote: string | null;
  /** Status history, oldest event first. */
  readonly timeline: readonly TaskEvent[];
  /** Notes left on the task, oldest first. */
  readonly notes: readonly TaskNote[];
  /** What has to hold for the task to be done, in the order its author gave. */
  readonly criteria: readonly Criterion[];
  /** The wait the task is paused for, if it waits. */
  readonly wait: TaskWait | null;
  /** Since when the task is marked for autopilot, in seconds since the Unix epoch: an
   * executor may take it up on its own once it is ready. `null` when it is not marked. */
  readonly autopilotAt: number | null;
};

/** A wait on a task (see `docs/workflow.md`, Waiting): the task is `planned` until `until`,
 * then it returns to `status`, the status it had when the wait began. */
export type TaskWait = {
  /** Seconds since the Unix epoch. */
  readonly until: number;
  /** `planned`, `in_progress`, or `in_review`. */
  readonly status: TaskStatus;
};



