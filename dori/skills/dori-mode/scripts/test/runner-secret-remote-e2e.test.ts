import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SecretStoreError } from "../src/secret-store.ts";
import { enrollRunner, RunnerAuth, SupervisorAuth } from "../src/runner/auth.ts";
import { RunnerClient } from "../src/runner/client.ts";
import { RunnerHub } from "../src/runner/hub.ts";
import { laneCliMain } from "../src/runner/lane-cli.ts";
import { LANE_SOCKET_DIR, laneSocketPath, serveLaneSocket } from "../src/runner/lane-socket.ts";
import { laneSecretIdentity } from "../src/runner/main.ts";
import { Outbox } from "../src/runner/outbox.ts";
import { remoteSecretGranter } from "../src/runner/remote-secrets.ts";
import { supervisorGranter, supervisorSecretHandler } from "../src/runner/secret-serve.ts";
import { acceptRunners } from "../src/runner/serve.ts";
import { RunnerState } from "../src/runner/state.ts";
import type { Connector, Transport } from "../src/runner/transport.ts";
import { connectUnix, listenUnix } from "../src/runner/unix-transport.ts";
import { realClock } from "../src/run.ts";
import { withState } from "./fakes.ts";

/**
 * The whole remote secret path with real parts: enrollment and the signed handshake (SupervisorAuth/RunnerAuth) over
 * a real unix socket into `acceptRunners` with `supervisorSecretHandler`, a real `RunnerClient` with real state and
 * outbox files, the real lane socket with `remoteSecretGranter`, and `dori secret env` / `dori secret exec` with real child processes.
 * Only the registry, the store are fakes. Every line on the runner<->supervisor link, every log
 * line and every file under both state directories is checked for the throwaway value.
 */

const LABEL = "r1";
const HOST = "host-1";
const VALUE = "dori-test-throwaway-123";
/** The supervisor's registry: lane-b exists but belongs to another runner. */
const OWNERS: Record<string, string> = { "lane-a": LABEL, "lane-b": "r2" };
const TOKENS: Record<string, string> = { "lane-a": "token-a-0123456789", "lane-b": "token-b-0123456789" };

let tmp: ReturnType<typeof withState>;
const cleanups: (() => void)[] = [];
beforeEach(() => { tmp = withState("/tmp"); });
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); tmp.done(); });

/** Records every line sent and received on `t`: the exact text the socket carries (one frame per line). */
const tap = (t: Transport, wire: string[]): Transport => ({
  send: (line) => { wire.push(line); t.send(line); },
  onLine: (handler) => t.onLine((line) => { wire.push(line); handler(line); }),
  onClose: (handler) => t.onClose(handler),
  close: (reason) => { t.close(reason); },
  get open() { return t.open; },
});

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []));

