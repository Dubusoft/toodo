import { expect, test } from "bun:test";

import type { GitHubApi, GitHubPull, GitHubRollupItem, GitHubTokens } from "../src/github-types.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { checksSummary, laneGitHubOp, type LanePrDeps } from "../src/lane-pr.ts";
import type { GitHubOpRequest } from "../src/runner/github-op.ts";

const pull = (over: Partial<GitHubPull> = {}): GitHubPull => ({
  number: 7, url: "https://github.com/acme/app/pull/7", state: "OPEN", isDraft: false, title: "t", body: "", createdAt: "2026-12-01T00:00:00Z",
  headRefName: "feat/x", headRefOid: "a".repeat(40), baseRefName: "dev", isCrossRepository: false, mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN", mergeCommit: null, ...over,
});

type Call = { readonly method: string; readonly args: readonly unknown[] };

/** A GitHubApi whose answers the test sets; every call is recorded. */
const fakeGitHub = (answers: {
  open?: readonly GitHubPull[]; all?: readonly GitHubPull[]; created?: GitHubPull; createStatus?: number; afterRace?: readonly GitHubPull[];
  rollup?: readonly GitHubRollupItem[];
} = {}) => {
  const calls: Call[] = [];
  let openReads = 0;
  const github: GitHubApi = fakeGitHubApi({
    pull: async (...args) => {
      calls.push({ method: "pull", args });
      const found = (answers.all ?? []).find((p) => p.number === args[1]) ?? pull();
      return { ok: true, value: { ...found, statusCheckRollup: answers.rollup ?? [] } };
    },
    pullsByHead: async (...args) => {
      calls.push({ method: "pullsByHead", args });
      if (args[2] === "all") return { ok: true, value: answers.all ?? [] };
      openReads += 1;
      return { ok: true, value: openReads > 1 && answers.afterRace ? answers.afterRace : answers.open ?? [] };
    },
    createPull: async (...args) => {
      calls.push({ method: "createPull", args });
      if (answers.createStatus) return { ok: false, code: 1, status: answers.createStatus, error: `Validation Failed (HTTP ${answers.createStatus})` };
      return { ok: true, value: answers.created ?? pull({ number: 9, url: "https://github.com/acme/app/pull/9" }) };
    },
    mergePull: async () => { throw new Error("a lane never merges"); },
    issueState: async () => { throw new Error("not used"); },
    closeIssue: async () => { throw new Error("not used"); },
  });
  return { github, calls };
};

const LANES = [
  { key: "lane-a", done: "pr acme/app feat/x; command true", runner: "local" },
  { key: "lane-w", done: "pr acme/app feat/w", machine: "worker-1" },
  { key: "lane-plain", done: "command true", runner: "local" },
];

const setup = (over: Partial<LanePrDeps> = {}) => {
  const logs: string[] = [];
  const deps: LanePrDeps = {
    openLanes: async () => LANES, mergeBase: () => "dev", log: (line) => { logs.push(line); }, ...over,
  };
  return { run: laneGitHubOp(deps), logs };
};

const create = (over: Partial<GitHubOpRequest> = {}): GitHubOpRequest => ({
  op: "pr-create", key: "lane-a", repo: "acme/app", head: "feat/x", base: "dev", title: "Add x", body: "private body text", ...over,
});

