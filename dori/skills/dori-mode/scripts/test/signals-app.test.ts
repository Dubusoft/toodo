import { expect, test } from "bun:test";

import { checkSignal } from "../src/signals.ts";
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

const io = { home: "/nonexistent-home" };
const URL7 = "https://github.com/acme/app/pull/7";
const GREEN = [
  { __typename: "CheckRun", name: "ci", workflowName: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "", completedAt: "" },
  { __typename: "StatusContext", context: "deploy", state: "SUCCESS" },
] as const;

test("App mode reads a merged signal from the App's pull with the same result as gh", async () => {
  const merged = pull({ state: "MERGED", mergeCommit: { oid: "c".repeat(40) } });
  const viaGh = await checkSignal("merged acme/app#7", gh(() => ({ state: merged.state, mergeCommit: merged.mergeCommit })), io);
  const viaApp = await checkSignal("merged acme/app#7", noGh(), { ...io, github: fakeGitHubApi({ pull: async (repo, n) => (repo === "acme/app" && n === 7 ? { ok: true, value: merged } : { ok: false, error: "no", code: 1 }) }) });
  expect(viaApp).toEqual({ signal: "merged acme/app#7", ok: true, detail: `MERGED ${"c".repeat(10)}` });
  expect(viaApp).toEqual(viaGh);
});

test("App mode reads a closed signal from the App's issue state with the same result as gh", async () => {
  const viaGh = await checkSignal("closed acme/app#12", gh(() => ({ state: "CLOSED" })), io);
  const viaApp = await checkSignal("closed acme/app#12", noGh(), { ...io, github: fakeGitHubApi({ issueState: async () => ({ ok: true, value: { state: "CLOSED" } }) }) });
  expect(viaApp).toEqual({ signal: "closed acme/app#12", ok: true, detail: "CLOSED" });
  expect(viaApp).toEqual(viaGh);
});

test("App mode judges a pr signal by the newest PR and reads checks for that PR only, as gh does", async () => {
  const older = pull({ number: 5, state: "MERGED", createdAt: "2026-10-01T00:00:00Z", url: "https://github.com/acme/app/pull/5" });
  const newest = pull();
  const viaGh = await checkSignal("pr acme/app feat/x", gh(() => [{ ...older, statusCheckRollup: [] }, { ...newest, statusCheckRollup: GREEN }]), io);
  const reads: [number, boolean][] = [];
  const heads: string[] = [];
  const viaApp = await checkSignal("pr acme/app feat/x", noGh(), { ...io, github: fakeGitHubApi({
    pullsByHead: async (repo, head, state) => { heads.push(`${repo} ${head} ${state}`); return { ok: true, value: [newest, older] }; },
    pull: async (_repo, n, opts) => { reads.push([n, opts?.checks === true]); return { ok: true, value: { ...newest, statusCheckRollup: GREEN } }; },
  }) });
  expect(viaApp).toEqual({ signal: "pr acme/app feat/x", ok: true, detail: `OPEN, 2 checks green ${URL7}` });
  expect(viaApp).toEqual(viaGh);
  expect(heads).toEqual(["acme/app feat/x all"]);
  expect(reads).toEqual([[7, true]]);
});

test("App mode reads no checks for a merged or draft newest PR", async () => {
  for (const [p, detail] of [[pull({ state: "MERGED" }), `MERGED ${URL7}`], [pull({ isDraft: true }), `OPEN draft ${URL7}`]] as const) {
    const c = await checkSignal("pr acme/app feat/x", noGh(), { ...io, github: fakeGitHubApi({ pullsByHead: async () => ({ ok: true, value: [p] }) }) });
    expect(c.detail).toBe(detail);
  }
});

test("App mode passes an open PR with no checks in a repo with no active workflow, as gh does", async () => {
  const viaGh = await checkSignal("pr acme/app feat/x", gh((argv) => (argv[1] === "api" ? { workflows: [] } : [{ ...pull(), statusCheckRollup: [] }])), io);
  const viaApp = await checkSignal("pr acme/app feat/x", noGh(), { ...io, github: fakeGitHubApi({
    pullsByHead: async () => ({ ok: true, value: [pull()] }),
    pull: async () => ({ ok: true, value: { ...pull(), statusCheckRollup: [] } }),
    hasActiveWorkflow: async () => ({ ok: true, value: false }),
  }) });
  expect(viaApp).toEqual({ signal: "pr acme/app feat/x", ok: true, detail: `OPEN, repo has no CI workflows ${URL7}` });
  expect(viaApp).toEqual(viaGh);
});

test("App mode names the open PRs at the worktree head from other branches when the branch has none", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const other = pull({ number: 9, url: "https://github.com/acme/app/pull/9", headRefName: "other-branch", headRefOid: sha });
  const fork = pull({ number: 12, headRefOid: sha, isCrossRepository: true });
  const git: Runner = async (argv) => (argv[0] === "git" ? { code: 0, out: `${sha}\n`, err: "" } : { code: 1, out: "", err: "no" });
  const viaGh = await checkSignal("pr acme/app feat/x", async (argv, opts) => (argv[0] === "git" ? git(argv, opts) : gh(() => (argv.includes("--head") ? [] : [other, fork]))(argv, opts)), { ...io, cwd: "/work/lane" });
  const viaApp = await checkSignal("pr acme/app feat/x", noGh(git), { ...io, cwd: "/work/lane", github: fakeGitHubApi({
    pullsByHead: async () => ({ ok: true, value: [] }),
    openPulls: async () => ({ ok: true, value: [other, fork] }),
  }) });
  expect(viaApp).toEqual({ signal: "pr acme/app feat/x", ok: false, detail: "no PR from feat/x; open at this worktree's head from another branch: https://github.com/acme/app/pull/9 (other-branch)" });
  expect(viaApp).toEqual(viaGh);
});

test("App mode fails a signal whose App read is refused, as a failed gh read does", async () => {
  const c = await checkSignal("merged acme/app#7", noGh(), { ...io, github: fakeGitHubApi({}) });
  expect(c).toEqual({ signal: "merged acme/app#7", ok: false, detail: "unexpected pull", error: "unexpected pull" });
});
