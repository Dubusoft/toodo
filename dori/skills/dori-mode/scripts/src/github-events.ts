import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";

import type { FlowDeps } from "./done-flow.ts";
import { isRecord } from "./guards.ts";
import { syncDir } from "./durable-write.ts";
import type { GitHubApi } from "./github-types.ts";
import type { GitHubPass } from "./github-signals.ts";
import type { LaneOps } from "./lane-ops.ts";
import { mapLimit } from "./map-limit.ts";
import type { Lane } from "./registry.ts";
import { Repos } from "./repos.ts";
import type { Runner } from "./run.ts";
import { parseSignal, splitDone } from "./signals.ts";
import { RETENTION, SQLITE_FILE, SqliteStore, StoreError } from "./store.ts";
import { githubRepoFromRemote } from "./git-remote.ts";
import type { GitHubSignal } from "../../../../../host/src/protocol.ts";

export class GitHubError extends Error {}

export const GITHUB_FILE = "github-events.json";
/** github-events.json after its import into the store, kept read-only for audit. */
export const PRE_SQLITE_GITHUB_FILE = "github-events.json.pre-sqlite";
/**
 * PRs of one repo inspected at once in a read. Each open PR costs about six `gh api` calls; read one after another,
 * a repo with a dozen open PRs overran the read's time budget (githubTimeoutMs) and the read ended `exit=124`.
 */
const PULL_CONCURRENCY = 4;
/** GitHub computes mergeability lazily after a base move. Bound both the refresh and the final merge check. */
export const MERGEABILITY_READS = 5;
export const MERGEABILITY_PAUSE_MS = 3_000;
/** A cached response's use time is rewritten at most this often, so a 304 costs no write. */
const CACHE_TOUCH_MS = 24 * 60 * 60_000;

type Json = Readonly<Record<string, unknown>>;
/** `usedAt`: the last read that used it; a response no read used for RETENTION.statusHistoryMs is dropped. */
type Cached = { readonly etag?: string; readonly body: unknown; readonly next?: string; readonly usedAt?: number };
type Pull = {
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
export type OpenPull = Pick<Pull, "number" | "sha" | "branch" | "headRepo" | "url" | "conflicting" | "checks"> & { readonly repo: string };

/**
 * Whether the PR's head branch lives in the PR's own repository. A fork PR (or one whose head repo is unknown) is
 * never owned by a lane: anyone can open one with any branch name, so neither its number nor its branch binds it.
 */
export const sameRepoHead = (pull: { readonly repo: string; readonly headRepo?: string }): boolean =>
  pull.headRepo !== undefined && pull.headRepo.toLowerCase() === pull.repo.toLowerCase();
type Issue = { readonly state: string; readonly reopens: number };
type RepoState = {
  readonly cache: Readonly<Record<string, Cached>>;
  readonly pulls: Readonly<Record<string, Pull>>;
  /** Absent until the first issue poll of this repo, which only records a baseline. */
  readonly issues?: Readonly<Record<string, Issue>>;
};
type State = {
  readonly repos: Readonly<Record<string, RepoState>>;
  readonly failures: Readonly<Record<string, number>>;
  /** When the last issue poll or standalone snapshot finished, for dori status. */
  readonly polledAt?: number;
};
type Targets = { numbers: Set<number>; branches: Set<string> };
/** Per followed repo (lowercased), the PR numbers and branches the lanes name in it. */
export type GitHubTargets = Map<string, Targets>;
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
type Emit = (id: string, line: string) => void;

const object = (value: unknown): Json => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new GitHubError("expected GitHub object");
  return value as Json;
};
const array = (value: unknown): readonly unknown[] => {
  if (!Array.isArray(value)) throw new GitHubError("expected GitHub array");
  return value;
};
const text = (value: unknown): string => typeof value === "string" ? value : "";

/**
 * Long-lived integration branches. A checkout that sits on one (a review-only lane working in the main clone) has not
 * opened the PRs whose head is that branch, such as every dev -> main release PR, so its checkout never claims them; a
 * Done signal that names one still does.
 */
const INTEGRATION_BRANCHES: ReadonlySet<string> = new Set(["main", "master", "dev", "develop"]);

/**
 * Registry signals carry PR identity; a lane worktree carries its branch identity (never an integration branch). A lane
 * whose runner could not answer is added to `unresolved`: its targets may be incomplete this time, which is not evidence
 * that it owns no PR.
 */
