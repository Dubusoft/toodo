import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { GitHubApi, GitHubPull } from "../src/github-types.ts";
import { supervisorGitHubOpHandler } from "../src/lane-pr.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { enrollRunner, RunnerAuth, SupervisorAuth } from "../src/runner/auth.ts";
import { RunnerClient } from "../src/runner/client.ts";
import type { GitPort } from "../src/runner/git-transport.ts";
import { type GitHubOpReply, type GitHubOpRequest, parseGitHubOpRequest, supervisorGitHubOp } from "../src/runner/github-op.ts";
import { RunnerHub } from "../src/runner/hub.ts";
import { laneCliMain } from "../src/runner/lane-cli.ts";
import { LANE_SOCKET_DIR, laneSocketPath, serveLaneSocket } from "../src/runner/lane-socket.ts";
import { Outbox } from "../src/runner/outbox.ts";
import { DEFAULT_POLICY } from "../src/runner/policy.ts";
import {
  decodeFrame, encodeFrame, GITHUB_OP_FEATURE, PROTO, RUNNER_CONTROL_TYPES, RUNNER_FEATURES, runnerControl, SUPERVISOR_CONTROL_TYPES,
  supervisorControl,
} from "../src/runner/protocol.ts";
import { runnerGitHubOp } from "../src/runner/runner-git-op.ts";
import { acceptRunners, type HubHooks } from "../src/runner/serve.ts";
import { RunnerState } from "../src/runner/state.ts";
import type { Connector, Transport } from "../src/runner/transport.ts";
import { connectUnix, listenUnix } from "../src/runner/unix-transport.ts";
import { realClock, run, type Runner } from "../src/run.ts";
import { withState } from "./fakes.ts";

const HEAD = { runner: "r1", gen: 1, epoch: 1 };
const RID = "0123456789abcdef0123456789abcdef";
const SEALED = { n: "bm9uY2U=", c: "Y2lwaGVydGV4dA==" };
const raw = (value: unknown, from: "runner" | "supervisor") => () => decodeFrame(JSON.stringify(value), from);

