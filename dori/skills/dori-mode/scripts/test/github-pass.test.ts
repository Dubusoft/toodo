import { afterEach, expect, spyOn, test } from "bun:test";

import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { CiFollowUp } from "../src/ci-follow.ts";
import { watchTick } from "../src/done-flow.ts";
import { makeGitHubApi } from "../src/github-api.ts";
import { GitHubEvents, MERGEABILITY_PAUSE_MS, MERGEABILITY_READS } from "../src/github-events.ts";
import { GitHubSchedule, GitHubSignals, QUEUE_LIVE_MS } from "../src/github-signals.ts";
import { mergePauseMain } from "../src/merge-pause.ts";
import { Repos } from "../src/repos.ts";
import { ReviewGate } from "../src/review-gate.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { Waits } from "../src/waits.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });

const signal = { event: "check_run", number: 7, repo: "Acme/App", ref: null, headSha: null };
const fixture = (secondBase = "main") => {
  const state = withState();
  cleanups.push(state.done);
  const clock = fakeClock(1_800_000_000_000);
  const base = depsFor(newWorld(), clock, state.dir);
  const repos = new Repos(state.dir);
  repos.add("acme/app");
  const inbox = new GitHubSignals();
  inbox.push([], clock.now());
  const schedule = new GitHubSchedule(inbox);
  const github = new GitHubEvents(state.dir, clock.now);
  cleanups.push(() => github.close());
  const calls: string[] = [];
  const mergeability: (boolean | null)[] = [];
  const pauses: number[] = [];
  const events: string[] = [];
  const emit = (_id: string, line: string) => { events.push(line); };
  const pull = (number: number) => ({
    number, state: "open", head: { ref: `feat-${number}`, sha: `${number}`.repeat(40), repo: { full_name: "acme/app" } },
    base: { ref: number === 7 ? "dev" : secondBase }, updated_at: "2026-01-01T00:00:00Z",
  });
  const api = fakeGitHubApi({
    pull: async (repo, number) => {
      calls.push(`view ${number}`);
      return { ok: true, value: {
        number, url: `https://github.com/${repo}/pull/${number}`, title: "Draft", body: "", createdAt: "",
        headRefName: `feat-${number}`, headRefOid: String(number).repeat(40), baseRefName: "dev", state: "OPEN",
        isCrossRepository: false, isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "DRAFT", mergeCommit: null,
      } };
    },
    conditionalGet: async (_repo, request) => {
      const path = request.split("?")[0] ?? "";
      calls.push(path);
      const body = path === "repos/acme/app/pulls" ? [pull(7), pull(8)]
        : path.endsWith("/pulls/7") ? { ...pull(7), mergeable: mergeability.length ? mergeability.shift() : true }
        : path.endsWith("/pulls/8") ? { ...pull(8), mergeable: true }
        : path.endsWith("/check-runs") ? { check_runs: [{ status: "completed", conclusion: "success" }] }
        : path.endsWith("/status") ? { statuses: [] } : [];
      return { ok: true, value: { status: 200, body } };
    },
  });
  const deps = { ...base, github: api, clock: { now: clock.now, sleep: async (ms: number) => { pauses.push(ms); } } };
  const next = () => schedule.next(clock.now(), deps.tunables.githubPollSeconds);
  const pass = () => github.pass(deps, emit, next());
  return { deps, clock, repos, inbox, github, calls, events, emit, next, pass, mergeability, pauses };
};

test("startup syncs once, idle passes read only issues and a new target gets its own baseline", async () => {
  const f = fixture();
  expect(await f.pass()).toEqual(new Set(["acme/app#7", "acme/app#8"]));
  expect(f.calls.filter((path) => path.endsWith("/pulls"))).toEqual(["repos/acme/app/pulls"]);
  f.calls.length = 0;
  f.clock.at += 90_000;
  await f.pass();
  expect(f.calls).toEqual(["repos/acme/app/issues"]);
  f.repos.add("acme/other");
  f.clock.at += 90_000;
  await f.pass();
  expect(f.calls.filter((path) => path.endsWith("/pulls"))).toEqual(["repos/acme/other/pulls"]);
});

