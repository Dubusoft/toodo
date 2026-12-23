import { expect, test } from "bun:test";

import { readRepoFacts } from "../src/repo-facts.ts";
import { fakeGitHubApi } from "./fake-github.ts";

test("The App reads the repo facts through the GitHub App", async () => {
  const asked: string[] = [];
  const viaApp = await readRepoFacts("Acme/App", "dev", fakeGitHubApi({
    defaultBranch: async (repo) => { asked.push(`default ${repo}`); return { ok: true, value: "main" }; },
    branchExists: async (repo, ref) => { asked.push(`branch ${repo} ${ref}`); return { ok: true, value: true }; },
    hasActiveWorkflow: async (repo) => { asked.push(`ci ${repo}`); return { ok: true, value: true }; },
  }));
  expect(viaApp).toEqual({ repo: "acme/app", defaultBranch: "main", mergeBase: "dev", hasMergeBase: true, hasCi: true });
  expect(asked.sort()).toEqual(["branch Acme/App dev", "ci Acme/App", "default Acme/App"]);
});

test("The App gives no facts when any App read fails", async () => {
  const api = fakeGitHubApi({ defaultBranch: async () => ({ ok: true, value: "main" }), hasActiveWorkflow: async () => ({ ok: true, value: false }) });
  expect(await readRepoFacts("acme/app", "dev", api)).toBeUndefined();
});
