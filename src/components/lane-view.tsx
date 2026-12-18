import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useMutationState, useQueries, type MutationState } from "@tanstack/react-query";
import { ChevronDown, Keyboard, Maximize2, MessagesSquare, Minimize2, Power, RefreshCw, SquareTerminal, XIcon } from "lucide-react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Popover } from "@astryxdesign/core/Popover";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Button, IconButton } from "@/components/button";
import type { MessageJump } from "@/components/chat/conversation";
import { LaneConversation } from "@/components/lane-conversation";
import type { TerminalEnding } from "@/components/lane-xterm";
import { age, STALE_AFTER_MS, useNow } from "@/components/supervisor-status-panel";
import { MachineStateIcon, useMachineName } from "@/components/machine-state";
import { Progress } from "@/components/progress";
import { StatusBadge, toneBadges } from "@/components/task-common";
import { TerminalScreen } from "@/components/terminal-screen";
import type { LaneTerminalCloseReason, ManualLaneEndReply } from "@/lib/api";
import type { ChatAttachment, ChatAttachmentId, ChatMessageId, ChatThread, Task, TaskId } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { bringToFront } from "@/lib/front-panel";
import { useMessages } from "@/lib/i18n";
import { belowLg, useNarrow } from "@/lib/narrow";
import {
  queryKeys,
  startTaskKey,
  useChatThreads,
  useTaskAttachments,
  useTasks,
  type TaskStart,
  type TaskStartVariables,
} from "@/lib/queries";
import type { Tone } from "@/lib/status-styles";
import type {
  SupervisorLane, SupervisorLaneDag, SupervisorLaneQuestion, SupervisorLaneStatus, SupervisorStatusSnapshot,
} from "@/lib/supervisor-status";
import { TERMINAL_BACKGROUND } from "@/lib/terminal-screen";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { endManualLane } from "@/web/lane-terminal";
import { openUrl } from "@/web/opener";
import { SessionClosed } from "@/lib/relay/session";
import { ApiFailure, apiRequest } from "@/web/session";
import { openLanes, useSupervisorStatus } from "@/web/supervisor-status";

// xterm.js loads with the first lane terminal shown live or taken control of.
const LaneWatch = lazy(() => import("@/components/lane-watch").then((module) => ({ default: module.LaneWatch })));
const ManualTerminal = lazy(() => import("@/components/manual-terminal").then((module) => ({ default: module.ManualTerminal })));
// React Flow loads with the first lane workflow shown: its workflow runs, or the subagents its omo spawned outside them.
const LaneDag = lazy(() => import("@/components/lane-dag").then((module) => ({ default: module.LaneDag })));
// A task's reports and decisions load with the task details' sections, which hold the chat's conversation.
const TaskThread = lazy(() => import("@/components/task-details").then((module) => ({ default: module.TaskThread })));

/** The room a live terminal fits itself to: all its window (`ScreenSection`) has left under the title bar. */
function LiveTerminalBox({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("min-h-0 flex-1 basis-0 overflow-hidden px-2 py-1.5", className)}>{children}</div>;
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
  // The badge shows a short label and its title the full meaning. Badge's props omit `title` and a
  // string label becomes the badge's own title, which would cover the wrapper's on hover, so the
  // label goes in as an element and the wrapper, the flex item, carries the title.
  return (
    <span title={t.laneStatusHint[status]} className={className}>
      <Badge data-lane-status={status} variant={toneBadges[laneTones[status]]} label={<>{t.laneStatus[status]}</>} />
    </span>
  );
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
 * The screen of a working lane the owner may type into: `children`, its screen as every open lane shows it
 * (`LiveLaneScreen`), and a button that puts the lane's terminal in its place to type into, closing that screen's
 * watch. A lane the owner started from the web app (`webManual`) offers Take control. An autopilot lane (`takeover`)
 * offers Take over, which asks first: while the owner holds its terminal, Dori sends the lane none of its automatic
 * input and holds any done claim, and Release control hands the lane back to its automatic flow. Only that click (once
 * confirmed) takes control, or `takeControl`, which its view passes once for a web-manual lane the owner just started
 * there; never a render, a reconnect or a view that does not show, and the server decides each attempt.
 * Release, closing the lane's view, or the server ending control brings the screen back, watching anew, and says why
 * control ended. While the status lists the lane taken over (`takenOver`) and this view neither holds it nor held it
 * since the status last listed it free, another browser does: Owner in control shows in Take over's place.
 * End lane, beside a web-manual lane's buttons, ends the lane of task `task` once the owner confirms it: its agent
 * stops, the task pauses, and the lane's worktree and branch stay. An end the server refused or could not confirm says
 * why, and may be tried again. Once the lane ended, by End lane or as the server ended control saying its agent exited
 * (`ended`), the screen says so and offers neither control nor End lane again.
 */
function ManualLaneScreen({
  laneKey,
  task,
  takeover,
  takenOver,
  takeControl,
  children,
}: {
  laneKey: string;
  task: number | null;
  takeover: boolean;
  takenOver: boolean;
  takeControl: boolean;
  children: ReactNode;
}) {
  const m = useMessages();
  const t = m.details.lane;
  const [control, setControl] = useState<"connecting" | "live" | null>(takeControl ? "connecting" : null);
  const [ending, setEnding] = useState<TerminalEnding | null>(null);
  const [confirmingTakeover, setConfirmingTakeover] = useState(false);
  // Whether a takeover the status lists may be this view's own: from its control going live until the status lists none.
  const [held, setHeld] = useState(false);
  if (held && control === null && !takenOver) setHeld(false);
  const elsewhere = takeover && takenOver && !held;
  const take = () => {
    setEnding(null);
    setControl("connecting");
  };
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
  const endButton = !takeover && task !== null && !ended && (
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
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          {children}
          {!ended && (
            <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2">
              {elsewhere ? (
                <Badge variant={toneBadges.attention} label={t.ownerInControl} />
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  label={takeover ? t.takeOver : t.takeControl}
                  icon={takeover ? <Keyboard /> : <SquareTerminal />}
                  changesData
                  onClick={takeover ? () => setConfirmingTakeover(true) : take}
                />
              )}
              <p className="min-w-0 flex-1 basis-48 text-xs break-words-keep text-muted-foreground">
                {elsewhere ? t.ownerInControlHint : takeover ? t.takeOverHint : t.takeControlHint}
              </p>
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
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <ScreenSection
            laneKey={laneKey}
            status={<Badge variant={toneBadges[live ? "success" : "neutral"]} label={live ? t.inControl : t.connecting} />}
          >
            <LiveTerminalBox>
              <Suspense fallback={null}>
                <ManualTerminal
                  laneKey={laneKey}
                  label={t.terminalOf(laneKey)}
                  onReady={() => {
                    setControl("live");
                    setHeld(true);
                  }}
                  onEnd={(next) => {
                    setEnding(next);
                    setControl(null);
                  }}
                />
              </Suspense>
            </LiveTerminalBox>
          </ScreenSection>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2">
            <Button
              size="sm"
              variant="secondary"
              label={takeover ? t.releaseTakeover : t.releaseControl}
              onClick={() => setControl(null)}
            />
            {takeover && <p className="min-w-0 flex-1 basis-48 text-xs break-words-keep text-muted-foreground">{t.takenOverNote}</p>}
            {endButton}
          </div>
          {endFailed}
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
      {confirmingTakeover && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => !isOpen && setConfirmingTakeover(false)}
          title={t.takeOverTitle}
          description={t.takeOverQuestion}
          actionLabel={t.takeOver}
          actionVariant="primary"
          cancelLabel={m.common.cancel}
          onAction={() => {
            setConfirmingTakeover(false);
            take();
          }}
        />
      )}
    </>
  );
}

/**
 * The two panels of a lane's view: its workflow, which holds its workflow runs and subagents, and its terminal's,
 * which a closed lane's view (`ClosedLane`) fills with its conversation.
 */
type LanePanel = "workflow" | "terminal";

/** The key that keeps in this browser the panel lanes' views maximize on a wide window; none is not kept. */
const maximizedKey = "toodo-lane-maximized";
/** The key that keeps in this browser the panel lanes' views show on a narrow window; the terminal is not kept. */
const narrowPanelKey = "toodo-lane-narrow-panel";

/** The panel lanes' views maximize on a wide window, as kept in this browser: none, unless a panel's name is kept. */
function storedMaximized(): LanePanel | null {
  const stored = localStorage.getItem(maximizedKey);
  return stored === "workflow" || stored === "terminal" ? stored : null;
}

/** Keeps the panel lanes' views maximize on a wide window; none is not kept. */
function storeMaximized(panel: LanePanel | null): void {
  if (panel === null) localStorage.removeItem(maximizedKey);
  else localStorage.setItem(maximizedKey, panel);
}

/** The panel lanes' views show on a narrow window, as kept in this browser: the terminal, unless the workflow is kept. */
function storedNarrowPanel(): LanePanel {
  return localStorage.getItem(narrowPanelKey) === "workflow" ? "workflow" : "terminal";
}

/** Keeps the panel lanes' views show on a narrow window; the terminal, shown by default, is not kept. */
function storeNarrowPanel(panel: LanePanel): void {
  if (panel === "terminal") localStorage.removeItem(narrowPanelKey);
  else localStorage.setItem(narrowPanelKey, panel);
}

/**
 * How wide a lane's view must be, in rem, to set its terminal's panel and its workflow side by side rather than one
 * above the other: 36rem (576px). The Agents page's lane column, the window less the 256px sidebar, the 400px task
 * details beside it and 32px of padding, reaches it from a 1280px window (592px), so desktop windows set the two side
 * by side there, while a details sheet between `md` and `lg`, at most 480px less its padding (448px), keeps them
 * stacked. At it the workflow takes a third of the row (192px) and the conversation the rest, 368px after the gap.
 */
const SIDE_BY_SIDE_REM = 36;

/**
 * Whether `view`, a lane's view, is at least `SIDE_BY_SIDE_REM` wide. Its own width decides, not the window's: the
 * same window leaves a lane's view more room on the Agents page than beside a task's details, and less in a sheet. It
 * is measured before the view's first paint and again whenever its width changes. Until that first measurement it
 * returns null, so a workflow already loaded does not fit itself to a stacked panel before taking its place beside
 * the conversation.
 */
function useWideView(view: HTMLElement | null): boolean | null {
  const [wide, setWide] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    if (view === null) return;
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      setWide(view.clientWidth >= SIDE_BY_SIDE_REM * rem);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    return () => observer.disconnect();
  }, [view]);
  return wide;
}

