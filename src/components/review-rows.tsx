// The task rows of the recap and what they share, used by the recap (`review.tsx`) and its summary
// (`review-summary.tsx`).
import type { ReactNode } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { TaskTypeBadge } from "@/components/task-type-badge";
import { Button } from "@/components/button";
import { CollapseChevron } from "@/components/collapse";
import { MissingPlanMark, TaskLabels } from "@/components/task-common";
import { PullRequestLink } from "@/components/pull-request-link";
import { TaskEditForm } from "@/components/task-edit-form";
import { When } from "@/components/when";
import type { ReviewEntry, Task, TaskId, Timestamp, WorkspaceId } from "@/lib/bindings";
import {
  commitSubject,
  formatDuration,
  formatReviewDay,
  noteLead,
  pullRequestRef,
  type ReviewPeriod,
} from "@/lib/review";
import { type MissingPlanField, missingPlan } from "@/lib/plan";
import { useI18n, useMessages } from "@/lib/i18n";
import type { Messages } from "@/locales/en";
import { activeSeconds, formatDate, waitingSeconds, workSegments } from "@/lib/timeline";
import { breakAtHyphens } from "@/components/break-at-hyphens";

/** An hour in seconds: shorter medians and task times are left out. */
export const oneHour = 3600;

/** What the review shows: the live review of a period or a saved one. */
export interface Shown {
  period: ReviewPeriod;
  entries: ReviewEntry[];
  /** The period as `[start, end)`, as the server judged it. */
  start: Timestamp;
  end: Timestamp;
  timeZone: string;
  /** The time durations and due dates are judged at: now, or when the review was saved. */
  now: Timestamp;
}

/** The task whose edit form a missing-plan mark opened, the field it focuses, and where its row is shown. */
export type PlanEdit = { id: TaskId; field: MissingPlanField; place: string };

/**
 * The folds of the recap that are open, by key: a line's tasks (`evidence:0`), a topic (`topic:<name>`), a section
 * (`section:<name>`), and a row's follow-ups and details, keyed by where the row is shown as well
 * (`topic:<name>/details:12`), so the same task in two places folds apart. The page keeps them (see `ReviewView`).
 */
export interface Folds {
  isOpen: (key: string) => boolean;
  toggle: (key: string) => void;
}

/** What every task row of the recap shares. */
export interface RecapContext {
  shown: Shown;
  /** Workspace names by ID, deleted workspaces included. */
  names: ReadonlyMap<WorkspaceId, string>;
  /** The period's noun, such as `week`, which names the commits made in it. */
  noun: string;
  /** Whether the tasks can be edited, which those of a saved review cannot. */
  editable: boolean;
  editingPlan: PlanEdit | null;
  onEditPlan: (edit: PlanEdit | null) => void;
  onShowTask?: (id: TaskId) => void;
  /** Whether the page is being printed, which opens every fold. */
  printing: boolean;
  folds: Folds;
}

/** `formatDuration`, with no time at all as `0h` rather than `<1h`. */
function formatSpan(seconds: number, m: Messages): string {
  return seconds === 0 ? m.review.hours(0) : formatDuration(seconds, m);
}

/**
 * The time a started task took, as of the time the review is judged at: its active against waiting time when either
 * reached an hour, and its waits in the shown period. Null when it has neither, or never started.
 */
function timeOf(task: Task, { start, end, now }: Shown) {
  const active = activeSeconds(task.timeline, now);
  const waiting = waitingSeconds(task.timeline, now);
  if (active === null || waiting === null) return null;
  const spent = Math.max(active, waiting) >= oneHour ? { active, waiting } : null;
  const waits = workSegments(task.timeline).filter(
    (segment) => segment.state === "paused" && segment.start < end && (segment.end ?? now) > start,
  );
  return spent === null && waits.length === 0 ? null : { spent, waits };
}

