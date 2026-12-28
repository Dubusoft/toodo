// The summaries of reviewed periods that were asked for and not written yet, kept in `settings` as one JSON list: at
// most one request per workspace, or for all of them, and the days it covers.

import type { Database } from "bun:sqlite";
import type { SummaryKey } from "./review-summaries.ts";
import { setSetting, setting } from "./settings.ts";

const REVIEW_SUMMARY_REQUESTS = "review_summary_requests";

/** How long a request is kept without a summary, in seconds. */
const KEPT_FOR_SEC = 24 * 60 * 60;

interface SummaryRequest extends SummaryKey {
  requestedAt: number;
}

const isFor = (request: SummaryRequest, key: SummaryKey): boolean =>
  request.workspaceId === key.workspaceId && request.from === key.from && request.to === key.to;

/** The requests kept at `now`; none when the setting is not a JSON list. */
function summaryRequests(db: Database, now: number): SummaryRequest[] {
  let kept: unknown;
  try {
    kept = JSON.parse(setting(db, REVIEW_SUMMARY_REQUESTS) ?? "[]");
  } catch {
    return [];
  }
  return Array.isArray(kept) ? (kept as SummaryRequest[]).filter(({ requestedAt }) => now - requestedAt <= KEPT_FOR_SEC) : [];
}

/** When the summary of `key` was asked for, or `null` when no request for it is open. */
export function reviewSummaryRequestedAt(db: Database, key: SummaryKey, now: number): number | null {
  return summaryRequests(db, now).find((request) => isFor(request, key))?.requestedAt ?? null;
}

/** Keeps `requestedAt` as when the summary of `key` was asked for, in place of an earlier time; `null` ends it. */
export function setReviewSummaryRequest(db: Database, key: SummaryKey, requestedAt: number | null, now: number): void {
  const { workspaceId, from, to } = key;
  const requests = summaryRequests(db, now).filter((request) => !isFor(request, key));
  if (requestedAt !== null) requests.push({ workspaceId, from, to, requestedAt });
  setSetting(db, REVIEW_SUMMARY_REQUESTS, requests.length === 0 ? null : JSON.stringify(requests));
}
