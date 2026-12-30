/** The SQLite store of GitHub state: the snapshot's gh_* tables and the import of github-events.json. */
import { chmodSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { isRecord } from "./guards.ts";
import { syncDir } from "./durable-write.ts";
import { SQLITE_FILE, StoreError } from "./store.ts";

export const GITHUB_FILE = "github-events.json";
/** github-events.json after its import into the store, kept read-only for audit. */
export const PRE_SQLITE_GITHUB_FILE = "github-events.json.pre-sqlite";

/** `usedAt`: the last read that used it; a response no read used for RETENTION.statusHistoryMs is dropped. */
export type Cached = { readonly etag?: string; readonly body: unknown; readonly next?: string; readonly usedAt?: number };
export type Pull = {
  readonly number: number;
  readonly state: string;
  readonly sha: string;
  readonly branch: string;
  /**
   * The head repository (`owner/repo`, lowercased) the PR's branch lives in; absent when GitHub reports none (a deleted
   * fork) or the snapshot predates it. Only a head equal to the PR's own repo is a same-repo PR a lane may own.
   */
  readonly headRepo?: string;
  readonly updated: string;
  readonly url: string;
  readonly conflicting: boolean;
  readonly checks: "pending" | "failing" | "green" | "none";
  readonly activity: readonly string[];
};
export type Issue = { readonly state: string; readonly reopens: number };
export type RepoState = {
  readonly cache: Readonly<Record<string, Cached>>;
  readonly pulls: Readonly<Record<string, Pull>>;
  /** Absent until the first issue poll of this repo, which only records a baseline. */
  readonly issues?: Readonly<Record<string, Issue>>;
};
export type State = {
  readonly repos: Readonly<Record<string, RepoState>>;
  readonly failures: Readonly<Record<string, number>>;
  /** When the last issue poll or standalone snapshot finished, for dori status. */
  readonly polledAt?: number;
};
const EMPTY: State = { repos: {}, failures: {} };

/**
 * The response fields the reads use. The cache keeps only these: a cached PR is a few hundred bytes, not tens of KB.
 */
const READ_FIELDS = new Set([
  "number", "state", "updated_at", "merged_at", "head", "sha", "ref", "repo", "full_name", "html_url", "mergeable", "mergeable_state", "check_runs",
  "conclusion", "status", "statuses", "id", "user", "login", "type", "submitted_at", "created_at", "pull_request", "base",
]);
export const slimBody = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(slimBody);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => READ_FIELDS.has(key)).map(([key, field]) => [key, slimBody(field)]));
};
/** Read-only view of the snapshot state; unlike GitHubEvents it never creates the state directory. */
export const githubSummary = (stateDir: string): {
  readonly polledAt?: number;
  readonly failures: Readonly<Record<string, number>>;
  /** Repos whose issues have a recorded baseline. */
  readonly issueRepos: readonly string[];
} => {
  try {
    const db = new Database(join(stateDir, SQLITE_FILE), { readonly: true });
    let s: Partial<State>;
    try { s = loadGithub(db, false); } finally { db.close(); }
    return {
      ...(typeof s.polledAt === "number" ? { polledAt: s.polledAt } : {}),
      failures: s.failures ?? {},
      issueRepos: Object.entries(s.repos ?? {}).filter(([, r]) => r.issues !== undefined).map(([repo]) => repo).sort(),
    };
  } catch {
    return { failures: {}, issueRepos: [] };
  }
};

type Row = Record<string, string | number | null>;
const POLLED_AT = "github_polled_at";

/**
 * The snapshot state from the store's gh_* tables; without `full` only repos, failures and the poll time (dori status).
 */
