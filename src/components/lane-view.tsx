import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Keyboard, RefreshCw, SquareTerminal } from "lucide-react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Popover } from "@astryxdesign/core/Popover";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { LaneConversation, useLaneSends } from "@/components/lane-conversation";
import { EndLaneButton, type LaneEnding } from "@/components/lane-end";
import { laneStatus, LaneStatusBadge } from "@/components/lane-status";
import type { TerminalEnding } from "@/components/lane-xterm";
import { age, STALE_AFTER_MS, useNow } from "@/components/supervisor-status-panel";
import { MachineStateIcon, useMachineName } from "@/components/machine-state";
import { toneBadges } from "@/components/task-common";
import { TerminalScreen } from "@/components/terminal-screen";
import type { LaneTerminalCloseReason } from "@/lib/api";
import type { ChatThread } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";
import type {
  SupervisorLane, SupervisorLaneDag, SupervisorLaneQuestion, SupervisorStatusSnapshot,
} from "@/lib/supervisor-status";
import { TERMINAL_BACKGROUND } from "@/lib/terminal-screen";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { openUrl } from "@/web/opener";
import { SessionClosed } from "@/lib/relay/session";
import { ApiFailure } from "@/web/session";

// xterm.js loads with the first lane terminal shown live or taken control of.
const LaneWatch = lazy(() => import("@/components/lane-watch").then((module) => ({ default: module.LaneWatch })));
const ManualTerminal = lazy(() => import("@/components/manual-terminal").then((module) => ({ default: module.ManualTerminal })));
// React Flow loads with the first lane workflow shown: its workflow runs, or the subagents its omo spawned outside them.
const LaneDag = lazy(() => import("@/components/lane-dag").then((module) => ({ default: module.LaneDag })));
/** The room a live terminal fits itself to: all its window (`ScreenSection`) has left under the title bar. */
function LiveTerminalBox({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("min-h-0 flex-1 basis-0 overflow-hidden px-2 py-1.5", className)}>{children}</div>;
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

/** Says that End lane ended the lane, or why it left the lane open or could not tell. */
function EndingNote({ ending }: { ending: LaneEnding }) {
  const m = useMessages();
  const t = m.details.lane;
  if (!(ending instanceof Error) && ending.outcome === "ended") {
    return (
      <p role="status" className="text-xs break-words-keep text-muted-foreground">
        {t.laneEnded}
      </p>
    );
  }
  const text =
    ending instanceof Error
      ? t.endFailed(failureReason(ending, m))
      : (ending.outcome === "unconfirmed" ? t.endUnconfirmed : t.endFailed)(ending.detail);
  return (
    <p role="alert" className="text-xs break-words-keep text-destructive">
      {breakAtHyphens(text)}
    </p>
  );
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
 * Once the lane ended, by its view's End lane (`laneEnded`), which says so itself, or as the server ended control saying
 * its agent exited, which the screen says, the screen offers no control again.
 */
function ManualLaneScreen({
  laneKey,
  laneEnded,
  takeover,
  takenOver,
  takeControl,
  children,
}: {
  laneKey: string;
  laneEnded: boolean;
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
  const ended = laneEnded || (ending?.kind === "closed" && ending.reason === "ended");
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
                  className="max-md:min-h-11"
                  label={takeover ? t.takeOver : t.takeControl}
                  icon={takeover ? <Keyboard /> : <SquareTerminal />}
                  changesData
                  onClick={takeover ? () => setConfirmingTakeover(true) : take}
                />
              )}
              <p className="min-w-0 flex-1 basis-48 text-xs break-words-keep text-muted-foreground">
                {elsewhere ? t.ownerInControlHint : takeover ? t.takeOverHint : t.takeControlHint}
              </p>
            </div>
          )}
          {ending !== null && !laneEnded && (
            <p
              role={ending.kind === "closed" ? "status" : "alert"}
              className={cn("text-xs break-words-keep", ending.kind === "closed" ? "text-muted-foreground" : "text-destructive")}
            >
              {breakAtHyphens(controlEndedText(ending, m))}
            </p>
          )}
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
              className="max-md:min-h-11"
              label={takeover ? t.releaseTakeover : t.releaseControl}
              onClick={() => setControl(null)}
            />
            {takeover && <p className="min-w-0 flex-1 basis-48 text-xs break-words-keep text-muted-foreground">{t.takenOverNote}</p>}
          </div>
        </div>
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
 * The panels of a lane's view: its conversation, its workflow, which holds its workflow runs and subagents, and its
 * terminal. A narrow window shows one of them at a time, chosen in one switch; a wide one shows the workflow on the
 * view's right half and switches between the others on its left (`splitView`). A closed lane's view (`ClosedLane`)
 * has its conversation and its saved workflow, laid out the same way.
 */
