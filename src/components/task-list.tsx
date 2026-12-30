import { fill, useMessages } from "@/lib/i18n";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { reachability, subscribeReachability } from "@/web/connection";
import { replaceEqualDeep } from "@tanstack/react-query";
import { Bot, Check, ChevronDown, CircleCheck, Search, SlidersHorizontal, Trash2, X } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { Selector } from "@astryxdesign/core/Selector";
import { Spinner } from "@astryxdesign/core/Spinner";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { Button } from "@/components/button";
import { escapeCloses } from "@/components/workspace-list";
import { ErrorBoundary } from "@/components/error-boundary";
import { DetailsSheet } from "@/components/details-sheet";
import { errorMessage } from "@/lib/error-messages";
import type { Task, TaskDocument, TaskId, TaskType, Workspace, WorkspaceId } from "@/lib/bindings";
import {
  useDeleteDoneTasks,
  useDoneTaskCount,
  useOlderTasksWhileShown,
  useRecentlyCompleted,
  useTaskSearch,
  useRelatedIds,
  useTasks,
  useWorkspaces,
} from "@/lib/queries";
import { timelineOrder, type TimelineScale } from "@/lib/task-graph";
import { compareUnblocks, sharedUnblocksOf } from "@/lib/unblocks";
import {
  emptyTaskFilter,
  isFilterActive,
  matchesFilter,
  shownStatus,
  shownStatuses,
  taskNumber,
  toggleStatus,
  type TaskFilter,
} from "@/lib/task-filter";
import { toneChip, toneFill, toneOutline, type Tone } from "@/lib/status-styles";
import { singleKeyShortcut } from "@/lib/shortcuts";
import { belowLg, useNarrow } from "@/lib/narrow";
import { cn } from "@/lib/utils";
import {
  EmptyState,
  taskTypeOptions,
  statusLabel,
  statusTones,
  shownStatusStyle,
  statusStyle,
  type TaskContext,
} from "@/components/task-common";
import { ListTaskGraph, TaskRow } from "@/components/task-row";
import { useDoriConnected } from "@/components/dori-config-panel";
import { TaskWithLane } from "@/components/task-with-lane";
import { OpenLaneButton, OpenLaneNote } from "@/components/open-lane";
import { WorkspaceDetails } from "@/components/workspace-settings";
import { type TaskDraft, emptyDraft, NewTaskForm } from "@/components/new-task-form";
import { PlanView } from "@/components/plan-view";
import { TimelineSkeleton } from "@/components/timeline-skeleton";
import type { AllView } from "@/lib/route";
import type { Messages } from "@/locales/en";
import { breakAtHyphens } from "@/components/break-at-hyphens";

// The timeline pulls in React Flow, so it loads only when it is first shown.
export const loadTaskGraph = () => import("@/components/task-graph");
const TaskGraph = lazy(() => loadTaskGraph().then((module) => ({ default: module.TaskGraph })));
// The details sheet and the sections only it shows load when a task is first opened.
const TaskDetailsSheet = lazy(() =>
  import("@/components/task-details").then((module) => ({ default: module.TaskDetailsSheet })),
);
const TaskDocumentViewer = lazy(() =>
  import("@/components/task-details").then((module) => ({ default: module.TaskDocumentViewer })),
);

/**
 * Tasks of `workspace`, or of every workspace when it is null. The dependency DAG spans
 * workspaces, so a task may wait on a task of another workspace. The timeline is only
 * offered for every workspace, where it is the default view.
 */
/** A request to select a task on the timeline; each request is a new object. */
export type ShownTask = { id: TaskId };

/**
 * The workspace the views are narrowed to, the filter the user set, and whether the timeline shows
 * finished tasks while no status is chosen, as `TaskList` keeps them.
 */
type ShownFilters = { workspace: WorkspaceId | null; filter: TaskFilter; finished: boolean };

/** The loaded tasks by ID and the workspaces' names, which task rows read. */
export function taskContext(tasks: readonly Task[] | undefined, workspaces: readonly Workspace[] | undefined, m: Messages): TaskContext {
  const byWorkspace = new Map(workspaces?.map((entry) => [entry.id, entry]));
  return {
    byId: new Map(tasks?.map((task) => [task.id, task])),
    workspaceName: (id) => byWorkspace.get(id)?.name ?? m.tasks.workspaceFallback(id),
  };
}

/**
 * The details sheet of `task`, with Open work for its lane or chat thread; `onSelect` moves to another task, or with null closes it.
 */
export function TaskDetails({
  task,
  tasks,
  context,
  onSelect,
}: {
  task: Task;
  tasks: Task[];
  context: TaskContext;
  onSelect: (id: TaskId | null) => void;
}) {
  const m = useMessages();
  return (
    // While its code loads, the sheet's frame (light, and already in the main bundle through the
    // timeline's sheet) stands where the sheet will open, with a close button, not below a long list.
    <Suspense
      fallback={
        <DetailsSheet width="min(480px, max(360px, 40vw), calc(100vw - 32px))" onClose={() => onSelect(null)}>
          <p role="status" className="text-sm text-muted-foreground">
            {m.tasks.loadingDetails}
          </p>
        </DetailsSheet>
      }
    >
      <TaskDetailsSheet onClose={() => onSelect(null)}>
        <TaskWithLane key={task.id} task={task.id}>
          <TaskRow
            task={task}
            tasks={tasks}
            context={context}
            showWorkspace
            detailed
            navigation={{ open: onSelect, canOpen: (id) => context.byId.has(id) }}
          />
        </TaskWithLane>
      </TaskDetailsSheet>
    </Suspense>
  );
}

