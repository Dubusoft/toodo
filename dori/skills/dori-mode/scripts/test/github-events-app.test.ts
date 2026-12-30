import { afterEach, expect, test } from "bun:test";

import { GitHubEvents } from "../src/github-events.ts";
import type { GitHubConditional, GitHubResult } from "../src/github-types.ts";
import { Repos } from "../src/repos.ts";
import type { Runner } from "../src/run.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { depsFor, fakeClock, newWorld, readGithub, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const pull = (patch: Record<string, unknown> = {}) => ({
  number: 7, state: "open", merged_at: null, head: { sha: "abc", ref: "feature", repo: { full_name: "Acme/App" } },
  updated_at: "2026-10-19T00:00:00Z", html_url: "https://github.com/acme/app/pull/7", mergeable: true, ...patch,
});
const LIST = "repos/acme/app/pulls?state=all&sort=updated&direction=desc&per_page=100";
const ISSUES = "repos/acme/app/issues?state=all&sort=updated&direction=desc&per_page=100";

/** GitHub resources: each path's current body and etag; a request naming that etag answers 304. */
type Resource = { body: unknown; etag: string };
const github = (): Map<string, Resource> => new Map<string, Resource>([
  [LIST, { body: [pull()], etag: '"v1"' }],
  ["repos/acme/app/pulls/7", { body: pull(), etag: '"v1"' }],
  ["repos/acme/app/commits/abc/check-runs?per_page=100", { body: { check_runs: [] }, etag: '"v1"' }],
  ["repos/acme/app/commits/abc/status?per_page=100", { body: { state: "pending", statuses: [] }, etag: '"v1"' }],
  ["repos/acme/app/pulls/7/reviews?per_page=100", { body: [], etag: '"v1"' }],
  ["repos/acme/app/issues/7/comments?per_page=100", { body: [], etag: '"v1"' }],
  ["repos/acme/app/pulls/7/comments?per_page=100", { body: [], etag: '"v1"' }],
  [ISSUES, { body: [], etag: '"v1"' }],
]);

/** A PR change: new head time, failing checks, and comments by an outsider (reported) and the repo owner (quiet). */
const change = (resources: Map<string, Resource>): void => {
  const updated = pull({ updated_at: "2026-10-20T00:00:00Z" });
  resources.set(LIST, { body: [updated], etag: '"v2"' });
  resources.set("repos/acme/app/pulls/7", { body: updated, etag: '"v2"' });
  resources.set("repos/acme/app/commits/abc/check-runs?per_page=100", { body: { check_runs: [{ id: 4, status: "completed", conclusion: "failure" }] }, etag: '"v2"' });
  resources.set("repos/acme/app/issues/7/comments?per_page=100", {
    body: [
      { id: 11, user: { login: "Outsider", type: "User" }, created_at: "2026-10-20T00:00:00Z", updated_at: "2026-10-20T00:00:00Z" },
      { id: 12, user: { login: "acme", type: "User" }, created_at: "2026-10-20T00:00:00Z", updated_at: "2026-10-20T00:00:00Z" },
    ],
    etag: '"v2"',
  });
};

const appPoll = () => {
  const resources = github();
  const requests: { repo: string; path: string; etag?: string }[] = [];
  const conditionalGet = async (repo: string, path: string, etag?: string): Promise<GitHubResult<GitHubConditional>> => {
    requests.push({ repo, path, ...(etag !== undefined ? { etag } : {}) });
    const hit = resources.get(path);
    if (!hit) return { ok: false, error: "Not Found", code: 1, status: 404 };
    if (etag === hit.etag) return { ok: true, value: { status: 304 } };
    return { ok: true, value: { status: 200, body: hit.body, etag: hit.etag } };
  };
  const state = withState();
  cleanups.push(state.done);
  const base = depsFor(newWorld(), fakeClock(1_800_000_000_000), state.dir, {});
  const run: Runner = async (argv, opts) => {
    if (argv[0] === "gh") throw new Error(`unexpected ${argv.join(" ")}`);
    return base.run(argv, opts);
  };
  const deps = { ...base, run, github: fakeGitHubApi({ conditionalGet }) };
  new Repos(state.dir).add("acme/app");
  const poller = new GitHubEvents(state.dir);
  cleanups.unshift(() => poller.close());
  const tick = async () => {
    const events: { id: string; line: string }[] = [];
    await poller.tick(deps, (id, line) => { events.push({ id, line }); });
    return events;
  };
  return { tick, dir: state.dir, resources, requests, poller, base };
};

