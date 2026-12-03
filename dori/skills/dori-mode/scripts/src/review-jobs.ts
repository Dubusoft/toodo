import type { Database } from "bun:sqlite";

import { isRecord } from "./durable-write.ts";
import { receiptSnapshot, SNAPSHOT_IDENTITY_FIELDS, snapshotKey, type ReviewErrorCode, type ReviewJob, type ReviewReceipt, type ReviewSnapshot } from "./review-receipt.ts";
import { immediate, openStateDb } from "./store.ts";

/**
 * Durable review job store (design 5.4 with the T1 changes). One record per issued {@link ReviewJob}, keyed by job id and
 * carrying the snapshot key, so the CLI and the supervisor share one view that survives restarts and a snapshot is never
 * reviewed twice at once.
 *
 * Refusals are typed: {@link markRunning}, {@link complete}, {@link fail} and {@link escalate} throw a
 * {@link ReviewJobError}; nothing is written in that case.
 */

/** Where a job is in its life. `completed` holds the receipt; `stale`, `error` and `escalated` are dead ends for that job. */
export type ReviewExecution =
  | { readonly state: "queued"; readonly reason: string }
  | { readonly state: "running"; readonly startedAt: number; readonly reviewerLaneKey: string }
  | { readonly state: "completed"; readonly receiptId: string }
  | { readonly state: "stale"; readonly reason: string }
  | { readonly state: "error"; readonly code: ReviewErrorCode; readonly detail: string }
  | { readonly state: "escalated"; readonly decisionId?: string; readonly reason: string };

export type ReviewExecutionState = ReviewExecution["state"];

/** One stored job with its execution state. `key` is {@link snapshotKey} of `job.snapshot`. */
export type ReviewJobRecord = {
  readonly job: ReviewJob;
  readonly key: string;
  readonly execution: ReviewExecution;
  /** Times the job was started (markRunning). */
  readonly attempts: number;
  readonly updatedAt: number;
  readonly receipt?: ReviewReceipt;
  /** The review snapshot worktree the gate prepared for this job, and the ms stamp taken after its checkout. */
  readonly snapshotPath?: string;
  readonly snapshotStartedAt?: number;
  /** The repo checkout the snapshot is a worktree of (for its release). */
  readonly repoDir?: string;
  /** Set once the snapshot worktree was released. */
  readonly snapshotReleased?: boolean;
  /** Set once the gate closed this job's reviewer lane. */
  readonly reviewerClosed?: boolean;
  /** D10: the approved base differed from the merge commit's first parent. */
  readonly baseRace?: ReviewBaseRace;
  /** Set once a findings receipt was delivered to the author lane (`laneKey`), or found undeliverable (lane gone). */
  readonly authorNotified?: { readonly at: number; readonly laneKey: string };
  /**
   * Set on the PR's newest record once a per-PR review limit was reached: no more automatic jobs until the owner decides.
   * `decisionId` is the owner decision opened for it (one per cap); `ownerDecision` is the owner's recorded choice.
   */
  readonly capReached?: ReviewCap;
};

/**
 * The owner's answer to a reached review limit. `continue`: the author lane keeps fixing its findings and the PR gets a
 * fresh automatic budget; `rereview`: the owner dismissed the findings and a new reviewer reviews the current head with a
 * fresh budget; `hold`: the PR stays held with no automatic review. There is no outcome that merges without a review.
 */
export type ReviewDecisionOutcome = "continue" | "rereview" | "hold";

export const REVIEW_DECISION_OUTCOMES: readonly ReviewDecisionOutcome[] = ["continue", "rereview", "hold"];

export type ReviewCap = {
  readonly reason: string;
  readonly at: number;
  readonly decisionId?: string;
  readonly ownerDecision?: { readonly decisionId: string; readonly outcome: ReviewDecisionOutcome; readonly at: number };
};

/** Whether a cap was lifted by the owner (continue or rereview); a held or undecided cap still stops automatic review. */
export const capLifted = (cap: ReviewCap | undefined): boolean =>
  cap?.ownerDecision?.outcome === "continue" || cap?.ownerDecision?.outcome === "rereview";

