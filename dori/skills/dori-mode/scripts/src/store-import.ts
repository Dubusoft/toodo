import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { Database } from "bun:sqlite";
import { DECISIONS_FILE, type DecisionsFile, importDecisions, type OwnerDecision, readDecisionRows } from "./decision-store.ts";
import { isRecord } from "./durable-write.ts";
import { importLaunchSlots, LAUNCH_SLOTS_FILE, type LaunchSlot, readLaunchSlotRows } from "./launch-admission.ts";
import { importReviewJobs, readReviewJobRows, REVIEW_JOBS_FILE, type ReviewJobRecord } from "./review-jobs.ts";
import { snapshotKey } from "./review-receipt.ts";
import { decodeWait, importWaits, readWaitRows, WAITS_FILE, WaitError } from "./waits.ts";
import { GITHUB_FILE, importGithub, retireGithubFile } from "./github-events.ts";
import { acquireSupervisor } from "./supervise-loop.ts";
import { immediate, JOURNAL_FIELDS, JOURNAL_FILE, jsonStorePending, openStateDb, PRE_SQLITE_FILE, RETIRED_TRACKING_FIELDS, SQLITE_FILE, SqliteStore, StoreError } from "./store.ts";
import type { Journal } from "./supervise.ts";
import { byAt, OPERATIONS_FILE, type Operation, putRows, readRows } from "./operations.ts";
import { LANE_REPORTS_FILE, LANE_REPORTS_LOCK, type LaneReport, putReportRows, readReportRows, reportOrder } from "./lane-report-store.ts";
import { LANE_MESSAGES_FILE, LANE_MESSAGES_LOCK, type LaneMessage, messageOrder, putMessageRows, readMessageRows } from "./lane-messages.ts";
import { withStateLockSync } from "./state-lock.ts";

/** A source file as the conversion read it: absent, or its byte size and sha256 (for the log: complete lines only). */
type SourceCursor = { readonly path: string; readonly present: boolean; readonly size: number; readonly sha256: string };

const cursor = (path: string, bytes: Buffer | undefined): SourceCursor => ({
  path, present: bytes !== undefined, size: bytes?.length ?? 0, sha256: createHash("sha256").update(bytes ?? Buffer.alloc(0)).digest("hex"),
});

const readIf = (path: string): Buffer | undefined => (existsSync(path) ? readFileSync(path) : undefined);

const fsyncPath = (path: string): void => {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
};

/** Collections that are empty mean the same as absent; JSON drops undefined fields. */
const normalize = (journal: Journal): unknown => {
  const plain = JSON.parse(JSON.stringify(journal)) as Record<string, unknown>;
  for (const [key, value] of Object.entries(plain)) {
    if ((Array.isArray(value) && !value.length) || (typeof value === "object" && value !== null && !Array.isArray(value) && !Object.keys(value).length)) delete plain[key];
  }
  return plain;
};