test("hours of issue ticks make no gh PR or CI requests, then one webhook reads only its PR", async () => {
  for (const inbox of [undefined, new GitHubSignals()]) {
    const f = fixture();
    const requests: string[] = [];
    const github = makeGitHubApi({ run: async (argv) => {
      const path = argv.at(-1) ?? "";
      requests.push(`${argv[0]} ${argv[1]} ${path.split("?")[0]}`);
      const answer = await f.deps.github.conditionalGet("acme/app", path);
      if (!answer.ok) throw new Error(answer.error);
      return { code: 0, out: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(answer.value.body)}`, err: "" };
    } });
    const schedule = new GitHubSchedule(inbox);
    const pass = () => f.github.pass({ ...f.deps, github }, f.emit, schedule.next(f.clock.now(), 90));
    inbox?.push([], f.clock.now());
    expect(await pass()).toEqual(new Set(["acme/app#7", "acme/app#8"]));
    expect(requests.filter((r) => r.endsWith("/pulls"))).toEqual(["gh api repos/acme/app/pulls"]);
    requests.length = 0;
    for (let i = 0; i < 120; i++) {
      f.clock.at += 90_000;
      inbox?.push([], f.clock.now());
      await pass();
    }
    expect(requests).toEqual(Array(120).fill("gh api repos/acme/app/issues"));
    if (!inbox) continue;
    requests.length = 0;
    inbox.push([signal], f.clock.now());
    expect(await pass()).toEqual(new Set(["acme/app#7"]));
    expect(requests).toEqual([
      "gh api repos/acme/app/pulls/7",
      `gh api repos/acme/app/commits/${"7".repeat(40)}/check-runs`,
      `gh api repos/acme/app/commits/${"7".repeat(40)}/status`,
      "gh api repos/acme/app/pulls/7/reviews",
      "gh api repos/acme/app/issues/7/comments",
      "gh api repos/acme/app/pulls/7/comments",
    ]);
  }
});

test("a startup sync that fails for want of gh is tried again on the issue clock until it succeeds, then never", async () => {
  const f = fixture();
  let signedIn = false;
  const requests: string[] = [];
  const github = makeGitHubApi({ run: async (argv) => {
    const path = argv.at(-1) ?? "";
    requests.push(path);
    if (!signedIn) return { code: 4, out: "", err: "To get started with GitHub CLI, please run:  gh auth login" };
    const answer = await f.deps.github.conditionalGet("acme/app", path);
    if (!answer.ok) throw new Error(answer.error);
    return { code: 0, out: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(answer.value.body)}`, err: "" };
  } });
  const pass = async (): Promise<number> => {
    requests.length = 0;
    await f.github.pass({ ...f.deps, github }, f.emit, f.next());
    f.clock.at += 90_000;
    return requests.filter((path) => path.startsWith("repos/acme/app/pulls?")).length;
  };
  expect([await pass(), await pass()]).toEqual([1, 1]);
  expect(f.events).toEqual([expect.stringContaining("gh auth login")]);
  signedIn = true;
  expect([await pass(), await pass(), await pass()]).toEqual([1, 0, 0]);
});

test("a silent queue never falls back to polling and an empty recovery page resyncs only once", async () => {
  const f = fixture();
  const down = spyOn(console, "error").mockImplementation(() => {});
  const up = spyOn(console, "log").mockImplementation(() => {});
  try {
    await f.pass();
    f.calls.length = 0;
    f.clock.at += QUEUE_LIVE_MS;
    await f.pass();
    f.clock.at += 3_600_000;
    await f.pass();
    expect(f.calls).toEqual(["repos/acme/app/issues", "repos/acme/app/issues"]);
    f.inbox.push([], f.clock.now());
    await f.pass();
    f.inbox.push([], f.clock.now());
    await f.pass();
    expect(f.calls.filter((path) => path.endsWith("/pulls"))).toHaveLength(1);
    expect(down.mock.calls).toEqual([[expect.stringContaining("GITHUB_EVENTS_DOWN")]]);
    expect(up.mock.calls).toEqual([[expect.stringContaining("GITHUB_EVENTS_UP")]]);
  } finally { down.mockRestore(); up.mockRestore(); }
});

