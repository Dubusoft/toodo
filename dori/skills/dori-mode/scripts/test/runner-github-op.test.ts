import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { GitHubApi, GitHubPull, GitHubTokens } from "../src/github-types.ts";
import { supervisorGitHubOpHandler } from "../src/lane-pr.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { enrollRunner, RunnerAuth, SupervisorAuth } from "../src/runner/auth.ts";
import { RunnerClient } from "../src/runner/client.ts";
import { parseGitHubOpRequest, supervisorGitHubOp } from "../src/runner/github-op.ts";
import { RunnerHub } from "../src/runner/hub.ts";
import { laneCliMain } from "../src/runner/lane-cli.ts";
import { LANE_SOCKET_DIR, laneSocketPath, serveLaneSocket } from "../src/runner/lane-socket.ts";
import { Outbox } from "../src/runner/outbox.ts";
import {
  decodeFrame, encodeFrame, GITHUB_OP_FEATURE, PROTO, RUNNER_CONTROL_TYPES, RUNNER_FEATURES, runnerControl, SUPERVISOR_CONTROL_TYPES,
  supervisorControl,
} from "../src/runner/protocol.ts";
import { acceptRunners, type HubHooks } from "../src/runner/serve.ts";
import { RunnerState } from "../src/runner/state.ts";
import type { Connector, Transport } from "../src/runner/transport.ts";
import { connectUnix, listenUnix } from "../src/runner/unix-transport.ts";
import { realClock } from "../src/run.ts";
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
    const refused = supervisorControl(HEAD, "github.op.result", { rid: RID, ok: false, code: "unavailable", detail: "no App access" });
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
    expect(parseGitHubOpRequest({ op: "push-credential", key: "lane-a", repo: "acme/app", base: "dev" })).toMatchObject({ ok: false });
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
/** Made per run, so the repository holds nothing shaped like a credential. */
const TOKEN = `t-${crypto.randomUUID()}`;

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
 * runner's lane socket with the `githubOp` handler every runner uses. `serveGitHub` false is a supervisor that predates
 * the frames: no `onGitHubOp`, so its hello.ok never says `githubOps`.
 */
const system = async (serveGitHub: boolean) => {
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
  const tokens: GitHubTokens = async (repo, purpose) => ({ ok: true, token: TOKEN, expiresAt: 1_900_000_000_000, installationId: 1, repo, purpose, botLogin: "toodo[bot]" });

  const auth = new SupervisorAuth(supDir, { now: realClock.now });
  const hub = new RunnerHub({ stateDir: supDir, now: realClock.now, monotonic: () => performance.now(), epoch: 2, commit: () => true });
  const listener = listenUnix(join(supDir, "control"));
  const handler = supervisorGitHubOpHandler({
    github, tokens, openLanes: async () => [{ key: "lane-a", done: "pr acme/app feat/x", runner: LABEL }], mergeBase: () => "dev", log,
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
  const stopLane = serveLaneSocket(laneListener, {
    tokenFor: (key, token) => key === "lane-a" && token === "tok-a",
    githubOp: supervisorGitHubOp(() => client),
  }, () => { throw new Error("nothing is published in this test"); }, log);
  cleanups.push(() => { stopLane(); laneListener.close(); });

  const lane = async (args: string[], extra: { readStdin?: () => Promise<string>; readFile?: (path: string) => string } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await laneCliMain(args, {
      env: { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN: "tok-a" }, connect: connectUnix(lanePath),
      out: (l) => { out.push(l); }, err: (l) => { err.push(l); }, ...extra,
    });
    return { code, out, err };
  };
  return { client, lane, wire, logs, created };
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

  test("git-credential get answers with a push token that never crosses the link or the logs in clear", async () => {
    const s = await system(true);
    const got = await s.lane(["git-credential", "get"], { readStdin: async () => "protocol=https\nhost=github.com\npath=acme/app.git\n\n" });
    expect(got).toEqual({ code: 0, out: ["username=x-access-token", `password=${TOKEN}`, "password_expiry_utc=1900000000"], err: [] });
    expect(s.wire.join("").includes(TOKEN)).toBe(false);
    expect(s.logs.join("\n").includes(TOKEN)).toBe(false);

    const other = await s.lane(["git-credential", "get"], { readStdin: async () => "protocol=https\nhost=github.com\npath=acme/other.git\n\n" });
    expect(other.code).toBe(0);
    expect(other.out).toEqual([]);
    expect(other.err[0]).toStartWith("dori git-credential: GITHUB_OP_DENIED");
  });

  test("an older supervisor never gets the frame: the lane CLI says the supervisor is too old", async () => {
    const s = await system(false);
    const reply = await s.client.githubOp({ op: "pr-status", key: "lane-a", repo: "acme/app", head: "feat/x" });
    expect(reply).toMatchObject({ ok: false, code: "RUNNER_GITHUB_OP_OUTDATED" });
    const status = await s.lane(["pr", "status", "--repo", "acme/app", "--head", "feat/x"]);
    expect(status.code).toBe(1);
    expect(status.err[0]).toStartWith("RUNNER_GITHUB_OP_OUTDATED the supervisor is too old for dori pr");
    expect(s.wire.some((line) => line.includes("\"type\":\"github.op\""))).toBe(false);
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
