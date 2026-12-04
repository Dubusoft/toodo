import { lazy, Suspense, useId, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMutationState, type MutationState } from "@tanstack/react-query";
import { Power, SquareTerminal, XIcon } from "lucide-react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Button, IconButton } from "@/components/button";
import type { TerminalEnding } from "@/components/lane-xterm";
import { age, STALE_AFTER_MS, useNow } from "@/components/supervisor-status-panel";
import { MachineStateIcon, useMachineName } from "@/components/machine-state";
import { Progress } from "@/components/progress";
import { toneBadges } from "@/components/task-common";
import { TerminalScreen } from "@/components/terminal-screen";
import type { ManualLaneEndReply } from "@/lib/api";
import type { TaskId } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { bringToFront } from "@/lib/front-panel";
import { useMessages } from "@/lib/i18n";
import { belowLg, useNarrow } from "@/lib/narrow";
import { startTaskKey, type TaskStart, type TaskStartVariables } from "@/lib/queries";
import type { Tone } from "@/lib/status-styles";
import type { SupervisorLane, SupervisorLaneStatus, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { TERMINAL_BACKGROUND } from "@/lib/terminal-screen";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { endManualLane } from "@/web/lane-terminal";
import { openUrl } from "@/web/opener";
import { useSupervisorStatus } from "@/web/supervisor-status";

// xterm.js loads with the first lane terminal shown live or taken control of.
const LaneWatch = lazy(() => import("@/components/lane-watch").then((module) => ({ default: module.LaneWatch })));
const ManualTerminal = lazy(() => import("@/components/manual-terminal").then((module) => ({ default: module.ManualTerminal })));

/** The live terminal's height: the share of the window a lane's recent screen may take (`terminal-screen.tsx`). */
const LIVE_TERMINAL_HEIGHT = "60dvh";

/**
 * The room a live terminal fits itself to: `LIVE_TERMINAL_HEIGHT` high, or in a lane's full view, where the lane's
 * column reaches the view's foot, as high as the room left there, never lower.
 */
function LiveTerminalBox({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={cn("shrink-0 grow overflow-hidden rounded-md px-2 py-1.5", className)}
      style={{ backgroundColor: TERMINAL_BACKGROUND, height: LIVE_TERMINAL_HEIGHT }}
    >
      {children}
    </div>
  );
}

export const laneTones: Record<SupervisorLaneStatus, Tone> = {
  working: "info",
  paused: "attention",
  "done-claimed": "review",
  "verified-done": "success",
  "not-done": "danger",
  closed: "neutral",
};

/** The status a snapshot gives a lane; one from an older supervisor names working lanes only. */
export const laneStatus = (lane: SupervisorLane): SupervisorLaneStatus => lane.status ?? "working";

export function LaneStatusBadge({ lane, className }: { lane: SupervisorLane; className?: string }) {
  const t = useMessages().app.machines;
  const status = laneStatus(lane);
  return <Badge data-lane-status={status} variant={toneBadges[laneTones[status]]} label={t.laneStatus[status]} className={className} />;
}

function LaneLink({ label, url }: { label: string; url: string }) {
  const open = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    openUrl(url).catch((error: unknown) => console.error(`Failed to open ${url}`, error));
  };
  return (
    // On a phone the link's hit area reaches past its text to a fingertip's size, without moving the text.
    <a
      href={url}
      onClick={open}
      onAuxClick={open}
      className="relative text-primary underline underline-offset-2 hover:no-underline max-md:before:absolute max-md:before:-inset-x-4 max-md:before:-inset-y-3"
    >
      {label}
    </a>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-2">
      <dt className="w-20 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 break-words-keep text-pretty">{children}</dd>
    </div>
  );
}

/** Why a request about a lane failed, as its view says it: one that did not reach the server says there is no connection. */
function failureReason(error: Error, m: Messages): string {
  return error instanceof TypeError ? m.app.connection.disconnected : errorMessage(error, m);
}

function controlEndedText(ending: TerminalEnding, m: Messages): string {
  const t = m.details.lane;
  if (ending.kind === "closed") return t.controlEnded[ending.reason];
  const reason = failureReason(ending.error, m);
  return ending.kind === "refused" ? t.controlRefused(reason) : t.controlBroken(reason);
}

/** Why End lane left a lane open, or could not tell: the server's reply, or the error its request ran into. */
type EndFailure = Exclude<ManualLaneEndReply, { outcome: "ended" }> | Error;

