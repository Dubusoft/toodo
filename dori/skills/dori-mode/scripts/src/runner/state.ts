import { Database } from "bun:sqlite";
import { chmodSync, closeSync, openSync } from "node:fs";
import { join } from "node:path";
import type { CommandOutcome, JsonValue, SupervisorCommandType } from "./protocol.ts";
import { COMMAND_RETENTION_MS } from "./durability.ts";

/**
 * The runner's own durable state (`<runnerDir>/state.sqlite`, 0600 with its WAL):
 * - `gen`: bumped by `boot()` in one committed transaction before the first hello of a process;
 * - `maxEpoch`: the highest supervisor epoch seen; a command whose epoch is lower is stale and is refused right
 *   before its effect;
 * - `commands`: a start or recovery keeps its original frame only while at intent, for bounded restart retries.
 *   The intent is committed before the effect, the result after it. `result` holds the detail text and
 *   `result_json` the optional structured result, so a resent cmdId can be answered again in full. `job_json` holds
 *   the process a `job.run` started, for the boot after a restart;
 * - `cmdAck`: the highest `cmdSeq` such that no `cmdSeq` up to it is still at intent. A `cmdSeq` below the highest one
 *   recorded that has no row at all never arrives later (the supervisor issues them in order on one connection at a
 *   time and never reuses one, and every row is recorded when its frame is read), so it does not hold the cursor
 *   back: a cmdId sent again under a new cmdSeq, a frame dropped before it was recorded or one lost with its connection.
 */

export const STATE_FILE = "state.sqlite";

export type CommandRowState = "intent" | CommandOutcome;

export type CommandJob = { readonly pid: number; readonly until: number };

export type CommandRecord = {
  readonly cmdId: string;
  readonly cmdSeq: number;
  readonly type: SupervisorCommandType;
  /** The lane key, for lane commands. */
  readonly key?: string;
  readonly epoch: number;
  readonly state: CommandRowState;
  /** Rechecked by the dispatcher before a restart retry, including policy and epoch. */
  readonly frame?: unknown;
  /** The process a `job.run` started, and when its timeout ends it. */
  readonly job?: CommandJob;
  readonly result?: string;
  /** The structured result stored with the final state (`result_json`); absent on old rows and detail-only results. */
  readonly resultValue?: JsonValue;
  readonly at: number;
  readonly updatedAt: number;
};

export type CommandIntent = Pick<CommandRecord, "cmdId" | "cmdSeq" | "type" | "key" | "epoch" | "frame">;

type RunnerStateOptions = { readonly now: () => number };

type CommandRow = {
  cmdId: string;
  cmdSeq: number;
  type: string;
  key: string | null;
  epoch: number;
  state: string;
  result: string | null;
  result_json: string | null;
  frame_json: string | null;
  job_json: string | null;
  at: number;
  updated_at: number;
};

const COLUMNS = "cmdId, cmdSeq, type, key, epoch, state, result, result_json, frame_json, job_json, at, updated_at";

/** A stored result or frame that does not parse reads as absent rather than breaking the record. */
const parseStored = (text: string | null): JsonValue | undefined => {
  if (text === null) return undefined;
  try { return JSON.parse(text) as JsonValue; } catch { return undefined; }
};

const toRecord = (row: CommandRow): CommandRecord => {
  const resultValue = parseStored(row.result_json);
  const frame = parseStored(row.frame_json);
  const job = parseStored(row.job_json) as CommandJob | undefined;
  return {
    cmdId: row.cmdId,
    cmdSeq: row.cmdSeq,
    type: row.type as SupervisorCommandType,
    ...(row.key === null ? {} : { key: row.key }),
    epoch: row.epoch,
    state: row.state as CommandRowState,
    ...(frame === undefined ? {} : { frame }),
    ...(job === undefined ? {} : { job }),
    ...(row.result === null ? {} : { result: row.result }),
    ...(resultValue === undefined ? {} : { resultValue }),
    at: row.at,
    updatedAt: row.updated_at,
  };
};

export class RunnerState {
  private readonly db: Database;
  private readonly now: () => number;