/** The PR's cap that still stops automatic review: reached and not lifted by the owner (undecided or held). */
export const openCap = (pr: readonly ReviewJobRecord[]): (ReviewJobRecord & { readonly capReached: ReviewCap }) | undefined =>
  pr.find((r): r is ReviewJobRecord & { readonly capReached: ReviewCap } => r.capReached !== undefined && !capLifted(r.capReached));

/** Why an open cap stops the PR, naming the owner's hold when there is one. */
export const capHoldReason = (cap: ReviewCap): string =>
  cap.ownerDecision?.outcome === "hold" ? `held by the owner (decision ${cap.ownerDecision.decisionId}): ${cap.reason}` : cap.reason;

/** The newest owner decision that lifted a cap of the PR (continue or rereview), if any. */
const lastLift = (pr: readonly ReviewJobRecord[]): NonNullable<ReviewCap["ownerDecision"]> | undefined =>
  pr.map((r) => r.capReached).filter((c): c is ReviewCap => capLifted(c)).map((c) => c.ownerDecision!).sort((a, b) => a.at - b.at).at(-1);

/** The PR's records its automatic budget counts: those created after the owner last lifted a cap (all without one). */
export const sinceOwner = (pr: readonly ReviewJobRecord[]): ReviewJobRecord[] => {
  const lift = lastLift(pr);
  return lift ? pr.filter((r) => r.job.createdAt > lift.at) : [...pr];
};

/** The owner's rereview decision that dismissed the findings of `r` (decided after `r` was created), if any. */
export const dismissalOf = (pr: readonly ReviewJobRecord[], r: ReviewJobRecord): string | undefined => {
  const lift = lastLift(pr);
  return lift?.outcome === "rereview" && lift.at >= r.job.createdAt ? lift.decisionId : undefined;
};

/** A merge whose first parent was not the base the approval covered (another PR merged in between). */
export type ReviewBaseRace = {
  readonly approvedBaseSha: string;
  readonly mergedOntoSha: string;
  readonly mergeSha: string;
  readonly at: number;
};

/** The fields {@link annotate} may set; identity, execution and receipt are never patched. */
export type ReviewJobAnnotation = Partial<Pick<ReviewJobRecord, "snapshotPath" | "snapshotStartedAt" | "repoDir" | "snapshotReleased" | "reviewerClosed" | "baseRace" | "authorNotified" | "capReached">>;

export type ReviewJobErrorCode = "unknown_job" | "duplicate_job_id" | "bad_state" | "key_running" | "receipt_mismatch";

/** A refused review job operation. */
export class ReviewJobError extends Error {
  readonly code: ReviewJobErrorCode;
  constructor(code: ReviewJobErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.code = code;
  }
}

/** The retired JSON file of the store; only the one-time conversion of an old state dir reads it. */
export const REVIEW_JOBS_FILE = "review-jobs.json";

/** States in which a job holds its snapshot: a new job for the same key is not started. */
const LIVE_STATES: ReadonlySet<ReviewExecutionState> = new Set(["queued", "running", "completed"]);

export type ReviewJobFilter = {
  readonly repo?: string;
  readonly prNumber?: number;
  readonly states?: readonly ReviewExecutionState[];
};

const matches = (r: ReviewJobRecord, f: ReviewJobFilter): boolean =>
  (f.repo === undefined || r.job.snapshot.repo === f.repo) &&
  (f.prNumber === undefined || r.job.snapshot.prNumber === f.prNumber) &&
  (f.states === undefined || f.states.includes(r.execution.state));

/** Oldest first, then by job id. */
export const byCreated = (a: ReviewJobRecord, b: ReviewJobRecord): number =>
  a.job.createdAt - b.job.createdAt || (a.job.jobId < b.job.jobId ? -1 : a.job.jobId > b.job.jobId ? 1 : 0);

/** Inserts or replaces `records` in the review_jobs table; the caller owns the transaction. */
const upsert = (db: Database, records: Iterable<ReviewJobRecord>): void => {
  const stmt = db.query(
    `INSERT INTO review_jobs (job_id, created_at, state, record) VALUES (?, ?, ?, ?)
     ON CONFLICT(job_id) DO UPDATE SET created_at = excluded.created_at, state = excluded.state, record = excluded.record`,
  );
  for (const r of records) stmt.run(r.job.jobId, r.job.createdAt, r.execution.state, JSON.stringify(r));
};