function endFailedText(failure: EndFailure, m: Messages): string {
  const t = m.details.lane;
  if (failure instanceof Error) return t.endFailed(failureReason(failure, m));
  return failure.outcome === "unconfirmed" ? t.endUnconfirmed(failure.detail) : t.endFailed(failure.detail);
}

/**
 * The screen of a lane the owner started from the web app (`webManual`): `children`, its screen as every working lane
 * shows it (`LiveLaneScreen`), and Take control, which puts the lane's terminal in its place to type into, closing
 * that screen's watch. Only that click takes control, or `takeControl`, which its view passes once for a lane the owner
 * just started there; never a render, a reconnect or a view that does not show, and the server decides each attempt.
 * Release, closing the lane's view, or the server ending control brings the screen back, watching anew, and says why
 * control ended.
 * End lane, beside either button, ends the lane of task `task` once the owner confirms it: its agent stops, the task
 * pauses, and the lane's worktree and branch stay. An end the server refused or could not confirm says why, and may be
 * tried again. Once the lane ended, by End lane or as the server ended control saying its agent exited (`ended`), the
 * screen says so and offers neither control nor End lane again.
 */
function ManualLaneScreen({
  laneKey,
  task,
  takeControl,
  children,
}: {
  laneKey: string;
  task: number | null;
  takeControl: boolean;
  children: ReactNode;
}) {
  const m = useMessages();
  const t = m.details.lane;
  const [control, setControl] = useState<"connecting" | "live" | null>(takeControl ? "connecting" : null);
  const [ending, setEnding] = useState<TerminalEnding | null>(null);
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  const [endPending, setEndPending] = useState(false);
  const [endFailure, setEndFailure] = useState<EndFailure | null>(null);
  const ended = ending?.kind === "closed" && ending.reason === "ended";
  const endLane = async (task: number) => {
    setEndFailure(null);
    setEndPending(true);
    try {
      const reply = await endManualLane(laneKey, task);
      if (reply.outcome === "ended") {
        setEnding({ kind: "closed", reason: "ended" });
        setControl(null);
      } else {
        setEndFailure(reply);
      }
    } catch (error) {
      setEndFailure(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setEndPending(false);
      setConfirmingEnd(false);
    }
  };
  const endButton = task !== null && !ended && (
    <Button
      size="sm"
      variant="destructive"
      label={t.endLane}
      icon={<Power />}
      changesData
      isDisabled={endPending}
      onClick={() => setConfirmingEnd(true)}
    />
  );
  const endFailed = endFailure !== null && !ended && (
    <p role="alert" className="text-xs break-words-keep text-destructive">
      {endFailedText(endFailure, m)}
    </p>
  );
  const live = control === "live";
  return (
    <>
      {control === null ? (
        <div className="flex min-w-0 grow flex-col gap-2">
          {children}
          {!ended && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button
                size="sm"
                variant="secondary"
                label={t.takeControl}
                icon={<SquareTerminal />}
                changesData
                onClick={() => {
                  setEnding(null);
                  setControl("connecting");
                }}
              />
              <p className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">{t.takeControlHint}</p>
              {endButton}
            </div>
          )}
          {ending !== null && (
            <p
              role={ending.kind === "closed" ? "status" : "alert"}
              className={cn("text-xs break-words-keep", ending.kind === "closed" ? "text-muted-foreground" : "text-destructive")}
            >
              {controlEndedText(ending, m)}
            </p>
          )}
          {endFailed}
        </div>
      ) : (
        <div className="flex min-w-0 grow flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h5 className="text-xs font-medium text-muted-foreground">{t.terminal}</h5>
              <Badge variant={toneBadges[live ? "success" : "neutral"]} label={live ? t.inControl : t.connecting} />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" label={t.releaseControl} onClick={() => setControl(null)} />
              {endButton}
            </div>
          </div>
          {endFailed}
          <LiveTerminalBox>
            <Suspense fallback={null}>
              <ManualTerminal
                laneKey={laneKey}
                label={t.terminalOf(laneKey)}
                onReady={() => setControl("live")}
                onEnd={(next) => {
                  setEnding(next);
                  setControl(null);
                }}
              />
            </Suspense>
          </LiveTerminalBox>
        </div>
      )}
      {/* Mounted only while shown, and beside both screens so that control ending keeps it open: a closed dialog stays
          in the page as a modal, which pauses the single-key shortcuts. */}
      {confirmingEnd && task !== null && !ended && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => !isOpen && !endPending && setConfirmingEnd(false)}
          title={t.endLaneTitle}
          description={t.endLaneQuestion}
          actionLabel={endPending ? t.endingLane : t.endLane}
          cancelLabel={m.common.cancel}
          isActionLoading={endPending}
          onAction={() => void endLane(task)}
        />
      )}
    </>
  );
}

