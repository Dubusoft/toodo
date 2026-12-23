import { fakeGitHubApi } from "./fake-github.ts";
import { makeGitHubApi } from "../src/github-api.ts";
import type { GitHubPull, GitHubRollupItem } from "../src/github-types.ts";
import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { claimDone, watchTick } from "../src/done-flow.ts";
import { adoptLane, LaunchError } from "../src/launch.ts";
import type { Http } from "../src/messenger/http.ts";
import { statusOf } from "../src/registry.ts";
import { run, type Runner } from "../src/run.ts";
import { checkDone, checkSignal, doneSyntaxErrors, parseSignal, splitDone } from "../src/signals.ts";
import { depsFor, fakePull, fakeClock, newWorld, withState } from "./fakes.ts";

const state = withState();
afterAll(() => state.done());
const io = { cwd: state.dir, home: "/nonexistent-home" };

test("a command signal passes on exit 0 and runs the argv directly, so shell syntax stays literal", async () => {
  const ok = await checkSignal('command ["sh","-c","exit 0"]', run, io);
  expect(ok).toMatchObject({ ok: true, detail: "exit 0" });
  const literal = await checkSignal('command ["echo","$(id); rm -rf /"]', run, io);
  expect(literal).toMatchObject({ ok: true });
  const out = await checkSignal('command ["echo","$(id); rm -rf /"] stdout~"^\\\\$\\\\(id\\\\); rm -rf /$"', run, io);
  expect(out.ok).toBe(true);
});

test("a command signal fails on a non-zero exit, a missing program, or stdout that does not match", async () => {
  expect(await checkSignal('command ["sh","-c","echo broken >&2; exit 3"]', run, io)).toMatchObject({ ok: false, detail: "exit 3: broken" });
  expect((await checkSignal('command ["no-such-program-xyz"]', run, io)).ok).toBe(false);
  const mismatch = await checkSignal('command ["echo","3 failed"] stdout~"0 failed"', run, io);
  expect(mismatch.ok).toBe(false);
  expect(mismatch.detail).toStartWith("exit 0 but stdout does not match");
});

test("a command signal runs in the lane's directory", async () => {
  writeFileSync(join(state.dir, "marker.txt"), "here");
  expect((await checkSignal('command ["cat","marker.txt"] stdout~"here"', run, io)).ok).toBe(true);
});

test("a file signal checks existence, then sha256, then a JSON field, and says which one failed", async () => {
  const f = join(state.dir, "result.json");
  const content = JSON.stringify({ build: { status: "ok", tests: 41 }, list: ["a", "b"] });
  writeFileSync(f, content);
  const sha = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  expect((await checkSignal(`file ${f}`, run, io)).ok).toBe(true);
  expect((await checkSignal(`file result.json sha256=${sha}`, run, io)).ok).toBe(true);
  expect((await checkSignal('file result.json json:.build.status="ok"', run, io)).ok).toBe(true);
  expect((await checkSignal('file result.json json:.list.1="b"', run, io)).ok).toBe(true);
  expect(await checkSignal("file missing.json", run, io)).toMatchObject({ ok: false, detail: `missing: ${join(state.dir, "missing.json")}` });
  expect((await checkSignal(`file result.json sha256=${"0".repeat(64)}`, run, io)).detail).toStartWith("sha256");
  expect(await checkSignal("file result.json json:.build.tests=40", run, io)).toMatchObject({ ok: false, detail: ".build.tests is 41, want 40" });
  expect(await checkSignal('file result.json json:.build.owner="x"', run, io)).toMatchObject({ ok: false, detail: "no field .build.owner" });
});

test("a file signal does not take a string for a number: json values compare as JSON", async () => {
  writeFileSync(join(state.dir, "n.json"), JSON.stringify({ n: 3 }));
  expect((await checkSignal('file n.json json:.n="3"', run, io)).ok).toBe(false);
  expect((await checkSignal("file n.json json:.n=3", run, io)).ok).toBe(true);
});

