import { expect, test } from "bun:test";

import { readBindings, readBranchBindings, type WorktreeFact } from "../src/branch-cleanup.ts";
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

const SHA = "a".repeat(40);

test("App mode binds a merged signal from the App's pull with the same result as gh", async () => {
  const merged = pull({ number: 7, state: "MERGED" });
  const done = "merged acme/app#7; merged acme/app#8";
  const open = pull({ number: 8 });
  const viaGh = await readBindings(done, gh((argv) => (argv[3] === "7" ? merged : open)));
  const viaApp = await readBindings(done, noGh(), fakeGitHubApi({ pull: async (_repo, n) => ({ ok: true, value: n === 7 ? merged : open }) }));
  expect(viaApp).toEqual([
    { repo: "acme/app", n: "7", base: "dev", branch: "feat/x", sha: SHA },
    { repo: "acme/app", n: "8", error: "PR is OPEN" },
  ]);
  expect(viaApp).toEqual(viaGh);
});

test("App mode binds a worktree's branch to its merged PR among the App's closed PRs, as gh's merged list does", async () => {
  const worktrees: WorktreeFact[] = [{ path: "/wt", exists: true, branch: "feat/x", head: SHA, origin: "git@github.com:acme/app.git" }];
  const merged = pull({ number: 7, state: "MERGED" });
  const closed = pull({ number: 6, state: "CLOSED", headRefOid: "b".repeat(40) });
  const viaGh = await readBranchBindings(gh(() => [merged]), worktrees, "dev");
  const asked: unknown[] = [];
  const viaApp = await readBranchBindings(noGh(), worktrees, "dev", fakeGitHubApi({
    pullsByHead: async (repo, head, state, opts) => { asked.push([repo, head, state, opts]); return { ok: true, value: [closed, merged] }; },
  }));
  const binding = { repo: "acme/app", n: "7", base: "dev", branch: "feat/x", sha: SHA };
  expect(viaApp).toEqual({ bindings: [binding], notes: [], atHead: [binding] });
  expect(viaApp).toEqual(viaGh);
  expect(asked).toEqual([["acme/app", "feat/x", "closed", { base: "dev" }]]);
});

test("App mode notes a branch lookup the App refused", async () => {
  const worktrees: WorktreeFact[] = [{ path: "/wt", exists: true, branch: "feat/x", head: SHA, origin: "https://github.com/acme/app" }];
  expect((await readBranchBindings(noGh(), worktrees, "dev", fakeGitHubApi({}))).notes).toEqual(["branch cleanup skipped for acme/app branch feat/x: unexpected pullsByHead"]);
});