/**
 * What the heading of a panel of a lane's view offers to maximize the panel and restore the view's two panels: whether
 * the panel is maximized, and the toggle. `LaneView` gives each of its panels one while it shows both on a wide window;
 * anywhere else a heading reads none (`usePanelControl`), so a closed lane's workflow offers no such control.
 */
export type PanelControl = { readonly maximized: boolean; readonly toggle: () => void };

const PanelControlContext = createContext<PanelControl | null>(null);

/** What the heading of the panel of a lane's view it is in offers (`PanelControl`), or null where it offers nothing. */
export function usePanelControl(): PanelControl | null {
  return useContext(PanelControlContext);
}

/**
 * The button that ends a panel's heading and maximizes the panel, or restores the view's two panels once it is
 * maximized (`control`). Its name, `label`, says what it maximizes whatever the state, which it tells by being pressed
 * (`aria-pressed`); its icon and tooltip say what a click does.
 */
export function MaximizeButton({ control, label }: { control: PanelControl; label: string }) {
  const t = useMessages().details.lane;
  return (
    <IconButton
      size="sm"
      variant="ghost"
      label={label}
      tooltip={control.maximized ? t.restorePanels : label}
      icon={control.maximized ? <Minimize2 /> : <Maximize2 />}
      aria-pressed={control.maximized}
      onClick={control.toggle}
    />
  );
}

/**
 * The handlers by which a double-click on a panel's heading line does what its button does (`control`), or none where
 * the heading offers nothing. A double-click on a button or a link in the line is left to it, and one elsewhere selects
 * no word of the line's text.
 */
export function headingToggle(control: PanelControl | null) {
  if (control === null) return {};
  const onControl = (event: MouseEvent) => event.target instanceof Element && event.target.closest("button, a") !== null;
  return {
    onMouseDown: (event: MouseEvent) => {
      if (event.detail > 1 && !onControl(event)) event.preventDefault();
    },
    onDoubleClick: (event: MouseEvent) => {
      if (!onControl(event)) control.toggle();
    },
  };
}

/**
 * A lane's screen as one terminal window: a title bar with the lane's key and the screen's state over the screen, in
 * the terminal's colors. The window is dark in either theme, so it takes the dark theme's tokens (`scheme-dark`): its
 * text, badges, border and scrollbars are a dark terminal's. It takes the height the lane's view leaves it, never less
 * than 10rem, so the view around it does not scroll: only the screen in it does. Where the lane's view lets its
 * terminal be maximized (`usePanelControl`), the title bar ends with the button that does it, and a double-click on the
 * bar does it too.
 */
function ScreenSection({ laneKey, status, children }: { laneKey: string; status: ReactNode; children: ReactNode }) {
  const t = useMessages().details.lane;
  const control = usePanelControl();
  return (
    <div
      className="flex min-h-40 min-w-0 flex-1 basis-0 flex-col overflow-hidden rounded-md border scheme-dark"
      style={{ backgroundColor: TERMINAL_BACKGROUND }}
    >
      <div
        // One line of h-9, the height the conversation's status line and the workflow's title bar share, so that the
        // panels' header rows match: that of a bar holding a small icon button (1.75rem) and its padding. The title
        // truncates; the status and the button keep their width.
        className="flex h-9 shrink-0 flex-nowrap items-center justify-between gap-x-2 border-b bg-muted px-2"
        {...headingToggle(control)}
      >
        <h5 className="min-w-0 truncate text-xs font-medium text-muted-foreground">
          <span className="sr-only">{t.screen} </span>
          {laneKey}
        </h5>
        {control === null ? (
          status
        ) : (
          <div className="flex shrink-0 items-center gap-x-2 whitespace-nowrap">
            {status}
            <MaximizeButton control={control} label={t.maximizeTerminal} />
          </div>
        )}
      </div>
      {children}
    </div>
  );
}

/** How long a watch may take to attach, from asking for it to `ready`: past the supervisor's own 20 s attach deadline. */
const WATCH_READY_MS = 30_000;
/** The waits before each automatic reconnect in a row, the last repeating. */
const WATCH_RETRY_MS = [1_000, 2_000, 5_000, 10_000];
/** How many automatic reconnects in a row a watch makes, none of them staying live, before it waits for Reconnect. */
const WATCH_RETRIES = 6;
/** How long a watch stays live before its reconnects count from the first again. */
const WATCH_STABLE_MS = 10_000;

/** Why a watch is not live that may pass by itself, so it reconnects on its own: a dropped stream, a stream that fell behind, no `ready` in time, or a server or supervisor that could not answer now. */
type TransientReason = "lost" | "overflow" | "timeout" | "unavailable";
/** Why a watch is not live: as the server closed it, a transient reason, no terminal to watch (`notEligible`), or too many watches (`busy`). */
type WatchReason = LaneTerminalCloseReason | TransientReason | "notEligible" | "busy";
/** Why a watch is not live, or a refusal the view can only quote (no sign-in, a request the server would not take). */
type WatchProblem = { readonly reason: WatchReason } | { readonly reason: "refused"; readonly error: Error };

const TRANSIENT: ReadonlySet<string> = new Set<TransientReason>(["lost", "overflow", "timeout", "unavailable"]);
const isTransient = (reason: string): reason is TransientReason => TRANSIENT.has(reason);

/**
 * Why a watch ended (`TerminalEnding`). A refusal is told by its status: a 5xx, or a 409 for a ticket used up or a lane
 * that changed under the attach, could pass; a 404 says the lane has no terminal to watch (or the server watches none);
 * a 409 for too many watches says so (`busy`). A credit the server no longer takes (404, 409, 5xx) lost its lease. No
 * connection, or a relay session that closed, is a lost stream. The rest, such as no sign-in, are quoted as they are.
 */
function watchProblem(ending: TerminalEnding): WatchProblem {
  if (ending.kind === "closed") return { reason: ending.reason };
  const { error } = ending;
  if (error instanceof TypeError || error instanceof SessionClosed) return { reason: "lost" };
  if (!(error instanceof ApiFailure)) return { reason: "refused", error };
  if (ending.kind === "failed") return error.status >= 500 || error.status === 404 || error.status === 409 ? { reason: "lost" } : { reason: "refused", error };
  if (error.status >= 500) return { reason: "unavailable" };
  if (error.status === 404) return { reason: "notEligible" };
  if (error.status === 409) return /\(busy\)|too many/.test(error.message) ? { reason: "busy" } : { reason: "unavailable" };
  return { reason: "refused", error };
}

