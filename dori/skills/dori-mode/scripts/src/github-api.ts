// Dori's GitHub REST client: every GitHub read and write the supervisor makes, with the toodo.dev GitHub App's
// short-lived installation tokens. Each operation asks the token provider for one token of the purpose
// its permissions need (reads `observe`, writes their own purpose), sends its requests to api.github.com only, and
// answers with a `GitHubResult` (`ok`/`value`, or `error`/`code`/`status`) without ever throwing or echoing a token.
import type {
  GitHubApi, GitHubConditional, GitHubMergeResult, GitHubPull, GitHubResult, GitHubRollupItem, GitHubTokenPurpose, GitHubTokens,
} from "./github-types.ts";
import { errLine, oneLine } from "./line-text.ts";

/** The only origin requests go to; a paging link elsewhere is refused. */
const ORIGIN = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 30_000;
/** How many pages of check runs a head commit may have before the read gives up rather than loop on. */
const MAX_PAGES = 20;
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
const nextLink = (link: string | null): string | undefined => link?.match(/<([^>]+)>\s*;\s*rel="next"/)?.[1];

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
 * GitHub's REST API over the installation tokens `tokens` hands out. `fetch` is the transport (tests pass a fake) and
 * `timeoutMs` bounds each request; a timeout answers with code 124.
 */