test("a url signal checks the status and the body, and a network failure is a failed check, not a crash", async () => {
  const http: Http = async (req) => {
    if (req.url.includes("down")) throw new Error("ECONNREFUSED");
    if (req.url.endsWith("/health")) return { status: 200, headers: {}, body: '{"status":"ready"}' };
    return { status: 404, headers: {}, body: "not found" };
  };
  const web = { ...io, http };
  expect((await checkSignal('url http://localhost:3000/health body~"\\"ready\\""', run, web)).ok).toBe(true);
  expect(await checkSignal("url http://localhost:3000/other", run, web)).toMatchObject({ ok: false, detail: "status 404, want 200" });
  expect((await checkSignal("url http://localhost:3000/other status=404", run, web)).ok).toBe(true);
  expect((await checkSignal('url http://localhost:3000/health body~"starting"', run, web)).ok).toBe(false);
  expect((await checkSignal("url http://down.invalid/", run, web)).detail).toStartWith("request failed");
});

test("signals are split on top-level semicolons only, so a semicolon inside an argv or regex stays put", () => {
  expect(splitDone('Done = command ["sh","-c","a; b"]; file out.txt; closed acme/app#2')).toEqual(['command ["sh","-c","a; b"]', "file out.txt", "closed acme/app#2"]);
});

test("a Done line with a malformed signal is refused at launch, with the reason", async () => {
  const deps = depsFor(newWorld(), fakeClock(0), state.dir);
  const bad = ["two clean QA passes", "command bun test", 'command ["bun", 3]', "file x.json sha256=abc", "url ftp://host", 'command ["x"] stdout="y"', "file a.json json:.v~1"];
  for (const done of bad) expect(doneSyntaxErrors(done)).toHaveLength(1);
  await expect(adoptLane(deps, { key: "qa-lane", title: "qa", kind: "task", task: 1, briefText: "goal\n", policy: { requiredReport: false }, done: "command bun test", pane: "w:p9" })).rejects.toBeInstanceOf(LaunchError);
  const lane = await adoptLane(deps, { key: "qa-lane", title: "qa", kind: "task", task: 1, briefText: "goal\n", policy: { requiredReport: false }, done: 'command ["bun","test"] stdout~"0 fail"; file ~/qa/report.json json:.passed=true; url http://localhost:3000/health', pane: "w:p9" });
  expect(lane.done).toContain("command");
});

test("a QA-only lane's claim is re-checked at close time: the lane says done, but the command still fails, so it stays open", async () => {
  const world = newWorld();
  const clock = fakeClock(Date.parse("2026-01-01T00:00:00Z"));
  const flag = join(state.dir, "qa-passed");
  const own = withState();
  const fake = depsFor(world, clock, own.dir);
  // The Done checks run where the lane's runner runs them; here on this host, for real, in the lane's cwd.
  const ops: typeof fake.ops = {
    ...fake.ops,
    inspect: async (lane, want) => ({
      ...(await fake.ops.inspect(lane, { ...want, done: undefined })),
      ...(want.done !== undefined ? { done: { cwd: state.dir, fallback: false, checks: await checkDone(want.done, run, { cwd: state.dir }) } } : {}),
    }),
  };
  const deps = { ...fake, run, ops };
  // Adoption goes to the lane's runner (the fake facade), so the test never reaches the host's hc.
  const lane = await adoptLane(fake, { key: "local-setup", title: "setup", kind: "task", task: 1, briefText: "goal\n", policy: { requiredReport: false }, done: `command ["test","-f","${flag}"]`, pane: "w:p3", cwd: state.dir });
  await claimDone(deps, lane, "I ran the setup and it works");
  // The first pass hands the claim over; its window runs from there.
  await watchTick(deps);
  clock.at += 6 * 60_000;
  await watchTick(deps);
  const after = await deps.registry.read("local-setup");
  expect(after && statusOf(after)).toBe("not-done");
  expect(after?.objection?.reasons[0]).toContain("exit 1");
  own.done();
});