/** Supervisor and enrolled remote-style runner over the control socket, plus the runner's lane socket. */
const system = async (store: Record<string, string> = { API_TOKEN: VALUE, OTHER_TOKEN: VALUE }, opts: { readonly githubApp?: boolean } = {}) => {
  const supDir = join(tmp.dir, "sup");
  const toodoHome = join(tmp.dir, "t");
  const runnerDir = join(toodoHome, "runner");
  for (const d of [supDir, runnerDir, join(runnerDir, "sock", LANE_SOCKET_DIR), join(tmp.dir, "lane")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const logs: string[] = [];
  const log = (line: string): void => { logs.push(line); };
  const wire: string[] = [];

  const auth = new SupervisorAuth(supDir, { now: realClock.now });
  const hub = new RunnerHub({ stateDir: supDir, now: realClock.now, monotonic: () => performance.now(), epoch: 2, commit: () => true });
  const controlPath = join(supDir, "control");
  const listener = listenUnix(controlPath);
  const handled: Promise<void>[] = [];
  const handler = supervisorSecretHandler({
    laneOwner: (key) => OWNERS[key],
    runnerUnsandboxed: () => false,
    granter: supervisorGranter({
      store: { readAll: async () => new Map(Object.entries(store)), read: async (name) => { if (!Object.hasOwn(store, name)) throw new SecretStoreError("SECRET_MISSING", `SECRET_MISSING ${name}`); return store[name] as string; } },
      ...(opts.githubApp ? { githubApp: true } : {}),
    }),
    ...(opts.githubApp ? { githubApp: true } : {}),
    log,
  });
  const stopAccept = acceptRunners(hub, listener, { auth, log, onSecret: (label, frame, ctx) => { handled.push(handler(label, frame, ctx)); } });
  cleanups.push(() => { stopAccept(); listener.close(); hub.close(); auth.close(); });

  const unix = connectUnix(controlPath);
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
  const masked: string[] = [];
  /** The remote runner's own environment, where its granter records the supervisor's App mode. */
  const runnerEnv: Record<string, string | undefined> = {};
  let profile = "default";
  const stopLane = serveLaneSocket(laneListener, {
    tokenFor: (key, token) => TOKENS[key] === token,
    secretLane: (key) => laneSecretIdentity({ key, tokenHash: key, profile, mode: "task", pane: "1", tab: "", cwd: tmp.dir, startedAt: 0, model: "", hcInstance: "test" }),
    secrets: remoteSecretGranter({ client, laneRepo: async () => undefined, log, onGranted: (v) => { masked.push(...v); }, env: runnerEnv }),
  }, () => { throw new Error("nothing is published in this test"); }, log);
  cleanups.push(() => { stopLane(); laneListener.close(); });

  /** Pull the environment as the authenticated lane. */
  const lane = async (key: string, token: string, env: Record<string, string> = {}) => {
    const tokenFile = join(tmp.dir, "lane", `${key}.token`);
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    const out: string[] = [];
    const err: string[] = [];
    const code = await laneCliMain(["secret", "env"], {
      env: { PATH: process.env.PATH, DORI_LANE_KEY: key, DORI_LANE_TOKEN_FILE: tokenFile, DORI_SECRET_ENV_LOAD: "1", ...env },
      connect: connectUnix(lanePath), out: (l) => { out.push(l); }, err: (l) => { err.push(l); }, runnerDir,
    });
    logs.push(...err);
    return { code, out, err };
  };

  const exec = async (command: string, env: Record<string, string> = {}) => {
    const cli = join(import.meta.dir, "../src/runner/bin.ts");
    const child = Bun.spawn([process.execPath, cli, "secret", "exec", "--", "/bin/sh", "-c", command], {
      cwd: tmp.dir, env: { HOME: tmp.dir, TOODO_HOME: toodoHome, DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN: TOKENS["lane-a"], ...env },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  };

  /** Nothing anywhere carries the value: the wire, every log line, every file of both sides (sqlite, WAL, keys). */
  const leakCheck = async (...canaries: string[]): Promise<void> => {
    await Promise.all(handled);
    expect(wire.length).toBeGreaterThan(0);
    for (const value of [VALUE, ...canaries]) {
      const escaped = JSON.stringify(value).slice(1, -1);
      for (const text of [wire.join("\n"), logs.join("\n")]) {
        expect(text.includes(value) || text.includes(escaped)).toBe(false);
      }
      for (const file of [...filesUnder(runnerDir), ...filesUnder(supDir)]) {
        if (!statSync(file).isFile()) continue;
        const bytes = readFileSync(file);
        expect(bytes.includes(value) || bytes.includes(escaped)).toBe(false);
      }
    }
  };
  return { lane, exec, review: () => { profile = "review"; }, leakCheck, wire, logs, masked, handled, runnerDir, supDir, runnerEnv };
};

const secretFrames = (wire: readonly string[], type: string) => wire.map((l) => JSON.parse(l) as { type: string; body: Record<string, unknown> }).filter((f) => f.type === type);

describe("remote secrets end to end", () => {
  test("only GH_TOKEN reaches the lane environment, every value is masked, and only sealed boxes cross the link", async () => {
    const s = await system({ GH_TOKEN: VALUE, OTHER_TOKEN: VALUE });
    const result = await s.lane("lane-a", TOKENS["lane-a"]!);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out).toEqual([`export GH_TOKEN='${VALUE}'`, "export DORI_SECRET_NAMES='GH_TOKEN'"]);
    const child = Bun.spawn(["sh", "-c", result.out.join("\n") + `; sh -c 'test "$GH_TOKEN" = "$EXPECTED" && test -z "\${OTHER_TOKEN+x}"'`], { env: { ...process.env, EXPECTED: VALUE }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(0);
    expect(secretFrames(s.wire, "secret.get")[0]?.body).toMatchObject({ key: "lane-a", names: [] });
    expect(secretFrames(s.wire, "secret.value")[0]?.body).toMatchObject({ ok: true, sealed: { n: expect.any(String), c: expect.any(String) } });
    expect(s.masked).toEqual([VALUE, VALUE]);
    await s.leakCheck();
  });

  test("in App mode no GitHub token reaches the lane, its names or an exec child, and the runner learns App mode", async () => {
    const s = await system({ GH_TOKEN: VALUE, GITHUB_TOKEN: VALUE, GH_ENTERPRISE_TOKEN: VALUE, OTHER_TOKEN: "other-throwaway" }, { githubApp: true });
    const app = { DORI_GITHUB_APP: "1" };
    const result = await s.lane("lane-a", TOKENS["lane-a"]!, app);
    expect(result).toEqual({ code: 0, out: ["export DORI_SECRET_NAMES=''"], err: [] });
    expect(s.runnerEnv).toEqual(app);
    // Neither the grant the supervisor seals nor the runner's mask ever holds a GitHub token.
    expect(s.masked).toEqual(["other-throwaway"]);
    expect(await s.exec('test -z "${GH_TOKEN+x}${GITHUB_TOKEN+x}${GH_ENTERPRISE_TOKEN+x}${github_token+x}" || exit 99; printf "%s" "$OTHER_TOKEN"',
      { ...app, GH_TOKEN: "inherited-gh", GITHUB_TOKEN: "inherited-github", github_token: "inherited-lower" })).toEqual({ code: 0, out: "***", err: "" });
    await s.leakCheck();
  });

  test("secret exec refreshes and revokes through sealed grants without leaking wire, logs or state", async () => {
    const store: Record<string, string> = {};
    const replacement = "remote throwaway 'quote'\nreplacement";
    const s = await system(store);
    store.API_TOKEN = VALUE;
    expect(await s.exec('test "$API_TOKEN" = "$EXPECTED" || exit 99; printf "%s" "$API_TOKEN"; printf "%s" "$API_TOKEN" >&2; exit 17', { EXPECTED: VALUE }))
      .toEqual({ code: 17, out: "***", err: "***" });

    store.API_TOKEN = replacement;
    expect(await s.exec('test "$API_TOKEN" = "$EXPECTED" || exit 99; printf "%s|%s" "$API_TOKEN" "$OLD"',
      { API_TOKEN: VALUE, OLD: VALUE, EXPECTED: replacement })).toEqual({ code: 0, out: "***|***", err: "" });

    delete store.API_TOKEN;
    expect(await s.exec('test "${API_TOKEN+x}" = "" || exit 99; printf "%s" "$OLD" >&2',
      { API_TOKEN: replacement, OLD: replacement })).toEqual({ code: 0, out: "", err: "***" });

    s.review();
    expect(await s.exec('printf "ran"; exit 99')).toEqual({ code: 1, out: "", err: "RUNNER_SECRET_EXEC_REFUSED\n" });
    expect(secretFrames(s.wire, "secret.get")).toHaveLength(3);
    expect(secretFrames(s.wire, "secret.value").map((frame) => frame.body.sealed)).toEqual([
      expect.objectContaining({ c: expect.any(String) }), expect.objectContaining({ c: expect.any(String) }), expect.objectContaining({ c: expect.any(String) }),
    ]);
    await s.leakCheck(replacement);
  });

  test("another lane's token is RUNNER_LANE_AUTH_FAILED and nothing reaches the supervisor", async () => {
    const s = await system();
    const marker = join(tmp.dir, "ran");
    const run = await s.lane("lane-a", TOKENS["lane-b"] as string);
    expect(run.code).toBe(1);
    expect(run.err).toEqual(["RUNNER_LANE_AUTH_FAILED not lane-a's lane token"]);
    expect(existsSync(marker)).toBe(false);
    expect(secretFrames(s.wire, "secret.get")).toEqual([]);
    await s.leakCheck();
  });

  test("a lane the registry gives to another runner is refused by the supervisor as forged", async () => {
    const s = await system();
    const marker = join(tmp.dir, "ran");
    const run = await s.lane("lane-b", TOKENS["lane-b"] as string);
    expect(run.code).toBe(1);
    expect(run.err).toEqual([`RUNNER_SECRET_DENIED lane-b is not a lane of runner ${LABEL}`]);
    expect(existsSync(marker)).toBe(false);
    expect(s.logs).toContain(`RUNNER_FORGED_SECRET runner=${LABEL} key=lane-b`);
    await s.leakCheck();
  });
});