/** Whether two filter states are the same; a filter the user edits is a new object. */
function sameFilters(a: ShownFilters, b: ShownFilters): boolean {
  return a.workspace === b.workspace && a.filter === b.filter && a.finished === b.finished;
}

/** `tasks` in the order of `compareUnblocks`, by what finishing each frees among `graph`. */
function unblocksOrder(tasks: Task[], graph: Task[]): Task[] {
  const unblocks = sharedUnblocksOf(graph);
  return tasks
    .map((task) => ({ task, id: task.id, unblocks: unblocks(task.id) }))
    .sort(compareUnblocks)
    .map(({ task }) => task);
}

/** `tasks` by when each was last completed, the latest first; tasks completed at the same time, the newest first. */
function completionOrder(tasks: Task[]): Task[] {
  const completed = (task: Task) => task.milestones.completedAt ?? -Infinity;
  return [...tasks].sort((a, b) => completed(b) - completed(a) || b.id - a.id);
}

export function TaskList({
  workspace,
  timelineScale,
  onTimelineScaleChange,
  draft = emptyDraft,
  onDraftChange,
  shownTask = null,
  onTaskShown,
  view = "list",
  onViewChange,
  selectedTask: detailId,
  onSelectTask: setDetailId,
}: {
  workspace: Workspace | null;
  /** The view of every workspace's tasks; a workspace only has the list. */
  view?: AllView;
  onViewChange?: (view: AllView) => void;
  /** The task whose details are open, owned by the caller so the address keeps it. */
  selectedTask: TaskId | null;
  onSelectTask: (id: TaskId | null) => void;
  /** Timeline scale, owned by the caller so it survives switching workspaces and views. */
  timelineScale: TimelineScale;
  onTimelineScaleChange: (scale: TimelineScale) => void;
  /** The new task being written in this workspace, owned by the caller so it survives switching away. */
  draft?: TaskDraft;
  onDraftChange?: (draft: TaskDraft) => void;
  /** A task to select on the timeline, which switches to it and clears filters hiding the task. */
  shownTask?: ShownTask | null;
  /** Called once the timeline selected `shownTask`. */
  onTaskShown?: () => void;
}) {
  const m = useMessages();
  const workspaces = useWorkspaces();
  const [timelineWorkspace, setTimelineWorkspace] = useState<WorkspaceId | null>(null);
  // The filter the user set; every view opens with none.
  const [taskFilter, setTaskFilter] = useState<TaskFilter>(emptyTaskFilter);
  // Agent auto-start means nothing without Dori, so its chip is hidden then and a filter set
  // before Dori went away narrows nothing.
  const doriConnected = useDoriConnected() === true;
  const activeFilter = doriConnected ? taskFilter : { ...taskFilter, autopilot: false };
  // While no status is chosen the timeline leaves finished tasks out until Show finished is on.
  const [showFinished, setShowFinished] = useState(false);
  // A task a link shows, a number search names, or the server's search of the text finds loads even when it is
  // older than the loaded pages; the filter below still decides which of them the views show. Until the server answers
  // for a new text, an empty result says the search goes on rather than that nothing matches.
  const search = useTaskSearch(taskFilter.query);
  const connection = useSyncExternalStore(subscribeReachability, reachability);
  // During debounce and while placeholder data stands, the IDs still belong to the previous query.
  const serverHits =
    connection === "reachable" && search.isSuccess && !search.searching && !search.isPlaceholderData && !search.isPaused
      ? search.data
      : undefined;
  const serverIds = useMemo(() => serverHits && new Set(serverHits.ids), [serverHits]);
  // The document a search result opened, read over the list so closing it returns to the results.
  const [readDocument, setReadDocument] = useState<TaskDocument | null>(null);
  const related = useRelatedIds(detailId);
  const allTasks = useTasks([shownTask?.id, detailId, ...related, taskNumber(taskFilter.query), ...(search.data?.ids ?? [])]);
  // A list narrowed to finished statuses alone shows the latest completions first, so it loads every task completed
  // lately, also those older than the loaded pages. A workspace only has the list.
  const byCompletion =
    (workspace !== null || view === "list") &&
    taskFilter.statuses.length > 0 &&
    taskFilter.statuses.every((status) => status === "done" || status === "not_adopted");
  const recentlyCompleted = useRecentlyCompleted(byCompletion);
  const loaded = useMemo(() => {
    const paged = allTasks.data;
    const recent = byCompletion ? recentlyCompleted.data : undefined;
    if (paged === undefined || recent === undefined) return paged;
    const pagedIds = new Set(paged.map((task) => task.id));
    const more = recent.filter((task) => !pagedIds.has(task.id));
    return more.length === 0 ? paged : [...paged, ...more].sort((a, b) => a.id - b.id);
  }, [allTasks.data, recentlyCompleted.data, byCompletion]);
  // On a phone the filters fold behind a button so the view gets most of the screen.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const narrow = useNarrow();
  const wide = !useNarrow(belowLg);
  // Done tasks are folded away until asked for, or while a search or filter is narrowing the list.
  const [doneShown, setDoneShown] = useState<boolean | null>(null);
  // The query shares raw pages, but shares the flattened result by array position. Older tasks
  // shift those positions, so reuse unchanged task objects by ID at the list boundary.
  const previousById = useRef<ReadonlyMap<TaskId, Task>>(new Map());
  const stableTasks = useMemo(() => {
    const previous = previousById.current;
    return loaded?.map((task) => replaceEqualDeep(previous.get(task.id), task));
  }, [loaded]);
  const context = useMemo(() => taskContext(stableTasks, workspaces.data, m), [stableTasks, workspaces.data, m]);
  useLayoutEffect(() => {
    previousById.current = context.byId;
  }, [context.byId]);
  const graph = useMemo(() => ({ tasks: stableTasks ?? [], context }), [stableTasks, context]);
  // One function opens any row's details, whatever `setDetailId` the caller passed this render,
  // so the rows' props stay the same from one render to the next.
  const selectTask = useRef(setDetailId);
  useEffect(() => {
    selectTask.current = setDetailId;
  });
  const showDetails = useCallback((id: TaskId) => selectTask.current(id), []);
  const tasks =
    workspace === null ? stableTasks : stableTasks?.filter((task) => task.workspaceId === workspace.id);
  // The plan sums estimates, so it is offered only once a loaded task has one, and a link to it
  // shows the timeline until then. While the tasks load, the view asked for stands.
  const planOffered = allTasks.data === undefined || allTasks.data.some((task) => task.estimate !== null);
  const shownView = view === "plan" && !planOffered ? "timeline" : view;
  const showTimeline = workspace === null && shownView === "timeline";
  const showPlan = workspace === null && shownView === "plan";
  // The timeline and the plan can be narrowed to one workspace.
  const narrowable = showTimeline || showPlan;
  const finished = (task: Task) => ["done", "not_adopted"].includes(shownStatus(task, context.byId));
  // Chosen statuses alone decide what the timeline shows; with none, finished tasks wait for Show finished.
  const hidesFinished = showTimeline && taskFilter.statuses.length === 0 && !showFinished;
  // Workspaces the timeline can be narrowed to; a filter whose workspace has no tasks left falls back to all.
  const filterOptions = [...new Set(allTasks.data?.map((task) => task.workspaceId))].sort((a, b) =>
    context.workspaceName(a).localeCompare(context.workspaceName(b)),
  );
  const filter = timelineWorkspace !== null && filterOptions.includes(timelineWorkspace) ? timelineWorkspace : null;
  // Narrowings that differ from the view's default, counted on the folded filters button; Clear
  // filters is offered while there is any.
  const activeFilters = [
    narrowable && filter !== null,
    taskFilter.query.trim() !== "",
    taskFilter.statuses.length > 0,
    taskFilter.type !== null,
    activeFilter.autopilot,
    showTimeline && showFinished,
  ].filter(Boolean).length;
  const clearFilters = () => {
    setTaskFilter(emptyTaskFilter);
    if (showTimeline) setShowFinished(false);
    if (narrowable) setTimelineWorkspace(null);
  };
  // A search for a task number finds that task in any workspace, shown first, ahead of the text matches.
  const numberedId = taskNumber(taskFilter.query);
  const numberedCandidate = numberedId === null ? undefined : context.byId.get(numberedId);
  const numbered =
    numberedCandidate !== undefined &&
    !(hidesFinished && finished(numberedCandidate)) &&
    matchesFilter(numberedCandidate, { ...activeFilter, query: "" }, context.byId)
      ? numberedCandidate
      : undefined;
  const filtered = tasks?.filter(
    (task) =>
      task !== numbered &&
      (!narrowable || filter === null || task.workspaceId === filter) &&
      !(hidesFinished && finished(task)) &&
      matchesFilter(task, activeFilter, context.byId, serverIds),
  );
  const detailsOpen = detailId !== null && context.byId.has(detailId);
  // From `lg` up an open details sheet narrows the view beside it, so the filters fold there too:
  // unfolded they would wrap onto more lines and push every row down, under the pointer.
  const folded = narrow || (detailsOpen && wide);
  // Folding shortens the toolbar, which would pull every row below it up under the pointer that just opened the
  // details. While only the open details fold the filters, the toolbar keeps the height it had unfolded; opening
  // the folded filters lets their content set the height again.
  const toolbar = useRef<HTMLDivElement>(null);
  const unfoldedHeight = useRef(0);
  useLayoutEffect(() => {
    if (!folded && toolbar.current) unfoldedHeight.current = toolbar.current.getBoundingClientRect().height;
  });
  const heldHeight = !narrow && detailsOpen && wide && !filtersOpen ? unfoldedHeight.current : 0;
  // From `lg` up content keeps clear of an open details sheet, rather than going under it: the
  // padding is what the sheet covers past the main area's own 2rem padding, plus a 1rem gap. The
  // chat floats over the sheet, so it adds nothing.
  const clearOfDetails = "lg:details-open:pr-(--details-alone-width,var(--details-width))";
  const timelineTasks = numbered === undefined ? (filtered ?? []) : [numbered, ...(filtered ?? [])];
  // Older finished tasks load as the user scrolls toward them, wherever finished tasks are shown:
  // down to the bottom of the list, up to the top of the plan, or into the past on the timeline.
  // Hidden again, they are dropped, so showing them later loads the newest page only.
  const finishedShown = narrowable
    ? taskFilter.statuses.length === 0
      ? !hidesFinished
      : taskFilter.statuses.some((status) => status === "done" || status === "not_adopted")
    : (doneShown ?? isFilterActive(activeFilter));
  useOlderTasksWhileShown(finishedShown);
  const loadOlderOnTimeline =
    showTimeline && finishedShown && allTasks.hasNextPage &&
    !allTasks.isFetchingNextPage && !allTasks.isFetchNextPageError
      ? () => void allTasks.fetchNextPage({ cancelRefetch: false })
      : undefined;
  const shownTaskData = shownTask === null ? undefined : context.byId.get(shownTask.id);
  // The filters a shown task cleared to come into view, and what it left in their place:
  // closing its details puts them back, unless the user changed them while the details were open.
  // A shown task goes to the timeline, so a finished one turns Show finished on there.
  const clearedFilters = useRef<{ before: ShownFilters; after: ShownFilters } | null>(null);
  useEffect(() => {
    if (shownTaskData === undefined) {
      return;
    }
    const now: ShownFilters = { workspace: timelineWorkspace, filter: taskFilter, finished: showFinished };
    const nextFilter = matchesFilter(shownTaskData, activeFilter, context.byId, serverIds) ? taskFilter : emptyTaskFilter;
    const next: ShownFilters = {
      workspace: timelineWorkspace === shownTaskData.workspaceId ? timelineWorkspace : null,
      filter: nextFilter,
      finished: showFinished || (nextFilter.statuses.length === 0 && finished(shownTaskData)),
    };
    if (sameFilters(now, next)) {
      return;
    }
    // A task shown while an earlier one's cleared filters still stand keeps the filters from before both.
    const pending = clearedFilters.current;
    clearedFilters.current = {
      before: pending !== null && sameFilters(now, pending.after) ? pending.before : now,
      after: next,
    };
    setTimelineWorkspace(next.workspace);
    setTaskFilter(next.filter);
    setShowFinished(next.finished);
    // Only a new request moves the view; later changes to the task do not.
  }, [shownTask, shownTaskData === undefined]);
  useEffect(() => {
    const cleared = clearedFilters.current;
    if (detailId !== null || cleared === null) {
      return;
    }
    clearedFilters.current = null;
    if (sameFilters({ workspace: timelineWorkspace, filter: taskFilter, finished: showFinished }, cleared.after)) {
      setTimelineWorkspace(cleared.before.workspace);
      setTaskFilter(cleared.before.filter);
      setShowFinished(cleared.before.finished);
    }
  }, [detailId]);
  // In the list, j and k move the focus between task titles, where Enter opens the details;
  // with the details open they show the next task's. The timeline handles them itself.
  useEffect(() => {
    if (showTimeline) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const step = event.key === "j" ? 1 : event.key === "k" ? -1 : 0;
      if (step === 0 || !singleKeyShortcut(event) || document.querySelector("form[data-dirty]")) return;
      const titles = [...document.querySelectorAll<HTMLElement>("[data-task-row] [data-task-title]")];
      const rowOf = (title: HTMLElement) => title.closest<HTMLElement>("[data-task-row]")!;
      let current = titles.findIndex((title) => rowOf(title).contains(document.activeElement));
      if (current === -1) current = titles.findIndex((title) => rowOf(title).dataset.taskRow === String(detailId));
      const next = titles[current === -1 ? (step > 0 ? 0 : titles.length - 1) : current + step];
      if (next === undefined) return;
      event.preventDefault();
      next.focus();
      next.scrollIntoView?.({ block: "nearest" });
      if (detailId !== null) setDetailId(Number(rowOf(next).dataset.taskRow));
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });
  // The list runs in the reverse of the timeline's rows, the newest work first and older work
  // further down, where older finished tasks load, except that ready tasks alone come in the order
  // of what finishing them frees, counted over every workspace, since a task waiting on one may be
  // in another, and finished tasks alone come by when each was completed, the latest first. Done
  // tasks are folded away until asked for, or while a search or filter is narrowing the list. A list of finished
  // tasks alone never folds them, since folding would leave it blank.
  const doneListed = byCompletion || (doneShown ?? isFilterActive(activeFilter));
  const readyOnly = taskFilter.statuses.length === 1 && taskFilter.statuses[0] === "ready";
  const ordered = readyOnly
    ? unblocksOrder(filtered ?? [], graph.tasks)
    : byCompletion
      ? completionOrder(filtered ?? [])
      : timelineOrder(filtered ?? [], Date.now() / 1000).reverse();
  const doneCount = ordered.filter(finished).length;
  const listed = doneListed ? ordered : ordered.filter((task) => !finished(task));
  // Prerequisites in other workspaces are drawn too, dimmed, so the wait is visible.
  const prerequisites =
    filter === null
      ? []
      : (tasks ?? []).filter(
          (task) =>
            task !== numbered &&
            task.workspaceId !== filter &&
            timelineTasks.some((own) => own.dependsOn.includes(task.id)),
        );

  return (
    <section
      aria-labelledby="tasks-heading"
      className={cn(
        "flex flex-1 flex-col gap-4 max-md:gap-3",
        // The list keeps clear of the sheet, its rows only from `xl` up (below). The timeline keeps its full width
        // under it, while its header and toolbar stay clear so the search and filters remain visible.
        !showTimeline && clearOfDetails,
      )}
    >
      <header className={cn("flex flex-col max-md:gap-2", showTimeline && clearOfDetails)}>
        <div className="flex items-start justify-between gap-2">
          <h2 id="tasks-heading" className="min-w-0 break-words-keep text-xl font-semibold tracking-tight">
            {workspace ? breakAtHyphens(workspace.name) : m.tasks.allWorkspaces}
          </h2>
          {workspace && <OpenLaneButton workspaces={[workspace]} />}
        </div>
        {workspace ? (
          <>
            <OpenLaneNote workspace={workspace.id} />
            <WorkspaceDetails key={workspace.id} workspace={workspace} />
          </>
        ) : (
          // The hint keeps to one line beside an open details sheet: wrapping in the narrowed view, it would push
          // the row just opened down from under the pointer.
          <p className="break-words-keep text-sm text-muted-foreground max-md:hidden lg:details-open:truncate">
            {m.tasks.allWorkspacesHint}
          </p>
        )}
      </header>

      {workspace && onDraftChange && <NewTaskForm workspace={workspace} draft={draft} onChange={onDraftChange} />}

      {/* Stays mounted so screen readers hear loading start and finish, and how many tasks a search leaves. While
          the first page loads, a spinner accompanies the text, as it does for older pages. */}
      <div className={cn("flex items-start gap-2", !allTasks.isPending && "sr-only")}>
        {allTasks.isPending && <Spinner aria-hidden className="shrink-0" />}
        <p role="status" className="text-sm text-muted-foreground">
          {allTasks.isPending
            ? m.tasks.loadingTasks
            : tasks && filtered
              ? m.tasks.shownTasks(filtered.length + (numbered ? 1 : 0), tasks.length)
              : ""}
        </p>
      </div>
      {allTasks.isError && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="break-words-keep text-sm text-destructive">
            {breakAtHyphens(m.tasks.loadTasksError(errorMessage(allTasks.error, m)))}
          </p>
          {/* It spins while the list is asked for again, also when the cached list stays shown meanwhile. */}
          <Button
            size="sm"
            variant="secondary"
            className="max-md:min-h-11"
            label={m.app.retryNow}
            isLoading={allTasks.isFetching}
            onClick={() => void allTasks.refetch()}
          />
        </div>
      )}
      {tasks?.length === 0 && (
        <EmptyState
          title={workspace ? m.tasks.emptyWorkspace : m.tasks.emptyTasks}
          hint={
            workspace
              ? m.tasks.emptyWorkspaceHint
              : m.tasks.emptyTasksHint
          }
        />
      )}
      {allTasks.data && tasks && filtered && tasks.length > 0 && (
        <>
          {/* From md up the view switcher lines up with the first row of filters, not the middle of both. */}
          <div
            ref={toolbar}
            style={heldHeight > 0 ? { minHeight: heldHeight } : undefined}
            className={cn("flex flex-wrap items-center gap-2 md:items-start", showTimeline && clearOfDetails)}
          >
            {workspace === null && (
              <ToggleButtonGroup
                label={m.tasks.taskView}
                type="single"
                size="sm"
                value={shownView}
                // Pressing the shown view again keeps it: one view is always shown.
                onChange={(next) => typeof next === "string" && onViewChange?.(next as AllView)}
              >
                <ToggleButton value="timeline" label={m.tasks.timeline} className="max-md:min-h-11" />
                <ToggleButton value="list" label={m.tasks.list} className="max-md:min-h-11" />
                {planOffered && <ToggleButton value="plan" label={m.tasks.plan} className="max-md:min-h-11" />}
              </ToggleButtonGroup>
            )}
            <Button
              size="sm"
              variant="secondary"
              className={cn("ml-auto max-md:min-h-11", !folded && "hidden")}
              label={activeFilters > 0 ? m.tasks.activeFilters(activeFilters) : m.tasks.filters}
              icon={<SlidersHorizontal />}
              endContent={activeFilters > 0 ? <Badge variant="info" label={activeFilters} /> : undefined}
              aria-expanded={filtersOpen}
              aria-controls="task-filters"
              onClick={() => setFiltersOpen(!filtersOpen)}
            >
              {m.tasks.filters}
            </Button>
            {/* Folded filters keep their Clear button in reach, beside the button that unfolds them. */}
            {folded && activeFilters > 0 && (
              <Button size="sm" variant="secondary" className="max-md:min-h-11" label={m.tasks.clearFilters} icon={<X />} onClick={clearFilters} />
            )}
            <div id="task-filters" className={folded && !filtersOpen ? "hidden" : "contents"}>
              {narrowable && (
                <Selector
                  label={showPlan ? m.tasks.planWorkspace : m.tasks.timelineWorkspace}
                  isLabelHidden
                  size="sm"
                  controlClassName="max-md:min-h-11"
                  value={filter === null ? "all" : String(filter)}
                  options={[
                    { value: "all", label: m.tasks.allWorkspaces },
                    ...filterOptions.map((id) => ({ value: String(id), label: context.workspaceName(id) })),
                  ]}
                  onChange={(value) => setTimelineWorkspace(value === "all" ? null : Number(value))}
                />
              )}
              <TaskFilterBar
                filter={taskFilter}
                onChange={setTaskFilter}
                autopilot={doriConnected}
                finished={showTimeline ? { shown: showFinished, onChange: setShowFinished } : undefined}
                onClear={!folded && activeFilters > 0 ? clearFilters : undefined}
              />
            </div>
          </div>
          {/* An open details sheet keeps its view mounted when completing the shown task leaves no match. */}
          {filtered.length === 0 && numbered === undefined && !detailsOpen ? (
            <EmptyState
              icon={search.searching ? <Spinner aria-hidden /> : <Search />}
              title={search.searching ? m.tasks.searchingOlder : m.tasks.noMatches}
              hint={search.searching ? undefined : m.tasks.noMatchesHint}
            />
          ) : !showTimeline ? (
            <>
            {showPlan ? (
              <>
                {finishedShown && <OlderTasksLoader edge="top" />}
                <PlanView tasks={timelineTasks} shownId={detailsOpen ? detailId : null} onShowTask={setDetailId} />
              </>
            ) : (
            // On a phone the top margin leaves the filter row and Done toggle their full 44px touch areas.
            // Below `xl` the rows keep their width under an open details sheet, as they do below `lg`: kept clear,
            // they would narrow to a few hundred pixels, wrap again, and move under the pointer that opened it.
            <ListTaskGraph.Provider value={graph}>
            <div
              role="region"
              aria-label={m.tasks.region}
              className="flex flex-col gap-4 max-md:mt-2 lg:max-xl:details-open:-mr-(--details-alone-width,var(--details-width))"
            >
              {numbered && (
                <section aria-label={m.tasks.numberMatch} className="flex flex-col gap-2">
                  <h3 className="text-sm font-medium text-muted-foreground">
                    {fill(m.tasks.numberedTask, { number: <span className="tabular-nums font-normal">#{numbered.id}</span> })}
                  </h3>
                  <ul aria-label={m.tasks.numberMatch} className="flex flex-col divide-y rounded-xl border bg-card shadow-xs">
                    <TaskRow
                      task={numbered}
                      tasks={graph.tasks}
                      context={context}
                      doriConnected={doriConnected}
                      showWorkspace={workspace === null || numbered.workspaceId !== workspace.id}
                      onShowDetails={showDetails}
                      documentHit={serverHits?.documents[numbered.id]}
                      onOpenDocument={setReadDocument}
                      selected={numbered.id === detailId}
                    />
                  </ul>
                </section>
              )}
              {doneCount > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  {/* A list of finished tasks alone has nothing to fold, so it keeps only the delete action. */}
                  {!byCompletion && (
                    <h3 className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
                      <Button
                        size="sm"
                        variant="ghost"
                        label={m.tasks.doneCount(doneCount)}
                        icon={<ChevronDown aria-hidden className={cn("transition-transform", !doneListed && "-rotate-90")} />}
                        aria-expanded={doneListed}
                        onClick={() => setDoneShown(!doneListed)}
                      >
                        {fill(m.tasks.doneCountStyled, { count: <span className="tabular-nums font-normal">{doneCount}</span> })}
                      </Button>
                    </h3>
                  )}
                  {/* Deleting acts on every done task of a workspace, so only a workspace's own list offers it. */}
                  {workspace && <DeleteDoneTasks workspace={workspace} />}
                </div>
              )}
              {byCompletion && listed.length > 0 && (
                <p className="text-sm text-muted-foreground">{m.tasks.latestCompletedFirst}</p>
              )}
              {listed.length > 0 && (
                <ul aria-label={m.tasks.taskList} className="flex flex-col divide-y rounded-xl border bg-card shadow-xs">
                  {listed.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      tasks={graph.tasks}
                      context={context}
                      doriConnected={doriConnected}
                      showWorkspace={workspace === null}
                      onShowDetails={showDetails}
                      documentHit={serverHits?.documents[task.id]}
                      onOpenDocument={setReadDocument}
                      selected={task.id === detailId}
                    />
                  ))}
                </ul>
              )}
              {finishedShown && <OlderTasksLoader edge="bottom" />}
            </div>
            </ListTaskGraph.Provider>
            )}
              {detailsOpen && <TaskDetails task={context.byId.get(detailId)!} tasks={graph.tasks} context={context} onSelect={setDetailId} />}
            </>
          ) : (
            <ErrorBoundary label="the timeline">
              <Suspense fallback={<TimelineSkeleton />}>
                <TaskGraph
                  tasks={[...timelineTasks, ...prerequisites]}
                  filtered={timelineTasks.length === 0 && (tasks?.length ?? 0) > 0}
                  allTasks={allTasks.data}
                  dimmed={new Set(prerequisites.map((task) => task.id))}
                  workspaceLabel={(task) =>
                    filter === null || task.workspaceId !== filter ? context.workspaceName(task.workspaceId) : null
                  }
                  statusLabel={(task) => statusLabel(task, context.byId, m)}
                  statusStyle={(task) => statusStyle(task, context.byId)}
                  ready={(task) => shownStatus(task, context.byId) === "ready"}
                  scale={timelineScale}
                  onScaleChange={onTimelineScaleChange}
                  selectedTaskId={detailId}
                  onSelectedTaskChange={setDetailId}
                  shownTaskId={shownTask?.id ?? null}
                  searchMatchId={numbered?.id}
                  onTaskShown={() => onTaskShown?.()}
                  onNearPast={loadOlderOnTimeline}
                  loadingPast={finishedShown && allTasks.hasNextPage ? allTasks.isFetchingNextPage : undefined}
                  renderDetail={(selected, navigation) => (
                    <TaskWithLane key={selected.id} task={selected.id}>
                      <TaskRow
                        task={selected}
                        tasks={allTasks.data ?? []}
                        context={context}
                        showWorkspace
                        detailed
                        navigation={navigation}
                      />
                    </TaskWithLane>
                  )}
                />
              </Suspense>
            </ErrorBoundary>
          )}
        </>
      )}
      {readDocument !== null && (
        <Suspense fallback={null}>
          <TaskDocumentViewer document={readDocument} onClose={() => setReadDocument(null)} />
        </Suspense>
      )}
    </section>
  );
}