export const githubTargets = async (lanes: readonly Lane[], ops: Pick<LaneOps, "inspect">, unresolved?: Set<string>): Promise<GitHubTargets> => {
  const targets = new Map<string, Targets>();
  const target = (repo: string): Targets => {
    const key = repo.toLowerCase();
    let hit = targets.get(key);
    if (!hit) { hit = { numbers: new Set(), branches: new Set() }; targets.set(key, hit); }
    return hit;
  };
  const inspections = await Promise.all(lanes.map(async (lane) => lane.machine ? undefined :
    await ops.inspect(lane, { git: true, roots: lane.worktrees ?? [] }).catch(() => { unresolved?.add(lane.key); return undefined; })));
  for (const [index, lane] of lanes.entries()) {
    for (const part of splitDone(lane.done)) {
      try {
        const signal = parseSignal(part);
        if (signal.kind === "merged") target(signal.repo).numbers.add(Number(signal.n));
        if (signal.kind === "pr") target(signal.repo).branches.add(signal.branch);
        if (signal.kind === "command" && signal.argv[0] === "gh" && signal.argv[1] === "pr") {
          const at = signal.argv.findIndex((arg) => arg === "-R" || arg === "--repo");
          const repo = signal.argv[at + 1];
          const branch = signal.argv[signal.argv.indexOf("--head") + 1];
          if (at >= 0 && repo && /^[\w.-]+\/[\w.-]+$/.test(repo) && signal.argv.includes("--head") && branch) target(repo).branches.add(branch);
        }
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        // Other/legacy done signals do not establish a GitHub association.
      }
    }
    if (lane.machine) continue; // Remote paths cannot establish a branch on the lead host.
    // origin and branch come from the lane's runner; a lane whose runner cannot answer establishes no branch (as an unreadable checkout did).
    const git = inspections[index]?.git;
    const repo = git?.origin ? githubRepoFromRemote(git.origin) : undefined;
    if (!git || !repo) continue;
    for (const branch of new Set([git.branch, ...git.worktrees.map((w) => w.branch)])) {
      if (branch && !INTEGRATION_BRANCHES.has(branch)) target(repo).branches.add(branch);
    }
  }
  return targets;
};

/** A 200 answer to a conditional read, before slimming. */
type Fresh = { readonly etag?: string | undefined; readonly body: unknown; readonly next?: string | undefined };

/**
 * Conditional REST cache is staged until all events have reached the durable queue. With `github` (Dori's `githubApp`
 * setting) the reads go to GitHub's REST API with the App's installation token for the repo; without it, through
 * `gh api`.
 */
class Api {
  readonly cache: Record<string, Cached>;
  private readonly deadline: number;

  constructor(
    private readonly run: Runner, old: Readonly<Record<string, Cached>>, timeoutMs: number, private readonly now: number,
    readonly github?: { readonly api: GitHubApi; readonly repo: string },
  ) {
    this.cache = { ...old };
    this.deadline = Date.now() + timeoutMs;
  }

  async get(path: string): Promise<Cached> {
    const old = this.cache[path];
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw new GitHubError("repo poll timeout");
    const fresh = this.github ? await this.rest(this.github, path, old) : await this.gh(path, old, remaining);
    if (!fresh) {
      if (this.now - (old!.usedAt ?? 0) < CACHE_TOUCH_MS) return old!;
      const used = { ...old!, usedAt: this.now };
      this.cache[path] = used;
      return used;
    }
    const cached = { etag: fresh.etag, body: slimBody(fresh.body), next: fresh.next, usedAt: this.now };
    this.cache[path] = cached;
    return cached;
  }

  /** The REST read; undefined when GitHub answered 304 to the cached entry. A refusal carries no token or body text. */
  private async rest(github: NonNullable<Api["github"]>, path: string, old: Cached | undefined): Promise<Fresh | undefined> {
    const answer = await github.api.conditionalGet(github.repo, path, old?.etag);
    if (!answer.ok) throw new GitHubError(`github api HTTP ${answer.status ?? "unavailable"} code=${answer.code}`);
    if (answer.value.status === 304 && old) return undefined;
    if (answer.value.status !== 200) throw new GitHubError("github api HTTP 304 without a cached response");
    return { etag: answer.value.etag, body: answer.value.body, next: answer.value.next };
  }

  /** The `gh api` read; undefined when GitHub answered 304 to the cached entry. */
  private async gh(path: string, old: Cached | undefined, remaining: number): Promise<Fresh | undefined> {
    const result = await this.run([
      "gh", "api", "--method", "GET", "--include", path,
      "-H", "Accept: application/vnd.github+json",
      ...(old?.etag ? ["-H", `If-None-Match: ${old.etag}`] : []),
    ], { timeoutMs: remaining });
    const split = /\r?\n\r?\n/.exec(result.out);
    const headers = split ? result.out.slice(0, split.index) : result.out;
    const status = Number(/^HTTP\/[\d.]+\s+(\d+)/.exec(headers)?.[1]);
    // gh versions may return a nonzero exit for a bodyless 304.
    if (status === 304 && old) return undefined;
    if (result.code !== 0 || status !== 200) throw new GitHubError(`gh api HTTP ${status || "unavailable"} exit=${result.code}`);
    const etag = /^etag:\s*(.+)$/im.exec(headers)?.[1]?.trim();
    const link = /^link:\s*(.+)$/im.exec(headers)?.[1];
    const next = link?.split(",").find((part) => /rel="next"/.test(part))?.match(/<https:\/\/api\.github\.com\/([^>]+)>/)?.[1];
    const body: unknown = JSON.parse(result.out.slice((split?.index ?? 0) + (split?.[0].length ?? 0)));
    return { etag, body, next };
  }

