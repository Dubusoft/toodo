import { expect, test } from "bun:test";

import { readRepoFacts } from "../src/repo-facts.ts";
import type { GitHubPull } from "../src/github-types.ts";
import type { Runner } from "../src/run.ts";
import { fakeGitHubApi } from "./fake-github.ts";

/** A runner that refuses gh: App mode must never reach it. */
const noGh = (other: Runner = async (argv) => { throw new Error(`unexpected command ${argv.join(" ")}`); }): Runner => async (argv, opts) => {
  if (argv[0] === "gh") throw new Error(`gh must not run in App mode: ${argv.join(" ")}`);
  return other(argv, opts);
};
/** A pull request in the App's GitHubPull shape. */
const pull = (p: Partial<GitHubPull> = {}): GitHubPull => ({
  number: 7, url: "https://github.com/acme/app/pull/7", state: "OPEN", isDraft: false, title: "t", body: "", createdAt: "2026-11-01T00:00:00Z",
  headRefName: "feat/x", headRefOid: "a".repeat(40), baseRefName: "dev", isCrossRepository: false, mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN", mergeCommit: null, ...p,
});
/** gh answering `answer(argv)` as JSON. */
const gh = (answer: (argv: readonly string[]) => unknown): Runner => async (argv) => ({ code: 0, out: JSON.stringify(answer(argv)), err: "" });

test("App mode reads the repo facts through the GitHub App with the same result as gh", async () => {
  const viaGh = await readRepoFacts(gh((argv) => ({
    "repos/Acme/App": { default_branch: "main" },
    "repos/Acme/App/git/matching-refs/heads/dev": [{ ref: "refs/heads/dev" }],
    "repos/Acme/App/actions/workflows": { workflows: [{ state: "active" }] },
  })[argv[2] ?? ""]), "Acme/App", "dev");
  const asked: string[] = [];
  const viaApp = await readRepoFacts(noGh(), "Acme/App", "dev", fakeGitHubApi({
    defaultBranch: async (repo) => { asked.push(`default ${repo}`); return { ok: true, value: "main" }; },
    branchExists: async (repo, ref) => { asked.push(`branch ${repo} ${ref}`); return { ok: true, value: true }; },
    hasActiveWorkflow: async (repo) => { asked.push(`ci ${repo}`); return { ok: true, value: true }; },
  }));
  expect(viaApp).toEqual({ repo: "acme/app", defaultBranch: "main", mergeBase: "dev", hasMergeBase: true, hasCi: true });
  expect(viaApp).toEqual(viaGh);
  expect(asked.sort()).toEqual(["branch Acme/App dev", "ci Acme/App", "default Acme/App"]);
});

test("App mode gives no facts when any App read fails", async () => {
  const api = fakeGitHubApi({ defaultBranch: async () => ({ ok: true, value: "main" }), hasActiveWorkflow: async () => ({ ok: true, value: false }) });
  expect(await readRepoFacts(noGh(), "acme/app", "dev", api)).toBeUndefined();
});