test("an App poll runs no gh, never reads user, and sends the cached etag", async () => {
  const app = appPoll();
  expect(await app.tick()).toEqual([]);
  expect(app.requests.length).toBeGreaterThan(0);
  expect(app.requests.every((r) => r.repo === "acme/app" && r.etag === undefined && r.path !== "user")).toBe(true);
  app.requests.length = 0;
  expect(await app.tick()).toEqual([]);
  expect(app.requests.length).toBeGreaterThan(0);
  expect(app.requests.every((r) => r.etag === '"v1"')).toBe(true);
});

test("an App poll answered 304 keeps the cached responses and snapshot", async () => {
  const app = appPoll();
  await app.tick();
  const before = readGithub(app.dir).repos["acme/app"];
  expect(await app.tick()).toEqual([]);
  const after = readGithub(app.dir).repos["acme/app"];
  expect(after.cache).toEqual(before.cache);
  expect(after.pulls).toEqual(before.pulls);
});

test("a changed PR emits the outsider comment, check transition and update in order", async () => {
  const app = appPoll();
  expect(await app.tick()).toEqual([]);
  change(app.resources);
  const url = "https://github.com/acme/app/pull/7";
  expect(await app.tick()).toEqual([
    { id: "github:acme/app#7:issues/7/comments:11:2026-10-20T00:00:00Z:", line: `GH_PR acme/app#7 comment by=outsider ${url}` },
    { id: "github:acme/app#7:abc:failing:900847616062c1a3", line: `GH_PR acme/app#7 checks_update sha=abc ${url}` },
    { id: "github:acme/app#7:abc:2026-10-20T00:00:00Z", line: `GH_PR acme/app#7 updated sha=abc ${url}` },
  ]);
});

test("a signed-out gh preserves a good snapshot and tells the lead how to sign in", async () => {
  const app = appPoll();
  await app.tick();
  const before = readGithub(app.dir);
  const error = "gh is not ready: run gh auth login";
  const github = fakeGitHubApi({ conditionalGet: async () => ({ ok: false, code: 1, error }) });
  const lines: string[] = [];
  const pass = { sync: true, issues: false, named: [], repos: new Set<string>(), issueRepos: new Set<string>() };
  await app.poller.pass({ ...app.base, github }, (_, line) => lines.push(line), pass);
  expect(lines).toEqual([`HOST_GITHUB acme/app poll_failed ${error}`]);
  expect(readGithub(app.dir)).toEqual({ ...before, failures: { "acme/app": app.base.clock.now() } });
});

test("an uncached 304 fails the repo rather than baselining an empty list", async () => {
  const app = appPoll();
  const github = fakeGitHubApi({ conditionalGet: async () => ({ ok: true, value: { status: 304 } }) });
  const lines: string[] = [];
  await app.poller.tick({ ...app.base, github }, (_id, line) => { lines.push(line); });
  expect(lines).toEqual(["HOST_GITHUB acme/app poll_failed github api HTTP 304 without a cached response"]);
});

test("an App refusal fails the repo's poll with a one-line message", async () => {
  const app = appPoll();
  app.resources.delete(LIST);
  const events = await app.tick();
  expect(events.map((e) => e.line)).toEqual(["HOST_GITHUB acme/app poll_failed github api HTTP 404 code=1"]);
});
