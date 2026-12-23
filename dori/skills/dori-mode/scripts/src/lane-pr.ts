import { latestChecks, type RollupCheck } from "./check-rollup.ts";
import type { GitHubApi, GitHubPull, GitHubPullReceipt, GitHubResult, GitHubTokens } from "./github-types.ts";
import { runnerOf } from "./lane-ops.ts";
import type { Lane } from "./registry.ts";
import {
  GITHUB_OP_CODES, GITHUB_OP_UNAVAILABLE, parseGitHubOpRequest, type GitHubOpReply, type GitHubOpRequest, type GitHubPrStatus,
} from "./runner/github-op.ts";
import type { RunnerControl } from "./runner/protocol.ts";
import type { GitHubOpReplyContext } from "./runner/serve.ts";
import { parseSignal, splitDone } from "./signals.ts";

/**
 * The supervisor's side of a lane's GitHub operations (`dori pr create|status`, `dori git-credential`; the request and
 * its frames are in runner/github-op.ts). A lane never gets an API token: the supervisor calls GitHub itself with the
 * toodo.dev App's short-lived installation tokens (`deps.github`), and for a push hands out only a `push` token for the
 * lane's own repository. Every operation is allowed only for an open lane of the asking runner whose Done signals hold
 * `pr <repo> <branch>`, for that repo (any case) and that head; a PR's base is always the configured CI merge base
 * (`ciMergeBase`, the base ci-follow.ts merges into). Without App access the answer is the fixed code `unavailable`;
 * the lane has no other way to GitHub. Logs name runner, lane, op, repo, outcome and PR number, never a title, body or
 * token.
 */

export type LanePrDeps = {
  /** GitHub's REST API with App tokens (FlowDeps.github); absent: `pr-create` and `pr-status` answer `unavailable`. */
  readonly github?: GitHubApi;
  /** The installation token provider; absent: `push-credential` answers `unavailable`. */
  readonly tokens?: GitHubTokens;
  /** The registry's open lanes. */
  readonly openLanes: () => Promise<readonly Pick<Lane, "key" | "done" | "runner" | "machine">[]>;
  /** The configured CI merge base (`config.ciMergeBase`), read per request so a config reload applies. */
  readonly mergeBase: () => string;
  readonly log: (line: string) => void;
};

/** The `pr <repo> <branch>` signals of a lane's Done; a part that does not parse is not one. */
const prSignals = (done: string): { readonly repo: string; readonly branch: string }[] => splitDone(done).flatMap((part) => {
  try {
    const signal = parseSignal(part);
    return signal.kind === "pr" ? [{ repo: signal.repo, branch: signal.branch }] : [];
  } catch { return []; }
});

/** The newest run of each check decides: `failing` when one failed, else `pending` while one is unfinished. */
export const checksSummary = (rollup: readonly RollupCheck[]): GitHubPrStatus["checks"] => {
  const checks = latestChecks(rollup);
  if (!checks.length) return "none";
  const verdict = (c: RollupCheck): string => c.__typename === "StatusContext"
    ? c.state ?? ""
    : c.status === "COMPLETED" ? c.conclusion || "" : "PENDING";
  const verdicts = checks.map(verdict);
  if (verdicts.some((v) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(v))) return "failing";
  return verdicts.every((v) => ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(v)) ? "passing" : "pending";
};

const receipt = (repo: string, pull: GitHubPull): GitHubPullReceipt => ({
  repo, number: pull.number, url: pull.url, head: pull.headRefName, headSha: pull.headRefOid, base: pull.baseRefName,
});

/** github-api.ts's answer when the token provider could mint nothing: the lane falls back as without App access. */
const TOKEN_UNAVAILABLE = `github token unavailable: ${GITHUB_OP_UNAVAILABLE}`;

