import { afterEach, expect, test } from "bun:test";

import { GitHubEvents } from "../src/github-events.ts";
import type { GitHubApi, GitHubConditional, GitHubResult } from "../src/github-types.ts";
import { Repos } from "../src/repos.ts";
import type { Ran, Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, readGithub, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const pull = (patch: Record<string, unknown> = {}) => ({
  number: 7, state: "open", merged_at: null, head: { sha: "abc", ref: "feature", repo: { full_name: "Acme/App" } },
  updated_at: "2026-10-19T00:00:00Z", html_url: "https://github.com/acme/app/pull/7", mergeable: true, ...patch,
});
const LIST = "repos/acme/app/pulls?state=all&sort=updated&direction=desc&per_page=100";
const ISSUES = "repos/acme/app/issues?state=all&sort=updated&direction=desc&per_page=100";

/** GitHub as both transports see it: each path's current body and etag; a request naming that etag answers 304. */
type Resource = { body: unknown; etag: string };
const github = (): Map<string, Resource> => new Map<string, Resource>([
  ["user", { body: { login: "owner" }, etag: '"u"' }],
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

type Poll = { readonly resources: Map<string, Resource>; readonly tick: () => Promise<{ id: string; line: string }[]>; readonly dir: string };

const setup = (run: (base: Runner) => Runner, api?: GitHubApi): Poll => {
  const state = withState();
  cleanups.push(state.done);
  const base = depsFor(newWorld(), fakeClock(1_800_000_000_000), state.dir, {});
  const deps = { ...base, run: run(base.run), ...(api ? { github: api } : {}) };
  new Repos(state.dir).add("acme/app");
  const poller = new GitHubEvents(state.dir);
  cleanups.unshift(() => poller.close());
  return {
    resources: new Map(), dir: state.dir,
    tick: async () => {
      const events: { id: string; line: string }[] = [];
      await poller.tick(deps, (id, line) => { events.push({ id, line }); });
      return events;
    },
  };
};

/** The gh path, answering `gh api --include` from `resources`. */
const ghPoll = (): Poll => {
  const resources = github();
  const poll = setup((base) => async (argv, opts): Promise<Ran> => {
    if (argv[0] !== "gh") return base(argv, opts);
    const hit = resources.get(argv[5] ?? "");
    if (!hit) throw new Error(`unexpected API path ${argv[5]}`);
    if (argv.includes(`If-None-Match: ${hit.etag}`)) return { code: 0, err: "", out: `HTTP/2.0 304 Not Modified\r\nETag: ${hit.etag}` };
    return { code: 0, err: "", out: `HTTP/2.0 200 OK\r\nETag: ${hit.etag}\r\n\r\n${JSON.stringify(hit.body)}` };
  });
  return { ...poll, resources };
};

/** The App path: a fake GitHubApi over `resources`, and a runner that refuses any gh command. */
const appPoll = () => {
  const resources = github();
  const requests: { repo: string; path: string; etag?: string }[] = [];
  const conditionalGet = async (repo: string, path: string, etag?: string): Promise<GitHubResult<GitHubConditional>> => {
    requests.push({ repo, path, ...(etag !== undefined ? { etag } : {}) });
    const hit = resources.get(path);
    if (!hit || path === "user") return { ok: false, error: "Not Found", code: 1, status: 404 };
    if (etag === hit.etag) return { ok: true, value: { status: 304 } };
    return { ok: true, value: { status: 200, body: hit.body, etag: hit.etag } };
  };
  const api = { conditionalGet } as unknown as GitHubApi;
  const poll = setup((base) => async (argv, opts) => {
    if (argv[0] === "gh") throw new Error(`gh must not run in App mode: ${argv.join(" ")}`);
    return base(argv, opts);
  }, api);
  return { ...poll, resources, requests };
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

test("an App poll emits the same events as the gh poll for a PR change", async () => {
  const gh = ghPoll();
  const app = appPoll();
  expect(await gh.tick()).toEqual([]);
  expect(await app.tick()).toEqual([]);
  change(gh.resources);
  change(app.resources);
  const ghEvents = await gh.tick();
  const appEvents = await app.tick();
  expect(appEvents.length).toBeGreaterThan(0);
  expect(appEvents).toEqual(ghEvents);
  expect(appEvents.some((e) => e.line.includes(" checks_update "))).toBe(true);
  expect(appEvents.filter((e) => e.line.includes(" comment ")).map((e) => e.line.split(" ")[3])).toEqual(["by=outsider"]);
});

test("an App refusal fails the repo's poll with a one-line message", async () => {
  const app = appPoll();
  app.resources.delete(LIST);
  const events = await app.tick();
  expect(events.map((e) => e.line)).toEqual(["HOST_GITHUB acme/app poll_failed github api HTTP 404 code=1"]);
});