const firstDiff = (a: unknown, b: unknown, path = "$"): string | undefined => {
  if (Bun.deepEquals(a, b)) return undefined;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return path;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const found = firstDiff((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
    if (found) return found;
  }
  return path;
};

/** The rows of a retired json store file, in the order the store lists them; none when the file is absent. */
const readJsonRows = <F, T>(path: string, rows: (file: F) => Iterable<T>, order: (a: T, b: T) => number): T[] =>
  existsSync(path) ? [...rows(JSON.parse(readFileSync(path, "utf8")) as F)].sort(order) : [];

/**
 * Journal fields of the quota-driven lead model fallback chain (removed with it): the sqlite store never kept them, so the
 * conversion drops them deliberately instead of refusing. `leadModel` was the chain index; the rest was quota/emergency state.
 */
const OBSOLETE_JOURNAL_FIELDS: readonly string[] = ["leadModel", "primaryRetryAt", "primaryClearChecks", "quotaExhausted", "quotaStallSince", "emergencyEpisode"];

/** Drops the obsolete fields from a parsed journal (and the restart's chain index `modelIndex`, a column the store no longer has). */
const dropObsolete = (parsed: Record<string, unknown>): void => {
  for (const field of [...OBSOLETE_JOURNAL_FIELDS, ...RETIRED_TRACKING_FIELDS]) delete parsed[field];
  const restart = parsed.restart;
  if (typeof restart === "object" && restart !== null) delete (restart as Record<string, unknown>).modelIndex;
};

/** Keeps a converted source read-only beside the database as `<file>.pre-sqlite`. */
const retire = (path: string, pre = `${path}.pre-sqlite`): void => {
  renameSync(path, pre);
  chmodSync(pre, 0o400);
};

/**
 * Moves a state dir from the retired json store to supervisor.sqlite under a quiesced barrier: the supervisor lock is
 * held for the whole conversion, so no supervisor runs and nothing writes the sources. It records the source cursors, imports every
 * journal field (Appendix D) and every delivery in lead-events.log into a temporary database, reads it back and refuses
 * unless the read-back equals the source field by field, then moves the database into place and keeps supervisor.json
 * read-only as supervisor.json.pre-sqlite; github-events.json moves into the same database the same way (importGithub).
 * lead-events.log stays where it is: the lead tails it, and the store records the byte offset it has read. Lane reports
 * and lane messages move the same way, every row with its id and consumed/delivery state (lane-reports.json and
 * lane-messages.json become *.pre-sqlite). Any refusal leaves the state dir exactly as it was. Returns false when another
 * process converted it first (supervisor.sqlite or its import marker is there).
 */
const convertLocked = (stateDir: string, now: number, lock: (stateDir: string) => () => void): boolean => {
  let release: () => void;
  try { release = lock(stateDir); } catch (e) {
    throw new StoreError(`STORE_SUPERVISOR_RUNNING the json store converts once no supervisor holds the lock (${e instanceof Error ? e.message : String(e)})`);
  }
  const database = join(stateDir, SQLITE_FILE);
  const tmp = `${database}.import-${process.pid}`;
  let opsImported = false;
  try {
    const jsonPath = join(stateDir, JOURNAL_FILE);
    const prePath = join(stateDir, PRE_SQLITE_FILE);
    if (!jsonStorePending(stateDir)) return false;
    const laneFiles = [LANE_REPORTS_FILE, LANE_MESSAGES_FILE].filter((file) => existsSync(join(stateDir, file)));
    const retiredLane = laneFiles.find((file) => existsSync(join(stateDir, `${file}.pre-sqlite`)));
    if (retiredLane) throw new StoreError(`STORE_EXISTS ${stateDir} was already imported (${retiredLane}.pre-sqlite exists beside ${retiredLane}); nothing imported`);
    const raw = readIf(jsonPath);
    const parsed: unknown = raw ? JSON.parse(raw.toString("utf8")) : { events: [] };
    if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { events?: unknown }).events)) {
      throw new StoreError(`STORE_IMPORT_MALFORMED ${jsonPath} has no events array`);
    }
    dropObsolete(parsed as Record<string, unknown>);
    const unknown = Object.keys(parsed).filter((key) => !JOURNAL_FIELDS.includes(key));
    if (unknown.length) throw new StoreError(`STORE_IMPORT_UNKNOWN_FIELD ${jsonPath}: ${unknown.join(", ")} has no destination table; nothing imported`);
    const journal = parsed as Journal;
    const logPath = join(stateDir, "lead-events.log");
    const logBytes = readIf(logPath);
    // A partial final line was never a delivery (the supervisor truncates it at its next start).
    const logEnd = logBytes ? logBytes.lastIndexOf(10) + 1 : 0;
    const logLines = logBytes ? logBytes.subarray(0, logEnd).toString("utf8").split("\n").filter(Boolean) : [];
    const delivered = logLines.map((line) => (JSON.parse(line) as { id: string }).id);
    const sources = {
      journal: cursor(jsonPath, raw),
      log: { ...cursor(logPath, logBytes?.subarray(0, logEnd)), present: logBytes !== undefined, lines: logLines.length },
      githubEvents: cursor(join(stateDir, GITHUB_FILE), readIf(join(stateDir, GITHUB_FILE))),
    };
    const stamped: string[] = [];
    const events = journal.events.map((event) => {
      if (event.at !== undefined) return event;
      stamped.push(event.id);
      return { ...event, at: now };
    });
    rmSync(tmp, { force: true });
    const store = new SqliteStore(tmp, { create: true, wal: false });
    try {
      store.save({ ...journal, events }, "full");
      store.markSynthetic(stamped);
      store.recordDeliveries(delivered, logEnd, now);
      if (sources.githubEvents.present) importGithub(store.database, stateDir, now);
      // Operation rows move from operations.json into the database's operations table.
      const ops = readJsonRows(join(stateDir, OPERATIONS_FILE), (file: { ops: Record<string, Operation> }) => Object.values(file.ops), byAt);
      if (ops.length) {
        store.transaction("full", () => putRows(store.database, ops));
        if (!Bun.deepEquals(readRows(store.database), ops)) {
          throw new StoreError(`STORE_IMPORT_MISMATCH operations differ from ${OPERATIONS_FILE}; nothing imported`);
        }
      }
      opsImported = ops.length > 0;
      // Lane reports and lane messages move into their tables with every column, pending and consumed alike.
      const reports = readJsonRows(join(stateDir, LANE_REPORTS_FILE), (file: { reports: LaneReport[] }) => file.reports, reportOrder);
      const messages = readJsonRows(join(stateDir, LANE_MESSAGES_FILE), (file: { messages: Record<string, LaneMessage> }) => Object.values(file.messages), messageOrder);
      store.transaction("full", () => { putReportRows(store.database, reports); putMessageRows(store.database, messages); });
      if (!Bun.deepEquals(readReportRows(store.database), reports) || !Bun.deepEquals(readMessageRows(store.database), messages)) {
        throw new StoreError(`STORE_IMPORT_MISMATCH lane reports or lane messages differ from ${LANE_REPORTS_FILE}/${LANE_MESSAGES_FILE}; nothing imported`);
      }
      store.transaction("full", () => store.setMeta("import", JSON.stringify({ at: now, sources })));
      const diff = firstDiff(normalize(store.read(true)), normalize(journal));
      if (diff) throw new StoreError(`STORE_IMPORT_MISMATCH the imported journal differs from ${jsonPath} at ${diff}; nothing imported`);
      const ids = store.deliveredIds();
      if (ids.size !== new Set(delivered).size || delivered.some((id) => !ids.has(id))) throw new StoreError(`STORE_IMPORT_MISMATCH deliveries differ from ${logPath}; nothing imported`);
    } finally { store.close(); }
    fsyncPath(tmp);
    renameSync(tmp, database);
    if (raw) retire(jsonPath, prePath);
    if (sources.githubEvents.present) retireGithubFile(stateDir);
    if (opsImported) retire(join(stateDir, OPERATIONS_FILE));
    for (const file of laneFiles) retire(join(stateDir, file));
    fsyncPath(stateDir);
    return true;
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  } finally {
    release();
  }
};

