/**
 * Asking Dori's lead for the summary of a reviewed period (`src/lib/review-summary-request.ts`):
 * `GET /api/supervisor/review-summary` reads whether one was asked for and whether one can be now, and `POST` asks for
 * one. Both answer with that status, which replaces the cached one. The lead saves the summary with the MCP tool
 * `save_review_summary`, which `review-summary-changed` announces.
 */
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReviewSummaryRequest } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { queryKeys } from "@/lib/queries/keys";
import { summaryStatusRefresh } from "@/lib/review";
import { REVIEW_SUMMARY_PATH, type ReviewSummaryStatus } from "@/lib/review-summary-request";
import type { Messages } from "@/locales/en";
import { serverFetch } from "@/web/connection";
import { credentials, forgetRejected, rejectedByServer } from "@/web/session";

/** The period `request` names as `GET`'s query, with `to` and `workspace_id` only when it has them. */
function query({ period, from, to, workspaceId }: ReviewSummaryRequest): string {
  const params = new URLSearchParams({ period });
  if (from !== undefined && from !== null) params.set("from", from);
  if (to !== undefined && to !== null) params.set("to", to);
  if (workspaceId !== undefined && workspaceId !== null) params.set("workspace_id", String(workspaceId));
  return params.toString();
}

/** Reads the status of the summary `request` names, or with `ask` asks the lead for it. */
async function call(m: Messages, request: ReviewSummaryRequest, ask: boolean): Promise<ReviewSummaryStatus> {
  const signedIn = credentials();
  if (signedIn === null) throw new Error(m.app.connection.noToken);
  const response = await serverFetch(
    ask ? REVIEW_SUMMARY_PATH : `${REVIEW_SUMMARY_PATH}?${query(request)}`,
    ask
      ? { method: "POST", headers: { ...signedIn, "content-type": "application/json" }, body: JSON.stringify(request) }
      : { headers: signedIn },
  );
  if (await rejectedByServer(response)) forgetRejected(signedIn);
  const body: unknown = await response.json().catch(() => null);
  if (typeof body === "object" && body !== null && "ok" in body) {
    if (body.ok === true && "status" in body) return body.status as ReviewSummaryStatus;
    if ("error" in body && typeof body.error === "string") throw new Error(body.error);
  }
  const detail = typeof body === "object" && body !== null && "message" in body && typeof body.message === "string" ? `: ${body.message}` : "";
  throw new Error(m.review.summaryRequestFailed(response.status, detail));
}

/**
 * Whether the summary `request` names was asked of Dori's lead, and whether one can be asked for now: read while
 * `enabled`, then every 30 seconds, and sooner when a request runs out before that (`summaryStatusRefresh`).
 */
export function useReviewSummaryStatus(request: ReviewSummaryRequest, enabled: boolean) {
  const m = useMessages();
  return useQuery({
    queryKey: queryKeys.reviewSummaryStatus(request),
    queryFn: () => call(m, request, false),
    enabled,
    refetchInterval: (shown) => summaryStatusRefresh(shown.state.data),
  });
}

/** Asking for the summary of the shown period: pending from the press until the server answers, then why it failed. */
type Asked = { readonly key: string; readonly asking: boolean; readonly error: string | null };

/**
 * Asks Dori's lead for the summary `request` names. From the press until the server answers, `asking` holds and a
 * further press sends nothing; the answer replaces the cached status, and a refusal or failure is `error`. Both belong
 * to `request`, so another period starts with neither.
 */
export function useAskReviewSummary(request: ReviewSummaryRequest) {
  const m = useMessages();
  const queryClient = useQueryClient();
  const key = JSON.stringify(request);
  const [asked, setAsked] = useState<Asked | null>(null);
  // The requests on their way, so that a second press before the page shows the first sends nothing either.
  const sending = useRef(new Set<string>());
  const current = asked?.key === key ? asked : null;
  async function ask() {
    if (sending.current.has(key)) return;
    sending.current.add(key);
    setAsked({ key, asking: true, error: null });
    const statusKey = queryKeys.reviewSummaryStatus(request);
    // A read still on its way would put back the status from before the request.
    await queryClient.cancelQueries({ queryKey: statusKey });
    try {
      queryClient.setQueryData(statusKey, await call(m, request, true));
      setAsked({ key, asking: false, error: null });
    } catch (error) {
      setAsked({ key, asking: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      sending.current.delete(key);
    }
  }
  return { ask: () => void ask(), asking: current?.asking ?? false, error: current?.error ?? null };
}
