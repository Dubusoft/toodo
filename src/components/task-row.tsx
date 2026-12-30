import { errorMessage } from "@/lib/error-messages";
import { useI18n } from "@/lib/i18n";
import { serverText } from "@/lib/server-text";
import { createContext, lazy, memo, Suspense, useContext, useRef, useState } from "react";
import { AlarmClock, AlarmClockOff, Check, CircleSlash, FileText, Flag, GitMerge, Hourglass, PanelRight, Pause, Pencil, Play, RotateCcw, StickyNote, Trash2, X } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { Selector } from "@astryxdesign/core/Selector";
import { Button, IconButton } from "@/components/button";
import { PrerequisiteConfirmation } from "@/components/prerequisite-confirmation";
import { escapeCloses } from "@/components/workspace-list";
import type { SheetNavigation } from "@/components/task-details/navigation";
import { TaskTypeBadge } from "@/components/task-type-badge";
import { MoreMenu, type Action } from "@/components/more-menu";
import type { Task, TaskDocument, TaskDocumentHit, TaskId, TaskStatus } from "@/lib/bindings";
import {
  useAddDependency,
  useCompleteTask,
  useDeleteTask,
  useEndWait,
  usePauseTask,
  useRemoveDependency,
  useRequestResume,
  useStartTask,
} from "@/lib/queries";
import {
  dependenciesDone,
  canAddDependency,
  dependencyEditableStatuses,
  directDependents,
  downstreamTasks,
  isNotAdopted,
  isPaused,
  rootBlockers,
  waitingPrerequisites,
} from "@/lib/task-graph";
import { shownStatus } from "@/lib/task-filter";
import { sharedUnblocksOf } from "@/lib/unblocks";
import { openBlockers } from "@/lib/attention";
import { hasAutopilotLane } from "@/lib/task-chats";
import { reachedMilestones } from "@/lib/timeline";
import { When } from "@/components/when";
import { formatDueDate, type MissingPlanField } from "@/lib/plan";
import { firstParagraph } from "@/lib/markdown";
import { toneChip, toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import {
  completeStyle,
  StatusBadge,
  toneBadges,
  type TaskContext,
  taskRef,
  DetailField,
  DetailFold,
  DetailSection,
  DueDate,
  LinkedTask,
  MissingPlanMark,
  useServerDown,
  Markdown,
} from "@/components/task-common";
import { TaskEditForm } from "@/components/task-edit-form";
import { ConcludeForm, ReopenForm, OutcomeForm, ShippedByForm, CompletionNote } from "@/components/task-outcome-forms";
import { WaitForm, waitLabel } from "@/components/task-wait";
import { breakAtHyphens } from "@/components/break-at-hyphens";

// Sections only the details view shows load with it, apart from the task list.
const taskDetails = () => import("@/components/task-details");
const TaskTimeline = lazy(() => taskDetails().then((module) => ({ default: module.TaskTimeline })));
const RelatedTasks = lazy(() => taskDetails().then((module) => ({ default: module.RelatedTasks })));
const TaskNotes = lazy(() => taskDetails().then((module) => ({ default: module.TaskNotes })));
const TaskTechnicalInfo = lazy(() => taskDetails().then((module) => ({ default: module.TaskTechnicalInfo })));
const TaskPlan = lazy(() => taskDetails().then((module) => ({ default: module.TaskPlan })));
const TaskCriteria = lazy(() => taskDetails().then((module) => ({ default: module.TaskCriteria })));
const AutopilotToggle = lazy(() => taskDetails().then((module) => ({ default: module.AutopilotToggle })));
const MetCriteria = lazy(() => taskDetails().then((module) => ({ default: module.MetCriteria })));
const TaskBlockers = lazy(() => taskDetails().then((module) => ({ default: module.TaskBlockers })));
const TaskResults = lazy(() => taskDetails().then((module) => ({ default: module.TaskResults })));
const LinkedCounts = lazy(() => taskDetails().then((module) => ({ default: module.LinkedCounts })));
const TaskWorkspace = lazy(() => taskDetails().then((module) => ({ default: module.TaskWorkspace })));

/** Statuses whose task is not being worked on, so it can be deleted. */
const deletableStatuses: TaskStatus[] = ["planned", "done"];

type TaskGraphProps = {
  readonly tasks: Task[];
  readonly context: TaskContext;
};

/** The shipped-by picker is the only list-row child that needs to follow the whole task graph. */
export const ListTaskGraph = createContext<TaskGraphProps | null>(null);

function LiveShippedByForm({ task, onDone, fallback }: {
  readonly task: Task;
  readonly onDone: () => void;
  readonly fallback: TaskGraphProps;
}) {
  const graph = useContext(ListTaskGraph) ?? fallback;
  return <ShippedByForm task={task} tasks={graph.tasks} context={graph.context} onDone={onDone} />;
}

type TaskRowProps = TaskGraphProps & {
  readonly task: Task;
  readonly showWorkspace: boolean;
  readonly doriConnected?: boolean;
  /** Shown on its own, as in the details sheet: nothing is cut off and fields are labeled. */
  readonly detailed?: boolean;
  /** Opens another task in the sheet; lets related-task chips jump to their task. */
  readonly navigation?: SheetNavigation;
  /** Opens the named task's details, including when a manual lane starts. */
  readonly onShowDetails?: (id: TaskId) => void;
  /** The document the search found the task by, shown with its passage in a list row. */
  readonly documentHit?: TaskDocumentHit;
  /** Opens the document of `documentHit`. */
  readonly onOpenDocument?: (document: TaskDocument) => void;
  /** The task the details sheet shows, so its row in the list stands out beside the sheet. */
  readonly selected?: boolean;
};

function sameTaskRow(a: TaskRowProps, b: TaskRowProps): boolean {
  const { task } = a;
  if (
    task !== b.task || a.showWorkspace !== b.showWorkspace ||
    a.doriConnected !== b.doriConnected || a.detailed !== b.detailed ||
    a.navigation !== b.navigation || a.onShowDetails !== b.onShowDetails || a.selected !== b.selected ||
    a.documentHit !== b.documentHit || a.onOpenDocument !== b.onOpenDocument
  ) return false;

  if (a.context === b.context && a.tasks === b.tasks) return true;
  if (a.detailed) return false;

  // List status, blocker and waiting labels only read direct prerequisites and their
  // workspace names. The ready badge additionally reads the transitive unblocks summary;
  // the shipped-by picker follows the full graph independently while it's open.
  if (a.showWorkspace && a.context.workspaceName(task.workspaceId) !== b.context.workspaceName(task.workspaceId)) {
    return false;
  }
  if (task.status !== "planned") return true;
  for (const id of task.dependsOn) {
    const prerequisite = a.context.byId.get(id);
    if (prerequisite !== b.context.byId.get(id)) return false;
    if (prerequisite !== undefined && prerequisite.workspaceId !== task.workspaceId &&
      a.context.workspaceName(prerequisite.workspaceId) !== b.context.workspaceName(prerequisite.workspaceId)) {
      return false;
    }
  }
  if (a.tasks === b.tasks || shownStatus(task, b.context.byId) !== "ready") return true;
  const before = sharedUnblocksOf(a.tasks)(task.id);
  const after = sharedUnblocksOf(b.tasks)(task.id);
  return before.count === after.count && before.due === after.due && before.dueTask === after.dueTask;
}

/**
 * A task as a row of the list, or `detailed` on its own in the details sheet. A list renders
 * thousands of them, so a row whose props are unchanged skips rendering again with its list.
 */
export const TaskRow = memo(function TaskRow({
  task,
  tasks,
  context,
  showWorkspace,
  doriConnected = false,
  detailed = false,
  navigation,
  onShowDetails,
  documentHit,
  onOpenDocument,
  selected = false,
}: TaskRowProps) {
  const { m, locale } = useI18n();
  const startTask = useStartTask(task.id);
  const requestResume = useRequestResume();
  const completeTask = useCompleteTask();
  const pauseTask = usePauseTask();
  const endWait = useEndWait();
  const deleteTask = useDeleteTask();
  const addDependency = useAddDependency();
  const removeDependency = useRemoveDependency();
  const [editing, setEditing] = useState(false);
  // The plan field the edit form focuses when the user opened it to add that field.
  const [focusPlan, setFocusPlan] = useState<MissingPlanField | undefined>(undefined);
  const [concluding, setConcluding] = useState(false);
  // A form that changes how the task ends: reopening or correcting a done task, or completing it as shipped by another.
  const [correcting, setCorrecting] = useState<"reopen" | "outcome" | "shipped" | null>(null);
  const [addingNote, setAddingNote] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // A prerequisite that would pause this started task, waiting for confirmation.
  const [confirmingPrerequisite, setConfirmingPrerequisite] = useState<TaskId | null>(null);
  const inReview = task.status === "in_review";
  const active = task.status === "in_progress" || inReview;
  const finishing = completeTask.isPending;
  const final = task.status === "done";
  const criteriaMet = task.criteria.every((criterion) => criterion.state === "met");
  const unmetCriteria = task.criteria.filter((criterion) => criterion.state !== "met").length;
  // A started task completes once its criteria are met, or right away when it has none.
  const completable = inReview || (task.status === "in_progress" && criteriaMet);
  const paused = isPaused(task);
  const startable = task.status === "planned" && dependenciesDone(task, context.byId);
  const dependenciesEditable = dependencyEditableStatuses.includes(task.status);
  // A planned task can start (or a paused one resume) once these prerequisites are done.
  const waitingOn = waitingPrerequisites(task, context.byId);
  // Tasks that wait on this one: those that name it as a prerequisite, and how many wait on it through others too.
  const dependents = detailed ? directDependents(tasks, task.id) : [];
  const downstream = detailed ? downstreamTasks(tasks, task.id).size : 0;
  // Where the wait starts; shown only when it reaches past the prerequisites the waiting note names.
  const roots = detailed && waitingOn.length > 0 ? rootBlockers(task, context.byId) : [];
  const showRoots = roots.some((id) => !task.dependsOn.includes(id));
  // What finishing a ready task frees, by which the Ready list orders it; other rows skip the walk.
  const unblocks = shownStatus(task, context.byId) === "ready" ? sharedUnblocksOf(tasks)(task.id) : null;
  const unblocksDue =
    unblocks === null || unblocks.due === null
      ? undefined
      : { task: unblocks.dueTask!, date: formatDueDate(unblocks.due, locale) };
  // What an agent reported blocks the work, or the prerequisites a pause waits on.
  const blockers = openBlockers(task, context.byId);
  const blocker = blockers.at(-1);
  // The details' fold of notes, which takes the focus when the blocker being resolved moves into it.
  const notesFold = useRef<HTMLElement>(null);
  const changingDependencies = addDependency.isPending || removeDependency.isPending;
  const serverDown = useServerDown();
  const actionError =
    startTask.error ??
    requestResume.error ??
    completeTask.error ??
    pauseTask.error ??
    endWait.error ??
    deleteTask.error ??
    addDependency.error ??
    removeDependency.error;
  const showDetails = onShowDetails && (() => onShowDetails(task.id));
  // Tasks that would close a cycle are not offered. Only the details sheet offers them, and the
  // check walks the whole graph for each task, so list rows skip it.
  const candidates = detailed ? tasks.filter((other) => canAddDependency(tasks, other.id, task.id)) : [];
  // Candidates grouped by workspace, the task's own workspace first.
  const candidateGroups = candidates.length === 0 ? [] : [...new Set([task.workspaceId, ...candidates.map((other) => other.workspaceId)])]
    .map((workspaceId) => ({
      workspaceId,
      tasks: candidates.filter((other) => other.workspaceId === workspaceId),
    }))
    .filter((group) => group.tasks.length > 0);
  const prerequisitesShown = task.dependsOn.length > 0 || (dependenciesEditable && candidates.length > 0);
  // Related links can be added to any other task, so they show whenever another task exists.
  const relatedShown = detailed && tasks.some((other) => other.id !== task.id);
  const linkedShown =
    confirmingPrerequisite !== null || prerequisitesShown || showRoots || dependents.length > 0 || relatedShown;

  const starting = startTask.isPending || requestResume.isPending;
  // Resume was pressed and no agent works on the task yet: autopilot starts it once it can. An older server sends no
  // such field.
  const waitingToStart = task.resumeRequestedAt != null;
  // Actions in a fixed order; the first applicable of the main ones is the task's next action.
  const start: Action | null =
    task.status === "planned"
      ? {
          key: "start", changesData: true,
          label: waitingToStart ? m.tasks.waitingToStart : starting ? m.tasks.starting : paused ? m.tasks.resume : m.tasks.start,
          ariaLabel: waitingToStart
            ? m.tasks.taskWaitingToStart(task.id)
            : paused ? m.tasks.resumeTask(task.id) : m.tasks.startTask(task.id),
          icon: waitingToStart ? <Hourglass /> : <Play />,
          title: !startable ? m.tasks.startBlocked : waitingToStart ? m.tasks.waitingToStartHint : undefined,
          disabled: !startable || starting || waitingToStart,
          onSelect: () => {
            if (paused && task.autopilot) {
              requestResume.mutate(task.id);
              return;
            }
            const resumeInPlace = paused && hasAutopilotLane(task);
            startTask.mutate({ resumeInPlace });
            // A manual lane opens for the task: its details say it is starting, then move to the lane's screen on the
            // Agents page (`TaskWithLane`).
            if (!resumeInPlace) showDetails?.();
          },
        }
      : null;
  const complete: Action | null =
    completable
      ? {
          key: "complete", changesData: true,
          label: completeTask.isPending ? m.tasks.completing : m.tasks.complete,
          ariaLabel: m.tasks.completeTask(task.id),
          icon: <Check />,
          className: completeStyle,
          title: !criteriaMet
            ? m.tasks.criteriaUnmet(unmetCriteria, task.criteria.length)
            : undefined,
          disabled: finishing || !criteriaMet,
          onSelect: () => completeTask.mutate(task.id),
        }
      : null;
  // A planned task can be concluded too, so an idea is dropped without starting it.
  const conclude: Action | null = active || task.status === "planned"
    ? {
        key: "conclude",
        label: m.tasks.conclude,
        ariaLabel: m.tasks.concludeTask(task.id),
        icon: <CircleSlash />,
        title: m.tasks.concludeHint,
        disabled: finishing,
        onSelect: () => setConcluding(true),
      }
    : null;
  const pause: Action | null = active
    ? {
        key: "pause", changesData: true,
        label: m.tasks.pause,
        ariaLabel: m.tasks.pauseTask(task.id),
        icon: <Pause />,
        title: m.tasks.pauseHint,
        disabled: pauseTask.isPending,
        onSelect: () => pauseTask.mutate(task.id),
      }
    : null;
  const reopen: Action | null = final
    ? {
        key: "reopen",
        label: m.tasks.reopen,
        ariaLabel: m.tasks.reopenTask(task.id),
        icon: <RotateCcw />,
        title: m.tasks.reopenHint,
        onSelect: () => setCorrecting("reopen"),
      }
    : null;
  const primary = [start, complete].find((action) => action !== null) ?? null;
  // Start/Resume, Complete, Pause and Reopen are the buttons of the details sheet; the rest is in "More".
  const others = [start, complete, pause, reopen].filter(
    (action): action is Action => action !== null && action !== primary,
  );
  // Secondary actions always sit in the "More" menu (Conclude right after Edit), Delete last.
  const secondaryActions: (Action | null)[] = [
    !final
      ? {
          key: "edit",
          label: m.common.edit,
          ariaLabel: m.tasks.editTask(task.id),
          icon: <Pencil />,
          onSelect: () => {
            setFocusPlan(undefined);
            setEditing(true);
          },
        }
      : null,
    conclude,
    !final
      ? {
          key: "wait",
          label: task.wait === null ? m.tasks.waitUntil : m.tasks.changeWait,
          ariaLabel: task.wait === null ? m.tasks.waitTask(task.id) : m.tasks.changeTaskWait(task.id),
          icon: <AlarmClock />,
          title: m.tasks.waitHint,
          onSelect: () => setWaiting(true),
        }
      : null,
    task.wait !== null
      ? {
          key: "end-wait", changesData: true,
          label: m.tasks.endWait,
          ariaLabel: m.tasks.endTaskWait(task.id),
          icon: <AlarmClockOff />,
          title: m.tasks.endWaitHint,
          disabled: endWait.isPending,
          onSelect: () => endWait.mutate(task.id),
        }
      : null,
    final && isNotAdopted(task)
      ? {
          key: "shipped",
          label: m.tasks.completeAsShipped,
          ariaLabel: m.tasks.completeTaskAsShipped(task.id),
          icon: <GitMerge />,
          title: m.tasks.shippedHint,
          onSelect: () => setCorrecting("shipped"),
        }
      : null,
    final
      ? {
          key: "outcome",
          label: m.tasks.changeOutcome,
          ariaLabel: m.tasks.changeTaskOutcome(task.id),
          icon: <Flag />,
          title: m.tasks.changeOutcomeHint,
          onSelect: () => setCorrecting("outcome"),
        }
      : null,
    final && task.completionNote === null && !addingNote
      ? {
          key: "add-note",
          label: m.tasks.addNote,
          ariaLabel: m.tasks.addCompletionNote(task.id),
          icon: <StickyNote />,
          onSelect: () => setAddingNote(true),
        }
      : null,
    deletableStatuses.includes(task.status)
      ? {
          key: "delete",
          label: m.common.delete,
          ariaLabel: m.tasks.deleteTask(task.id),
          icon: <Trash2 />,
          title: m.common.delete,
          destructive: true,
          onSelect: () => setConfirming(true),
        }
      : null,
  ];
  const secondary = secondaryActions.filter((action): action is Action => action !== null);
  const details: Action | null = showDetails
    ? {
        key: "details",
        label: m.tasks.details,
        ariaLabel: m.tasks.showDetails(task.id),
        icon: <PanelRight />,
        onSelect: showDetails,
      }
    : null;
  // In the details sheet the main actions are buttons; in a row only the next action is.
  const menu = detailed ? secondary : [...(details ? [details] : []), ...others, ...secondary];
  const waitText = waitLabel(task, locale, m);
  const latest = reachedMilestones(task.milestones, m).at(-1);
  const metCriteria = task.criteria.filter((criterion) => criterion.state === "met").length;
  const failedCriteria = task.criteria.filter((criterion) => criterion.state === "failed").length;
  const preview = detailed ? "" : firstParagraph(task.description);
  const description = detailed && task.description.trim() !== "" && (
    <Suspense
      fallback={<p className="whitespace-pre-line break-words-keep text-sm text-foreground">{breakAtHyphens(task.description)}</p>}
    >
      <Markdown source={task.description} className="text-foreground" />
    </Suspense>
  );
  const actionsShown = !editing && !concluding && correcting === null && !waiting;
  // A row with no action button has the "More" menu at the end of its metadata line instead of a row of its own.
  const menuInMeta = !detailed && primary === null && !confirming && actionsShown && menu.length > 0;

  function actionButton(action: Action, variant: "primary" | "secondary") {
    return (
      <Button
        key={action.key}
        size="sm"
        variant={variant}
        changesData={action.changesData}
        label={action.label}
        icon={action.icon}
        aria-label={action.ariaLabel}
        tooltip={action.title}
        isDisabled={action.disabled}
        onClick={action.onSelect}
        className={cn(action.className, "max-md:min-h-11")}
      />
    );
  }

  // The error of the last action, the form one opened, or the buttons: under the title in the details, last in a row.
  const actions = (
    <>
      {actionError && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(actionError, m)}
        </p>
      )}
      {concluding && !editing && (
        <ConcludeForm
          task={task}
          onDone={() => setConcluding(false)}
          onShipped={() => {
            setConcluding(false);
            setCorrecting("shipped");
          }}
        />
      )}
      {correcting === "shipped" && !editing && (
        <LiveShippedByForm task={task} fallback={{ tasks, context }} onDone={() => setCorrecting(null)} />
      )}
      {correcting === "outcome" && !editing && <OutcomeForm task={task} onDone={() => setCorrecting(null)} />}
      {correcting === "reopen" && !editing && (
        <ReopenForm task={task} onDone={() => setCorrecting(null)} />
      )}
      {waiting && !editing && <WaitForm task={task} onDone={() => setWaiting(false)} />}
      {actionsShown && (detailed || primary !== null || confirming) && (
        <div className="flex flex-wrap items-center gap-1 max-md:gap-2">
          {primary && actionButton(primary, detailed ? "primary" : "secondary")}
          {detailed && others.map((action) => actionButton(action, "secondary"))}
          <div
            role={confirming ? "group" : undefined}
            aria-label={confirming ? m.tasks.deleteTaskQuestion(task.id) : undefined}
            className={cn(
              "ml-auto flex items-center gap-1 max-md:gap-2",
              confirming && "basis-full flex-wrap justify-end",
            )}
            onKeyDown={confirming ? escapeCloses(() => setConfirming(false), deleteTask.isPending) : undefined}
          >
            {confirming ? (
              <>
                <span className="break-words-keep min-w-0 flex-1 basis-48 text-xs">
                  {m.tasks.deleteTaskDescription(task.id)}
                </span>
                {/* The two buttons wrap as one unit, so Confirm never stays beside the text while Back drops. */}
                <div className="flex shrink-0 items-center gap-1 max-md:gap-2">
                  <Button
                    size="sm"
                    variant="destructive"
                    label={deleteTask.isPending ? m.tasks.deleting : m.tasks.confirmDelete}
                    icon={<Trash2 />}
                    aria-label={m.tasks.confirmDeleteTask(task.id)}
                    isDisabled={deleteTask.isPending}
                    onClick={() => deleteTask.mutate(task.id, { onSettled: () => setConfirming(false) })}
                  />
                  {/* Focus lands on Back, under the pointer, so a double click cannot delete. */}
                  <Button key="back" size="sm" variant="ghost" label={m.tasks.back} autoFocus onClick={() => setConfirming(false)} />
                </div>
              </>
            ) : (
              menu.length > 0 && <MoreMenu label={m.tasks.moreTaskActions(task.id)} actions={menu} />
            )}
          </div>
        </div>
      )}
    </>
  );

  // The tasks linked to this one, in the details.
  const linked = (
    <div role="group" aria-label={m.tasks.linkedTasksOf(task.id)} className="flex flex-col gap-2">
      {/* The question takes the place of the prerequisites, so the groups below stay put. */}
      {confirmingPrerequisite !== null ? (
        <PrerequisiteConfirmation
          taskId={task.id}
          prerequisite={taskRef(confirmingPrerequisite, task.workspaceId, context)}
          pending={addDependency.isPending}
          onConfirm={() =>
            addDependency.mutate(
              { id: task.id, dependsOn: confirmingPrerequisite, confirmPause: true },
              { onSettled: () => setConfirmingPrerequisite(null) },
            )
          }
          onCancel={() => setConfirmingPrerequisite(null)}
        />
      ) : (
        <>
        {prerequisitesShown && (
          <DetailField label={m.tasks.dependsOn}>
            <ul aria-label={m.tasks.prerequisitesOf(task.id)} className="flex flex-wrap items-center gap-1 max-md:gap-2">
              {task.dependsOn.map((id) => (
                <LinkedTask
                  key={id}
                  id={id}
                  of={task.workspaceId}
                  context={context}
                  navigation={navigation}
                  openLabel={m.tasks.openLinkedTask}
                >
                  {dependenciesEditable && (
                    <IconButton
                      size="sm"
                      variant="ghost"
                      label={m.tasks.removeTaskDependency(id, task.id)}
                      tooltip={m.tasks.removeDependency}
                      icon={<X />}
                      className="max-md:min-h-11 max-md:min-w-11"
                      isDisabled={changingDependencies || serverDown}
                      onClick={() => removeDependency.mutate({ id: task.id, dependsOn: id })}
                    />
                  )}
                </LinkedTask>
              ))}
              {dependenciesEditable && candidates.length > 0 && (
                <li className="inline-flex">
                  <Selector
                    label={m.tasks.addTaskDependency(task.id)}
                    isLabelHidden
                    size="sm"
                    width={192}
                    controlClassName="max-md:min-h-11"
                    // The list grows to its longest label; a capped label keeps it inside the sheet.
                    renderOption={(option) => (
                      <span className="block max-w-72 truncate" title={option.label}>
                        {option.label}
                      </span>
                    )}
                    placeholder={m.tasks.addDependency}
                    // Nothing stays chosen: picking a task adds it and the picker resets.
                    value=""
                    isDisabled={changingDependencies || serverDown}
                    options={candidateGroups.map((group) => ({
                      type: "section" as const,
                      title: context.workspaceName(group.workspaceId),
                      options: group.tasks.map((other) => ({ value: String(other.id), label: `#${other.id} ${other.title}` })),
                    }))}
                    onChange={(value) => {
                      const prerequisite = Number(value);
                      // The server tells whether it pauses this started task; then the user confirms it first.
                      addDependency.mutate(
                        { id: task.id, dependsOn: prerequisite, confirmPause: false },
                        { onSuccess: (outcome) => outcome === "confirm_pause" && setConfirmingPrerequisite(prerequisite) },
                      );
                    }}
                  />
                </li>
              )}
            </ul>
            {dependenciesEditable && candidates.length > 0 && task.status === "in_progress" && (
              // Said before the pick, so the confirmation that follows is no surprise.
              <p className="text-xs text-muted-foreground">{m.tasks.dependencyPauses}</p>
            )}
          </DetailField>
        )}
        {showRoots && (
          <DetailField label={m.tasks.rootBlockers}>
            <ul aria-label={m.tasks.rootBlockersOf(task.id)} className="flex flex-wrap items-center gap-1 max-md:gap-2">
              {roots.map((id) => (
                <LinkedTask
                  key={id}
                  id={id}
                  of={task.workspaceId}
                  context={context}
                  navigation={navigation}
                  openLabel={m.tasks.openLinkedTask}
                />
              ))}
            </ul>
          </DetailField>
        )}
        </>
      )}
      {dependents.length > 0 && (
        <DetailField label={m.tasks.blocks}>
          <ul aria-label={m.tasks.dependentsOf(task.id)} className="flex flex-wrap items-center gap-1 max-md:gap-2">
            {dependents.map((id) => (
              <LinkedTask
                key={id}
                id={id}
                of={task.workspaceId}
                context={context}
                navigation={navigation}
                openLabel={m.tasks.openLinkedTask}
              />
            ))}
          </ul>
          {downstream > dependents.length && (
            <p className="text-xs text-muted-foreground">{m.tasks.downstreamCount(downstream)}</p>
          )}
        </DetailField>
      )}
      <Suspense fallback={null}>
        <RelatedTasks task={task} tasks={tasks} context={context} navigation={navigation} />
      </Suspense>
    </div>
  );

  return (
    <li
      data-task-row={detailed ? undefined : task.id}
      aria-current={selected ? "true" : undefined}
      // A row off screen stays in the page, for find in page and j and k, but the browser skips its
      // layout and paint, keeping the size it last had (a typical row's until it was on screen).
      className={cn(
        "flex flex-col",
        detailed
          ? "gap-4 p-4"
          : "gap-1.5 px-4 py-3 [contain-intrinsic-size:auto_96px] [content-visibility:auto] max-md:gap-2",
        // The tint follows the list's rounded corners at either end, as the sidebar marks its open workspace.
        selected && "bg-primary/10 first:rounded-t-xl last:rounded-b-xl",
      )}
    >
      {editing ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <StatusBadge task={task} byId={context.byId} />
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">#{task.id}</span>
            <span className="text-xs text-muted-foreground">{m.tasks.editing}</span>
          </div>
          <TaskEditForm
            task={task}
            focusPlan={focusPlan}
            onDone={() => setEditing(false)}
          />
        </div>
      ) : (
        <div className={cn("flex min-w-0 flex-col", detailed ? "gap-1.5" : "gap-0.5")}>
          {/* From md up the chips sit on the first line of a title that wraps, not between its lines; a title they
              would leave narrower than its minimum takes the next line instead. */}
          <div className={cn("flex min-w-0 flex-wrap items-center", detailed ? "gap-2" : "gap-x-2 gap-y-1 md:items-baseline")}>
            <StatusBadge task={task} byId={context.byId} />
            {/* In the sheet it keeps the 12px of the chips beside it, which the phone rule for `.text-xs` would grow. */}
            <span className={cn("shrink-0 tabular-nums text-muted-foreground", detailed ? "text-(length:--font-size-sm)" : "text-xs")}>#{task.id}</span>
            {showWorkspace && !detailed && (
              // A long workspace name is cut short, so it cannot push the row wider than the list.
              <span
                className="max-w-48 shrink-0 truncate rounded-md bg-muted px-1.5 text-xs text-muted-foreground"
                title={context.workspaceName(task.workspaceId)}
              >
                {context.workspaceName(task.workspaceId)}
              </span>
            )}
            {detailed && (
              <Suspense fallback={null}>
                <TaskWorkspace task={task} />
              </Suspense>
            )}
            <TaskTypeBadge type={task.taskType} />
            {detailed && (
              <Suspense fallback={null}>
                <AutopilotToggle task={task} />
              </Suspense>
            )}
            {doriConnected && !detailed && task.autopilot && (
              <span
                role="note"
                aria-label={m.tasks.autopilotMarked(task.id)}
                title={m.tasks.autopilotMarkedHint}
                className={cn("shrink-0 rounded-md px-1.5 text-xs font-medium", toneChip.info)}
              >
                {m.tasks.autopilot}
              </span>
            )}
            {unblocks !== null && unblocks.count > 0 && (
              <span
                role="note"
                aria-label={m.tasks.taskUnblocks(task.id, unblocks.count, unblocksDue)}
                title={m.tasks.taskUnblocks(task.id, unblocks.count, unblocksDue)}
                // Cut short rather than widen a narrow row. In the sheet it keeps the 12px of the badges beside it, as
                // the task number does.
                className={cn(
                  "max-w-full shrink-0 truncate rounded-md px-1.5 font-medium",
                  detailed ? "text-(length:--font-size-sm)" : "text-xs",
                  toneChip.attention,
                )}
              >
                {m.tasks.unblocks(unblocks.count, unblocksDue)}
              </span>
            )}
            {!detailed && (
              // The title opens the details sheet. Below md it gets a line of its own under the chips.
              <button
                type="button"
                className="relative min-w-0 cursor-pointer rounded-sm text-left text-base font-semibold hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:order-last max-md:basis-full max-md:before:absolute max-md:before:inset-x-0 max-md:before:-inset-y-2.5 max-md:before:content-[''] md:min-w-32 md:flex-1 md:text-sm"
                title={task.title}
                data-task-title
                onClick={showDetails}
              >
                <span className="break-words-keep line-clamp-2">{breakAtHyphens(task.title)}</span>
              </button>
            )}
            {/* The details show the whole blocker under the title instead. */}
            {!detailed && blocker && (
              <span
                role="note"
                aria-label={m.tasks.blockerOnTask(task.id, serverText(blocker.body, m, locale))}
                title={serverText(blocker.body, m, locale)}
                className="flex shrink-0"
              >
                {/* The badge Needs attention shows for a blocker, so one blocker looks the same everywhere. */}
                <Badge variant={toneBadges.attention} label={m.tasks.blocker} />
              </span>
            )}
          </div>
          {detailed && <h3 className="break-words-keep text-base font-semibold leading-snug">{breakAtHyphens(task.title)}</h3>}
          {preview && <p className="break-words-keep line-clamp-2 text-sm text-muted-foreground">{breakAtHyphens(preview)}</p>}
          {!detailed && documentHit && (
            // Positioned, so it stays above the touch area that the title extends below itself on a phone.
            <button
              type="button"
              className="group relative my-0.5 flex min-w-0 cursor-pointer items-start gap-1.5 rounded-sm text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11"
              title={m.tasks.openDocument(documentHit.document.name)}
              onClick={() => onOpenDocument?.(documentHit.document)}
            >
              <FileText aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="flex min-w-0 flex-col">
                <span className="break-words-keep line-clamp-2 font-medium group-hover:underline max-md:line-clamp-3">
                  {breakAtHyphens(documentHit.document.name)}
                </span>
                {/* The server keeps it short. It is not clamped, since the words found can be at its end. */}
                <span className="break-words-keep text-muted-foreground">{breakAtHyphens(documentHit.passage)}</span>
              </span>
            </button>
          )}
          {!detailed && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground empty:hidden">
              {waitingOn.length > 0 && (
                <span role="note" aria-label={m.tasks.waitingPrerequisites(task.id)} className={cn("break-words-keep", toneText.neutral)}>
                  {m.tasks.waitingOn(waitingOn.map((id) => taskRef(id, task.workspaceId, context)).join(", "))}
                </span>
              )}
              {task.wait !== null && (
                <span role="note" aria-label={m.tasks.taskWait(task.id)} className={cn("break-words-keep", toneText.neutral)}>
                  {waitText && breakAtHyphens(waitText)}
                </span>
              )}
              {task.dueDate !== null && <DueDate task={task} />}
              <MissingPlanMark
                task={task}
                onEdit={(field) => {
                  setFocusPlan(field);
                  setEditing(true);
                }}
              />
              {!final && task.criteria.length > 0 && (
                <span>
                  {m.tasks.criteriaMet(metCriteria, task.criteria.length)}
                </span>
              )}
              {!final && failedCriteria > 0 && (
                <span className={cn("font-medium", toneText.danger)}>{m.tasks.criteriaFailed(failedCriteria)}</span>
              )}
              {latest && (
                <When at={latest.at} prefix={`${latest.label} `} />
              )}
              {menuInMeta && (
                <span className="ml-auto flex items-center">
                  <MoreMenu label={m.tasks.moreTaskActions(task.id)} actions={menu} />
                </span>
              )}
            </p>
          )}
        </div>
      )}
      {detailed && !editing && <Suspense fallback={null}><TaskPlan task={task} /></Suspense>}
      {detailed && actions}
      {detailed && (
        <Suspense fallback={null}>
          <TaskBlockers task={task} blockers={blockers} notesFold={notesFold} />
        </Suspense>
      )}
      {detailed && waitingOn.length > 0 && (
        <p role="note" aria-label={m.tasks.waitingPrerequisites(task.id)} className={cn("break-words-keep text-sm", toneText.neutral)}>
          {m.tasks.waitingOn(waitingOn.map((id) => taskRef(id, task.workspaceId, context)).join(", "))}
        </p>
      )}
      {detailed && task.wait !== null && (
        <p role="note" aria-label={m.tasks.taskWait(task.id)} className={cn("break-words-keep text-sm", toneText.neutral)}>
          {waitText}
        </p>
      )}
      {/* What a finished task came to comes first; what it set out to do folds away below. */}
      {detailed && !editing && final && (task.completionNote !== null || addingNote) && (
        <DetailSection label={m.details.fields.conclusion}>
          <CompletionNote task={task} adding={addingNote} onAdded={() => setAddingNote(false)} />
        </DetailSection>
      )}
      {detailed && final && <Suspense fallback={null}><TaskResults task={task} /></Suspense>}
      {/* No heading of its own: descriptions bring theirs. */}
      {detailed && !editing && !final && description}
      {detailed && !editing && <Suspense fallback={null}><TaskCriteria task={task} /></Suspense>}
      {detailed && !final && linkedShown && <DetailSection label={m.tasks.linkedTasks}>{linked}</DetailSection>}
      {detailed && !final && <Suspense fallback={null}><TaskResults task={task} /></Suspense>}
      {detailed && (
        <div className="flex flex-col divide-y border-y empty:hidden">
          {!editing && final && description && (
            <DetailFold label={m.details.fields.description} summary={breakAtHyphens(firstParagraph(task.description))}>
              {description}
            </DetailFold>
          )}
          <Suspense fallback={null}>
            {!editing && final && <MetCriteria task={task} />}
            {final && linkedShown && (
              <DetailFold label={m.tasks.linkedTasks} summary={<LinkedCounts task={task} dependents={dependents.length} context={context} />}>
                {linked}
              </DetailFold>
            )}
            <TaskNotes task={task} blockers={blockers} fold={notesFold} />
            <TaskTimeline task={task} />
            <TaskTechnicalInfo task={task} />
          </Suspense>
        </div>
      )}
      {final && !editing && !detailed && addingNote && (
        <CompletionNote task={task} adding onAdded={() => setAddingNote(false)} />
      )}
      {!detailed && actions}
    </li>
  );
}, sameTaskRow);
