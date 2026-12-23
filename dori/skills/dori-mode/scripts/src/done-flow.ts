/**
 * The done flow: a lane's done claim and its objection (done-claim.ts), its close (done-close.ts), the watcher that
 * settles claims (done-watch.ts), and the follow-up after a close (done-finish.ts). This module holds the types they
 * share.
 */
import type { ManualLaneEnd } from "../../../../../src/lib/api.ts";
import type { GitHubApi, GitHubTokens } from "./github-types.ts";
import type { DoriConfig } from "./config.ts";
import type { Lane, Registry } from "./registry.ts";
import type { Clock, Runner } from "./run.ts";
import type { OperationStore } from "./operations.ts";
import type { SignalIo } from "./signals.ts";
import type { EventMeta } from "./supervise-journal.ts";
import type { LaneOps, PaneRef } from "./lane-ops.ts";
import type { TaskBlocker, TaskFinisher } from "./task-finish.ts";
import type { WorkspaceEntry } from "./runner/protocol.ts";
import type { Tunables } from "./tunables.ts";
import type { AutoReportPost } from "./auto-report.ts";
import type { LaneTaskWriter } from "./lane-toodo.ts";
import type { ToodoCapabilities } from "./toodo-client.ts";

export { eventText, claimEventId, claimBindings, claimDone, withdrawClaim, objectDone, unpushedWork } from "./done-claim.ts";
export { closedEvent, CLOSE_ACTION, closeRunning, closeLane, cancelledReason, resumeOperations, laneMeta } from "./done-close.ts";
export type { CloseOptions } from "./done-close.ts";
export { readClaimedPulls, watchTick } from "./done-watch.ts";
export type { ClaimedPullRead } from "./done-watch.ts";
export { finishSupervisorClose, laneMerges, closedLaneRead, finishClosedTask, mergeConfirmed, finishedReason } from "./done-finish.ts";

export type FlowDeps = {
  readonly manualLaneEnded?: (end: ManualLaneEnd, cause: "owner" | "exited") => void;
  readonly newFileRunId?: () => string;
  readonly fileNote?: (id: string, line: string) => void;
  readonly run: Runner;
  readonly clock: Clock;
  readonly registry: Registry;
  readonly config: DoriConfig;
  /** Built-in timings, notices and policies (tunables.ts); production passes BUILT_IN. */
  readonly tunables: Tunables;
  /** Every lane operation, through the lane's runner (lane-ops.ts). */
  readonly ops: LaneOps;
  readonly exists?: (path: string) => boolean;
  /** PATH lookup for laneSandbox.command; absent uses Bun.which. */
  readonly which?: (cmd: string) => string | null;
  /** The home directory whose Toodo root judges a local --cwd (launch.ts); absent uses os.homedir(). */
  readonly home?: string;
  /** The host OS, as `process.platform` names it; absent uses process.platform. Tests pass "win32" for Windows. */
  readonly platform?: string;
  /** The OS runner `label` last reported (Windows runners run lanes unsandboxed); absent reads the hub's runners table. */
  readonly runnerOs?: (label: string) => string | undefined;
  /** The lane worktree root runner `label` last reported; absent reads the hub's runners table. */
  readonly runnerWorktreeRoot?: (label: string) => string | undefined;
  /** Whether runner `label` last reported it can drive a browser (undefined: never reported); absent reads the hub's runners table. */
  readonly runnerBrowser?: (label: string) => boolean | undefined;
  /** The runner labels whose last report says they can drive a browser; absent reads the hub's runners table. */
  readonly browserMachines?: () => readonly string[];
  /** The checkouts runner `label` last reported (declared, then detected); absent reads the hub's runners table. */
  readonly runnerCheckouts?: (label: string) => readonly WorkspaceEntry[];
  /** What the Toodo server's tools take (a launch decides a conversation lane on it); absent probes tunables.toodoWriter. */
  readonly toodoCapabilities?: () => Promise<ToodoCapabilities>;
  readonly signalIo?: SignalIo;
  /**
   * GitHub's REST API with the toodo.dev App's installation tokens (github-api.ts), which the supervisor Worker builds
   * on the host's token broker. Absent (no host, `dori watch`), nothing reads or writes GitHub: the call sites report
   * GitHub as unavailable.
   */
  readonly github?: GitHubApi;
  /** The installation token provider behind `github`, for a lane's `dori git-credential` push token (lane-pr.ts). */
  readonly githubTokens?: GitHubTokens;
  /** The operation rows; absent opens the configured store per call. */
  readonly operations?: OperationStore;
  /**
   * The supervisor's answer to "has the lead received this journaled event" (a claim's window start). Absent (`dori watch`,
   * which hands its lines to stdout) an event counts as received once it is handed over.
   */
  readonly leadDelivered?: (eventId: string) => boolean;
  /**
   * The supervisor's follow-up of a lane that closed after its merge (task-finish.ts): completes its Toodo task and
   * appends the merge to its report. Absent (`dori watch`), a close carries no `toodo=` tag and the lead finishes the task.
   */
  readonly finishTask?: TaskFinisher;
  /**
   * Records a blocker note on the Toodo task of an autopilot lane that closed cancelled or whose task finishTask could
   * not complete (task-finish.ts taskBlocker). Absent, the failure line goes to the lead with nothing written.
   */
  readonly blockTask?: TaskBlocker;
  /**
   * Records a lane's status changes (done claim, objection, pause, resume) on its Toodo task (lane-toodo.ts
   * recordLaneTransition). Absent, a ToodoWriter on tunables.toodoWriter.
   */
  readonly laneTaskWriter?: LaneTaskWriter;
  /**
   * D11 close hold (review-gate.ts ReviewGate.holdsLane; only PRs of repos in config `review.repos`, reviewEnabledFor,
   * hold for review): true while a review of a PR the lane's claim binds is pending,
   * so the watcher neither closes nor objects to the lane (nor queues its worktrees), past closeAfterMin and
   * mergeWaitMaxMin too, until every bound PR reads merged. Absent (`dori watch`), nothing is held.
   */
  readonly reviewHold?: (lane: Lane) => Promise<boolean>;
  /** Supervisor only: the claim checks already made and the PR and review observations that invalidate them. */
  readonly claimChecks?: Map<string, string>;
  readonly claimRevision?: (lane: Lane) => string;
  /**
   * The supervisor's auto report of a clean done claim of a lane config `autoReport` covers (auto-report.ts): the claim is
   * posted to the owner and handed to the lead as digest LANE_DONE_AUTO_REPORTED instead of urgent LANE_DONE_CLAIMED.
   * Absent (`dori watch`), every claim goes to the lead.
   */
  readonly autoReport?: AutoReportPost;
};

/**
 * The pane reads a sweep makes: the supervisor round's cached view (sweep-view.ts), else the lane facade itself. Both
 * reach a pane only through its machine's runner.
 */
export type LaneReads = {
  readonly panes: LaneOps["panes"];
  readonly status: LaneOps["status"];
  readonly screen: (ref: PaneRef, lines: number) => Promise<string>;
};

/** Hands a line over; `id` is its journal id when the line has a stable one (else the supervisor assigns one). */
export type Emit = (line: string, id?: string, meta?: EventMeta) => Promise<void>;