type LanePanel = "conversation" | "workflow" | "terminal";

/**
 * The classes of a lane's view on a wide window while the lane has a workflow: a grid of two halves of equal width
 * under a first row that spans both (`col-span-2`), each half taking all the height that row leaves: the panel the
 * switch shows, or a closed lane's conversation, on the left, and the workflow on the right. A grid of the view's own
 * children rather than a row around the two panels, so that the panel on the left stays mounted where it is as the
 * window crosses the narrow width or the workflow comes: the terminal's watch, any control of it, and a draft in the
 * conversation go on.
 */
const splitView = "grid grid-cols-2 grid-rows-[auto_minmax(0,1fr)]";

/**
 * The key that keeps in this browser whether lanes' views show the workflow on a narrow window, the one width whose
 * switch offers it: once it was the panel chosen last there, until another panel is chosen at any width. Any other
 * choice is not kept, as the terminal is chosen per lane.
 */
const workflowShownKey = "toodo-lane-narrow-panel";

/** Whether lanes' views show their workflow on a narrow window, as kept in this browser: once it was chosen last. */
function storedWorkflowShown(): boolean {
  return localStorage.getItem(workflowShownKey) === "workflow";
}

/** Keeps whether lanes' views show the workflow on a narrow window; choosing another panel at any width clears it. */
function storeWorkflowShown(shown: boolean): void {
  if (shown) localStorage.setItem(workflowShownKey, "workflow");
  else localStorage.removeItem(workflowShownKey);
}

/**
 * The switch above a lane's view's panels that shows one of them at a time, `panels`, in the order given: on a
 * narrow window it fills its own line; on a wide one it hugs its choices at the start of the row that ends with the
 * lane's facts, above the panel it shows, which takes the view's left half beside the workflow when the lane has one
 * (`splitView`). It is as tall at every width, the desktop's height.
 */
function PanelSwitch({
  narrow,
  panels,
  value,
  onChange,
}: {
  narrow: boolean;
  panels: readonly { value: LanePanel; label: string }[];
  value: LanePanel;
  onChange: (panel: LanePanel) => void;
}) {
  const t = useMessages().details.lane;
  return (
    <SegmentedControl
      label={t.panelShown}
      size="sm"
      layout={narrow ? "fill" : "hug"}
      className="shrink-0 [&_[role=radio]]:min-h-6"
      value={value}
      onChange={(chosen) => onChange(chosen as LanePanel)}
    >
      {panels.map((panel) => (
        <SegmentedControlItem key={panel.value} value={panel.value} label={panel.label} />
      ))}
    </SegmentedControl>
  );
}

/**
 * A lane's screen as one terminal window: a title bar with the lane's key and the screen's state over the screen, in
 * the terminal's colors. The window is dark in either theme, so it takes the dark theme's tokens (`scheme-dark`): its
 * text, badges, border and scrollbars are a dark terminal's. It takes the height the lane's view leaves it, never less
 * than 10rem, so the view around it does not scroll: only the screen in it does.
 */