/**
 * Converts a state dir still on the json store to supervisor.sqlite, once (convertLocked), under the lane-report and
 * lane-message file locks so no row an older `dori report` writes lands between the copy and the files' retirement.
 * Returns whether this call converted it. Every config load runs it (config.ts), before anything reads the store.
 */
export const convertJsonStore = (stateDir: string, now: number, lock: (stateDir: string) => () => void = acquireSupervisor): boolean =>
  jsonStorePending(stateDir) && withStateLockSync(join(stateDir, LANE_REPORTS_LOCK), () => withStateLockSync(join(stateDir, LANE_MESSAGES_LOCK), () => convertLocked(stateDir, now, lock)));

const warned = new Set<string>();
const warnOnce = (line: string): void => {
  if (warned.has(line)) return;
  warned.add(line);
  console.error(line);
};

/** A parsed state file: the value its old reader returned, and how to write it into its table. */
type Parsed = { readonly expected: unknown; readonly put: (db: Database) => void };

/**
 * One json state file that moved into a table of supervisor.sqlite: the lock its old writers held, its old reader's parse
 * and validation (throws when the file does not parse), and the table's read function for the read-back check.
 */
type StateFile = {
  readonly file: string;
  readonly lock: (stateDir: string, act: () => boolean) => boolean;
  /** The old reader's warning tag and what it continued with. */
  readonly tag: string;
  readonly empty: string;
  readonly parse: (path: string, text: string) => Parsed;
  readonly read: (db: Database) => unknown;
};

const fileLock = (name: string) => (stateDir: string, act: () => boolean): boolean => withStateLockSync(join(stateDir, name), act);

