// Asking Dori's lead for the summary of a reviewed period: `GET /api/supervisor/review-summary` says whether one was
// asked for and `POST` asks for it. The core keeps when each was asked for and the host (host/src/main.ts) hands the
// order to the supervisor Worker, which wakes the lead. The lead saves the summary with the MCP tool
// `save_review_summary`, which ends the request. A server without the supervisor answers `connected: false`, and 503 to
// `POST`.

import {
  REVIEW_SUMMARY_DEADLINE_SEC,
  type ReviewSummaryOrder,
  type ReviewSummaryOrderReply,
  type ReviewSummaryPending,
  type ReviewSummaryStatusReply,
} from "../../../src/lib/review-summary-request.ts";
import { CommandError } from "../commands/errors.ts";
import { reviewSummaryPeriod, type ReviewSummaryPeriod } from "../commands/review-summaries.ts";
import { ArgumentError } from "../mcp/args.ts";
import { reviewSummaryRequestedAt, setReviewSummaryRequest } from "../storage/review-summary-requests.ts";
import type { Storage } from "../storage/storage.ts";
import { json } from "../surface/auth.ts";
import { REQUEST_LIMIT } from "./machines.ts";
import { reviewSummaryRequest } from "./rpc.ts";
import type { Services } from "./services.ts";

export type ReviewSummaryBridge = {
  /** Whether the supervisor runs, so it can take an order now. */
  connected(): boolean;
  /** Hands an order to the supervisor and resolves with its answer; rejects when it cannot. */
  request(order: ReviewSummaryOrder): Promise<ReviewSummaryOrderReply>;
};

const refused = (status: number, error: string): Response =>
  json(status, { ok: false, error } satisfies ReviewSummaryStatusReply);

/** The period and workspace `read` gives, with its days in the review time zone, or the answer that refuses them. */
function periodOf(storage: Storage, read: () => unknown): ReviewSummaryPeriod | Response {
  try {
    return reviewSummaryPeriod(storage, reviewSummaryRequest(read()));
  } catch (error) {
    if (error instanceof CommandError) return refused(error.kind === "internal" ? 500 : 400, error.message);
    if (error instanceof ArgumentError || error instanceof SyntaxError) {
      return refused(400, `the request is not a review summary request: ${error.message}`);
    }
    throw error;
  }
}

function pendingOf(storage: Storage, period: ReviewSummaryPeriod): ReviewSummaryPending | null {
  const now = storage.now();
  const requestedAt = reviewSummaryRequestedAt(storage.db, period, now);
  if (requestedAt === null) return null;
  const secondsLeft = Math.max(0, requestedAt + REVIEW_SUMMARY_DEADLINE_SEC - now);
  return { requestedAt, state: secondsLeft > 0 ? "writing" : "failed", secondsLeft };
}

const answer = (bridge: ReviewSummaryBridge | null, pending: ReviewSummaryPending | null): Response =>
  json(200, { ok: true, status: { connected: bridge?.connected() ?? false, pending } } satisfies ReviewSummaryStatusReply);

/** `GET /api/supervisor/review-summary`: the open request of the period and workspace the query names. */
export function status({ storage }: Services, bridge: ReviewSummaryBridge | null, query: URLSearchParams): Response {
  const workspace = query.get("workspace_id");
  const period = periodOf(storage, () => ({
    ...Object.fromEntries(["period", "from", "to"].flatMap((name) => (query.has(name) ? [[name, query.get(name)]] : []))),
    // Anything but digits stays text, which the request refuses.
    workspaceId: workspace !== null && /^\d+$/.test(workspace) ? Number(workspace) : workspace,
  }));
  return period instanceof Response ? period : answer(bridge, pendingOf(storage, period));
}

/** `POST /api/supervisor/review-summary`: asks for a summary once, however often it is pressed until it is written. */
export async function ask(services: Services, bridge: ReviewSummaryBridge | null, request: Request): Promise<Response> {
  const body = await request.text();
  if (new TextEncoder().encode(body).length > REQUEST_LIMIT) {
    return refused(413, `the request is larger than ${REQUEST_LIMIT} bytes`);
  }
  const { storage } = services;
  const period = periodOf(storage, () => JSON.parse(body));
  if (period instanceof Response) return period;
  const replaced = pendingOf(storage, period);
  if (replaced?.state === "writing") return answer(bridge, replaced);
  if (bridge === null) return refused(503, "the Dori supervisor does not run in this server");

  // Recorded before the first await, so a second press meanwhile finds it and hands over nothing.
  const requestedAt = storage.now();
  setReviewSummaryRequest(storage.db, period, requestedAt, requestedAt);
  const failure = await handOver(bridge, { ...period, requestedAt });
  if (failure !== null) {
    const now = storage.now();
    // A summary saved meanwhile ended the request, and then the one it replaced stays ended too.
    if (reviewSummaryRequestedAt(storage.db, period, now) === requestedAt) {
      setReviewSummaryRequest(storage.db, period, replaced?.requestedAt ?? null, now);
    }
  }
  // After a failure too: another device may have read the request while the supervisor was asked.
  services.reviewSummaryChanged(period);
  return failure ?? answer(bridge, pendingOf(storage, period));
}

/** Hands `order` to the supervisor; `null` once it took it, else the answer that says why it did not. */
async function handOver(bridge: ReviewSummaryBridge, order: ReviewSummaryOrder): Promise<Response | null> {
  try {
    const reply = await bridge.request(order);
    return reply.ok ? null : refused(400, reply.error);
  } catch (error) {
    return refused(503, error instanceof Error ? error.message : String(error));
  }
}
