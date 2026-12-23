import { expect, test } from "bun:test";

import { readRepoFacts, repoBase } from "../src/repo-facts.ts";
import { fakeGitHubApi } from "./fake-github.ts";

test("a repo with only main and no active workflow reads as such, and its base is main", async () => {
  const facts = await readRepoFacts("Acme/App", "dev", fakeGitHubApi({
    defaultBranch: async () => ({ ok: true, value: "main" }),
    branchExists: async () => ({ ok: true, value: false }),
    hasActiveWorkflow: async () => ({ ok: true, value: false }),
  }));
  expect(facts).toEqual({ repo: "acme/app", defaultBranch: "main", mergeBase: "dev", hasMergeBase: false, hasCi: false });
  expect(repoBase(facts!)).toBe("main");
});

test("a repo with dev and an active workflow keeps dev as its base", async () => {
  const facts = await readRepoFacts("acme/app", "dev", fakeGitHubApi({
    defaultBranch: async () => ({ ok: true, value: "main" }),
    branchExists: async () => ({ ok: true, value: true }),
    hasActiveWorkflow: async () => ({ ok: true, value: true }),
  }));
  expect(facts).toMatchObject({ hasMergeBase: true, hasCi: true });
  expect(repoBase(facts!)).toBe("dev");
});

test("a failed read gives no facts, so callers keep the configured base", async () => {
  expect(await readRepoFacts("acme/app", "dev", fakeGitHubApi({ defaultBranch: async () => ({ ok: true, value: "main" }) }))).toBeUndefined();
});