  /** Opens or creates `<runnerDir>/state.sqlite`; the caller has checked the directory. */
  constructor(readonly runnerDir: string, options: RunnerStateOptions) {
    this.now = options.now;
    const path = join(runnerDir, STATE_FILE);
    // Create the database and its sidecars owner-only before SQLite does it with the process umask.
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      closeSync(openSync(file, "a", 0o600));
      chmodSync(file, 0o600);
    }
    this.db = new Database(path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = FULL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS commands (
        cmdId TEXT PRIMARY KEY,
        cmdSeq INTEGER NOT NULL UNIQUE,
        type TEXT NOT NULL,
        key TEXT,
        epoch INTEGER NOT NULL,
        state TEXT NOT NULL,
        result TEXT,
        at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        result_json TEXT,
        frame_json TEXT,
        job_json TEXT
      );
    `);
    for (const column of ["frame_json", "job_json"]) {
      if (!this.db.query("SELECT 1 FROM pragma_table_info('commands') WHERE name = ?").get(column)) {
        this.db.exec(`ALTER TABLE commands ADD COLUMN ${column} TEXT`);
      }
    }
  }

  private meta(name: string): number {
    const row = this.db.query("SELECT value FROM meta WHERE key = ?").get(name) as { value: number } | null;
    return row?.value ?? 0;
  }

  /** Commits `gen = gen + 1` and returns the new gen. Called once per process start, before connecting. */
  boot(): number {
    return this.db.transaction(() => {
      const next = this.meta("gen") + 1;
      this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('gen', ?)").run(next);
      return next;
    }).immediate();
  }

  /** The current gen (0 before the first boot). */
  gen(): number {
    return this.meta("gen");
  }

  maxEpoch(): number {
    return this.meta("maxEpoch");
  }

  /** Durably raises `maxEpoch` to `epoch` when higher; returns the resulting maxEpoch. */
  observeEpoch(epoch: number): number {
    return this.db.transaction(() => {
      const current = this.meta("maxEpoch");
      if (epoch <= current) return current;
      this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('maxEpoch', ?)").run(epoch);
      return epoch;
    }).immediate();
  }

  /** Whether a command stamped `epoch` is fenced off (`epoch < maxEpoch`). */
  isStale(epoch: number): boolean {
    return epoch < this.maxEpoch();
  }

  /** A duplicate delivery returns the existing record without resetting the original intent time. */
  recordIntent(intent: CommandIntent): { readonly fresh: true } | { readonly fresh: false; readonly existing: CommandRecord } {
    return this.db.transaction(() => {
      const existing = this.command(intent.cmdId);
      if (existing) return { fresh: false as const, existing };
      const at = this.now();
      this.db
        .query(`INSERT INTO commands (cmdId, cmdSeq, type, key, epoch, state, at, updated_at, frame_json)
                VALUES (?, ?, ?, ?, ?, 'intent', ?, ?, ?)`)
        .run(intent.cmdId, intent.cmdSeq, intent.type, intent.key ?? null, intent.epoch, at, at,
          intent.frame === undefined ? null : JSON.stringify(intent.frame));
      return { fresh: true as const };
    }).immediate();
  }

  /** Commits the process a `job.run` started. */
  recordJob(cmdId: string, job: CommandJob): void {
    this.db.query("UPDATE commands SET job_json = ? WHERE cmdId = ?").run(JSON.stringify(job), cmdId);
  }

  /** Commits the final state, the detail and (optionally) the structured result of a recorded command. */
  recordResult(cmdId: string, state: CommandOutcome, result: string, value?: JsonValue): void {
    const changes = this.db
      .query(`UPDATE commands SET state = ?, result = ?, result_json = ?, updated_at = ?, frame_json = NULL
              WHERE cmdId = ?`)
      .run(state, result, value === undefined ? null : JSON.stringify(value), this.now(), cmdId).changes;
    if (changes === 0) throw new Error(`RUNNER_STATE no intent recorded for ${cmdId}`);
  }

  command(cmdId: string): CommandRecord | undefined {
    const row = this.db.query(`SELECT ${COLUMNS} FROM commands WHERE cmdId = ?`).get(cmdId) as CommandRow | null;
    return row ? toRecord(row) : undefined;
  }

  /** Rows still in `intent`: boot reconciles launches before deciding which effects can safely resume. */
  pendingIntents(): CommandRecord[] {
    const rows = this.db.query(`SELECT ${COLUMNS} FROM commands WHERE state = 'intent' ORDER BY cmdSeq`).all() as CommandRow[];
    return rows.map(toRecord);
  }

  /** The cmdSeq below the lowest intent, else the highest cmdSeq recorded (0 when none). */
  cmdAck(): number {
    // `ackFloor` covers rows already pruned, which were all at or below the cursor at the time.
    const floor = this.meta("ackFloor");
    const row = this.db
      .query("SELECT MIN(CASE WHEN state = 'intent' THEN cmdSeq END) AS intent, MAX(cmdSeq) AS top FROM commands WHERE cmdSeq > ?")
      .get(floor) as { intent: number | null; top: number | null };
    if (row.intent !== null) return row.intent - 1;
    return row.top ?? floor;
  }

  /** Deletes final rows at or below the ack cursor last updated before `cutoff`; returns how many went. */
  pruneCommands(cutoff: number): number {
    return this.db.transaction(() => {
      // Remember the cursor first so deleting old rows can never lower it. A final row above it (past an unfinished
      // intent) stays: cmdAck must still find it once that intent finishes.
      const ack = this.cmdAck();
      this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('ackFloor', ?)").run(ack);
      return this.db.query("DELETE FROM commands WHERE state != 'intent' AND cmdSeq <= ? AND updated_at < ?").run(ack, cutoff).changes;
    }).immediate();
  }

  close(): void {
    this.db.close();
  }
}
