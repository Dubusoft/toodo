import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { ArrowLeft, ChartGantt, ChevronDown, MessageCircle } from "lucide-react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { DecisionFlag, decisionFill } from "@/components/chat/place-list";
import { OpenLaneButton, OpenLaneNote } from "@/components/open-lane";
import { useDoriConnected } from "@/components/dori-config-panel";
import { ErrorBoundary } from "@/components/error-boundary";
import { laneRuns, laneStatus, LaneStatusBadge, laneWaits } from "@/components/lane-status";
import { LaneView, laneWorkflow, LoneLane } from "@/components/lane-view";
import { MachineStateIcon, useMachineName } from "@/components/machine-state";
import { activityLine, laneLine, openLaneLine } from "@/components/machine-tree";
import { STALE_AFTER_MS, useNow } from "@/components/supervisor-status-panel";
import { DetailField, EmptyState, LinkedTask, StatusBadge, toneBadges, type TaskContext } from "@/components/task-common";
import { TaskDetails, taskContext } from "@/components/task-list";
import { LaneStarting, useSavedLaneDag } from "@/components/task-with-lane";
import { TaskRow } from "@/components/task-row";
import type { ChatThread, Task, TaskId, WorkspaceId } from "@/lib/bindings";
import { useI18n, useMessages } from "@/lib/i18n";
import { laneScreenRequest, settleLaneScreenRequest } from "@/lib/lane-screen";
import { useChatThreads, useRelatedIds, useTasks, useWorkspaces } from "@/lib/queries";
import type {
  SupervisorLane,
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
 * - `waiting`: its work is done, and it stays open for the owner's next message (see `laneWaits`).
 */
export type LaneStanding = "answer" | "blocked" | "claimed" | "working" | "waiting";

const standingRank: Record<LaneStanding, number> = { answer: 0, blocked: 1, claimed: 2, working: 3, waiting: 4 };

export type StandingLane = { lane: SupervisorLane; standing: LaneStanding };

function finished(lane: SupervisorLane): boolean {
  const status = laneStatus(lane);
  return status === "verified-done" || status === "closed";
}

function standingOf(lane: SupervisorLane, awaiting: (lane: SupervisorLane) => boolean): LaneStanding {
  const status = laneStatus(lane);
  if (awaiting(lane)) return "answer";
  if (laneWaits(lane)) return "waiting";
  if (status === "paused" || status === "not-done" || (status === "working" && !laneRuns(lane)) || lane.report?.kind === "blocked") return "blocked";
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
const finalStages: ReadonlySet<string> = new Set(["merged", "report", "review-failed", "not-adopted"]);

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

/** The task that names a lane: the one it works on, else the first its work was recorded on once it closed. */
function namingTask(lane: SupervisorLane): TaskId | null {
  return (lane.task ?? lane.recordedTasks?.[0] ?? null) as TaskId | null;
}

/**
 * What names a lane: its task's number and title (see `namingTask`), the number alone while the task loads, that the
 * owner opened it when it works in a workspace without a task, else the lane's key.
 */
function laneTitle(lane: SupervisorLane, task: Task | undefined, m: Messages): string {
  if (task !== undefined) return `#${task.id} ${task.title}`;
  const id = namingTask(lane);
  return id !== null ? `#${id}` : lane.workspace !== undefined ? m.app.openLane.lane : lane.key;
}

/**
 * One lane's card: its title with its chip and the time of its line right after it, where the eye reads the title (on
 * the next line when the title leaves them no room, so they never squeeze it), then its workspace and machine, then its
 * line. A lane that simply works says what it is doing (`activityLine`) and when it was seen doing it; a lane in any
 * other standing keeps its latest report's line and time, which say what the owner must know, unless that report only
 * says it is working (`openLaneLine`), and a finished one says how and when it ended.
 */
function LaneCard({
  lane,
  standing,
  task,
  workspace,
  machine,
  now,
  muted = false,
  onSelect,
}: {
  lane: SupervisorLane;
  standing: LaneStanding | null;
  task: Task | undefined;
  workspace: string | null;
  machine: SupervisorMachine | undefined;
  now: number;
  muted?: boolean;
  onSelect: () => void;
}) {
  const { locale, m } = useI18n();
  const t = m.app.agents;
  const machineName = useMachineName();
  const title = laneTitle(lane, task, m);
  const activity = standing === "working" ? lane.activity : undefined;
  const line =
    activity !== undefined
      ? activityLine(activity, m)
      : standing === null
        ? finishedLine(lane, m)
        : openLaneLine(lane, standing === "answer", m, locale);
  // A lane opened in a workspace without a task sends no reports: when it was opened tells it from the others there.
  const openedAt = lane.workspace === undefined ? -Infinity : now - lane.ageMin * 60_000;
  const at =
    activity !== undefined ? activity.at : standing === null ? finishedAt(lane) : (lane.report?.at ?? openedAt);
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
    ) : standing === "blocked" && laneRuns(lane) ? (
      <Badge data-lane-standing="blocked" variant={toneBadges.danger} label={t.blocked} />
    ) : (
      <LaneStatusBadge lane={lane} />
    );
  return (
    <li data-lane={lane.key}>
      <button
        type="button"
        onClick={onSelect}
        className="flex w-full min-w-0 cursor-pointer flex-col gap-1 px-4 py-3 text-left hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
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
        <span className="line-clamp-2 text-sm text-muted-foreground break-words-keep">{breakAtHyphens(line ?? (lane.workspace === undefined ? t.noReport : m.app.openLane.quiet))}</span>
      </button>
    </li>
  );
}

/**
 * Where the list was scrolled when a card opened a lane, kept outside the page so that the list shows where it was
 * when it shows again: after the lane screen's back button, and after the browser's back button remounts the page.
 */
let listScrollTop = 0;

/**
 * The lane screen, which shows lane `laneKey` in the list's place: a top row with a way back to the list (`onBack`)
 * and the lane's task in one line, and under it the lane's work, which takes the rest of the screen. The task's line is
 * its status, number, and title, cut to the line, and a button that unfolds the task's full details (`TaskRow`) under
 * it in a room of at most half the screen, which scrolls, and folds them again; they start folded for each lane and
 * stay mounted, hidden, while folded, so that an edit in progress survives folding them. A lane with no task is headed
 * by its key, or by its workspace when the owner opened it there, which unfolds nothing.
 *
 * The lane's work is its conversation and its workflow, which its view lays out (side by side, stacked, or one at a
 * time on a narrow window): an open lane live (`LaneView`), a finished one read only (`LoneLane`) with the workflow
 * the status reports, else the one the supervisor saved on its task as it closed (`useSavedLaneDag`). The lane is
 * looked up among all the status lists, recent or not; one it does not hold at all shows as a closed lane, read only,
 * headed by the task a request to show it named (`laneScreenRequest`), else by its key. A request that a Start from
 * this app made (`start`) shows the lane starting (`LaneStarting`) until the status lists it working, then shows it
 * taking control of its terminal, once, and is settled; one whose lane the status lists finished before it worked is
 * settled too, and the lane shows as finished. A lane just opened in a workspace without a task shows its conversation
 * at once instead, ready to type in, as its agent waits already. The view and the task's thread, when the page has it,
 * show the decision cards of that thread. Callers key it by lane.
 */
function LaneScreen({
  laneKey,
  listed,
  snapshot,
  error,
  tasks,
  context,
  threads,
  onBack,
  onSelectTask,
  onOpenTask,
}: {
  laneKey: string;
  /** The lanes the list shows, which hold the archived ones the status does not list among its lanes. */
  listed: readonly SupervisorLane[];
  snapshot: SupervisorStatusSnapshot | null;
  error: string | null;
  tasks: Task[];
  context: TaskContext;
  threads: readonly ChatThread[];
  onBack: () => void;
  /** Shows the details of another task the lane was recorded on over the lane. */
  onSelectTask: (id: TaskId) => void;
  /** Opens another task, as a related task in the details asks; without it the details open none. */
  onOpenTask?: (id: TaskId) => void;
}) {
  const m = useMessages();
  const t = m.app.agents;
  const titleId = useId();
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const lane = listed.find(({ key }) => key === laneKey) ?? snapshot?.lanes.find(({ key }) => key === laneKey);
  const request = laneScreenRequest(laneKey);
  const status = lane === undefined ? undefined : laneStatus(lane);
  const ended = lane !== undefined && finished(lane);
  const start = request?.start === true;
  // A Start's lane says it is starting until the status lists it working, or finished before it ever worked.
  const starting = start && snapshot !== null && status !== "working" && !ended;
  const justOpened = start && request.workspace !== undefined;
  const takeControl = start && !justOpened && status === "working";
  const workspace = (lane?.workspace as WorkspaceId | undefined) ?? request?.workspace;
  const settled = start && (status === "working" || ended);
  useEffect(() => {
    if (settled) settleLaneScreenRequest(laneKey);
  }, [settled, laneKey]);
  // The task whose thread and saved workflow the lane's view shows: the one it works on, or was opened from.
  const linkedId = (lane?.task as TaskId | null | undefined) ?? request?.task ?? null;
  // The task that heads it, the same whichever of its recorded tasks it was opened from.
  const taskId = (lane === undefined ? null : namingTask(lane)) ?? linkedId;
  const others = ((lane?.recordedTasks ?? []) as readonly TaskId[]).filter((id) => id !== taskId);
  const task = taskId === null ? undefined : context.byId.get(taskId);
  // Its prerequisites, which decide whether a planned or paused task shows as ready.
  const byId = new Map(useTasks(task?.dependsOn ?? []).data?.map((shown) => [shown.id, shown]));
  const thread = linkedId === null ? undefined : threads.find((candidate) => candidate.taskId === linkedId);
  // A closed lane's workflow as the status reports it, else as the supervisor saved it on the lane's task as the lane
  // closed, when the task's newest saved workflow is this lane's.
  const closed = snapshot !== null && !starting && (lane === undefined || ended);
  const reported = lane === undefined ? null : laneWorkflow(lane);
  const saved = useSavedLaneDag(closed && reported === null ? linkedId : null);
  const dag = reported ?? (saved?.laneKey === laneKey ? saved.dag : null);
  const badge =
    task !== undefined ? (
      <StatusBadge task={task} byId={byId} />
    ) : (
      // The status lists a lane as paused until its start is confirmed, which the owner who just opened it knows.
      lane !== undefined && !(starting && justOpened) && <LaneStatusBadge lane={lane} className="shrink-0" />
    );
  return (
    <section aria-labelledby={titleId} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-4 py-1">
        <Button size="sm" variant="ghost" className="min-h-11 shrink-0" label={t.title} icon={<ArrowLeft />} onClick={onBack} />
        <h3 id={titleId} className="flex min-w-0 flex-1 text-sm font-semibold">
          {taskId === null ? (
            <span className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-2">
              {badge}
              <span className="min-w-0 truncate">
                {workspace === undefined ? laneKey : `${m.app.openLane.lane} · ${context.workspaceName(workspace)}`}
              </span>
            </span>
          ) : (
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={panelId}
              onClick={() => setExpanded(!expanded)}
              className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 text-left hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-primary"
            >
              {badge}
              <span className="min-w-0 flex-1 truncate">
                <span className="font-normal text-muted-foreground">#{taskId}</span> {task?.title}
              </span>
              {others.length > 0 && (
                <span className="shrink-0 text-xs font-normal text-muted-foreground">{t.moreRecorded(others.length)}</span>
              )}
              <ChevronDown aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", expanded && "rotate-180")} />
            </button>
          )}
        </h3>
      </div>
      {taskId !== null && (
        <div
          id={panelId}
          role="region"
          aria-label={m.details.sheet.title}
          hidden={!expanded}
          className="max-h-[50dvh] shrink-0 overflow-y-auto overscroll-contain border-b bg-card"
        >
          {task !== undefined && others.length > 0 && (
            <div className="border-b px-4 py-3">
              <DetailField label={t.alsoRecorded}>
                <ul aria-label={t.alsoRecorded} className="flex flex-wrap items-center gap-1 max-md:gap-2">
                  {others.map((id) => (
                    <LinkedTask
                      key={id}
                      id={id}
                      of={task.workspaceId}
                      context={context}
                      navigation={{ open: onSelectTask, canOpen: (other) => context.byId.has(other) }}
                      openLabel={m.tasks.openLinkedTask}
                    />
                  ))}
                </ul>
              </DetailField>
            </div>
          )}
          <ul>
            <ErrorBoundary label="the task details" resetKey={laneKey} as="li" className="m-4">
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
                <li className="p-4 text-sm text-muted-foreground">{m.tasks.loadingDetails}</li>
              )}
            </ErrorBoundary>
          </ul>
        </div>
      )}
      {/* A column that does not scroll: the lane's view fills it. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-4">
        {snapshot === null ? (
          error !== null ? (
            <p role="alert" className="text-sm text-destructive break-words-keep">
              {breakAtHyphens(t.streamFailed(error))}
            </p>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {t.checking}
            </p>
          )
        ) : starting && !justOpened ? (
          <LaneStarting laneKey={laneKey} />
        ) : starting || (lane !== undefined && !ended) ? (
          <LaneView
            laneKey={laneKey}
            snapshot={starting ? null : snapshot}
            error={error}
            takeControl={takeControl}
            justOpened={justOpened}
            thread={thread}
          />
        ) : (
          <LoneLane laneKey={laneKey} dag={dag} thread={thread} direct={workspace !== undefined} />
        )}
      </div>
    </section>
  );
}

/**
 * The Agents page, shown while Dori is connected, which shows its list and one lane by turns, at every window width.
 * Its first screen is the list of who is working on what: under one heading a card per open lane, the most urgent
 * first, and under another the lanes that finished lately, each section there with its empty state while it has none.
 * A card opens its lane (`onSelectLane`), and while the address names one (`laneKey`) the lane screen shows in the
 * list's place (`LaneScreen`): the lane's conversation and workflow, under its task in one line that unfolds the
 * task's details, with a button back to the list, which shows again scrolled where it was. The page follows the Dori
 * status with `watch` while the lane screen shows, as its screen needs, and without it for the bare list.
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
  /** The lane the address names, shown in the list's place; `null` for the list. */
  laneKey: string | null;
  /** Shows lane `key` in the list's place, or with `null` the list again. */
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
  const listRef = useRef<HTMLDivElement>(null);
  const doriConnected = useDoriConnected();
  const { snapshot, error } = useSupervisorStatus(doriConnected !== false, { watch: laneKey !== null });
  const threads = useChatThreads({});
  const workspaces = useWorkspaces();
  const lanes = snapshot === null ? null : agentLanes(snapshot, threads.data ?? []);
  const listed = lanes === null ? [] : [...lanes.open.map(({ lane }) => lane), ...lanes.finished];
  // A lane's task, or the one a link or a request to show a lane opens, may be older than the loaded pages.
  const requested = laneKey === null ? null : (laneScreenRequest(laneKey)?.task ?? null);
  const openedLane = listed.find((lane) => lane.key === laneKey);
  // The task whose details show, on its own or in the lane's view.
  const detailed = laneKey === null ? selectedTask : ((openedLane === undefined ? null : namingTask(openedLane)) ?? requested);
  const related = useRelatedIds(detailed);
  const tasks = useTasks([
    selectedTask,
    requested,
    ...related,
    ...listed.flatMap((lane) => [lane.task, ...(lane.recordedTasks ?? [])] as (TaskId | null)[]),
  ]);
  const context = taskContext(tasks.data, workspaces.data, m);
  const selected = selectedTask === null ? undefined : context.byId.get(selectedTask);
  const now = useNow();
  const listShows = laneKey === null;
  const listLoaded = lanes !== null;
  // The list shows scrolled where it was when a card opened a lane, once its lanes are there to scroll through.
  useLayoutEffect(() => {
    if (listShows && listRef.current !== null) listRef.current.scrollTop = listScrollTop;
  }, [listShows, listLoaded]);
  const card = (lane: SupervisorLane, standing: LaneStanding | null) => {
    const named = namingTask(lane);
    const task = named === null ? undefined : context.byId.get(named);
    return (
      <LaneCard
        key={lane.key}
        lane={lane}
        standing={standing}
        task={task}
        workspace={
          task !== undefined
            ? context.workspaceName(task.workspaceId)
            : lane.workspace !== undefined
              ? context.workspaceName(lane.workspace as WorkspaceId)
              : null
        }
        machine={snapshot?.machines?.find((machine) => machine.label === lane.machine)}
        now={now}
        muted={standing === null}
        onSelect={() => {
          listScrollTop = listRef.current?.scrollTop ?? 0;
          onSelectLane(lane.key);
        }}
      />
    );
  };
  const viewTimeline = <Button variant="ghost" className="max-md:min-h-11" label={t.viewTimeline} icon={<ChartGantt />} onClick={onShowTimeline} />;
  const empty = lanes !== null && lanes.open.length === 0;

  return (
    <section aria-label={t.title} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {listShows ? (
        // The list scrolls by itself, its cards no wider than they read well.
        <div ref={listRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 pt-4 pb-4 md:px-8 md:pt-6">
            <div className="flex items-start justify-between gap-2">
              <h2 className="text-xl font-semibold tracking-tight">{t.title}</h2>
              <OpenLaneButton workspaces={workspaces.data ?? []} />
            </div>
            <OpenLaneNote />
            {error !== null && (
              <p role="alert" className="text-sm text-destructive break-words-keep">
                {breakAtHyphens(t.streamFailed(error))}
              </p>
            )}
            {snapshot !== null && now - snapshot.at > STALE_AFTER_MS && (
              <p role="status" className="text-sm text-destructive break-words-keep">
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
        </div>
      ) : (
        <LaneScreen
          key={laneKey}
          laneKey={laneKey}
          listed={listed}
          snapshot={snapshot}
          error={error}
          tasks={tasks.data ?? []}
          context={context}
          threads={threads.data ?? []}
          onBack={() => onSelectLane(null)}
          onSelectTask={onSelectTask}
          onOpenTask={onOpenTask}
        />
      )}
      {selected !== undefined && <TaskDetails task={selected} tasks={tasks.data ?? []} context={context} onSelect={onSelectTask} />}
    </section>
  );
}
