// Dori's GitHub REST client: every GitHub read and write the supervisor makes, each request one `gh api` call on this
// host with the account gh is signed in to (runtime/gh.ts). gh holds the credentials, so no token passes through here.
// Requests go to api.github.com only, are sent once, and answer with a `GitHubResult` (`ok`/`value`, or
// `error`/`code`/`status`) without ever throwing.
import type {
  GitHubApi, GitHubConditional, GitHubMergeResult, GitHubPull, GitHubResult, GitHubRollupItem,
} from "./github-types.ts";
import { oneLine } from "./line-text.ts";
import { RUN_TIMEOUT_CODE, type Runner } from "./run.ts";
import { ghProblem, ghSignInFix, runGh } from "./runtime/gh.ts";

/** The only origin requests go to; a paging link elsewhere is refused. */
const ORIGIN = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 30_000;
/** How many pages of check runs a head commit may have before the read gives up rather than loop on. */
const MAX_PAGES = 20;
/** How many recent pull requests hasOutsideChecks looks at. */
const RECENT_PULLS = 5;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/i;
/** A branch name as a request may carry it: no whitespace or control characters, and no `:` (git refuses it too). */
const REF = /^[^\s\u0000-\u001f\u007f:]{1,255}$/;

type Failure = { readonly ok: false; readonly error: string; readonly code: number; readonly status?: number };
/**
 * One HTTP answer read as JSON (or as text when asked raw), with its status, ETag and the `rel="next"` paging link when
 * GitHub sent them. A 304 to a conditional request has no value.
 */
type Answer = { readonly ok: true; readonly value: unknown; readonly status: number; readonly etag?: string; readonly next?: string } | Failure;
/** How a request asks: another media type (`accept`), the body as text (`raw`), or only when changed (`etag`). */
type Ask = { readonly accept?: string; readonly raw?: boolean; readonly etag?: string };
type Json = Readonly<Record<string, unknown>>;

const refuse = (error: string, code = 1, status?: number): Failure =>
  status === undefined ? { ok: false, error, code } : { ok: false, error, code, status };

const obj = (v: unknown): Json | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Json : undefined;
const str = (v: unknown): string | undefined => typeof v === "string" ? v : undefined;

const wrongShape = (what: string, value: unknown): Failure =>
  refuse(`github answered a ${what} of the wrong shape: ${oneLine(JSON.stringify(value) ?? "", 160)}`, 0);

const badRepo = (repo: string): Failure | undefined =>
  REPO.test(repo) && !repo.split("/").some((part) => part === "." || part === "..")
    ? undefined : refuse(`invalid repository: ${oneLine(repo, 80)}`);
const badNumber = (n: number): Failure | undefined =>
  Number.isSafeInteger(n) && n > 0 ? undefined : refuse(`invalid number: ${n}`);
const badSha = (sha: string): Failure | undefined => SHA.test(sha) ? undefined : refuse(`invalid commit sha: ${oneLine(sha, 80)}`);
const dotSegment = (path: string): boolean => path.split("/").some((part) => part === "." || part === "..");
const badRef = (ref: string): Failure | undefined =>
  REF.test(ref) && !dotSegment(ref) ? undefined : refuse(`invalid branch: ${oneLine(ref, 80)}`);
/** A ref or file path in a URL: each `/`-separated segment percent-encoded, the slashes kept. */
const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/**
 * The api.github.com URL of a relative `path` when it stays under `repos/{repo}` (any case) once the URL is normalised;
 * GitHub's own paging links name the repository by id (`repositories/{id}/...`), and those are taken too.
 */
