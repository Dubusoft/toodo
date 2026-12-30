// Messages between the host (main thread) and the supervisor Worker. Both sides import this file, so it holds types
// and constants only: the Worker entry lives in dori/ and must not pull host code onto its thread.
import type {
  LaneMachinesReply, LaneMachinesRequest, LaneTerminalOutput, LaneTerminalReply, LaneTerminalRequest, LaneEnd, LaneEndCause, LaneEnded, LaneEndReply, ManualLaneDiscard, ManualLaneDiscardReply, ManualLaneStage, ManualLaneStageReply,
  ServerUpdateStatus, TaskLanesReply, TaskLanesRequest,
} from "../../src/lib/api.ts";
import type {
  LaneAnswerReply, LaneAnswerRequest, LaneCommandsReply, LaneCommandsRequest, LaneConversationReply, LaneConversationRequest, LaneDirReply, LaneDirRequest, LaneFileReply, LaneFileRequest,
  LaneSendReply, LaneSendRequest, LaneToolOutputReply, LaneToolOutputRequest,
} from "../../src/lib/lane-conversation.ts";
import type { MachineJob, MachineReply, MachineRequest } from "../../src/lib/machines.ts";
import type { GitHubEvent } from "../../src/lib/remote-access.ts";
import type { ReviewSummaryOrder, ReviewSummaryOrderReply } from "../../src/lib/review-summary-request.ts";
import type { ScheduleReply, ScheduleRequest } from "../../src/lib/supervisor-schedules.ts";

/** How often the Worker reports that its event loop still runs. */
export const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * A GitHub change toodo.dev queued for this server, reduced to what says which PR, commit or branch to read again. It is
 * only a signal: the supervisor reads GitHub itself before acting, so a lost or forged one only delays a reaction.
 */
export type GitHubSignal = Pick<GitHubEvent, "event" | "repo" | "number" | "headSha" | "ref">;

/** The server's own update, read or started from the app: `status` reads it, `start` starts the supervisor's update now. */
export type ServerUpdateRequest = { readonly op: "status" } | { readonly op: "start" };
/** The update as it stands after the request, and for `start` whether this request started it (false: one already ran). */
export type ServerUpdateReply =
  | { readonly ok: true; readonly update: ServerUpdateStatus; readonly started?: boolean }
  | { readonly ok: false; readonly error: string };

/**
 * Host to Worker: shut down and post `stopped` once done; or apply a scheduled-jobs, review summary, machines,
 * manual-lane or web terminal request and answer with its `id`. `github-events` is unanswered: one page of the GitHub
 * event queue the host read, sent after every successful read, an empty one included, so the Worker also learns that
 * the queue is being followed.
 */
export type HostToWorker =
  | { readonly type: "stop" }
  | { readonly type: "github-events"; readonly events: readonly GitHubSignal[] }
  | { readonly type: "schedules"; readonly id: number; readonly request: ScheduleRequest }
  | { readonly type: "review-summary"; readonly id: number; readonly order: ReviewSummaryOrder }
  | { readonly type: "machines"; readonly id: number; readonly request: MachineRequest }
  | { readonly type: "server-update"; readonly id: number; readonly request: ServerUpdateRequest }
  | LaneHostToWorker;

/** Host to Worker for manual lanes and their web terminals, each answered with its `id` under the same `type`. */
export type LaneHostToWorker =
  | { readonly type: "manual-start"; readonly id: number; readonly request: ManualLaneStage }
  | { readonly type: "lane-machines"; readonly id: number; readonly request: LaneMachinesRequest }
  | { readonly type: "manual-discard"; readonly id: number; readonly request: ManualLaneDiscard }
  | { readonly type: "lane-end"; readonly id: number; readonly request: LaneEnd }
  | { readonly type: "task-lanes"; readonly id: number; readonly request: TaskLanesRequest }
  | { readonly type: "lane-terminal"; readonly id: number; readonly request: LaneTerminalRequest }
  | { readonly type: "lane-conversation"; readonly id: number; readonly request: LaneConversationRequest }
  | { readonly type: "lane-tool-output"; readonly id: number; readonly request: LaneToolOutputRequest }
  | { readonly type: "lane-dir"; readonly id: number; readonly request: LaneDirRequest }
  | { readonly type: "lane-commands"; readonly id: number; readonly request: LaneCommandsRequest }
  | { readonly type: "lane-file"; readonly id: number; readonly request: LaneFileRequest }
  | { readonly type: "lane-send"; readonly id: number; readonly request: LaneSendRequest }
  | { readonly type: "lane-answer"; readonly id: number; readonly request: LaneAnswerRequest };

/**
 * Worker to host; `machine-job` is unasked: a machines job's latest state, sent while it runs and once it ends.
 * `lane-terminal-output` is unasked too: an attached web terminal lease's output, then its end.
 */
export type LaneEndedMessage = LaneEnded & { readonly type: "lane-ended"; readonly cause: LaneEndCause };

export type WorkerToHost =
  | { readonly type: "ready" }
  | { readonly type: "heartbeat" }
  | { readonly type: "stopped" }
  | { readonly type: "schedules"; readonly id: number; readonly reply: ScheduleReply }
  | { readonly type: "review-summary"; readonly id: number; readonly reply: ReviewSummaryOrderReply }
  | { readonly type: "machines"; readonly id: number; readonly reply: MachineReply }
  | { readonly type: "machine-job"; readonly job: MachineJob }
  | { readonly type: "server-update"; readonly id: number; readonly reply: ServerUpdateReply }
  | { readonly type: "manual-start"; readonly id: number; readonly reply: ManualLaneStageReply }
  | { readonly type: "lane-machines"; readonly id: number; readonly reply: LaneMachinesReply }
  | { readonly type: "manual-discard"; readonly id: number; readonly reply: ManualLaneDiscardReply }
  | { readonly type: "lane-end"; readonly id: number; readonly reply: LaneEndReply }
  | { readonly type: "task-lanes"; readonly id: number; readonly reply: TaskLanesReply }
  | LaneEndedMessage
  | { readonly type: "lane-terminal"; readonly id: number; readonly reply: LaneTerminalReply }
  | { readonly type: "lane-conversation"; readonly id: number; readonly reply: LaneConversationReply }
  | { readonly type: "lane-tool-output"; readonly id: number; readonly reply: LaneToolOutputReply }
  | { readonly type: "lane-dir"; readonly id: number; readonly reply: LaneDirReply }
  | { readonly type: "lane-commands"; readonly id: number; readonly reply: LaneCommandsReply }
  | { readonly type: "lane-file"; readonly id: number; readonly reply: LaneFileReply }
  | { readonly type: "lane-send"; readonly id: number; readonly reply: LaneSendReply }
  | { readonly type: "lane-answer"; readonly id: number; readonly reply: LaneAnswerReply }
  | { readonly type: "lane-terminal-output"; readonly output: LaneTerminalOutput };