function ScreenSection({ status, children }: { status: ReactNode; children: ReactNode }) {
  const t = useMessages().details.lane;
  return (
    <div className="flex min-w-0 grow flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h5 className="text-xs font-medium text-muted-foreground">{t.screen}</h5>
        {status}
      </div>
      {children}
    </div>
  );
}

/**
 * A working lane's screen: its terminal live and watch-only (`LaneWatch`), marked Live; or else `recent`, the screen
 * the status snapshot read, with `updated`, how old that is: while the watch connects, and for good once the watch was
 * refused or ended, as by a supervisor that cannot be watched. While the watch connects its terminal lies hidden over
 * the recent screen, laid out so xterm.js can measure its room. Live, the stream has no age to state, so only
 * `warning`, the stale or error line when there is one, shows beside the badge. The watch is asked for once per mount
 * (callers key it by lane): one that ended is asked for again only when the lane's view opens anew, never on a timer.
 */
function LiveLaneScreen({
  laneKey,
  updated,
  warning,
  recent,
}: {
  laneKey: string;
  updated: ReactNode;
  warning: ReactNode;
  recent: ReactNode;
}) {
  const t = useMessages().details.lane;
  const [watch, setWatch] = useState<"connecting" | "live" | "ended">("connecting");
  const live = watch === "live";
  return (
    <ScreenSection
      status={
        live ? (
          <div className="flex flex-wrap items-baseline gap-x-2">
            <Badge variant={toneBadges.success} label={t.live} />
            {warning}
          </div>
        ) : (
          updated
        )
      }
    >
      <div className="relative flex grow flex-col overflow-clip">
        {!live && recent}
        {watch !== "ended" && (
          <LiveTerminalBox className={cn(!live && "invisible absolute inset-x-0 top-0")}>
            <Suspense fallback={null}>
              <LaneWatch
                laneKey={laneKey}
                label={t.liveScreenOf(laneKey)}
                onReady={() => setWatch("live")}
                onEnd={(ending) => {
                  // A refusal or an end is expected (an older supervisor, a lane that moved on); a refused credit is not.
                  if (ending.kind === "failed") console.warn(`toodo: the live view of lane ${laneKey} failed`, ending.error);
                  setWatch("ended");
                }}
              />
            </Suspense>
          </LiveTerminalBox>
        )}
      </div>
    </ScreenSection>
  );
}

/**
 * One lane as the Dori status snapshot shows it: its live status, machine, model and age, its last
 * progress line, its thread and pull request, and its terminal, live while it works (`LiveLaneScreen`).
 * The terminal's status line says how old the snapshot is: of the screen it read when that is what shows, of the
 * status otherwise; a stale snapshot or an error shows in its place, and beside the Live badge too, which states
 * no age.
 * The supervisor reads screens only while a panel follows the status with `watch`, so whoever shows
 * this view follows it so (see `useSupervisorStatus`). `takeControl` takes control of a web-manual lane's terminal as
 * the view first shows it (`ManualLaneScreen`).
 */