/** The element that scrolls `element` up and down: its nearest scrolling ancestor, else the page. */
function scrollerOf(element: Element): Element {
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight) {
      return parent;
    }
  }
  return document.scrollingElement ?? document.documentElement;
}

/**
 * Sits at the `edge` of a view where older finished tasks go, below the list or on top of the
 * plan, and loads the next page of them each time the user scrolls toward that edge while it is
 * on screen or close to it. Showing the finished tasks alone loads none, and a page coming in
 * between the rows on screen and the loader pushes it away until the user scrolls to it again,
 * so one move loads one page. While a page loads, a spinner accompanies the status text. After a
 * failed page it waits for the user to try again, instead of asking the server over and over.
 */
function OlderTasksLoader({ edge }: { readonly edge: "top" | "bottom" }) {
  // Pending-page notifications only drive the loader, not the rows above or below it.
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = useTasks();
  if (!hasNextPage) return null;
  return (
    <OlderTasksSentinel
      edge={edge}
      loading={isFetchingNextPage}
      failed={isFetchNextPageError}
      onLoad={() => void fetchNextPage({ cancelRefetch: false })}
    />
  );
}

function OlderTasksSentinel({
  edge,
  loading,
  failed,
  onLoad,
}: {
  edge: "top" | "bottom";
  loading: boolean;
  failed: boolean;
  onLoad: () => void;
}) {
  const m = useMessages();
  const loader = useRef<HTMLDivElement>(null);
  const latest = useRef({ loading, failed, onLoad });
  useEffect(() => {
    latest.current = { loading, failed, onLoad };
  });
  useEffect(() => {
    const element = loader.current!;
    const down = edge === "bottom";
    // Measured when the user moves rather than observed, since a jump to either end fires a single
    // scroll event, before an observer would report the change.
    const near = () => {
      const { top, bottom } = element.getBoundingClientRect();
      return down ? top < window.innerHeight + 600 && bottom > 0 : bottom > -600 && top < window.innerHeight;
    };
    const scrolledToward = () => {
      const { loading, failed, onLoad } = latest.current;
      if (!loading && !failed && near()) onLoad();
    };
    // Scroll positions of the elements scrolling the list, to tell which way each one moved.
    const positions = new WeakMap<Element, number>();
    const scroller = scrollerOf(element);
    positions.set(scroller, scroller.scrollTop);
    const onScroll = (event: Event) => {
      const scroller = event.target === document ? document.scrollingElement : event.target;
      if (!(scroller instanceof Element) || !scroller.contains(element)) return;
      const previous = positions.get(scroller) ?? scroller.scrollTop;
      positions.set(scroller, scroller.scrollTop);
      if (down ? scroller.scrollTop > previous : scroller.scrollTop < previous) scrolledToward();
    };
    // At the end nothing scrolls any more, but the wheel still turns.
    const onWheel = (event: WheelEvent) => {
      const scroller = scrollerOf(element);
      const atEnd = down
        ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1
        : scroller.scrollTop <= 0;
      if ((down ? event.deltaY > 0 : event.deltaY < 0) && atEnd) scrolledToward();
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("wheel", onWheel);
    };
  }, [edge]);
  return (
    <div ref={loader} className="flex min-h-8 items-center gap-2 text-sm">
      {loading && <Spinner aria-hidden className="shrink-0" />}
      <span role="status">{loading ? m.tasks.loadingOlder : ""}</span>
      {failed && !loading && (
        <>
          <span role="alert">{m.tasks.loadOlderError}</span>
          <Button size="sm" variant="secondary" label={m.tasks.tryAgain} onClick={onLoad} />
        </>
      )}
    </div>
  );
}

