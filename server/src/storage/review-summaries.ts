// Summaries of reviewed periods that agents wrote, kept in `review_summaries`: one per
// workspace, or for all of them, and the days it covers.

import type { Database } from "bun:sqlite";
import type { ReviewPeriodKind, ReviewSummaryLine, ReviewSummaryTopic } from "../../../src/lib/api.ts";

/** The days a summary covers, as `YYYY-MM-DD`, and its workspace, `null` for all of them. */
export interface SummaryKey {
  workspaceId: number | null;
  from: string;
  to: string;
}

/** A summary as it was written. */
export interface StoredSummary extends SummaryKey {
  period: ReviewPeriodKind;
  lines: ReviewSummaryLine[];
  topics: ReviewSummaryTopic[];
  /** The time of the records it was written from. */
  asOf: number;
  writtenAt: number;
}

interface SummaryRow {
  period: ReviewPeriodKind;
  lines: string;
  topics: string;
  as_of: number;
  written_at: number;
}

/** Saves `summary` in place of the one of the same workspace and days, if there is one. */
export function saveReviewSummary(db: Database, summary: StoredSummary): void {
  db.run(
    `INSERT INTO review_summaries (workspace_id, period, from_day, to_day, lines, topics, as_of, written_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT (coalesce(workspace_id, 0), from_day, to_day) DO UPDATE SET period = excluded.period,
         lines = excluded.lines, topics = excluded.topics, as_of = excluded.as_of, written_at = excluded.written_at`,
    [
      summary.workspaceId,
      summary.period,
      summary.from,
      summary.to,
      JSON.stringify(summary.lines),
      JSON.stringify(summary.topics),
      summary.asOf,
      summary.writtenAt,
    ],
  );
}

/** The summary of `key`, or `null` when none was written. */
export function reviewSummary(db: Database, key: SummaryKey): StoredSummary | null {
  const row = db
    .query<SummaryRow, [number | null, string, string]>(
      `SELECT period, lines, topics, as_of, written_at FROM review_summaries
       WHERE coalesce(workspace_id, 0) = coalesce(?1, 0) AND from_day = ?2 AND to_day = ?3`,
    )
    .get(key.workspaceId, key.from, key.to);
  if (row === null) return null;
  return {
    ...key,
    period: row.period,
    lines: JSON.parse(row.lines) as ReviewSummaryLine[],
    topics: JSON.parse(row.topics) as ReviewSummaryTopic[],
    asOf: row.as_of,
    writtenAt: row.written_at,
  };
}