export const makeGitHubApi = (deps: { readonly tokens: GitHubTokens; readonly fetch?: typeof fetch; readonly timeoutMs?: number }): GitHubApi => {
  const send = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /**
   * The requests of one operation on `repo`, all under one token of `purpose`. When a read is refused with 401 (the
   * token expired or was revoked meanwhile) the provider is asked once more and the request sent once more; a write is
   * never sent twice.
   */
  const session = (repo: string, purpose: GitHubTokenPurpose) => {
    let token: string | undefined;
    let refreshed = false;

    const mint = async (): Promise<Failure | undefined> => {
      const t = await deps.tokens(repo, purpose);
      if (!t.ok) return refuse(`github token unavailable: ${t.error}`);
      token = t.token;
      return undefined;
    };
    const scrub = (text: string): string => token ? text.split(token).join("[token]") : text;

    const attempt = async (method: string, url: string, body: unknown, ask: Ask): Promise<Answer> => {
      const what = `github ${method} ${new URL(url).pathname}`;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: ask.accept ?? "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "Toodo-Dori",
      };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (ask.etag !== undefined) headers["If-None-Match"] = ask.etag;
      let res: Response;
      let text: string;
      try {
        res = await send(url, {
          method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
      } catch (e) {
        if ((obj(e) ?? (e instanceof Error ? e : undefined))?.name === "TimeoutError") {
          return refuse(`${what} timed out after ${timeoutMs} ms`, 124);
        }
        return refuse(scrub(`${what} failed: ${errLine(e, 160)}`));
      }
      if (ask.etag !== undefined && res.status === 304) return { ok: true, value: undefined, status: 304 };
      if (!res.ok) return refuse(scrub(refusal(text, res.status)), 1, res.status);
      const meta = { status: res.status, etag: res.headers.get("etag") ?? undefined, next: nextLink(res.headers.get("link")) };
      if (ask.raw) return { ok: true, value: text, ...meta };
      try {
        return { ok: true, value: JSON.parse(text), ...meta };
      } catch {
        return refuse(scrub(`${what} answered no JSON: ${oneLine(text, 160) || "(empty)"}`), 0, res.status);
      }
    };

    return async (method: string, url: string, body?: unknown, ask: Ask = {}): Promise<Answer> => {
      if (token === undefined) {
        const failed = await mint();
        if (failed) return failed;
      }
      const first = await attempt(method, url, body, ask);
      if (first.ok || first.status !== 401 || purpose !== "observe" || refreshed) return first;
      refreshed = true;
      const failed = await mint();
      return failed ?? attempt(method, url, body, ask);
    };
  };
  type Call = ReturnType<typeof session>;

  /** The head commit's check runs (every page) and commit statuses, as gh's statusCheckRollup items. */
  const rollup = async (call: Call, repo: string, sha: string): Promise<GitHubResult<readonly GitHubRollupItem[]>> => {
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

  /** One observe-token GET of `path` under `repos/{repo}` read as JSON, or as text with `ask.raw`. */
  const read = (repo: string, path: string, ask?: Ask): Promise<Answer> =>
    session(repo, "observe")("GET", `${ORIGIN}/repos/${repo}/${path}`, undefined, ask);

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
      const call = session(repo, "observe");
      const r = await call("GET", `${ORIGIN}/repos/${repo}/pulls/${number}`);
      if (!r.ok) return r;
      const pull = toPull(r.value);
      if (!pull) return wrongShape("pull request", r.value);
      if (!opts?.checks) return { ok: true, value: pull };
      if (badSha(pull.headRefOid)) return wrongShape("pull request head", pull.headRefOid);
      const checks = await rollup(call, repo, pull.headRefOid);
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
      const r = await session(repo, "observe")("GET", `${ORIGIN}/repos/${repo}/pulls?${query}`);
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
      const r = await session(repo, "observe")("GET", url.href, undefined, etag === undefined ? {} : { etag });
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
      const call = session(repo, "observe");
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
      badRepo(repo) ?? text(await session(repo, "observe")("GET", `${ORIGIN}/repos/${repo}`), "repository", (v) => obj(v)?.default_branch),

    hasActiveWorkflow: async (repo) => {
      const bad = badRepo(repo);
      if (bad) return bad;
      const r = await read(repo, "actions/workflows?per_page=100");
      if (!r.ok) return r;
      const workflows = obj(r.value)?.workflows;
      if (!Array.isArray(workflows)) return wrongShape("workflow list", r.value);
      return { ok: true, value: workflows.some((w) => obj(w)?.state === "active") };
    },

    branchExists: async (repo, ref) => {
      const bad = badRepo(repo) ?? badRef(ref);
      if (bad) return bad;
      const r = await read(repo, `git/matching-refs/heads/${encodePath(ref)}`);
      if (!r.ok) return r;
      if (!Array.isArray(r.value)) return wrongShape("ref list", r.value);
      return { ok: true, value: r.value.some((item) => obj(item)?.ref === `refs/heads/${ref}`) };
    },

    createPull: async (repo, request) => {
      const bad = badRepo(repo) ?? badRef(request.head) ?? badRef(request.base);
      if (bad) return bad;
      const r = await session(repo, "pr-create")("POST", `${ORIGIN}/repos/${repo}/pulls`, {
        title: request.title, head: request.head, base: request.base, body: request.body,
      });
      if (!r.ok) return r;
      const pull = toPull(r.value);
      return pull ? { ok: true, value: pull } : wrongShape("pull request", r.value);
    },

    mergePull: async (repo, number, sha) => {
      const bad = badRepo(repo) ?? badNumber(number) ?? badSha(sha);
      if (bad) return bad;
      const r = await session(repo, "merge")("PUT", `${ORIGIN}/repos/${repo}/pulls/${number}/merge`, { merge_method: "merge", sha });
      if (!r.ok) return r;
      const m = obj(r.value);
      if (typeof m?.merged !== "boolean") return wrongShape("merge result", r.value);
      const value: GitHubMergeResult = { merged: m.merged, sha: str(m.sha) ?? "", message: str(m.message) ?? "" };
      return { ok: true, value };
    },

    issueState: async (repo, number) => {
      const bad = badRepo(repo) ?? badNumber(number);
      if (bad) return bad;
      const r = await session(repo, "observe")("GET", `${ORIGIN}/repos/${repo}/issues/${number}`);
      if (!r.ok) return r;
      const state = issueOf(r.value);
      return state ? { ok: true, value: { state } } : wrongShape("issue", r.value);
    },

    closeIssue: async (repo, number, comment) => {
      const bad = badRepo(repo) ?? badNumber(number);
      if (bad) return bad;
      const call = session(repo, "issue-close");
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
