import { isAbsolute } from "node:path";
import type { GitHubPullReceipt } from "../github-types.ts";
import { isRecord } from "../guards.ts";

/**
 * A lane's GitHub operation (`dori pr create|status`, `dori git push|fetch`), shared by the lane CLI, the lane
 * socket, the runner client and the supervisor (lane-pr.ts). The lane never holds a GitHub credential: the request
 * travels from the lane socket to the runner, then sealed (`github.op`, auth.ts direction r2s) to the supervisor,
 * which authorizes it against the lane's Done signal. A PR operation the supervisor also runs, with the gh sign-in of
 * its host; a push or fetch it only grants, and the runner runs git with its own machine's credentials
 * (runner-git-op.ts). The answer comes back sealed (`github.op.result`, direction s2r). Neither frame is queued or
 * journaled, and no body is ever logged.
 */

const GITHUB_OPS = ["pr-create", "pr-status", "push", "fetch"] as const;
export type GitHubOp = (typeof GITHUB_OPS)[number];

/** The longest PR body `dori pr create --body-file` sends, in UTF-8 bytes. */
export const GITHUB_OP_BODY_MAX = 60 * 1024;
/** The longest PR title, in characters (GitHub's own limit is 256). */
const GITHUB_OP_TITLE_MAX = 256;

/** The refusal codes of a GitHub operation; a GitHub or git failure passes its own text in `detail`. */
export const GITHUB_OP_CODES = {
  /** The request is malformed (unknown op, bad repo or branch, a body over GITHUB_OP_BODY_MAX). */
  bad: "GITHUB_OP_BAD_REQUEST",
  /** The lane may not do this: not an open lane of this runner, no `pr` Done signal, or another repo, head or base. */
  denied: "GITHUB_OP_DENIED",
  /** `pr-status` found no PR from the head. */
  notFound: "GITHUB_OP_NOT_FOUND",
  /** GitHub or git refused or failed. */
  failed: "GITHUB_OP_FAILED",
  /** The host that runs the operation has no working GitHub sign-in; `detail` says how to repair it there. */
  auth: "GITHUB_AUTH_REQUIRED",
  /** The supervisor did not announce `githubOps` in its hello.ok: it predates these frames, or the op. */
  outdated: "RUNNER_GITHUB_OP_OUTDATED",
  /** This runner (or supervisor) serves no GitHub operations. */
  unsupported: "RUNNER_GITHUB_OP_UNSUPPORTED",
} as const;

/** The request, as the sealed `github.op` box and the lane socket's `github` verb carry it. */
export type GitHubOpRequest = {
  readonly op: GitHubOp;
  readonly key: string;
  readonly repo: string;
  /** The PR's head branch, or the branch a push updates; a fetch takes none (the supervisor checks the repo only). */
  readonly head?: string;
  /** Only for `pr-create`; absent means the supervisor's configured merge base. */
  readonly base?: string;
  /** Only for `pr-create`, where it is required. */
  readonly title?: string;
  /** Only for `pr-create`; absent means an empty body. */
  readonly body?: string;
  /** Only on the lane socket, for `push` and `fetch`: the absolute path of the lane's checkout. Never sent on. */
  readonly dir?: string;
  /** Only on the lane socket, for `push`: the full id of the commit to push. Never sent on. */
  readonly sha?: string;
  /** Only on the lane socket, for `push`: the commit the remote branch must be at, or "" for no such branch. */
  readonly lease?: string;
};

/** What `dori pr status` prints: the head's newest PR and its checks, as check-rollup.ts judges them. */
export type GitHubPrStatus = {
  readonly repo: string; readonly number: number; readonly url: string; readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly headSha: string; readonly checks: "pending" | "passing" | "failing" | "none";
};
/**
 * What a push or fetch may touch, as the supervisor grants it from the lane's own Done signal: the repo, and for a push
 * the branch. The runner answers the lane with the same, plus the pushed commit.
 */
type GitHubGitResult = { readonly repo: string; readonly head?: string; readonly sha?: string };

/** `pr-create` answers the shared GitHubPullReceipt (github-types.ts), the created or the already open PR. */
export type GitHubOpResult = GitHubPullReceipt | GitHubPrStatus | GitHubGitResult;
export type GitHubOpReply =
  | { readonly ok: true; readonly result: GitHubOpResult }
  | { readonly ok: false; readonly code: string; readonly detail: string };

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A branch ref as the lane names it: 1-255 characters, no whitespace, control characters or `:`. */
const BRANCH = /^[^\s:\u0000-\u001f\u007f]{1,255}$/;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A full commit id, SHA-1 or SHA-256. */
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const isRepo = (v: unknown): v is string => typeof v === "string" && REPO.test(v) && !v.split("/").some((p) => p === "." || p === "..");
const isBranch = (v: unknown): v is string => typeof v === "string" && BRANCH.test(v);
const isSha = (v: unknown): v is string => typeof v === "string" && SHA.test(v);
const isOp = (v: unknown): v is GitHubOp => typeof v === "string" && (GITHUB_OPS as readonly string[]).includes(v);

/**
 * A well-formed request from untrusted input (the lane socket line, an opened `github.op` box), or why it is not. Only
 * the fields its op takes are kept; any other field is refused, so nothing unexpected reaches GitHub.
 */