/**
 * A watch of a lane's terminal as its screen follows it: `connecting` (attempt `attempt`, its `LaneWatch` mounted
 * under that key), `live`, `waiting` to reconnect, or `stopped` until Reconnect; `retries` counts the automatic
 * reconnects in a row, and `problem` says why the watch is not live, `null` before anything went wrong.
 */
type WatchState = {
  readonly phase: "connecting" | "live" | "waiting" | "stopped";
  readonly attempt: number;
  readonly retries: number;
  readonly problem: WatchProblem | null;
};

/**
 * An open lane's screen: its terminal live and watch-only (`LaneWatch`), marked Live and Watch only; or else `recent`,
 * the screen the status snapshot read, or why it read none, with `updated`, how old that is, marked Connecting while
 * the watch connects. Meanwhile its terminal lies hidden under the recent screen, laid out in the room it goes live in
 * so xterm.js can measure it. A recent screen taller than that room scrolls in it. Live, the stream has no age to
 * state, so only `warning`, the stale or error line when there is one, shows beside the badge.
 * A watch that ends for a reason that may pass (`TransientReason`: a dropped stream, one that fell behind, a server
 * that could not answer, or no `ready` within `WATCH_READY_MS`) is asked for anew, with a fresh terminal, after
 * `WATCH_RETRY_MS` and at once when the page shows again or the browser comes back online; meanwhile the recent screen
 * says it is reconnecting. After `WATCH_RETRIES` in a row, none live for `WATCH_STABLE_MS`, or a watch that ended for
 * good (the device lost access, the lane changed or ended, it has no terminal to watch, too many watches, a closed
 * watch), the recent screen says why, with Reconnect to ask again. Callers key it by lane.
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
  const m = useMessages();
  const t = m.details.lane;
  const [watch, setWatch] = useState<WatchState>({ phase: "connecting", attempt: 0, retries: 0, problem: null });
  // When the current watch went live, to tell whether it stayed live long enough to count its reconnects afresh.
  const liveSince = useRef<number | null>(null);
  const live = watch.phase === "live";
  const fail = (problem: WatchProblem) => {
    const stable = liveSince.current !== null && Date.now() - liveSince.current >= WATCH_STABLE_MS;
    liveSince.current = null;
    setWatch((current) => {
      const retries = stable ? 0 : current.retries;
      return isTransient(problem.reason) && retries < WATCH_RETRIES
        ? { phase: "waiting", attempt: current.attempt, retries: retries + 1, problem }
        : { phase: "stopped", attempt: current.attempt, retries, problem };
    });
  };
  /** Asks for a new watch; Reconnect (`manual`) also starts the count of automatic reconnects over. */
  const reconnect = (manual: boolean) =>
    setWatch((current) =>
      current.phase === "waiting" || current.phase === "stopped"
        ? { phase: "connecting", attempt: current.attempt + 1, retries: manual ? 0 : current.retries, problem: manual ? null : current.problem }
        : current,
    );
  const { phase, attempt, retries } = watch;
  useEffect(() => {
    if (phase !== "connecting") return;
    const timer = setTimeout(() => fail({ reason: "timeout" }), WATCH_READY_MS);
    return () => clearTimeout(timer);
  }, [phase, attempt]);
  useEffect(() => {
    if (phase !== "waiting") return;
    // A hidden page or one offline waits to show again, or to come back online, rather than reconnect unseen.
    const wake = () => {
      if (document.visibilityState === "visible" && navigator.onLine) reconnect(false);
    };
    const timer = setTimeout(wake, WATCH_RETRY_MS[Math.min(retries, WATCH_RETRY_MS.length) - 1]);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [phase, attempt, retries]);
  const { problem } = watch;
  const notice =
    problem === null || live ? null : phase === "stopped" ? (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-2 pt-1.5">
        <p role="status" className="min-w-0 flex-1 basis-48 text-xs break-words-keep text-muted-foreground">
          {problem.reason === "refused" ? t.watchRefused(failureReason(problem.error, m)) : t.watchEnded[problem.reason]}
        </p>
        <Button size="sm" variant="secondary" label={t.reconnect} icon={<RefreshCw />} onClick={() => reconnect(true)} />
      </div>
    ) : (
      isTransient(problem.reason) && (
        <p role="status" className="px-2 pt-1.5 text-xs text-muted-foreground">
          {t.watchRetrying[problem.reason]}
        </p>
      )
    );
  return (
    <ScreenSection
      laneKey={laneKey}
      status={
        <div className="flex flex-wrap items-center gap-x-2">
          {live ? (
            <>
              <Badge variant={toneBadges.success} label={t.live} />
              <span className="text-xs text-muted-foreground">{t.watchOnly}</span>
              {warning}
            </>
          ) : (
            <>
              {phase === "connecting" && <Badge variant={toneBadges.neutral} label={t.connecting} />}
              {updated}
            </>
          )}
        </div>
      }
    >
      {notice}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-clip">
        {(phase === "connecting" || live) && (
          <LiveTerminalBox className={cn(!live && "invisible")}>
            <Suspense fallback={null}>
              <LaneWatch
                key={attempt}
                laneKey={laneKey}
                label={t.liveScreenOf(laneKey)}
                onReady={() => {
                  liveSince.current = Date.now();
                  setWatch((current) => ({ ...current, phase: "live", problem: null }));
                }}
                onEnd={(ending) => {
                  // A refusal or an end is expected (an older supervisor, a lane that moved on); a refused credit is not.
                  if (ending.kind === "failed") console.warn(`toodo: the live view of lane ${laneKey} failed`, ending.error);
                  fail(watchProblem(ending));
                }}
              />
            </Suspense>
          </LiveTerminalBox>
        )}
        {!live && (
          <div className={cn("min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]", phase === "connecting" && "absolute inset-0")}>
            {recent}
          </div>
        )}
      </div>
    </ScreenSection>
  );
}

/** Whether a lane's workflow, `dag`, has anything to draw: a workflow run, or a subagent its omo spawned outside them. */
function hasWorkflow(dag: SupervisorLaneDag): boolean {
  return dag.runs.length > 0 || (dag.tasks?.length ?? 0) > 0;
}

/**
 * The terminal panel of an open lane's view: the lane's conversation, where the owner messages the lane, with the
 * task's decisions and requests among its entries (`LaneConversation`, `thread`), or `children`, the lane's terminal,
 * kept for debugging, whichever its view shows (`terminal`).
 * Its view offers the choice between the two (`onTerminalChange`) above its panels: on a narrow window in the lane's
 * summary line, or beside the lane's workflow, and on a wide one above the row of panels, so that both panels' boxes
 * begin at the row's top. The conversation's composer answers the question prompt the lane waits on (`question`), or
 * opens the terminal to answer one the status does not list (`asking`). While the conversation shows, the terminal
 * stays mounted, hidden, so that its watch and any control of it go on; the conversation is mounted only while it
 * shows, so it is read just while someone looks at it, and what was typed in its composer and not sent is kept here,
 * so that it outlives a look at the terminal. Callers key it by lane.
 */
function TerminalOrConversation({
  laneKey,
  working,
  asking,
  question,
  takeover,
  thread,
  terminal,
  onTerminalChange,
  children,
}: {
  laneKey: string;
  working: boolean;
  asking: boolean;
  question: SupervisorLaneQuestion | undefined;
  takeover: boolean;
  thread: ChatThread | undefined;
  terminal: boolean;
  onTerminalChange: (terminal: boolean) => void;
  children: ReactNode;
}) {
  const [draft, setDraft] = useState("");
  return (
    <>
      <div hidden={!terminal} className="flex min-w-0 flex-1 flex-col">
        {children}
      </div>
      {!terminal && (
        <LaneConversation
          laneKey={laneKey}
          thread={thread}
          working={working}
          asking={asking}
          question={question}
          takeover={takeover}
          draft={draft}
          onDraftChange={setDraft}
          onShowTerminal={() => onTerminalChange(true)}
        />
      )}
    </>
  );
}

