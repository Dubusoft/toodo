// The time zone reviews are judged in, kept in `settings`, and saved reviews, kept in
// `review_snapshots` exactly as they were rendered when saved.

import type { Database } from "bun:sqlite";
import { setSetting, setting } from "./settings.ts";

const REVIEW_TIME_ZONE = "review_time_zone";

/** What describes a saved review, without its contents. */
export interface ReviewSnapshotInfo {
  id: number;
  title: string;
  /** The kind of period, as the review report names it (`week`, `month`, ...). */
  period: string;
  /** The first and last day of the period, as `YYYY-MM-DD` in `timeZone`. */
  from: string;
  to: string;
  /** The IANA time zone the period was judged in. */
  timeZone: string;
  workspaceId: number | null;
  label: string | null;
  /** The period as `[startAt, endAt)` in Unix seconds. */
  startAt: number;
  endAt: number;
  createdAt: number;
  entryCount: number;
}

/**
 * A saved review: what describes it, the reviewed entries and the names of their
 * workspaces as JSON, and the report as Markdown and CSV.
 */
export interface ReviewSnapshot {
  info: ReviewSnapshotInfo;
  entries: string;
  workspaces: string;
  markdown: string;
  csv: string;
}

const INFO_COLUMNS = `id, title, period, from_day, to_day, time_zone, workspace_id, label,
     start_at, end_at, created_at, entry_count`;

interface InfoRow {
  id: number;
  title: string;
  period: string;
  from_day: string;
  to_day: string;
  time_zone: string;
  workspace_id: number | null;
  label: string | null;
  start_at: number;
  end_at: number;
  created_at: number;
  entry_count: number;
}

function info(row: InfoRow): ReviewSnapshotInfo {
  return {
    id: row.id,
    title: row.title,
    period: row.period,
    from: row.from_day,
    to: row.to_day,
    timeZone: row.time_zone,
    workspaceId: row.workspace_id,
    label: row.label,
    startAt: row.start_at,
    endAt: row.end_at,
    createdAt: row.created_at,
    entryCount: row.entry_count,
  };
}

/** The IANA time zone set for reviews, or `null` to use the server's. */
export function reviewTimeZone(db: Database): string | null {
  return setting(db, REVIEW_TIME_ZONE);
}

/** Sets the time zone reviews are judged in; `null` goes back to the server's. */
export function setReviewTimeZone(db: Database, timeZone: string | null): void {
  setSetting(db, REVIEW_TIME_ZONE, timeZone);
}

/** The saved reviews, the most recently saved first. */
export function listReviewSnapshots(db: Database): ReviewSnapshotInfo[] {
  return db
    .query<InfoRow, []>(
      `SELECT ${INFO_COLUMNS} FROM review_snapshots ORDER BY created_at DESC, id DESC`,
    )
    .all()
    .map(info);
}

/** The saved review `id`, or `null` when there is none. */
export function reviewSnapshot(db: Database, id: number): ReviewSnapshot | null {
  const row = db
    .query<InfoRow & Omit<ReviewSnapshot, "info">, [number]>(
      `SELECT ${INFO_COLUMNS}, entries, workspaces, markdown, csv
       FROM review_snapshots WHERE id = ?1`,
    )
    .get(id);
  return row === null
    ? null
    : {
        info: info(row),
        entries: row.entries,
        workspaces: row.workspaces,
        markdown: row.markdown,
        csv: row.csv,
      };
}

/** Deletes the saved review `id`; `false` when there was none. */
export function deleteReviewSnapshot(db: Database, id: number): boolean {
  return db.run("DELETE FROM review_snapshots WHERE id = ?1", [id]).changes > 0;
}