test("a pr signal names a repo and a branch; a branch may hold / and, when quoted, ; or spaces", () => {
  expect(parseSignal("pr acme/app feat/add-x-12")).toEqual({ kind: "pr", repo: "acme/app", branch: "feat/add-x-12" });
  expect(parseSignal('pr acme/app "odd;branch name"')).toEqual({ kind: "pr", repo: "acme/app", branch: "odd;branch name" });
  expect(splitDone('Done = pr acme/app "a;b"; closed acme/app#2')).toEqual(['pr acme/app "a;b"', "closed acme/app#2"]);
  expect(() => parseSignal("pr acme/app a;b")).toThrow("must be quoted");
  expect(() => parseSignal("pr feat/add-x-12")).toThrow("pr takes <owner/repo> <branch>");
  expect(() => parseSignal("pr acme/app")).toThrow("pr takes <owner/repo> <branch>");
  expect(() => parseSignal("pr acme/app main extra")).toThrow("pr takes only");
  expect(doneSyntaxErrors("pr acme/app feat;x")).toHaveLength(1);
});

const URL7 = "https://github.com/acme/app/pull/7";
const noRun: Runner = async (argv) => { throw new Error(`unexpected ${argv.join(" ")}`); };
const pr = ({ statusCheckRollup = [{ conclusion: "SUCCESS" }, { state: "SUCCESS" }, { conclusion: "SKIPPED" }], ...p }:
  Partial<GitHubPull> & { statusCheckRollup?: { conclusion?: string; state?: string; status?: string; startedAt?: string; name?: string }[] | null } = {}) => {
  const checks = statusCheckRollup?.map((item, i): GitHubRollupItem => item.state
    ? { __typename: "StatusContext", context: `context-${i}`, state: item.state }
    : { __typename: "CheckRun", name: item.name ?? `job-${i}`, workflowName: "ci", conclusion: item.conclusion ?? "",
      status: item.status ?? "COMPLETED", startedAt: item.startedAt ?? "", completedAt: "" });
  return fakePull({ ...p, statusCheckRollup: checks });
};
const prs = (rows: ReturnType<typeof pr>[], ci = true) => ({ home: io.home, github: fakeGitHubApi({
  pullsByHead: async () => ({ ok: true, value: rows }),
  pull: async (_repo, number) => {
    const value = rows.find((p) => p.number === number);
    return value ? { ok: true, value } : { ok: false, code: 1, error: "missing PR" };
  },
  hasActiveWorkflow: async () => ({ ok: true, value: ci }),
}) });

test("a pr signal passes when the newest PR from the branch is merged, or open, not draft, and every check is green", async () => {
  const merged = prs([pr({ state: "MERGED", statusCheckRollup: [] })]);
  const calls: unknown[] = [];
  const github = fakeGitHubApi({ pullsByHead: async (...args) => {
    calls.push(args);
    return merged.github.pullsByHead(...args);
  } });
  expect(await checkSignal("pr acme/app feat/x", noRun, { ...io, github })).toEqual({ signal: "pr acme/app feat/x", ok: true, detail: `MERGED ${URL7}` });
  expect(calls).toEqual([["acme/app", "feat/x", "all"]]);
  expect(await checkSignal("pr acme/app feat/x", noRun, prs([pr()]))).toMatchObject({ ok: true, detail: `OPEN, 3 checks green ${URL7}` });
});

test("a pr signal is not live while a check is pending, before any check exists, on a draft, closed or missing PR", async () => {
  const cases: [ReturnType<typeof pr>[], string][] = [
    [[pr({ statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "", status: "IN_PROGRESS" }] })], `OPEN, 1 of 2 checks not green ${URL7}`],
    [[pr({ statusCheckRollup: [{ conclusion: "FAILURE" }] })], `OPEN, 1 of 1 checks not green ${URL7}`],
    [[pr({ statusCheckRollup: [] })], `OPEN with no checks yet ${URL7}`],
    [[pr({ statusCheckRollup: null })], `OPEN with no checks yet ${URL7}`],
    [[pr({ isDraft: true })], `OPEN draft ${URL7}`],
    [[pr({ state: "CLOSED" })], `CLOSED ${URL7}`],
    [[], "no PR from feat/x"],
  ];
  for (const [out, detail] of cases) {
    const c = await checkSignal("pr acme/app feat/x", noRun, prs(out));
    expect(c).toEqual({ signal: "pr acme/app feat/x", ok: false, detail });
  }
});

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
/** A runner for a branch with no PR: `git rev-parse` answers HEAD_SHA, and the open-PR list answers `open`. */
const noPrFromBranch = (open: GitHubPull[]) => {
  const calls: (readonly string[])[] = [];
  const fake: Runner = async (argv) => {
    calls.push(argv);
    if (argv[0] === "git") return { code: 0, out: `${HEAD_SHA}\n`, err: "" };
    throw new Error(`unexpected ${argv.join(" ")}`);
  };
  const github = fakeGitHubApi({ pullsByHead: async () => ({ ok: true, value: [] }), openPulls: async () => ({ ok: true, value: open }) });
  return { calls, fake, github };
};
const openPr = (p: Partial<GitHubPull>) => fakePull({ number: 9, url: "https://github.com/acme/app/pull/9",
  headRefName: "other-branch", headRefOid: HEAD_SHA, ...p });

