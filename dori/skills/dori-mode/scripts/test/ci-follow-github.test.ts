import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CI_FOLLOW_STUCK_POLLS, CiFollowUp, type CiReview, MERGE_ATTEMPTS } from "../src/ci-follow.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import type { OpenPull } from "../src/github-events.ts";
import type { GitHubApi, GitHubPull, GitHubResult } from "../src/github-types.ts";
import { mergePausePath } from "../src/merge-pause.ts";
import type { Lane } from "../src/registry.ts";
import type { ReviewReceipt } from "../src/review-receipt.ts";
import type { Runner } from "../src/run.ts";
import { SQLITE_FILE, SqliteStore } from "../src/store.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { depsFor, fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

// The supervisor's PR reads, merge and issue close through FlowDeps.github.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const URL = "https://github.com/acme/app/pull/7";
const lane: Lane = { key: "demo-lane", title: "demo", thread: "discord:111/222", pane: "w:p1", brief: "/b.md", done: "merged acme/app#7", cwd: "/repo", openedAt: new Date(T0).toISOString() };
const claimedLane: Lane = { ...lane, status: "done-claimed", claim: { at: new Date(T0 + MIN).toISOString(), evidence: "PR green", emitted: true, pulls: [{ repo: "acme/app", number: 7, sha: SHA }] } };
const pull = (patch: Partial<OpenPull> = {}): OpenPull => ({ repo: "acme/app", number: 7, sha: SHA, branch: "feat", headRepo: "acme/app", url: URL, conflicting: false, checks: "green", ...patch });
const merged = [{ repo: "acme/app", number: 7, url: URL, headRepo: "acme/app" }];

const greenPull = (patch: Partial<GitHubPull> = {}): GitHubPull => ({
  number: 7, url: URL, state: "OPEN", isDraft: false, title: "t", body: "", createdAt: new Date(T0).toISOString(), headRefName: "feat", headRefOid: SHA,
  baseRefName: "dev", isCrossRepository: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", mergeCommit: null, ...patch,
});
const ROLLUP = [{ __typename: "CheckRun", name: "ci", workflowName: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "", completedAt: "" }] as const;

type Fake = {
  pull: GitHubPull;
  pullError?: { readonly error: string; readonly status?: number };
  merge?: { readonly error: string; readonly status: number };
  issue: "OPEN" | "CLOSED";
  pulls: { readonly repo: string; readonly number: number; readonly checks: boolean }[];
  merges: [string, number, string][];
  closes: [string, number, string][];
};

/** A GitHubApi over `fake`: a successful merge flips the PR to MERGED, a close flips the issue to CLOSED. */
const fakeApi = (fake: Fake): GitHubApi => {
  const refused = (error: string, status?: number) => ({ ok: false as const, error, code: 1, ...(status !== undefined ? { status } : {}) });
  return fakeGitHubApi({
    pull: async (repo, number, opts) => {
      fake.pulls.push({ repo, number, checks: opts?.checks === true });
      if (fake.pullError) return refused(fake.pullError.error, fake.pullError.status);
      return { ok: true, value: { ...fake.pull, ...(opts?.checks ? { statusCheckRollup: ROLLUP } : {}) } };
    },
    pullsByHead: async () => refused("not used here"),
    createPull: async () => refused("not used here"),
    mergePull: async (repo, number, sha) => {
      fake.merges.push([repo, number, sha]);
      if (fake.merge) return refused(fake.merge.error, fake.merge.status);
      fake.pull = { ...fake.pull, state: "MERGED", mergeCommit: { oid: "m3rge5ha" } };
      return { ok: true, value: { merged: true, sha: "m3rge5ha", message: "Pull Request successfully merged" } };
    },
    issueState: async (): Promise<GitHubResult<{ readonly state: "OPEN" | "CLOSED" }>> => ({ ok: true, value: { state: fake.issue } }),
    closeIssue: async (repo, number, comment) => {
      fake.closes.push([repo, number, comment]);
      fake.issue = "CLOSED";
      return { ok: true, value: { state: "CLOSED" } };
    },
  });
};