  async pages(path: string, key?: string): Promise<readonly unknown[]> {
    const items: unknown[] = [];
    let next: string | undefined = path;
    while (next) {
      const page = await this.get(next);
      items.push(...array(key ? object(page.body)[key] : page.body));
      next = page.next;
    }
    return items;
  }
}

const checkState = (runs: readonly unknown[], statuses: Json): Pull["checks"] => {
  const checks = runs.map(object);
  if (statuses.state === "failure" || statuses.state === "error" ||
      checks.some((c) => ["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"].includes(text(c.conclusion)))) return "failing";
  const count = array(statuses.statuses).length;
  if (checks.some((c) => c.status !== "completed") || (count > 0 && statuses.state === "pending")) return "pending";
  return checks.length + count > 0 ? "green" : "none";
};

/**
 * GitHub status history (RETENTION.statusHistoryMs): a closed or merged PR quiet that long keeps its baseline but not its
 * activity ids (a later reply is still new: the read's closed-history rule never replays older ones), and a cached
 * response no read used that long is dropped (the next request is simply unconditional). Closed PR detail and
 * activity responses are discarded immediately, as are commit responses not used by an open PR.
 */
const retainHistory = (pulls: Record<string, Pull>, cache: Readonly<Record<string, Cached>>, now: number): Record<string, Cached> => {
  const cutoff = now - RETENTION.statusHistoryMs;
  for (const [number, pull] of Object.entries(pulls)) {
    if (pull.state !== "open" && pull.activity.length && Date.parse(pull.updated) < cutoff) pulls[number] = { ...pull, activity: [] };
  }
  const kept: Record<string, Cached> = {};
  const openShas = new Set(Object.values(pulls).filter((pull) => pull.state === "open").map((pull) => pull.sha));
  for (const [path, entry] of Object.entries(cache)) {
    const number = /\/(?:pulls|issues)\/(\d+)(?:\/|\?|$)/.exec(path)?.[1];
    if (number && pulls[number] && pulls[number].state !== "open") continue;
    const sha = /\/commits\/([^/]+)\//.exec(path)?.[1];
    if (sha && !openShas.has(sha)) continue;
    if (entry.usedAt === undefined) kept[path] = { ...entry, usedAt: now };
    else if (entry.usedAt >= cutoff) kept[path] = entry;
  }
  return kept;
};

/** What inspecting one repo's PRs reads against: its requests, its committed snapshot, and the lanes' PRs in it. */
type RepoScan = {
  readonly api: Api; readonly repo: string; readonly old: RepoState | undefined; readonly lanes: Targets;
  /** The authenticated login and the repo owner, whose own activity on a PR stays quiet. */
  readonly self: string; readonly owner: string; readonly emit: Emit;
};

/**
 * An installation token may not read `user`, and the App has no login of its own beyond its `[bot]` actor, which the
 * bot rule already keeps quiet; so with the App the owner stands in for the authenticated login.
 */
const scanOf = async (api: Api, repo: string, old: RepoState | undefined, lanes: Targets, emit: Emit): Promise<RepoScan> => {
  const owner = repo.split("/")[0] ?? "";
  const self = api.github ? owner.toLowerCase() : text(object((await api.get("user")).body).login).toLowerCase();
  return { api, repo, old, lanes, emit, self, owner };
};

/**
 * One PR as a read records it, emitting what changed against the committed snapshot. Without `listed` the PR is
 * inspected: its detail, checks, reviews and comments are read. With `listed` (its row of the pull list) closed
 * history is baselined from that row alone and keeps its recorded activity.
 */
