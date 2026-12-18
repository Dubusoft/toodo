import { Badge } from "@astryxdesign/core/Badge";
import { ChartGantt, MessageCircle, SquareTerminal } from "lucide-react";
import { Button } from "@/components/button";
import { DecisionFlag, decisionFill } from "@/components/chat/place-list";
import { useDoriConnected } from "@/components/dori-config-panel";
import { laneStatus, LaneStatusBadge } from "@/components/lane-view";
import { MachineStateIcon, useMachineName } from "@/components/machine-state";
import { activityLine, laneLine } from "@/components/machine-tree";
import { STALE_AFTER_MS, useNow } from "@/components/supervisor-status-panel";
import { EmptyState, toneBadges } from "@/components/task-common";
import { TaskDetails, taskContext } from "@/components/task-list";
import type { ChatThread, Task, TaskId } from "@/lib/bindings";
import { useI18n } from "@/lib/i18n";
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

/**
 * One lane's card: its title with its chip and the time of its line right after it, where the eye reads the title (on
 * the next line when the title leaves them no room, so they never squeeze it), then its workspace and machine, then its
 * line. A lane that simply works says what it is doing (`activityLine`) and when it was seen doing it; a lane in any
 * other standing keeps its latest report's line and time, which say what the owner must know, and a finished one says
 * how and when it ended.
 */
function LaneCard({
  lane,
  standing,
  task,
  workspace,
  machine,
  now,
  muted = false,
  onOpen,
}: {
  lane: SupervisorLane;
  standing: LaneStanding | null;
  task: Task | undefined;
  workspace: string | null;
  machine: SupervisorMachine | undefined;
  now: number;
  muted?: boolean;
  onOpen: () => void;
}) {
  const { locale, m } = useI18n();
  const t = m.app.agents;
  const machineName = useMachineName();
  const title = task !== undefined ? `#${task.id} ${task.title}` : lane.task !== null ? `#${lane.task}` : lane.key;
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
        onClick={onOpen}
        className="flex w-full min-w-0 cursor-pointer flex-col gap-1 px-4 py-3 text-left hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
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
 * The Agents page, shown while Dori is connected: under one heading who is working on what, one card
 * per open lane, the most urgent first, and under another the lanes that finished lately, each section
 * there with its empty state while it has none. It follows the Dori status without `watch`, since it
 * shows no lane screen or quota; its live screens are a button away. A card opens its lane as the
 * navigation does (`onOpenLane`): its task's work area on the lane, or a lane without a task alone.
 */
export function AgentStatus({
  selectedTask,
  onSelectTask,
  onOpenLane,
  onOpenChat,
  onShowTimeline,
  onShowLiveScreens,
}: {
  /** The task whose details are open, owned by the caller so the address keeps it. */
  selectedTask: TaskId | null;
  onSelectTask: (id: TaskId | null) => void;
  /** Opens a lane's conversation, open or closed, as a lane in the navigation does. */
  onOpenLane: (lane: SupervisorLane) => void;
  onOpenChat: () => void;
  onShowTimeline: () => void;
  /** Opens the live screen of each working lane. */
  onShowLiveScreens: () => void;
}) {
  const { m } = useI18n();
  const t = m.app.agents;
  const doriConnected = useDoriConnected();
  const { snapshot, error } = useSupervisorStatus(doriConnected !== false, { watch: false });
  const threads = useChatThreads({});
  const workspaces = useWorkspaces();
  const lanes = snapshot === null ? null : agentLanes(snapshot, threads.data ?? []);
  // A lane's task, or the one a link opens, may be older than the loaded pages.
  const shownLanes = lanes === null ? [] : [...lanes.open.map(({ lane }) => lane), ...lanes.finished];
  const tasks = useTasks([selectedTask, ...shownLanes.map((lane) => lane.task as TaskId | null)]);
  const context = taskContext(tasks.data, workspaces.data, m);
  const selected = selectedTask === null ? undefined : context.byId.get(selectedTask);
  const now = useNow();
  const card = (lane: SupervisorLane, standing: LaneStanding | null) => {
    const task = lane.task === null ? undefined : context.byId.get(lane.task as TaskId);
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
        onOpen={() => onOpenLane(lane)}
      />
    );
  };
  const viewTimeline = <Button variant="ghost" className="max-md:min-h-11" label={t.viewTimeline} icon={<ChartGantt />} onClick={onShowTimeline} />;
  const empty = lanes !== null && lanes.open.length === 0;

  return (
    <section aria-labelledby="agent-status-title" className="flex flex-col gap-4 max-md:pb-20">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="agent-status-title" className="text-xl font-semibold tracking-tight">
          {t.title}
        </h2>
        <Button
          variant="secondary"
          className="max-md:min-h-11"
          label={m.app.work.title}
          icon={<SquareTerminal />}
          onClick={onShowLiveScreens}
        />
      </div>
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
              <ul aria-labelledby="agent-status-running" className="flex flex-col divide-y rounded-xl border bg-card shadow-xs">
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
              <ul aria-labelledby="agent-status-finished" className="flex flex-col divide-y rounded-xl border bg-card">
                {lanes.finished.map((lane) => card(lane, null))}
              </ul>
            )}
          </section>
        </>
      )}
      {!empty && <div className="flex justify-center">{viewTimeline}</div>}
      {selected !== undefined && <TaskDetails task={selected} tasks={tasks.data ?? []} context={context} onSelect={onSelectTask} />}
    </section>
  );
}
