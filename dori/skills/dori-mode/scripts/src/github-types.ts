// The contract between Dori and GitHub's REST API, which github-api.ts calls through the supervisor host's gh CLI and
// the account it is signed in to (runtime/gh.ts).
import { ghSignInFix } from "./runtime/gh.ts";

/** A missing host sign-in must hold a claim, not count as evidence against the lane. */
export class GitHubAuthError extends Error {
  static check(result: GitHubResult<unknown>): void {
    const auth = !result.ok && GitHubAuthError.from(result);
    if (auth) throw auth;
  }

  static from(result: { readonly error: string; readonly status?: number }): GitHubAuthError | undefined {
    if (result.status === 401) return new GitHubAuthError(`GitHub HTTP 401: ${ghSignInFix()}`);
    return result.error.startsWith("gh is not ready: ") ? new GitHubAuthError(result.error) : undefined;
  }
}

/**
 * A pull request as the call sites read it, with GitHub's GraphQL-style upper-case enums the callers check.
 * `state` is MERGED only when GitHub says the PR was merged.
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
 * GitHub's REST API through gh. Every method answers with a `GitHubResult` (`ok`/`value`, or `error`/`code`), never by
 * throwing: `code` is 1 for an HTTP or gh refusal, 124 for a timeout and 0 for an answer of the wrong shape, and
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

/** A REST answer: the value read, or why there is none, with GitHub's HTTP status when GitHub answered. */
export type GitHubResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string; readonly code: number; readonly status?: number };