test("a pr signal with no PR from the branch names the open PRs at the worktree head from other branches", async () => {
  const { calls, fake, github } = noPrFromBranch([openPr({}), openPr({ number: 10, url: "https://github.com/acme/app/pull/10", headRefName: "third" }), openPr({ number: 11, headRefOid: "f".repeat(40) }), openPr({ number: 12, isCrossRepository: true })]);
  const c = await checkSignal("pr acme/app feat/x", fake, { ...io, github, cwd: "/work/lane" });
  expect(c).toEqual({ signal: "pr acme/app feat/x", ok: false, detail: "no PR from feat/x; open at this worktree's head from another branch: https://github.com/acme/app/pull/9 (other-branch), https://github.com/acme/app/pull/10 (third)" });
  expect(calls[0]).toEqual(["git", "-C", "/work/lane", "rev-parse", "HEAD"]);
});

test("a pr signal with no PR from the branch keeps the plain detail when no open PR is at the worktree head", async () => {
  const { fake, github } = noPrFromBranch([openPr({ headRefOid: "f".repeat(40) })]);
  const c = await checkSignal("pr acme/app feat/x", fake, { ...io, github, cwd: "/work/lane" });
  expect(c).toEqual({ signal: "pr acme/app feat/x", ok: false, detail: "no PR from feat/x" });
});

test("a pr signal with no PR from the branch and no cwd keeps the plain detail and runs no git", async () => {
  const { calls, fake, github } = noPrFromBranch([openPr({})]);
  const c = await checkSignal("pr acme/app feat/x", fake, { github, home: io.home });
  expect(c).toEqual({ signal: "pr acme/app feat/x", ok: false, detail: "no PR from feat/x" });
  expect(calls.some((argv) => argv[0] === "git")).toBe(false);
});

test("a pr signal passes without checks when the repo has no active CI workflows", async () => {
  expect(await checkSignal("pr acme/app feat/x", noRun, prs([pr({ statusCheckRollup: [] })], false))).toEqual({
    signal: "pr acme/app feat/x",
    ok: true,
    detail: `OPEN, repo has no CI workflows ${URL7}`,
  });
});

test("a pr signal judges each check by its newest run at the head: a superseded CANCELLED run is not red, a newest one is", async () => {
  const preview = (conclusion: string, startedAt: string) => ({ __typename: "CheckRun", name: "preview", workflowName: "Deploy", status: "COMPLETED", conclusion, startedAt });
  const rerun = [preview("CANCELLED", "2026-11-20T01:00:00Z"), preview("SUCCESS", "2026-11-20T01:00:05Z")];
  expect(await checkSignal("pr acme/app feat/x", noRun, prs([pr({ statusCheckRollup: rerun })]))).toMatchObject({ ok: true, detail: `OPEN, 1 checks green ${URL7}` });
  const lastCancelled = [preview("SUCCESS", "2026-11-20T01:00:00Z"), preview("CANCELLED", "2026-11-20T01:00:05Z")];
  expect(await checkSignal("pr acme/app feat/x", noRun, prs([pr({ statusCheckRollup: lastCancelled })]))).toMatchObject({ ok: false, detail: `OPEN, 1 of 1 checks not green ${URL7}` });
});

