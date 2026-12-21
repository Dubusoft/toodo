import { expect, test } from "bun:test";

import { latestChecks } from "../src/check-rollup.ts";
import { makeGitHubApi } from "../src/github-api.ts";
import type { GitHubTokenPurpose, GitHubTokenResult, GitHubTokens } from "../src/github-types.ts";

const REPO = "Dubusoft/toodo";
const SHA = "a".repeat(40);
const API = "https://api.github.com/repos/Dubusoft/toodo";

type Sent = {
  readonly method: string; readonly url: string; readonly headers: Record<string, string>;
  readonly body: unknown; readonly redirect?: string; readonly signal?: AbortSignal | null;
};

/** A fetch that records every request and answers it with `answer`. */
const fakeFetch = (answer: (req: Sent, index: number) => Response | Promise<Response>) => {
  const sent: Sent[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const req: Sent = {
      method: init?.method ?? "GET", url: String(input), headers: { ...init?.headers as Record<string, string> },
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined, redirect: init?.redirect, signal: init?.signal,
    };
    sent.push(req);
    return answer(req, sent.length - 1);
  };
  return { sent, fetch: fetch as unknown as typeof globalThis.fetch };
};

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers });

/** A token provider that mints `tok-1`, `tok-2`, ... and records what it was asked for. */
const tokenSource = (refuse = false) => {
  const asked: { repo: string; purpose: GitHubTokenPurpose }[] = [];
  const tokens: GitHubTokens = async (repo, purpose): Promise<GitHubTokenResult> => {
    asked.push({ repo, purpose });
    if (refuse) return { ok: false, error: "not-installed", detail: "no installation" };
    return { ok: true, token: `tok-${asked.length}`, expiresAt: 0, installationId: 7, repo, purpose, botLogin: "toodo[bot]" };
  };
  return { asked, tokens };
};

const restPull = (patch: Record<string, unknown> = {}) => ({
  number: 12, html_url: "https://github.com/Dubusoft/toodo/pull/12", state: "open", draft: false, title: "Add it", body: "Body",
  created_at: "2026-12-01T00:00:00Z", merged: false, mergeable: true, mergeable_state: "clean", merge_commit_sha: "b".repeat(40),
  head: { ref: "autopilot/1", sha: SHA, repo: { full_name: "Dubusoft/toodo" } },
  base: { ref: "dev", repo: { full_name: "Dubusoft/toodo" } },
  ...patch,
});

const api = (answer: Parameters<typeof fakeFetch>[0], refuse = false) => {
  const f = fakeFetch(answer);
  const t = tokenSource(refuse);
  return { ...f, ...t, gh: makeGitHubApi({ tokens: t.tokens, fetch: f.fetch, timeoutMs: 5_000 }) };
};

test("pull sends an observe-token GET to api.github.com with GitHub's headers and maps the PR to gh's shape", async () => {
  const { gh, sent, asked } = api(() => json(restPull()));
  const r = await gh.pull(REPO, 12);
  expect(asked).toEqual([{ repo: REPO, purpose: "observe" }]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.method).toBe("GET");
  expect(sent[0]!.url).toBe(`${API}/pulls/12`);
  expect(sent[0]!.headers).toEqual({
    Authorization: "Bearer tok-1", Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Toodo-Dori",
  });
  expect(sent[0]!.redirect).toBe("error");
  expect(sent[0]!.signal).toBeInstanceOf(AbortSignal);
  expect(r).toEqual({
    ok: true,
    value: {
      number: 12, url: "https://github.com/Dubusoft/toodo/pull/12", state: "OPEN", isDraft: false, title: "Add it", body: "Body",
      createdAt: "2026-12-01T00:00:00Z", headRefName: "autopilot/1", headRefOid: SHA, baseRefName: "dev", isCrossRepository: false,
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", mergeCommit: null,
    },
  });
});