export const parseGitHubOpRequest = (raw: unknown): { readonly ok: true; readonly request: GitHubOpRequest } | { readonly ok: false; readonly detail: string } => {
  const no = (detail: string) => ({ ok: false as const, detail });
  if (!isRecord(raw)) return no("not a JSON object");
  const { op, key, repo, head, base, title, body, dir, sha, lease } = raw;
  if (!isOp(op)) return no(`op must be one of ${GITHUB_OPS.join(", ")}`);
  if (typeof key !== "string" || !KEY.test(key)) return no("key must be a lane key");
  if (!isRepo(repo)) return no("repo must be owner/name");
  if (op === "push" || op === "fetch") {
    if (base !== undefined || title !== undefined || body !== undefined) return no(`${op} takes no base, title or body`);
    if (dir !== undefined && (typeof dir !== "string" || !isAbsolute(dir) || /[\u0000-\u001f\u007f]/.test(dir))) return no("dir must be an absolute path");
    const from = dir !== undefined ? { dir } : {};
    if (op === "fetch") {
      if (head !== undefined || sha !== undefined || lease !== undefined) return no("fetch takes only repo and dir");
      return { ok: true, request: { op, key, repo, ...from } };
    }
    if (!isBranch(head)) return no("head must be a branch name");
    if (sha !== undefined && !isSha(sha)) return no("sha must be a full commit id");
    if (lease !== undefined && lease !== "" && !isSha(lease)) return no("lease must be empty or a full commit id");
    return { ok: true, request: { op, key, repo, head, ...from, ...(sha !== undefined ? { sha } : {}), ...(lease !== undefined ? { lease } : {}) } };
  }
  if (dir !== undefined || sha !== undefined || lease !== undefined) return no(`${op} takes no dir, sha or lease`);
  if (!isBranch(head)) return no("head must be a branch name");
  if (op === "pr-status") {
    if (base !== undefined || title !== undefined || body !== undefined) return no("pr-status takes only repo and head");
    return { ok: true, request: { op, key, repo, head } };
  }
  if (base !== undefined && !isBranch(base)) return no("base must be a branch name");
  if (typeof title !== "string" || !title.trim() || title.length > GITHUB_OP_TITLE_MAX || /[\u0000-\u001f\u007f]/.test(title)) {
    return no(`title must be one line of 1-${GITHUB_OP_TITLE_MAX} characters`);
  }
  if (body !== undefined && (typeof body !== "string" || Buffer.byteLength(body, "utf8") > GITHUB_OP_BODY_MAX || body.includes("\0"))) {
    return no(`body must be text of at most ${GITHUB_OP_BODY_MAX / 1024} KiB`);
  }
  return { ok: true, request: { op, key, repo, head, ...(base !== undefined ? { base } : {}), title, ...(body !== undefined ? { body } : {}) } };
};

const isInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const str = (v: unknown): v is string => typeof v === "string";

/** The result of `op` from an opened `github.op.result` box, when it has that op's shape. */
const parseGitHubOpResult = (op: GitHubOp, raw: unknown): GitHubOpResult | undefined => {
  if (!isRecord(raw)) return undefined;
  if (op === "push") return isRepo(raw.repo) && isBranch(raw.head) ? { repo: raw.repo, head: raw.head } : undefined;
  if (op === "fetch") return isRepo(raw.repo) ? { repo: raw.repo } : undefined;
  if (!str(raw.repo) || !isInt(raw.number) || !str(raw.url) || !str(raw.headSha)) return undefined;
  if (op === "pr-status") {
    const state = raw.state, checks = raw.checks;
    if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") return undefined;
    if (checks !== "pending" && checks !== "passing" && checks !== "failing" && checks !== "none") return undefined;
    return { repo: raw.repo, number: raw.number, url: raw.url, state, headSha: raw.headSha, checks };
  }
  if (!str(raw.head) || !str(raw.base)) return undefined;
  return { repo: raw.repo, number: raw.number, url: raw.url, head: raw.head, headSha: raw.headSha, base: raw.base };
};

/** What the runner needs of its supervisor link (client.ts `githubOp`). */
type GitHubOpLink = {
  readonly githubOp: (request: GitHubOpRequest) => Promise<{ readonly ok: true; readonly plaintext: string } | { readonly ok: false; readonly code: string; readonly detail: string }>;
};

/**
 * Asks the supervisor for one operation, on every runner, local or remote: the supervisor decides, so a local runner
 * takes the same authorization path as a worker's. `link` is read per request (the client is built after the socket).
 */
export const supervisorGitHubOp = (link: () => GitHubOpLink | undefined) => async (request: GitHubOpRequest): Promise<GitHubOpReply> => {
  const client = link();
  if (!client) return { ok: false, code: GITHUB_OP_CODES.failed, detail: "the runner is not connected to the supervisor" };
  const reply = await client.githubOp(request);
  if (!reply.ok) return reply;
  let parsed: unknown;
  try { parsed = JSON.parse(reply.plaintext); } catch { parsed = undefined; }
  const result = parseGitHubOpResult(request.op, parsed);
  return result ? { ok: true, result } : { ok: false, code: GITHUB_OP_CODES.failed, detail: `the supervisor's ${request.op} answer is malformed` };
};