test("without deps.github a PR operation answers the fixed code unavailable, and without tokens so does a push credential", async () => {
  const { run } = setup();
  expect(await run("local", create())).toMatchObject({ ok: false, code: "unavailable" });
  expect(await run("local", { op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x" })).toMatchObject({ ok: false, code: "unavailable" });
  const { run: withApi } = setup({ github: fakeGitHub().github });
  expect(await withApi("local", { op: "push-credential", key: "lane-a", repo: "acme/app" })).toMatchObject({ ok: false, code: "unavailable" });
});

test("only an open lane of the asking runner with a pr Done signal for that repo and head is allowed", async () => {
  const fake = fakeGitHub();
  const { run, logs } = setup({ github: fake.github });
  const denied = async (label: string, request: GitHubOpRequest, detail: string) => {
    const reply = await run(label, request);
    expect(reply).toMatchObject({ ok: false, code: "GITHUB_OP_DENIED" });
    expect(reply.ok ? "" : reply.detail).toContain(detail);
  };
  await denied("local", create({ key: "lane-closed" }), "lane-closed is not an open lane");
  await denied("worker-2", create({ key: "lane-w", head: "feat/w" }), "not a lane of runner worker-2");
  await denied("local", create({ key: "lane-w", head: "feat/w" }), "not a lane of runner local");
  await denied("local", create({ key: "lane-plain" }), "has no pr <owner/repo> <branch> Done signal");
  await denied("local", create({ repo: "acme/other" }), "acme/other is not the repo");
  await denied("local", create({ head: "feat/y" }), "feat/y is not the branch");
  await denied("local", create({ base: "main" }), "base main is not the configured merge base dev");
  expect(fake.calls).toEqual([]);
  expect(logs.some((l) => l.startsWith("RUNNER_FORGED_GITHUB_OP runner=worker-2 lane=lane-w"))).toBe(true);
});

test("pr-create opens one PR into the configured base, matching the repo in any case, and logs no title or body", async () => {
  const fake = fakeGitHub();
  const { run, logs } = setup({ github: fake.github });
  const reply = await run("local", create({ repo: "ACME/App", base: undefined }));
  expect(reply).toEqual({
    ok: true, result: { repo: "acme/app", number: 9, url: "https://github.com/acme/app/pull/9", head: "feat/x", headSha: "a".repeat(40), base: "dev" },
  });
  expect(fake.calls).toEqual([
    { method: "pullsByHead", args: ["acme/app", "feat/x", "open"] },
    { method: "createPull", args: ["acme/app", { head: "feat/x", base: "dev", title: "Add x", body: "private body text" }] },
  ]);
  expect(logs.join("\n")).not.toMatch(/Add x|private body text/);
});

test("pr-create is idempotent: an open PR from the head is returned, also when a concurrent create won the race", async () => {
  const existing = pull({ number: 4, url: "https://github.com/acme/app/pull/4" });
  const fake = fakeGitHub({ open: [existing] });
  const { run } = setup({ github: fake.github });
  expect(await run("local", create())).toMatchObject({ ok: true, result: { number: 4 } });
  expect(fake.calls.map((c) => c.method)).toEqual(["pullsByHead"]);

  const raced = fakeGitHub({ createStatus: 422, afterRace: [existing] });
  expect(await setup({ github: raced.github }).run("local", create())).toMatchObject({ ok: true, result: { number: 4 } });
  expect(raced.calls.map((c) => c.method)).toEqual(["pullsByHead", "createPull", "pullsByHead"]);

  const refused = fakeGitHub({ createStatus: 422 });
  expect(await setup({ github: refused.github }).run("local", create())).toEqual({ ok: false, code: "GITHUB_OP_FAILED", detail: "Validation Failed (HTTP 422)" });
});

test("pr-status reads the newest PR from the head with its checks and summarizes them", async () => {
  const older = pull({ number: 3, createdAt: "2026-11-01T00:00:00Z", state: "MERGED" });
  const newest = pull({ number: 8, url: "https://github.com/acme/app/pull/8", createdAt: "2026-12-02T00:00:00Z", headRefOid: "b".repeat(40) });
  const run = (rollup: readonly GitHubRollupItem[]) => {
    const fake = fakeGitHub({ all: [older, newest], rollup });
    return { fake, reply: setup({ github: fake.github }).run("local", { op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x" }) };
  };
  const { fake, reply } = run([{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }]);
  expect(await reply).toEqual({
    ok: true, result: { repo: "acme/app", number: 8, url: "https://github.com/acme/app/pull/8", state: "OPEN", headSha: "b".repeat(40), checks: "passing" },
  });
  expect(fake.calls).toEqual([
    { method: "pullsByHead", args: ["acme/app", "feat/x", "all"] },
    { method: "pull", args: ["acme/app", 8, { checks: true }] },
  ]);
  const none = fakeGitHub({ all: [] });
  expect(await setup({ github: none.github }).run("local", { op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x" }))
    .toMatchObject({ ok: false, code: "GITHUB_OP_NOT_FOUND" });
});

test("checksSummary judges each check by its newest run", () => {
  const run = (name: string, status: string, conclusion: string, startedAt: string): GitHubRollupItem => ({
    __typename: "CheckRun", name, workflowName: "", status, conclusion, startedAt, completedAt: "",
  });
  expect(checksSummary([])).toBe("none");
  expect(checksSummary([run("test", "COMPLETED", "SUCCESS", "1"), run("lint", "COMPLETED", "SKIPPED", "1")])).toBe("passing");
  expect(checksSummary([run("test", "IN_PROGRESS", "", "2"), run("lint", "COMPLETED", "SUCCESS", "1")])).toBe("pending");
  expect(checksSummary([run("test", "COMPLETED", "FAILURE", "1"), run("lint", "IN_PROGRESS", "", "1")])).toBe("failing");
  // A cancelled run that a newer run of the same check replaced does not fail the PR.
  expect(checksSummary([run("test", "COMPLETED", "CANCELLED", "1"), run("test", "COMPLETED", "SUCCESS", "2")])).toBe("passing");
  const pending: GitHubRollupItem = { __typename: "StatusContext", context: "ci", state: "PENDING" };
  expect(checksSummary([pending])).toBe("pending");
});

test("push-credential mints a push token only for the lane's own repo and returns only the token and its expiry", async () => {
  const asked: [string, string][] = [];
  // Made per run, so the repository holds nothing shaped like a credential.
  const token = `t-${crypto.randomUUID()}`;
  const tokens: GitHubTokens = async (repo, purpose) => {
    asked.push([repo, purpose]);
    return { ok: true, token, expiresAt: 1_900_000_000_000, installationId: 5, repo, purpose, botLogin: "toodo[bot]" };
  };
  const { run, logs } = setup({ tokens });
  expect(await run("local", { op: "push-credential", key: "lane-a", repo: "Acme/App" }))
    .toEqual({ ok: true, result: { token, expiresAt: 1_900_000_000_000 } });
  expect(asked).toEqual([["acme/app", "push"]]);
  expect(await run("local", { op: "push-credential", key: "lane-a", repo: "acme/other" })).toMatchObject({ ok: false, code: "GITHUB_OP_DENIED" });
  expect(await run("local", { op: "push-credential", key: "lane-plain", repo: "acme/app" })).toMatchObject({ ok: false, code: "GITHUB_OP_DENIED" });
  expect(asked).toHaveLength(1);
  expect(logs.join("\n")).not.toContain(token);

  const refusing = (error: "not-installed" | "unavailable"): GitHubTokens => async () => ({ ok: false, error, detail: "x" });
  expect(await setup({ tokens: refusing("not-installed") }).run("local", { op: "push-credential", key: "lane-a", repo: "acme/app" }))
    .toEqual({ ok: false, code: "GITHUB_OP_FAILED", detail: "toodo.dev refused a push token: not-installed" });
  expect(await setup({ tokens: refusing("unavailable") }).run("local", { op: "push-credential", key: "lane-a", repo: "acme/app" }))
    .toMatchObject({ ok: false, code: "unavailable" });
});

test("a token the API could not get falls back as unavailable; any other GitHub failure is GITHUB_OP_FAILED", async () => {
  const fake = fakeGitHub();
  const github: GitHubApi = { ...fake.github, pullsByHead: async () => ({ ok: false, code: 1, error: "github token unavailable: unavailable" }) };
  expect(await setup({ github }).run("local", create())).toMatchObject({ ok: false, code: "unavailable" });
  const down: GitHubApi = { ...fake.github, pullsByHead: async () => ({ ok: false, code: 1, status: 502, error: "github answered HTTP 502" }) };
  expect(await setup({ github: down }).run("local", create())).toEqual({ ok: false, code: "GITHUB_OP_FAILED", detail: "github answered HTTP 502" });
});