/** Writes `jobs` into the review_jobs table (the one-time conversion of review-jobs.json); the caller owns the transaction. */
export const importReviewJobs = (db: Database, jobs: Record<string, ReviewJobRecord>): void => upsert(db, Object.values(jobs));

const warned = new Set<string>();

/** A stored record, or why it is not one (not JSON, or not shaped like a job record). */
const parseRecord = (text: string): ReviewJobRecord | string => {
  try {
    const r: unknown = JSON.parse(text);
    return isRecord(r) && isRecord(r.job) && isRecord(r.job.snapshot) && isRecord(r.execution) ? r as ReviewJobRecord : "unexpected shape";
  } catch (e) { return e instanceof Error ? e.message : String(e); }
};

/**
 * The stored records by job id, oldest first, each `key` derived again from its snapshot so a record stored under an older key format matches.
 * A row that is not a job record is left in the table but read as absent, named in one REVIEW_JOBS_CORRUPT line: a PR
 * without a record is only reviewed again, while an error would stop every merge each tick.
 */
export const readReviewJobRows = (db: Database): Record<string, ReviewJobRecord> => {
  const jobs: Record<string, ReviewJobRecord> = {};
  for (const row of db.query("SELECT job_id, record FROM review_jobs ORDER BY created_at, job_id").all() as { job_id: string; record: string }[]) {
    const r = parseRecord(row.record);
    if (typeof r === "string") {
      const line = `REVIEW_JOBS_CORRUPT ${db.filename}: job ${row.job_id} is not a review job record (${r}); ignoring it, its PR is reviewed again`;
      if (!warned.has(line)) { warned.add(line); console.error(line); }
      continue;
    }
    jobs[r.job.jobId] = { ...r, key: snapshotKey(r.job.snapshot) };
  }
  return jobs;
};

/** The review_jobs table of supervisor.sqlite; every mutation is one IMMEDIATE transaction on a connection opened for it. */
export class ReviewJobs {
  constructor(private readonly stateDir: string) {}
  get(jobId: string): ReviewJobRecord | undefined { return this.read()[jobId]; }
  /** Every record of one snapshot key, oldest first. */
  byKey(key: string): ReviewJobRecord[] { return this.list().filter((r) => r.key === key); }
  list(filter: ReviewJobFilter = {}): ReviewJobRecord[] {
    return Object.values(this.read()).filter((r) => matches(r, filter)).sort(byCreated);
  }
  /**
   * Runs `act` with the current records in one IMMEDIATE transaction. `act` calls `put` for each record it changes; only
   * those rows are upserted. A throw in `act` writes nothing.
   */
  transact<T>(act: (records: Readonly<Record<string, ReviewJobRecord>>, put: (r: ReviewJobRecord) => void) => T): T {
    return this.withDb((db) => immediate(db, () => {
      const jobs = readReviewJobRows(db);
      const put = new Map<string, ReviewJobRecord>();
      const result = act(jobs, (r) => { jobs[r.job.jobId] = r; put.set(r.job.jobId, r); });
      upsert(db, put.values());
      return result;
    }));
  }
  private read(): Record<string, ReviewJobRecord> { return this.withDb(readReviewJobRows); }
  private withDb<T>(use: (db: Database) => T): T {
    const db = openStateDb(this.stateDir);
    try { return use(db); } finally { db.close(); }
  }
}

const require_ = (records: Readonly<Record<string, ReviewJobRecord>>, jobId: string): ReviewJobRecord => {
  const r = records[jobId];
  if (!r) throw new ReviewJobError("unknown_job", jobId);
  return r;
};

const need = (r: ReviewJobRecord, state: ReviewExecutionState, to: string): void => {
  if (r.execution.state !== state) throw new ReviewJobError("bad_state", `${r.job.jobId} is ${r.execution.state}, cannot ${to}`);
};

/** What one job execution reviews: the snapshot key plus the digest of the author response it answers (empty: none). */
export const executionKey = (job: ReviewJob): string => `${snapshotKey(job.snapshot)}+${job.responseSha256 ?? ""}`;

/**
 * Records a new queued job. When a record with the same {@link executionKey} (snapshot key and author response digest,
 * absent equal to absent) is queued, running or completed, that record is returned with `created: false` and nothing is
 * written: an execution is never started twice. The same snapshot with a new response digest (a re-review of a disputed
 * answer at the same head) gets a new job, and so does a key with only stale, error or escalated records. A reused job
 * id for another key throws `duplicate_job_id`.
 */
