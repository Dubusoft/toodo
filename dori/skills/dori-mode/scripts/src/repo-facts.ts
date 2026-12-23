import type { GitHubApi } from "./github-types.ts";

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

/** Unknown workflow access must not let an unchecked PR pass. */
export const readRepoHasCi = async (repo: string, github?: GitHubApi): Promise<boolean | undefined> => {
  const r = await github?.hasActiveWorkflow(repo);
  return r?.ok ? r.value : undefined;
};

/** Callers keep their configured base unless all three facts are available. */
export const readRepoFacts = async (repo: string, mergeBase: string, github?: GitHubApi): Promise<RepoFacts | undefined> => {
  if (!github) return undefined;
  const [defaultBranch, hasMergeBase, hasCi] = await Promise.all([
    github.defaultBranch(repo).then((r) => (r.ok ? r.value : undefined)),
    github.branchExists(repo, mergeBase).then((r) => (r.ok ? r.value : undefined)),
    readRepoHasCi(repo, github),
  ]);
  if (hasMergeBase === undefined || hasCi === undefined || !defaultBranch) return undefined;
  return { repo: repo.toLowerCase(), defaultBranch, mergeBase, hasMergeBase, hasCi };
};

/** The branch a lane in this repository starts from and opens its PR into: the merge base when it has one, else its default branch. */
export const repoBase = (facts: RepoFacts): string => (facts.hasMergeBase ? facts.mergeBase : facts.defaultBranch);
