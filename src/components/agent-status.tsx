import { useEffect, useId, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { ArrowLeft, ChartGantt, MessageCircle, PanelRightClose, PanelRightOpen, SquareTerminal } from "lucide-react";
import { Button, IconButton } from "@/components/button";
import { DecisionFlag, decisionFill } from "@/components/chat/place-list";
import { useDoriConnected } from "@/components/dori-config-panel";
import { ErrorBoundary } from "@/components/error-boundary";
import { laneStatus, LaneStatusBadge, LaneView, LoneLane } from "@/components/lane-view";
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
import type { SupervisorLane, SupervisorMachine, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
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
 * other standing keeps its latest report's line and time, which say what the owner must know, and a finished one says
 * how and when it ended. The card of the lane shown beside the list is marked (`selected`).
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
          <span className={cn("line-clamp-2 min-w-0 font-medium break-words-keep", muted && "text-foreground/80")}>{title}</span>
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
        <span className="line-clamp-2 text-sm text-muted-foreground break-words-keep">{line ?? t.noReport}</span>
      </button>
    </li>
  );
}

/**
 * An open lane beside the list: its live terminal (`LaneView`) growing into the room left, and its task's details
 * beside it unless they are hidden. Below `xl` (`narrow`) a Terminal tab and a Task tab take turns in the lane's room:
 * the task stays mounted behind the Terminal tab, so an edit in progress survives a look at the terminal, while the
 * terminal's watch closes behind the Task tab.
 */
function OpenLane({
  lane,
  task,
  tasks,
  context,
  snapshot,
  error,
  narrow,
  detailsHidden,
  onHideDetails,
  onOpenTask,
}: {
  lane: SupervisorLane;
  task: Task | undefined;
  tasks: Task[];
  context: TaskContext;
  snapshot: SupervisorStatusSnapshot | null;
  error: string | null;
  narrow: boolean;
  /** Whether the details were hidden from beside the terminal, which matters only on a wide window. */
  detailsHidden: boolean;
  onHideDetails: () => void;
  /** Opens another task, as a related task in the details asks; without it the details open none. */
  onOpenTask?: (id: TaskId) => void;
}) {
  const m = useMessages();
  const t = m.app.work;
  const id = useId();
  const [taskTab, setTaskTab] = useState(false);
  const terminalPanel = `${id}-terminal`;
  const taskPanel = `${id}-task`;
  const terminalShown = !narrow || !taskTab;
  const detailsShown = narrow ? taskTab : !detailsHidden;
  return (
    <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
      {narrow && (
        <TabList
          role="tablist"
          size="sm"
          className="shrink-0 px-4 max-md:[&_[role=tab]]:min-h-11"
          hasDivider
          value={taskTab ? "task" : "terminal"}
          onChange={(value) => setTaskTab(value === "task")}
        >
          <Tab value="terminal" label={m.details.lane.terminal} panelId={terminalPanel} />
          <Tab value="task" label={m.details.lane.taskTab} panelId={taskPanel} />
        </TabList>
      )}
      {/* A column that does not scroll: the lane fills it and its terminal takes the room left. With nothing beside
          it, the floating chat buttons are, so it ends above them. */}
      <div
        id={terminalPanel}
        role={narrow ? "tabpanel" : undefined}
        aria-label={narrow ? m.details.lane.terminal : undefined}
        hidden={!terminalShown}
        className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-4", !detailsShown && "pb-18")}
      >
        {terminalShown && <LaneView key={lane.key} laneKey={lane.key} snapshot={snapshot} error={error} />}
      </div>
      <div
        id={taskPanel}
        role={narrow ? "tabpanel" : "complementary"}
        aria-label={narrow ? m.details.lane.taskTab : m.details.sheet.title}
        hidden={!detailsShown}
        className="flex min-h-0 flex-1 flex-col bg-card xl:w-[min(25rem,40vw)] xl:flex-none xl:border-l"
      >
        {!narrow && (
          <div className="flex shrink-0 items-center justify-between border-b px-4 py-2">
            <h4 className="text-xs font-medium text-muted-foreground">{m.details.sheet.title}</h4>
            <IconButton
              size="sm"
              variant="ghost"
              label={t.hideDetails}
              tooltip={t.hideDetails}
              icon={<PanelRightClose />}
              onClick={onHideDetails}
            />
          </div>
        )}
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
    </div>
  );
}

/**
 * The Agents page, shown while Dori is connected, which switches between its lanes as tabs switch panels. On the left
 * who is working on what: under one heading a card per open lane, the most urgent first, and under another the lanes
 * that finished lately, each section there with its empty state while it has none. On the right the lane picked from
 * them (`laneKey`, `onSelectLane`): an open one live beside its task (`OpenLane`), a finished one read only. While
 * `laneKey` names no lane listed, a wide window shows the first open lane, kept while it stays open so that the list
 * re-sorting as lanes report never swaps it, else the first finished one. On a phone the list and the lane take turns:
 * the lane while `laneKey` names one, with a way back to the list. The page follows the Dori status with `watch` while
 * a lane can show, as its screen needs, and without it for a phone's bare list.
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
  /** Opens another task, as a related task in an open lane's task details asks; without it they open none. */
  onOpenTask?: (id: TaskId) => void;
  onOpenChat: () => void;
  onShowTimeline: () => void;
}) {
  const { m } = useI18n();
  const t = m.app.agents;
  const narrow = useNarrow();
  const laneNarrow = useNarrow(belowXl);
  const laneTitleId = useId();
  // Hidden from beside an open lane's terminal, the task details stay hidden as another lane shows.
  const [detailsHidden, setDetailsHidden] = useState(false);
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

  return (
    <section aria-labelledby="agent-status-title" className="flex min-h-0 flex-1">
      {/* The list scrolls by itself, beside the lane; on a phone it gives way to the lane shown. */}
      <div
        hidden={narrow && laneShows}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-4 pb-20 md:w-80 md:flex-none md:border-r md:px-8 md:pt-6"
      >
        <h2 id="agent-status-title" className="text-xl font-semibold tracking-tight">
          {t.title}
        </h2>
        {error !== null && (
          <p role="alert" className="text-sm text-destructive break-words-keep">
            {t.streamFailed(error)}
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
          <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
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
            <h3 id={laneTitleId} className="min-w-0 flex-1 truncate text-sm font-semibold">
              {laneTitle(shown, taskOf(shown))}
            </h3>
            {!laneNarrow && detailsHidden && !finished(shown) && (
              <IconButton
                size="sm"
                variant="ghost"
                label={m.app.work.showDetails}
                tooltip={m.app.work.showDetails}
                icon={<PanelRightOpen />}
                onClick={() => setDetailsHidden(false)}
              />
            )}
          </div>
          {finished(shown) ? (
            // Read only, as it ended. On a wide window the floating chat buttons sit over its end, so it ends above
            // them; on a phone they give way to it (`lane-panel-shown` in `src/index.css`).
            <ul className="flex min-h-0 flex-1 flex-col md:pb-14">
              <LoneLane key={shown.key} laneKey={shown.key} />
            </ul>
          ) : (
            <OpenLane
              lane={shown}
              task={taskOf(shown)}
              tasks={tasks.data ?? []}
              context={context}
              snapshot={snapshot}
              error={error}
              narrow={laneNarrow}
              detailsHidden={detailsHidden}
              onHideDetails={() => setDetailsHidden(true)}
              onOpenTask={onOpenTask}
            />
          )}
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