/**
 * One lane as the Dori status snapshot shows it: its live status, machine, model and age, its last
 * progress line, its thread and pull request, its workflow, its workflow runs and the subagents its omo spawned outside
 * them drawn as one graph, as last reported and live while it works, whatever its status (`LaneDag`), and its terminal,
 * live until the lane closes (`LiveLaneScreen`), though the snapshot reads its recent screen only while it works.
 * Until the lane closes, its terminal's panel opens on the lane's conversation, where the owner messages the lane, and
 * a switch above it shows the terminal instead, for debugging (`TerminalOrConversation`). The conversation shows first
 * for each lane, as the choice is not kept, unless the view takes control of the lane's terminal as it first shows it
 * (`takeControl`, below): then the terminal does. The conversation includes cards and answers from `thread`.
 * Until the first snapshot comes (`snapshot` is `null`), the view shows the lane's conversation alone, as an open
 * lane's whose status is not known yet (`LaneConversation`'s `opening`), with the error, if any, under it: none of the
 * lane's facts, no terminal, and no switch to it. What was typed in its composer and not sent is kept here, for the
 * lane it was typed for.
 * The terminal's status line says how old the snapshot is: of the screen it read when that is what shows, of the
 * status otherwise; a stale snapshot or an error shows in its place, and beside the Live badge too, which states
 * no age.
 * The supervisor reads screens only while a panel follows the status with `watch`, so whoever shows
 * this view follows it so (see `useSupervisorStatus`). A working lane's terminal can be typed into (`ManualLaneScreen`):
 * a web-manual lane's, or an autopilot lane's once the owner takes it over. `takeControl` takes control of a web-manual
 * lane's terminal as the view first shows it.
 * The view fills its container's height and does not scroll: the lane's facts and details keep their height, and the
 * terminal's panel and the workflow share the room under them, the terminal's window taking what its switch and its
 * controls leave. On a narrow window the lane's title, status and facts fold into one summary line that unfolds them,
 * which holds the switch between the conversation and the terminal too unless a workflow needs the switch below it,
 * so that the conversation takes most of the screen. A view at least `SIDE_BY_SIDE_REM` wide, by its own width rather
 * than the window's (`useWideView`), sets the two side by side, each as tall as that room: the terminal's panel, its switch at its top, on the left as the
 * view's main area, and the workflow on the right in a third of the width, filling it (`LaneDag`'s `fill`). A narrower
 * view stacks them: the workflow keeps its height below the terminal's panel, though the graph's panel of a tall
 * workflow takes at most a share of the view and scrolls the graph itself, and the terminal's panel takes the rest.
 * Without a workflow, the terminal's panel takes all of it.
 * With a workflow to show beside the terminal, either panel can take the room of both. On a wide window
 * each panel's heading offers to maximize it and to restore both (`PanelControl`: a button at the heading's end, or a
 * double-click on it), and the panel maximized is kept in this browser (`toodo-lane-maximized`). On a narrow window
 * (`useNarrow`) a switch above them shows one panel at a time, at the view's full height, never side by side: the
 * lane's conversation (its terminal once the lane is closed), unless the workflow was chosen last in this browser
 * (`toodo-lane-narrow-panel`). Until the lane closes, that switch offers the conversation and the terminal as choices
 * of their own beside the workflow, in place of the switch at the top of the terminal's panel, so that the view shows
 * one switch rather than two that both offer the conversation. A workflow that takes the room fills it. The terminal,
 * while it does not show, stays mounted, hidden, so that its watch and any control of it go on, and neither panel
 * remounts as the view's width crosses `SIDE_BY_SIDE_REM`; the workflow is drawn only while it shows, as a graph laid
 * out with no room would have to fit itself to the room all over again once it shows.
 */