const inspectPull = async (scan: RepoScan, number: number, listed?: Json, pause?: FlowDeps["clock"]["sleep"]): Promise<Pull> => {
  const { api, repo, old, lanes, self, owner, emit } = scan;
  const inspect = listed === undefined;
  const prior = old?.pulls[number];
  const path = `repos/${repo}/pulls/${number}`;
  let detail = listed ?? object((await api.get(path)).body);
  // A detail cached before the head repo was kept would answer 304 without it: read it once unconditionally.
  if (inspect && !("repo" in object(detail.head))) {
    delete api.cache[path];
    detail = object((await api.get(path)).body);
  }
  // Retry just the detail, never the check, review or comment lists. A 304 can still describe an unknown result.
  for (let read = 1; pause && read < MERGEABILITY_READS && detail.state === "open"; read++) {
    if (detail.mergeable !== null && detail.mergeable !== "UNKNOWN" && text(detail.mergeable_state).toLowerCase() !== "unknown") break;
    await pause(MERGEABILITY_PAUSE_MS);
    detail = object((await api.get(path)).body);
  }
  const head = object(detail.head);
  const headRepo = head.repo === null || head.repo === undefined ? "" : text(object(head.repo).full_name).toLowerCase();
  const sha = text(head.sha);
  const state = detail.merged_at ? "merged" : text(detail.state);
  let checks: Pull["checks"] = prior?.checks ?? "none";
  const activity: string[] = [];
  const events: { kind: string; detail: string; identity: string }[] = [];
  if (inspect) {
    if (state === "open" || prior?.state === "open") {
      const runs = await api.pages(`repos/${repo}/commits/${sha}/check-runs?per_page=100`, "check_runs");
      const statuses = object((await api.get(`repos/${repo}/commits/${sha}/status?per_page=100`)).body);
      checks = checkState(runs, statuses);
    }
    for (const [kind, endpoint] of [
      ["review", `pulls/${number}/reviews`],
      ["comment", `issues/${number}/comments`],
      ["comment", `pulls/${number}/comments`],
    ] as const) {
      for (const entry of await api.pages(`repos/${repo}/${endpoint}?per_page=100`)) {
        const item = object(entry);
        const actor = object(item.user);
        const login = text(actor.login).toLowerCase();
        // Pending reviews are not published activity; bots and the authenticated owner's automation stay quiet.
        if ((kind === "review" && !item.submitted_at) || actor.type === "Bot" || login.endsWith("[bot]") || login === self || login === owner) continue;
        const id = `${endpoint}:${item.id}:${text(item.updated_at) || text(item.submitted_at)}:${text(item.state)}`;
        activity.push(id);
        const timestamp = text(item.updated_at) || text(item.submitted_at) || text(item.created_at);
        // Closed history is hydrated only on change. Do not replay old comments
        // when a previously closed PR receives its first newly observed reply.
        const historical = prior?.state !== "open" && prior?.activity.length === 0 && timestamp <= prior.updated;
        if (old && !historical && !prior?.activity.includes(id)) events.push({ kind, detail: `by=${login}`, identity: id });
      }
    }
  } else activity.push(...(prior?.activity ?? []));
  const current: Pull = {
    number, state, sha, branch: text(head.ref), ...(headRepo ? { headRepo } : {}), updated: text(detail.updated_at),
    url: text(detail.html_url), conflicting: detail.mergeable === false || detail.mergeable_state === "dirty", checks, activity,
  };
  const lane = sameRepoHead({ repo, headRepo: current.headRepo }) && (lanes.numbers.has(number) || lanes.branches.has(current.branch));
  if (old && !prior) {
    events.push({ kind: "opened", detail: `sha=${sha}`, identity: "opened" });
    if (state === "merged" || state === "closed") events.push({ kind: state, detail: `sha=${sha}`, identity: `${state}:${current.updated}` });
  }
  if (prior) {
    if (state !== prior.state && (state === "merged" || state === "closed")) events.push({ kind: state, detail: `sha=${sha}`, identity: `${state}:${current.updated}` });
    if (current.conflicting && !prior.conflicting) events.push({ kind: "conflicting", detail: `sha=${sha}`, identity: `${sha}:${current.updated}:conflicting` });
    if (checks !== prior.checks && (checks === "green" || checks === "failing")) events.push({ kind: checks === "green" ? "checks_green" : lane ? "checks_failing" : "checks_update", detail: `sha=${sha}`, identity: `${sha}:${checks}:${createHash("sha256").update(JSON.stringify(runsIdentity(api.cache, sha))).digest("hex").slice(0, 16)}` });
    if (current.updated !== prior.updated || sha !== prior.sha) events.push({ kind: "updated", detail: `sha=${sha}`, identity: `${sha}:${current.updated}` });
  }
  for (const event of events) emit(`github:${repo}#${number}:${event.identity}`, `GH_PR ${repo}#${number} ${event.kind} ${event.detail} ${current.url}`);
  return current;
};

/** Events whose number is a PR's even when the snapshot does not know it yet (a PR opened since the last read). */
const PULL_EVENT = /^(?:pull_request|check_run$|check_suite$|workflow_run$)/;

/**
 * The PR numbers a signal names in a repo's snapshot: its number when that is a PR, else the open PRs whose head is
 * its commit, else the open PRs on its branch (a push moves the head, so the snapshot still has the old commit).
 */
