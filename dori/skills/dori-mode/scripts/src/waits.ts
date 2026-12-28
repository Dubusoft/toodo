import { closeSync, existsSync, fsyncSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";

import { fetchHttp } from "./messenger/http.ts";
import type { GitHubApi } from "./github-types.ts";
import type { GitHubPass } from "./github-signals.ts";
import type { Runner } from "./run.ts";
import type { EventMeta } from "./supervise-journal.ts";
import { checkSignal, githubSignal, parseSignal, SignalSyntaxError, type Check } from "./signals.ts";
import { machineLabel, REMOTE_MARGIN_MS, remoteWaitCheck } from "./remote-jobs.ts";
import { type RunnerCall, RunnerUnavailable } from "./runner/call.ts";
import { syncDir } from "./durable-write.ts";
import { immediate, openStateDb } from "./store.ts";

export class WaitError extends Error {}
export const WAIT_CHECK_MS = 10_000;
export const WAIT_MAX_FAILURES = 30;
/** The retired JSON file; the conversion imports it into the waits table. */
export const WAITS_FILE = "waits.json";

/** Quarantine notices of a retired waits.json, including those created by a different CLI process. */
export const unreportedCorruptWaits = (stateDir: string): string[] => {
  if (!existsSync(stateDir)) return [];
  return readdirSync(stateDir)
    .filter((name) => name.startsWith(`${WAITS_FILE}.corrupt-`) && !name.endsWith(".reported"))
    .map((name) => join(stateDir, name))
    .filter((path) => !existsSync(`${path}.reported`))
    .sort();
};

type Outcome = "WAIT_DONE" | "WAIT_TIMEOUT" | "WAIT_FAILED";
const OUTCOMES: readonly unknown[] = ["WAIT_DONE", "WAIT_TIMEOUT", "WAIT_FAILED"];

/**
 * What a met check tells the lead (`--on-success`). `wake` (the default): urgent `WAIT_DONE`, a decision to resolve.
 * `digest`: `WAIT_DONE_DIGEST`, delivered with the next urgent wake and never a decision. `silent`: `WAIT_DONE_SILENT`,
 * journaled for the engine only. A timeout or a failure always wakes the lead.
 */
const ON_SUCCESS = ["wake", "digest", "silent"] as const;
export type OnSuccess = (typeof ON_SUCCESS)[number];
const SUCCESS_KIND: Readonly<Record<OnSuccess, string>> = { wake: "WAIT_DONE", digest: "WAIT_DONE_DIGEST", silent: "WAIT_DONE_SILENT" };
const isOnSuccess = (value: unknown): value is OnSuccess => (ON_SUCCESS as readonly unknown[]).includes(value);

/** The event line a settled wait emits. */
const outcomeLine = (wait: Wait, outcome: Outcome, why = ""): string =>
  `${outcome === "WAIT_DONE" ? SUCCESS_KIND[wait.onSuccess ?? "wake"] : outcome} ${wait.key} ${wait.note}${why}${wait.thread ? ` thread=${wait.thread}` : ""}`;

export type Wait = {
  readonly id: string;
  readonly key: string;
  readonly until: string;
  readonly note: string;
  readonly thread?: string;
  readonly cwd: string;
  readonly everyMs: number;
  readonly deadline?: number;
  readonly nextAt: number;
  readonly outcome?: Outcome;
  /** Consecutive operational check failures; a successful check, even if unmet, resets it. */
  readonly failures?: number;
  /** The runner that checks this wait (`wait.check`); absent: the supervisor host checks it. */
  readonly machine?: string;
  /** Absent: `wake`. */
  readonly onSuccess?: OnSuccess;
};

type Registration = {
  readonly key: string;
  readonly until: string;
  readonly note: string;
  readonly thread?: string;
  readonly cwd: string;
  readonly every?: string;
  readonly timeout?: string;
  /** A runner label; absent or `local`: the supervisor host. */
  readonly machine?: string;
  /** `wake`, `digest` or `silent`; absent: `wake`. */
  readonly onSuccess?: string;
};

const positive = (value: string, name: string): number => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new WaitError(`${name} must be positive`);
  return n;
};

