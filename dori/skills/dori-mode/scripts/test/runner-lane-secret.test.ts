import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SecretStore } from "../src/secret-store.ts";
import { secretGranter } from "../src/runner/secret-grant.ts";
import { withState } from "./fakes.ts";
import { laneCliMain } from "../src/runner/lane-cli.ts";
import { laneSocketPath, type LaneSocketLanes, serveLaneSocket } from "../src/runner/lane-socket.ts";
import { laneSecretIdentity } from "../src/runner/main.ts";
import { REVIEW_PROFILE, type LaneRecord } from "../src/runner/lanes.ts";
import { listenUnix } from "../src/runner/unix-transport.ts";
import type { RunnerEventType } from "../src/runner/protocol.ts";
import type { Connector, Transport } from "../src/runner/transport.ts";
import { memoryNetwork } from "./support/memory-transport.ts";
import { secretAuditFile } from "../src/runner/secret-audit.ts";

const VALUE = "dori-test-throwaway-123";
const env = { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN: "tok-a", PATH: "/bin" };
/** The launch line's environment for its one `secret env` call. */
const launch = { ...env, DORI_SECRET_ENV_LOAD: "1" };

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, deps: { out: (l: string) => { out.push(l); }, err: (l: string) => { err.push(l); } } };
};

const socket = (secrets?: LaneSocketLanes["secrets"], secretRun?: LaneSocketLanes["secretRun"], extra: Partial<LaneSocketLanes> = {}) => {
  const net = memoryNetwork();
  const published: [RunnerEventType, unknown][] = [];
  const logs: string[] = [];
  const lanes: LaneSocketLanes = { tokenFor: (key, token) => (key === "lane-a" && token === "tok-a") || (key === "lane-b" && token === "tok-b"), ...(secrets ? { secrets } : {}), ...(secretRun ? { secretRun } : {}), ...extra };
  serveLaneSocket(net.listener, lanes, (type, body) => { published.push([type, body]); }, (l) => { logs.push(l); });
  // The in-memory link delivers on pump(); the reply is async here, so the connector pumps again after the microtasks settle.
  const connect: Connector = async () => {
    const link = await net.connect();
    const pair = net.pairs.at(-1) as (typeof net.pairs)[number];
    return {
      send: (line) => { link.send(line); pair.pump(); void (async () => { for (let i = 0; i < 10; i++) { await Promise.resolve(); pair.pump(); } })(); },
      onLine: (h) => link.onLine(h), onClose: (h) => link.onClose(h), close: (reason) => { link.close(reason); },
      get open() { return link.open; },
    } satisfies Transport;
  };
  return { connect, published, logs };
};