export const signalPulls = (signal: GitHubSignal, pulls: Readonly<Record<string, Pick<Pull, "number" | "state" | "sha" | "branch">>>): readonly number[] => {
  const { number } = signal;
  if (number !== null && Number.isInteger(number) && number > 0 && (pulls[number] !== undefined || PULL_EVENT.test(signal.event))) return [number];
  const open = Object.values(pulls).filter((pull) => pull.state === "open");
  const atHead = signal.headSha ? open.filter((pull) => pull.sha === signal.headSha) : [];
  const named = atHead.length > 0 ? atHead : signal.ref ? open.filter((pull) => pull.branch === signal.ref) : [];
  return named.map((pull) => pull.number);
};

/**
 * A full repo read cut short (its time budget spent or a request failed): the responses read so far, the snapshot it
 * built, and the PRs it finished (their events already emitted). The next pass resumes from it, so a repo too slow for
 * one budget still converges instead of repeating the same requests every pass. Kept in memory only: after a restart
 * the read starts over from the durable snapshot, and a re-emitted event carries the same id.
 */
type RepoProgress = { readonly cache: Readonly<Record<string, Cached>>; readonly pulls: Readonly<Record<string, Pull>>; readonly done: ReadonlySet<number> };

export class GitHubEvents {
  private readonly synced = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly movedBases = new Map<string, Map<number, string>>();
  private readonly refreshFailures = new Set<string>();
  private readonly path: string;
  private state: State;
  private readonly partial = new Map<string, RepoProgress>();
  /** The store holding the PR and issue snapshots (its `gh_*` tables). */
  private readonly store: SqliteStore;

  constructor(private readonly stateDir: string, now: () => number = Date.now) {
    mkdirSync(stateDir, { recursive: true });
    this.path = join(stateDir, GITHUB_FILE);
    this.store = new SqliteStore(join(stateDir, SQLITE_FILE), { create: true, now });
    try {
      this.store.database.exec("PRAGMA synchronous = NORMAL");
      // The supervisor lock is held (the only writer of the file), so this is the quiesced barrier for its import.
      if (existsSync(this.path)) {
        importGithub(this.store.database, stateDir, now());
        retireGithubFile(stateDir);
      }
      this.state = loadGithub(this.store.database);
    } catch (e) {
      this.store.close();
      throw e;
    }
  }

  close(): void { this.store.close(); }

  /** Include finished PR observations from a cut-short read without advancing the durable repo cursor. */
  openPulls(): readonly OpenPull[] {
    const repos = new Set([...Object.keys(this.state.repos), ...this.partial.keys()]);
    return [...repos].flatMap((repo) => Object.values(this.partial.get(repo)?.pulls ?? this.state.repos[repo]?.pulls ?? {})
      .filter((p) => p.state === "open")
      .map((p) => ({ repo, number: p.number, sha: p.sha, branch: p.branch, ...headOf(p), url: p.url, conflicting: p.conflicting, checks: p.checks })));
  }

  /** The merged PRs the reads have seen, per repo (ci-follow.ts closes a lane's issue once its PR is among them). */
  mergedPulls(): readonly { readonly repo: string; readonly number: number; readonly url: string; readonly branch: string; readonly headRepo?: string }[] {
    return Object.entries(this.state.repos).flatMap(([repo, state]) => Object.values(state.pulls)
      .filter((p) => p.state === "merged")
      .map((p) => ({ repo, number: p.number, url: p.url, branch: p.branch, ...headOf(p) })));
  }

  /** Source progress only reaches disk after every event it produced is in the durable queue. */
  private commit(next: State): void {
    const prev = this.state;
    this.state = next;
    saveGithub(this.store.database, prev, next);
  }

  /** The repos the passes follow: those the lanes' PRs and branches name, and every machine repo. */
  async targets(deps: FlowDeps): Promise<GitHubTargets> {
    const targets = await githubTargets(await deps.registry.open(), deps.ops);
    // Re-read on every pass: machine repos can change without restarting supervise.
    for (const repo of new Repos(this.stateDir).list()) if (!targets.has(repo)) targets.set(repo, { numbers: new Set(), branches: new Set() });
    return targets;
  }

  /** A local merge moves the base even before the host relays its push. Recheck its open siblings once. */
  merged(pull: Pick<OpenPull, "repo" | "number">, base: string): void {
    const repo = pull.repo.toLowerCase();
    const bases = this.movedBases.get(repo) ?? new Map<number, string>();
    bases.set(pull.number, base);
    this.movedBases.set(repo, bases);
    this.revisions.set(`${repo}#${pull.number}`, this.revision(repo, pull.number) + 1);
  }

  get hasMerges(): boolean { return this.movedBases.size > 0; }