test("a pr signal judges the newest PR, so an old merged PR from a reused branch name does not count", async () => {
  const newer = "https://github.com/acme/app/pull/9";
  const rows = [pr({ state: "MERGED", createdAt: "2026-10-01T00:00:00Z" }), pr({ number: 9, url: newer, createdAt: "2026-11-05T00:00:00Z", statusCheckRollup: [{ conclusion: "" }] })];
  expect(await checkSignal("pr acme/app feat/x", noRun, prs(rows))).toMatchObject({ ok: false, detail: `OPEN, 1 of 1 checks not green ${newer}` });
});

const rest = (body: string, status = 200) => makeGitHubApi({
  tokens: async (repo, purpose) => ({ ok: true, repo, purpose, token: "fixture", installationId: 7, expiresAt: 0, botLogin: "bot" }),
  fetch: Object.assign(async () => {
    if (!status) throw new DOMException("timeout", "TimeoutError");
    return new Response(body, { status });
  }, { preconnect: fetch.preconnect }),
});

test("a PR signal distinguishes a failed read, invalid JSON and a fork from an unmet condition", async () => {
  for (const [github, code, message] of [[rest("bad gateway", 502), 1, "502"], [rest("<html>"), 0, "answered no JSON"],
    [rest("", 0), 124, "timed out"]] as const) {
    expect(await github.pullsByHead("acme/app", "feat/x", "all")).toMatchObject({ ok: false, code });
    const check = await checkSignal("pr acme/app feat/x", noRun, { github });
    expect(check.ok).toBe(false);
    expect(check.error).toContain(message);
  }
  const fork = await checkSignal("pr acme/app feat/x", noRun, prs([pr({ isCrossRepository: true, state: "MERGED" })]));
  expect(fork).toMatchObject({ ok: false, error: `${URL7} comes from a fork; pr signals support same-repo branches only` });
});

test("a GitHub signal whose answer is a warning, nothing, or JSON of the wrong shape is a failed check with an error, never a throw", async () => {
  const cases: [string, string, string][] = [
    ["merged acme/app#7", "warning: cache stale", "answered no JSON"],
    ["merged acme/app#7", "", "answered no JSON"],
    ["merged acme/app#7", "[]", "pull request of the wrong shape"],
    ["closed acme/app#2", "<html>proxy</html>", "answered no JSON"],
    ["pr acme/app feat/x", "{}", "pull request list of the wrong shape"],
  ];
  for (const [signal, out, error] of cases) {
    const c = await checkSignal(signal, noRun, { github: rest(out) });
    expect(c).toMatchObject({ signal, ok: false });
    expect(c.error).toContain(error);
  }
  const all = await checkDone("merged acme/app#7; closed acme/app#2", noRun, { github: rest("warning: cache stale") });
  expect(all.map((c) => c.ok)).toEqual([false, false]);
});

test("a pr Done line is accepted at launch, and a pr signal without a repo is refused", async () => {
  // Its own state: the earlier qa-lane already holds the fake checkout in the shared one.
  const own = withState();
  const deps = depsFor(newWorld(), fakeClock(0), own.dir);
  await expect(adoptLane(deps, { key: "pr-lane", title: "pr", kind: "task", task: 1, briefText: "goal\n", policy: { requiredReport: false }, done: "pr feat/x", pane: "w:p9" })).rejects.toBeInstanceOf(LaunchError);
  const lane = await adoptLane(deps, { key: "pr-lane", title: "pr", kind: "task", task: 1, briefText: "goal\n", policy: { requiredReport: false }, done: "pr acme/app feat/x; closed acme/app#2", pane: "w:p9" });
  expect(lane.done).toBe("pr acme/app feat/x; closed acme/app#2");
  own.done();
});

test("checkDone reports every signal, so one passing signal never hides a failing one", async () => {
  writeFileSync(join(state.dir, "ok.txt"), "x");
  const checks = await checkDone('file ok.txt; command ["false"]', run, io);
  expect(checks.map((c) => c.ok)).toEqual([true, false]);
});