export function LaneView({
  laneKey,
  snapshot,
  error,
  takeControl = false,
  thread,
}: {
  laneKey: string;
  snapshot: SupervisorStatusSnapshot | null;
  error: string | null;
  takeControl?: boolean;
  thread?: ChatThread;
}) {
  const m = useMessages();
  const t = m.details.lane;
  const now = useNow();
  const narrow = useNarrow();
  const [maximized, setMaximized] = useState(storedMaximized);
  const [narrowPanel, setNarrowPanel] = useState(storedNarrowPanel);
  // Whether the terminal's panel shows the terminal rather than the conversation, and the lane that was chosen for.
  const [terminalChoice, setTerminalChoice] = useState<{ laneKey: string; terminal: boolean } | null>(null);
  // What was typed in the conversation's composer and not sent while the first snapshot is awaited, and the lane it was
  // typed for; once the snapshot shows the lane, its terminal's panel keeps its own (`TerminalOrConversation`).
  const [awaitedDraft, setAwaitedDraft] = useState({ laneKey, text: "" });
  const [view, setView] = useState<HTMLElement | null>(null);
  const wide = useWideView(view);
  if (snapshot === null) {
    // The terminal its conversation offers when a send finds the lane waiting on a prompt shows once the snapshot shows
    // the lane: there is none to show before.
    return (
      <section
        role="region"
        aria-label={t.label(laneKey)}
        className="flex min-h-0 flex-1 flex-col gap-4 text-sm max-md:gap-2"
      >
        <LaneConversation
          key={laneKey}
          laneKey={laneKey}
          thread={thread}
          working={false}
          opening
          asking={false}
          takeover={false}
          draft={awaitedDraft.laneKey === laneKey ? awaitedDraft.text : ""}
          onDraftChange={(text) => setAwaitedDraft({ laneKey, text })}
          onShowTerminal={() => setTerminalChoice({ laneKey, terminal: true })}
        />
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
  const status = laneStatus(lane);
  const working = status === "working";
  // A lane shown afresh opens its terminal's panel on its conversation, or on its terminal when the view takes
  // control of it as it first shows it; another lane's choice does not carry over.
  const startOnTerminal = working && lane.webManual === true && takeControl;
  if (terminalChoice?.laneKey !== lane.key) setTerminalChoice({ laneKey: lane.key, terminal: startOnTerminal });
  const terminal = terminalChoice?.laneKey === lane.key ? terminalChoice.terminal : startOnTerminal;
  const chooseTerminal = (shown: boolean) => setTerminalChoice({ laneKey: lane.key, terminal: shown });
  const snapshotAge = age(now - snapshot.at, panel);
  const statusLine = (label: string | null) => (
    <p role="status" className={cn("text-xs", stale ? "text-destructive" : "text-muted-foreground")}>
      {[label, error].filter((part) => part !== null).join(" ")}
    </p>
  );
  const recentScreen = working && lane.screen !== null && !("error" in lane.screen);
  // A lane's workflow, its workflow runs and the subagents its omo spawned outside them, once it reported any of either,
  // whatever its status; a read that failed shows nothing.
  const dag =
    lane.dag !== undefined && lane.dag !== null && !("error" in lane.dag) && hasWorkflow(lane.dag) ? lane.dag : null;
  // Beside a workflow the terminal can give up its room or take the workflow's: on a narrow window one panel shows at a
  // time, the one chosen above them, and on a wide one either may be maximized. A wide view on a wide window sets the
  // two side by side.
  const twoPanels = dag !== null;
  const sideBySide = twoPanels && !narrow && wide;
  const alone = !twoPanels ? null : narrow ? narrowPanel : maximized;
  /** What `panel`'s heading offers (`PanelControl`): nothing on a narrow window, which shows the panels one at a time. */
  const controlOf = (panel: LanePanel): PanelControl | null =>
    !twoPanels || narrow
      ? null
      : {
          maximized: maximized === panel,
          toggle: () => {
            const next = maximized === panel ? null : panel;
            storeMaximized(next);
            setMaximized(next);
          },
        };
  // On a narrow window the switch above the panels shows the workflow or the terminal's panel, which, until the lane
  // closes, it offers as the conversation and the terminal apart.
  const narrowShown =
    narrowPanel === "workflow" ? "workflow" : status === "closed" || terminal ? "terminal" : "conversation";
  const showNarrow = (value: string) => {
    const panel = value === "workflow" ? "workflow" : "terminal";
    storeNarrowPanel(panel);
    setNarrowPanel(panel);
    if (panel === "terminal") chooseTerminal(value === "terminal");
  };
  const updated = statusLine(stale ? panel.stale(snapshotAge) : (recentScreen ? t.screenAge : t.statusAge)(snapshotAge));
  const warning = stale || error !== null ? statusLine(stale ? panel.stale(snapshotAge) : null) : null;
  // The snapshot reads the screen of a working lane only.
  const recent = !working ? (
    <p className="px-2 py-1.5 text-muted-foreground">{t.noScreen}</p>
  ) : lane.screen === null ? (
    <p className="px-2 py-1.5 text-muted-foreground">{panel.readingScreen}</p>
  ) : "error" in lane.screen ? (
    <p role="alert" className="px-2 py-1.5 break-words-keep text-destructive">
      {panel.screenFailure(lane.screen.error)}
    </p>
  ) : (
    <TerminalScreen screen={lane.screen} label={panel.screenOf(lane.key)} />
  );
  // Its terminal can be watched live until the lane closes.
  const screen =
    status === "closed" ? (
      <ScreenSection laneKey={lane.key} status={updated}>
        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">{recent}</div>
      </ScreenSection>
    ) : (
      <LiveLaneScreen key={lane.key} laneKey={lane.key} updated={updated} warning={warning} recent={recent} />
    );
  return (
    <section
      ref={setView}
      role="region"
      aria-label={t.label(lane.key)}
      className="flex min-h-0 flex-1 flex-col gap-4 text-sm max-md:gap-2"
    >
      {/* One row holds the lane's status badge, which opens its facts, and the switch between its conversation and its
          terminal. On a narrow window the badge fills the row and the switch shows unless a workflow needs the switch
          below it; on a wide window the switch comes first, hidden while the workflow is alone, and the badge sits at
          the row's right end. The switch sits above the panels, not in the terminal's column, so that the
          conversation's box and the workflow's begin at the same top edge. */}
      <div className="flex min-w-0 shrink-0 items-center gap-2">
        {narrow ? (
          <>
            <LaneFacts lane={lane} machine={machine} machineCount={snapshot.machines?.length ?? 0} className="flex-1" />
            {!twoPanels && status !== "closed" && (
              <SegmentedControl
                label={t.conversationOrTerminal}
                size="sm"
                layout="hug"
                className="shrink-0 [&_[role=radio]]:min-h-11"
                value={terminal ? "terminal" : "conversation"}
                onChange={(value) => chooseTerminal(value === "terminal")}
              >
                <SegmentedControlItem value="conversation" label={t.conversation.title} />
                <SegmentedControlItem value="terminal" label={t.terminalDebug} />
              </SegmentedControl>
            )}
          </>
        ) : (
          <>
            {status !== "closed" && alone !== "workflow" && (
              <SegmentedControl
                label={t.conversationOrTerminal}
                size="sm"
                layout="hug"
                className="shrink-0"
                value={terminal ? "terminal" : "conversation"}
                onChange={(value) => chooseTerminal(value === "terminal")}
              >
                <SegmentedControlItem value="conversation" label={t.conversation.title} />
                <SegmentedControlItem value="terminal" label={t.terminalDebug} />
              </SegmentedControl>
            )}
            <LaneFacts lane={lane} machine={machine} machineCount={snapshot.machines?.length ?? 0} className="ml-auto" />
          </>
        )}
      </div>
      {twoPanels && narrow && (
        <SegmentedControl
          label={t.panelShown}
          size="sm"
          layout="fill"
          className="shrink-0 max-md:[&_[role=radio]]:min-h-11"
          value={narrowShown}
          onChange={showNarrow}
        >
          <SegmentedControlItem value="workflow" label={dag.runs.length > 0 ? t.dag.title : t.subagents.title} />
          {status !== "closed" && <SegmentedControlItem value="conversation" label={t.conversation.title} />}
          <SegmentedControlItem value="terminal" label={status === "closed" ? t.terminal : t.terminalDebug} />
        </SegmentedControl>
      )}
      {/* Side by side, a row that takes the room the switch row leaves: the terminal's panel on its left, and the
          workflow, when it shows, on its right, either taking the whole row alone. Stacked, it lays out no box of its
          own (`contents`), so that the panels sit in the view as if it were not there, the terminal's panel above the
          workflow. It stays either way, the terminal's panel always its first child, so that neither panel remounts
          as the view's width crosses `SIDE_BY_SIDE_REM`: the terminal's watch, any control of it, and a draft in the
          conversation go on. */}
      <div className={sideBySide ? "flex min-h-0 flex-1 gap-4" : "contents"}>
        <PanelControlContext.Provider value={controlOf("terminal")}>
          {/* Hidden rather than unmounted while the workflow is alone, so that its watch and any control of it
              go on. */}
          <div hidden={alone === "workflow"} className="flex min-w-0 flex-1 flex-col gap-2">
            {status === "closed" ? (
              screen
            ) : (
              <TerminalOrConversation
                key={lane.key}
                laneKey={lane.key}
                working={working}
                asking={lane.asking === true}
                question={lane.question}
                takeover={lane.takeover === true}
                thread={thread}
                terminal={terminal}
                onTerminalChange={chooseTerminal}
              >
                {working ? (
                  <ManualLaneScreen
                    key={lane.key}
                    laneKey={lane.key}
                    task={lane.task}
                    takeover={lane.webManual !== true}
                    takenOver={lane.takeover === true}
                    takeControl={lane.webManual === true && takeControl}
                  >
                    {screen}
                  </ManualLaneScreen>
                ) : (
                  screen
                )}
              </TerminalOrConversation>
            )}
          </div>
        </PanelControlContext.Provider>
        {twoPanels && alone !== "terminal" && wide !== null && (
          <PanelControlContext.Provider value={controlOf("workflow")}>
            {/* Side by side, a third of the row's width at its full height, which its workflow fills. Stacked, under
                the terminal's panel, at most a share of the view, and less when the terminal's window and its
                controls need the room, so that the graph's panel of a tall workflow takes at most that room and
                scrolls the graph itself, rather than crowd the terminal out of the view. Alone, it takes the room of
                both, its workflow filling it. */}
            <div
              className={cn(
                "flex min-h-0 min-w-0 flex-col",
                alone === "workflow" ? "flex-1" : sideBySide ? "w-1/3 shrink-0" : "max-h-[35%]",
              )}
            >
              <Suspense fallback={null}>
                <LaneDag dag={dag} fill={sideBySide || alone === "workflow"} />
              </Suspense>
            </div>
          </PanelControlContext.Provider>
        )}
      </div>
    </section>
  );
}

/**
 * A lane's status badge with its progress line, a button that opens the lane's facts: when it opened, its progress,
 * its pull request, its key, its machine when the status lists more than one, and its model. They sit in a popover
 * rather than a block of their own, since the tab above and the conversation's status line already name the lane. The
 * popover holds them only while it is open, so that they do not repeat the line the button shows.
 */
function LaneFacts({
  lane,
  machine,
  machineCount,
  className,
}: {
  lane: SupervisorLane;
  machine: NonNullable<SupervisorStatusSnapshot["machines"]>[number] | undefined;
  machineCount: number;
  className?: string;
}) {
  const m = useMessages();
  const t = m.details.lane;
  const panel = m.settings.supervisorPanel;
  const machineName = useMachineName();
  const multipleMachines = machineCount > 1;
  const [open, setOpen] = useState(false);
  // Popover wraps its trigger in a flex box of its own, which, not the button, is what this box lays out: it may
  // shrink below the button's text and grows to fill this box, so that the row's layout reaches the button.
  return (
    <div className={cn("flex min-w-0 *:min-w-0 *:flex-1", className)}>
      <Popover
        label={m.details.sheet.laneTitle}
        placement="below"
        isOpen={open}
        onOpenChange={setOpen}
        content={
          open && (
            <dl className="flex max-w-80 flex-col gap-1 text-xs">
              <Fact label={t.opened}>{t.ago(age(lane.ageMin * 60_000, panel))}</Fact>
              {lane.progress !== null && <Fact label={t.progress}>{lane.progress}</Fact>}
              {lane.prUrl !== undefined && (
                <Fact label={t.links}>
                  <span className="flex flex-wrap gap-x-3 gap-y-1">
                    <LaneLink label={t.pullRequest} url={lane.prUrl} />
                  </span>
                </Fact>
              )}
              <Fact label={t.key}>{lane.key}</Fact>
              {multipleMachines && (
                <Fact label={t.machine}>
                  {machineName(lane.machine, machine)}
                  {machine && (
                    <>
                      <MachineStateIcon
                        state={machine.state}
                        label={m.app.machines.states[machine.state]}
                        className="ml-1 align-middle"
                        tooltip={false}
                      />
                      <span className="ml-1 text-muted-foreground">{m.app.machines.states[machine.state]}</span>
                    </>
                  )}
                </Fact>
              )}
              {lane.model !== null && <Fact label={t.model}>{lane.model}</Fact>}
            </dl>
          )
        }
      >
        <button
          type="button"
          className={cn(
            "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11",
          )}
        >
          <span className="sr-only">{t.details}</span>
          <LaneStatusBadge lane={lane} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {lane.progress ?? t.ago(age(lane.ageMin * 60_000, panel))}
          </span>
          {multipleMachines && machine && (
            <MachineStateIcon
              state={machine.state}
              label={m.app.machines.states[machine.state]}
              className="shrink-0"
              tooltip={false}
            />
          )}
          <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </button>
      </Popover>
    </div>
  );
}

/**
 * A lane with no task, shown alone: it follows the status with `watch` while it is open. Its sheet (`details-sheet.tsx`)
 * does not scroll around it (`data-lane-panel`): it fills the sheet, and its terminal takes the room left.
 */
export function LoneLane({ laneKey, closed = false }: { laneKey: string; closed?: boolean }) {
  return (
    <li data-lane-panel="lone" className="flex min-h-0 flex-1 flex-col p-4">
      {closed ? <ClosedLane laneKey={laneKey} dag={null} /> : <LiveLoneLane laneKey={laneKey} />}
    </li>
  );
}

/** A lone lane that is open, following the status with `watch`; a closed one has no screen to read. */
function LiveLoneLane({ laneKey }: { laneKey: string }) {
  const { snapshot, error } = useSupervisorStatus(true);
  return <LaneView laneKey={laneKey} snapshot={snapshot} error={error} />;
}

/**
 * The head of a task's lane area: the task's status, number, and title, so that they read right above the lane's work
 * rather than only in the details beside it, under `label` when the area shows something other than a lane (its
 * reports and decisions). While the task loads, the label alone, else the lane's. On a wide window it also holds the
 * button that closes the area (`onClose`).
 */
function LaneTaskHeading({ task, label, onClose }: { task: Task | undefined; label?: string; onClose?: () => void }) {
  const m = useMessages();
  // Its prerequisites, which decide whether a planned or paused task shows as ready.
  const byId = new Map(useTasks(task?.dependsOn ?? []).data?.map((shown) => [shown.id, shown]));
  return (
    <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
      <div className="min-w-0 flex-1">
        {(label !== undefined || task === undefined) && (
          <p className="text-xs font-medium text-muted-foreground">{label ?? m.details.sheet.laneTitle}</p>
        )}
        {task !== undefined && (
          <div className="flex min-w-0 items-start gap-2">
            <StatusBadge task={task} byId={byId} />
            {/* On a phone one line, so that the lane's conversation keeps the room: the Task tab holds the title
                whole. */}
            <h2 className="min-w-0 text-sm font-semibold break-words max-md:truncate">
              <span className="font-normal text-muted-foreground">#{task.id}</span> {task.title}
            </h2>
          </div>
        )}
      </div>
      {onClose !== undefined && (
        <IconButton
          size="sm"
          variant="ghost"
          label={m.details.lane.close}
          tooltip={m.details.lane.close}
          icon={<XIcon />}
          onClick={onClose}
        />
      )}
    </div>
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
 * The tasks whose work area was asked to open (`showTaskThread`), with the thread message to show there, if any, and
 * the lane the request names, if any, and whether that lane is closed: each stays until the details of its task take
 * it, now or once opened.
 */
const threadRequests = new Map<TaskId, { message: ChatMessageId | null; lane: string | null; closed: boolean }>();
const threadRequestListeners = new Set<() => void>();

function subscribeThreadRequests(listener: () => void): () => void {
  threadRequestListeners.add(listener);
  return () => threadRequestListeners.delete(listener);
}

/**
 * Asks task `task`'s work area to open: its lane when it has one, else its thread, at `message` when given. The
 * task's details take the request as they show (`TaskWithLane`), so it may come just before they open, as when a
 * notification, a link, or a lane in the navigation opens the task. A request from a lane names it (`lane`), so the
 * area is that lane even before the supervisor's status says which lanes exist, rather than the thread meanwhile. A
 * lane named `closed` (a finished lane on the Agents page) stays the area, read only, even beside an open lane.
 */
export function showTaskThread(
  task: TaskId,
  message: ChatMessageId | null = null,
  lane: string | null = null,
  closed = false,
): void {
  threadRequests.set(task, { message, lane, closed });
  for (const listener of threadRequestListeners) listener();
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
 * A closed lane of the task, `laneKey`, read only: its key, a note that it is closed, and its conversation as its
 * runner reads it (`LaneConversation`, `closed`), with no terminal or composer, but with cards and answers from
 * `thread`. When the lane saved its workflow runs and the subagents its omo spawned
 * outside them as it closed, `dag`, which holds at least one of either (`useSavedLaneDag`), the conversation and the
 * graph are laid out as an open lane's view lays out its terminal's panel and its workflow (`LaneView`): side by side
 * in a view at least `SIDE_BY_SIDE_REM` wide (`useWideView`), the conversation on the left and the graph on the right
 * in a third of the width, filling it; stacked in a narrower view, the conversation above the graph, whose panel takes
 * at most a share of the view and scrolls the graph itself; and one at a time on a narrow window, under a switch, the
 * conversation unless the workflow was chosen last in this browser (`toodo-lane-narrow-panel`). The conversation stays
 * mounted, hidden, while the workflow shows alone, and does not remount as the view's width changes. Without a
 * workflow, the conversation takes the view's room. Callers key it by lane.
 */
function ClosedLane({
  laneKey,
  dag,
  thread,
}: {
  laneKey: string;
  dag: SupervisorLaneDag | null;
  thread?: ChatThread;
}) {
  const t = useMessages().details.lane;
  const narrow = useNarrow();
  const [narrowPanel, setNarrowPanel] = useState(storedNarrowPanel);
  const [view, setView] = useState<HTMLElement | null>(null);
  const wide = useWideView(view);
  const sideBySide = dag !== null && !narrow && wide;
  // On a narrow window one panel shows at a time, the one chosen above them.
  const alone = dag !== null && narrow ? narrowPanel : null;
  const showNarrow = (value: string) => {
    const panel = value === "workflow" ? "workflow" : "terminal";
    storeNarrowPanel(panel);
    setNarrowPanel(panel);
  };
  return (
    <section ref={setView} role="region" aria-label={t.label(laneKey)} className="flex min-h-0 flex-1 flex-col gap-4 text-sm">
      <div className="flex shrink-0 flex-col gap-2">
        <h4 className="font-medium wrap-anywhere">{laneKey}</h4>
        <p className="break-words-keep text-muted-foreground">{dag === null ? t.closedConversationNote : t.closedNote}</p>
      </div>
      {dag !== null && narrow && (
        <SegmentedControl
          label={t.panelShown}
          size="sm"
          layout="fill"
          className="shrink-0 max-md:[&_[role=radio]]:min-h-11"
          value={narrowPanel}
          onChange={showNarrow}
        >
          <SegmentedControlItem value="workflow" label={dag.runs.length > 0 ? t.dag.title : t.subagents.title} />
          <SegmentedControlItem value="terminal" label={t.conversation.title} />
        </SegmentedControl>
      )}
      {/* Side by side, a row that takes the room under the note, the conversation on its left and the workflow on its
          right in a third of its width; stacked, no box of its own (`contents`), the conversation above the workflow.
          It stays either way, the conversation always its first child, so that the conversation does not remount as
          the view's width crosses `SIDE_BY_SIDE_REM`. */}
      <div className={sideBySide ? "flex min-h-0 flex-1 gap-4" : "contents"}>
        <div hidden={alone === "workflow"} className="flex min-w-0 flex-1 flex-col">
          <LaneConversation laneKey={laneKey} closed thread={thread} />
        </div>
        {dag !== null && alone !== "terminal" && wide !== null && (
          <div
            className={cn(
              "flex min-h-0 min-w-0 flex-col",
              alone === "workflow" ? "flex-1" : sideBySide ? "w-1/3 shrink-0" : "max-h-[35%]",
            )}
          >
            <Suspense fallback={null}>
              <LaneDag dag={dag} fill={sideBySide || alone === "workflow"} />
            </Suspense>
          </div>
        )}
      </div>
    </section>
  );
}

/** The name the supervisor saves a closed lane's last workflow under on the lane's task, `lane-dag-<key>.json`. */
const SAVED_DAG_NAME = /^lane-dag-(.+)\.json$/;

/** Of a task's files, the newest (the highest id) that saves a closed lane's workflow (`SAVED_DAG_NAME`), with the lane's key. */
function newestSavedDag(files: readonly ChatAttachment[]): { id: ChatAttachmentId; laneKey: string } | null {
  let newest: { id: ChatAttachmentId; laneKey: string } | null = null;
  for (const { id, name } of files) {
    const laneKey = SAVED_DAG_NAME.exec(name)?.[1];
    if (laneKey !== undefined && (newest === null || id > newest.id)) newest = { id, laneKey };
  }
  return newest;
}

/**
 * The lane workflow a saved file's `text` holds, or `null` for one that does not read as one: anyone may attach a file
 * of its name, so it is taken only with the `at`, `runs` and (when present) `tasks` the views read.
 */
function readSavedDag(text: string): SupervisorLaneDag | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    console.warn("toodo: a saved lane workflow is not JSON", error);
    return null;
  }
  const dag = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (typeof dag.at === "number" && Array.isArray(dag.runs) && (dag.tasks === undefined || Array.isArray(dag.tasks))) {
    return value as SupervisorLaneDag;
  }
  console.warn("toodo: a saved lane workflow lacks the time or the runs it is drawn from");
  return null;
}

/**
 * The workflow a lane of task `task` last reported, with the lane's key, which the supervisor saves on the task as the
 * lane closes, on this host or a runner alike: the task's newest saved workflow (`newestSavedDag`), read once, as its
 * file never changes. `null` while the task has none or it loads, and for one that does not read as a lane's workflow
 * (`readSavedDag`) or holds neither a run nor a subagent to draw.
 */
function useSavedLaneDag(task: TaskId): { laneKey: string; dag: SupervisorLaneDag } | null {
  const newest = newestSavedDag(useTaskAttachments(task).data ?? []);
  // Its text is kept as the file's other reads keep it (`useChatAttachmentText`), and read as a workflow from there.
  const [saved] = useQueries({
    queries: (newest === null ? [] : [newest.id]).map((id) => ({
      queryKey: queryKeys.chatAttachmentText(id),
      queryFn: async () => (await apiRequest(`/api/chat/attachments/${id}`)).text(),
      staleTime: Infinity,
      select: readSavedDag,
    })),
  });
  const dag = saved?.data ?? null;
  if (newest === null || dag === null || !hasWorkflow(dag)) return null;
  return { laneKey: newest.laneKey, dag };
}

/**
 * The key of the lane task `task` was last worked in: the last of its `lane:<key>` refs, as a task gains each ref after
 * those it has. `null` while it names none, or its tasks load.
 */
function useLastLane(task: TaskId): string | null {
  const refs = useTasks([task]).data?.find((candidate) => candidate.id === task)?.refs ?? [];
  const ref = refs.filter((candidate) => candidate.startsWith("lane:") && candidate.length > "lane:".length).at(-1);
  return ref === undefined ? null : ref.slice("lane:".length);
}

/**
 * A task's details, `children` (the task's row in a task details sheet's list), with the task's lane from the moment
 * it opens until it closes: a working lane, else another open one (paused, claimed done, verified or not done). While
 * `task` has no open lane, and no Start of it from this app is under way or failed, it is the details alone, unless the
 * task names a lane in its refs or a lane of it saved its workflow as it closed (below).
 *
 * From `lg` up the lane is a full view of its own: it fills the window from the navigation sidebar's
 * edge to the details sheet, top to bottom, covering the list or timeline, and does not scroll: the
 * lane fills it, its terminal taking the room left. While it shows, the details float no more and dock against the window's right
 * edge at full height (`lane-view-open` in `src/index.css`). It takes the details' place in the
 * sticky-note layering, so a pointer press or the focus in it brings both above the chat, which
 * they cover whole, so the chat closes. The view starts closed for every task, one with an open lane too, so that
 * opening a task shows its details alone: an Open work button above the task in the details opens it, and its close
 * button closes it again. A Start from this app and a request to show the thread (both below) open it too.
 * Below `lg`, where the room left of the details is too narrow for a lane's screen, the details get
 * a Task tab and a Work tab instead. They open on the Task tab (unless a Start brings the lane into view, below), and
 * the task stays mounted behind the Work tab, so an edit in progress survives a look at the lane. The Work tab fills
 * the details' body, which does not scroll while it shows (`details-sheet.tsx`); the Task tab scrolls as the details
 * do.
 *
 * A Start that opens a manual lane (`useStartTask`) shows in the lane's place at once, whichever row started it: the
 * lane is brought into view once per Start (the view opened, or the Work tab selected), says it is starting
 * until the status lists the lane working (a Resume's lane may still be listed paused), in place of any open lane of
 * the task that is not working, then shows the lane taking control of its terminal, once, as Take control does. A
 * Start that opened no lane (the server runs no supervisor, so only the status changed) leaves the details alone once
 * answered. A Start that failed says why there instead, above the task's open lane when it has one, and one whose lane
 * closed or finished before it worked says the lane is no longer open while the task has no open lane to show. Only a
 * Start this view opens, or one it sees pending, drives it: a settled one an earlier view opened, which the mutation
 * cache still keeps, does not reopen the lane area of details opened later.
 *
 * Once the task's lanes have closed, the lane's place offers the last of them, read only (`ClosedLane`): the lane whose
 * workflow runs and subagents were saved on the task last, with its conversation beside them (the supervisor saves them
 * as a lane closes, on this host or a runner alike: `useSavedLaneDag`), else, once the status is read, the last lane
 * the task names in its refs (`useLastLane`), with its conversation alone. The conversation is read from the lane's
 * runner, as an open lane's is.
 * An open lane, or a Start, always takes its place. It opens as an open lane does: with Open work from `lg` up, in
 * the view an open lane takes, and in the Work tab below `lg`.
 *
 * The area also holds the task's reports and decisions: its chat thread, where Dori posts the lane's reports and the
 * decisions and requests it waits on, and where the owner answers and writes to it. So the area shows for a task with
 * a thread too, also with no lane and once the task is done. With a lane, open or closed, the area is the lane, whose
 * conversation shows the thread's decision and request cards and takes their answers in place; with no lane the thread
 * fills the area (`TaskThread`). A thread that waits on an answer opens nothing by itself. A request to show the thread
 * (`showTaskThread`), from a notification, a link, a lane in the navigation, or Needs attention, opens the area (the
 * view from `lg` up, the Work tab below it): with no lane on the full thread at the message it names, else on the lane.
 * A request that names a lane (a lane in the navigation) shows that lane until the first status arrives, which then
 * decides as usual; one that names a closed lane (a finished lane on the Agents page) shows its conversation read only
 * until another request or a Start, whatever lanes are open. A request already pending when the details open opens the
 * area from their first render.
 *
 * The area opens on the task's status, number, and title (`LaneTaskHeading`), so that they read right above the lane's
 * work rather than only in the details beside it, on a wide window and in the Work tab alike.
 *
 * The status is followed with `watch` only while an open lane is shown (a closed one has no screen to read), so the
 * supervisor reads the lane's screen just then. Callers key it by task, so another task opens on the Task tab, its view
 * closed.
 */
export function TaskWithLane({ task, children }: { task: TaskId; children: ReactNode }) {
  const m = useMessages();
  const t = m.details.lane;
  const id = useId();
  const narrow = useNarrow(belowLg);
  const request = useSyncExternalStore(subscribeThreadRequests, () => threadRequests.get(task));
  // Whether the work area is open: the view from `lg` up, the Work tab below it. Closed until asked for; a request
  // already pending as the details open opens it from their first render, so no commit shows the details alone.
  const [open, setOpen] = useState(() => request !== undefined);
  const [jump, setJump] = useState<MessageJump | null>(null);
  // The lane the last request named, shown while the first status has not arrived to say which lanes exist.
  const [requestedLane, setRequestedLane] = useState<string | null>(() => request?.lane ?? null);
  // The closed lane the last request named, which the area shows until another request or a Start replaces it.
  const [pinnedClosed, setPinnedClosed] = useState<string | null>(() => (request?.closed ? request.lane : null));
  // A task has one thread, which Dori opens with the task's first lane.
  const thread = useChatThreads({ taskId: task }).data?.[0];
  const shownTask = useTasks([task]).data?.find((candidate) => candidate.id === task);
  useLayoutEffect(() => {
    if (request === undefined) return;
    threadRequests.delete(task);
    setOpen(true);
    setRequestedLane(request.lane);
    setPinnedClosed(request.closed ? request.lane : null);
    // Only the thread alone (`TaskThread`) jumps to the message; a lane opens on its conversation.
    setJump(request.message === null ? null : { message: request.message, missing: false });
  }, [request]);
  // Whether the lane showed last render, which decides `watch` before the snapshot is read.
  const [watching, setWatching] = useState(false);
  const { snapshot, error } = useSupervisorStatus(true, { watch: watching });
  const saved = useSavedLaneDag(task);
  const lastLane = useLastLane(task);
  const latest = useManualStart(task);
  // The Start this view opens (none opened it yet) or sees pending, followed once settled; a settled one an earlier
  // view opened, which the mutation cache still keeps, is left alone.
  const [driven, setDriven] = useState<object | null>(null);
  if (
    latest !== undefined &&
    driven !== latest.mutation &&
    (latest.state.status === "pending" || seenOf(latest.mutation).opened !== true)
  ) {
    setDriven(latest.mutation);
    setPinnedClosed(null);
  }
  const start = latest?.mutation === driven ? latest : undefined;
  const seen = start === undefined ? undefined : seenOf(start.mutation);
  const startedKey = start?.state.status === "success" ? (start.state.data?.laneKey ?? null) : null;
  const startedLane = startedKey === null ? undefined : snapshot?.lanes.find((lane) => lane.key === startedKey && lane.task === task);
  const startedStatus = startedLane === undefined ? undefined : laneStatus(startedLane);
  const arrived = seen?.arrived === true || startedStatus === "working";
  // Listed with a final status before it ever worked: the lane will not come.
  const ended = !arrived && (seen?.ended === true || (startedStatus !== undefined && startedStatus !== "paused"));
  const starting =
    start?.state.status === "pending" || (start?.state.status === "success" && startedKey !== null && !arrived && !ended);
  const startError = start?.state.status === "error" ? start.state.error : null;
  const lanes = snapshot === null ? [] : openLanes(snapshot).filter((lane) => lane.task === task);
  const working = lanes.find((lane) => laneStatus(lane) === "working");
  // The lane shown until it closes: a working one, else another open one, though not in place of a Start under way.
  const shownLane = working ?? (starting ? undefined : lanes[0]);
  const area = shownLane !== undefined || starting || ended || startError !== null;
  // Else the task's last closed lane, read only: the one whose workflow was saved on the task last, else the last lane
  // the task names, with its conversation alone, once the status says that no lane of the task is open.
  const named = lastLane === null || snapshot === null ? null : { laneKey: lastLane, dag: null };
  // A closed lane the request named comes first, with its workflow only when the one saved is its own.
  const closed =
    pinnedClosed !== null
      ? { laneKey: pinnedClosed, dag: saved?.laneKey === pinnedClosed ? saved.dag : null }
      : area
        ? null
        : (saved ?? named);
  const awaitedLane = snapshot === null && !area && pinnedClosed === null ? requestedLane : null;
  const hasLane = area || closed !== null || awaitedLane !== null;
  const shown = area && open && pinnedClosed === null;
  const takeControl = shown && working !== undefined && working.key === startedKey && seen?.controlled !== true;
  if (watching !== shown) setWatching(shown);
  useLayoutEffect(() => {
    if (seen === undefined) return;
    if (seen.opened !== true) {
      seen.opened = true;
      setOpen(true);
    }
    if (arrived) seen.arrived = true;
    if (ended) seen.ended = true;
    if (takeControl) seen.controlled = true;
  }, [seen, arrived, ended, takeControl]);
  if (!hasLane && thread === undefined) {
    return <>{children}</>;
  }
  const failure = startError !== null && <LaneStartFailed error={startError} />;
  const lane =
    pinnedClosed !== null && closed !== null ? (
      <ClosedLane key={closed.laneKey} laneKey={closed.laneKey} dag={closed.dag} thread={thread} />
    ) : awaitedLane !== null ? (
      <LaneView laneKey={awaitedLane} snapshot={null} error={error} takeControl={false} thread={thread} />
    ) : shownLane !== undefined ? (
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        {failure}
        <LaneView
          laneKey={shownLane.key}
          snapshot={snapshot}
          error={error}
          takeControl={takeControl}
          thread={thread}
        />
      </div>
    ) : starting ? (
      <LaneStarting laneKey={startedKey} />
    ) : ended && startedKey !== null ? (
      <LaneEnded laneKey={startedKey} />
    ) : closed !== null ? (
      <ClosedLane key={closed.laneKey} laneKey={closed.laneKey} dag={closed.dag} thread={thread} />
    ) : (
      failure
    );
  const laneLabel =
    pinnedClosed !== null
      ? t.label(pinnedClosed)
      : awaitedLane !== null
        ? t.label(awaitedLane)
        : shownLane !== undefined
          ? t.label(shownLane.key)
          : closed !== null
            ? t.label(closed.laneKey)
            : startedKey !== null
              ? t.label(startedKey)
              : m.details.sheet.laneTitle;
  const reports = thread !== undefined && (
    <Suspense fallback={null}>
      <TaskThread task={task} thread={thread} jump={jump} />
    </Suspense>
  );
  // The lane's conversation holds the thread's decision and request cards; with no lane the thread fills the area.
  const body = hasLane ? lane : reports;
  if (narrow) {
    const taskPanel = `${id}-task`;
    const lanePanel = `${id}-lane`;
    return (
      <li className="flex min-h-0 flex-1 flex-col">
        {/* The tabs stay in view while the details scroll under them. */}
        <div className="sticky top-0 z-10 bg-card px-4 pt-2">
          <TabList
            role="tablist"
            size="sm"
            className="max-md:[&_[role=tab]]:min-h-11"
            hasDivider
            value={open ? "lane" : "task"}
            onChange={(value) => setOpen(value === "lane")}
          >
            <Tab value="task" label={t.taskTab} panelId={taskPanel} />
            <Tab value="lane" label={t.workTab} panelId={lanePanel} />
          </TabList>
        </div>
        <div id={taskPanel} role="tabpanel" aria-label={t.taskTab} hidden={open}>
          <ul>{children}</ul>
        </div>
        <div id={lanePanel} role="tabpanel" aria-label={t.workTab} data-lane-panel="tab" hidden={!open} className="flex min-h-0 flex-1 flex-col">
          {open && (
            <>
              <LaneTaskHeading task={shownTask} />
              <div className="flex min-h-0 flex-1 flex-col p-4 max-md:py-2">{body}</div>
            </>
          )}
        </div>
      </li>
    );
  }
  return (
    <>
      {!open && (
        <li className="flex justify-end px-4 pt-2">
          <Button
            size="sm"
            variant="secondary"
            icon={<MessagesSquare />}
            label={t.openWork}
            onClick={() => setOpen(true)}
          />
        </li>
      )}
      {children}
      {open &&
        createPortal(
          <aside
            aria-label={hasLane ? laneLabel : t.reportsOf(task)}
            data-lane-panel="view"
            onPointerDown={() => bringToFront("details")}
            onFocus={() => bringToFront("details")}
            className={cn(
              "fixed z-40 flex flex-col overflow-hidden bg-card max-lg:hidden",
              // From the sidebar's edge to the details sheet, which docks against the window's right edge beside it, top to
              // bottom, keeping clear of the status bar and the home indicator.
              "lg:inset-y-0 lg:left-(--sidebar-width) lg:right-(--details-alone-width,var(--details-width)) lg:pt-[env(safe-area-inset-top)] lg:pb-[env(safe-area-inset-bottom)]",
            )}
          >
            <LaneTaskHeading
              task={shownTask}
              label={hasLane ? undefined : t.reportsTab}
              onClose={() => setOpen(false)}
            />
            {/* A column that does not scroll: the lane fills it and its terminal takes the room left. */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">{body}</div>
          </aside>,
          document.body,
        )}
    </>
  );
}