/** A stored wait, validated field by field; anything else throws WaitError. */
export const decodeWait = (value: unknown): Wait => {
  if (typeof value !== "object" || value === null ||
      !("id" in value) || typeof value.id !== "string" ||
      !("key" in value) || typeof value.key !== "string" ||
      !("until" in value) || typeof value.until !== "string" ||
      !("note" in value) || typeof value.note !== "string" ||
      !("cwd" in value) || typeof value.cwd !== "string" ||
      !("everyMs" in value) || typeof value.everyMs !== "number" || !Number.isFinite(value.everyMs) || value.everyMs <= 0 ||
      !("nextAt" in value) || typeof value.nextAt !== "number" || !Number.isFinite(value.nextAt) ||
      ("thread" in value && typeof value.thread !== "string") ||
      ("deadline" in value && (typeof value.deadline !== "number" || !Number.isFinite(value.deadline))) ||
      ("outcome" in value && !OUTCOMES.includes(value.outcome)) ||
      ("failures" in value && (typeof value.failures !== "number" || !Number.isInteger(value.failures) || value.failures < 0)) ||
      ("machine" in value && typeof value.machine !== "string") ||
      ("onSuccess" in value && !isOnSuccess(value.onSuccess))) {
    throw new WaitError("invalid wait state");
  }
  return {
    id: value.id, key: value.key, until: value.until, note: value.note, cwd: value.cwd,
    everyMs: value.everyMs, nextAt: value.nextAt,
    ...("thread" in value && typeof value.thread === "string" ? { thread: value.thread } : {}),
    ...("deadline" in value && typeof value.deadline === "number" ? { deadline: value.deadline } : {}),
    ...("outcome" in value && OUTCOMES.includes(value.outcome) ? { outcome: value.outcome as Outcome } : {}),
    ...("failures" in value && typeof value.failures === "number" && value.failures > 0 ? { failures: value.failures } : {}),
    ...("machine" in value && typeof value.machine === "string" ? { machine: value.machine } : {}),
    ...("onSuccess" in value && isOnSuccess(value.onSuccess) && value.onSuccess !== "wake" ? { onSuccess: value.onSuccess } : {}),
  };
};

const CORRUPT_KEY = "waits.corrupt:";

/** Replaces the table contents with `waits`, in list order. */
export const importWaits = (db: Database, waits: readonly Wait[]): void => {
  db.exec("DELETE FROM waits");
  const insert = db.query("INSERT INTO waits (id, key, pos, record) VALUES (?, ?, ?, ?)");
  waits.forEach((wait, pos) => insert.run(wait.id, wait.key, pos, JSON.stringify(wait)));
};

/** The waits table in list order; a row that does not decode throws. */
export const readWaitRows = (db: Database): Wait[] =>
  (db.query("SELECT record FROM waits ORDER BY pos").all() as { record: string }[]).map((row) => decodeWait(JSON.parse(row.record)));

/** CLI mutations and sweep commits serialize on one IMMEDIATE transaction; checks never hold it. */
export class Waits {
  /** Process-local so the first pass after a restart checks even a wait whose persisted nextAt is in the future. */
  private checked = new Set<string>();
  /**
   * Machine waits use the remote runner except for GitHub signals, which use the supervisor's gh sign-in.
   */
  constructor(
    private readonly stateDir: string, private readonly maxFailures = WAIT_MAX_FAILURES, private readonly remote?: RunnerCall,
    private readonly github?: GitHubApi,
  ) {}

  private locked<T>(act: (waits: Wait[], save: (waits: readonly Wait[]) => void, db: Database) => T): T {
    const db = openStateDb(this.stateDir);
    try {
      return immediate(db, () => act(this.load(db), (waits) => importWaits(db, waits), db));
    } finally { db.close(); }
  }

  /** A row that does not decode is deleted and left as a WAITS_CORRUPT notice for reportCorruptWaits; the rest load. */
  private load(db: Database): Wait[] {
    const waits: Wait[] = [];
    for (const row of db.query("SELECT id, record FROM waits ORDER BY pos").all() as { id: string; record: string }[]) {
      try {
        waits.push(decodeWait(JSON.parse(row.record)));
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        db.query("DELETE FROM waits WHERE id = ?").run(row.id);
        db.query("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(`${CORRUPT_KEY}${row.id}`,
          `WAITS_CORRUPT wait ${row.id} did not decode (${why}) and was dropped; register it again`);
        console.error(`WAITS_CORRUPT dropped wait ${row.id}: ${why}`);
      }
    }
    return waits;
  }

  private syncDir(): void {
    syncDir(this.stateDir);
  }