  revision(repo: string, number: number): number {
    return this.revisions.get(`${repo.toLowerCase()}#${number}`) ?? 0;
  }

  /** Full PR reads are confined to startup, recovery and targets still missing their first successful sync. */
  async pass(deps: FlowDeps, emit: Emit, pass: GitHubPass): Promise<ReadonlySet<string>> {
    const targets = await this.targets(deps);
    if (pass.sync) {
      this.synced.clear();
      this.partial.clear();
    }
    const full = new Set([...targets.keys()].filter((repo) => !this.synced.has(repo)));
    const changed = new Set<string>();
    const named = [...pass.named];
    if (full.size) {
      await this.tick(deps, emit, { targets, repos: full, pullsOnly: true });
      for (const repo of full) {
        this.movedBases.delete(repo);
        const partial = this.partial.get(repo);
        if (partial) {
          for (const number of partial.done) changed.add(`${repo}#${number}`);
          continue;
        }
        this.synced.add(repo);
        this.refreshFailures.delete(repo);
        for (const number of Object.keys(this.state.repos[repo]?.pulls ?? {})) changed.add(`${repo}#${number}`);
      }
    }
    const signals = named.filter((s) => {
      if (!s.repo || !full.has(s.repo)) return true;
      // A full PR sync does not cover issues arriving between issue checks.
      return !pass.issues && (s.event === "issues" || s.event === "issue_comment")
        && (s.number === null || !this.state.repos[s.repo]?.pulls[s.number]);
    });
    await this.refresh(deps, emit, signals, targets, changed, pass.issues);
    this.movedBases.clear();
    if (pass.issues) await this.pollIssues(deps, emit, targets);
    for (const ref of changed) this.revisions.set(ref, (this.revisions.get(ref) ?? 0) + 1);
    return changed;
  }

  /** Issue reads have their own budget and never fetch the user, pull list or PR detail. */
  private async pollIssues(deps: FlowDeps, emit: Emit, targets: GitHubTargets): Promise<void> {
    let next = this.state;
    await Promise.all([...targets.keys()].map(async (repo) => {
      const old = this.state.repos[repo];
      const api = new Api(deps.run, old?.cache ?? {}, deps.tunables.githubTimeoutMs, deps.clock.now(),
        deps.github ? { api: deps.github, repo } : undefined);
      try {
        const issues = await this.issues(api, repo, old?.issues, deps.config.githubIssueAuthors, emit);
        const state = { cache: api.cache, pulls: old?.pulls ?? {}, issues };
        const failures = { ...next.failures };
        if (!this.partial.has(repo) && !this.refreshFailures.has(repo)) delete failures[repo];
        next = { ...next, failures, repos: { ...next.repos, [repo]: state } };
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        next = this.failed(deps, emit, repo, e, next);
      }
    }));
    this.commit({ ...next, polledAt: deps.clock.now() });
  }

  /** A full snapshot. The supervisor schedules issues separately; a standalone snapshot includes them by default. */
  async tick(deps: FlowDeps, emit: Emit, scope: {
    readonly repos?: ReadonlySet<string>; readonly targets?: GitHubTargets; readonly pullsOnly?: boolean;
  } = {}): Promise<void> {
    const targets = scope.targets ?? await this.targets(deps);
    let next = this.state;
    await Promise.all([...targets].filter(([repo]) => !scope.repos || scope.repos.has(repo)).map(async ([repo, lanes]) => {
      const old = this.state.repos[repo];
      const carried = this.partial.get(repo);
      const api = new Api(deps.run, carried?.cache ?? old?.cache ?? {}, deps.tunables.githubTimeoutMs, deps.clock.now(),
        deps.github ? { api: deps.github, repo } : undefined);
      const pulls: Record<string, Pull> = { ...old?.pulls, ...carried?.pulls };
      const done = new Set(carried?.done);
      try {
        const scan = await scanOf(api, repo, old, lanes, emit);
        const rows = await api.pages(`repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`);
        await mapLimit(rows, PULL_CONCURRENCY, async (row) => {
          const summary = object(row);
          const number = summary.number;
          if (typeof number !== "number" || !Number.isInteger(number)) throw new GitHubError("invalid PR number");
          // Finished by an earlier, cut-short tick and unchanged since: its events are out, so it is not read again.
          if (done.has(number) && pulls[number]?.updated === text(summary.updated_at)) return;
          const prior = old?.pulls[number];
          // Closed history is baselined cheaply; continue following previously open PRs through closure.
          const inspect = summary.state === "open" || prior?.state === "open" || Boolean(old && (!prior || prior.updated !== summary.updated_at));
          // Older caches omitted base.ref. The supervisor needs it to route pushes to the base branch.
          const path = `repos/${repo}/pulls/${number}`;
          const cached = api.cache[path]?.body;
          if (scope.pullsOnly && inspect && isRecord(cached) && !("base" in cached)) delete api.cache[path];
          pulls[number] = await inspectPull(scan, number, inspect ? undefined : summary);
          done.add(number);
        });
        const issues = scope.pullsOnly ? old?.issues : await this.issues(api, repo, old?.issues, deps.config.githubIssueAuthors, emit);
        // Only commit source progress after every durable enqueue has succeeded.
        // A successful read also clears this repo's earlier failure marker in the same commit.
        const { [repo]: _recovered, ...failures } = next.failures;
        const cache = retainHistory(pulls, api.cache, deps.clock.now());
        next = { ...next, failures, repos: { ...next.repos, [repo]: { cache, pulls, issues } } };
        this.partial.delete(repo);
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        // Keep what this tick read (conditional responses and finished PRs) for the next one instead of discarding it.
        this.partial.set(repo, { cache: { ...api.cache }, pulls, done });
        next = this.failed(deps, emit, repo, e, next);
      }
    }));
    this.commit(scope.pullsOnly ? next : { ...next, polledAt: deps.clock.now() });
  }