test("pull maps merged, closed, fork, mergeable and mergeable_state the way gh reported them", async () => {
  const read = async (patch: Record<string, unknown>) => {
    const r = await api(() => json(restPull(patch))).gh.pull(REPO, 12);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  };
  const merged = await read({ state: "closed", merged: true });
  expect([merged.state, merged.mergeCommit]).toEqual(["MERGED", { oid: "b".repeat(40) }]);
  const closed = await read({ state: "closed", merged: false });
  expect([closed.state, closed.mergeCommit]).toEqual(["CLOSED", null]);
  expect((await read({ head: { ref: "x", sha: SHA, repo: null } })).isCrossRepository).toBe(true);
  expect((await read({ head: { ref: "x", sha: SHA, repo: { full_name: "someone/toodo" } } })).isCrossRepository).toBe(true);
  expect((await read({ head: { ref: "x", sha: SHA, repo: { full_name: "dubusoft/TOODO" } } })).isCrossRepository).toBe(false);
  expect((await read({ mergeable: false })).mergeable).toBe("CONFLICTING");
  expect((await read({ mergeable: null })).mergeable).toBe("UNKNOWN");
  expect((await read({ mergeable_state: "dirty" })).mergeStateStatus).toBe("DIRTY");
  expect((await read({ mergeable_state: undefined })).mergeStateStatus).toBe("UNKNOWN");
  expect((await read({ draft: true, body: null })).isDraft).toBe(true);
});