export const loadGithub = (db: Database, full = true): State => {
  const repos: Record<string, { cache: Record<string, Cached>; pulls: Record<string, Pull>; issues?: Record<string, Issue> }> = {};
  const failures: Record<string, number> = {};
  for (const row of db.query("SELECT * FROM gh_repos ORDER BY repo").all() as Row[]) {
    const repo = String(row.repo);
    if (row.polled) repos[repo] = { cache: {}, pulls: {}, ...(row.issues ? { issues: {} } : {}) };
    if (row.failed_at !== null) failures[repo] = Number(row.failed_at);
  }
  if (full) {
    for (const row of db.query("SELECT * FROM gh_prs").all() as Row[]) {
      const repo = repos[String(row.repo)];
      if (!repo) continue;
      repo.pulls[String(row.number)] = {
        number: Number(row.number), state: String(row.state), sha: String(row.sha), branch: String(row.branch),
        ...(row.head_repo !== null && row.head_repo !== undefined ? { headRepo: String(row.head_repo) } : {}), updated: String(row.updated),
        url: String(row.url), conflicting: row.conflicting === 1, checks: String(row.checks) as Pull["checks"], activity: JSON.parse(String(row.activity)) as string[],
      };
    }
    for (const row of db.query("SELECT * FROM gh_issues").all() as Row[]) {
      const issues = repos[String(row.repo)]?.issues;
      if (issues) issues[String(row.number)] = { state: String(row.state), reopens: Number(row.reopens) };
    }
    for (const row of db.query("SELECT * FROM gh_cache").all() as Row[]) {
      const repo = repos[String(row.repo)];
      if (!repo) continue;
      repo.cache[String(row.path)] = {
        ...(row.etag !== null ? { etag: String(row.etag) } : {}), body: JSON.parse(String(row.body)),
        ...(row.next !== null ? { next: String(row.next) } : {}), ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}),
      };
    }
  }
  const polledAt = (db.query("SELECT value FROM meta WHERE key = ?").get(POLLED_AT) as { value: string } | null)?.value;
  return { repos, failures, ...(polledAt !== undefined ? { polledAt: Number(polledAt) } : {}) };
};

export const headOf = (p: Pull): { readonly headRepo?: string } => (p.headRepo !== undefined ? { headRepo: p.headRepo } : {});

const samePull = (a: Pull | undefined, b: Pull): boolean => a !== undefined && a.state === b.state && a.sha === b.sha && a.branch === b.branch && a.headRepo === b.headRepo &&
  a.updated === b.updated && a.url === b.url && a.conflicting === b.conflicting && a.checks === b.checks &&
  a.activity.length === b.activity.length && a.activity.every((id, i) => id === b.activity[i]);