export const enqueue = (
  store: ReviewJobs, now: number, job: ReviewJob, reason = "queued",
): { readonly record: ReviewJobRecord; readonly created: boolean } =>
  store.transact((records, put) => {
    const key = snapshotKey(job.snapshot);
    const exec = executionKey(job);
    const live = Object.values(records).filter((r) => executionKey(r.job) === exec && LIVE_STATES.has(r.execution.state)).sort(byCreated)[0];
    if (live) return { record: live, created: false };
    if (records[job.jobId]) throw new ReviewJobError("duplicate_job_id", job.jobId);
    const record: ReviewJobRecord = { job, key, execution: { state: "queued", reason }, attempts: 0, updatedAt: now };
    put(record);
    return { record, created: true };
  });

/**
 * queued -> running. Throws `bad_state` from any other state and `key_running` when another record of the same key is
 * already running.
 */
export const markRunning = (store: ReviewJobs, now: number, jobId: string, reviewerLaneKey: string): ReviewJobRecord =>
  store.transact((records, put) => {
    const r = require_(records, jobId);
    need(r, "queued", "start");
    const other = Object.values(records).find((o) => o.key === r.key && o.job.jobId !== jobId && o.execution.state === "running");
    if (other) throw new ReviewJobError("key_running", `${other.job.jobId} already runs ${r.key}`);
    const next: ReviewJobRecord = {
      ...r, execution: { state: "running", startedAt: now, reviewerLaneKey }, attempts: r.attempts + 1, updatedAt: now,
    };
    put(next);
    return next;
  });

/**
 * running -> completed with `receipt`. The receipt must carry this job id and the record's snapshot identity, else
 * `receipt_mismatch`. A job that went stale (or anything but running) throws `bad_state` and stays as it is.
 */
export const complete = (store: ReviewJobs, now: number, jobId: string, receipt: ReviewReceipt): ReviewJobRecord =>
  store.transact((records, put) => {
    const r = require_(records, jobId);
    need(r, "running", "complete");
    if (receipt.jobId !== jobId) throw new ReviewJobError("receipt_mismatch", `receipt is for job ${receipt.jobId}`);
    if (snapshotKey(receiptSnapshot(receipt)) !== r.key) throw new ReviewJobError("receipt_mismatch", "receipt snapshot differs from the job's");
    const next: ReviewJobRecord = { ...r, execution: { state: "completed", receiptId: receipt.receiptId }, receipt, updatedAt: now };
    put(next);
    return next;
  });

/** queued or running -> error. */
export const fail = (store: ReviewJobs, now: number, jobId: string, code: ReviewErrorCode, detail: string): ReviewJobRecord =>
  store.transact((records, put) => {
    const r = require_(records, jobId);
    if (r.execution.state !== "queued" && r.execution.state !== "running") need(r, "running", "fail");
    const next: ReviewJobRecord = { ...r, execution: { state: "error", code, detail }, updatedAt: now };
    put(next);
    return next;
  });

/** queued, running or error -> escalated (the lead decides; no automatic retry). */
export const escalate = (store: ReviewJobs, now: number, jobId: string, reason: string, decisionId?: string): ReviewJobRecord =>
  store.transact((records, put) => {
    const r = require_(records, jobId);
    if (!["queued", "running", "error"].includes(r.execution.state)) need(r, "running", "escalate");
    const next: ReviewJobRecord = {
      ...r, execution: { state: "escalated", reason, ...(decisionId !== undefined ? { decisionId } : {}) }, updatedAt: now,
    };
    put(next);
    return next;
  });

/**
 * Marks stale every queued, running or completed record of the observed PR whose key differs from the observed
 * snapshot's, with a reason naming the changed fields. Returns the records changed. A later {@link complete} for such a
 * job is refused (design 5.6).
 */
