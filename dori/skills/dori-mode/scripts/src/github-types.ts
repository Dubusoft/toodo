// The contract between Dori and GitHub's REST API, called with the toodo.dev GitHub App's short-lived installation
// tokens instead of the gh CLI. The supervisor Worker gets each token from the host (host/src/github-token.ts), which
// mints it on toodo.dev for one repository and one purpose (src/lib/remote-access.ts); no token is kept on disk.
import type { GitHubTokenError, GitHubTokenPurpose, GitHubTokenReply } from "../../../../../src/lib/remote-access.ts";
import type { GhJson } from "./gh-json.ts";

export type { GitHubTokenError, GitHubTokenPurpose, GitHubTokenReply };

/**
 * Why no token came back: toodo.dev's own error code, or `unavailable` when nothing can mint one (no host, signed out,
 * timeout).
 */
export type GitHubTokenFailure = { readonly ok: false; readonly error: GitHubTokenError | "unavailable"; readonly detail: string };

/** One token answer: a token minted for exactly the requested repository and purpose, or why there is none. */
export type GitHubTokenResult = ({ readonly ok: true } & GitHubTokenReply) | GitHubTokenFailure;

/**
 * Hands out installation tokens: `repo` is `owner/name` (any case), `purpose` the fixed permission profile. The
 * provider may answer a read purpose from a short cache; a write purpose is minted for the one operation that asks.
 */
export type GitHubTokens = (repo: string, purpose: GitHubTokenPurpose) => Promise<GitHubTokenResult>;

/**
 * A pull request as the call sites read it, in the shapes `gh pr view --json` gave them (upper-case enums), so a caller
 * that moved off gh keeps its checks. `state` is MERGED only when GitHub says the PR was merged.
 */
export type GitHubPull = {
  readonly number: number;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly title: string;
  readonly body: string;
  readonly createdAt: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly baseRefName: string;
  /** The head branch lives in another repository (a fork), or GitHub no longer knows it. */
  readonly isCrossRepository: boolean;
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** GitHub's `mergeable_state` upper-cased (CLEAN, DIRTY, BLOCKED, BEHIND, UNSTABLE, HAS_HOOKS, DRAFT) or UNKNOWN. */
  readonly mergeStateStatus: string;
  readonly mergeCommit: { readonly oid: string } | null;
};

/** One entry of a head commit's check rollup, shaped like gh's `statusCheckRollup` items (read by check-rollup.ts). */
export type GitHubRollupItem =
  | {
    readonly __typename: "CheckRun"; readonly name: string; readonly workflowName: string;
    readonly status: string; readonly conclusion: string; readonly startedAt: string; readonly completedAt: string;
  }
  | { readonly __typename: "StatusContext"; readonly context: string; readonly state: string };

/** A newly opened or found pull request, as `dori pr create|status` prints it. */
export type GitHubPullReceipt = { readonly repo: string; readonly number: number; readonly url: string; readonly head: string; readonly headSha: string; readonly base: string };

/** The result of a merge request: `sha` is the merge commit GitHub reports. */
export type GitHubMergeResult = { readonly merged: boolean; readonly sha: string; readonly message: string };

/**
 * GitHub's REST API with App tokens. Every method answers like `ghJson` did (`ok`/`value`, or `error`/`code`), never by
 * throwing: `code` is 1 for an HTTP or transport refusal, 124 for a timeout and 0 for an answer of the wrong shape, and
 * `status` carries the HTTP status when GitHub answered.
 */
