// Writing and reading the summary of a reviewed period.

import type * as B from "../../../../src/lib/api.ts";
import * as summaries from "../../commands/review-summaries.ts";
import type { Storage } from "../../storage/storage.ts";
import type * as R from "./requests.ts";

function periodOf({ period, date, from, to, workspace_id }: ReturnType<typeof R.getReviewSummary>): B.ReviewSummaryRequest {
  return { period, date, from, to, workspaceId: workspace_id };
}

export function getReviewSummary(storage: Storage, request: ReturnType<typeof R.getReviewSummary>): B.ReviewSummary | null {
  return summaries.getReviewSummary(storage, periodOf(request));
}

export function saveReviewSummary(storage: Storage, request: ReturnType<typeof R.saveReviewSummary>): B.ReviewSummary {
  return summaries.saveReviewSummary(storage, {
    ...periodOf(request),
    lines: request.lines.map((line) => ({ text: line.text, taskIds: line.task_ids, nothingLeft: line.nothing_left })),
    topics: request.topics.map((topic) => ({ name: topic.name, taskIds: topic.task_ids })),
    asOf: request.as_of,
  });
}