const repoUrl = (repo: string, path: string): URL | undefined => {
  if (path.startsWith("/") || /[\s\\#\u0000-\u001f\u007f]/.test(path)) return undefined;
  const url = URL.parse(`${ORIGIN}/${path}`);
  if (!url || url.origin !== ORIGIN) return undefined;
  const root = `/repos/${repo}`.toLowerCase();
  const pathname = url.pathname.toLowerCase();
  return pathname === root || pathname.startsWith(`${root}/`) || /^\/repositories\/\d+(\/|$)/.test(pathname) ? url : undefined;
};

/**
 * GitHub's refusal as one line: its `message` and the details of its `errors` array (a string item as is, an object
 * item by its `message`, else its `code` and `field`), together at most 160 characters, and the HTTP status.
 */
const refusal = (text: string, status: number): string => {
  let message: string | undefined;
  let details: string[] = [];
  try {
    const body = obj(JSON.parse(text));
    message = str(body?.message);
    details = (Array.isArray(body?.errors) ? body.errors as unknown[] : []).map((item) => {
      const e = obj(item);
      if (!e) return str(item) ?? "";
      const note = str(e.message);
      if (note) return note;
      const code = str(e.code);
      const field = str(e.field);
      return code && field ? `${code} (${field})` : code ?? field ?? "";
    }).filter((detail) => detail.trim() !== "");
  } catch {
    message = undefined;
  }
  const head = message ?? "";
  const line = oneLine(details.length ? `${head}${head ? ": " : ""}${details.join("; ")}` : head, 160);
  return line ? `${line} (HTTP ${status})` : `github answered HTTP ${status}`;
};

/** The `rel="next"` target of a Link header. */
const nextLink = (link: string | undefined): string | undefined => link?.match(/<([^>]+)>\s*;\s*rel="next"/)?.[1];

/**
 * What `gh api --include` printed: the status line, the headers (names lower-cased) up to the blank line, and the body
 * exactly as sent. Undefined when it printed no status line, so GitHub never answered.
 */
const parseIncluded = (out: string): { readonly status: number; readonly headers: ReadonlyMap<string, string>; readonly body: string } | undefined => {
  const first = /^HTTP\/[\d.]+ (\d{3})[^\r\n]*(?:\r?\n|$)/.exec(out);
  if (!first) return undefined;
  const headers = new Map<string, string>();
  let at = first[0].length;
  while (at < out.length) {
    const end = out.indexOf("\n", at);
    const line = out.slice(at, end < 0 ? out.length : end).trimEnd();
    at = end < 0 ? out.length : end + 1;
    if (line === "") break;
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status: Number(first[1]), headers, body: out.slice(at) };
};

/**
 * An api.github.com URL as gh's endpoint argument, relative to the API root. gh fills `:owner`, `:repo`, `:branch` and
 * `{...}` in an endpoint from the current directory's repository, so those characters go percent-encoded.
 */
const endpoint = (url: URL): string =>
  `${url.pathname}${url.search}`.slice(1).replace(/[:{}]/g, encodeURIComponent);

/**
 * A REST pull request (one read or one list item) in gh's shape. A list item has no `merged` field, so there a set
 * `merged_at` is GitHub saying the PR was merged.
 */
const toPull = (v: unknown): GitHubPull | undefined => {
  const p = obj(v);
  const head = obj(p?.head);
  const base = obj(p?.base);
  if (!p || !head || !base || typeof p.number !== "number" || typeof p.html_url !== "string" || typeof p.state !== "string"
    || typeof head.ref !== "string" || typeof head.sha !== "string" || typeof base.ref !== "string") return undefined;
  const merged = p.merged === true || (p.merged === undefined && typeof p.merged_at === "string");
  const headRepo = str(obj(head.repo)?.full_name);
  const baseRepo = str(obj(base.repo)?.full_name);
  const mergeState = str(p.mergeable_state);
  return {
    number: p.number,
    url: p.html_url,
    state: merged ? "MERGED" : p.state === "open" ? "OPEN" : "CLOSED",
    isDraft: p.draft === true,
    title: str(p.title) ?? "",
    body: str(p.body) ?? "",
    createdAt: str(p.created_at) ?? "",
    headRefName: head.ref,
    headRefOid: head.sha,
    baseRefName: base.ref,
    isCrossRepository: headRepo === undefined || baseRepo === undefined || headRepo.toLowerCase() !== baseRepo.toLowerCase(),
    mergeable: p.mergeable === true ? "MERGEABLE" : p.mergeable === false ? "CONFLICTING" : "UNKNOWN",
    mergeStateStatus: mergeState ? mergeState.toUpperCase() : "UNKNOWN",
    mergeCommit: merged && typeof p.merge_commit_sha === "string" ? { oid: p.merge_commit_sha } : null,
  };
};

/**
 * A REST check run as a rollup CheckRun. REST names no workflow, so `workflowName` is empty and check-rollup.ts tells
 * runs apart by name alone.
 */
const toCheckRun = (v: unknown): GitHubRollupItem | undefined => {
  const r = obj(v);
  if (!r || typeof r.name !== "string" || typeof r.status !== "string") return undefined;
  return {
    __typename: "CheckRun", name: r.name, workflowName: "", status: r.status.toUpperCase(),
    conclusion: str(r.conclusion)?.toUpperCase() ?? "", startedAt: str(r.started_at) ?? "", completedAt: str(r.completed_at) ?? "",
  };
};

/** A commit status of the combined status as a rollup StatusContext. */
const toStatusContext = (v: unknown): GitHubRollupItem | undefined => {
  const s = obj(v);
  if (!s || typeof s.context !== "string" || typeof s.state !== "string") return undefined;
  return { __typename: "StatusContext", context: s.context, state: s.state.toUpperCase() };
};

/**
 * GitHub's REST API over the gh CLI that `run` starts. `timeoutMs` bounds each request; a timeout answers with code
 * 124.
 */
export const makeGitHubApi = (deps: { readonly run: Runner; readonly timeoutMs?: number }): GitHubApi => {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /**
   * One request as one `gh api` call, the JSON body on its stdin. gh exits non-zero on a 304 and on every refusal but
   * still prints the answer, so the printed status decides; a failed exit after a 2xx status means the answer was cut
   * short.
   */
  const call = async (method: string, address: string, body?: unknown, ask: Ask = {}): Promise<Answer> => {
    const url = new URL(address);
    const what = `github ${method} ${url.pathname}`;
    const ran = await runGh(deps.run, [
      "api", "--hostname", "github.com", "--include", "--method", method,
      "-H", `Accept: ${ask.accept ?? "application/vnd.github+json"}`, "-H", "X-GitHub-Api-Version: 2022-11-28",
      ...(ask.etag === undefined ? [] : ["-H", `If-None-Match: ${ask.etag}`]),
      endpoint(url), ...(body === undefined ? [] : ["--input", "-"]),
    ], { timeoutMs, raw: true, ...(body === undefined ? {} : { stdin: JSON.stringify(body) }) });
    const res = parseIncluded(ran.out);
    if (!res) {
      if (ran.code === RUN_TIMEOUT_CODE) return refuse(`${what} timed out after ${timeoutMs} ms`, RUN_TIMEOUT_CODE);
      const problem = ghProblem(ran);
      return refuse(problem.reason === "unreachable" ? `${what} failed: ${problem.detail}` : `gh is not ready: ${problem.fix}`);
    }
    const { status, headers, body: text } = res;
    if (ask.etag !== undefined && status === 304) return { ok: true, value: undefined, status };
    if (status === 401) return refuse(`${refusal(text, status)}: ${ghSignInFix()}`, 1, status);
    if (status < 200 || status > 299) return refuse(refusal(text, status), 1, status);
    // gh exits 0 on a complete 2xx answer: a failure after the status line means the body was cut short.
    if (ran.code !== 0) return refuse(`${what} failed: ${ghProblem(ran).detail}`);
    const meta = { status, etag: headers.get("etag"), next: nextLink(headers.get("link")) };
    if (ask.raw) return { ok: true, value: text, ...meta };
    try {
      return { ok: true, value: JSON.parse(text), ...meta };
    } catch {
      return refuse(`${what} answered no JSON: ${oneLine(text, 160) || "(empty)"}`, 0, status);
    }
  };

  /** The head commit's check runs (every page) and commit statuses, as gh's statusCheckRollup items. */
  const rollup = async (repo: string, sha: string): Promise<GitHubResult<readonly GitHubRollupItem[]>> => {
    const items: GitHubRollupItem[] = [];
    let url: string | undefined = `${ORIGIN}/repos/${repo}/commits/${sha}/check-runs?per_page=100`;
    for (let page = 0; url !== undefined; page++) {
      if (page === MAX_PAGES) return refuse(`github check runs of ${sha} span more than ${MAX_PAGES} pages`, 0);
      const r = await call("GET", url);
      if (!r.ok) return r;
      const runs = obj(r.value)?.check_runs;
      if (!Array.isArray(runs)) return wrongShape("check run list", r.value);
      for (const run of runs) {
        const item = toCheckRun(run);
        if (!item) return wrongShape("check run", run);
        items.push(item);
      }
      if (r.next !== undefined && URL.parse(r.next)?.origin !== ORIGIN) {
        return refuse(`github paged check runs off ${ORIGIN}: ${oneLine(r.next, 160)}`, 0);
      }
      url = r.next;
    }
    const s = await call("GET", `${ORIGIN}/repos/${repo}/commits/${sha}/status?per_page=100`);
    if (!s.ok) return s;
    const statuses = obj(s.value)?.statuses;
    if (!Array.isArray(statuses)) return wrongShape("combined status", s.value);
    for (const status of statuses) {
      const item = toStatusContext(status);
      if (!item) return wrongShape("commit status", status);
      items.push(item);
    }
    return { ok: true, value: items };
  };

  /** One GET of `path` under `repos/{repo}` read as JSON, or as text with `ask.raw`. */
  const read = (repo: string, path: string, ask?: Ask): Promise<Answer> =>
    call("GET", `${ORIGIN}/repos/${repo}/${path}`, undefined, ask);

  /** The string at `pick(value)` of an answer, or a wrong-shape refusal naming `what`. */
  const text = (r: Answer, what: string, pick: (value: unknown) => unknown = (v) => v): GitHubResult<string> => {
    if (!r.ok) return r;
    const value = pick(r.value);
    return typeof value === "string" ? { ok: true, value } : wrongShape(what, r.value);
  };

  const compare = (repo: string, base: string, head: string, ask?: Ask): Promise<Answer> | Failure =>
    badRepo(repo) ?? badRef(base) ?? badRef(head) ?? read(repo, `compare/${encodePath(base)}...${encodePath(head)}`, ask);

  const issueOf = (value: unknown): "OPEN" | "CLOSED" | undefined => {
    const state = obj(value)?.state;
    return state === "open" ? "OPEN" : state === "closed" ? "CLOSED" : undefined;
  };

  return {
    pull: async (repo, number, opts) => {
      const bad = badRepo(repo) ?? badNumber(number);
      if (bad) return bad;
      const r = await call("GET", `${ORIGIN}/repos/${repo}/pulls/${number}`);
      if (!r.ok) return r;
      const pull = toPull(r.value);
      if (!pull) return wrongShape("pull request", r.value);
      if (!opts?.checks) return { ok: true, value: pull };
      if (badSha(pull.headRefOid)) return wrongShape("pull request head", pull.headRefOid);
      const checks = await rollup(repo, pull.headRefOid);
      return checks.ok ? { ok: true, value: { ...pull, statusCheckRollup: checks.value } } : checks;
    },

    pullsByHead: async (repo, head, state, opts) => {
      const perPage = opts?.perPage ?? 100;
      const bad = badRepo(repo) ?? badRef(head) ?? (opts?.base === undefined ? undefined : badRef(opts.base))
        ?? (Number.isSafeInteger(perPage) && perPage > 0 && perPage <= 100 ? undefined : refuse(`invalid page size: ${perPage}`));
      if (bad) return bad;
      const query = new URLSearchParams({
        state, head: `${repo.split("/")[0]}:${head}`, ...opts?.base === undefined ? {} : { base: opts.base },
        sort: "created", direction: "desc", per_page: String(perPage),
      });
      const r = await call("GET", `${ORIGIN}/repos/${repo}/pulls?${query}`);
      if (!r.ok) return r;
      if (!Array.isArray(r.value)) return wrongShape("pull request list", r.value);
      const pulls: GitHubPull[] = [];
      for (const item of r.value) {
        const pull = toPull(item);
        if (!pull) return wrongShape("pull request", item);
        if (pull.headRefName === head && !pull.isCrossRepository) pulls.push(pull);
      }
      return { ok: true, value: pulls };
    },

    conditionalGet: async (repo, path, etag) => {
      const bad = badRepo(repo);
      if (bad) return bad;
      const url = repoUrl(repo, path);
      if (!url) return refuse(`invalid path for ${repo}: ${oneLine(path, 160)}`);
      const r = await call("GET", url.href, undefined, etag === undefined ? {} : { etag });
      if (!r.ok) return r;
      if (r.status === 304) return { ok: true, value: { status: 304 } };
      if (r.next !== undefined && !r.next.startsWith(`${ORIGIN}/`)) {
        return refuse(`github paged ${url.pathname} off ${ORIGIN}: ${oneLine(r.next, 160)}`, 0);
      }
      const value: GitHubConditional = {
        status: 200, body: r.value,
        ...r.etag === undefined ? {} : { etag: r.etag },
        ...r.next === undefined ? {} : { next: r.next.slice(ORIGIN.length + 1) },
      };
      return { ok: true, value };
    },

    branchSha: async (repo, ref) => {
      const bad = badRepo(repo) ?? badRef(ref);
      if (bad) return bad;
      return text(await read(repo, `branches/${encodePath(ref)}`), "branch", (v) => obj(obj(v)?.commit)?.sha);
    },

    mergeBase: async (repo, base, head) =>
      text(await compare(repo, base, head), "comparison", (v) => obj(obj(v)?.merge_base_commit)?.sha),

    compareDiff: async (repo, base, head) =>
      text(await compare(repo, base, head, { accept: "application/vnd.github.diff", raw: true }), "diff"),

    fileAt: async (repo, sha, path) => {
      const bad = badRepo(repo) ?? badSha(sha)
        ?? (path !== "" && !path.startsWith("/") && !dotSegment(path) ? undefined : refuse(`invalid file path: ${oneLine(path, 160)}`));
      if (bad) return bad;
      return text(await read(repo, `contents/${encodePath(path)}?ref=${sha}`, { accept: "application/vnd.github.raw", raw: true }), "file");
    },

    commitParent: async (repo, sha) => {
      const bad = badRepo(repo) ?? badSha(sha);
      if (bad) return bad;
      return text(await read(repo, `commits/${sha}`), "commit", (v) => {
        const parents = obj(v)?.parents;
        return Array.isArray(parents) ? obj(parents[0])?.sha : undefined;
      });
    },

    openPulls: async (repo) => {
      const bad = badRepo(repo);
      if (bad) return bad;
      const pulls: GitHubPull[] = [];
      let url: string | undefined = `${ORIGIN}/repos/${repo}/pulls?state=open&per_page=100`;
      for (let page = 0; url !== undefined; page++) {
        if (page === MAX_PAGES) return refuse(`github open pull requests of ${repo} span more than ${MAX_PAGES} pages`, 0);
        const r = await call("GET", url);
        if (!r.ok) return r;
        if (!Array.isArray(r.value)) return wrongShape("pull request list", r.value);
        for (const item of r.value) {
          const pull = toPull(item);
          if (!pull) return wrongShape("pull request", item);
          pulls.push(pull);
        }
        if (r.next !== undefined && URL.parse(r.next)?.origin !== ORIGIN) {
          return refuse(`github paged pull requests off ${ORIGIN}: ${oneLine(r.next, 160)}`, 0);
        }
        url = r.next;
      }
      return { ok: true, value: pulls };
    },

    defaultBranch: async (repo) =>
      badRepo(repo) ?? text(await call("GET", `${ORIGIN}/repos/${repo}`), "repository", (v) => obj(v)?.default_branch),

    hasActiveWorkflow: async (repo) => {
      const bad = badRepo(repo);
      if (bad) return bad;
      const r = await read(repo, "actions/workflows?per_page=100");
      if (!r.ok) return r;
      const workflows = obj(r.value)?.workflows;
      if (!Array.isArray(workflows)) return wrongShape("workflow list", r.value);
      return { ok: true, value: workflows.some((w) => obj(w)?.state === "active") };
    },

    hasOutsideChecks: async (repo, base, except) => {
      const bad = badRepo(repo) ?? badRef(base) ?? badNumber(except);
      if (bad) return bad;
      const query = new URLSearchParams({ state: "all", base, sort: "created", direction: "desc", per_page: String(RECENT_PULLS + 1) });
      const list = await read(repo, `pulls?${query}`);
      if (!list.ok) return list;
      if (!Array.isArray(list.value)) return wrongShape("pull request list", list.value);
      const pulls = list.value.map(toPull);
      for (const pull of pulls.filter((p) => p?.number !== except).slice(0, RECENT_PULLS)) {
        if (!pull || badSha(pull.headRefOid)) return wrongShape("pull request list", list.value);
        const r = await read(repo, `commits/${pull.headRefOid}/check-runs?per_page=100`);
        if (!r.ok) return r;
        const runs = obj(r.value)?.check_runs;
        if (!Array.isArray(runs)) return wrongShape("check run list", r.value);
        if (runs.some((run) => obj(obj(run)?.app)?.slug !== "github-actions")) return { ok: true, value: true };
        const s = await read(repo, `commits/${pull.headRefOid}/status?per_page=1`);
        if (!s.ok) return s;
        const statuses = obj(s.value)?.statuses;
        if (!Array.isArray(statuses)) return wrongShape("combined status", s.value);
        if (statuses.length) return { ok: true, value: true };
      }
      return { ok: true, value: false };
    },

    branchExists: async (repo, ref) => {
      const bad = badRepo(repo) ?? badRef(ref);
      if (bad) return bad;
      const r = await read(repo, `git/matching-refs/heads/${encodePath(ref)}`);
      if (!r.ok) return r;
      if (!Array.isArray(r.value)) return wrongShape("ref list", r.value);
      return { ok: true, value: r.value.some((item) => obj(item)?.ref === `refs/heads/${ref}`) };
    },

    mergePull: async (repo, number, sha) => {
      const bad = badRepo(repo) ?? badNumber(number) ?? badSha(sha);
      if (bad) return bad;
      const r = await call("PUT", `${ORIGIN}/repos/${repo}/pulls/${number}/merge`, { merge_method: "merge", sha });
      if (!r.ok) return r;
      const m = obj(r.value);
      if (typeof m?.merged !== "boolean") return wrongShape("merge result", r.value);
      const value: GitHubMergeResult = { merged: m.merged, sha: str(m.sha) ?? "", message: str(m.message) ?? "" };
      return { ok: true, value };
    },

    issueState: async (repo, number) => {
      const bad = badRepo(repo) ?? badNumber(number);
      if (bad) return bad;
      const r = await call("GET", `${ORIGIN}/repos/${repo}/issues/${number}`);
      if (!r.ok) return r;
      const state = issueOf(r.value);
      return state ? { ok: true, value: { state } } : wrongShape("issue", r.value);
    },

    closeIssue: async (repo, number, comment) => {
      const bad = badRepo(repo) ?? badNumber(number);
      if (bad) return bad;
      const issue = `${ORIGIN}/repos/${repo}/issues/${number}`;
      const read = await call("GET", issue);
      if (!read.ok) return read;
      const state = issueOf(read.value);
      if (!state) return wrongShape("issue", read.value);
      if (state === "CLOSED") return { ok: true, value: { state } };
      const commented = await call("POST", `${issue}/comments`, { body: comment });
      if (!commented.ok) return commented;
      const closed = await call("PATCH", issue, { state: "closed", state_reason: "completed" });
      if (!closed.ok) return closed;
      return issueOf(closed.value) === "CLOSED" ? { ok: true, value: { state: "CLOSED" } } : wrongShape("issue", closed.value);
    },
  };
};