export function LaneView({
  laneKey,
  snapshot,
  error,
  takeControl = false,
}: {
  laneKey: string;
  snapshot: SupervisorStatusSnapshot | null;
  error: string | null;
  takeControl?: boolean;
}) {
  const m = useMessages();
  const t = m.details.lane;
  const now = useNow();
  const machineName = useMachineName();
  if (snapshot === null) {
    return (
      <section role="region" aria-label={t.label(laneKey)} className="flex flex-col gap-2 text-sm">
        <p className="text-muted-foreground">{m.settings.supervisorPanel.waiting}</p>
        {error !== null && (
          <p role="alert" className="break-words-keep text-destructive">
            {error}
          </p>
        )}
      </section>
    );
  }
  const lane = snapshot.lanes.find((candidate) => candidate.key === laneKey);
  if (lane === undefined) {
    return (
      <section role="region" aria-label={t.label(laneKey)} className="flex flex-col gap-2 text-sm">
        <h4 className="font-medium wrap-anywhere">{laneKey}</h4>
        <p className="text-muted-foreground">{t.gone}</p>
      </section>
    );
  }
  const machine = snapshot.machines?.find((candidate) => candidate.label === lane.machine);
  const stale = now - snapshot.at > STALE_AFTER_MS;
  const panel = m.settings.supervisorPanel;
  const working = laneStatus(lane) === "working";
  const snapshotAge = age(now - snapshot.at, panel);
  const statusLine = (label: string | null) => (
    <p role="status" className={cn("text-xs", stale ? "text-destructive" : "text-muted-foreground")}>
      {[label, error].filter((part) => part !== null).join(" ")}
    </p>
  );
  const recentScreen = working && lane.screen !== null && !("error" in lane.screen);
  const updated = statusLine(stale ? panel.stale(snapshotAge) : (recentScreen ? t.screenAge : t.statusAge)(snapshotAge));
  const warning = stale || error !== null ? statusLine(stale ? panel.stale(snapshotAge) : null) : null;
  const screen = working ? (
    <LiveLaneScreen
      key={lane.key}
      laneKey={lane.key}
      updated={updated}
      warning={warning}
      recent={
        lane.screen === null ? (
          <p className="text-muted-foreground">{panel.readingScreen}</p>
        ) : "error" in lane.screen ? (
          <p role="alert" className="break-words-keep text-destructive">
            {panel.screenFailure(lane.screen.error)}
          </p>
        ) : (
          <TerminalScreen screen={lane.screen} label={panel.screenOf(lane.key)} />
        )
      }
    />
  ) : (
    <ScreenSection status={updated}>
      <p className="text-muted-foreground">{t.noScreen}</p>
    </ScreenSection>
  );
  return (
    <section role="region" aria-label={t.label(lane.key)} className="flex grow flex-col gap-4 text-sm">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h4 className="min-w-0 font-medium wrap-anywhere">{lane.key}</h4>
        <LaneStatusBadge lane={lane} className="shrink-0" />
      </div>
      <dl className="flex flex-col gap-1 text-xs">
        <Fact label={t.machine}>
          {machineName(lane.machine, machine)}
          {machine && (
            <>
              <MachineStateIcon state={machine.state} label={m.app.machines.states[machine.state]} className="ml-1 align-middle" tooltip={false} />
              <span className="ml-1 text-muted-foreground">{m.app.machines.states[machine.state]}</span>
            </>
          )}
        </Fact>
        {lane.model !== null && <Fact label={t.model}>{lane.model}</Fact>}
        <Fact label={t.opened}>{t.ago(age(lane.ageMin * 60_000, panel))}</Fact>
        {lane.progress !== null && <Fact label={t.progress}>{lane.progress}</Fact>}
        {lane.prUrl !== undefined && (
          <Fact label={t.links}>
            <span className="flex flex-wrap gap-x-3 gap-y-1">
              <LaneLink label={t.pullRequest} url={lane.prUrl} />
            </span>
          </Fact>
        )}
      </dl>
      {working && lane.webManual === true ? (
        <ManualLaneScreen key={lane.key} laneKey={lane.key} task={lane.task} takeControl={takeControl}>
          {screen}
        </ManualLaneScreen>
      ) : (
        screen
      )}
    </section>
  );
}

/**
 * A lane with no task, shown alone: it follows the status with `watch` while it is open. In a full sheet
 * (`details-sheet.tsx`) it reaches the sheet's foot, and its terminal grows into the room left.
 */
export function LoneLane({ laneKey }: { laneKey: string }) {
  const { snapshot, error } = useSupervisorStatus(true);
  return (
    <li className="flex grow flex-col p-4">
      <LaneView laneKey={laneKey} snapshot={snapshot} error={error} />
    </li>
  );
}

/** What a task's lane view did with one Start of the task (its mutation), however often the view remounts. */
type StartSeen = { opened?: true; arrived?: true; ended?: true; controlled?: true };
const startsSeen = new WeakMap<object, StartSeen>();

function seenOf(start: object): StartSeen {
  let seen = startsSeen.get(start);
  if (seen === undefined) startsSeen.set(start, (seen = {}));
  return seen;
}

/**
 * Task `task`'s latest Start from this app, whichever row started it (`startTaskKey`), when it opened a manual lane
 * rather than resuming an autopilot lane in place.
 */
function useManualStart(task: TaskId) {
  const starts = useMutationState({
    filters: { mutationKey: startTaskKey(task) },
    select: (mutation) => ({
      mutation: mutation as object,
      state: mutation.state as MutationState<TaskStart, Error, TaskStartVariables>,
    }),
  });
  const latest = starts.at(-1);
  return latest?.state.variables?.resumeInPlace === false ? latest : undefined;
}

