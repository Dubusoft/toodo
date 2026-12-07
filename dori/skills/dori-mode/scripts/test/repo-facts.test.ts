import { expect, test } from "bun:test";

import { readRepoFacts, repoBase } from "../src/repo-facts.ts";
import type { Runner } from "../src/run.ts";

const gh = (answers: Record<string, unknown>): Runner => async (argv) => {
  const path = argv[2] ?? "";
  return path in answers ? { code: 0, out: JSON.stringify(answers[path]), err: "" } : { code: 1, out: "", err: "HTTP 404" };
};

test("a repo with only main and no active workflow reads as such, and its base is main", async () => {
  const facts = await readRepoFacts(gh({
    "repos/Acme/App": { default_branch: "main" },
    "repos/Acme/App/git/matching-refs/heads/dev": [{ ref: "refs/heads/develop" }],
    "repos/Acme/App/actions/workflows": { workflows: [{ state: "disabled_manually" }] },
  }), "Acme/App", "dev");
  expect(facts).toEqual({ repo: "acme/app", defaultBranch: "main", mergeBase: "dev", hasMergeBase: false, hasCi: false });
  expect(repoBase(facts!)).toBe("main");
});

test("a repo with dev and an active workflow keeps dev as its base", async () => {
  const facts = await readRepoFacts(gh({
    "repos/acme/app": { default_branch: "main" },
    "repos/acme/app/git/matching-refs/heads/dev": [{ ref: "refs/heads/dev" }],
    "repos/acme/app/actions/workflows": { workflows: [{ state: "active" }] },
  }), "acme/app", "dev");
  expect(facts).toMatchObject({ hasMergeBase: true, hasCi: true });
  expect(repoBase(facts!)).toBe("dev");
});

test("a failed read gives no facts, so callers keep the configured base", async () => {
  expect(await readRepoFacts(gh({ "repos/acme/app": { default_branch: "main" } }), "acme/app", "dev")).toBeUndefined();
});