  /**
   * Re-reads only what `signals` name: per target repo with a baseline (the full read records it), the PRs a signal
   * names by number, else the open PRs at its head commit, else those on its branch, each inspected as the full read
   * inspects a changed PR, so the same events come out with the same ids. An issue signal naming no known PR re-reads
   * the repo's issue list. A signal is only a hint of what changed: everything emitted is what GitHub answers now, so
   * a forged signal costs a few reads. Untargeted repos and repos without a baseline are ignored; a failing repo is
   * reported as the full read reports it and leaves the others alone. The poll's `polledAt` timestamp is not advanced.
   * Each re-read PR is logged with its result, changed or not.
   */
  async refresh(deps: FlowDeps, emit: Emit, signals: readonly GitHubSignal[], targets?: GitHubTargets,
    changed?: Set<string>, pollingIssues = false): Promise<void> {
    const byRepo = new Map<string, GitHubSignal[]>();
    for (const repo of this.movedBases.keys()) if (this.synced.has(repo)) byRepo.set(repo, []);
    for (const signal of signals) {
      const repo = signal.repo?.toLowerCase();
      if (repo) byRepo.set(repo, [...byRepo.get(repo) ?? [], signal]);
    }
    if (byRepo.size === 0) return;
    const followed = targets ?? await this.targets(deps);
    let next = this.state;
    await Promise.all([...byRepo].map(async ([repo, repoSignals]) => {
      const old = this.state.repos[repo];
      const lanes = followed.get(repo);
      if (!old || !lanes) return;
      const carried = this.partial.get(repo);
      const known = { ...old.pulls, ...carried?.pulls };
      const numbers = new Set<number>();
      const merged = this.movedBases.get(repo);
      const bases = new Set(merged?.values());
      const siblings = new Set<number>();
      let issueList = false;
      for (const signal of repoSignals) {
        const named = signalPulls(signal, known);
        for (const number of named) numbers.add(number);
        if (signal.event === "push" && signal.ref) bases.add(signal.ref);
        if (!pollingIssues && named.length === 0 && (signal.event === "issues" || signal.event === "issue_comment")) issueList = true;
      }
      // A base move can change mergeability without a check or pull_request event.
      if (bases.size) for (const pull of Object.values(known)) {
        if (pull.state !== "open" || merged?.has(pull.number)) continue;
        const detail = old.cache[`repos/${repo}/pulls/${pull.number}`]?.body;
        if (isRecord(detail) && isRecord(detail.base) && bases.has(text(detail.base.ref))) {
          numbers.add(pull.number);
          siblings.add(pull.number);
        }
      }
      if (numbers.size === 0 && !issueList) return;
      const api = new Api(deps.run, old.cache, deps.tunables.githubTimeoutMs, deps.clock.now(), deps.github ? { api: deps.github, repo } : undefined);
      const refreshed: Record<string, Pull> = {};
      try {
        if (numbers.size) {
          const scan = await scanOf(api, repo, old, lanes, emit);
          await mapLimit([...numbers], PULL_CONCURRENCY, async (number) => {
            let count = 0;
            const counted = { ...scan, emit: (id: string, line: string) => { scan.emit(id, line); count += 1; } };
            refreshed[number] = await inspectPull(counted, number, undefined, siblings.has(number) ? deps.clock.sleep : undefined);
            console.log(count === 0 ? `GITHUB_REFRESH ${repo}#${number} unchanged` : `GITHUB_REFRESH ${repo}#${number} changed events=${count}`);
          });
        }
        const issues = issueList ? await this.issues(api, repo, old.issues, deps.config.githubIssueAuthors, emit) : old.issues;
        const pulls = { ...old.pulls, ...refreshed };
        const cache = retainHistory(pulls, api.cache, deps.clock.now());
        next = { ...next, repos: { ...next.repos, [repo]: { cache, pulls, ...(issues ? { issues } : {}) } } };
        for (const number of numbers) changed?.add(`${repo}#${number}`);
        if (numbers.size) this.refreshFailures.delete(repo);
        // A cut-short full read resumes from its own snapshot: it gets these PRs and responses too, or it would put
        // back what this refresh replaced.
        if (carried) {
          const cache = { ...carried.cache };
          for (const [path, entry] of Object.entries(api.cache)) if (old.cache[path] !== entry) cache[path] = entry;
          this.partial.set(repo, { cache, pulls: { ...carried.pulls, ...refreshed }, done: carried.done });
        }
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        if (numbers.size) this.refreshFailures.add(repo);
        next = this.failed(deps, emit, repo, e, next);
      }
    }));
    if (next !== this.state) this.commit(next);
  }