export const markStale = (store: ReviewJobs, now: number, observed: ReviewSnapshot): ReviewJobRecord[] =>
  store.transact((records, put) => {
    const key = snapshotKey(observed);
    const changed: ReviewJobRecord[] = [];
    for (const r of Object.values(records).sort(byCreated)) {
      const s = r.job.snapshot;
      if (s.repo !== observed.repo || s.prNumber !== observed.prNumber || r.key === key || !LIVE_STATES.has(r.execution.state)) continue;
      const fields = SNAPSHOT_IDENTITY_FIELDS.filter((f) => s[f] !== observed[f]);
      const next: ReviewJobRecord = { ...r, execution: { state: "stale", reason: `snapshot changed: ${fields.join(", ")}` }, updatedAt: now };
      put(next);
      changed.push(next);
    }
    return changed;
  });

/** Sets bookkeeping fields of one record (snapshot path, release, reviewer close, base race); never its state. */
export const annotate = (store: ReviewJobs, now: number, jobId: string, patch: ReviewJobAnnotation): ReviewJobRecord =>
  store.transact((records, put) => {
    const next: ReviewJobRecord = { ...require_(records, jobId), ...patch, updatedAt: now };
    put(next);
    return next;
  });

/**
 * Records the owner's `outcome` of decision `decisionId` on the capped record `jobId`. The same decision and outcome again
 * writes nothing; a record without a cap, or a cap another decision or outcome already settled, throws `bad_state`.
 */
export const recordReviewDecision = (
  store: ReviewJobs, now: number, jobId: string, decisionId: string, outcome: ReviewDecisionOutcome,
): ReviewJobRecord =>
  store.transact((records, put) => {
    const r = require_(records, jobId);
    const cap = r.capReached;
    if (!cap) throw new ReviewJobError("bad_state", `${jobId} reached no review limit`);
    const known = cap.ownerDecision;
    if (known?.decisionId === decisionId && known.outcome === outcome) return r;
    if (known) throw new ReviewJobError("bad_state", `${jobId} was already decided ${known.outcome} by ${known.decisionId}`);
    const next: ReviewJobRecord = { ...r, capReached: { ...cap, decisionId: cap.decisionId ?? decisionId, ownerDecision: { decisionId, outcome, at: now } }, updatedAt: now };
    put(next);
    return next;
  });

/**
 * Records on the capped record `jobId` the owner decision opened for its cap, merged into the cap as it is now (an outcome
 * the CLI recorded meanwhile stays). A cap that already names a decision is left as it is.
 */
export const noteCapDecision = (store: ReviewJobs, now: number, jobId: string, decisionId: string): ReviewJobRecord =>
  store.transact((records, put) => {
    const r = require_(records, jobId);
    if (!r.capReached) throw new ReviewJobError("bad_state", `${jobId} reached no review limit`);
    if (r.capReached.decisionId) return r;
    const next: ReviewJobRecord = { ...r, capReached: { ...r.capReached, decisionId }, updatedAt: now };
    put(next);
    return next;
  });

/** queued -> queued with a new reason (a held launch); unchanged reason writes nothing. Throws `bad_state` otherwise. */
export const requeue = (store: ReviewJobs, now: number, jobId: string, reason: string): ReviewJobRecord =>
  store.transact((records, put) => {
    const r = require_(records, jobId);
    need(r, "queued", "requeue");
    if (r.execution.state === "queued" && r.execution.reason === reason) return r;
    const next: ReviewJobRecord = { ...r, execution: { state: "queued", reason }, updatedAt: now };
    put(next);
    return next;
  });

/**
 * Reconciles the store after a supervisor restart. Queued, completed and stale records are untouched; a running record
 * whose reviewer lane is not alive becomes error `runner_lost`; alive or unknown stays running. Never creates a job.
 * Returns the records changed.
 */
export const recoverAfterRestart = (
  store: ReviewJobs, now: number, isLaneAlive: (laneKey: string) => boolean | "unknown",
): ReviewJobRecord[] =>
  store.transact((records, put) => {
    const changed: ReviewJobRecord[] = [];
    for (const r of Object.values(records).sort(byCreated)) {
      if (r.execution.state !== "running" || isLaneAlive(r.execution.reviewerLaneKey) !== false) continue;
      const next: ReviewJobRecord = {
        ...r, execution: { state: "error", code: "runner_lost", detail: `reviewer lane ${r.execution.reviewerLaneKey} is gone after restart` }, updatedAt: now,
      };
      put(next);
      changed.push(next);
    }
    return changed;
  });