/** A task's time as `timeOf` found it, each wait with the reason recorded when it began. */
function TaskTime({ id, time: { spent, waits }, now }: { id: TaskId; time: NonNullable<ReturnType<typeof timeOf>>; now: Timestamp }) {
  const { m, locale } = useI18n();
  return (
    <div role="group" aria-label={m.review.taskTime(id)} className="flex flex-col gap-0.5 text-xs text-muted-foreground">
      {spent && <p>{m.review.activeAndWaiting(formatSpan(spent.active, m), formatSpan(spent.waiting, m))}</p>}
      {waits.length > 0 && (
        <ul aria-label={m.review.taskWaits(id)} className="flex flex-col gap-0.5">
          {waits.map((wait) => (
            <li key={wait.start} className="break-words-keep">
              {breakAtHyphens(
                (wait.end === null ? m.review.ongoingWait : m.review.endedWait)(
                  formatSpan(Math.max((wait.end ?? now) - wait.start, 0), m),
                  formatReviewDay(formatDate(wait.start), locale),
                  wait.reason ?? m.review.noWaitReason,
                ),
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What a row says of its task beside the title: how far an open one got, or that a completed one ended unchanged. */
export function OutcomeBadge({ entry: { outcome, task } }: { entry: ReviewEntry }) {
  const m = useMessages();
  if (outcome !== "completed") return <Badge className="shrink-0" label={m.review.outcomes[outcome]} />;
  return task.resolution === "not_adopted" ? <Badge className="shrink-0" label={m.review.notAdopted} /> : null;
}

/**
 * One task of the recap: its type, number, title (which opens it), pull request, workspace, and time on one line,
 * with toggles under it for the completed tasks that followed up on it, which open as rows nested under it, and for
 * its details. `place` names where the row is shown, which keys its folds. `lead` shows the first sentence of its note
 * while the details are closed; `badge` follows the title.
 */
export function TaskRow({
  entry,
  place,
  followUps = [],
  lead = false,
  badge,
  context,
}: {
  entry: ReviewEntry;
  place: string;
  followUps?: ReviewEntry[];
  lead?: boolean;
  badge?: ReactNode;
  context: RecapContext;
}) {
  const m = useMessages();
  const { task, at, commits, archived, pullRequest } = entry;
  const detailsFold = `${place}/details:${task.id}`;
  const followUpsFold = `${place}/followups:${task.id}`;
  const detailsOpen = context.folds.isOpen(detailsFold);
  const followUpsOpen = context.folds.isOpen(followUpsFold);
  // Archived tasks and saved reviews cannot be edited, so only live tasks offer to add a missing plan.
  const editable = context.editable && !archived;
  const planEdit =
    editable && context.editingPlan?.id === task.id && context.editingPlan.place === place ? context.editingPlan : null;
  const planMissing = editable && missingPlan(task).length > 0;
  const time = timeOf(task, context.shown);
  const hasDetails =
    task.labels.length > 0 ||
    planMissing ||
    planEdit !== null ||
    Boolean(task.completionNote) ||
    time !== null ||
    commits.length > 0;
  const detailsShown = hasDetails && (detailsOpen || context.printing);
  const followUpsShown = followUps.length > 0 && (followUpsOpen || context.printing);
  const leadShown = lead && !detailsShown ? noteLead(task) : null;
  const pullRequestUrl = pullRequestRef(task);
  const workspace = context.names.get(task.workspaceId) ?? m.review.unnamedWorkspaceTitle(task.workspaceId);
  return (
    <li className="flex flex-col gap-1 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2 max-md:flex-wrap">
        <TaskTypeBadge type={task.taskType} />
        <span className="shrink-0 text-xs text-muted-foreground">#{task.id}</span>
        <button
          type="button"
          aria-label={m.review.openTask(task.id, task.title)}
          title={task.title}
          onClick={() => context.onShowTask?.(task.id)}
          // A phone gives the title a line of its own, after the badges, and shows two lines of it,
          // since a touch cannot show the title tooltip. The span clamps them: WebKit does not clamp the
          // lines of a button itself.
          className="min-w-0 flex-1 text-left text-sm font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:truncate max-md:order-last max-md:min-h-11 max-md:basis-full"
        >
          <span className="break-words-keep max-md:line-clamp-2">{breakAtHyphens(task.title)}</span>
        </button>
        {badge}
        {archived && <Badge className="shrink-0" label={m.review.archived} />}
        {pullRequestUrl && <PullRequestLink url={pullRequestUrl} stats={pullRequest} />}
        {/* A long workspace name gives way before the title does, and the time stays whole. */}
        <span className="flex min-w-0 max-w-[30%] items-center gap-1 text-xs text-muted-foreground max-md:hidden print:flex">
          <span className="truncate" title={workspace}>
            {workspace}
          </span>{" "}
          <span className="shrink-0">
            &middot; <When at={at} />
          </span>
        </span>
      </div>
      {leadShown && (
        <p className="line-clamp-2 break-words-keep text-xs text-muted-foreground">{breakAtHyphens(leadShown)}</p>
      )}
      {(followUps.length > 0 || hasDetails) && (
        // The negative margin cancels the first button's padding, lining its chevron up with the row's text.
        <div className="-ms-3 flex flex-wrap items-center gap-x-1 print:hidden">
          {followUps.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              icon={<CollapseChevron open={followUpsOpen} className="size-3.5 text-muted-foreground" />}
              label={m.review.taskFollowUps(task.id, followUps.length)}
              aria-expanded={followUpsOpen}
              onClick={() => context.folds.toggle(followUpsFold)}
            >
              {m.review.followUps(followUps.length)}
            </Button>
          )}
          {hasDetails && (
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              icon={<CollapseChevron open={detailsOpen} className="size-3.5 text-muted-foreground" />}
              label={m.review.taskDetails(task.id)}
              aria-expanded={detailsOpen}
              onClick={() => context.folds.toggle(detailsFold)}
            >
              {m.review.details}
            </Button>
          )}
        </div>
      )}
      {detailsShown && (
        <div className="flex flex-col gap-1.5">
          <TaskLabels task={task} />
          {planEdit ? (
            <TaskEditForm task={task} focusPlan={planEdit.field} onDone={() => context.onEditPlan(null)} />
          ) : (
            planMissing && (
              // On a phone the mark's tap area reaches 12px above it; the margin keeps that off the toggles.
              <p className="text-xs text-muted-foreground print:hidden max-md:mt-3">
                <MissingPlanMark task={task} onEdit={(field) => context.onEditPlan({ id: task.id, field, place })} />
              </p>
            )
          )}
          {task.completionNote && (
            <p aria-label={m.review.completionNote(task.id)} className="whitespace-pre-line break-words-keep text-xs">
              {breakAtHyphens(task.completionNote)}
            </p>
          )}
          {time && <TaskTime id={task.id} time={time} now={context.shown.now} />}
          {commits.length > 0 && (
            <ul aria-label={m.review.taskCommits(task.id, context.noun)} className="flex flex-col gap-0.5">
              {commits.map((commit) => (
                <li key={commit.sha} className="flex gap-2 text-xs" title={commit.author}>
                  <code className="shrink-0 text-muted-foreground">{commit.sha.slice(0, 7)}</code>
                  <span className="truncate">{commitSubject(commit.message)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {followUpsShown && (
        // A rule down the side nests the follow-ups under this task; they reach the row's end, as its line does.
        <ul
          aria-label={m.review.taskFollowUps(task.id, followUps.length)}
          className="-me-3 ms-1 flex flex-col divide-y border-s-2"
        >
          {followUps.map((followUp) => (
            <TaskRow key={followUp.task.id} entry={followUp} place={place} context={context} />
          ))}
        </ul>
      )}
    </li>
  );
}
