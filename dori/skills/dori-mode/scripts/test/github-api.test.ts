import { expect, test } from "bun:test";

import { latestChecks } from "../src/check-rollup.ts";
import { makeGitHubApi } from "../src/github-api.ts";
import type { Ran, Runner, RunOptions } from "../src/run.ts";
import { GH_ENV } from "../src/runtime/gh.ts";

const REPO = "Dubusoft/toodo";
const SHA = "a".repeat(40);
const API = "https://api.github.com/repos/Dubusoft/toodo";

type Sent = {
  readonly method: string; readonly url: string; readonly headers: Record<string, string>; readonly body: unknown;
  readonly argv: readonly string[]; readonly opts: RunOptions | undefined;
};

/** The request a `gh api` argv makes: its endpoint as an api.github.com URL and its `-H` flags as headers. */
const requestOf = (argv: readonly string[], opts?: RunOptions): Sent => {
  expect(argv.slice(0, 6)).toEqual(["gh", "api", "--hostname", "github.com", "--include", "--method"]);
  const headers: Record<string, string> = {};
  let at = 7;
  for (; argv[at] === "-H"; at += 2) {
    const [name, ...value] = argv[at + 1]!.split(": ");
    headers[name!] = value.join(": ");
  }
  expect(argv.slice(at + 1)).toEqual(opts?.stdin === undefined ? [] : ["--input", "-"]);
  return {
    method: argv[6]!, url: `https://api.github.com/${argv[at]}`, headers, argv, opts,
    body: opts?.stdin === undefined ? undefined : JSON.parse(opts.stdin),
  };
};

/** A runner that records every gh call and answers it with `answer`. */
const fakeRun = (answer: (req: Sent, index: number) => Ran) => {
  const sent: Sent[] = [];
  const run: Runner = async (argv, opts) => {
    const req = requestOf(argv, opts);
    sent.push(req);
    return answer(req, sent.length - 1);
  };
  return { sent, run };
};

/**
 * What `gh api --include` prints for an answer: an LF after the status line, CRLF after the headers, and exit 1 on a
 * 304 and on refusals.
 */
const reply = (body: string, status = 200, headers: Record<string, string> = {}): Ran => ({
  code: status < 300 ? 0 : 1, err: status < 300 ? "" : `gh: HTTP ${status}`,
  out: `HTTP/2.0 ${status} Status\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${body}`,
});
const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Ran =>
  reply(JSON.stringify(value), status, { "Content-Type": "application/json; charset=utf-8", ...headers });

const restPull = (patch: Record<string, unknown> = {}) => ({
  number: 12, html_url: "https://github.com/Dubusoft/toodo/pull/12", state: "open", draft: false, title: "Add it", body: "Body",
  created_at: "2026-12-01T00:00:00Z", merged: false, mergeable: true, mergeable_state: "clean", merge_commit_sha: "b".repeat(40),
  head: { ref: "autopilot/1", sha: SHA, repo: { full_name: "Dubusoft/toodo" } },
  base: { ref: "dev", repo: { full_name: "Dubusoft/toodo" } },
  ...patch,
});

const api = (answer: Parameters<typeof fakeRun>[0]) => {
  const f = fakeRun(answer);
  return { ...f, gh: makeGitHubApi({ run: f.run, timeoutMs: 5_000 }) };
};

test("pull runs one gh api GET with GitHub's headers and maps the PR to gh's shape", async () => {
  const { gh, sent } = api(() => json(restPull()));
  const r = await gh.pull(REPO, 12);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.argv).toEqual([
    "gh", "api", "--hostname", "github.com", "--include", "--method", "GET", "-H", "Accept: application/vnd.github+json",
    "-H", "X-GitHub-Api-Version: 2022-11-28", "repos/Dubusoft/toodo/pulls/12",
  ]);
  expect(sent[0]!.opts).toEqual({ timeoutMs: 5_000, raw: true, env: GH_ENV });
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
  expect(sent).toHaveLength(4);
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
  const { gh, sent } = api(() => json([restPull(), fork, otherRef, mergedItem]));
  const r = await gh.pullsByHead(REPO, "autopilot/1", "all");
  const url = new URL(sent[0]!.url);
  expect(url.pathname).toBe("/repos/Dubusoft/toodo/pulls");
  expect(Object.fromEntries(url.searchParams)).toEqual({ state: "all", head: "Dubusoft:autopilot/1", sort: "created", direction: "desc", per_page: "100" });
  if (!r.ok) throw new Error(r.error);
  expect(r.value.map((p) => [p.number, p.state])).toEqual([[12, "OPEN"], [5, "MERGED"]]);
});