const BASE = "b".repeat(40);
const approving: CiReview = {
  observeSnapshot: async (p) => ({
    snapshot: { repo: p.repo, prNumber: p.number, headSha: p.sha ?? SHA, baseRef: "dev", baseSha: BASE, mergeBaseSha: BASE, policyVersion: "t4-1", criteriaSha256: "c" },
    criteria: "", title: "", body: "", url: "",
  }),
  approval: async () => ({ approved: true, jobId: "rv-stub", receipt: { baseSha: BASE } as ReviewReceipt }),
  ensureJob: async () => ({ kind: "refused", why: "stub" }),
  recordBaseRace: async () => ({ raced: false, why: "stub" }),
};

let state: ReturnType<typeof withState>;
let world: World;
let fake: Fake;
let deps: FlowDeps;
let events: [string, string][];
let open: CiFollowUp[];
let ghArgv: string[][];
const emit = (id: string, line: string): void => { events.push([id, line]); };
const lines = (kind: string): string[] => [...new Map(events.filter(([, l]) => l.startsWith(kind))).values()];
const follow = (): CiFollowUp => {
  const ci = new CiFollowUp(deps, approving, { launch: async () => ({ ok: false, detail: "no launch in this test" }) });
  open.push(ci);
  return ci;
};

beforeEach(async () => {
  state = withState();
  new SqliteStore(join(state.dir, SQLITE_FILE), { create: true }).close();
  world = newWorld();
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "omo", agent_status: "idle" }];
  fake = { pull: greenPull(), issue: "OPEN", pulls: [], merges: [], closes: [] };
  ghArgv = [];
  const base = fakeRunner(world);
  // The injected API owns every gh call. CI follow-up must not bypass it.
  const run: Runner = async (argv, opts) => {
    if (argv[0] === "gh") ghArgv.push([...argv]);
    return base(argv, opts);
  };
  deps = { ...depsFor(world, fakeClock(T0), state.dir, {}), run, github: fakeApi(fake) };
  await deps.registry.update(lane.key, () => claimedLane);
  events = [];
  open = [];
});
afterEach(() => {
  for (const ci of open) ci.close();
  state.done();
  expect(ghArgv).toEqual([]);
});

test("a merge GitHub refuses for a bad sign-in tells the lead the fix and keeps the claim", async () => {
  fake.merge = { status: 401, error: "Bad credentials" };
  await follow().tick([pull()], emit, [], new Set(["acme/app#7"]));
  expect(fake.merges).toHaveLength(1);
  expect(lines("HOST_GITHUB")).toEqual([expect.stringContaining("gh auth login")]);
  expect(lines("CI_MERGED")).toEqual([]);
  expect((await deps.registry.read(lane.key))?.claim).toEqual(claimedLane.claim);
});

test("a claimed PR held back by a signed-out gh merges after the sign-in, with no new GitHub event", async () => {
  fake.pullError = { error: "gh is not ready: run gh auth login --hostname github.com" };
  const ci = follow();
  await ci.tick([pull()], emit, [], new Set(["acme/app#7"]));
  await ci.tick([pull()], emit, [], new Set());
  expect(fake.merges).toEqual([]);
  expect(lines("HOST_GITHUB")).toEqual([expect.stringContaining("gh auth login")]);
  fake.pullError = undefined;
  await ci.tick([pull()], emit, [], new Set());
  expect(fake.merges).toEqual([["acme/app", 7, SHA]]);
  expect(lines("CI_MERGED")).toHaveLength(1);
});

test("a claimed green PR is merged at the claimed head SHA, read back as CI_MERGED, and never merged twice", async () => {
  const ci = follow();
  await ci.tick([pull()], emit);
  expect(fake.merges).toEqual([["acme/app", 7, SHA]]);
  expect(lines("CI_MERGED")).toEqual([`CI_MERGED acme/app#7 into dev lane=demo-lane head=abcdef1 merge=m3rge5ha ${URL}`]);
  // The gate's read asks for the head's checks; the merge read-back does not.
  expect(fake.pulls[0]).toEqual({ repo: "acme/app", number: 7, checks: true });
  expect(fake.pulls.at(-1)?.checks).toBe(false);
  fake.pull = greenPull();
  await ci.tick([pull()], emit);
  await follow().tick([pull()], emit);
  expect(fake.merges).toHaveLength(1);
});