function ScreenSection({ laneKey, status, children }: { laneKey: string; status: ReactNode; children: ReactNode }) {
  const t = useMessages().details.lane;
  return (
    <div
      className="flex min-h-40 min-w-0 flex-1 basis-0 flex-col overflow-hidden rounded-md border scheme-dark"
      style={{ backgroundColor: TERMINAL_BACKGROUND }}
    >
      <div
        // One line of h-9, the height the conversation's status line and the workflow's title bar share, so that the
        // panels' header rows match: that of a bar holding a small icon button (1.75rem) and its padding. The title
        // truncates; the status keeps its width.
        className="flex h-9 shrink-0 flex-nowrap items-center justify-between gap-x-2 border-b bg-muted px-2"
      >
        <h5 className="min-w-0 truncate text-xs font-medium text-muted-foreground">
          <span className="sr-only">{t.screen} </span>
          {laneKey}
        </h5>
        {status}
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
          {breakAtHyphens(
            problem.reason === "refused" ? t.watchRefused(failureReason(problem.error, m)) : t.watchEnded[problem.reason],
          )}
        </p>
        <Button size="sm" variant="secondary" className="max-md:min-h-11" label={t.reconnect} icon={<RefreshCw />} onClick={() => reconnect(true)} />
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
export function hasWorkflow(dag: SupervisorLaneDag): boolean {
  return dag.runs.length > 0 || (dag.tasks?.length ?? 0) > 0;
}

/**
 * The workflow `lane` has to draw: its workflow runs and the subagents its omo spawned outside them, once it reported
 * any of either, whatever its status; `null` before that, and for a read that failed, which shows nothing.
 */
export function laneWorkflow(lane: SupervisorLane): SupervisorLaneDag | null {
  const { dag } = lane;
  return dag !== undefined && dag !== null && !("error" in dag) && hasWorkflow(dag) ? dag : null;
}

/**
 * A lane's workflow, `dag`, drawn as one graph (`LaneDag`), which loads React Flow with the first one shown; filling
 * (`fill`), it takes the height it is given, as a lane's view has it on the right half of a wide window, or on a
 * narrow one while its switch shows the workflow.
 */
function LaneWorkflow({ dag, fill = false }: { dag: SupervisorLaneDag; fill?: boolean }) {
  return (
    <Suspense fallback={null}>
      <LaneDag dag={dag} fill={fill} />
    </Suspense>
  );
}

/**
 * The terminal panel of an open lane's view: the lane's conversation, where the owner messages the lane, with the
 * task's decisions and requests among its entries (`LaneConversation`, `thread`), or `children`, the lane's terminal,
 * kept for debugging, whichever its view shows (`terminal`).
 * Its view offers the choice between the two (`onTerminalChange`) in the switch above its panels, with its workflow
 * on a narrow window when it has one (a wide one shows the workflow beside this panel), so that the panel's box
 * begins at the top of the room the switch leaves. The conversation's composer answers the question prompt the lane
 * waits on (`question`), or opens the terminal to answer one the status does not list (`asking`). While the
 * conversation shows, the terminal stays mounted, hidden, so that its watch and any control of it go on; the
 * conversation is mounted only while it shows here, so it is read just while someone looks at it, and what was typed
 * in its composer and not sent, and the texts sent from it that the lane's copy has not replaced yet (`useLaneSends`),
 * are kept here, so that they outlive a look at the terminal; `initialDraft` is what was typed before the status listed
 * the lane. `direct` and `focusComposer` go to the conversation as they are. While a narrow window's view
 * shows the workflow, this panel stays mounted, hidden, the conversation with it. Callers key it by lane.
 */
function TerminalOrConversation({
  laneKey,
  working,
  asking,
  question,
  questionInForm,
  takeover,
  thread,
  direct,
  focusComposer,
  initialDraft,
  terminal,
  onTerminalChange,
  children,
}: {
  laneKey: string;
  working: boolean;
  asking: boolean;
  question: SupervisorLaneQuestion | undefined;
  questionInForm: boolean;
  takeover: boolean;
  thread: ChatThread | undefined;
  direct: boolean;
  focusComposer: boolean;
  initialDraft: string;
  terminal: boolean;
  onTerminalChange: (terminal: boolean) => void;
  children: ReactNode;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const sends = useLaneSends(laneKey);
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
          questionInForm={questionInForm}
          takeover={takeover}
          draft={draft}
          onDraftChange={setDraft}
          sends={sends}
          direct={direct}
          focusComposer={focusComposer}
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
 * The view shows the lane's panels at their full height, chosen in one switch above them (`PanelSwitch`), which
 * offers, in this order: the lane's conversation, where the owner messages the lane, until the lane closes; on a
 * narrow window (`useNarrow`), its workflow while it has one; and its terminal, for debugging until the lane closes.
 * A narrow window shows the panel chosen alone. A wide one, while the lane has a workflow, splits the view into two
 * halves of equal width (`splitView`): the panel chosen on the left and the workflow, always, on the right; without
 * a workflow, the panel chosen takes the whole width. The conversation shows first for each lane unless, on a narrow
 * window, the workflow was chosen last in this browser (`toodo-lane-narrow-panel`), as the terminal is chosen per
 * lane and not kept, or unless the view takes control of the lane's terminal as it first shows it (`takeControl`,
 * below): then the terminal does. A closed lane shows its terminal in the conversation's place, and a switch with
 * one panel to offer does not show. The conversation includes cards and answers from `thread`.
 * Until the first snapshot comes (`snapshot` is `null`), the view shows the lane's conversation alone, as an open
 * lane's whose status is not known yet (`LaneConversation`'s `opening`), with the error, if any, under it: none of the
 * lane's facts, no terminal, and no switch to it. What was typed in its composer and not sent is kept here, for the
 * lane it was typed for, and stays in the composer once the snapshot shows the lane. A lane the owner just opened to
 * work in without a task (`justOpened`) shows so until the status lists it, its composer focused and taking files.
 * The terminal's status line says how old the snapshot is: of the screen it read when that is what shows, of the
 * status otherwise; a stale snapshot or an error shows in its place, and beside the Live badge too, which states
 * no age.
 * The supervisor reads screens only while a panel follows the status with `watch`, so whoever shows
 * this view follows it so (see `useSupervisorStatus`). A working lane's terminal can be typed into (`ManualLaneScreen`):
 * a web-manual lane's, or an autopilot lane's once the owner takes it over. `takeControl` takes control of a web-manual
 * lane's terminal as the view first shows it.
 * End lane, at the end of the row of the lane's facts, ends the lane until it is closed, whatever its status, once the
 * owner confirms it (`EndLaneButton`); how that went shows under the row, and one that did not end may be tried again.
 * The view fills its container's height and does not scroll: the lane's facts and the switch keep their height, and
 * each panel shown takes the room under them, in its own half when the view splits; the terminal's window takes what
 * its controls leave, and the workflow fills its own (`LaneDag`'s `fill`). On a wide window the switch starts the
 * row that ends with the lane's facts, across both halves, so that the two halves' boxes and their header rows begin
 * level; on a narrow one the lane's title, status and facts fold into one summary line that unfolds them, with the
 * switch on a line of its own under it. The terminal, while it does not show, stays mounted, hidden, so that its
 * watch and any control of it go on, and so does the conversation while a narrow window's workflow shows, so that a
 * draft in it survives; there the workflow is drawn only while it shows, as a graph laid out with no room would have
 * to fit itself to the room all over again once it shows.
 */
export function LaneView({
  laneKey,
  snapshot,
  error,
  takeControl = false,
  justOpened = false,
  thread,
}: {
  laneKey: string;
  snapshot: SupervisorStatusSnapshot | null;
  error: string | null;
  takeControl?: boolean;
  justOpened?: boolean;
  thread?: ChatThread;
}) {
  const m = useMessages();
  const t = m.details.lane;
  const now = useNow();
  const narrow = useNarrow();
  const [workflowShown, setWorkflowShown] = useState(storedWorkflowShown);
  // How End lane went, and the lane it was asked for.
  const [laneEnding, setLaneEnding] = useState<{ laneKey: string; ending: LaneEnding } | null>(null);
  // Whether the terminal's panel shows the terminal rather than the conversation, and the lane that was chosen for.
  const [terminalChoice, setTerminalChoice] = useState<{ laneKey: string; terminal: boolean } | null>(null);
  // What was typed in the conversation's composer and not sent while the first snapshot is awaited, and the lane it was
  // typed for; once the snapshot shows the lane, its terminal's panel keeps its own (`TerminalOrConversation`).
  const [awaitedDraft, setAwaitedDraft] = useState({ laneKey, text: "" });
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
          direct={justOpened}
          focusComposer={justOpened}
          onShowTerminal={() => setTerminalChoice({ laneKey, terminal: true })}
        />
        {error !== null && (
          <p role="alert" className="break-words-keep text-destructive">
            {breakAtHyphens(error)}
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
  // control of it as it first shows it, even if the workflow was chosen last; another lane's choice does not carry
  // over.
  const startOnTerminal = working && lane.webManual === true && takeControl;
  if (terminalChoice?.laneKey !== lane.key) {
    setTerminalChoice({ laneKey: lane.key, terminal: startOnTerminal });
    if (startOnTerminal) setWorkflowShown(false);
  }
  const terminal = terminalChoice?.laneKey === lane.key ? terminalChoice.terminal : startOnTerminal;
  const chooseTerminal = (shown: boolean) => setTerminalChoice({ laneKey: lane.key, terminal: shown });
  const ending = laneEnding?.laneKey === lane.key ? laneEnding.ending : null;
  const ended = ending !== null && !(ending instanceof Error) && ending.outcome === "ended";
  const endButton = status !== "closed" && !ended && (
    <EndLaneButton
      key={lane.key}
      lane={lane}
      lanes={snapshot.lanes}
      onEnding={(next) => setLaneEnding(next === null ? null : { laneKey: lane.key, ending: next })}
    />
  );
  const endingNote = ending !== null && <EndingNote ending={ending} />;
  const snapshotAge = age(now - snapshot.at, panel);
  const statusLine = (label: string | null) => (
    <p role="status" className={cn("text-xs", stale ? "text-destructive" : "text-muted-foreground")}>
      {[label, error].filter((part) => part !== null).join(" ")}
    </p>
  );
  const recentScreen = working && lane.screen !== null && !("error" in lane.screen);
  const dag = laneWorkflow(lane);
  // A wide window shows the workflow on the view's right half (`splitView`); a narrow one offers it in the switch.
  const split = dag !== null && !narrow;
  // The switch offers the conversation until the lane closes, the workflow on a narrow window while there is one, and
  // the terminal.
  const panels: { value: LanePanel; label: string }[] = [
    ...(status === "closed" ? [] : [{ value: "conversation" as const, label: t.conversation.title }]),
    ...(dag === null || !narrow
      ? []
      : [{ value: "workflow" as const, label: dag.runs.length > 0 ? t.dag.title : t.subagents.title }]),
    { value: "terminal", label: status === "closed" ? t.terminal : t.terminalDebug },
  ];
  const shown: LanePanel =
    narrow && dag !== null && workflowShown
      ? "workflow"
      : status === "closed" || terminal
        ? "terminal"
        : "conversation";
  const show = (panel: LanePanel) => {
    storeWorkflowShown(panel === "workflow");
    setWorkflowShown(panel === "workflow");
    if (panel !== "workflow") chooseTerminal(panel === "terminal");
  };
  const panelSwitch = panels.length > 1 && (
    <PanelSwitch narrow={narrow} panels={panels} value={shown} onChange={show} />
  );
  const updated = statusLine(stale ? panel.stale(snapshotAge) : (recentScreen ? t.screenAge : t.statusAge)(snapshotAge));
  const warning = stale || error !== null ? statusLine(stale ? panel.stale(snapshotAge) : null) : null;
  // The snapshot reads the screen of a working lane only.
  const recent = !working ? (
    <p className="px-2 py-1.5 text-muted-foreground">{t.noScreen}</p>
  ) : lane.screen === null ? (
    <p className="px-2 py-1.5 text-muted-foreground">{panel.readingScreen}</p>
  ) : "error" in lane.screen ? (
    <p role="alert" className="px-2 py-1.5 break-words-keep text-destructive">
      {breakAtHyphens(panel.screenFailure(lane.screen.error))}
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
      role="region"
      aria-label={t.label(lane.key)}
      className={cn("min-h-0 flex-1 gap-4 text-sm max-md:gap-2", split ? splitView : "flex flex-col")}
    >
      {/* On a wide window one row holds the switch at its start and the lane's status badge, which opens its facts,
          at its end, across both halves when the view splits. On a narrow window the badge fills its row as the
          lane's summary line, and the switch fills a line of its own under it. The switch sits above the panels, so
          that each panel's box begins at the top of the room it leaves. */}
      {narrow ? (
        <>
          <div className="flex min-w-0 shrink-0 items-center gap-2">
            <LaneFacts lane={lane} machine={machine} machineCount={snapshot.machines?.length ?? 0} className="flex-1" />
            {endButton}
          </div>
          {endingNote}
          {panelSwitch}
        </>
      ) : (
        <div className={cn("flex min-w-0 shrink-0 flex-col gap-2", split && "col-span-2")}>
          <div className="flex min-w-0 items-center gap-2">
            {panelSwitch}
            <LaneFacts lane={lane} machine={machine} machineCount={snapshot.machines?.length ?? 0} className="ml-auto" />
            {endButton}
          </div>
          {endingNote}
        </div>
      )}
      {/* The conversation and the terminal, on the left half when the view splits, hidden rather than unmounted while
          a narrow window's workflow shows, so that the terminal's watch, any control of it, and a draft in the
          conversation go on. */}
      <div hidden={shown === "workflow"} className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
        {status === "closed" ? (
          screen
        ) : (
          <TerminalOrConversation
            key={lane.key}
            laneKey={lane.key}
            working={working}
            asking={lane.asking === true}
            question={lane.question}
            questionInForm={lane.questionInForm === true}
            takeover={lane.takeover === true}
            thread={thread}
            direct={lane.workspace !== undefined}
            focusComposer={justOpened}
            initialDraft={awaitedDraft.laneKey === lane.key ? awaitedDraft.text : ""}
            terminal={terminal}
            onTerminalChange={chooseTerminal}
          >
            {working ? (
              <ManualLaneScreen
                key={lane.key}
                laneKey={lane.key}
                laneEnded={ended}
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
      {/* The workflow: on the right half when the view splits, else drawn only while the switch shows it. */}
      {dag !== null && (split || shown === "workflow") && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <LaneWorkflow dag={dag} fill />
        </div>
      )}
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
              {lane.progress !== null && <Fact label={t.progress}>{breakAtHyphens(lane.progress)}</Fact>}
              {lane.prUrl !== undefined && (
                <Fact label={t.links}>
                  <span className="flex flex-wrap gap-x-3 gap-y-1">
                    <LaneLink label={t.pullRequest} url={lane.prUrl} />
                  </span>
                </Fact>
              )}
              <Fact label={t.key}>{breakAtHyphens(lane.key)}</Fact>
              {lane.omoSession !== undefined && <Fact label={t.omoSession}>{breakAtHyphens(lane.omoSession)}</Fact>}
              {multipleMachines && (
                <Fact label={t.machine}>
                  {breakAtHyphens(machineName(lane.machine, machine))}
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
              {lane.model !== null && <Fact label={t.model}>{breakAtHyphens(lane.model)}</Fact>}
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
          {multipleMachines && (
            <span className="flex max-w-36 shrink-0 items-center gap-1 text-xs text-muted-foreground">
              <span className="min-w-0 truncate">{machineName(lane.machine, machine)}</span>
              {machine && <MachineStateIcon state={machine.state} label={m.app.machines.states[machine.state]} tooltip={false} />}
            </span>
          )}
          <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </button>
      </Popover>
    </div>
  );
}

/**
 * A closed lane (`ClosedLane`), with no terminal or control of the lane: the view the Agents page's lane screen shows
 * of a finished lane, its conversation with cards and answers from `thread` and a composer for a new lane, beside the
 * workflow it saved as it closed when `dag` is given. It fills its container's height. Callers key it by lane.
 */
export function LoneLane({
  laneKey,
  dag = null,
  thread,
  direct = false,
}: {
  laneKey: string;
  dag?: SupervisorLaneDag | null;
  thread?: ChatThread;
  /** The owner opened it in a workspace without a task: no lane continues it, so it has no composer. */
  direct?: boolean;
}) {
  return <ClosedLane laneKey={laneKey} dag={dag} thread={thread} direct={direct} />;
}

/**
 * A closed lane of the task, `laneKey`: its key, a note that it is closed, and its conversation as its runner reads it
 * (`LaneConversation`, `closed`), with no terminal, but with cards and answers from `thread` and a composer whose
 * message starts a new lane that continues this one. When the lane saved its workflow runs and the subagents its omo
 * spawned outside them as it closed, `dag`, which holds at least one of either (`useSavedLaneDag`), the view lays the
 * conversation and the graph out as an open lane's view does (`LaneView`), each at its full height: on a wide window
 * side by side, in two halves of equal width (`splitView`), the conversation on the left and the workflow on the right,
 * with no switch; on a narrow one one at a time, under a switch (`PanelSwitch`) that offers the conversation, then the
 * workflow, and shows the conversation unless the workflow was chosen last in this browser (`toodo-lane-narrow-panel`).
 * There the conversation stays mounted, hidden, while the workflow shows, which fills the room and is drawn only while
 * it shows. Without a workflow, the conversation takes the view's room, with no switch. Callers key it by lane.
 */
function ClosedLane({
  laneKey,
  dag,
  thread,
  direct,
}: {
  laneKey: string;
  dag: SupervisorLaneDag | null;
  thread?: ChatThread;
  direct: boolean;
}) {
  const t = useMessages().details.lane;
  const narrow = useNarrow();
  const [workflowShown, setWorkflowShown] = useState(storedWorkflowShown);
  // A wide window shows the workflow on the view's right half (`splitView`); a narrow one offers it in the switch.
  const split = dag !== null && !narrow;
  const shown: LanePanel = narrow && dag !== null && workflowShown ? "workflow" : "conversation";
  const show = (panel: LanePanel) => {
    storeWorkflowShown(panel === "workflow");
    setWorkflowShown(panel === "workflow");
  };
  return (
    <section
      role="region"
      aria-label={t.label(laneKey)}
      className={cn("min-h-0 flex-1 gap-4 text-sm", split ? splitView : "flex flex-col")}
    >
      <div className={cn("flex shrink-0 flex-col gap-2", split && "col-span-2")}>
        <h4 className="font-medium wrap-anywhere">{laneKey}</h4>
        <p className="break-words-keep text-muted-foreground">{direct ? t.closedDirectNote : dag === null ? t.closedConversationNote : t.closedNote}</p>
      </div>
      {dag !== null && narrow && (
        <PanelSwitch
          narrow
          panels={[
            { value: "conversation", label: t.conversation.title },
            { value: "workflow", label: dag.runs.length > 0 ? t.dag.title : t.subagents.title },
          ]}
          value={shown}
          onChange={show}
        />
      )}
      {/* On the left half when the view splits, and hidden rather than unmounted while a narrow window's workflow
          shows, so that the conversation does not load again. */}
      <div hidden={shown === "workflow"} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <LaneConversation laneKey={laneKey} closed thread={thread} direct={direct} />
      </div>
      {/* The workflow: on the right half when the view splits, else drawn only while the switch shows it. */}
      {dag !== null && (split || shown === "workflow") && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <LaneWorkflow dag={dag} fill />
        </div>
      )}
    </section>
  );
}