/**
 * A filter chip in the hue of its tone: outlined while off, filled like the status chip while on.
 * The Astryx toggle alone is neutral, which loses the status colours.
 */
function filterChipStyle(tone: Tone, pressed: boolean, filled: string = toneChip[tone]) {
  return cn(
    "gap-1 rounded-full border px-2 max-md:min-h-11",
    pressed
      ? cn(filled, "border-transparent hover:brightness-95 dark:hover:brightness-125")
      : cn(toneOutline[tone], "bg-transparent"),
  );
}

/** The status chips the filter bar shows before More is pressed. */
const primaryStatuses: readonly (typeof shownStatuses)[number][] = ["ready", "in_progress", "done"];

/**
 * Search text and status and type filters narrowing the task list and the timeline. `finished` adds
 * the timeline's Show finished chip; `onClear` adds Clear filters.
 */
function TaskFilterBar({
  filter,
  onChange,
  autopilot,
  finished,
  onClear,
}: {
  filter: TaskFilter;
  onChange: (filter: TaskFilter) => void;
  /** Whether the agent auto-start chip is offered, which it is only while Dori is connected. */
  autopilot: boolean;
  finished?: { shown: boolean; onChange: (shown: boolean) => void };
  onClear?: () => void;
}) {
  const m = useMessages();
  const [moreStatuses, setMoreStatuses] = useState(false);
  // A selected status stays visible even while the rest are collapsed, so an active filter is never hidden.
  const visibleStatuses = shownStatuses.filter(
    (status) => moreStatuses || primaryStatuses.includes(status) || filter.statuses.includes(status),
  );
  const hasMoreStatuses = shownStatuses.some((status) => !primaryStatuses.includes(status));
  return (
    <div
      role="search"
      aria-label={m.tasks.taskFilters}
      className="flex flex-1 flex-wrap items-center justify-end gap-2 max-md:grid max-md:basis-full max-md:grid-cols-2"
    >
      <div title={m.tasks.searchHint} className="w-56 max-md:col-span-2 max-md:w-full">
        <TextInput
          type="search"
          label={m.tasks.searchTasks}
          isLabelHidden
          size="sm"
          placeholder={m.tasks.searchPlaceholder}
          containerClassName="w-full"
          controlClassName="max-md:min-h-11 max-md:[&_input]:text-base"
          value={filter.query}
          onChange={(query) => onChange({ ...filter, query })}
        />
      </div>
      {/* From md up the status chips take a row of their own, so the bar wraps the same way in every language. */}
      <div
        role="group"
        aria-label={m.tasks.statusFilter}
        className="flex flex-wrap gap-1 max-md:col-span-2 max-md:gap-2 md:order-last md:basis-full md:justify-end"
      >
        {visibleStatuses.map((status) => (
          // Not selected: a dot in the hue of the status chip. Selected: a check.
          <ToggleButton
            key={status}
            size="sm"
            label={m.tasks.statuses[status]}
            icon={<span aria-hidden className={cn("size-1.5 rounded-full", toneFill[statusTones[status]])} />}
            pressedIcon={<Check aria-hidden />}
            className={filterChipStyle(
              statusTones[status],
              filter.statuses.includes(status),
              shownStatusStyle(status),
            )}
            isPressed={filter.statuses.includes(status)}
            onPressedChange={() => onChange({ ...filter, statuses: toggleStatus(filter.statuses, status) })}
          >
            {m.tasks.statuses[status]}
          </ToggleButton>
        ))}
        {hasMoreStatuses && (
          <Button
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={moreStatuses ? m.tasks.fewerStatuses : m.tasks.moreStatuses}
            aria-expanded={moreStatuses}
            onClick={() => setMoreStatuses(!moreStatuses)}
          />
        )}
      </div>
      <Selector
        label={m.tasks.typeFilter}
        isLabelHidden
        size="sm"
        controlClassName="max-md:min-h-11"
        value={filter.type ?? "all"}
        options={[{ value: "all", label: m.tasks.allTypes }, ...taskTypeOptions(m)]}
        onChange={(value) => onChange({ ...filter, type: value === "all" ? null : (value as TaskType) })}
      />
      {autopilot && (
        <ToggleButton
          size="sm"
          label={m.tasks.autopilot}
          tooltip={m.tasks.autopilotFilter}
          icon={<Bot aria-hidden />}
          className={filterChipStyle("info", filter.autopilot)}
          isPressed={filter.autopilot}
          onPressedChange={(autopilot) => onChange({ ...filter, autopilot })}
        >
          {m.tasks.autopilot}
        </ToggleButton>
      )}
      {finished && (
        <ToggleButton
          size="sm"
          label={m.tasks.showFinished}
          tooltip={m.tasks.showFinishedHint}
          icon={<CircleCheck aria-hidden />}
          className={filterChipStyle("success", finished.shown)}
          isPressed={finished.shown}
          onPressedChange={finished.onChange}
        >
          {m.tasks.showFinished}
        </ToggleButton>
      )}
      {onClear && (
        <Button size="sm" variant="ghost" className="max-md:min-h-11" label={m.tasks.clearFilters} icon={<X />} onClick={onClear} />
      )}
    </div>
  );
}

