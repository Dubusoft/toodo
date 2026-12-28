import { oneLine } from "../line-text.ts";
import { redactSecrets } from "../redact.ts";
import { fetchHeads, gitAuthProblem, type GitPort, pushCommit, remoteUrl } from "./git-transport.ts";
import { GITHUB_OP_CODES, type GitHubOpReply, type GitHubOpRequest } from "./github-op.ts";
import { checkCwd, type RunnerPolicy } from "./policy.ts";

type RunnerGitOpDeps = {
  /** Asks the supervisor (github-op.ts supervisorGitHubOp). */
  readonly authorize: (request: GitHubOpRequest) => Promise<GitHubOpReply>;
  /** The live policy: its allowedRoots bound the checkouts a lane may name. */
  readonly policy: RunnerPolicy;
  readonly git: GitPort;
  /** Resolves symlinks and throws for a missing path, as `fs.realpathSync` does. */
  readonly realpath: (path: string) => string;
  readonly log: (line: string) => void;
  /** Builds the URL of the granted repo from the checkout's origin; default git-transport.ts remoteUrl. */
  readonly urlOf?: (origin: string, repo: string) => string | undefined;
};

/** How long a lane sees git's own words for a failure. */
const GIT_ERROR_MAX = 400;

/**
 * The lane socket's `githubOp` handler on every runner. A PR operation is the supervisor's alone. A push or fetch runs
 * here, outside the lane's sandbox, with this machine's git credentials, which the lane never sees: the supervisor
 * grants the repo and branch from the lane's Done signal, and only that grant names what git talks to. The lane names
 * just its checkout and the commit to push. The commit comes as a full id because the runner must not resolve a ref of
 * a path the lane names: that would push the HEAD of a repository the sandbox hides from it. Each push and fetch logs
 * one line without git's output.
 */
export const runnerGitHubOp = (deps: RunnerGitOpDeps) => async (request: GitHubOpRequest): Promise<GitHubOpReply> => {
  if (request.op !== "push" && request.op !== "fetch") return deps.authorize(request);
  const reply = await transfer(deps, request);
  deps.log(`LANE_GIT_OP lane=${request.key} op=${request.op} repo=${request.repo} outcome=${reply.ok ? "ok" : reply.code}`);
  return reply;
};

const transfer = async (deps: RunnerGitOpDeps, request: GitHubOpRequest): Promise<GitHubOpReply> => {
  const { git, policy, realpath } = deps;
  const { op, key, repo: asked, head: branch, dir, sha, lease } = request;
  const refuse = (code: string, detail: string): GitHubOpReply => ({ ok: false, code, detail });
  if (dir === undefined || (op === "push" && sha === undefined)) {
    return refuse(GITHUB_OP_CODES.bad, op === "push" ? "push needs dir and sha" : "fetch needs dir");
  }
  const granted = await deps.authorize({ op, key, repo: asked, ...(branch !== undefined ? { head: branch } : {}) });
  if (!granted.ok) {
    // This request passed the same parser a current supervisor uses, so one that does not know the op is an older one.
    return granted.code === GITHUB_OP_CODES.bad && granted.detail.startsWith("op must be one of")
      ? refuse(GITHUB_OP_CODES.outdated, `the supervisor is too old for dori git ${op}; update it with dori update on the Toodo host`)
      : granted;
  }
  const repo = granted.result.repo;
  const outside = checkCwd(policy, dir, realpath);
  if (outside) return refuse(GITHUB_OP_CODES.denied, `${outside.rule}: ${outside.detail} is not a checkout this runner may use`);
  const repoDir = realpath(dir);
  // A linked worktree, or a .git file the lane wrote, keeps its objects and refs elsewhere: that place is checked too.
  const common = await git.run(["git", "-C", repoDir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0) return refuse(GITHUB_OP_CODES.failed, `${dir} is not a git checkout`);
  const hidden = checkCwd(policy, common.out, realpath);
  if (hidden) return refuse(GITHUB_OP_CODES.denied, `${hidden.rule}: the git directory ${hidden.detail} is not one this runner may use`);
  const origin = await git.run(["git", "-C", repoDir, "config", "--get", "remote.origin.url"]);
  const url = origin.code === 0 ? (deps.urlOf ?? remoteUrl)(origin.out, repo) : undefined;
  if (!url) return refuse(GITHUB_OP_CODES.failed, `the origin of ${dir} is not a GitHub remote`);
  const head = "head" in granted.result ? granted.result.head : undefined;
  const push = head !== undefined && sha !== undefined ? { head, sha } : undefined;
  const ran = push
    ? await pushCommit(git, { repoDir, url, branch: push.head, sha: push.sha, lease })
    : await fetchHeads(git, { repoDir, url, refspecs: ["+refs/heads/*:refs/remotes/origin/*"] });
  if (ran.code === 0) return { ok: true, result: { repo, ...push } };
  const auth = gitAuthProblem(ran);
  return auth
    ? refuse(GITHUB_OP_CODES.auth, auth)
    : refuse(GITHUB_OP_CODES.failed, oneLine(redactSecrets(ran.err), GIT_ERROR_MAX) || `git ${op} exited ${ran.code}`);
};