/** Decides and runs one authorized operation for runner `label`; never throws. */
export const laneGitHubOp = (deps: LanePrDeps) => async (label: string, request: GitHubOpRequest): Promise<GitHubOpReply> => {
  const what = `runner=${label} lane=${request.key} op=${request.op} repo=${request.repo}`;
  const refuse = (code: string, detail: string): GitHubOpReply => {
    deps.log(`LANE_GITHUB_OP_REFUSED ${what} code=${code}`);
    return { ok: false, code, detail };
  };
  const failed = (r: Extract<GitHubResult<unknown>, { readonly ok: false }>): GitHubOpReply => r.error === TOKEN_UNAVAILABLE
    ? refuse(GITHUB_OP_UNAVAILABLE, "the supervisor could not get a GitHub App token; try again later or ask the lead")
    : refuse(GITHUB_OP_CODES.failed, r.error);
  try {
    const push = request.op === "push-credential";
    const github = deps.github;
    const tokens = deps.tokens;
    if (push ? !tokens : !github) return refuse(GITHUB_OP_UNAVAILABLE, "the supervisor has no GitHub App access (it runs on the Toodo host, signed in to toodo.dev); ask the lead");
    const lane = (await deps.openLanes()).find((l) => l.key === request.key);
    if (!lane) return refuse(GITHUB_OP_CODES.denied, `${request.key} is not an open lane`);
    if (runnerOf(lane) !== label) {
      deps.log(`RUNNER_FORGED_GITHUB_OP ${what}`);
      return refuse(GITHUB_OP_CODES.denied, `${request.key} is not a lane of runner ${label}`);
    }
    const signals = prSignals(lane.done);
    if (!signals.length) return refuse(GITHUB_OP_CODES.denied, `lane ${request.key} has no pr <owner/repo> <branch> Done signal`);
    const sameRepo = signals.filter((s) => s.repo.toLowerCase() === request.repo.toLowerCase());
    if (!sameRepo.length) {
      return refuse(GITHUB_OP_CODES.denied, `${request.repo} is not the repo of lane ${request.key}'s pr Done signal (${signals.map((s) => s.repo).join(", ")})`);
    }
    const signal = request.head === undefined ? sameRepo[0] : sameRepo.find((s) => s.branch === request.head);
    if (!signal) {
      return refuse(GITHUB_OP_CODES.denied, `${request.head} is not the branch of lane ${request.key}'s pr Done signal (${sameRepo.map((s) => s.branch).join(", ")})`);
    }
    const repo = signal.repo;
    if (push) {
      const minted = await (tokens as GitHubTokens)(repo, "push");
      if (!minted.ok) {
        return minted.error === GITHUB_OP_UNAVAILABLE
          ? refuse(GITHUB_OP_UNAVAILABLE, "the supervisor could not get a GitHub App token; try again later or ask the lead")
          : refuse(GITHUB_OP_CODES.failed, `toodo.dev refused a push token: ${minted.error}`);
      }
      deps.log(`LANE_GITHUB_OP ${what} push token expires=${minted.expiresAt}`);
      return { ok: true, result: { token: minted.token, expiresAt: minted.expiresAt } };
    }
    const api = github as GitHubApi;
    const head = signal.branch;
    if (request.op === "pr-status") {
      const pulls = await api.pullsByHead(repo, head, "all");
      if (!pulls.ok) return failed(pulls);
      // The newest PR decides, as for the pr Done signal (signals.ts): an older one from a reused branch never counts.
      const newest = [...pulls.value].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (!newest) return refuse(GITHUB_OP_CODES.notFound, `no PR from ${head} in ${repo}`);
      const read = await api.pull(repo, newest.number, { checks: true });
      if (!read.ok) return failed(read);
      const pull = read.value;
      deps.log(`LANE_GITHUB_OP ${what} pr=#${pull.number} state=${pull.state}`);
      return {
        ok: true,
        result: { repo, number: pull.number, url: pull.url, state: pull.state, headSha: pull.headRefOid, checks: checksSummary(pull.statusCheckRollup ?? []) },
      };
    }
    const base = deps.mergeBase();
    if (request.base !== undefined && request.base !== base) {
      return refuse(GITHUB_OP_CODES.denied, `base ${request.base} is not the configured merge base ${base}`);
    }
    // Idempotent: an open PR from this head is the lane's PR, whether an earlier call or the lane itself opened it.
    const open = await api.pullsByHead(repo, head, "open");
    if (!open.ok) return failed(open);
    const existing = open.value[0];
    if (existing) {
      deps.log(`LANE_GITHUB_OP ${what} pr=#${existing.number} existing`);
      return { ok: true, result: receipt(repo, existing) };
    }
    const made = await api.createPull(repo, { head, base, title: request.title ?? "", body: request.body ?? "" });
    if (!made.ok) {
      // 422 is also GitHub's answer when a PR from this head appeared meanwhile (a concurrent call): return that one.
      if (made.status === 422) {
        const raced = await api.pullsByHead(repo, head, "open");
        if (raced.ok && raced.value[0]) return { ok: true, result: receipt(repo, raced.value[0]) };
      }
      return failed(made);
    }
    deps.log(`LANE_GITHUB_OP ${what} pr=#${made.value.number} created`);
    return { ok: true, result: receipt(repo, made.value) };
  } catch (e) {
    return refuse(GITHUB_OP_CODES.failed, (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200));
  }
};

/**
 * The hub's `onGitHubOp` hook: opens the sealed request (r2s, the frame's envelope, type and rid as aad), runs it with
 * `laneGitHubOp` and answers sealed (s2r); a refusal goes in clear with its code. Local and remote runners alike reach
 * it over their authenticated link, so a local lane takes the same authorization path as a worker's.
 */
export const supervisorGitHubOpHandler = (deps: LanePrDeps) => {
  const run = laneGitHubOp(deps);
  return async (label: string, frame: RunnerControl<"github.op">, ctx: GitHubOpReplyContext): Promise<void> => {
    const { rid, sealed } = frame.body;
    const refuse = (code: string, detail: string): void => { ctx.reply({ rid, ok: false, code, detail }); };
    try {
      const session = ctx.session;
      if (!session) { refuse(GITHUB_OP_CODES.unsupported, "unauthenticated link"); return; }
      const plaintext = session.openSecret("r2s", { runner: frame.runner, gen: frame.gen, epoch: frame.epoch, type: frame.type, rid }, sealed);
      if (plaintext === undefined) { refuse(GITHUB_OP_CODES.bad, "the sealed request did not open"); return; }
      let raw: unknown;
      try { raw = JSON.parse(plaintext); } catch { refuse(GITHUB_OP_CODES.bad, "the request is not JSON"); return; }
      const parsed = parseGitHubOpRequest(raw);
      if (!parsed.ok) { refuse(GITHUB_OP_CODES.bad, parsed.detail); return; }
      const answer = await run(label, parsed.request);
      if (!answer.ok) { refuse(answer.code, answer.detail); return; }
      ctx.reply({ rid, ok: true, sealed: session.sealSecret("s2r", { ...ctx.head, type: "github.op.result", rid }, JSON.stringify(answer.result)) });
    } catch (e) {
      refuse(GITHUB_OP_CODES.failed, (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200));
    }
  };
};
