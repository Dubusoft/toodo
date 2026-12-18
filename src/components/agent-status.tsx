import { useEffect, useId, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import {
  ArrowLeft,
  ChartGantt,
  MessageCircle,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  SquareTerminal,
} from "lucide-react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button, IconButton } from "@/components/button";
import { DecisionFlag, decisionFill } from "@/components/chat/place-list";
import { useDoriConnected } from "@/components/dori-config-panel";
import { ErrorBoundary } from "@/components/error-boundary";
import {
  laneStatus,
  LaneStatusBadge,
  LaneView,
  laneWorkflow,
  LaneWorkflow,
  LoneLane,
  useSavedLaneDag,
} from "@/components/lane-view";
import { MachineStateIcon, useMachineName } from "@/components/machine-state";
import { activityLine, laneLine } from "@/components/machine-tree";
import { STALE_AFTER_MS, useNow } from "@/components/supervisor-status-panel";
import { EmptyState, toneBadges, type TaskContext } from "@/components/task-common";
import { TaskDetails, taskContext } from "@/components/task-list";
import { TaskRow } from "@/components/task-row";
import type { ChatThread, Task, TaskId } from "@/lib/bindings";
import { useI18n, useMessages } from "@/lib/i18n";
import { belowXl, useNarrow } from "@/lib/narrow";
import { useChatThreads, useTasks, useWorkspaces } from "@/lib/queries";
import type {
  SupervisorLane,
  SupervisorLaneDag,
  SupervisorMachine,
  SupervisorStatusSnapshot,
} from "@/lib/supervisor-status";
import { lanesAwaitingAnswer } from "@/lib/task-chats";
import { formatFull, formatWhen } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { useSupervisorStatus } from "@/web/supervisor-status";

/**
 * Where an open lane stands, most urgent first:
 *
 * - `answer`: it waits on the owner's answer: its screen shows a question or approval prompt, or
 *   its task's chat thread waits on an answer (see `lanesAwaitingAnswer`).
 * - `blocked`: it cannot go on by itself: paused, objected to as not done, or its latest report
 *   says it is blocked.
 * - `claimed`: it claimed to be done and waits for Dori to verify and close it.
 * - `working`: everything else.
 */
export type LaneStanding = "answer" | "blocked" | "claimed" | "working";

const standingRank: Record<LaneStanding, number> = { answer: 0, blocked: 1, claimed: 2, working: 3 };

export type StandingLane = { lane: SupervisorLane; standing: LaneStanding };

function finished(lane: SupervisorLane): boolean {
  const status = laneStatus(lane);
  return status === "verified-done" || status === "closed";
}

function standingOf(lane: SupervisorLane, awaiting: (lane: SupervisorLane) => boolean): LaneStanding {
  const status = laneStatus(lane);
  if (awaiting(lane)) return "answer";
  if (status === "paused" || status === "not-done" || lane.report?.kind === "blocked") return "blocked";
  if (status === "done-claimed") return "claimed";
  return "working";
}

function byReport(a: SupervisorLane, b: SupervisorLane): number {
  return (b.report?.at ?? -Infinity) - (a.report?.at ?? -Infinity) || a.key.localeCompare(b.key);
}

/** When a finished lane finished: the time it closed, else its latest report's, else never. */
function finishedAt(lane: SupervisorLane): number {
  return lane.closedAt ?? lane.report?.at ?? -Infinity;
}

/** The result stages that end a lane's work, so their line still reads right beside a finished badge. */
const finalStages: ReadonlySet<string> = new Set(["merged", "report", "review-failed", "not-adopted", "cancelled"]);

/**
 * The line a finished lane's card shows: its report's line when that report is a result with a final stage, else a
 * line for how it finished. Any other report (a plain `done`, a progress note, a result still pending) says the lane is
 * working or waiting on a check, which contradicts its finished badge.
 */
function finishedLine(lane: SupervisorLane, m: Messages): string {
  const report = lane.report;
  const stage = report?.kind === "result" ? report.state?.stage : undefined;
  const line = stage !== undefined && finalStages.has(stage) ? laneLine(lane, m.app.machines.laneReport) : null;
  return line ?? m.app.agents.finishedLine[laneStatus(lane) === "verified-done" ? "verified-done" : "closed"];
}

/**
 * The line of an open lane that does not simply work while its latest report is a plain progress report, whose line
 * says it is working and so contradicts its chip: the prompt a lane waiting on an answer shows, else that it waits on
 * the owner's answer; the line Dori writes for a paused or claimed lane; and what the chip of any other lane means.
 */
function heldLine(lane: SupervisorLane, standing: Exclude<LaneStanding, "working">, m: Messages): string {
  if (standing === "answer") return lane.question?.text ?? m.app.agents.answerLine;
  const status = laneStatus(lane);
  if (status === "paused") return m.app.machines.laneReport.stages.paused;
  if (status === "done-claimed") return m.app.machines.laneReport.stages.claimed;
  return m.app.machines.laneStatusHint[status];
}

/**
 * The snapshot's open lanes, the most urgent first (see `LaneStanding`), each standing the latest
 * report first; and its finished lanes, the latest finished first (see `finishedAt`): its listed lanes
 * that are verified done or closed, and the archived lanes of `recentClosed` not listed among them.
 */
export function agentLanes(
  snapshot: SupervisorStatusSnapshot,
  threads: readonly ChatThread[],
): { open: StandingLane[]; finished: SupervisorLane[] } {
  const awaiting = lanesAwaitingAnswer(threads);
  const open = snapshot.lanes
    .filter((lane) => !finished(lane))
    .map((lane) => ({ lane, standing: standingOf(lane, awaiting) }))
    .sort((a, b) => standingRank[a.standing] - standingRank[b.standing] || byReport(a.lane, b.lane));
  const listed = new Set(snapshot.lanes.map((lane) => lane.key));
  const closed = (snapshot.recentClosed ?? []).filter((lane) => !listed.has(lane.key));
  const recent = [...snapshot.lanes.filter(finished), ...closed].sort(
    (a, b) => finishedAt(b) - finishedAt(a) || a.key.localeCompare(b.key),
  );
  return { open, finished: recent };
}

function unreachable(machine: SupervisorMachine | undefined): machine is SupervisorMachine {
  return machine !== undefined && machine.state !== "connected";
}

/** What names a lane: its task's number and title, the number alone while the task loads, else the lane's key. */
function laneTitle(lane: SupervisorLane, task: Task | undefined): string {
  return task !== undefined ? `#${task.id} ${task.title}` : lane.task !== null ? `#${lane.task}` : lane.key;
}

/**
 * One lane's card: its title with its chip and the time of its line right after it, where the eye reads the title (on
 * the next line when the title leaves them no room, so they never squeeze it), then its workspace and machine, then its
 * line. A lane that simply works says what it is doing (`activityLine`) and when it was seen doing it; a lane in any
 * other standing keeps its latest report's line and time, which say what the owner must know, unless that report only
 * says it is working (`heldLine`), and a finished one says how and when it ended. The card of the lane shown beside the
 * list is marked (`selected`).
 */
function LaneCard({
  lane,
  standing,
  task,
  workspace,
  machine,
  now,
  muted = false,
  selected,
  onSelect,
}: {
  lane: SupervisorLane;
  standing: LaneStanding | null;
  task: Task | undefined;
  workspace: string | null;
  machine: SupervisorMachine | undefined;
  now: number;
  muted?: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const { locale, m } = useI18n();
  const t = m.app.agents;
  const machineName = useMachineName();
  const title = laneTitle(lane, task);
  const activity = standing === "working" ? lane.activity : undefined;
  const line =
    activity !== undefined
      ? activityLine(activity, m)
      : standing === null
        ? finishedLine(lane, m)
        : standing !== "working" && lane.report?.kind === "progress"
          ? heldLine(lane, standing, m)
          : laneLine(lane, m.app.machines.laneReport);
  const at =
    activity !== undefined ? activity.at : standing === null ? finishedAt(lane) : (lane.report?.at ?? -Infinity);
  const chip =
    standing === "answer" ? (
      // Filled with a flag as the chat marks a decision, apart from the paler paused chip.
      <span
        data-lane-standing="answer"
        className={cn("flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-xs font-semibold", decisionFill)}
      >
        <DecisionFlag />
        {t.needsAnswer}
      </span>
    ) : standing === "blocked" && laneStatus(lane) === "working" ? (
      <Badge data-lane-standing="blocked" variant={toneBadges.danger} label={t.blocked} />
    ) : (
      <LaneStatusBadge lane={lane} />
    );
  return (
    <li data-lane={lane.key}>
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
        className={cn(
          "flex w-full min-w-0 cursor-pointer flex-col gap-1 px-4 py-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary",
          selected ? "bg-primary/10 hover:bg-primary/15" : "hover:bg-muted/60",
        )}
      >
        <span className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
          <span className={cn("line-clamp-2 min-w-0 font-medium break-words-keep", muted && "text-foreground/80")}>{breakAtHyphens(title)}</span>
          {/* At least one title line tall, so the chip and the time center on the title's first line. */}
          <span className="flex min-h-lh shrink-0 items-center gap-2">
            {chip}
            {Number.isFinite(at) && (
              <time
                className="text-xs text-muted-foreground"
                dateTime={new Date(at).toISOString()}
                title={formatFull(at / 1000, locale)}
              >
                {formatWhen(at / 1000, now / 1000, locale, m)}
              </time>
            )}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span className="truncate">{[workspace, machineName(lane.machine, machine)].filter((part) => part !== null).join(" · ")}</span>
          {/* The state's name is text, never cut with the names before it: a tooltip inside the card's button would open the task too. */}
          {unreachable(machine) && (
            <>
              <MachineStateIcon state={machine.state} label={m.app.machines.states[machine.state]} tooltip={false} />
              <span aria-hidden className="shrink-0">{m.app.machines.states[machine.state]}</span>
            </>
          )}
        </span>
        <span className="line-clamp-2 text-sm text-muted-foreground break-words-keep">{breakAtHyphens(line ?? t.noReport)}</span>
      </button>
    </li>
  );
}

/** The tabs that take turns in a lane's room below `xl`: its view, its workflow, and its task's details. */
type LaneTab = "terminal" | "workflow" | "task";

/** The tabs of the column beside a lane on a wide window: its task's details and its workflow. */
type SideTab = "task" | "workflow";

/** A lane's workflow and the name of its tab: Subagents while the lane ran no workflow run. */
type WorkflowTab = { dag: SupervisorLaneDag; title: string };

/** The key that keeps in this browser the tab the column beside a lane opens on; closed is not kept. */
const sideKey = "toodo-agents-side";
/** The key that keeps in this browser that a wide window shows the list beside a lane; hidden is not kept. */
const listKey = "toodo-agents-list";

/** The tab the column beside a lane opens on, as kept in this browser: none, so closed, unless one is kept. */
function storedSide(): SideTab | null {
  const stored = localStorage.getItem(sideKey);
  return stored === "task" || stored === "workflow" ? stored : null;
}

/** Keeps the tab the column beside a lane opens on; closed, as it starts, is not kept. */
function storeSide(side: SideTab | null): void {
  if (side === null) localStorage.removeItem(sideKey);
  else localStorage.setItem(sideKey, side);
}

/** Whether a wide window shows the list beside a lane, as kept in this browser: hidden unless shown is kept. */
function storedListShown(): boolean {
  return localStorage.getItem(listKey) === "shown";
}

/** Keeps whether a wide window shows the list beside a lane; hidden, as it starts, is not kept. */
function storeListShown(shown: boolean): void {
  if (shown) localStorage.setItem(listKey, "shown");
  else localStorage.removeItem(listKey);
}

/**
 * The lane shown beside the list: its view, growing into the room left, and on a wide window beside it a column on
 * the tab `side` names, closed while it names none. An open lane's view (`LaneView`) is its conversation or its
 * terminal; a finished lane's (`finished`) is its conversation alone, read only (`LoneLane`), with no composer,
 * terminal, or control of the lane. The toggles of the page's top row open the column on a tab and close it
 * (`AgentStatus`); in the column its tabs switch it and its hide button closes it, through `onSide` as well. The view
 * draws no workflow (`workflowElsewhere`): while the lane has one to draw (`workflow`), the column's heading is a Task
 * tab and a Workflow tab (Subagents while the lane ran no workflow run), which draws it at the column's full height
 * (`LaneWorkflow`); without one, the heading names the task's details. Below `xl` (`narrow`) a tab of the lane's view
 * (Terminal, or Conversation once the lane finished), a Workflow tab while the lane has a workflow, and a Task tab
 * take turns in the lane's room instead. They open on the view's tab, which also shows in the Workflow tab's place
 * while the lane has no workflow, and the choice is not kept in this browser. The task stays mounted behind the other
 * tabs and the closed column, so an edit in progress survives a look at the lane; the lane's view stays mounted,
 * hidden, behind the Workflow tab, so that its terminal's watch and any control of it go on, while the watch closes
 * behind the Task tab.
 */
function ShownLane({
  lane,
  task,
  tasks,
  context,
  snapshot,
  error,
  narrow,
  workflow,
  side,
  onSide,
  onOpenTask,
}: {
  lane: SupervisorLane;
  task: Task | undefined;
  tasks: Task[];
  context: TaskContext;
  snapshot: SupervisorStatusSnapshot | null;
  error: string | null;
  narrow: boolean;
  /** The lane's workflow and the name of its tab, or `null` while it has none to draw. */
  workflow: WorkflowTab | null;
  /** The tab of the column beside the lane, or `null` while it is closed, which matters only on a wide window. */
  side: SideTab | null;
  /** Opens the column beside the lane on a tab, or closes it with `null`. */
  onSide: (side: SideTab | null) => void;
  /** Opens another task, as a related task in the details asks; without it the details open none. */
  onOpenTask?: (id: TaskId) => void;
}) {
  const m = useMessages();
  const t = m.app.work;
  const id = useId();
  // A finished lane's view is its conversation, read only, which names the view's tab below `xl`.
  const ended = finished(lane);
  const viewTitle = ended ? m.details.lane.conversation.title : m.details.lane.terminal;
  const [narrowTab, setNarrowTab] = useState<LaneTab>("terminal");
  const terminalPanel = `${id}-terminal`;
  const workflowPanel = `${id}-workflow`;
  const taskPanel = `${id}-task`;
  // The tab shown: below `xl` one of the three, the Workflow tab only while there is a workflow to show in it; on a
  // wide window the column's.
  const tab: LaneTab = narrow
    ? narrowTab === "workflow" && workflow === null
      ? "terminal"
      : narrowTab
    : (side ?? "task");
  const terminalShown = !narrow || tab === "terminal";
  const columnShown = narrow ? tab !== "terminal" : side !== null;
  const workflowShown = columnShown && tab === "workflow";
  // The column's panels are tabs below `xl`, and on a wide window while the column holds a Workflow tab.
  const tabbed = narrow || workflow !== null;
  return (
    <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
      {narrow && (
        <TabList
          role="tablist"
          size="sm"
          className="shrink-0 px-4 max-md:[&_[role=tab]]:min-h-11"
          hasDivider
          value={tab}
          onChange={(value) => setNarrowTab(value === "workflow" || value === "task" ? value : "terminal")}
        >
          <Tab value="terminal" label={viewTitle} panelId={terminalPanel} />
          {workflow !== null && <Tab value="workflow" label={workflow.title} panelId={workflowPanel} />}
          <Tab value="task" label={m.details.lane.taskTab} panelId={taskPanel} />
        </TabList>
      )}
      {/* A column that does not scroll: the lane fills it and its terminal takes the room left, or a finished lane's
          conversation does. With nothing beside it, the floating chat buttons are, so it ends above them. Behind the
          Workflow tab the lane stays mounted, hidden, so that its terminal's watch and any control of it go on;
          behind the Task tab it closes. */}
      <div
        id={terminalPanel}
        role={narrow ? "tabpanel" : undefined}
        aria-label={narrow ? viewTitle : undefined}
        hidden={!terminalShown}
        className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-4", !columnShown && "pb-18")}
      >
        {(!narrow || tab !== "task") &&
          (ended ? (
            <LoneLane key={lane.key} laneKey={lane.key} />
          ) : (
            <LaneView key={lane.key} laneKey={lane.key} snapshot={snapshot} error={error} workflowElsewhere />
          ))}
      </div>
      {/* Beside the lane on a wide window; below `xl` the room of the Workflow and Task tabs. */}
      <div
        role={narrow ? undefined : "complementary"}
        aria-label={narrow ? undefined : m.details.sheet.title}
        hidden={!columnShown}
        className="flex min-h-0 flex-1 flex-col bg-card xl:w-[min(25rem,40vw)] xl:flex-none xl:border-l"
      >
        {!narrow && (
          // As tall with tabs as with the heading alone, so that the column's body does not move as a workflow comes.
          <div className="box-content flex h-11 shrink-0 items-center justify-between gap-2 border-b px-4">
            {workflow === null ? (
              <h4 className="text-xs font-medium text-muted-foreground">{m.details.sheet.title}</h4>
            ) : (
              <TabList
                role="tablist"
                size="sm"
                className="min-w-0 [&_[role=tab]]:min-h-11"
                value={tab}
                onChange={(value) => onSide(value === "workflow" ? "workflow" : "task")}
              >
                <Tab value="task" label={m.details.lane.taskTab} panelId={taskPanel} />
                <Tab value="workflow" label={workflow.title} panelId={workflowPanel} />
              </TabList>
            )}
            <IconButton
              size="sm"
              variant="ghost"
              label={t.hideDetails}
              tooltip={t.hideDetails}
              icon={<PanelRightClose />}
              onClick={() => onSide(null)}
            />
          </div>
        )}
        {/* Mounted whichever tab shows, and whether or not the lane has a workflow, so that an edit in progress
            survives a look at the lane or its workflow. */}
        <div
          id={taskPanel}
          role={tabbed ? "tabpanel" : undefined}
          aria-label={tabbed ? m.details.lane.taskTab : undefined}
          hidden={tab !== "task"}
          className="flex min-h-0 flex-1 flex-col"
        >
          {/* The bottom padding lets the end scroll clear of the chat button floating over this corner. */}
          <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-14">
            <ErrorBoundary label="the task details" resetKey={lane.key} as="li" className="m-4">
              {task !== undefined ? (
                <TaskRow
                  key={task.id}
                  task={task}
                  tasks={tasks}
                  context={context}
                  showWorkspace
                  detailed
                  navigation={onOpenTask && { open: onOpenTask, canOpen: (other) => context.byId.has(other) }}
                />
              ) : (
                <li className="p-4 text-sm text-muted-foreground">{lane.task === null ? t.noTask : m.tasks.loadingDetails}</li>
              )}
            </ErrorBoundary>
          </ul>
        </div>
        {workflow !== null && (
          // The graph fills the tab's room, which ends above the chat buttons floating over this corner. It is drawn
          // only while it shows, as a graph laid out with no room would have to fit itself to its room again.
          <div
            id={workflowPanel}
            role="tabpanel"
            aria-label={workflow.title}
            hidden={!workflowShown}
            className="flex min-h-0 flex-1 flex-col p-4 pb-18"
          >
            {workflowShown && <LaneWorkflow dag={workflow.dag} fill />}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The Agents page, shown while Dori is connected, which switches between its lanes as tabs switch panels. On the left
 * who is working on what: under one heading a card per open lane, the most urgent first, and under another the lanes
 * that finished lately, each section there with its empty state while it has none. On the right the lane picked from
 * them (`laneKey`, `onSelectLane`) beside its task's details and its workflow (`ShownLane`): an open one live, a
 * finished one read only. While `laneKey` names no lane listed, a wide window shows the first open lane, kept while it
 * stays open so that the list re-sorting as lanes report never swaps it, else the first finished one. On a phone the
 * list and the lane take turns: the lane while `laneKey` names one, with a way back to the list. The page follows the
 * Dori status with `watch` while a lane can show, as its screen needs, and without it for a phone's bare list.
 *
 * From `xl` up the lane shown spans the room beside the app's navigation. While any lane is open, which that
 * navigation lists too, the list is hidden until the button at the start of the lane's top row shows it; while none
 * is, the list shows beside the lane as ever, with the empty board's state. The column beside the lane, open or
 * finished, stays closed until a toggle at the end of that row opens it on its Task tab or its Workflow tab, the
 * latter only while the lane has a workflow: the one the status reports, else for a finished lane the one the
 * supervisor saved on its task as it closed (`useSavedLaneDag`). Pressing the toggle of the tab shown closes it
 * again, as the column's own hide button does. This browser keeps both choices, across lanes and visits. Below `xl`
 * there are no such toggles: between `md` and `xl` the list stays beside the lane, whose room takes turns between its
 * tabs instead (`ShownLane`).
 */
export function AgentStatus({
  laneKey,
  onSelectLane,
  selectedTask,
  onSelectTask,
  onOpenTask,
  onOpenChat,
  onShowTimeline,
}: {
  /** The lane the address names, shown beside the list (on a phone in its place); `null` for none. */
  laneKey: string | null;
  /** Shows lane `key` beside the list, or with `null` the list alone again on a phone. */
  onSelectLane: (key: string | null) => void;
  /** The task whose details are open, owned by the caller so the address keeps it. */
  selectedTask: TaskId | null;
  onSelectTask: (id: TaskId | null) => void;
  /** Opens another task, as a related task in the lane's task details asks; without it they open none. */
  onOpenTask?: (id: TaskId) => void;
  onOpenChat: () => void;
  onShowTimeline: () => void;
}) {
  const { m } = useI18n();
  const t = m.app.agents;
  const narrow = useNarrow();
  const laneNarrow = useNarrow(belowXl);
  const laneTitleId = useId();
  // The tab the column beside the lane shows on a wide window, `null` while it is closed, kept as another lane
  // shows; and whether that window shows the list beside the lane while lanes are open.
  const [side, setSide] = useState(storedSide);
  const [listShown, setListShown] = useState(storedListShown);
  // The open lane a wide window shows while the address names no lane listed.
  const [picked, setPicked] = useState<string | null>(null);
  const doriConnected = useDoriConnected();
  // A wide window shows a lane beside the list whenever one is listed, a phone only while the address names one.
  const { snapshot, error } = useSupervisorStatus(doriConnected !== false, { watch: !narrow || laneKey !== null });
  const threads = useChatThreads({});
  const workspaces = useWorkspaces();
  const lanes = snapshot === null ? null : agentLanes(snapshot, threads.data ?? []);
  const listed = lanes === null ? [] : [...lanes.open.map(({ lane }) => lane), ...lanes.finished];
  // A lane's task, or the one a link opens, may be older than the loaded pages.
  const tasks = useTasks([selectedTask, ...listed.map((lane) => lane.task as TaskId | null)]);
  const context = taskContext(tasks.data, workspaces.data, m);
  const selected = selectedTask === null ? undefined : context.byId.get(selectedTask);
  const now = useNow();
  const named = listed.find((lane) => lane.key === laneKey);
  const shown = named ?? lanes?.open.find(({ lane }) => lane.key === picked)?.lane ?? listed[0];
  const pick = named === undefined ? shown?.key : undefined;
  useEffect(() => {
    if (pick !== undefined) setPicked(pick);
  }, [pick]);
  const laneShows = shown !== undefined && (!narrow || laneKey !== null);
  // The lane's workflow as the status reports it, else a finished lane's as the supervisor saved it on the lane's task
  // as the lane closed, when the task's newest saved workflow is this lane's; and the name of its tab: Subagents
  // while the lane ran no workflow run.
  const reported = laneShows ? laneWorkflow(shown) : null;
  const saved = useSavedLaneDag(
    laneShows && reported === null && finished(shown) ? (shown.task as TaskId | null) : null,
  );
  const dag = reported ?? (laneShows && saved?.laneKey === shown.key ? saved.dag : null);
  const workflow: WorkflowTab | null =
    dag === null ? null : { dag, title: dag.runs.length > 0 ? m.details.lane.dag.title : m.details.lane.subagents.title };
  // The column shows its Task tab in the Workflow tab's place while the lane has no workflow.
  const sideTab = side === "workflow" && workflow === null ? "task" : side;
  const showSide = (next: SideTab | null) => {
    storeSide(next);
    setSide(next);
  };
  const taskOf = (lane: SupervisorLane) => (lane.task === null ? undefined : context.byId.get(lane.task as TaskId));
  const card = (lane: SupervisorLane, standing: LaneStanding | null) => {
    const task = taskOf(lane);
    return (
      <LaneCard
        key={lane.key}
        lane={lane}
        standing={standing}
        task={task}
        workspace={task === undefined ? null : context.workspaceName(task.workspaceId)}
        machine={snapshot?.machines?.find((machine) => machine.label === lane.machine)}
        now={now}
        muted={standing === null}
        selected={laneShows && lane.key === shown.key}
        onSelect={() => onSelectLane(lane.key)}
      />
    );
  };
  const viewTimeline = <Button variant="ghost" className="max-md:min-h-11" label={t.viewTimeline} icon={<ChartGantt />} onClick={onShowTimeline} />;
  const empty = lanes !== null && lanes.open.length === 0;
  // From `xl` up the list gives the lane shown its room while any lane is open, as the app's navigation lists those
  // lanes too, unless it was shown; while none is, it stays, holding the empty board's state.
  const listFolds = laneShows && !laneNarrow && !empty;
  const toggleList = () => {
    storeListShown(!listShown);
    setListShown(!listShown);
  };

  return (
    <section aria-labelledby="agent-status-title" className="flex min-h-0 flex-1">
      {/* The list scrolls by itself, beside the lane; on a phone it gives way to the lane shown, and from `xl` up too
          while it folds (`listFolds`) and was not shown. */}
      <div
        hidden={(narrow && laneShows) || (listFolds && !listShown)}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-4 pb-20 md:w-80 md:flex-none md:border-r md:px-8 md:pt-6"
      >
        <h2 id="agent-status-title" className="text-xl font-semibold tracking-tight">
          {t.title}
        </h2>
        {error !== null && (
          <p role="alert" className="text-sm text-destructive break-words-keep">
            {breakAtHyphens(t.streamFailed(error))}
          </p>
        )}
        {snapshot !== null && now - snapshot.at > STALE_AFTER_MS && (
          <p role="status" className="text-sm text-destructive break-words-keep md:hidden">
            {m.app.machines.stale}
          </p>
        )}
        {lanes === null ? (
          error === null && (
            <p role="status" className="text-sm text-muted-foreground">
              {t.checking}
            </p>
          )
        ) : (
          <>
            <section aria-labelledby="agent-status-running" className="flex flex-col gap-2">
              <h3 id="agent-status-running" className="text-sm font-medium text-muted-foreground">
                {t.list}
              </h3>
              {empty ? (
                <EmptyState
                  icon={<MessageCircle />}
                  title={t.emptyTitle}
                  hint={t.emptyHint}
                  action={
                    <div className="flex flex-wrap justify-center gap-2">
                      <Button variant="primary" className="max-md:min-h-11" label={t.giveWork} icon={<MessageCircle />} onClick={onOpenChat} />
                      {viewTimeline}
                    </div>
                  }
                />
              ) : (
                <ul aria-labelledby="agent-status-running" className="flex flex-col divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
                  {lanes.open.map(({ lane, standing }) => card(lane, standing))}
                </ul>
              )}
            </section>
            <section aria-labelledby="agent-status-finished" className="flex flex-col gap-2">
              <h3 id="agent-status-finished" className="text-sm font-medium text-muted-foreground">
                {t.recentlyFinished}
              </h3>
              {lanes.finished.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t.noRecent}</p>
              ) : (
                <ul aria-labelledby="agent-status-finished" className="flex flex-col divide-y overflow-hidden rounded-xl border bg-card">
                  {lanes.finished.map((lane) => card(lane, null))}
                </ul>
              )}
            </section>
          </>
        )}
        {!empty && <div className="flex justify-center">{viewTimeline}</div>}
      </div>
      {laneShows ? (
        <section aria-labelledby={laneTitleId} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* One line, as tall on a wide window with its small buttons as with the title alone, so that the lane below
              keeps its place. */}
          <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2 xl:py-1.5">
            {narrow && (
              <Button
                size="sm"
                variant="ghost"
                className="min-h-11 shrink-0"
                label={t.title}
                icon={<ArrowLeft />}
                onClick={() => onSelectLane(null)}
              />
            )}
            {listFolds && (
              <IconButton
                size="sm"
                variant="ghost"
                label={listShown ? m.app.work.hideList : m.app.work.showList}
                tooltip={listShown ? m.app.work.hideList : m.app.work.showList}
                icon={listShown ? <PanelLeftClose /> : <PanelLeftOpen />}
                onClick={toggleList}
              />
            )}
            <h3 id={laneTitleId} className="min-w-0 flex-1 truncate text-sm font-semibold">
              {laneTitle(shown, taskOf(shown))}
            </h3>
            {!laneNarrow && (
              <ToggleButtonGroup
                label={m.details.sheet.title}
                type="single"
                size="sm"
                value={sideTab}
                // Pressing the toggle of the tab shown closes the column.
                onChange={(next) => showSide(next === "task" || next === "workflow" ? next : null)}
              >
                <ToggleButton value="task" label={m.details.lane.taskTab} />
                {workflow !== null && <ToggleButton value="workflow" label={workflow.title} />}
              </ToggleButtonGroup>
            )}
          </div>
          <ShownLane
            lane={shown}
            task={taskOf(shown)}
            tasks={tasks.data ?? []}
            context={context}
            snapshot={snapshot}
            error={error}
            narrow={laneNarrow}
            workflow={workflow}
            side={sideTab}
            onSide={showSide}
            onOpenTask={onOpenTask}
          />
        </section>
      ) : (
        !narrow &&
        lanes !== null && (
          <div className="flex min-w-0 flex-1 items-center justify-center p-8">
            <EmptyState bordered={false} icon={<SquareTerminal />} title={t.noLane} hint={t.noLaneHint} />
          </div>
        )
      )}
      {selected !== undefined && <TaskDetails task={selected} tasks={tasks.data ?? []} context={context} onSelect={onSelectTask} />}
    </section>
  );
}
