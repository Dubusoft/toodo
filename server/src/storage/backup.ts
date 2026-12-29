// Backups of the database: consistent snapshots written with `VACUUM INTO` and checked with
// `PRAGMA integrity_check`, restores that check a backup before it replaces the live data,
// and the backup directory Toodo keeps automatic, pre-restore, and pre-migration backups in.

import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type BackupKind, fileName, parseFileName } from "../domain/backup.ts";
import { BASELINE_SCHEMA_VERSION, BUSY_TIMEOUT_MS, integrityCheck, migrate, SCHEMA_VERSION, schemaVersion } from "./database.ts";
import { StorageError } from "./errors.ts";
import { liveCycle, replaceWithAttached } from "./restore.ts";

/** How many pre-migration backups of one schema version are kept, and of how many versions. */
const PRE_MIGRATION_KEEP = 3;

/** A backup Toodo wrote into its backup directory. */
export interface BackupFile {
  path: string;
  kind: BackupKind;
  /** Unix seconds. */
  createdAt: number;
  sizeBytes: number;
  /** The schema version in the name of a pre-migration backup. */
  schemaVersion?: number;
}

/** Ends the name of a snapshot until it is complete. */
const PARTIAL = ".partial";

/** A backup that was read and checked, ready to replace the live data with `restore`. */
export class StagedBackup {
  readonly #bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  /**
   * Runs `use` while a private copy of the backup is attached to `db` as schema `name`;
   * the copy is deleted afterwards.
   */
  attachTo<T>(db: Database, name: string, use: () => T): T {
    const dir = mkdtempSync(join(tmpdir(), "toodo-staged-"));
    try {
      const file = join(dir, "staged.sqlite3");
      writeFileSync(file, this.#bytes, { mode: 0o600 });
      db.run(`ATTACH DATABASE ? AS ${name}`, [file]);
      try {
        return use();
      } finally {
        db.run(`DETACH DATABASE ${name}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Writes a consistent snapshot of the database of `db` to `path`, replacing any file
 * there. The snapshot is written next to `path` first and checked with
 * `PRAGMA integrity_check`, so a failed or damaged snapshot never takes its place. It is on
 * disk before it is renamed, so neither does one cut short by a power loss.
 */
export function exportTo(db: Database, path: string): void {
  const partial = `${path}${PARTIAL}`;
  rmSync(partial, { force: true });
  try {
    db.run("VACUUM INTO ?", [partial]);
    checkIntegrity(partial);
    const file = openSync(partial, "r+");
    try {
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

/**
 * Writes a backup of `kind` of the database of `db` into `dir` at time `at`, creating the
 * directory if needed. A backup never replaces an earlier one from the same second; it
 * takes the next free second instead.
 */
export function backupInto(db: Database, dir: string, kind: BackupKind, at: number): BackupFile {
  mkdirSync(dir, { recursive: true });
  const version = kind === "preMigration" ? { schemaVersion: schemaVersion(db) } : {};
  let createdAt = at;
  while (existsSync(join(dir, fileName(kind, createdAt, version.schemaVersion)))) {
    createdAt += 1;
  }
  const path = join(dir, fileName(kind, createdAt, version.schemaVersion));
  exportTo(db, path);
  return { path, kind, createdAt, sizeBytes: statSync(path).size, ...version };
}

/**
 * Writes a pre-migration backup of `db`, whose schema is older than `SCHEMA_VERSION`, into
 * `dir` at time `at`, then deletes the ones no longer kept. The caller migrates `db` only
 * after this returns.
 */
export function backupBeforeMigration(db: Database, dir: string, at: number): BackupFile {
  try {
    removePartialPreMigrationBackups(dir);
    const saved = backupInto(db, dir, "preMigration", at);
    prunePreMigrationBackups(dir, saved);
    return saved;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `cannot back up ${db.filename} before migrating it from schema version ${schemaVersion(db)} to ${SCHEMA_VERSION}: ${reason}; the database was not changed. Make ${dir} a directory the toodo-server user can write, with free space for a copy of the database, then start again; if the database itself is damaged, restore a backup by hand (docs/troubleshooting.md)`,
      { cause: error },
    );
  }
}

/** Deletes what pre-migration backups cut short by a crash left in `dir`. */
function removePartialPreMigrationBackups(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name.endsWith(PARTIAL) && parseFileName(name.slice(0, -PARTIAL.length))?.kind === "preMigration") {
      rmSync(join(dir, name), { force: true });
    }
  }
}

/**
 * Deletes the pre-migration backups in `dir` beyond the newest `PRE_MIGRATION_KEEP` of each of
 * the latest `PRE_MIGRATION_KEEP` schema versions. Counting per version keeps the state before
 * the first of several migrations while a later one fails on every start. `saved`, just
 * written, always stays, even when the clock was turned back; so do backups that name no version.
 */
function prunePreMigrationBackups(dir: string, saved: BackupFile): void {
  const earlier = listBackups(dir).filter((backup) => backup.path !== saved.path);
  const kept = new Map<number, number>();
  for (const { path, schemaVersion: version } of [saved, ...earlier]) {
    if (version === undefined) continue;
    const count = kept.get(version) ?? 0;
    if (count === PRE_MIGRATION_KEEP || (count === 0 && kept.size === PRE_MIGRATION_KEEP)) {
      rmSync(path, { force: true });
    } else {
      kept.set(version, count + 1);
    }
  }
}

/**
 * Writes a backup of the database file at `database` into `dir` through a connection of
 * its own. The database is in WAL mode, so the backup reads the last committed data
 * without waiting for the writes of other connections, and they do not wait for it.
 */
export function backupDatabase(database: string, dir: string, kind: BackupKind, at: number): BackupFile {
  return withSource(database, (db) => backupInto(db, dir, kind, at));
}

/** Writes a consistent snapshot of the database file at `database` to `path`. */
export function exportDatabase(database: string, path: string): void {
  withSource(database, (db) => exportTo(db, path));
}

/**
 * A connection to read a backup from the existing database file at `database`. It is not
 * read-only: SQLite has to be able to create the WAL index of a database in WAL mode that
 * no other connection has open.
 */
function withSource<T>(database: string, read: (db: Database) => T): T {
  const db = new Database(database, { readwrite: true, create: false, strict: true });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return read(db);
  } finally {
    db.close();
  }
}

export function checkIntegrity(path: string): void {
  let result: string[];
  try {
    const db = new Database(path, { readonly: true });
    try {
      result = integrityCheck(db);
    } finally {
      db.close();
    }
  } catch (error) {
    throw new StorageError({ kind: "backup_check_failed", reason: `${path}: ${String(error)}` });
  }
  if (result.join("\n") !== "ok") {
    throw new StorageError({ kind: "backup_check_failed", reason: `${path}: ${result.join("\n")}` });
  }
}

/**
 * Reads the backup at `path` into memory, migrates it to `SCHEMA_VERSION`, and checks it: a
 * Toodo database from `BASELINE_SCHEMA_VERSION` up, intact, with valid foreign keys, no task waiting with only
 * one of `wait_until` and `wait_status`, and no loop among the dependencies of its live
 * tasks. Fails with `invalid_backup` otherwise, so the live data stays untouched.
 */
export function stageBackup(path: string): StagedBackup {
  const invalid = (reason: unknown) =>
    new StorageError({ kind: "invalid_backup", reason: `${path}: ${String(reason)}` });
  let bytes: Uint8Array;
  try {
    const source = new Database(path, { readonly: true });
    try {
      const version = schemaVersion(source);
      if (version === 0) {
        throw invalid("not a Toodo database");
      }
      if (version < BASELINE_SCHEMA_VERSION || version > SCHEMA_VERSION) {
        throw invalid(
          `schema version ${version}; only versions ${BASELINE_SCHEMA_VERSION} to ${SCHEMA_VERSION} can be restored`,
        );
      }
      bytes = source.serialize();
      // A database in WAL mode says so in its header, and SQLite cannot open such an image in
      // memory. The image already holds every committed page, so it is marked as a rollback
      // journal database, as the copy Rust stages through the backup API is.
      if (bytes[18] === 2 && bytes[19] === 2) {
        bytes[18] = 1;
        bytes[19] = 1;
      }
    } finally {
      source.close();
    }
  } catch (error) {
    throw error instanceof StorageError ? error : invalid(error);
  }
  const staged = Database.deserialize(bytes);
  try {
    const integrity = integrityCheck(staged).join("\n");
    if (integrity !== "ok") {
      throw invalid(`integrity check failed: ${integrity}`);
    }
    try {
      migrate(staged);
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : error);
    }
    const violation = staged.query<{ table: string }, []>("PRAGMA foreign_key_check").get();
    if (violation !== null) {
      throw invalid(`a row of ${violation.table} refers to a row that does not exist`);
    }
    const halfWaits = staged
      .query<{ ids: string | null }, []>(
        `SELECT group_concat(id, ', ') AS ids FROM (SELECT id FROM tasks
         WHERE (wait_until IS NULL) <> (wait_status IS NULL) ORDER BY id)`,
      )
      .get()?.ids;
    if (halfWaits !== null && halfWaits !== undefined) {
      throw invalid(`tasks ${halfWaits} have only one of wait_until and wait_status`);
    }
    const cycle = liveCycle(staged);
    if (cycle !== null) {
      throw invalid(`task dependencies loop: ${cycle.join(" -> ")}`);
    }
    bytes = staged.serialize();
  } finally {
    staged.close();
  }
  return new StagedBackup(bytes);
}

/** Replaces all data of `db` with a staged backup, in one transaction. */
export function restore(db: Database, staged: StagedBackup): void {
  staged.attachTo(db, "staged", () => replaceWithAttached(db, "staged"));
}

/**
 * Backups in `dir`, newest first. A missing directory has none; files that Toodo did not
 * name as backups are skipped.
 */
export function listBackups(dir: string): BackupFile[] {
  if (!existsSync(dir)) {
    return [];
  }
  const backups: BackupFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const parsed = parseFileName(entry.name);
    if (parsed === null || !entry.isFile()) {
      continue;
    }
    const path = join(dir, entry.name);
    const { at, ...named } = parsed;
    backups.push({ path, ...named, createdAt: at, sizeBytes: statSync(path).size });
  }
  return backups.sort(
    (a, b) => b.createdAt - a.createdAt || (a.path < b.path ? 1 : a.path > b.path ? -1 : 0),
  );
}

/** Deletes all but the newest `keep` backups of `kind` in `dir`; returns the deleted ones. */
export function pruneBackups(dir: string, kind: BackupKind, keep: number): BackupFile[] {
  const expired = listBackups(dir)
    .filter((backup) => backup.kind === kind)
    .slice(keep);
  for (const backup of expired) {
    rmSync(backup.path, { force: true });
  }
  return expired;
}