/**
 * Deletes every done task of `workspace` once an inline confirmation naming how many is
 * accepted; they move to the archive with their history. The server counts them, since the
 * loaded pages may hold only the newest done tasks and a search may hide some.
 */
function DeleteDoneTasks({ workspace }: { workspace: Workspace }) {
  const m = useMessages();
  const deleteDone = useDeleteDoneTasks();
  // When the confirmation opened; null while it is closed.
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const confirming = openedAt !== null;
  // Back, Escape, and deleting return the focus to "Delete done", which the confirmation replaces.
  const [refocus, setRefocus] = useState(false);
  const count = useDoneTaskCount(workspace.id, confirming);
  // Only a count made since the confirmation opened is named (a count kept from earlier may be
  // out of date), and deleting waits while the tasks are counted again, so the number named is
  // the number deleted.
  const counted =
    openedAt !== null && count.isSuccess && count.dataUpdatedAt >= openedAt ? count.data : undefined;

  function stopConfirming() {
    setOpenedAt(null);
    setRefocus(true);
  }

  return (
    <>
      <div
        role={confirming ? "group" : undefined}
        aria-label={confirming ? m.tasks.deleteDoneQuestion(counted) : undefined}
        className={cn("ml-auto flex items-center gap-1 max-md:gap-2", confirming && "basis-full flex-wrap justify-end")}
        onKeyDown={confirming ? escapeCloses(stopConfirming, deleteDone.isPending) : undefined}
      >
        {confirming ? (
          <>
            <span className="break-words-keep min-w-0 flex-1 basis-48 text-xs">
              {counted === undefined
                ? m.tasks.countingDone
                : m.tasks.deleteDoneDescription(counted)}
            </span>
            {/* The two buttons wrap as one unit, so Confirm never stays beside the text while Back drops. */}
            <div className="flex shrink-0 items-center gap-1 max-md:gap-2">
              <Button
                changesData
                size="sm"
                variant="destructive"
                label={deleteDone.isPending ? m.tasks.deleting : m.tasks.confirmDelete}
                icon={<Trash2 />}
                isDisabled={deleteDone.isPending || counted === undefined || count.isFetching}
                onClick={() => deleteDone.mutate(workspace.id, { onSuccess: stopConfirming })}
              />
              {/* Focus lands on Back, so pressing Enter or Space again cannot delete. */}
              <Button size="sm" variant="ghost" label={m.tasks.back} autoFocus onClick={stopConfirming} />
            </div>
          </>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            label={m.tasks.deleteDone}
            icon={<Trash2 />}
            tooltip={m.tasks.deleteDoneHint}
            autoFocus={refocus}
            onClick={() => {
              deleteDone.reset();
              setOpenedAt(Date.now());
            }}
          />
        )}
      </div>
      {deleteDone.isError ? (
        <p role="alert" className="basis-full text-xs text-destructive">
          {errorMessage(deleteDone.error, m)}
        </p>
      ) : (
        confirming &&
        count.isError && (
          <p role="alert" className="basis-full text-xs text-destructive">
            {m.tasks.countDoneError(errorMessage(count.error, m))}
          </p>
        )
      )}
    </>
  );
}

export type { TaskDraft } from "@/components/new-task-form";
