// Asking Dori's lead for the summary of a reviewed period. The web app calls the core (`GET` and `POST
// /api/supervisor/review-summary`); the core keeps when each summary was asked for, so one is asked for once, and hands
// the order to the host, and the host to the supervisor Worker, which wakes the lead. The lead saves the summary with the
// MCP tool `save_review_summary`, which settles the request.
// It imports types only: the server, the host, the web app, and the supervisor in `dori/` all import this file.
import type { ReviewPeriodKind, Timestamp, WorkspaceId } from "./api.ts";

export const REVIEW_SUMMARY_PATH = "/api/supervisor/review-summary";

/** How long the lead has to save a summary before its request counts as failed, in seconds. */
export const REVIEW_SUMMARY_DEADLINE_SEC = 600;

/** A summary the lead is to write, with its days resolved in the review time zone. */
export type ReviewSummaryOrder = {
  readonly period: ReviewPeriodKind;
  /** The first and last day, as `YYYY-MM-DD`. */
  readonly from: string;
  readonly to: string;
  /** `null` for the summary of all workspaces. */
  readonly workspaceId: WorkspaceId | null;
  readonly requestedAt: Timestamp;
};

/** Whether the supervisor took the order, or why not. */
export type ReviewSummaryOrderReply = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** The unanswered request for a period's summary: `failed` once the deadline passed without one. */
export type ReviewSummaryPending = {
  readonly requestedAt: Timestamp;
  readonly state: "writing" | "failed";
  /** Seconds until a `writing` request fails, on the server's clock; 0 once `failed`. */
  readonly secondsLeft: number;
};

export type ReviewSummaryStatus = {
  /** Whether the supervisor runs, so a summary can be asked for now. */
  readonly connected: boolean;
  /** `null` when none was asked for, or the last one asked for was saved. */
  readonly pending: ReviewSummaryPending | null;
};

export type ReviewSummaryStatusReply =
  | { readonly ok: true; readonly status: ReviewSummaryStatus }
  | { readonly ok: false; readonly error: string };