test("env exports only GH_TOKEN and GITHUB_TOKEN with POSIX quoting and no names in the request", async () => {
  const calls: string[] = [];
  const CANARY = "dori-test-canary-not-exported-456";
  const values = { GH_TOKEN: VALUE, GITHUB_TOKEN: "it's $safe;\nsecond line", API_TOKEN: CANARY };
  const sock = socket(async (key) => { calls.push(key); return { ok: true, values }; });
  const r = io();
  expect(await laneCliMain(["secret", "env"], { env: launch, connect: sock.connect, ...r.deps })).toBe(0);
  expect(calls).toEqual(["lane-a"]);
  expect(r.out).toEqual([`export GH_TOKEN='${VALUE}'`, "export GITHUB_TOKEN='it'\\''s $safe;\nsecond line'", "export DORI_SECRET_NAMES='GH_TOKEN,GITHUB_TOKEN'"]);
  expect(r.out.join("\n").includes(CANARY)).toBe(false);
  expect(r.err).toEqual([]);
  expect(sock.published).toEqual([]);
  expect(sock.logs).toEqual([]);
  const child = Bun.spawn(["sh", "-c", r.out.join("\n") + '; printf "%s" "$GITHUB_TOKEN"'], { env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(await new Response(child.stdout).text()).toBe(values.GITHUB_TOKEN);
  expect(await child.exited).toBe(0);
  // The launch line's eval leaves no other value for env in the agent's shell to list (compared as booleans only).
  const shell = Bun.spawn(["sh", "-c", 'eval "$1"; test -z "${API_TOKEN+x}" || exit 99; env', "sh", r.out.join("\n")], { env: { PATH: process.env.PATH ?? "/bin" }, stdout: "pipe", stderr: "pipe" });
  const listed = await new Response(shell.stdout).text();
  expect(await shell.exited).toBe(0);
  expect(listed.includes(CANARY)).toBe(false);
  expect(listed.includes(VALUE)).toBe(true);
});

test("names lists every stored name on stdout and no value", async () => {
  const sock = socket(async () => ({ ok: true, values: { OTHER_KEY: `${VALUE}-2`, API_TOKEN: VALUE } }));
  const r = io();
  expect(await laneCliMain(["secret", "names"], { env, connect: sock.connect, ...r.deps })).toBe(0);
  expect(r.out).toEqual(["API_TOKEN", "OTHER_KEY"]);
  expect(r.err).toEqual([]);
  expect([...r.out, ...r.err].join("\n").includes(VALUE)).toBe(false);
  expect(sock.published).toEqual([]);
  expect(sock.logs).toEqual([]);
  let connects = 0;
  const counting: Connector = async () => { connects++; throw new Error("unused"); };
  for (const args of [["secret", "names", "A"], ["secret", "names", "env"]]) {
    const u = io();
    expect(await laneCliMain(args, { env, connect: counting, ...u.deps })).toBe(2);
    expect(u.out).toEqual([]);
    expect(u.err[0]).toStartWith("usage: dori secret names");
  }
  expect(connects).toBe(0);
});

test("env refusals and failures print only code and detail to stderr", async () => {
  for (const grant of [undefined, async () => ({ ok: false as const, code: "RUNNER_SECRET_DENIED", detail: "unsandboxed" }), async () => { throw new Error("unreadable"); }]) {
    const sock = socket(grant);
    const r = io();
    expect(await laneCliMain(["secret", "env"], { env, connect: sock.connect, ...r.deps })).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err[0]).toMatch(/^RUNNER_SECRET_(UNSUPPORTED|DENIED|FAILED) /);
  }
});

test("env without the launch marker prints no value, only the stored names on stderr", async () => {
  const sock = socket(async () => ({ ok: true, values: { API_TOKEN: VALUE, OTHER_KEY: `${VALUE}-2` } }));
  for (const marker of [undefined, "", "0", "yes"]) {
    const r = io();
    const lane = marker === undefined ? env : { ...env, DORI_SECRET_ENV_LOAD: marker };
    expect(await laneCliMain(["secret", "env"], { env: lane, connect: sock.connect, ...r.deps })).toBe(2);
    expect(r.out).toEqual([]);
    expect(r.err).toHaveLength(1);
    expect(r.err[0]).toStartWith("SECRET_ENV_VALUES_WITHHELD ");
    expect(r.err[0]).toEndWith("Stored names: API_TOKEN, OTHER_KEY");
    expect(r.err[0]).not.toContain(VALUE);
  }
});

test("env refuses a terminal stdout before reading any values", async () => {
  let called = false;
  const sock = socket(async () => { called = true; return { ok: true, values: { API_TOKEN: VALUE } }; });
  const r = io();
  expect(await laneCliMain(["secret", "env"], { env, connect: sock.connect, stdoutIsTTY: true, ...r.deps })).toBe(2);
  expect(called).toBe(false);
  expect(r.out).toEqual([]);
  expect(r.err).toHaveLength(1);
  expect(r.err[0]).toStartWith("SECRET_ENV_TTY_REFUSED ");
  expect(r.err[0]).not.toContain(VALUE);
});

test("env rejects another lane token before reading any values", async () => {
  let called = false;
  const sock = socket(async () => { called = true; return { ok: true, values: {} }; });
  const r = io();
  expect(await laneCliMain(["secret", "env"], { env: { ...env, DORI_LANE_TOKEN: "tok-b" }, connect: sock.connect, ...r.deps })).toBe(1);
  expect(called).toBe(false);
  expect(r.out).toEqual([]);
  expect(r.err).toEqual(["RUNNER_LANE_AUTH_FAILED not lane-a's lane token"]);
});

test("env rejects arguments before contacting the runner", async () => {
  let connected = false;
  for (const args of [["secret"], ["secret", "env", "A"], ["secret", "list"]]) {
    const r = io();
    expect(await laneCliMain(args, { env, connect: async () => { connected = true; throw new Error("unused"); }, ...r.deps })).toBe(2);
  }
  expect(connected).toBe(false);
});

/** Sends one raw request line on the socket and returns the parsed reply. */
const ask = async (sock: ReturnType<typeof socket>, body: object): Promise<Record<string, unknown>> => {
  const replies: string[] = [];
  const link = await sock.connect();
  link.onLine((l) => { replies.push(l); });
  link.send(`${JSON.stringify(body)}\n`);
  for (let i = 0; i < 20 && !replies.length; i++) await Promise.resolve();
  return JSON.parse(replies[0] ?? "{}") as Record<string, unknown>;
};

const ran = { ok: true, exitCode: 3, stdout: "out [REDACTED:API_TOKEN]\n", stderr: "err\n", truncated: false } as const;

test("secret-run: the verb runs the op for the token's lane and replies with exit code and output, logging neither", async () => {
  const calls: string[][] = [];
  const sock = socket(undefined, async (key, op) => { calls.push([key, op]); return ran; });
  expect(await ask(sock, { kind: "secret-run", key: "lane-a", token: "tok-a", op: "deploy" })).toEqual(ran);
  expect(calls).toEqual([["lane-a", "deploy"]]);
  expect(sock.logs).toEqual([]);
  expect(sock.published).toEqual([]);
});

test("secret-run: the token is checked before op; a bad op is BAD_REQUEST; no runner support is UNSUPPORTED", async () => {
  let called = 0;
  const sock = socket(undefined, async () => { called++; return ran; });
  expect(await ask(sock, { kind: "secret-run", key: "lane-a", token: "tok-b", op: "Not An Op" })).toMatchObject({ ok: false, code: "RUNNER_LANE_AUTH_FAILED" });
  expect(sock.logs).toEqual(["RUNNER_LANE_AUTH_FAILED key=lane-a verb=secret-run"]);
  for (const op of ["Deploy", "1x", "", "a".repeat(65), 7, undefined]) {
    expect(await ask(sock, { kind: "secret-run", key: "lane-a", token: "tok-a", op })).toMatchObject({ ok: false, code: "RUNNER_LANE_BAD_REQUEST" });
  }
  expect(called).toBe(0);
  expect(await ask(socket(), { kind: "secret-run", key: "lane-a", token: "tok-a", op: "deploy" })).toMatchObject({ ok: false, code: "RUNNER_SECRET_UNSUPPORTED" });
  const throwing = socket(undefined, async () => { throw new Error("boom"); });
  expect(await ask(throwing, { kind: "secret-run", key: "lane-a", token: "tok-a", op: "deploy" })).toEqual({ ok: false, code: "RUNNER_SECRET_FAILED", detail: "boom" });
});

test("dori secret run writes the output to its own stdout/stderr and exits with the op's exit code", async () => {
  const sock = socket(undefined, async () => ran);
  const r = io();
  const written: [string, string][] = [];
  const code = await laneCliMain(["secret", "run", "deploy"], { env, connect: sock.connect, ...r.deps, write: (stream, text) => { written.push([stream, text]); } });
  expect(code).toBe(3);
  expect(written).toEqual([["stdout", "out [REDACTED:API_TOKEN]\n"], ["stderr", "err\n"]]);
  expect([...r.out, ...r.err, ...written.map((w) => w[1])].join("\n")).not.toContain(VALUE);
});

test("dori host <op> is dori secret run <op>: same verb and output; bad usage exits 2 without the socket", async () => {
  const ops: string[] = [];
  const sock = socket(undefined, async (_key, op) => { ops.push(op); return ran; });
  const r = io();
  const written: [string, string][] = [];
  expect(await laneCliMain(["host", "probe-sandbox"], { env, connect: sock.connect, ...r.deps, write: (stream, text) => { written.push([stream, text]); } })).toBe(3);
  expect(ops).toEqual(["probe-sandbox"]);
  expect(written).toEqual([["stdout", "out [REDACTED:API_TOKEN]\n"], ["stderr", "err\n"]]);
  let connects = 0;
  const counting: Connector = async () => { connects++; throw new Error("unused"); };
  for (const args of [["host"], ["host", "Probe"], ["host", "run", "probe"]]) {
    const u = io();
    expect(await laneCliMain(args, { env, connect: counting, ...u.deps })).toBe(2);
    expect(u.err).toEqual(["usage: dori host <op>"]);
  }
  expect(connects).toBe(0);
});

test("dori secret run: a refusal prints code and detail and exits 1; bad usage exits 2 without the socket", async () => {
  const denied = socket(undefined, async () => ({ ok: false, code: "RUNNER_SECRET_DENIED", detail: "lane-a may not run deploy (config secretCommands)" }));
  const r = io();
  const written: string[] = [];
  expect(await laneCliMain(["secret", "run", "deploy"], { env, connect: denied.connect, ...r.deps, write: (_s, t) => { written.push(t); } })).toBe(1);
  expect(r.err).toEqual(["RUNNER_SECRET_DENIED lane-a may not run deploy (config secretCommands)"]);
  expect(written).toEqual([]);
  let connects = 0;
  const counting: Connector = async () => { connects++; throw new Error("unused"); };
  for (const args of [["secret", "run"], ["secret", "run", "Deploy"], ["secret", "run", "deploy", "extra"]]) {
    const u = io();
    expect(await laneCliMain(args, { env, connect: counting, ...u.deps })).toBe(2);
    expect(u.err).toEqual(["usage: dori secret run <op>"]);
  }
  expect(connects).toBe(0);
});

test("every secret and secret-run request leaves one audit line with its outcome and no value", async () => {
  const state = withState();
  try {
    const path = join(state.dir, "secret-audit.jsonl");
    const logs: string[] = [];
    let execAllowed = true;
    const values = { OTHER_KEY: `${VALUE}-2`, API_TOKEN: VALUE };
    const sock = socket(async () => ({ ok: true, values }), async (_key, op) => (op === "deploy" ? ran : { ok: false, code: "RUNNER_SECRET_DENIED", detail: "no" }), {
      secretLane: () => ({ tokenHash: "generation-a", execAllowed }),
      audit: secretAuditFile(path, { now: () => Date.UTC(2026, 11, 16), log: (l) => { logs.push(l); } }),
    });
    const lane = { key: "lane-a", token: "tok-a" };
    expect(await ask(sock, { kind: "secret", ...lane, exec: true, command: "gradle" })).toEqual({ ok: true, values, revoked: [] });
    // A command with a control character is not recorded as the target.
    expect(await ask(sock, { kind: "secret", ...lane, exec: true, command: "bad\nname" })).toMatchObject({ ok: true });
    execAllowed = false;
    expect(await ask(sock, { kind: "secret", ...lane, exec: true, command: "gradle" })).toEqual({ ok: false, code: "RUNNER_SECRET_EXEC_REFUSED" });
    expect(await ask(sock, { kind: "secret", ...lane })).toMatchObject({ ok: true, values });
    expect(await ask(sock, { kind: "secret", key: "lane-a", token: "tok-b" })).toMatchObject({ ok: false, code: "RUNNER_LANE_AUTH_FAILED" });
    expect(await ask(sock, { kind: "secret-run", ...lane, op: "deploy" })).toEqual(ran);
    expect(await ask(sock, { kind: "secret-run", ...lane, op: "other" })).toMatchObject({ ok: false, code: "RUNNER_SECRET_DENIED" });
    expect(await ask(sock, { kind: "secret-run", key: "lane-a", token: "tok-b", op: "deploy" })).toMatchObject({ ok: false, code: "RUNNER_LANE_AUTH_FAILED" });
    expect(await ask(sock, { kind: "secret-run", ...lane, op: "Bad Op" })).toMatchObject({ ok: false, code: "RUNNER_LANE_BAD_REQUEST" });
    const text = readFileSync(path, "utf8");
    const at = "2026-12-16T00:00:00.000Z";
    expect(text.trimEnd().split("\n").map((l) => JSON.parse(l))).toEqual([
      { at, lane: "lane-a", verb: "exec", target: "gradle", allowed: true, names: ["API_TOKEN", "OTHER_KEY"] },
      { at, lane: "lane-a", verb: "exec", allowed: true, names: ["API_TOKEN", "OTHER_KEY"] },
      { at, lane: "lane-a", verb: "exec", target: "gradle", allowed: false, code: "RUNNER_SECRET_EXEC_REFUSED" },
      { at, lane: "lane-a", verb: "grant", allowed: true, names: ["API_TOKEN", "OTHER_KEY"] },
      { at, lane: "lane-a", verb: "grant", allowed: false, code: "RUNNER_LANE_AUTH_FAILED" },
      { at, lane: "lane-a", verb: "run", target: "deploy", allowed: true, exitCode: 3 },
      { at, lane: "lane-a", verb: "run", target: "other", allowed: false, code: "RUNNER_SECRET_DENIED" },
      { at, lane: "lane-a", verb: "run", target: "deploy", allowed: false, code: "RUNNER_LANE_AUTH_FAILED" },
      { at, lane: "lane-a", verb: "run", allowed: false, code: "RUNNER_LANE_BAD_REQUEST" },
    ]);
    expect(text).not.toContain(VALUE);
    expect(text).not.toContain("REDACTED");
    expect(logs).toEqual([]);
  } finally { state.done(); }
});

test("env pulls a local store through the granter without publishing values", async () => {
  const state = withState();
  try {
    const store = new SecretStore({ dir: state.dir + "/secrets" });
    await store.add("LOCAL_TOKEN", "local throwaway");
    await store.add("GH_TOKEN", "gh throwaway");
    const masked: string[] = [];
    const sock = socket(secretGranter({ store, onGranted: (values) => { masked.push(...values); } }));
    const r = io();
    expect(await laneCliMain(["secret", "env"], { env: launch, connect: sock.connect, ...r.deps })).toBe(0);
    expect(r.out).toEqual(["export GH_TOKEN='gh throwaway'", "export DORI_SECRET_NAMES='GH_TOKEN'"]);
    expect(masked.sort()).toEqual(["gh throwaway", "local throwaway"]);
    expect(sock.published).toEqual([]);
    expect(sock.logs).toEqual([]);
  } finally { state.done(); }
});

test("in App mode env exports no GitHub token and names lists none, even from a grant that still holds them", async () => {
  const state = withState();
  try {
    const store = new SecretStore({ dir: state.dir + "/secrets" });
    await store.add("LOCAL_TOKEN", "local throwaway");
    await store.add("GH_TOKEN", "gh throwaway");
    const app = { DORI_GITHUB_APP: "1" };
    const masked: string[] = [];
    const local = socket(secretGranter({ store, onGranted: (values) => { masked.push(...values); }, githubApp: true }));
    const r = io();
    expect(await laneCliMain(["secret", "env"], { env: { ...launch, ...app }, connect: local.connect, ...r.deps })).toBe(0);
    expect(r.out).toEqual(["export DORI_SECRET_NAMES=''"]);
    expect(masked).toEqual(["local throwaway"]);
  } finally { state.done(); }

  // A runner that still hands out GitHub tokens (an older one) gets them no further than the lane CLI.
  const older = socket(async () => ({ ok: true, values: { GH_TOKEN: VALUE, GITHUB_TOKEN: VALUE, API_TOKEN: `${VALUE}-2` } }));
  const env2 = io();
  expect(await laneCliMain(["secret", "env"], { env: { ...launch, DORI_GITHUB_APP: "1" }, connect: older.connect, ...env2.deps })).toBe(0);
  expect(env2.out).toEqual(["export DORI_SECRET_NAMES=''"]);
  const names = io();
  expect(await laneCliMain(["secret", "names"], { env: { ...env, DORI_GITHUB_APP: "1" }, connect: older.connect, ...names.deps })).toBe(0);
  expect(names.out).toEqual(["API_TOKEN"]);
  const withheld = io();
  expect(await laneCliMain(["secret", "env"], { env: { ...env, DORI_GITHUB_APP: "1" }, connect: older.connect, ...withheld.deps })).toBe(2);
  expect(withheld.err).toHaveLength(1);
  expect(withheld.err[0]).toStartWith("SECRET_ENV_VALUES_WITHHELD ");
  expect(withheld.err[0]).toEndWith("Stored names: API_TOKEN");
  expect(withheld.err[0]).not.toContain(VALUE);
});

test("local secret exec refreshes the child only, redacts both streams, and passes through exit and signal", async () => {
  const state = withState("/tmp");
  const toodoHome = join(state.dir, "t");
  const path = laneSocketPath(join(toodoHome, "runner"));
  mkdirSync(dirname(path), { recursive: true });
  const listener = listenUnix(path);
  const store = new SecretStore({ dir: join(state.dir, "secrets") });
  let record: LaneRecord = { key: "lane-a", tokenHash: "generation-a", profile: "default", mode: "task", pane: "1", tab: "", cwd: state.dir, startedAt: 0, model: "", hcInstance: "test" };
  const stop = serveLaneSocket(listener, {
    tokenFor: (key, token) => key === record.key && token === env.DORI_LANE_TOKEN,
    secretLane: () => laneSecretIdentity(record),
    secrets: secretGranter({ store }),
  }, () => { throw new Error("secret grants must not publish"); }, () => {});
  const cli = join(import.meta.dir, "../src/runner/bin.ts");
  const replacement = "replacement 'quoted'\n🟢canary";
  const exec = async (command: string, vars: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, cli, "secret", "exec", "--", "/bin/sh", "-c", command, "sh", "--help"], {
      cwd: state.dir, env: { ...env, HOME: state.dir, TOODO_HOME: toodoHome, ...vars }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err, signal: child.signalCode };
  };
  try {
    await store.add("LOCAL_TOKEN", VALUE);
    expect(await exec('test . -ef "$HOME" && test "$1" = --help || exit 99; printf "out:%s\\n" "$LOCAL_TOKEN"; printf "err:%s\\n" "$LOCAL_TOKEN" >&2; exit 23'))
      .toEqual({ code: 23, out: "out:***\n", err: "err:***\n", signal: null });
    await store.update("LOCAL_TOKEN", replacement);
    expect(await exec('test "$LOCAL_TOKEN" = "$EXPECTED" || exit 99; printf "%s|%s" "$LOCAL_TOKEN" "$OLD"',
      { LOCAL_TOKEN: VALUE, OLD: VALUE, EXPECTED: replacement })).toMatchObject({ code: 0, out: "***|***", err: "" });
    await store.delete("LOCAL_TOKEN");
    expect(await exec('test "${LOCAL_TOKEN+x}" = "" || exit 99; printf "%s" "$OLD"',
      { LOCAL_TOKEN: replacement, OLD: replacement })).toMatchObject({ code: 0, out: "***", err: "" });
    expect(await exec('test "${LAUNCH_ONLY+x}" = "";', { DORI_SECRET_NAMES: "LAUNCH_ONLY", LAUNCH_ONLY: VALUE })).toMatchObject({ code: 0 });
    expect(await exec('kill -TERM "$$"')).toMatchObject({ signal: "SIGTERM" });

    for (const next of [{ ...record, profile: REVIEW_PROFILE }, { ...record, adopted: true as const }]) {
      record = next;
      expect(await exec('printf "ran"; exit 99', { LANE_SANDBOX_PROFILE: "default" }))
        .toMatchObject({ code: 1, out: "", err: "RUNNER_SECRET_EXEC_REFUSED\n" });
    }
    record = { ...record, adopted: undefined, profile: "default", tokenHash: "generation-b" };
    expect(await exec('test "$LOCAL_TOKEN" = unrelated', { LOCAL_TOKEN: "unrelated" })).toMatchObject({ code: 0 });
  } finally { stop(); listener.close(); state.done(); }
});