test("mergePull PUTs a merge pinned to the head sha", async () => {
  const { gh, sent } = api(() => json({ merged: true, sha: "c".repeat(40), message: "Pull Request successfully merged" }));
  const r = await gh.mergePull(REPO, 12, SHA);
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

test("a refusal carries the details of GitHub's errors array after its message", async () => {
  const refs = { message: "Validation Failed", errors: [{ resource: "Ref", code: "custom", message: "not all refs are readable" }] };
  expect(await api(() => json(refs, 422)).gh.mergePull(REPO, 12, SHA)).toEqual({
    ok: false, code: 1, status: 422, error: "Validation Failed: not all refs are readable (HTTP 422)",
  });
  const field = await api(() => json({ message: "Validation Failed", errors: [{ code: "missing_field", field: "title" }] }, 422))
    .gh.mergePull(REPO, 12, SHA);
  if (field.ok) throw new Error("merged");
  expect(field.error).toBe("Validation Failed: missing_field (title) (HTTP 422)");
  const plain = await api(() => json({ message: "Validation Failed", errors: ["first problem", { resource: "Ref" }, "second problem"] }, 422))
    .gh.mergePull(REPO, 12, SHA);
  if (plain.ok) throw new Error("merged");
  expect(plain.error).toBe("Validation Failed: first problem; second problem (HTTP 422)");
});

test("a read refused with 401 is sent once and names the sign-in fix", async () => {
  const { gh, sent } = api(() => json({ message: "Bad credentials" }, 401));
  const r = await gh.issueState(REPO, 3);
  if (r.ok) throw new Error("answered");
  expect([r.code, r.status]).toEqual([1, 401]);
  expect(r.error).toStartWith("Bad credentials (HTTP 401): ");
  expect(r.error).toContain("gh auth login --hostname github.com");
  expect(sent).toHaveLength(1);
});

test("a write refused with 401 is never sent again", async () => {
  const merge = api(() => json({ message: "Bad credentials" }, 401));
  expect(await merge.gh.mergePull(REPO, 12, SHA)).toMatchObject({ ok: false, status: 401 });
  expect(merge.sent).toHaveLength(1);
});

test("issueState reads the issue", async () => {
  const { gh, sent } = api(() => json({ number: 3, state: "closed" }));
  expect(await gh.issueState(REPO, 3)).toEqual({ ok: true, value: { state: "CLOSED" } });
  expect(sent[0]).toMatchObject({ method: "GET", url: `${API}/issues/3` });
});

test("closeIssue comments and then closes an open issue", async () => {
  const { gh, sent } = api((req) => req.method === "PATCH" ? json({ state: "closed" }) : req.method === "POST" ? json({ id: 1 }, 201) : json({ state: "open" }));
  expect(await gh.closeIssue(REPO, 3, "Shipped in #12")).toEqual({ ok: true, value: { state: "CLOSED" } });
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

test("a timeout answers with code 124 and a gh that got no answer with code 1 and its stderr on one line", async () => {
  const timedOut = await api(() => ({ code: 124, out: "", err: "timed out after 5000 ms: gh api", timedOut: true })).gh.pull(REPO, 12);
  expect(timedOut).toEqual({ ok: false, code: 124, error: "github GET /repos/Dubusoft/toodo/pulls/12 timed out after 5000 ms" });
  const broken = await api(() => ({ code: 1, out: "", err: "error connecting to api.github.com\ncheck your internet connection" })).gh.pull(REPO, 12);
  expect(broken).toEqual({
    ok: false, code: 1,
    error: "github GET /repos/Dubusoft/toodo/pulls/12 failed: error connecting to api.github.com check your internet connection",
  });
});

test("a gh that is missing or not signed in answers with code 1 and how to get it ready", async () => {
  const missing = "gh is not ready: install gh from https://cli.github.com, then run gh auth login";
  expect(await api(() => ({ code: 127, out: "", err: "Executable not found in $PATH" })).gh.pull(REPO, 12)).toEqual({ ok: false, code: 1, error: missing });
  expect(await api(() => { throw new Error("spawn gh ENOENT"); }).gh.pull(REPO, 12)).toEqual({ ok: false, code: 1, error: missing });
  const { gh, sent } = api(() => ({ code: 4, out: "", err: "To get started with GitHub CLI, please run:  gh auth login" }));
  const signedOut = await gh.mergePull(REPO, 12, SHA);
  if (signedOut.ok) throw new Error("merged");
  expect(signedOut.error).toStartWith("gh is not ready: ");
  expect(signedOut.error).toContain("gh auth login --hostname github.com");
  expect(sent).toHaveLength(1);
});

test("an answer that is not JSON, or JSON of the wrong shape, answers with code 0", async () => {
  expect(await api(() => reply("<html>proxy</html>")).gh.pull(REPO, 12)).toMatchObject({ ok: false, code: 0 });
  expect(await api(() => json({ number: 12 })).gh.pull(REPO, 12)).toMatchObject({ ok: false, code: 0 });
  expect(await api(() => json({ merged: "yes" })).gh.mergePull(REPO, 12, SHA)).toMatchObject({ ok: false, code: 0 });
});

test("pullsByHead adds base and page size when asked", async () => {
  const { gh, sent } = api(() => json([]));
  expect(await gh.pullsByHead(REPO, "autopilot/1", "open", { base: "dev", perPage: 5 })).toEqual({ ok: true, value: [] });
  expect(Object.fromEntries(new URL(sent[0]!.url).searchParams)).toEqual({
    state: "open", head: "Dubusoft:autopilot/1", base: "dev", sort: "created", direction: "desc", per_page: "5",
  });
});

test("conditionalGet answers the body, ETag and a relative next path, and 304 when the ETag still matches", async () => {
  const { gh, sent } = api((_, i) => i === 0
    ? json([{ id: 1 }], 200, { Etag: 'W/"e1"', Link: `<${API}/pulls?state=all&page=2>; rel="next"` })
    : reply("", 304));
  const first = await gh.conditionalGet(REPO, "repos/dubusoft/TOODO/pulls?state=all");
  expect(first).toEqual({ ok: true, value: { status: 200, body: [{ id: 1 }], etag: 'W/"e1"', next: "repos/Dubusoft/toodo/pulls?state=all&page=2" } });
  expect(sent[0]!.url).toBe("https://api.github.com/repos/dubusoft/TOODO/pulls?state=all");
  expect(sent[0]!.headers["If-None-Match"]).toBeUndefined();
  expect(await gh.conditionalGet(REPO, "repos/Dubusoft/toodo/pulls?state=all", 'W/"e1"')).toEqual({ ok: true, value: { status: 304 } });
  expect(sent[1]!.headers["If-None-Match"]).toBe('W/"e1"');
});

test("characters gh would fill in from the current repository are percent-encoded in the endpoint", async () => {
  const { gh, sent } = api(() => json([]));
  await gh.conditionalGet(REPO, "repos/Dubusoft/toodo/pulls?head=Dubusoft:branch&x={owner}");
  expect(sent[0]!.argv.at(-1)).toBe("repos/Dubusoft/toodo/pulls?head=Dubusoft%3Abranch&x=%7Bowner%7D");
});

test("headers that end in LF alone read the same as CRLF ones", async () => {
  const { gh } = api(() => ({ code: 0, err: "", out: 'HTTP/1.1 200 OK\nETAG: "e1"\n\n[]' }));
  expect(await gh.conditionalGet(REPO, "repos/Dubusoft/toodo/pulls")).toEqual({ ok: true, value: { status: 200, body: [], etag: '"e1"' } });
});

test("conditionalGet refuses a path outside the repository and a next link off api.github.com", async () => {
  const { gh, sent } = api(() => json([]));
  const outside = await Promise.all([
    "/repos/Dubusoft/toodo/pulls", "repos/Dubusoft/toodo-x/pulls", "repos/Dubusoft/toodo/../other/pulls",
    "repos/Dubusoft/toodo/%2e%2e/other", "user/repos", "repos/Dubusoft/toodo/pulls #x",
  ].map((path) => gh.conditionalGet(REPO, path)));
  for (const r of outside) expect(r).toMatchObject({ ok: false, code: 1 });
  expect(sent).toHaveLength(0);
  expect(await gh.conditionalGet(REPO, "repos/Dubusoft/toodo")).toMatchObject({ ok: true, value: { status: 200 } });

  const elsewhere = api(() => json([], 200, { link: `<https://evil.example/repos/Dubusoft/toodo/pulls?page=2>; rel="next"` }));
  expect(await elsewhere.gh.conditionalGet(REPO, "repos/Dubusoft/toodo/pulls")).toMatchObject({ ok: false, code: 0 });
});

test("branchSha, mergeBase, commitParent and defaultBranch read one sha or name", async () => {
  const { gh, sent } = api((req) => {
    if (req.url === `${API}/branches/autopilot/1`) return json({ name: "autopilot/1", commit: { sha: SHA } });
    if (req.url === `${API}/compare/dev...autopilot/1`) return json({ merge_base_commit: { sha: "b".repeat(40) } });
    if (req.url === `${API}/commits/${SHA}`) return json({ sha: SHA, parents: [{ sha: "c".repeat(40) }, { sha: "d".repeat(40) }] });
    if (req.url === API) return json({ default_branch: "main" });
    return json({ message: "Not Found" }, 404);
  });
  expect(await gh.branchSha(REPO, "autopilot/1")).toEqual({ ok: true, value: SHA });
  expect(await gh.mergeBase(REPO, "dev", "autopilot/1")).toEqual({ ok: true, value: "b".repeat(40) });
  expect(await gh.commitParent(REPO, SHA)).toEqual({ ok: true, value: "c".repeat(40) });
  expect(await gh.defaultBranch(REPO)).toEqual({ ok: true, value: "main" });
  expect(await gh.branchSha(REPO, "gone")).toMatchObject({ ok: false, code: 1, status: 404 });
  expect(sent.every((s) => s.method === "GET" && s.headers.Accept === "application/vnd.github+json")).toBe(true);
});

test("commitParent refuses a root commit and a malformed answer with code 0", async () => {
  expect(await api(() => json({ parents: [] })).gh.commitParent(REPO, SHA)).toMatchObject({ ok: false, code: 0 });
  expect(await api(() => json({ commit: {} })).gh.branchSha(REPO, "dev")).toMatchObject({ ok: false, code: 0 });
});

test("compareDiff and fileAt ask for raw media types and answer the text as sent", async () => {
  const diff = "\r\ndiff --git a/x b/x\n+1\r\n\n";
  const { gh, sent } = api((req) => req.url.includes("/compare/") ? reply(diff) : reply("not json {"));
  expect(await gh.compareDiff(REPO, "dev", SHA)).toEqual({ ok: true, value: diff });
  expect(sent[0]!.url).toBe(`${API}/compare/dev...${SHA}`);
  expect(sent[0]!.headers.Accept).toBe("application/vnd.github.diff");
  expect(await gh.fileAt(REPO, SHA, "docs/a b#c.md")).toEqual({ ok: true, value: "not json {" });
  expect(sent[1]!.url).toBe(`${API}/contents/docs/a%20b%23c.md?ref=${SHA}`);
  expect(sent[1]!.headers.Accept).toBe("application/vnd.github.raw");
});

test("a raw answer cut short after its 200 is a failure, not a shorter text", async () => {
  const { gh } = api(() => ({ ...reply("diff --git a/x"), code: 1, err: "unexpected EOF" }));
  expect(await gh.compareDiff(REPO, "dev", SHA)).toMatchObject({ ok: false, code: 1, error: expect.stringContaining("unexpected EOF") });
});

test("a raw read refused by GitHub answers its status and message", async () => {
  const r = await api(() => json({ message: "Not Found" }, 404)).gh.fileAt(REPO, SHA, "x.md");
  expect(r).toEqual({ ok: false, code: 1, status: 404, error: "Not Found (HTTP 404)" });
});

test("openPulls follows pages and keeps every open pull request, forks included", async () => {
  const fork = restPull({ number: 3, head: { ref: "patch", sha: SHA, repo: { full_name: "other/toodo" } } });
  const page2 = `${API}/pulls?state=open&per_page=100&page=2`;
  const { gh, sent } = api((req) => req.url === page2 ? json([fork]) : json([restPull()], 200, { link: `<${page2}>; rel="next"` }));
  const r = await gh.openPulls(REPO);
  expect(sent.map((s) => s.url)).toEqual([`${API}/pulls?state=open&per_page=100`, page2]);
  if (!r.ok) throw new Error(r.error);
  expect(r.value.map((p) => [p.number, p.isCrossRepository])).toEqual([[12, false], [3, true]]);
});

test("hasActiveWorkflow and branchExists read repository facts", async () => {
  const facts = (workflows: unknown, refs: unknown) => api((req) => req.url.includes("/actions/workflows") ? json({ workflows }) : json(refs));
  const yes = facts([{ state: "disabled_manually" }, { state: "active" }], [{ ref: "refs/heads/feature/x-2" }, { ref: "refs/heads/feature/x" }]);
  expect(await yes.gh.hasActiveWorkflow(REPO)).toEqual({ ok: true, value: true });
  expect(await yes.gh.branchExists(REPO, "feature/x")).toEqual({ ok: true, value: true });
  expect(yes.sent.map((s) => s.url)).toEqual([`${API}/actions/workflows?per_page=100`, `${API}/git/matching-refs/heads/feature/x`]);
  const no = facts([{ state: "disabled_inactivity" }], [{ ref: "refs/heads/feature/x-2" }]);
  expect(await no.gh.hasActiveWorkflow(REPO)).toEqual({ ok: true, value: false });
  expect(await no.gh.branchExists(REPO, "feature/x")).toEqual({ ok: true, value: false });
  expect(await facts(null, {}).gh.branchExists(REPO, "x")).toMatchObject({ ok: false, code: 0 });
});

test("hasOutsideChecks finds another app's check run or a commit status on a recent PR, and ignores the PR itself and GitHub Actions", async () => {
  const sha = (n: number) => String(n).repeat(40);
  const item = (n: number) => ({ number: n, html_url: "u", state: "closed", head: { ref: "f", sha: sha(n) }, base: { ref: "dev" } });
  const outside = (runs: Record<number, string>, statuses: readonly number[] = []) => api((req) => {
    const n = [7, 6, 5].find((k) => req.url.includes(sha(k)));
    if (n === undefined) return json([7, 6, 5].map(item));
    return req.url.includes("/check-runs")
      ? json({ check_runs: runs[n] ? [{ app: { slug: runs[n] } }] : [] })
      : json({ statuses: statuses.includes(n) ? [{ context: "preview" }] : [] });
  }).gh.hasOutsideChecks(REPO, "dev", 7);
  expect(await outside({ 7: "scanner", 6: "github-actions" })).toEqual({ ok: true, value: false });
  expect(await outside({ 5: "scanner" })).toEqual({ ok: true, value: true });
  expect(await outside({}, [5])).toEqual({ ok: true, value: true });
  expect(await api(() => json({})).gh.hasOutsideChecks(REPO, "dev", 7)).toMatchObject({ ok: false, code: 0 });
});

test("the new reads refuse a malformed repository, ref, sha or path before gh runs", async () => {
  const { gh, sent } = api(() => json({}));
  const answers = await Promise.all([
    gh.branchSha(REPO, "a/../b"), gh.mergeBase(REPO, "dev", "a b"), gh.compareDiff("x", "dev", "main"), gh.fileAt(REPO, "abc", "x"),
    gh.fileAt(REPO, SHA, "../x"), gh.fileAt(REPO, SHA, ""), gh.commitParent(REPO, "main"), gh.openPulls("../x"),
    gh.defaultBranch("x"), gh.hasActiveWorkflow("a/b/c"), gh.branchExists(REPO, "a:b"), gh.conditionalGet("x", "repos/x"),
    gh.pullsByHead(REPO, "a", "open", { perPage: 0 }), gh.pullsByHead(REPO, "a", "open", { base: "" }),
  ]);
  for (const r of answers) expect(r).toMatchObject({ ok: false, code: 1 });
  expect(sent).toHaveLength(0);
});

test("a malformed repository, number, sha or branch is refused before gh runs", async () => {
  const { gh, sent } = api(() => json(restPull()));
  const answers = await Promise.all([
    gh.pull("Dubusoft/toodo/../x", 12), gh.pull("../toodo", 12), gh.pull("toodo", 12), gh.pull(REPO, 0), gh.pull(REPO, 1.5),
    gh.mergePull(REPO, 12, "abc"), gh.pullsByHead(REPO, "a b", "open"),
  ]);
  for (const r of answers) expect(r).toMatchObject({ ok: false, code: 1 });
  expect(sent).toHaveLength(0);
});