  /** Emit before marking reported, so enqueue failures/restarts retry the same stable ID. */
  reportCorruptWaits(emit: (id: string, line: string) => void): void {
    const notices = this.locked((_waits, _save, db) =>
      db.query("SELECT key, value FROM kv WHERE key LIKE ? ORDER BY key").all(`${CORRUPT_KEY}%`) as { key: string; value: string }[]);
    for (const row of notices) {
      try {
        emit(`waits-corrupt:${row.key.slice(CORRUPT_KEY.length)}`, row.value);
        this.locked((_waits, _save, db) => { db.query("DELETE FROM kv WHERE key = ?").run(row.key); });
      } catch (e) {
        console.error(`WAITS_CORRUPT_REPORT_ERROR ${row.key} ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    for (const aside of unreportedCorruptWaits(this.stateDir)) {
      try {
        emit(`waits-corrupt:${aside}`, `WAITS_CORRUPT ${WAITS_FILE} did not parse and was moved to ${aside}; every wait in it is dropped, register them again`);
        const fd = openSync(`${aside}.reported`, "w", 0o600);
        try { fsyncSync(fd); } finally { closeSync(fd); }
        this.syncDir();
      } catch (e) {
        console.error(`WAITS_CORRUPT_REPORT_ERROR ${aside} ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  list(): Wait[] { return this.locked((waits) => waits); }

  register(input: Registration, now: number): Wait {
    if (!/^[a-z0-9][a-z0-9._-]{0,60}$/.test(input.key)) throw new WaitError("wait key must be 1-61 lowercase letters, digits, dots, underscores or hyphens");
    if (!input.note.trim()) throw new WaitError("--note is required");
    parseSignal(input.until);
    const everyMs = positive(input.every ?? "60", "--every") * 1000;
    const deadline = input.timeout === undefined ? undefined : now + positive(input.timeout, "--timeout") * 60_000;
    if (!Number.isFinite(everyMs) || (deadline !== undefined && !Number.isFinite(deadline))) throw new WaitError("wait duration is too large");
    const machine = machineLabel(input.machine, (why) => new WaitError(`--machine: ${why}`));
    const onSuccess = input.onSuccess ?? "wake";
    if (!isOnSuccess(onSuccess)) throw new WaitError(`--on-success must be one of ${ON_SUCCESS.join(", ")}`);
    const wait: Wait = {
      id: randomUUID(), key: input.key, until: input.until, note: input.note, cwd: input.cwd,
      everyMs, nextAt: now, ...(deadline === undefined ? {} : { deadline }),
      ...(input.thread ? { thread: input.thread } : {}),
      ...(machine ? { machine } : {}),
      ...(onSuccess === "wake" ? {} : { onSuccess }),
    };
    return this.locked((waits, save) => {
      if (waits.some((w) => w.key === wait.key)) throw new WaitError(`wait ${wait.key} already exists; cancel it first`);
      save([...waits, wait]);
      return wait;
    });
  }

  cancel(key: string): boolean {
    return this.locked((waits, save) => {
      const remaining = waits.filter((w) => w.key !== key);
      if (remaining.length === waits.length) return false;
      save(remaining);
      return true;
    });
  }

  async tick(
    now: () => number,
    run: Runner,
    emit: (id: string, line: string, meta?: EventMeta) => void,
    check: (wait: Wait, signal: AbortSignal) => Promise<Check> = (wait, signal) =>
      checkSignal(wait.until, (argv, opts) => run(argv, { ...opts, ...(wait.machine ? {} : { cwd: wait.cwd }), timeoutMs: WAIT_CHECK_MS }), {
        ...(wait.machine ? {} : { cwd: wait.cwd }), http: (req) => fetchHttp({ ...req, signal }), github: this.github,
      }),
    pass?: Pick<GitHubPass, "repos" | "issueRepos" | "sync">,
  ): Promise<void> {
    this.reportCorruptWaits(emit);
    const due = this.locked((waits, save) => {
      const at = now();
      const due = waits.filter((w) => {
        if (w.outcome || (w.deadline !== undefined && w.deadline <= at)) return true;
        if (pass) {
          try {
            const signal = parseSignal(w.until);
            if (signal.kind === "pr" || signal.kind === "merged") {
              // A failed check has no signal to bring it back, so it is retried on the wait's own interval.
              return pass.sync || !this.checked.has(w.id) || pass.repos.has(signal.repo.toLowerCase())
                || (w.failures !== undefined && w.nextAt <= at);
            }
            if (signal.kind === "closed" && pass.issueRepos.has(signal.repo.toLowerCase())) return true;
          } catch (error) {
            // Leave a malformed legacy signal to the normal bounded check and failure policy.
            if (!(error instanceof SignalSyntaxError)) throw error;
          }
        }
        return w.nextAt <= at;
      });
      // An early webhook check must not push back an issue wait's regular deadline.
      if (due.length) save(waits.map((w) => due.includes(w) && w.nextAt <= at ? { ...w, nextAt: at + w.everyMs } : w));
      if (pass) this.checked = new Set(waits.map((w) => w.id));
      return due;
    });
    await Promise.all(due.map(async (wait) => {
      const remote = this.remote;
      // Only checks dispatched to a runner need a network round trip on top of the check.
      const local = wait.machine === undefined || githubSignal(wait.until);
      const checkOf: typeof check = local ? check
        : remote ? remoteWaitCheck(remote, wait.machine, WAIT_CHECK_MS + REMOTE_MARGIN_MS)
        : async () => { throw new RunnerUnavailable(wait.machine ?? "", "disconnected", "runner calls are not available"); };
      const limit = local ? WAIT_CHECK_MS : WAIT_CHECK_MS + REMOTE_MARGIN_MS;
      try {
        let outcome = wait.outcome;
        let failure: string | undefined;
        if (!outcome && wait.deadline !== undefined && wait.deadline <= now()) outcome = "WAIT_TIMEOUT";
        if (!outcome) {
          const controller = new AbortController();
          const budget = Math.min(limit, wait.deadline === undefined ? limit : Math.max(0, wait.deadline - now()));
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const checked = await Promise.race([
              checkOf(wait, controller.signal),
              new Promise<Check>((_, reject) => {
                timer = setTimeout(() => {
                  controller.abort();
                  reject(new WaitError("wait check timed out"));
                }, budget);
              }),
            ]);
            if (wait.deadline !== undefined && wait.deadline <= now()) outcome = "WAIT_TIMEOUT";
            else if (checked.githubAuth) {
              failure = checked.detail;
              emit(`wait-github:${wait.id}`, `HOST_GITHUB wait ${wait.key} ${failure}`);
            } else if (checked.error !== undefined) failure = checked.error;
            else if (checked.ok) outcome = "WAIT_DONE";
          } catch (e) {
            if (wait.deadline !== undefined && wait.deadline <= now()) outcome = "WAIT_TIMEOUT";
            else failure = e instanceof Error ? e.message : String(e);
          } finally { clearTimeout(timer); controller.abort(); }
        }
        if (!outcome) {
          if (failure !== undefined) console.error(`WAIT_ERROR ${wait.key} ${failure}`);
          if (failure === undefined && !wait.failures) return;
          const failed = this.locked((waits, save) => {
            const current = waits.find((w) => w.id === wait.id);
            if (!current) return false; // cancelled/replaced during the check
            const failures = failure === undefined ? 0 : (current.failures ?? 0) + 1;
            const capped = current.deadline === undefined && failures >= this.maxFailures;
            const { failures: _, ...rest } = current;
            save(waits.map((w) => w.id === wait.id ? { ...rest, ...(failures ? { failures } : {}), ...(capped ? { outcome: "WAIT_FAILED" as const } : {}) } : w));
            return capped;
          });
          if (!failed) return;
          outcome = "WAIT_FAILED";
        }
        this.settle(wait.id, outcome, emit);
      } catch (e) {
        console.error(`WAIT_ERROR ${wait.key} ${e instanceof Error ? e.message : String(e)}`);
      }
    }));
  }

  /**
   * A `wait.result WAIT_DONE` from runner `label`: the open wait `waitId` on that machine ends as a local WAIT_DONE
   * does (same event id and line). Anything else (another runner's wait, an unknown or settled one) is ignored.
   */
  settleRemote(label: string, waitId: string, emit: (id: string, line: string, meta?: EventMeta) => void): void {
    this.settle(waitId, "WAIT_DONE", emit, (wait) => wait.machine === label && !wait.outcome && !githubSignal(wait.until));
  }

  /**
   * Marks the wait `id` with `outcome` and commits, emits outside any transaction (the emit may write the same
   * database through another connection), then removes the wait: an emit that throws leaves the outcome stored, so the
   * next tick replays the same event id. A wait that is gone or that `accept` refuses is ignored.
   */
  private settle(id: string, outcome: Outcome, emit: (id: string, line: string, meta?: EventMeta) => void, accept: (wait: Wait) => boolean = () => true): void {
    const wait = this.locked((waits, save) => {
      const found = waits.find((w) => w.id === id);
      if (!found || !accept(found)) return undefined; // cancelled/replaced during the check
      save(waits.map((w) => w.id === id ? { ...w, outcome } : w));
      return found;
    });
    if (!wait) return;
    const why = outcome === "WAIT_FAILED" ? ` (${wait.failures ?? 0} checks in a row failed; no --timeout set)` : "";
    emit(`wait:${id}`, outcomeLine(wait, outcome, why), wait.key ? { lane: wait.key } : undefined);
    this.locked((waits, save) => save(waits.filter((w) => w.id !== id)));
  }
}