  /** A repo's read failed: reported at most every 15 minutes, its marker set in the state committed next. */
  private failed(deps: FlowDeps, emit: Emit, repo: string, e: Error, next: State): State {
    const now = deps.clock.now();
    const last = this.state.failures[repo];
    if (last !== undefined && now - last < 15 * 60_000) return next;
    try {
      emit(`github-error:${repo}:${now}`, `HOST_GITHUB ${repo} poll_failed ${e instanceof GitHubError ? e.message : e.name}`);
      return { ...next, failures: { ...next.failures, [repo]: now } };
    } catch (failed) {
      // One repo's failure line that cannot be queued must not fail the other repos' reads; it is retried next pass.
      if (!(failed instanceof Error)) throw failed;
      console.error(`GITHUB_ERROR ${repo} cannot queue its poll failure: ${failed.message}`);
      return next;
    }
  }

  /**
   * Issue titles and bodies are untrusted text: event lines carry only number, author login and URL.
   * Only configured authors produce an urgent GH_ISSUE; others are a digest GH_ISSUE_UNTRUSTED line.
   */
  private async issues(api: Api, repo: string, old: RepoState["issues"], authors: readonly string[], emit: Emit): Promise<Record<string, Issue>> {
    const trusted = new Set(authors.map((a) => a.toLowerCase()));
    const issues: Record<string, Issue> = { ...old };
    for (const row of await api.pages(`repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=100`)) {
      const item = object(row);
      // The issues API lists pull requests too; those are followed by the PR reads.
      if (item.pull_request !== undefined) continue;
      const number = item.number;
      if (typeof number !== "number" || !Number.isInteger(number)) throw new GitHubError("invalid issue number");
      const state = text(item.state);
      const prior = issues[number];
      let reopens = prior?.reopens ?? 0;
      let kind: "opened" | "reopened" | undefined;
      if (old && !prior && state === "open") kind = "opened";
      if (prior && prior.state !== "open" && state === "open") { reopens++; kind = "reopened"; }
      if (kind) {
        const user = item.user === null || item.user === undefined ? {} : object(item.user);
        const login = text(user.login).toLowerCase().replace(/[^a-z0-9.[\]_-]/g, "") || "unknown";
        // The reopen count keeps a replay after a crash before save on the same identity.
        const id = `github-issue:${repo}#${number}:${kind === "opened" ? "opened" : `reopened:${reopens}`}`;
        emit(id, `${trusted.has(login) ? "GH_ISSUE" : "GH_ISSUE_UNTRUSTED"} ${repo}#${number} ${kind} author=${login} ${text(item.html_url)}`);
      }
      issues[number] = { state, reopens };
    }
    return issues;
  }
}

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

const headOf = (p: Pull): { readonly headRepo?: string } => (p.headRepo !== undefined ? { headRepo: p.headRepo } : {});

const samePull = (a: Pull | undefined, b: Pull): boolean => a !== undefined && a.state === b.state && a.sha === b.sha && a.branch === b.branch && a.headRepo === b.headRepo &&
  a.updated === b.updated && a.url === b.url && a.conflicting === b.conflicting && a.checks === b.checks &&
  a.activity.length === b.activity.length && a.activity.every((id, i) => id === b.activity[i]);

/** Writes only what differs between two snapshot states, in one transaction: a 304 pass writes almost nothing. */
const saveGithub = (db: Database, prev: State, next: State): void => {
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

const runsIdentity = (cache: Readonly<Record<string, Cached>>, sha: string): readonly string[] =>
  Object.entries(cache).filter(([path]) => path.includes(`/commits/${sha}/`)).map(([, entry]) => entry.etag ?? JSON.stringify(entry.body));