/** A manual lane on its way for the task: Start awaits the server's answer, or the status does not yet list its lane working. */
function LaneStarting({ laneKey }: { laneKey: string | null }) {
  const m = useMessages();
  const t = m.details.lane;
  return (
    <section role="region" aria-label={laneKey === null ? m.details.sheet.laneTitle : t.label(laneKey)} className="flex flex-col gap-2 text-sm">
      {laneKey !== null && <h4 className="font-medium wrap-anywhere">{laneKey}</h4>}
      <Progress>{t.preparing}</Progress>
      <p className="text-xs text-muted-foreground">{t.preparingHint}</p>
    </section>
  );
}

/** The lane a Start opened closed or finished before it ever worked. */
function LaneEnded({ laneKey }: { laneKey: string }) {
  const m = useMessages();
  const t = m.details.lane;
  return (
    <section role="region" aria-label={t.label(laneKey)} className="flex flex-col gap-2 text-sm">
      <h4 className="font-medium wrap-anywhere">{laneKey}</h4>
      <p className="text-muted-foreground">{t.gone}</p>
    </section>
  );
}

/** Why the task's Start opened no lane, as its row says too. */
function LaneStartFailed({ error }: { error: Error }) {
  const m = useMessages();
  return (
    <p role="alert" className="text-sm break-words-keep text-destructive">
      {m.details.lane.startFailed(errorMessage(error, m))}
    </p>
  );
}

/**
 * A task's details, `children` (the task's row in a task details sheet's list), with the lane
 * working on the task. While no lane for `task` is working, and no Start of it from this app is under way or failed,
 * it is the details alone.
 *
 * From `lg` up the lane is a full view of its own: it fills the window from the navigation sidebar's
 * edge to the details sheet, top to bottom, covering the list or timeline, and its terminal grows to
 * the view's foot. While it shows, the details float no more and dock against the window's right
 * edge at full height (`lane-view-open` in `src/index.css`). It takes the details' place in the
 * sticky-note layering, so a pointer press or the focus in it brings both above the chat, which
 * still floats over them. Its close button hides it, leaving the details floating as before, and a
 * "Show lane details" button above the task in the details brings it back.
 * Below `lg`, where the room left of the details is too narrow for a lane's screen, the details get
 * a Task tab and a Lane tab instead. They open on the Task tab (unless a Start brings the lane into view, below), and the task stays mounted behind
 * the Lane tab, so an edit in progress survives a look at the lane.
 *
 * A Start that opens a manual lane (`useStartTask`) shows in the lane's place at once, whichever row started it: the
 * lane is brought into view once per Start (the view undismissed, or the Lane tab selected), says it is starting
 * until the status lists the lane working (a Resume's lane may still be listed paused), then shows the lane taking
 * control of its terminal, once, as Take control does. A Start that failed says why there instead, and one whose lane
 * closed or finished before it worked says the lane is no longer open. Only a Start this view opens, or one it sees
 * pending, drives it: a settled one an earlier view opened, which the mutation cache still keeps, does not reopen the
 * lane area of details opened later.
 *
 * The status is followed with `watch` only while the lane is shown, so the supervisor reads the
 * lane's screen just then. Callers key it by task, so another task opens on the Task tab, and a view
 * closed for one task shows again for the next.
 */