test("pull with checks follows check-run pages and adds statuses as rollup items check-rollup.ts reduces", async () => {
  const run = (name: string, conclusion: string | null, startedAt: string, status = "completed") =>
    ({ name, status, conclusion, started_at: startedAt, completed_at: conclusion ? startedAt : null });
  const page2 = `${API}/commits/${SHA}/check-runs?per_page=100&page=2`;
  const { gh, sent } = api((req) => {
    if (req.url === `${API}/pulls/12`) return json(restPull());
    if (req.url === `${API}/commits/${SHA}/check-runs?per_page=100`) {
      return json({ total_count: 3, check_runs: [run("build", "cancelled", "2026-12-01T01:00:00Z")] }, 200, { link: `<${page2}>; rel="next", <${page2}>; rel="last"` });
    }
    if (req.url === page2) return json({ total_count: 3, check_runs: [run("build", "success", "2026-12-01T02:00:00Z"), run("lint", null, "2026-12-01T02:00:00Z", "in_progress")] });
    if (req.url === `${API}/commits/${SHA}/status?per_page=100`) return json({ state: "pending", statuses: [{ context: "deploy", state: "pending" }] });
    return json({ message: "Not Found" }, 404);
  });
  const r = await gh.pull(REPO, 12, { checks: true });
  if (!r.ok) throw new Error(r.error);
  expect(sent.map((s) => s.headers.Authorization)).toEqual(["Bearer tok-1", "Bearer tok-1", "Bearer tok-1", "Bearer tok-1"]);
  const rollup = r.value.statusCheckRollup!;
  expect(rollup).toEqual([
    { __typename: "CheckRun", name: "build", workflowName: "", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-12-01T01:00:00Z", completedAt: "2026-12-01T01:00:00Z" },
    { __typename: "CheckRun", name: "build", workflowName: "", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-01T02:00:00Z", completedAt: "2026-12-01T02:00:00Z" },
    { __typename: "CheckRun", name: "lint", workflowName: "", status: "IN_PROGRESS", conclusion: "", startedAt: "2026-12-01T02:00:00Z", completedAt: "" },
    { __typename: "StatusContext", context: "deploy", state: "PENDING" },
  ]);
  expect(latestChecks(rollup)).toEqual([rollup[1]!, rollup[2]!, rollup[3]!]);
});

test("check-run paging stops at 20 pages and refuses a next link off api.github.com", async () => {
  const endless = api((req) => req.url.endsWith("/pulls/12")
    ? json(restPull())
    : json({ check_runs: [] }, 200, { link: `<${API}/commits/${SHA}/check-runs?page=n>; rel="next"` }));
  const r = await endless.gh.pull(REPO, 12, { checks: true });
  expect(r).toMatchObject({ ok: false, code: 0 });
  expect(endless.sent.filter((s) => s.url.includes("/check-runs"))).toHaveLength(20);

  const elsewhere = api((req) => req.url.endsWith("/pulls/12")
    ? json(restPull())
    : json({ check_runs: [] }, 200, { link: `<https://evil.example/check-runs?page=2>; rel="next"` }));
  expect(await elsewhere.gh.pull(REPO, 12, { checks: true })).toMatchObject({ ok: false, code: 0 });
  expect(elsewhere.sent.some((s) => s.url.startsWith("https://evil.example"))).toBe(false);
});

test("pullsByHead asks for owner:branch newest first and keeps only same-repo PRs from that branch", async () => {
  const fork = restPull({ number: 3, head: { ref: "autopilot/1", sha: SHA, repo: { full_name: "other/toodo" } } });
  const otherRef = restPull({ number: 4, head: { ref: "autopilot/10", sha: SHA, repo: { full_name: "Dubusoft/toodo" } } });
  const mergedItem = restPull({ number: 5, state: "closed", merged: undefined, merged_at: "2026-12-02T00:00:00Z" });
  const { gh, sent, asked } = api(() => json([restPull(), fork, otherRef, mergedItem]));
  const r = await gh.pullsByHead(REPO, "autopilot/1", "all");
  expect(asked).toEqual([{ repo: REPO, purpose: "observe" }]);
  const url = new URL(sent[0]!.url);
  expect(url.pathname).toBe("/repos/Dubusoft/toodo/pulls");
  expect(Object.fromEntries(url.searchParams)).toEqual({ state: "all", head: "Dubusoft:autopilot/1", sort: "created", direction: "desc", per_page: "100" });
  if (!r.ok) throw new Error(r.error);
  expect(r.value.map((p) => [p.number, p.state])).toEqual([[12, "OPEN"], [5, "MERGED"]]);
});

test("createPull POSTs the request with a pr-create token and returns the new PR", async () => {
  const { gh, sent, asked } = api(() => json(restPull(), 201));
  const r = await gh.createPull(REPO, { head: "autopilot/1", base: "dev", title: "Add it", body: "Body" });
  expect(asked).toEqual([{ repo: REPO, purpose: "pr-create" }]);
  expect(sent[0]).toMatchObject({ method: "POST", url: `${API}/pulls`, body: { title: "Add it", head: "autopilot/1", base: "dev", body: "Body" } });
  expect(sent[0]!.headers["Content-Type"]).toBe("application/json");
  expect(r).toMatchObject({ ok: true, value: { number: 12, headRefName: "autopilot/1" } });
});

test("mergePull PUTs a merge pinned to the head sha with a merge token", async () => {
  const { gh, sent, asked } = api(() => json({ merged: true, sha: "c".repeat(40), message: "Pull Request successfully merged" }));
  const r = await gh.mergePull(REPO, 12, SHA);
  expect(asked).toEqual([{ repo: REPO, purpose: "merge" }]);
  expect(sent[0]).toMatchObject({ method: "PUT", url: `${API}/pulls/12/merge`, body: { merge_method: "merge", sha: SHA } });
  expect(r).toEqual({ ok: true, value: { merged: true, sha: "c".repeat(40), message: "Pull Request successfully merged" } });
});

test("a refused merge answers with GitHub's status and its message on one line of at most 160 characters", async () => {
  const moved = await api(() => json({ message: "Head branch was modified. Review and try the merge again." }, 409)).gh.mergePull(REPO, 12, SHA);
  expect(moved).toEqual({ ok: false, code: 1, status: 409, error: "Head branch was modified. Review and try the merge again. (HTTP 409)" });
  const long = await api(() => json({ message: `Base branch\nwas ${"x".repeat(300)}` }, 405)).gh.mergePull(REPO, 12, SHA);
  if (long.ok) throw new Error("merged");
  expect(long.status).toBe(405);
  expect(long.error).not.toContain("\n");
  expect(long.error.replace(" (HTTP 405)", "").length).toBeLessThanOrEqual(160);
});

test("a read refused with 401 asks for a token once more and retries once", async () => {
  const healed = api((_, i) => i === 0 ? json({ message: "Bad credentials" }, 401) : json(restPull()));
  expect(await healed.gh.pull(REPO, 12)).toMatchObject({ ok: true });
  expect(healed.asked).toHaveLength(2);
  expect(healed.sent.map((s) => s.headers.Authorization)).toEqual(["Bearer tok-1", "Bearer tok-2"]);

  const stuck = api(() => json({ message: "Bad credentials" }, 401));
  expect(await stuck.gh.issueState(REPO, 3)).toMatchObject({ ok: false, code: 1, status: 401 });
  expect(stuck.sent).toHaveLength(2);
  expect(stuck.asked).toHaveLength(2);
});

test("a write refused with 401 is never sent again", async () => {
  const merge = api(() => json({ message: "Bad credentials" }, 401));
  expect(await merge.gh.mergePull(REPO, 12, SHA)).toMatchObject({ ok: false, status: 401 });
  expect([merge.sent.length, merge.asked.length]).toEqual([1, 1]);
  const create = api(() => json({ message: "Bad credentials" }, 401));
  expect(await create.gh.createPull(REPO, { head: "a", base: "dev", title: "t", body: "" })).toMatchObject({ ok: false, status: 401 });
  expect([create.sent.length, create.asked.length]).toEqual([1, 1]);
});

test("issueState reads the issue with an observe token", async () => {
  const { gh, sent, asked } = api(() => json({ number: 3, state: "closed" }));
  expect(await gh.issueState(REPO, 3)).toEqual({ ok: true, value: { state: "CLOSED" } });
  expect(asked).toEqual([{ repo: REPO, purpose: "observe" }]);
  expect(sent[0]).toMatchObject({ method: "GET", url: `${API}/issues/3` });
});

test("closeIssue comments and then closes an open issue under one issue-close token", async () => {
  const { gh, sent, asked } = api((req) => req.method === "PATCH" ? json({ state: "closed" }) : req.method === "POST" ? json({ id: 1 }, 201) : json({ state: "open" }));
  expect(await gh.closeIssue(REPO, 3, "Shipped in #12")).toEqual({ ok: true, value: { state: "CLOSED" } });
  expect(asked).toEqual([{ repo: REPO, purpose: "issue-close" }]);
  expect(sent.map((s) => [s.method, s.url, s.body])).toEqual([
    ["GET", `${API}/issues/3`, undefined],
    ["POST", `${API}/issues/3/comments`, { body: "Shipped in #12" }],
    ["PATCH", `${API}/issues/3`, { state: "closed", state_reason: "completed" }],
  ]);
});

test("closeIssue leaves an issue that is already closed alone", async () => {
  const { gh, sent } = api(() => json({ state: "closed" }));
  expect(await gh.closeIssue(REPO, 3, "Shipped")).toEqual({ ok: true, value: { state: "CLOSED" } });
  expect(sent.map((s) => s.method)).toEqual(["GET"]);
});

test("a timeout answers with code 124 and a transport failure with code 1, neither carrying the token", async () => {
  const timedOut = await api(() => { throw new DOMException("The operation timed out.", "TimeoutError"); }).gh.pull(REPO, 12);
  expect(timedOut).toMatchObject({ ok: false, code: 124 });
  const broken = await api(() => { throw new Error("socket closed while sending Bearer tok-1"); }).gh.pull(REPO, 12);
  if (broken.ok) throw new Error("answered");
  expect(broken.code).toBe(1);
  expect(broken.error).not.toContain("tok-1");
});

test("an answer that is not JSON, or JSON of the wrong shape, answers with code 0", async () => {
  expect(await api(() => new Response("<html>proxy</html>", { status: 200 })).gh.pull(REPO, 12)).toMatchObject({ ok: false, code: 0 });
  expect(await api(() => json({ number: 12 })).gh.pull(REPO, 12)).toMatchObject({ ok: false, code: 0 });
  expect(await api(() => json({ merged: "yes" })).gh.mergePull(REPO, 12, SHA)).toMatchObject({ ok: false, code: 0 });
});

test("no token means no request and a code 1 answer naming the provider's error", async () => {
  const { gh, sent } = api(() => json(restPull()), true);
  expect(await gh.pull(REPO, 12)).toEqual({ ok: false, code: 1, error: "github token unavailable: not-installed" });
  expect(sent).toHaveLength(0);
});

test("a malformed repository, number, sha or branch is refused before any token or request", async () => {
  const { gh, sent, asked } = api(() => json(restPull()));
  const answers = await Promise.all([
    gh.pull("Dubusoft/toodo/../x", 12), gh.pull("../toodo", 12), gh.pull("toodo", 12), gh.pull(REPO, 0), gh.pull(REPO, 1.5),
    gh.mergePull(REPO, 12, "abc"), gh.pullsByHead(REPO, "a b", "open"), gh.createPull(REPO, { head: "x", base: "", title: "t", body: "" }),
  ]);
  for (const r of answers) expect(r).toMatchObject({ ok: false, code: 1 });
  expect([sent.length, asked.length]).toEqual([0, 0]);
});