test("one batch refreshes only its PR and wakes matching waits before their interval; closed stays timed", async () => {
  const f = fixture();
  const waits = new Waits(f.deps.config.stateDir);
  const checked: string[] = [];
  const tick = async () => {
    const pass = f.next();
    await waits.tick(f.clock.now, f.deps.run, f.emit, async (wait) => {
      checked.push(wait.key);
      return { signal: wait.until, ok: false, detail: "pending" };
    }, pass);
    return f.github.pass(f.deps, f.emit, pass);
  };
  await tick();
  for (const [key, until] of Object.entries({
    merge: "merged ACME/app#7", branch: "pr acme/app feat-7", other: "merged acme/else#9", issue: "closed acme/app#3",
  })) waits.register({ key, until, note: key, cwd: f.deps.config.stateDir }, f.clock.now());
  await tick();
  expect(checked.splice(0)).toEqual(["merge", "branch", "other", "issue"]);
  f.clock.at += 60_000;
  await tick();
  expect(checked.splice(0)).toEqual(["issue"]);
  f.calls.length = 0;
  f.inbox.push([signal, signal], f.clock.now());
  expect(await tick()).toEqual(new Set(["acme/app#7"]));
  expect(checked.splice(0)).toEqual(["merge", "branch"]);
  expect(f.calls.filter((p) => /\/pulls\/\d+$/.test(p))).toEqual(["repos/acme/app/pulls/7"]);
  f.clock.at += 10_000;
  f.inbox.push([{ ...signal, event: "issues", number: 3 }], f.clock.now());
  await tick();
  expect(checked.splice(0)).toEqual(["merge", "branch", "issue"]);
  f.clock.at += 50_000;
  await tick();
  expect(checked.splice(0)).toEqual(["issue"]);
  f.clock.at += QUEUE_LIVE_MS;
  await tick();
  checked.length = 0;
  f.inbox.push([], f.clock.now());
  await tick();
  expect(checked).toEqual(["merge", "branch", "other"]);
});

test("a base move refreshes only its open siblings once", async () => {
  const f = fixture();
  await f.pass();
  f.github.merged({ repo: "acme/app", number: 6 }, "dev");
  expect(await f.pass()).toEqual(new Set(["acme/app#7"]));
  expect(await f.pass()).toEqual(new Set());
});

test("a base push retries only the unknown detail and surfaces a newly computed conflict", async () => {
  const f = fixture("dev");
  await f.pass();
  f.calls.length = 0;
  f.mergeability.push(null, null, false);
  f.inbox.push([{ ...signal, event: "push", number: null, ref: "dev" }], f.clock.now());
  expect(await f.pass()).toEqual(new Set(["acme/app#7", "acme/app#8"]));
  expect(f.calls.filter((p) => p.endsWith("/pulls/7"))).toHaveLength(3);
  expect(f.calls.filter((p) => p.endsWith("/pulls/8"))).toHaveLength(1);
  expect(f.calls.filter((p) => p.endsWith("/check-runs"))).toHaveLength(2);
  expect(f.pauses).toEqual([MERGEABILITY_PAUSE_MS, MERGEABILITY_PAUSE_MS]);
  expect(f.events).toEqual([expect.stringContaining("GH_PR acme/app#7 conflicting")]);
});

test("a local merge skips itself and bounds retries even when its sibling stays unknown", async () => {
  const f = fixture("dev");
  await f.pass();
  f.calls.length = 0;
  f.mergeability.push(...Array.from({ length: MERGEABILITY_READS + 1 }, () => null));
  f.github.merged({ repo: "Acme/App", number: 8 }, "dev");
  expect(await f.pass()).toEqual(new Set(["acme/app#7"]));
  f.clock.at += 90_000;
  await f.pass();
  expect(f.calls.filter((p) => p.endsWith("/pulls/7"))).toHaveLength(MERGEABILITY_READS);
  expect(f.calls.filter((p) => p.endsWith("/pulls/8"))).toEqual([]);
  expect(f.pauses).toHaveLength(MERGEABILITY_READS - 1);
});

test("a queue gap wholly inside a slow pass still resyncs; standalone never falls back to PR polling", () => {
  const inbox = new GitHubSignals();
  const schedule = new GitHubSchedule(inbox);
  inbox.push([], 0);
  expect(schedule.next(0, 90).sync).toBe(true);
  inbox.push([], QUEUE_LIVE_MS);
  expect(schedule.next(QUEUE_LIVE_MS, 90).sync).toBe(true);
  expect(schedule.next(QUEUE_LIVE_MS + 1, 90).sync).toBe(false);
  const standalone = new GitHubSchedule();
  expect(standalone.next(0, 90).sync).toBe(true);
  expect(standalone.next(3_600_000, 90)).toMatchObject({ sync: false, issues: true });
});

