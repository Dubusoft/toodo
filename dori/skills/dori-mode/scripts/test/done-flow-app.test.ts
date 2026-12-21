import { expect, test } from "bun:test";

import { claimBindings, readClaimedPulls } from "../src/done-flow.ts";
import type { LaneOps } from "../src/lane-ops.ts";
import type { Lane } from "../src/registry.ts";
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

const HEAD = "a".repeat(40);
const lane = (p: Partial<Lane> = {}): Lane => ({
  key: "demo-lane", title: "demo", thread: "none", pane: "w:p1", brief: "/b.md", done: "merged acme/app#7; pr acme/app feat/y", cwd: "/wt", openedAt: "2026-12-01T00:00:00.000Z", ...p,
});
const inspect: Pick<LaneOps, "inspect"> = { inspect: async () => ({}) as Awaited<ReturnType<LaneOps["inspect"]>> };
const FAILED = [{ __typename: "CheckRun", name: "ci", workflowName: "ci", status: "COMPLETED", conclusion: "FAILURE", startedAt: "", completedAt: "" }] as const;

test("App mode binds a claim's open same-repo PRs through the App with the same result as gh", async () => {
  const byNumber = pull({ number: 7 });
  const byBranch = [pull({ number: 8, headRefName: "feat/y", headRefOid: "b".repeat(40) }), pull({ number: 9, headRefName: "feat/y", isCrossRepository: true })];
  const viaGh = await claimBindings(gh((argv) => (argv[2] === "view" ? byNumber : byBranch)), inspect, lane());
  const asked: string[] = [];
  const viaApp = await claimBindings(noGh(), inspect, lane(), fakeGitHubApi({
    pull: async (repo, n) => { asked.push(`pull ${repo} ${n}`); return { ok: true, value: byNumber }; },
    pullsByHead: async (repo, head, state) => { asked.push(`head ${repo} ${head} ${state}`); return { ok: true, value: byBranch }; },
  }));
  expect(viaApp).toEqual([{ repo: "acme/app", number: 7, sha: HEAD }, { repo: "acme/app", number: 8, sha: "b".repeat(40) }]);
  expect(viaApp).toEqual(viaGh);
  expect(asked).toEqual(["pull acme/app 7", "head acme/app feat/y open"]);
});

test("App mode reads a claim's bound PRs with their checks through the App with the same result as gh", async () => {
  const claimed = lane({ claim: { at: "2026-12-01T00:00:00.000Z", evidence: "e", pulls: [{ repo: "acme/app", number: 7, sha: HEAD }, { repo: "acme/app", number: 8, sha: HEAD }] } });
  const viaGh = await readClaimedPulls({ run: async (argv) => (argv[3] === "7" ? { code: 0, out: JSON.stringify({ ...pull(), statusCheckRollup: FAILED }), err: "" } : { code: 1, out: "", err: "HTTP 404" }) }, claimed);
  const reads: [number, boolean][] = [];
  const viaApp = await readClaimedPulls({ run: noGh(), github: fakeGitHubApi({
    pull: async (_repo, n, opts) => { reads.push([n, opts?.checks === true]); return n === 7 ? { ok: true, value: { ...pull(), statusCheckRollup: FAILED } } : { ok: false, error: "Not Found", code: 1, status: 404 }; },
  }) }, claimed);
  expect(viaApp).toEqual([{ repo: "acme/app", number: 7, state: "OPEN", head: HEAD, checks: "failed" }, undefined]);
  expect(viaApp).toEqual(viaGh);
  expect(reads).toEqual([[7, true], [8, true]]);
});
