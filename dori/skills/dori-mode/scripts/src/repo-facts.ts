import { ghJson } from "./gh-json.ts";
import type { Runner } from "./run.ts";

/**
 * What a lane's repository actually has, read from GitHub at launch, so a lane's contract and footer name the branch it
 * really starts from and the CI it really gets instead of assuming every repo has a `dev` branch and a typecheck CI.
 */
export type RepoFacts = {
  /** `owner/name`, lowercase. */
  readonly repo: string;
  /** The repository's default branch (`main` on most repos). */
  readonly defaultBranch: string;
  /** The merge base asked about (the config's `dev`), and whether the repository has a branch of that name. */
  readonly mergeBase: string;
  readonly hasMergeBase: boolean;
  /** Whether the repository has an active GitHub Actions workflow: without one its PRs get no checks. */
  readonly hasCi: boolean;
};

/** Whether `repo` has an active Actions workflow; undefined when gh cannot read it. */
export const readRepoHasCi = async (run: Runner, repo: string): Promise<boolean | undefined> => {
  const r = await ghJson<{ workflows?: { state?: string }[] }>(run, ["gh", "api", `repos/${repo}/actions/workflows`], "object");
  return r.ok ? (r.value.workflows ?? []).some((w) => w.state === "active") : undefined;
};

/**
 * Reads `repo`'s default branch, whether it has `mergeBase`, and whether it has an active Actions workflow, through gh.
 * Undefined when any read fails (no access, network, an empty repository): callers then keep the configured base.
 */
export const readRepoFacts = async (run: Runner, repo: string, mergeBase: string): Promise<RepoFacts | undefined> => {
  const [info, refs, hasCi] = await Promise.all([
    ghJson<{ default_branch?: string }>(run, ["gh", "api", `repos/${repo}`], "object"),
    ghJson<{ ref?: string }[]>(run, ["gh", "api", `repos/${repo}/git/matching-refs/heads/${mergeBase}`], "array"),
    readRepoHasCi(run, repo),
  ]);
  if (!info.ok || !refs.ok || hasCi === undefined || !info.value.default_branch) return undefined;
  return {
    repo: repo.toLowerCase(), defaultBranch: info.value.default_branch, mergeBase,
    hasMergeBase: refs.value.some((r) => r.ref === `refs/heads/${mergeBase}`), hasCi,
  };
};

/** The branch a lane in this repository starts from and opens its PR into: the merge base when it has one, else its default branch. */
export const repoBase = (facts: RepoFacts): string => (facts.hasMergeBase ? facts.mergeBase : facts.defaultBranch);