describe("github.op frames", () => {
  test("github.op and github.op.result round-trip as control frames, sealed or refused", () => {
    const op = runnerControl(HEAD, "github.op", { rid: RID, sealed: SEALED });
    expect(decodeFrame(encodeFrame(op), "runner")).toEqual(op);
    const ok = supervisorControl(HEAD, "github.op.result", { rid: RID, ok: true, sealed: SEALED });
    expect(decodeFrame(encodeFrame(ok), "supervisor")).toEqual(ok);
    const refused = supervisorControl(HEAD, "github.op.result", { rid: RID, ok: false, code: "GITHUB_AUTH_REQUIRED", detail: "sign gh in" });
    expect(decodeFrame(encodeFrame(refused), "supervisor")).toEqual(refused);
    expect(RUNNER_CONTROL_TYPES).toContain("github.op");
    expect(SUPERVISOR_CONTROL_TYPES).toContain("github.op.result");
    expect(RUNNER_FEATURES).toContain(GITHUB_OP_FEATURE);
  });

  test("nothing of the request travels in clear: a field beside rid and sealed, a missing box and the wrong side are refused", () => {
    const op = runnerControl(HEAD, "github.op", { rid: RID, sealed: SEALED });
    expect(raw({ ...op, body: { ...op.body, repo: "acme/app" } }, "runner")).toThrow("RUNNER_FRAME_INVALID unknown-field body.repo");
    expect(raw({ ...op, body: { rid: RID } }, "runner")).toThrow("RUNNER_FRAME_INVALID missing-field body.sealed");
    expect(raw(op, "supervisor")).toThrow("RUNNER_FRAME_INVALID wrong-direction");
    expect(raw(supervisorControl(HEAD, "github.op.result", { rid: RID, ok: true }), "runner")).toThrow("wrong-direction");
  });

  test("hello.ok carries githubOps", () => {
    const ok = supervisorControl(HEAD, "hello.ok", { proto: PROTO, epoch: 1, eventAck: 0, githubOps: true, githubApp: true });
    expect(decodeFrame(encodeFrame(ok), "supervisor")).toEqual(ok);
  });

  test("a request keeps only the fields its op takes and refuses the rest", () => {
    expect(parseGitHubOpRequest({ op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x" }))
      .toEqual({ ok: true, request: { op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x" } });
    expect(parseGitHubOpRequest({ op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x", title: "t" })).toMatchObject({ ok: false });
    const sha = "a".repeat(40);
    const push = { op: "push", key: "lane-a", repo: "acme/app", head: "feat/x", dir: "/w", sha, lease: "" };
    expect(parseGitHubOpRequest(push)).toEqual({ ok: true, request: push } as never);
    for (const bad of [{ head: undefined }, { dir: "w" }, { sha: "HEAD" }, { sha: sha.slice(1) }, { lease: "main" }, { title: "t" }]) {
      expect(parseGitHubOpRequest({ ...push, ...bad })).toMatchObject({ ok: false });
    }
    expect(parseGitHubOpRequest({ op: "fetch", key: "lane-a", repo: "acme/app", dir: "/w" })).toMatchObject({ ok: true });
    expect(parseGitHubOpRequest({ op: "fetch", key: "lane-a", repo: "acme/app", head: "feat/x" })).toMatchObject({ ok: false });
    expect(parseGitHubOpRequest({ op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x", dir: "/w" })).toMatchObject({ ok: false });
    expect(parseGitHubOpRequest({ op: "pr-create", key: "lane-a", repo: "acme/app", head: "feat/x" })).toMatchObject({ ok: false });
    expect(parseGitHubOpRequest({ op: "pr-create", key: "lane-a", repo: "acme/app", head: "feat/x", title: "t", body: "x".repeat(61 * 1024) }))
      .toMatchObject({ ok: false });
    for (const repo of ["acme", "acme/app/x", "../app", "acme/.."]) {
      expect(parseGitHubOpRequest({ op: "pr-status", key: "lane-a", repo, head: "feat/x" })).toMatchObject({ ok: false });
    }
    expect(parseGitHubOpRequest({ op: "pr-status", key: "lane-a", repo: "acme/app", head: "a:b" })).toMatchObject({ ok: false });
    expect(parseGitHubOpRequest({ op: "merge", key: "lane-a", repo: "acme/app", head: "feat/x" })).toMatchObject({ ok: false });
  });
});

let tmp: ReturnType<typeof withState>;
const cleanups: (() => void)[] = [];
beforeEach(() => { tmp = withState("/tmp"); });
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); tmp.done(); });

const LABEL = "r1";
const HOST = "host-1";
const TITLE = "SECRET-TITLE-wire-check";
const BODY = "PRIVATE-BODY-wire-check";

/** Git without this machine's own configuration. */
const plainGit: Runner = (argv, opts) => run(argv, { ...opts, env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...opts?.env } });

/** A lane checkout on feat/x whose origin names acme/app on GitHub, and the bare repository that stands in for it. */
const checkout = async (root: string) => {
  const dir = join(root, "work", "app");
  const bare = join(root, "remote.git");
  const git = async (...args: string[]): Promise<string> => {
    const r = await plainGit(["git", "-c", "user.name=test", "-c", "user.email=test@example.org", ...args]);
    if (r.code !== 0) throw new Error(r.err);
    return r.out;
  };
  const local = (...args: string[]) => git("-C", dir, ...args);
  await git("init", "--bare", "-b", "main", bare);
  await git("init", "-b", "feat/x", dir);
  await local("remote", "add", "origin", "https://github.com/acme/app.git");
  await local("commit", "--allow-empty", "-m", "base");
  return { dir, bare, git, local };
};

/** Records every line sent and received on `t`. */
const tap = (t: Transport, wire: string[]): Transport => ({
  send: (line) => { wire.push(line); t.send(line); },
  onLine: (handler) => t.onLine((line) => { wire.push(line); handler(line); }),
  onClose: (handler) => t.onClose(handler),
  close: (reason) => { t.close(reason); },
  get open() { return t.open; },
});

const pull = (over: Partial<GitHubPull> = {}): GitHubPull => ({
  number: 12, url: "https://github.com/acme/app/pull/12", state: "OPEN", isDraft: false, title: TITLE, body: BODY, createdAt: "2026-12-01T00:00:00Z",
  headRefName: "feat/x", headRefOid: "c".repeat(40), baseRefName: "dev", isCrossRepository: false, mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN", mergeCommit: null, ...over,
});

/**
 * A supervisor and an enrolled runner over a real unix control socket (the signed handshake and sealed frames), and the
 * runner's lane socket with the `githubOp` handler every runner uses, whose git reaches `bare`. `serveGitHub`
 * false is a supervisor that predates the frames: no `onGitHubOp`, so its hello.ok never says `githubOps`.
 */
const system = async (serveGitHub: boolean, bare?: string) => {
  const supDir = join(tmp.dir, "sup");
  const runnerDir = join(tmp.dir, "t", "runner");
  for (const d of [supDir, runnerDir, join(runnerDir, "sock", LANE_SOCKET_DIR)]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const logs: string[] = [];
  const log = (line: string): void => { logs.push(line); };
  const wire: string[] = [];
  const created: unknown[] = [];
  const github: GitHubApi = fakeGitHubApi({
    pull: async () => ({ ok: true, value: { ...pull(), statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "FAILURE" }] } }),
    pullsByHead: async (_repo, _head, state) => ({ ok: true, value: state === "all" ? [pull()] : [] }),
    createPull: async (repo, request) => { created.push([repo, request]); return { ok: true, value: pull({ number: 13, url: "https://github.com/acme/app/pull/13" }) }; },
    mergePull: async () => { throw new Error("a lane never merges"); },
    issueState: async () => { throw new Error("not used"); },
    closeIssue: async () => { throw new Error("not used"); },
  });

  const auth = new SupervisorAuth(supDir, { now: realClock.now });
  const hub = new RunnerHub({ stateDir: supDir, now: realClock.now, monotonic: () => performance.now(), epoch: 2, commit: () => true });
  const listener = listenUnix(join(supDir, "control"));
  const handler = supervisorGitHubOpHandler({
    github, openLanes: async () => [{ key: "lane-a", done: "pr acme/app feat/x", runner: LABEL }], mergeBase: () => "dev", log,
  });
  const hooks: Omit<HubHooks, "log"> = serveGitHub ? { onGitHubOp: (label, frame, ctx) => { void handler(label, frame, ctx); } } : {};
  const stopAccept = acceptRunners(hub, listener, { auth, log, ...hooks });
  cleanups.push(() => { stopAccept(); listener.close(); hub.close(); auth.close(); });

  const unix = connectUnix(join(supDir, "control"));
  const connect: Connector = async () => tap(await unix(), wire);
  const runnerAuth = new RunnerAuth(runnerDir);
  const enrolled = await enrollRunner({ auth: runnerAuth, connect, code: auth.issueCode(LABEL).code, label: LABEL, hostId: HOST, expectedFingerprint: auth.fingerprint });
  expect(enrolled.ok).toBe(true);
  const state = new RunnerState(runnerDir, { now: realClock.now });
  state.boot();
  const outbox = new Outbox(runnerDir, { now: realClock.now });
  const client = new RunnerClient({ label: LABEL, hostId: HOST }, { connect, outbox, state, clock: realClock, auth: runnerAuth, log });
  expect(await client.connectOnce()).toMatchObject({ ok: true });
  cleanups.push(() => { client.rehello(); outbox.close(); state.close(); });

  const lanePath = laneSocketPath(runnerDir);
  const laneListener = listenUnix(lanePath);
  const githubOp = runnerGitHubOp({
    authorize: supervisorGitHubOp(() => client), policy: { ...DEFAULT_POLICY, allowedRoots: [join(tmp.dir, "work")] },
    git: { run: plainGit, dir: join(runnerDir, "git") }, realpath: realpathSync, log, urlOf: () => bare,
  });
  const stopLane = serveLaneSocket(laneListener, {
    tokenFor: (key, token) => key === "lane-a" && token === "tok-a", githubOp,
  }, () => { throw new Error("nothing is published in this test"); }, log);
  cleanups.push(() => { stopLane(); laneListener.close(); });

  const lane = async (args: string[], extra: { readStdin?: () => Promise<string>; readFile?: (path: string) => string; run?: Runner } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await laneCliMain(args, {
      env: { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN: "tok-a" }, connect: connectUnix(lanePath),
      out: (l) => { out.push(l); }, err: (l) => { err.push(l); }, ...extra,
    });
    return { code, out, err };
  };
  return { client, lane, wire, logs, created, githubOp };
};

describe("routing through the runner and the supervisor", () => {
  test("dori pr create and status reach the supervisor sealed and print its receipts", async () => {
    const s = await system(true);
    const made = await s.lane(["pr", "create", "--repo", "acme/app", "--head", "feat/x", "--base", "dev", "--title", TITLE, "--body-file", "/b.md"], {
      readFile: (path) => { if (path === "/b.md") return BODY; throw new Error("ENOENT"); },
    });
    expect(made).toMatchObject({ code: 0, err: [] });
    expect(JSON.parse(made.out[0] as string)).toEqual({
      repo: "acme/app", number: 13, url: "https://github.com/acme/app/pull/13", head: "feat/x", headSha: "c".repeat(40), base: "dev",
    });
    expect(s.created).toEqual([["acme/app", { head: "feat/x", base: "dev", title: TITLE, body: BODY }]]);

    const status = await s.lane(["pr", "status", "--repo", "acme/app", "--head", "feat/x"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out[0] as string)).toEqual({
      repo: "acme/app", number: 12, url: "https://github.com/acme/app/pull/12", state: "OPEN", headSha: "c".repeat(40), checks: "failing",
    });
    expect(s.wire.some((line) => line.includes("\"type\":\"github.op\""))).toBe(true);
    for (const text of [TITLE, BODY, "feat/x"]) expect(s.wire.join("").includes(text)).toBe(false);
    expect(s.logs.join("\n")).not.toMatch(new RegExp(`${TITLE}|${BODY}`));
  });

  test("dori git push and fetch move commits between the lane's checkout and the repo of its Done signal", async () => {
    const { dir, bare, git, local } = await checkout(tmp.dir);
    const s = await system(true, bare);
    const lane = (...args: string[]) => s.lane(["git", ...args], { run: (argv, opts) => plainGit(argv, { ...opts, cwd: dir }) });
    const first = await local("rev-parse", "HEAD");
    expect(await lane("push")).toEqual({ code: 0, out: [JSON.stringify({ repo: "acme/app", head: "feat/x", sha: first })], err: [] });
    expect(await git("-C", bare, "rev-parse", "refs/heads/feat/x")).toBe(first);

    await local("commit", "--amend", "--allow-empty", "-m", "rewritten");
    const rewritten = await local("rev-parse", "HEAD");
    const refused = await lane("push");
    expect(refused).toMatchObject({ code: 1, out: [] });
    expect(refused.err).toHaveLength(1);
    expect(refused.err[0]).toMatch(/^GITHUB_OP_FAILED .*rejected/);
    expect((await lane("push", "--force-with-lease")).code).toBe(0);
    expect(await git("-C", bare, "rev-parse", "refs/heads/feat/x")).toBe(rewritten);

    // A repeat of a forced push whose answer was lost: the branch is at the commit already, past the stale lease.
    const push = { op: "push", key: "lane-a", repo: "acme/app", head: "feat/x", dir, sha: rewritten, lease: first } as const;
    expect(await s.githubOp(push)).toEqual({ ok: true, result: { repo: "acme/app", head: "feat/x", sha: rewritten } });

    await git("-C", bare, "update-ref", "refs/heads/dev", rewritten);
    expect(await lane("fetch")).toEqual({ code: 0, out: [JSON.stringify({ repo: "acme/app" })], err: [] });
    expect(await local("rev-parse", "refs/remotes/origin/dev")).toBe(rewritten);

    for (const args of [["push", "--repo", "acme/other"], ["push", "--head", "dev"], ["fetch", "--repo", "acme/other"]]) {
      const denied = await lane(...args);
      expect(denied.code).toBe(1);
      expect(denied.err[0]).toStartWith("GITHUB_OP_DENIED ");
    }
    expect(s.logs.filter((l) => l.startsWith("LANE_GIT_OP "))).toEqual([
      "LANE_GIT_OP lane=lane-a op=push repo=acme/app outcome=ok", "LANE_GIT_OP lane=lane-a op=push repo=acme/app outcome=GITHUB_OP_FAILED",
      "LANE_GIT_OP lane=lane-a op=push repo=acme/app outcome=ok", "LANE_GIT_OP lane=lane-a op=push repo=acme/app outcome=ok",
      "LANE_GIT_OP lane=lane-a op=fetch repo=acme/app outcome=ok",
      "LANE_GIT_OP lane=lane-a op=push repo=acme/other outcome=GITHUB_OP_DENIED", "LANE_GIT_OP lane=lane-a op=push repo=acme/app outcome=GITHUB_OP_DENIED",
      "LANE_GIT_OP lane=lane-a op=fetch repo=acme/other outcome=GITHUB_OP_DENIED",
    ]);
  });

  test("an older runner's push-credential is refused with how to update that runner", async () => {
    const s = await system(true);
    const reply = await s.client.githubOp({ op: "push-credential", key: "lane-a", repo: "acme/app" } as unknown as GitHubOpRequest);
    expect(reply).toMatchObject({ ok: false, code: "GITHUB_OP_BAD_REQUEST" });
    expect(reply.ok ? "" : reply.detail).toContain(`dori runner install --machine ${LABEL}`);
  });

  test("an older supervisor never gets the frame: the lane CLI says the supervisor is too old", async () => {
    const s = await system(false);
    // Asked without a link, the request waits for it and only then learns what this supervisor serves.
    s.client.rehello();
    expect(s.client.connected).toBe(false);
    const waiting = s.client.githubOp({ op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x" });
    expect(await s.client.connectOnce()).toMatchObject({ ok: true });
    expect(await waiting).toMatchObject({ ok: false, code: "RUNNER_GITHUB_OP_OUTDATED" });
    const status = await s.lane(["pr", "status", "--repo", "acme/app", "--head", "feat/x"]);
    expect(status.code).toBe(1);
    expect(status.err[0]).toStartWith("RUNNER_GITHUB_OP_OUTDATED the supervisor is too old for dori pr");
    expect(s.wire.some((line) => line.includes("\"type\":\"github.op\""))).toBe(false);
  });
});

describe("a push or fetch on the runner", () => {
  /** `runnerGitHubOp` over a checkout, with the supervisor's answer given; records its requests and each URL built. */
  const runner = async (answer: GitHubOpReply, git: Runner = plainGit) => {
    const world = await checkout(tmp.dir);
    const asked: GitHubOpRequest[] = [];
    const urls: string[][] = [];
    const port: GitPort = { run: git, dir: join(tmp.dir, "git") };
    const op = runnerGitHubOp({
      authorize: async (request) => { asked.push(request); return answer; }, policy: { ...DEFAULT_POLICY, allowedRoots: [join(tmp.dir, "work")] },
      git: port, realpath: realpathSync, log: () => {}, urlOf: (origin, repo) => { urls.push([origin, repo]); return world.bare; },
    });
    const sha = await world.local("rev-parse", "HEAD");
    const push: GitHubOpRequest = { op: "push", key: "lane-a", repo: "acme/app", head: "feat/x", dir: world.dir, sha };
    return { ...world, op, asked, urls, sha, push };
  };
  const GRANT: GitHubOpReply = { ok: true, result: { repo: "acme/app", head: "feat/x" } };

  test("the grant, not the lane, names the repo and branch, and the checkout stays on this machine", async () => {
    const w = await runner(GRANT);
    expect(await w.op({ ...w.push, repo: "evil/other", head: "main" })).toEqual({ ok: true, result: { repo: "acme/app", head: "feat/x", sha: w.sha } });
    expect(w.asked).toEqual([{ op: "push", key: "lane-a", repo: "evil/other", head: "main" }]);
    expect(w.urls).toEqual([["https://github.com/acme/app.git", "acme/app"]]);
    expect(await w.git("-C", w.bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/feat/x");
  });

  test("a checkout, or its git directory, outside allowedRoots is refused before any transfer", async () => {
    const w = await runner(GRANT);
    const outside = join(tmp.dir, "hidden");
    await w.git("init", outside);
    const linked = join(tmp.dir, "work", "linked");
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), `gitdir: ${join(outside, ".git")}\n`);
    for (const dir of [outside, linked]) expect(await w.op({ ...w.push, dir })).toMatchObject({ ok: false, code: "GITHUB_OP_DENIED" });
    expect(w.urls).toEqual([]);
  });

  test("a git sign-in failure is GITHUB_AUTH_REQUIRED with the fix, without git's own output", async () => {
    const w = await runner(GRANT, async (argv, opts) => argv.includes("push")
      ? { code: 128, out: "", err: "helper said hunter2\nfatal: could not read Username for 'https://github.com'" } : plainGit(argv, opts));
    const reply = await w.op(w.push);
    expect(reply).toMatchObject({ ok: false, code: "GITHUB_AUTH_REQUIRED" });
    expect(reply.ok ? "" : reply.detail).toContain("gh auth login");
    expect(JSON.stringify(reply)).not.toContain("hunter2");
  });

  test("a supervisor that does not know the op must be updated", async () => {
    const w = await runner({ ok: false, code: "GITHUB_OP_BAD_REQUEST", detail: "op must be one of pr-create, pr-status" });
    const reply = await w.op(w.push);
    expect(reply).toMatchObject({ ok: false, code: "RUNNER_GITHUB_OP_OUTDATED" });
    expect(reply.ok ? "" : reply.detail).toContain("dori update");
  });
});

describe("hello negotiation", () => {
  /** The `hello.ok` body an unauthenticated supervisor answers to a hello with `features`. */
  const helloOk = async (features: string[] | undefined, onGitHubOp: boolean): Promise<Record<string, unknown>> => {
    const supDir = join(tmp.dir, `neg-${features?.join("+") ?? "none"}-${String(onGitHubOp)}`);
    mkdirSync(supDir, { recursive: true, mode: 0o700 });
    const hub = new RunnerHub({ stateDir: supDir, now: realClock.now, monotonic: () => performance.now(), epoch: 2, commit: () => true });
    const listener = listenUnix(join(supDir, "control"));
    const stop = acceptRunners(hub, listener, { log: () => {}, ...(onGitHubOp ? { onGitHubOp: () => {} } : {}) });
    cleanups.push(() => { stop(); listener.close(); hub.close(); });
    const link = await connectUnix(join(supDir, "control"))();
    cleanups.push(() => { link.close("done"); });
    const answer = new Promise<string>((resolve) => { link.onLine(resolve); });
    link.send(encodeFrame(runnerControl({ runner: LABEL, gen: 1, epoch: 0 }, "hello", {
      proto: PROTO, gen: 1, label: LABEL, hostId: HOST, cmdAck: 0, ...(features ? { features } : {}),
    })));
    const frame = decodeFrame(await answer, "supervisor");
    expect(frame.type).toBe("hello.ok");
    return frame.body as Record<string, unknown>;
  };

  test("only a runner announcing the feature, to a supervisor serving the frames, is told githubOps", async () => {
    expect((await helloOk([GITHUB_OP_FEATURE], true)).githubOps).toBe(true);
    // An older runner announces no such feature: its hello.ok carries no field it would refuse.
    expect(await helloOk(undefined, true)).not.toHaveProperty("githubOps");
    expect(await helloOk(["lane-answer-v1"], true)).not.toHaveProperty("githubOps");
    expect(await helloOk([GITHUB_OP_FEATURE], false)).not.toHaveProperty("githubOps");
  });

  test("githubApp always goes beside githubOps, and only to a runner it says githubOps to", async () => {
    // Runners from before the App-only integration read githubApp to withhold GitHub tokens from their lanes.
    expect(await helloOk([GITHUB_OP_FEATURE], true)).toMatchObject({ githubOps: true, githubApp: true });
    expect(await helloOk(undefined, true)).not.toHaveProperty("githubApp");
    expect(await helloOk(["lane-answer-v1"], true)).not.toHaveProperty("githubApp");
    expect(await helloOk([GITHUB_OP_FEATURE], false)).not.toHaveProperty("githubApp");
  });
});