export function TaskWithLane({ task, children }: { task: TaskId; children: ReactNode }) {
  const m = useMessages();
  const t = m.details.lane;
  const id = useId();
  const narrow = useNarrow(belowLg);
  const [dismissed, setDismissed] = useState(false);
  const [laneTab, setLaneTab] = useState(false);
  // Whether the lane showed last render, which decides `watch` before the snapshot is read.
  const [watching, setWatching] = useState(false);
  const { snapshot, error } = useSupervisorStatus(true, { watch: watching });
  const latest = useManualStart(task);
  // The Start this view opens (none opened it yet) or sees pending, followed once settled; a settled one an earlier
  // view opened, which the mutation cache still keeps, is left alone.
  const [driven, setDriven] = useState<object | null>(null);
  if (
    latest !== undefined &&
    driven !== latest.mutation &&
    (latest.state.status === "pending" || seenOf(latest.mutation).opened !== true)
  )
    setDriven(latest.mutation);
  const start = latest?.mutation === driven ? latest : undefined;
  const seen = start === undefined ? undefined : seenOf(start.mutation);
  const startedKey = start?.state.status === "success" ? (start.state.data?.laneKey ?? null) : null;
  const startedLane = startedKey === null ? undefined : snapshot?.lanes.find((lane) => lane.key === startedKey && lane.task === task);
  const startedStatus = startedLane === undefined ? undefined : laneStatus(startedLane);
  const arrived = seen?.arrived === true || startedStatus === "working";
  // Listed with a final status before it ever worked: the lane will not come.
  const ended = !arrived && (seen?.ended === true || (startedStatus !== undefined && startedStatus !== "paused"));
  const starting = start?.state.status === "pending" || (start?.state.status === "success" && !arrived && !ended);
  const startError = start?.state.status === "error" ? start.state.error : null;
  const working = snapshot?.lanes.find((lane) => lane.task === task && laneStatus(lane) === "working");
  const area = working !== undefined || starting || ended || startError !== null;
  const shown = area && (narrow ? laneTab : !dismissed);
  const takeControl = shown && working !== undefined && working.key === startedKey && seen?.controlled !== true;
  if (watching !== shown) setWatching(shown);
  useLayoutEffect(() => {
    if (seen === undefined) return;
    if (seen.opened !== true) {
      seen.opened = true;
      setDismissed(false);
      setLaneTab(true);
    }
    if (arrived) seen.arrived = true;
    if (ended) seen.ended = true;
    if (takeControl) seen.controlled = true;
  }, [seen, arrived, ended, takeControl]);
  if (!area) return children;
  const failure = startError !== null && <LaneStartFailed error={startError} />;
  const lane =
    working !== undefined ? (
      <div className="flex grow flex-col gap-4">
        {failure}
        <LaneView laneKey={working.key} snapshot={snapshot} error={error} takeControl={takeControl} />
      </div>
    ) : starting ? (
      <LaneStarting laneKey={startedKey} />
    ) : ended && startedKey !== null ? (
      <LaneEnded laneKey={startedKey} />
    ) : (
      failure
    );
  const laneLabel = working !== undefined ? t.label(working.key) : startedKey !== null ? t.label(startedKey) : m.details.sheet.laneTitle;
  if (narrow) {
    const taskPanel = `${id}-task`;
    const lanePanel = `${id}-lane`;
    return (
      <li className="flex flex-col">
        {/* The tabs stay in view while the details scroll under them. */}
        <div className="sticky top-0 z-10 bg-card px-4 pt-2">
          <TabList
            role="tablist"
            size="sm"
            className="max-md:[&_[role=tab]]:min-h-11"
            hasDivider
            value={laneTab ? "lane" : "task"}
            onChange={(value) => setLaneTab(value === "lane")}
          >
            <Tab value="task" label={t.taskTab} panelId={taskPanel} />
            <Tab value="lane" label={t.laneTab} panelId={lanePanel} />
          </TabList>
        </div>
        <div id={taskPanel} role="tabpanel" aria-label={t.taskTab} hidden={laneTab}>
          <ul>{children}</ul>
        </div>
        <div id={lanePanel} role="tabpanel" aria-label={t.laneTab} data-lane-panel="tab" hidden={!laneTab} className="p-4">
          {laneTab && lane}
        </div>
      </li>
    );
  }
  return (
    <>
      {dismissed && (
        <li className="flex justify-end px-4 pt-2">
          <Button size="sm" variant="secondary" icon={<SquareTerminal />} label={t.show} onClick={() => setDismissed(false)} />
        </li>
      )}
      {children}
      {!dismissed &&
        createPortal(
          <aside
            aria-label={laneLabel}
            data-lane-panel="view"
            onPointerDown={() => bringToFront("details")}
            onFocus={() => bringToFront("details")}
            className={cn(
              "fixed z-40 flex flex-col overflow-hidden bg-card max-lg:hidden",
              // From the sidebar's edge to the details sheet, which docks against the window's right edge beside it.
              "lg:inset-y-0 lg:left-(--sidebar-width) lg:right-(--details-alone-width,var(--details-width))",
            )}
          >
            <div className="flex shrink-0 items-center justify-between border-b px-4 py-2">
              <h3 className="text-xs font-medium text-muted-foreground">{m.details.sheet.laneTitle}</h3>
              <IconButton
                size="sm"
                variant="ghost"
                label={t.close}
                tooltip={t.close}
                icon={<XIcon />}
                onClick={() => setDismissed(true)}
              />
            </div>
            {/* A column, so the lane in it reaches the view's foot and its terminal grows into the room left. */}
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-4">{lane}</div>
          </aside>,
          document.body,
        )}
    </>
  );
}