/** Writes only what differs between two snapshot states, in one transaction: a 304 pass writes almost nothing. */
export const saveGithub = (db: Database, prev: State, next: State): void => {
  const repoRow = db.prepare(`INSERT INTO gh_repos (repo, polled, issues) VALUES (?, 1, ?)
    ON CONFLICT (repo) DO UPDATE SET polled = 1, issues = excluded.issues`);
  const failed = db.prepare(`INSERT INTO gh_repos (repo, failed_at) VALUES (?, ?) ON CONFLICT (repo) DO UPDATE SET failed_at = excluded.failed_at`);
  const pull = db.prepare(`INSERT OR REPLACE INTO gh_prs (repo, number, state, sha, branch, head_repo, updated, url, conflicting, checks, activity)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const issue = db.prepare("INSERT OR REPLACE INTO gh_issues (repo, number, state, reopens) VALUES (?, ?, ?, ?)");
  const cached = db.prepare("INSERT OR REPLACE INTO gh_cache (repo, path, etag, body, next, used_at) VALUES (?, ?, ?, ?, ?, ?)");
  const uncache = db.prepare("DELETE FROM gh_cache WHERE repo = ? AND path = ?");
  db.transaction(() => {
    for (const [repo, state] of Object.entries(next.repos)) {
      const old = prev.repos[repo];
      if (old === state) continue;
      if (!old || (old.issues === undefined) !== (state.issues === undefined)) repoRow.run(repo, state.issues ? 1 : 0);
      for (const [number, p] of Object.entries(state.pulls)) {
        if (!samePull(old?.pulls[number], p)) pull.run(repo, p.number, p.state, p.sha, p.branch, p.headRepo ?? null, p.updated, p.url, p.conflicting ? 1 : 0, p.checks, JSON.stringify(p.activity));
      }
      for (const [number, i] of Object.entries(state.issues ?? {})) {
        const was = old?.issues?.[number];
        if (was?.state !== i.state || was.reopens !== i.reopens) issue.run(repo, Number(number), i.state, i.reopens);
      }
      for (const [path, entry] of Object.entries(state.cache)) {
        if (old?.cache[path] !== entry) cached.run(repo, path, entry.etag ?? null, JSON.stringify(entry.body), entry.next ?? null, entry.usedAt ?? null);
      }
      for (const path of Object.keys(old?.cache ?? {})) if (!(path in state.cache)) uncache.run(repo, path);
    }
    if (prev.failures !== next.failures) {
      for (const [repo, at] of Object.entries(next.failures)) if (prev.failures[repo] !== at) failed.run(repo, at);
      for (const repo of Object.keys(prev.failures)) if (!(repo in next.failures)) failed.run(repo, null);
    }
    if (prev.polledAt !== next.polledAt && next.polledAt !== undefined) {
      db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(POLLED_AT, String(next.polledAt));
    }
  })();
};

/**
 * Moves github-events.json into the store's gh_* tables (caller holds the supervisor lock): cached bodies are slimmed
 * and stamped as used now, and the read-back must equal that state or nothing is kept. retireGithubFile then keeps the
 * file read-only as github-events.json.pre-sqlite; a crash before that imports it again, replacing the rows.
 */
export const importGithub = (db: Database, stateDir: string, now: number): { readonly repos: number; readonly prs: number; readonly cache: number } => {
  const path = join(stateDir, GITHUB_FILE);
  const malformed = (what: string): StoreError => new StoreError(`STORE_IMPORT_MALFORMED ${path} ${what}`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch (e) {
    if (e instanceof SyntaxError) throw malformed("is not valid JSON");
    throw e;
  }
  if (!isRecord(raw) || !isRecord(raw.repos)) throw malformed("has no repos object");
  if (raw.failures !== undefined && !isRecord(raw.failures)) throw malformed("has a failures value that is not an object");
  for (const [repo, state] of Object.entries(raw.repos)) {
    if (!isRecord(state)) throw malformed(`repo ${repo} is not an object`);
    for (const field of ["pulls", "cache", "issues"] as const) {
      const value = state[field];
      if (value === undefined) continue;
      if (!isRecord(value)) throw malformed(`repo ${repo} ${field} is not an object`);
      for (const [key, entry] of Object.entries(value)) if (!isRecord(entry)) throw malformed(`repo ${repo} ${field} ${key} is not an object`);
    }
  }
  // Shallow: entry fields are not checked; the read-back below refuses any state the tables cannot hold.
  const source = raw as Partial<State>;
  const repos = Object.fromEntries(Object.entries(source.repos!).map(([repo, state]): [string, RepoState] => [repo, {
    ...state,
    cache: Object.fromEntries(Object.entries(state.cache ?? {}).map(([key, entry]) => [key, {
      ...(entry.etag !== undefined ? { etag: entry.etag } : {}), body: slimBody(entry.body), ...(entry.next !== undefined ? { next: entry.next } : {}),
      usedAt: entry.usedAt ?? now,
    }])),
    pulls: state.pulls ?? {},
  }]));
  const target: State = { repos, failures: source.failures ?? {}, ...(typeof source.polledAt === "number" ? { polledAt: source.polledAt } : {}) };
  let prs = 0;
  let cache = 0;
  db.transaction(() => {
    for (const table of ["gh_repos", "gh_prs", "gh_issues", "gh_cache"]) db.exec(`DELETE FROM ${table}`);
    db.query("DELETE FROM meta WHERE key = ?").run(POLLED_AT);
    saveGithub(db, EMPTY, target);
    const back = loadGithub(db);
    if (!Bun.deepEquals(JSON.parse(JSON.stringify(back)), JSON.parse(JSON.stringify(target)))) {
      throw new StoreError(`STORE_IMPORT_MISMATCH the imported GitHub state differs from ${path}; nothing imported`);
    }
    for (const state of Object.values(back.repos)) { prs += Object.keys(state.pulls).length; cache += Object.keys(state.cache).length; }
  })();
  return { repos: Object.keys(repos).length, prs, cache };
};

/** After its import reached the store: github-events.json is kept read-only for audit, and no longer read. */
export const retireGithubFile = (stateDir: string): void => {
  const path = join(stateDir, GITHUB_FILE);
  const pre = join(stateDir, PRE_SQLITE_GITHUB_FILE);
  renameSync(path, pre);
  chmodSync(pre, 0o400);
  syncDir(stateDir);
};
