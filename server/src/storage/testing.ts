// Databases for the storage tests: new databases with the current schema, whose `general`
// chat channel is created at time 0.

import { Database } from "bun:sqlite";

import {
  BASELINE_SCHEMA_VERSION,
  createDatabase as createDatabaseAt,
  initializeSchema,
  MIGRATIONS,
  SCHEMA_VERSION,
} from "./database.ts";
import type { ReviewSnapshot, ReviewSnapshotInfo } from "./reviews.ts";

/** Creates a database file at `path` with no data of its own, as a new server would. */
export function createDatabase(path: string): void {
  createDatabaseAt(path, 0);
}

/** A private in-memory database with the schema of `version`, the current one by default, and foreign keys on. */
export function openMemoryDatabase(version = SCHEMA_VERSION): Database {
  const db = new Database(":memory:", { strict: true });
  initializeSchema(db, 0, MIGRATIONS.slice(0, version - BASELINE_SCHEMA_VERSION));
  db.run("PRAGMA foreign_keys = ON");
  return db;
}

/** A saved review as an earlier version stored it, without its id and the time it was saved. */
export type StoredReviewSnapshot = Omit<ReviewSnapshot, "info"> & {
  info: Omit<ReviewSnapshotInfo, "id" | "createdAt">;
};

/** Stores a saved review as an earlier version did at `at`, and returns what describes it. */
export function insertReviewSnapshot(db: Database, snapshot: StoredReviewSnapshot, at: number): ReviewSnapshotInfo {
  const { info, entries, workspaces, markdown, csv } = snapshot;
  const { lastInsertRowid } = db.run(
    `INSERT INTO review_snapshots (title, period, from_day, to_day, time_zone, workspace_id, label, start_at, end_at,
         created_at, entry_count, entries, workspaces, markdown, csv)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS TEXT))`,
    [
      info.title, info.period, info.from, info.to, info.timeZone, info.workspaceId, info.label, info.startAt, info.endAt,
      at, info.entryCount, entries, workspaces, markdown,
      // As bytes: `bun:sqlite` drops the leading byte order mark of a string it binds, and older servers saved it.
      new TextEncoder().encode(csv),
    ],
  );
  return { ...info, id: Number(lastInsertRowid), createdAt: at };
}

export function insertWorkspace(db: Database, name: string): number {
  return Number(db.run("INSERT INTO workspaces (name) VALUES (?)", [name]).lastInsertRowid);
}

export function insertTask(db: Database, workspaceId: number, title: string): number {
  return Number(
    db.run(
      "INSERT INTO tasks (workspace_id, type, title, status) VALUES (?, 'feat', ?, 'planned')",
      [workspaceId, title],
    ).lastInsertRowid,
  );
}