/** waits.json's writers serialized on a plain IMMEDIATE transaction of waits-lock.sqlite. */
const waitsLock = (stateDir: string, act: () => boolean): boolean => {
  const db = new Database(join(stateDir, "waits-lock.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    return act();
  } finally { db.close(); }
};

/** decisions.json as its reader returned it: entries that are not objects (named once) and retired credential requests dropped, by seq. */
const parseDecisions = (path: string, text: string): DecisionsFile => {
  const value = JSON.parse(text) as unknown;
  if (!isRecord(value) || !Array.isArray(value.decisions) || typeof value.nextSeq !== "number") throw new Error("decisions.json is malformed");
  const entries = value.decisions as readonly unknown[];
  const dropped = entries.flatMap((d, i) => (isRecord(d) ? [] : [i]));
  if (dropped.length) warnOnce(`DECISIONS_ENTRY_DROPPED ${path}: entries ${dropped.join(", ")} are not objects and are ignored`);
  const decisions = (entries.filter(isRecord) as OwnerDecision[])
    .filter((d) => !("secretRequest" in d) && !d.sourceRef?.startsWith("secret:"))
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  return { nextSeq: value.nextSeq, decisions };
};

const isJobsFile = (v: unknown): v is { readonly jobs: Record<string, ReviewJobRecord> } =>
  isRecord(v) && isRecord(v.jobs) && Object.values(v.jobs).every((r) => isRecord(r) && isRecord(r.job) && isRecord(r.job.snapshot) && isRecord(r.execution));

const isSlotsFile = (v: unknown): v is { readonly slots: LaunchSlot[] } =>
  isRecord(v) && Array.isArray(v.slots) && v.slots.every((s) => isRecord(s) && typeof s.key === "string");

const STATE_FILES: readonly StateFile[] = [
  {
    file: DECISIONS_FILE, lock: fileLock("decisions.lock.sqlite"), tag: "DECISIONS_UNREADABLE", empty: "no decisions until it is fixed",
    parse: (path, text) => {
      const file = parseDecisions(path, text);
      return { expected: file, put: (db) => importDecisions(db, file) };
    },
    read: readDecisionRows,
  },
  {
    file: WAITS_FILE, lock: waitsLock, tag: "WAITS_CORRUPT", empty: "no waits",
    parse: (_path, text) => {
      const raw: unknown = JSON.parse(text);
      if (!Array.isArray(raw)) throw new WaitError("invalid wait list");
      const waits = raw.map(decodeWait);
      return { expected: waits, put: (db) => importWaits(db, waits) };
    },
    read: readWaitRows,
  },
  {
    file: REVIEW_JOBS_FILE, lock: fileLock("review-jobs.lock.sqlite"), tag: "REVIEW_JOBS_CORRUPT", empty: "no review jobs; open PRs are reviewed again",
    parse: (_path, text) => {
      const value: unknown = JSON.parse(text);
      if (!isJobsFile(value)) throw new Error("unexpected shape");
      const jobs = Object.fromEntries(Object.entries(value.jobs).map(([id, r]) => [id, { ...r, key: snapshotKey(r.job.snapshot) }]));
      return { expected: jobs, put: (db) => importReviewJobs(db, jobs) };
    },
    read: readReviewJobRows,
  },
  {
    file: LAUNCH_SLOTS_FILE, lock: fileLock("launch-slots.lock.sqlite"), tag: "LAUNCH_SLOTS_CORRUPT", empty: "no launch slots",
    parse: (_path, text) => {
      const value: unknown = JSON.parse(text);
      if (!isSlotsFile(value)) throw new Error("unexpected shape");
      return { expected: value.slots, put: (db) => importLaunchSlots(db, value.slots) };
    },
    read: readLaunchSlotRows,
  },
];

/**
 * Imports one state file under its old lock in one IMMEDIATE transaction, refusing (rolled back, file kept) unless the
 * table reads back equal to what the old reader returned, then retires the file. The kv marker `import.<file>` commits
 * with the rows, so a crash before the retirement retires the file next time instead of importing it over newer rows.
 * A file that does not parse is left as it is with its old reader's warning.
 */
const convertStateFile = (stateDir: string, path: string, spec: StateFile, now: number): boolean => {
  let parsed: Parsed;
  try { parsed = spec.parse(path, readFileSync(path, "utf8")); } catch (e) {
    warnOnce(`${spec.tag} ${path} was not converted: ${e instanceof Error ? e.message : String(e)}; continuing with ${spec.empty}`);
    return false;
  }
  const marker = `import.${spec.file}`;
  const db = openStateDb(stateDir);
  try {
    immediate(db, () => {
      if (db.query("SELECT 1 FROM kv WHERE key = ?").get(marker)) return;
      parsed.put(db);
      if (!Bun.deepEquals(spec.read(db), parsed.expected)) throw new StoreError(`STORE_IMPORT_MISMATCH ${spec.file} reads back differently from ${path}; nothing imported`);
      db.query("INSERT INTO kv (key, value) VALUES (?, ?)").run(marker, String(now));
    });
  } finally { db.close(); }
  retire(path);
  fsyncPath(stateDir);
  return true;
};

/**
 * Moves decisions.json, waits.json, review-jobs.json and launch-slots.json into their supervisor.sqlite tables, once:
 * each one present without a `<file>.pre-sqlite` beside it (convertStateFile). Returns the names converted by this call.
 * Needs the journal converted first (convertJsonStore): it opens the store.
 */
export const convertStateFiles = (stateDir: string, now: number): string[] =>
  STATE_FILES.filter((spec) => {
    const path = join(stateDir, spec.file);
    const pending = (): boolean => existsSync(path) && !existsSync(`${path}.pre-sqlite`);
    return pending() && spec.lock(stateDir, () => pending() && convertStateFile(stateDir, path, spec, now));
  }).map((spec) => spec.file);