export type GitHubApi = {
  /** GET /repos/{repo}/pulls/{n}; with `checks`, the head commit's check runs and statuses are read too. */
  readonly pull: (repo: string, number: number, opts?: { readonly checks?: boolean }) => Promise<GitHubResult<GitHubPull & { readonly statusCheckRollup?: readonly GitHubRollupItem[] }>>;
  /**
   * Open (or `state`) pull requests from `head` (a branch of `repo` itself), newest first; `opts.base` also filters by
   * base branch and `opts.perPage` sets the page size (default 100).
   */
  readonly pullsByHead: (
    repo: string, head: string, state: "open" | "closed" | "all", opts?: { readonly base?: string; readonly perPage?: number },
  ) => Promise<GitHubResult<readonly GitHubPull[]>>;
  /**
   * GET https://api.github.com/{path}, `path` relative (no leading slash) and under `repos/{repo}`. With `etag`, sends
   * If-None-Match and answers `{ status: 304 }` when nothing changed; a 200 carries the parsed body, its ETag, and the
   * `rel="next"` link as a path relative to api.github.com.
   */
  readonly conditionalGet: (repo: string, path: string, etag?: string) => Promise<GitHubResult<GitHubConditional>>;
  /** GET /repos/{repo}/branches/{ref}: the branch's head commit sha. */
  readonly branchSha: (repo: string, ref: string) => Promise<GitHubResult<string>>;
  /** GET /repos/{repo}/compare/{base}...{head}: the merge base commit sha. */
  readonly mergeBase: (repo: string, base: string, head: string) => Promise<GitHubResult<string>>;
  /** GET /repos/{repo}/compare/{base}...{head} as a unified diff. */
  readonly compareDiff: (repo: string, base: string, head: string) => Promise<GitHubResult<string>>;
  /** GET /repos/{repo}/contents/{path}?ref={sha}: the file's raw text at that commit. */
  readonly fileAt: (repo: string, sha: string, path: string) => Promise<GitHubResult<string>>;
  /** GET /repos/{repo}/commits/{sha}: the commit's first parent sha. */
  readonly commitParent: (repo: string, sha: string) => Promise<GitHubResult<string>>;
  /** Every open pull request of `repo` (forks included), following pages of 100. */
  readonly openPulls: (repo: string) => Promise<GitHubResult<readonly GitHubPull[]>>;
  /** GET /repos/{repo}: its default branch. */
  readonly defaultBranch: (repo: string) => Promise<GitHubResult<string>>;
  /** GET /repos/{repo}/actions/workflows: whether any workflow is active. */
  readonly hasActiveWorkflow: (repo: string) => Promise<GitHubResult<boolean>>;
  /** GET /repos/{repo}/git/matching-refs/heads/{ref}: whether exactly that branch exists. */
  readonly branchExists: (repo: string, ref: string) => Promise<GitHubResult<boolean>>;
  /** POST /repos/{repo}/pulls. */
  readonly createPull: (repo: string, request: { readonly head: string; readonly base: string; readonly title: string; readonly body: string }) => Promise<GitHubResult<GitHubPull>>;
  /** PUT /repos/{repo}/pulls/{n}/merge with merge_method "merge" and `sha` as the expected head (409 when it moved). */
  readonly mergePull: (repo: string, number: number, sha: string) => Promise<GitHubResult<GitHubMergeResult>>;
  /** GET /repos/{repo}/issues/{n}: OPEN or CLOSED. */
  readonly issueState: (repo: string, number: number) => Promise<GitHubResult<{ readonly state: "OPEN" | "CLOSED" }>>;
  /** POST /repos/{repo}/issues/{n}/comments, then PATCH the issue closed (state_reason completed). */
  readonly closeIssue: (repo: string, number: number, comment: string) => Promise<GitHubResult<{ readonly state: "CLOSED" }>>;
};

/** A conditional read: 304 carries nothing; 200 the JSON body, its ETag, and the next page as a relative path. */
export type GitHubConditional = { readonly status: 200 | 304; readonly body?: unknown; readonly etag?: string; readonly next?: string };

/** A `GhJson` answer that also carries GitHub's HTTP status when there was one. */
export type GitHubResult<T> = Extract<GhJson<T>, { readonly ok: true }> | { readonly ok: false; readonly error: string; readonly code: number; readonly status?: number };