test("a pending review holds a claim without repeating GitHub reads on watch sweeps", async () => {
  const f = fixture();
  const { clock, deps } = f;
  const at = new Date(clock.now() - 24 * 60 * 60_000).toISOString();
  await deps.registry.update("demo", () => ({
    key: "demo", title: "demo", thread: "none", brief: "/b.md", done: "merged acme/app#7", cwd: "/repo",
    openedAt: at, status: "done-claimed", claim: { at, evidence: "green", emitted: true,
      pulls: [{ repo: "acme/app", number: 7, sha: "7".repeat(40) }] },
  }));
  const watch = {
    ...deps, claimChecks: new Map<string, string>(), reviewHold: async () => true,
    claimRevision: () => String(f.github.revision("acme/app", 7)),
  };
  await f.pass();
  f.calls.length = 0;
  await watchTick(watch);
  clock.at += 30_000;
  await watchTick(watch);
  expect(f.calls).toEqual(["view 7"]);
  f.inbox.push([signal], clock.now());
  await f.pass();
  f.calls.length = 0;
  await watchTick(watch);
  expect(f.calls).toEqual(["view 7"]);
});

test("a new claim runs the merge gate once; draft stall time advances without PR reads", async () => {
  const f = fixture();
  const { deps, clock } = f;
  await f.pass();
  const review = new ReviewGate(deps);
  await review.ready;
  const ci = new CiFollowUp(deps, review);
  cleanups.push(() => ci.close());
  const follow = () => ci.tick(f.github.openPulls(), f.emit, [], new Set());
  await deps.registry.update("demo", () => ({
    key: "demo", title: "demo", thread: "discord:1/2", brief: "/b.md", done: "merged acme/app#7", cwd: "/repo",
    openedAt: new Date(clock.now()).toISOString(), status: "done-claimed",
    claim: { at: new Date(clock.now()).toISOString(), evidence: "green", emitted: true,
      pulls: [{ repo: "acme/app", number: 7, sha: "7".repeat(40) }] },
  }));
  f.calls.length = 0;
  await follow();
  clock.at += deps.tunables.mergeStallMin * 60_000;
  await follow();
  await follow();
  expect(f.calls).toEqual(["view 7"]);
  expect(f.events.filter((line) => line.startsWith("MERGE_STALLED"))).toHaveLength(1);
});

test("a verdict and a resume each wake one claimed gate, but entering pause and unrelated signals do not", async () => {
  const f = fixture();
  const { deps, clock } = f;
  await f.pass();
  const review = new ReviewGate(deps);
  await review.ready;
  let decision = "running";
  review.decisionVersion = () => decision;
  const ci = new CiFollowUp(deps, review);
  cleanups.push(() => ci.close());
  const follow = (...refs: string[]) => ci.tick(f.github.openPulls(), f.emit, [], new Set(refs));
  const at = new Date(clock.now()).toISOString();
  await deps.registry.update("demo", () => ({
    key: "demo", title: "demo", thread: "none", brief: "/b.md", done: "merged acme/app#7", cwd: "/repo",
    openedAt: at, status: "done-claimed", claim: { at, evidence: "green", emitted: true,
      pulls: [{ repo: "acme/app", number: 7, sha: "7".repeat(40) }] },
  }));
  await follow("acme/app#7");
  f.calls.length = 0;
  const control = { stateDir: deps.config.stateDir, now: clock.now, who: "lead", out: () => {}, err: () => {} };
  expect(mergePauseMain(["pause", "--reason", "maintenance"], control)).toBe(0);
  await follow("acme/app#8");
  await follow();
  expect(f.calls).toEqual([]);
  decision = "passed";
  await follow();
  await follow();
  expect(f.calls.splice(0)).toEqual(["view 7"]);
  expect(mergePauseMain(["resume"], control)).toBe(0);
  await follow();
  await follow();
  expect(f.calls).toEqual(["view 7"]);
});