test("a 409 (the head moved) is reported at once as OPERATION_FAILED and never retried, in this process or after a restart", async () => {
  fake.merge = { error: "Head branch was modified. Review and try the merge again.", status: 409 };
  await follow().tick([pull()], emit);
  expect(fake.merges).toEqual([["acme/app", 7, SHA]]);
  expect(lines("OPERATION_FAILED")).toEqual([
    expect.stringMatching(/^OPERATION_FAILED demo-lane\/merge\/acme\/app#7@abcdef1\S* merge refused: the head moved past the claimed abcdef1; not retried: .*HTTP 409 Head branch was modified/),
  ]);
  expect(lines("CI_MERGED")).toEqual([]);
  await open[0]?.tick([pull()], emit);
  await follow().tick([pull()], emit);
  expect(fake.merges).toHaveLength(1);
  expect(new Set(events.filter(([, l]) => l.startsWith("OPERATION_FAILED")).map(([id]) => id)).size).toBe(1);
});

test("a 405 refusal is retried on later polls, OPERATION_FAILED after MERGE_ATTEMPTS", async () => {
  fake.merge = { error: "Pull Request is not mergeable", status: 405 };
  const ci = follow();
  for (let i = 0; i < MERGE_ATTEMPTS + 1; i++) await ci.tick([pull()], emit);
  expect(fake.merges).toHaveLength(MERGE_ATTEMPTS);
  expect(lines("OPERATION_FAILED")).toEqual([expect.stringMatching(/merge refused 3 times: .*HTTP 405 Pull Request is not mergeable; merge .* by hand or fix it$/)]);
});

test("a merge pause blocks the App merge after the gate ran, and a later poll merges once it is lifted", async () => {
  writeFileSync(mergePausePath(state.dir), JSON.stringify({ reason: "release freeze", since: new Date(T0).toISOString(), who: "owner" }));
  const ci = follow();
  await ci.tick([pull()], emit);
  expect(fake.merges).toEqual([]);
  expect(lines("MERGE_PAUSED")).toHaveLength(1);
  rmSync(mergePausePath(state.dir));
  await ci.tick([pull()], emit);
  expect(fake.merges).toEqual([["acme/app", 7, SHA]]);
});

test("a bound issue is closed through closeIssue with the merge comment once its PR is merged into dev, and only once", async () => {
  await deps.registry.update(lane.key, () => ({ ...claimedLane, ghIssue: "acme/app#5" }));
  const ci = follow();
  await ci.tick([pull({ checks: "pending" })], emit);
  fake.pull = greenPull({ state: "MERGED", mergeCommit: { oid: "m3rge5ha" } });
  await ci.tick([], emit, merged);
  await ci.tick([], emit, merged);
  await follow().tick([], emit, merged);
  expect(fake.closes).toEqual([["acme/app", 5, `Closed by dori: acme/app#7 (lane demo-lane) is merged into dev as m3rge5ha. ${URL}`]]);
  expect(lines("CI_ISSUE_CLOSED")).toEqual([`CI_ISSUE_CLOSED acme/app#5 lane=demo-lane after acme/app#7 merged into dev merge=m3rge5ha ${URL}`]);
});

test("an issue someone already closed is verified through issueState without a closeIssue call or a comment", async () => {
  await deps.registry.update(lane.key, () => ({ ...claimedLane, ghIssue: "acme/app#5" }));
  const ci = follow();
  await ci.tick([pull({ checks: "pending" })], emit);
  fake.pull = greenPull({ state: "MERGED", mergeCommit: { oid: "m3rge5ha" } });
  fake.issue = "CLOSED";
  await ci.tick([], emit, merged);
  expect(fake.closes).toEqual([]);
  expect(lines("CI_ISSUE_CLOSED")).toEqual([]);
  expect(ci.ops.get("demo-lane/close-issue/acme/app#5@acme/app#7")?.state).toBe("verified");
});

test("a PR the App cannot read is a follow-up failure whose CI_FOLLOW_STUCK names GitHub's status, not gh", async () => {
  fake.pullError = { error: "Bad Gateway", status: 502 };
  const ci = follow();
  const original = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < CI_FOLLOW_STUCK_POLLS; i++) await ci.tick([pull()], emit);
  } finally { console.error = original; }
  expect(lines("CI_FOLLOW_STUCK")).toEqual([
    expect.stringMatching(/follow-up failed 3 polls in a row: GitHub pull read acme\/app#7 HTTP 502: Bad Gateway; .*\(GitHub access failed, the state store\)/),
  ]);
  expect(fake.merges).toEqual([]);
});
