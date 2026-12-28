import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import type { MachineJob, MachineReply } from "../../../../../src/lib/machines.ts";
import { LaneOpsError } from "../src/lane-ops.ts";
import { MachineAdmin } from "../src/machine-admin.ts";
import { MACHINE_NAMES_FILE, machineLabelOf } from "../src/machine-names.ts";
import type { Lane } from "../src/registry.ts";
import { HUB_FILE } from "../src/runner/hub.ts";
import { readProviderAccounts } from "../src/provider-login.ts";
import { envRunner } from "../src/tool-jobs.ts";
import { RunnerOmoConfig } from "../src/runner/omo-config.ts";
import { RunnerToolJobs } from "../src/runner/tool-jobs.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * omo's RPC mode as a Claude sign-in meets it: the first `login_start` is cancelled because the session was still
 * starting, the next one asks for the account name, the login method, then the code, and only `the-code` signs in.
 * It lists Claude (signed in), ChatGPT, GitHub Copilot and an OpenAI key, takes only the key `sk-good`, and removes any
 * account. Every answer, key and removal it gets is noted in `$FAKE_RPC_LOG`.
 */
const FAKE_RPC = `
import { appendFileSync } from "node:fs";
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const provider = "anthropic-subscription";
let starts = 0;
let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  for (let i = buffer.indexOf("\\n"); i >= 0; i = buffer.indexOf("\\n")) {
    const f = JSON.parse(buffer.slice(0, i));
    buffer = buffer.slice(i + 1);
    if (f.type === "get_auth_providers") out({ id: f.id, type: "response", command: f.type, success: true, data: { providers: [
      { id: provider, name: "Anthropic Subscription (Claude Pro/Max)", authType: "oauth", status: { configured: true, source: "stored" } },
      { id: "chatgpt-subscription", name: "ChatGPT Subscription (Plus/Pro)", authType: "oauth", status: { configured: false } },
      { id: "github-copilot", name: "GitHub Copilot", authType: "oauth", status: { configured: false } },
      { id: "openai", name: "OpenAI", authType: "api_key", status: { configured: true, source: "stored" } },
    ] } });
    else if (f.type === "verify_api_key") {
      out({ id: f.id, type: "response", command: f.type, success: true, data: f.key === "sk-good" ? { ok: true } : { ok: false, reason: "rejected", status: 401 } });
    } else if (f.type === "login_api_key") {
      appendFileSync(process.env.FAKE_RPC_LOG, "key " + f.provider + "=" + f.key + "\\n");
      out({ id: f.id, type: "response", command: f.type, success: true });
    } else if (f.type === "account_remove") {
      appendFileSync(process.env.FAKE_RPC_LOG, "remove " + f.provider + "=" + f.name + "\\n");
      out({ id: f.id, type: "response", command: f.type, success: true, data: { next: null } });
    }
    else if (f.type === "login_start") {
      out({ id: f.id, type: "response", command: f.type, success: true });
      starts += 1;
      if (starts === 1) out({ type: "auth_login_end", provider, success: false, error: "Extension UI request cancelled: session closed" });
      else out({ type: "extension_ui_request", id: "name", method: "input", title: "Name for this account (existing: default, work; press Enter to add account-3, or type an existing name to refresh it)" });
    } else if (f.type === "login_cancel") out({ type: "auth_login_end", provider, success: false, error: "Login cancelled" });
    else if (f.type === "extension_ui_response") {
      appendFileSync(process.env.FAKE_RPC_LOG, f.id + "=" + f.value + "\\n");
      if (f.id === "name") out({ type: "extension_ui_request", id: "method", method: "select", title: "Select Anthropic login method:", options: ["Browser login (default)", "Copy code login (headless)"] });
      else if (f.id === "method") {
        out({ type: "auth_login_url", provider, url: "https://claude.com/cai/oauth/authorize?code=true" });
        out({ type: "extension_ui_request", id: "code", method: "input", title: "Paste the code Anthropic shows after you sign in:" });
      } else if (f.id === "code") {
        out(f.value === "the-code"
          ? { type: "auth_login_end", provider, success: true, account: { name: "default" }, check: { model: "m", outcome: "ok", at: 1 } }
          : { type: "auth_login_end", provider, success: false, error: "invalid code" });
      }
    }
  }
}
`;

/**
 * A host whose PATH holds fake `hc` and `omo` scripts (`omo update` given as a shell body, `omo auth check` with a
 * signed-in Claude account, one that must sign in again and one from the environment, a rejected OpenAI key and no
 * Codex account, `omo --mode rpc` the FAKE_RPC sign-in), and a runner `mac-mini` whose tool jobs run with the same
 * scripts (`oldRunner`: one that predates the provider list, reporting no `accounts`, or, as `no-add`, one that
 * predates adding an account, reporting no `canAdd`). `connected` runners have a fresh heartbeat in the hub, each
 * editing omo.jsonc itself (`omo`, in `runnerHome`, with the same scripts) or too old for it (`old`); `ssh` gives
 * the host ssh targets, every ssh command recorded in `ssh`. `windows` makes every runner a Windows one that runs tool
 * jobs there (`new`) or predates that (`old`).
 */
const world = (omo: {
  readonly update?: string; readonly oldRunner?: true | "no-add"; readonly lanes?: readonly Partial<Lane>[]; readonly windows?: "new" | "old";
  readonly connected?: Readonly<Record<string, "omo" | "old">>; readonly ssh?: Readonly<Record<string, string>>;
} = {}) => {
  const root = mkdtempSync(join(tmpdir(), "machine-admin-"));
  dirs.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  script("hc", 'if [ "$1" = "--version" ]; then echo "hc 0.1.22"; else echo "hc $*"; fi');
  writeFileSync(join(root, "rpc.mjs"), FAKE_RPC);
  script("omo", [
    'case "$1" in',
    '  --version) echo "omo 5.1.84 (engine: senpi 2026.11.23; scheme nodef)" ;;',
    "  --list-models) printf 'provider model\\nanthropic-subscription claude-opus-5-5\\nchatgpt-subscription gpt-6.2\\n' ;;",
    `  --mode) exec "${process.execPath}" "${join(root, "rpc.mjs")}" ;;`,
    `  update) ${omo.update ?? "exit 1"} ;;`,
    '  auth) case "$4" in',
    `    anthropic-subscription) echo '{"status":"not_ready","provider":"anthropic-subscription","reason":"provider_not_found","accounts":[{"name":"default","source":"login","signIn":"signed_in"},{"name":"work","source":"login","signIn":"needs_sign_in"},{"name":"env","source":"env"}]}' ;;`,
    `    openai) echo '{"status":"ready","provider":"openai","authType":"api_key","accounts":[{"name":"old","source":"login","blocked":true,"blockedReason":"auth_error"}]}' ;;`,
    `    *) echo '{"status":"not_ready","provider":"chatgpt-subscription","reason":"credentials_not_configured","accounts":[]}' ;;`,
    "  esac ;;",
    "esac",
  ].join("\n"));
  const runnerDir = join(root, "runner");
  mkdirSync(runnerDir);
  const published: MachineJob[] = [];
  const waiters: { readonly match: (job: MachineJob) => boolean; readonly resolve: (job: MachineJob) => void }[] = [];
  const rpcLog = join(root, "rpc.log");
  const env = { PATH: `${bin}:/usr/bin:/bin`, FAKE_RPC_LOG: rpcLog };
  const runnerJobs = new RunnerToolJobs({ env, home: root, platform: "darwin" });
  const runnerHome = join(root, "runner-home");
  mkdirSync(runnerHome);
  const runnerOmo = new RunnerOmoConfig({ env, home: runnerHome, now: () => Date.now(), platform: "darwin" });
  const stateDir = join(root, "state");
  const connected = omo.connected ?? {};
  if (Object.keys(connected).length) {
    mkdirSync(stateDir);
    const hub = new Database(join(stateDir, HUB_FILE), { create: true });
    hub.run("CREATE TABLE runners (label TEXT PRIMARY KEY, hostId TEXT, maxGen INTEGER NOT NULL DEFAULT 0, lastHeartbeatAt INTEGER)");
    for (const label of Object.keys(connected)) hub.query("INSERT INTO runners (label, hostId, lastHeartbeatAt) VALUES (?, 'h', ?)").run(label, Date.now());
    hub.close();
  }
  // The host's git (with a GitHub https sign-in) and gh (signed out), and a POSIX machine over ssh whose ~/.omo/omo.jsonc
  // is missing and whose omo cannot list models.
  const ssh: string[] = [];
  const sshRun = async (argv: readonly string[], opts: { readonly stdin?: string } = {}) => {
    const command = argv.at(-1) ?? "";
    if (argv[0] === "git") return { code: 0, out: command === "--version" ? "git version 2.39.5 (Apple Git-154)" : "username=ana\npassword=x", err: "" };
    if (argv[0] === "gh") return command === "--version" ? { code: 0, out: "gh version 2.63.0 (2024-11-27)", err: "" } : { code: 4, out: "", err: "not signed in" };
    ssh.push(command === "sh -s" ? `sh -s ${opts.stdin?.includes("base64 -d") ? "write" : "read"}` : command);
    if (command.includes("DORI_POSIX_")) return { code: 0, out: "DORI_POSIX_42\n", err: "" };
    if (command === "uname -s") return { code: 0, out: "Linux\n", err: "" };
    if (command === "sh -s") return { code: 0, out: "DORI_OMO_CONFIG_ABSENT\n", err: "" };
    return { code: 1, out: "", err: "omo: not found" };
  };
  const admin = new MachineAdmin({
    stateDir, guardMachines: omo.ssh ?? {}, runnerDir, home: root, env,
    run: sshRun, now: () => Date.now(), agentCommand: [],
    runners: {
      observeMachine: async (machine) => ({
        os: omo.windows ? "win32" : "darwin", sampledAt: 0, sample: {} as never, panes: [], tools: { hc: "0.1.22", omo: "5.1.84" }, toolJobs: true,
        ...(omo.windows !== "old" ? { windowsToolJobs: true as const } : {}),
        ...(omo.oldRunner === true ? {} : {
          accounts: (await readProviderAccounts(envRunner(env)))?.map(({ canAdd, ...row }) =>
            omo.oldRunner === "no-add" || canAdd === undefined ? row : { ...row, canAdd }) ?? null,
        }),
        ...(machine !== undefined && connected[machine] === "omo" ? { omoConfig: true as const } : {}),
      }),
      omoConfig: async () => runnerOmo.read(),
      // As lane-ops reports a runner's failed command: LANE_OP_FAILED with `omo.config.set RUNNER_CMD_FAILED <message>`.
      omoConfigSet: async (machine, body) => {
        try {
          return (await runnerOmo.set(body)).result;
        } catch (e) {
          throw new LaneOpsError("LANE_OP_FAILED", machine, `omo.config.set RUNNER_CMD_FAILED ${(e as Error).message}`);
        }
      },
      toolJob: async (_machine, body) => (await runnerJobs.start(body)).result,
      toolJobState: async (_machine, job) => runnerJobs.read(job),
      toolAnswer: async (_machine, job, value) => { runnerJobs.answer(job, value); },
      toolCancel: async (_machine, job) => { runnerJobs.cancel(job); },
    },
    openLanes: async () => (omo.lanes ?? []) as Lane[],
    publish: (job) => {
      published.push(job);
      for (const waiter of waiters.splice(0)) {
        if (waiter.match(job)) waiter.resolve(job);
        else waiters.push(waiter);
      }
    },
  });
  /** Resolves with the first published state of `id` that `match` takes, already published or still to come. */
  const next = (id: string, match: (job: MachineJob) => boolean) => new Promise<MachineJob>((resolve, reject) => {
    const seen = published.find((job) => job.id === id && match(job));
    if (seen) return resolve(seen);
    const timer = setTimeout(() => reject(new Error(`job ${id} never matched`)), 10_000);
    waiters.push({ match: (job) => job.id === id && match(job), resolve: (job) => { clearTimeout(timer); resolve(job); } });
  });
  const answers = (): string => { try { return readFileSync(rpcLog, "utf8"); } catch { return ""; } };
  return { admin, runnerDir, root, runnerHome, ssh, next, answers };
};

const ok = <T extends MachineReply>(reply: T): Extract<T, { ok: true }> => {
  if (!reply.ok) throw new Error(reply.error);
  return reply as Extract<T, { ok: true }>;
};

test("removes an added machine, and refuses the server's own machine and one an open lane runs on", async () => {
  const { admin, root } = world({ lanes: [{ key: "ap-1", machine: "mac-mini" }, { key: "ap-2", machine: "studio", closedAt: "2026-11-30T00:00:00Z" }] });
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const hub = new Database(join(stateDir, HUB_FILE), { create: true });
  hub.run("CREATE TABLE runners (label TEXT PRIMARY KEY, hostId TEXT, maxGen INTEGER NOT NULL DEFAULT 0)");
  hub.run("CREATE TABLE runner_keys (label TEXT PRIMARY KEY, hostId TEXT NOT NULL, pubKey TEXT, enrolledAt INTEGER NOT NULL, rotatedAt INTEGER, revokedAt INTEGER)");
  for (const label of ["mac-mini", "studio"]) {
    hub.query("INSERT INTO runners (label, hostId) VALUES (?, 'h')").run(label);
    hub.query("INSERT INTO runner_keys VALUES (?, 'h', 'key', 1, NULL, NULL)").run(label);
  }
  hub.close();

  expect(await admin.handle({ op: "revoke", machine: "local" })).toEqual({ ok: false, error: "the Toodo server's own machine cannot be removed" });
  expect(await admin.handle({ op: "revoke", machine: "mac-mini" })).toEqual({ ok: false, error: "a lane runs on mac-mini; close it first" });
  // studio's only lane is closed.
  expect(await admin.handle({ op: "revoke", machine: "studio" })).toEqual({ ok: true, revoked: "studio" });
  expect(await admin.handle({ op: "revoke", machine: "gone" })).toEqual({ ok: false, error: "gone is not a runner Dori knows" });

  const db = new Database(join(stateDir, HUB_FILE), { readonly: true });
  try {
    expect(db.query("SELECT label FROM runners ORDER BY label").all()).toEqual([{ label: "mac-mini" }]);
    expect(db.query("SELECT label, pubKey FROM runner_keys ORDER BY label").all()).toEqual([{ label: "mac-mini", pubKey: "key" }, { label: "studio", pubKey: null }]);
  } finally {
    db.close();
  }
});

test("names a machine without touching its label, refuses a name another machine goes by, and forgets it on removal", async () => {
  const { admin, root } = world({ lanes: [] });
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const hub = new Database(join(stateDir, HUB_FILE), { create: true });
  hub.run("CREATE TABLE runners (label TEXT PRIMARY KEY, hostId TEXT, maxGen INTEGER NOT NULL DEFAULT 0)");
  hub.run("CREATE TABLE runner_keys (label TEXT PRIMARY KEY, hostId TEXT NOT NULL, pubKey TEXT, enrolledAt INTEGER NOT NULL, rotatedAt INTEGER, revokedAt INTEGER)");
  for (const label of ["mac-mini", "studio"]) {
    hub.query("INSERT INTO runners (label, hostId) VALUES (?, 'h')").run(label);
    hub.query("INSERT INTO runner_keys VALUES (?, 'h', 'key', 1, NULL, NULL)").run(label);
  }
  hub.close();
  const names = (): unknown => JSON.parse(readFileSync(join(stateDir, MACHINE_NAMES_FILE), "utf8"));

  expect(await admin.handle({ op: "rename", machine: "mac-mini", name: "  Living room Mac  " })).toEqual({ ok: true, name: "Living room Mac" });
  expect(await admin.handle({ op: "rename", machine: "local", name: "Home server" })).toEqual({ ok: true, name: "Home server" });
  expect(names()).toEqual({ "mac-mini": "Living room Mac", local: "Home server" });
  expect(machineLabelOf(stateDir, "living ROOM mac")).toBe("mac-mini");
  expect(machineLabelOf(stateDir, "studio")).toBe("studio");

  expect(await admin.handle({ op: "rename", machine: "studio", name: "living room mac" })).toEqual({ ok: false, error: "mac-mini already has that name" });
  expect(await admin.handle({ op: "rename", machine: "studio", name: "MAC-MINI" })).toEqual({ ok: false, error: "mac-mini already has that name" });
  expect(await admin.handle({ op: "rename", machine: "studio", name: "a\nb" })).toEqual({ ok: false, error: "a machine's name cannot hold control characters" });
  expect(await admin.handle({ op: "rename", machine: "studio", name: "x".repeat(41) })).toEqual({ ok: false, error: "a machine's name is at most 40 characters" });
  expect(await admin.handle({ op: "rename", machine: "gone", name: "Gone" })).toEqual({ ok: false, error: "gone is not a machine Dori knows" });

  const listed = await admin.handle({ op: "list" });
  expect(listed.ok && listed.machines.map((m) => [m.label, m.name])).toEqual([["local", "Home server"], ["mac-mini", "Living room Mac"], ["studio", null]]);

  expect(await admin.handle({ op: "rename", machine: "local", name: "" })).toEqual({ ok: true, name: null });
  expect(await admin.handle({ op: "revoke", machine: "mac-mini" })).toEqual({ ok: true, revoked: "mac-mini" });
  expect(names()).toEqual({});
  const db = new Database(join(stateDir, HUB_FILE), { readonly: true });
  try {
    expect(db.query("SELECT label FROM runners ORDER BY label").all()).toEqual([{ label: "studio" }]);
  } finally {
    db.close();
  }
});

test("lists the server host with hc's, omo's, git's and gh's versions, its GitHub sign-ins, the providers omo signs in there and its runner settings", async () => {
  const { admin } = world();
  const { machines, jobs } = ok(await admin.handle({ op: "list" }));
  expect(jobs).toEqual([]);
  expect(machines).toHaveLength(1);
  expect(machines[0]).toMatchObject({ label: "local", tools: { hc: "0.1.22", omo: "5.1.84" }, toolsError: null, config: true, omo: true });
  expect(machines[0]?.git).toEqual({ git: "2.39.5", gh: "2.63.0", ghAuth: false, pushAuth: true });
  const none = { configured: false, source: null, envName: null, accounts: null, blocked: null };
  const held = { displayName: null, email: null, plan: null, state: "ready", environment: false } as const;
  expect(machines[0]?.accounts).toEqual([
    { id: "anthropic-subscription", name: "Anthropic Subscription (Claude Pro/Max)", authType: "oauth", ...none, configured: true, source: "stored", accounts: 3, needsSignIn: ["work"], canAdd: true,
      signedIn: [
        { ...held, name: "default" }, { ...held, name: "work", state: "needs-sign-in" }, { ...held, name: "env", environment: true },
      ] },
    { id: "chatgpt-subscription", name: "ChatGPT Subscription (Plus/Pro)", authType: "oauth", ...none },
    { id: "github-copilot", name: "GitHub Copilot", authType: "oauth", ...none, blocked: "device-code-hidden" },
    { id: "openai", name: "OpenAI", authType: "api_key", ...none, configured: true, source: "stored", accounts: 1, needsSignIn: ["old"], canAdd: true,
      signedIn: [{ ...held, name: "old", state: "needs-sign-in" }] },
  ]);
});

test("offers tool jobs on a Windows runner that runs them there, and asks an older one to be updated", async () => {
  for (const [windows, jobsUnavailable] of [["new", null], ["old", "runner-outdated"]] as const) {
    const { admin } = world({ connected: { "mac-mini": "omo" }, windows });
    const { machines } = ok(await admin.handle({ op: "list" }));
    expect(machines.find((m) => m.label === "mac-mini")).toMatchObject({ os: "win32", jobsUnavailable });
    expect(machines.find((m) => m.label === "local")?.jobsUnavailable).toBeNull();
  }
});

test("a Windows runner starts a tool job instead of refusing it", async () => {
  const { root } = world({ update: 'echo "omo updated"' });
  // withLocalBin puts its ';'-joined Windows entry first; the leading ':' keeps the fake bin its own entry on POSIX.
  const jobs = new RunnerToolJobs({ env: { PATH: `:${join(root, "bin")}:/usr/bin:/bin` }, home: root, platform: "win32" });
  expect(await jobs.start({ job: "j1", tool: "omo", kind: "install" })).toEqual({ detail: "started omo update", result: { command: "omo update" } });
  jobs.cancel("j1");
});

test("edits only the placement keys of the host's runner-config.json, and refuses the rest unwritten", async () => {
  const { admin, runnerDir, root } = world();
  const before = ok(await admin.handle({ op: "config", machine: "local" })).config;
  expect(before.present).toBe(false);
  expect(before.entries.find((e) => e.key === "reposRoot")?.access).toBe("edit");
  expect(before.entries.find((e) => e.key === "agents")?.access).toBe("readOnly");
  expect(before.entries.find((e) => e.key === "guard")?.access).toBe("readOnly");

  const repos = join(root, "repos");
  const after = ok(await admin.handle({ op: "config-set", machine: "local", key: "reposRoot", value: repos })).config;
  expect(after.present).toBe(true);
  expect(after.entries.find((e) => e.key === "reposRoot")?.value).toBe(repos);
  expect(JSON.parse(readFileSync(join(runnerDir, "runner-config.json"), "utf8"))).toEqual({ reposRoot: repos });

  for (const [key, value] of [["agents", '{"default":["sh"]}'], ["guard", '{"panesMax":2}'], ["allowedRoots", "/"], ["nope", "x"]] as const) {
    const refused = await admin.handle({ op: "config-set", machine: "local", key, value });
    expect(refused.ok).toBe(false);
  }
  expect(JSON.parse(readFileSync(join(runnerDir, "runner-config.json"), "utf8"))).toEqual({ reposRoot: repos });
  const remote = await admin.handle({ op: "config", machine: "mac-mini" });
  expect(remote).toEqual({ ok: false, error: "the host has no ssh target for mac-mini, so its runner-config.json is changed on that machine (dori runner setup)" });
});

test("updates an installed omo as a job whose output and new version are published", async () => {
  const { admin, next } = world({ update: 'echo "downloading omo"; echo "omo updated"' });
  const started = ok(await admin.handle({ op: "install", machine: "local", tool: "omo" })).job;
  expect(started).toMatchObject({ kind: "install", tool: "omo", machine: "local", state: "running", command: "omo update" });
  const done = await next(started.id, (job) => job.state !== "running");
  expect(done).toMatchObject({ state: "succeeded", exitCode: 0, version: "5.1.84" });
  expect(done.log).toBe("$ omo update\ndownloading omo\nomo updated\n");
  expect(ok(await admin.handle({ op: "list" })).jobs.map((job) => job.id)).toEqual([started.id]);
});

test("signs Claude in inside omo: shows its sign-in page, passes the pasted code to omo alone, and ends signed in", async () => {
  const { admin, next, answers } = world();
  const started = ok(await admin.handle({ op: "login", machine: "local", provider: "anthropic-subscription", authType: "oauth" })).job;
  expect(started).toMatchObject({
    kind: "login", tool: "omo", state: "running", command: "omo --mode rpc (sign in anthropic-subscription)",
    provider: { id: "anthropic-subscription", name: "Anthropic Subscription (Claude Pro/Max)", authType: "oauth" },
    signIn: { url: null, ask: null, options: null, secret: false },
  });
  expect((await admin.handle({ op: "login-answer", job: started.id, value: "too-early" })).ok).toBe(false);
  const waiting = await next(started.id, (job) => job.signIn?.ask != null);
  expect(waiting.signIn).toEqual({
    url: "https://claude.com/cai/oauth/authorize?code=true", ask: "Paste the code Anthropic shows after you sign in:", options: null, secret: false,
  });
  // The existing account is signed in again through the copy-code login, after omo's restarted session.
  expect(answers()).toBe("name=default\nmethod=Copy code login (headless)\n");
  expect((await admin.handle({ op: "login", machine: "local", provider: "chatgpt-subscription", authType: "oauth" })).ok).toBe(false);
  ok(await admin.handle({ op: "login-answer", job: started.id, value: " the-code " }));
  const done = await next(started.id, (job) => job.state !== "running");
  expect(done).toMatchObject({ state: "succeeded", signIn: null });
  expect(answers()).toEndWith("code=the-code\n");
  expect(done.log).toContain("Signed in as account default; connection test ok.");
  expect(done.log).not.toContain("the-code");
});

test("runs a runner's sign-in and update through that runner, following its sign-in page, answer and end", async () => {
  const { admin, next, answers } = world({ update: 'echo "downloading omo"; echo "omo updated"' });
  const login = ok(await admin.handle({ op: "login", machine: "mac-mini", provider: "anthropic-subscription", authType: "oauth" })).job;
  expect(login).toMatchObject({ kind: "login", tool: "omo", provider: { id: "anthropic-subscription" }, machine: "mac-mini", state: "running" });
  const waiting = await next(login.id, (job) => job.signIn?.ask != null);
  expect(waiting.signIn?.url).toBe("https://claude.com/cai/oauth/authorize?code=true");
  expect((await admin.handle({ op: "install", machine: "mac-mini", tool: "omo" })).ok).toBe(false);
  ok(await admin.handle({ op: "login-answer", job: login.id, value: "wrong" }));
  const failed = await next(login.id, (job) => job.state !== "running");
  expect(failed).toMatchObject({ state: "failed", signIn: null });
  expect(failed.log).toContain("invalid code");
  expect(answers()).toEndWith("code=wrong\n");

  const again = ok(await admin.handle({ op: "login", machine: "mac-mini", provider: "anthropic-subscription", authType: "oauth" })).job;
  await next(again.id, (job) => job.signIn?.ask != null);
  ok(await admin.handle({ op: "cancel", job: again.id }));
  expect(await next(again.id, (job) => job.state !== "running")).toMatchObject({ state: "cancelled" });

  const update = ok(await admin.handle({ op: "install", machine: "mac-mini", tool: "omo" })).job;
  expect(update.command).toBe("omo update");
  const done = await next(update.id, (job) => job.state !== "running");
  expect(done).toMatchObject({ machine: "mac-mini", state: "succeeded", exitCode: 0, version: "5.1.84" });
  expect(done.log).toBe("$ omo update\ndownloading omo\nomo updated\n");
});

test("stores an API key only once the provider accepts it, never logging it, and refuses what cannot be signed in here", async () => {
  const { admin, next, answers } = world();
  const rejected = ok(await admin.handle({ op: "login", machine: "mac-mini", provider: "openai", authType: "api_key" })).job;
  expect(rejected.command).toBe("omo --mode rpc (sign in openai with an API key)");
  const asking = await next(rejected.id, (job) => job.signIn?.ask != null);
  expect(asking.signIn).toEqual({ url: null, ask: "API key for OpenAI", options: null, secret: true });
  ok(await admin.handle({ op: "login-answer", job: rejected.id, value: "sk-bad" }));
  expect(await next(rejected.id, (job) => job.state !== "running")).toMatchObject({ state: "failed" });

  const stored = ok(await admin.handle({ op: "login", machine: "local", provider: "openai", authType: "api_key" })).job;
  await next(stored.id, (job) => job.signIn?.ask != null);
  ok(await admin.handle({ op: "login-answer", job: stored.id, value: " sk-good " }));
  const done = await next(stored.id, (job) => job.state !== "running");
  expect(done).toMatchObject({ state: "succeeded", signIn: null });
  expect(answers()).toBe("key openai=sk-good\n");
  expect(done.log).toContain("Key stored.");
  expect(`${done.log}${(await next(rejected.id, (job) => job.state !== "running")).log}`).not.toContain("sk-");

  for (const [machine, provider, authType] of [
    ["local", "github-copilot", "oauth"], ["mac-mini", "github-copilot", "oauth"], ["local", "openai", "oauth"], ["local", "nope", "api_key"],
  ] as const) {
    expect((await admin.handle({ op: "login", machine, provider, authType })).ok).toBe(false);
  }
  const old = world({ oldRunner: true }).admin;
  expect(await old.handle({ op: "login", machine: "mac-mini", provider: "openai", authType: "api_key" })).toEqual({
    ok: false, error: "the runner on mac-mini cannot sign omo's providers in yet; update it on that machine (dori update)",
  });
});

test.each(["local", "mac-mini"])("signs one account in again, replaces one key and removes one account on %s, leaving the others alone", async (machine) => {
  const { admin, next, answers } = world();
  const claude = { machine, provider: "anthropic-subscription", authType: "oauth" } as const;
  const login = ok(await admin.handle({ op: "login", ...claude, account: "work" })).job;
  expect(login).toMatchObject({ kind: "login", account: "work", command: "omo --mode rpc (sign in anthropic-subscription account work)" });
  await next(login.id, (job) => job.signIn?.ask != null);
  ok(await admin.handle({ op: "login-answer", job: login.id, value: "the-code" }));
  expect(await next(login.id, (job) => job.state !== "running")).toMatchObject({ state: "succeeded" });
  expect(answers()).toStartWith("name=work\n");

  // omo only adds keys: the new one is stored before the old one goes, and a refused one leaves the old one.
  for (const [key, state] of [["sk-bad", "failed"], ["sk-good", "succeeded"]] as const) {
    const replace = ok(await admin.handle({ op: "login", machine, provider: "openai", authType: "api_key", account: "old" })).job;
    await next(replace.id, (job) => job.signIn?.ask != null);
    ok(await admin.handle({ op: "login-answer", job: replace.id, value: key }));
    expect(await next(replace.id, (job) => job.state !== "running")).toMatchObject({ state });
  }
  expect(answers()).toEndWith("code=the-code\nkey openai=sk-good\nremove openai=old\n");

  const removal = ok(await admin.handle({ op: "account-remove", ...claude, account: "work" })).job;
  expect(removal).toMatchObject({ kind: "account-remove", account: "work", provider: { id: "anthropic-subscription" }, signIn: null });
  expect(await next(removal.id, (job) => job.state !== "running")).toMatchObject({ state: "succeeded" });
  expect(answers()).toEndWith("remove openai=old\nremove anthropic-subscription=work\n");

  // An environment account can be neither signed in again nor removed, and an unknown one is not made up.
  const before = answers();
  for (const account of ["env", "nobody"]) {
    expect((await admin.handle({ op: "login", ...claude, account })).ok).toBe(false);
    expect((await admin.handle({ op: "account-remove", ...claude, account })).ok).toBe(false);
  }
  expect(answers()).toBe(before);
});

/** What omo is answered when a Claude account is added, up to the code. */
const ADDED_CLAUDE = "name=account-3\nmethod=Copy code login (headless)\n";

test.each(["local", "mac-mini"])("adds a Claude account on %s under a name none there has, and refuses an add it cannot carry out", async (machine) => {
  const { admin, next, answers } = world();
  const claude = { op: "login", machine, provider: "anthropic-subscription", authType: "oauth", add: true } as const;
  const login = ok(await admin.handle(claude)).job;
  expect(login).toMatchObject({ kind: "login", account: null, command: "omo --mode rpc (add an account to anthropic-subscription)" });
  await next(login.id, (job) => job.signIn?.ask != null);
  ok(await admin.handle({ op: "login-answer", job: login.id, value: "the-code" }));
  const done = await next(login.id, (job) => job.state !== "running");
  expect(done).toMatchObject({ state: "succeeded", account: null });
  expect(done.log).toContain("Signing in a new account.");

  // Neither an account to renew beside it, nor a provider that is blocked or whose accounts are not known.
  expect((await admin.handle({ ...claude, account: "work" })).ok).toBe(false);
  for (const provider of ["github-copilot", "chatgpt-subscription"]) {
    expect((await admin.handle({ ...claude, provider })).ok).toBe(false);
  }
  expect(answers()).toBe(`${ADDED_CLAUDE}code=the-code\n`);
});

test.each(["local", "mac-mini"])("an added account that is not signed in on %s stores and removes nothing", async (machine) => {
  const { admin, next, answers } = world();
  const claude = { op: "login", machine, provider: "anthropic-subscription", authType: "oauth", add: true } as const;
  const wrong = ok(await admin.handle(claude)).job;
  await next(wrong.id, (job) => job.signIn?.ask != null);
  ok(await admin.handle({ op: "login-answer", job: wrong.id, value: "wrong" }));
  expect(await next(wrong.id, (job) => job.state !== "running")).toMatchObject({ state: "failed" });
  const cancelled = ok(await admin.handle(claude)).job;
  await next(cancelled.id, (job) => job.signIn?.ask != null);
  ok(await admin.handle({ op: "cancel", job: cancelled.id }));
  expect(await next(cancelled.id, (job) => job.state !== "running")).toMatchObject({ state: "cancelled" });
  expect(answers()).toBe(`${ADDED_CLAUDE}code=wrong\n${ADDED_CLAUDE}`);
});

test.each(["local", "mac-mini"])("adds an API key on %s once the provider accepts it, removing none", async (machine) => {
  const { admin, next, answers } = world();
  const openai = { op: "login", machine, provider: "openai", authType: "api_key", add: true } as const;
  const unanswered = ok(await admin.handle(openai)).job;
  expect(unanswered.command).toBe("omo --mode rpc (add an account to openai with an API key)");
  await next(unanswered.id, (job) => job.signIn?.ask != null);
  ok(await admin.handle({ op: "cancel", job: unanswered.id }));
  expect(await next(unanswered.id, (job) => job.state !== "running")).toMatchObject({ state: "cancelled" });
  for (const [key, state] of [["sk-bad", "failed"], ["sk-good", "succeeded"]] as const) {
    const added = ok(await admin.handle(openai)).job;
    await next(added.id, (job) => job.signIn?.ask != null);
    ok(await admin.handle({ op: "login-answer", job: added.id, value: key }));
    expect(await next(added.id, (job) => job.state !== "running")).toMatchObject({ state });
  }
  expect(answers()).toBe("key openai=sk-good\n");
}, 15_000);

test("asks a runner that cannot add an account to be updated, sending it nothing", async () => {
  const { admin, answers } = world({ oldRunner: "no-add" });
  expect(await admin.handle({ op: "login", machine: "mac-mini", provider: "anthropic-subscription", authType: "oauth", add: true })).toEqual({
    ok: false, error: "the runner on mac-mini cannot add an account yet; update it on that machine (dori update)",
  });
  expect(ok(await admin.handle({ op: "list" })).jobs).toEqual([]);
  expect(answers()).toBe("");
});

test("reads the host's omo category models and sets one, keeping the file's comments and a backup of it", async () => {
  const { admin, root } = world();
  const file = join(root, ".omo", "omo.jsonc");
  mkdirSync(join(root, ".omo"));
  const before = '// mine\n{\n  "categories": {\n    "quick": { "models": [{ "model": "a/b" }, { "model": "c/d" }] }\n  },\n  "_migrations": ["x"]\n}\n';
  writeFileSync(file, before, { mode: 0o600 });

  const read = ok(await admin.handle({ op: "omo-models", machine: "local" })).omo;
  expect(read).toMatchObject({ machine: "local", where: file, present: true, error: null, models: ["anthropic-subscription/claude-opus-5-5"], modelsError: null });
  expect(read.categories.find((c) => c.category === "quick")).toEqual({ category: "quick", model: "a/b", reasoning: null, extraModels: 1, builtIn: true });

  const set = ok(await admin.handle({ op: "omo-model-set", machine: "local", category: "quick", model: "anthropic-subscription/claude-opus-5-5", reasoning: "high" })).omo;
  expect(set.categories.find((c) => c.category === "quick")).toEqual({
    category: "quick", model: "anthropic-subscription/claude-opus-5-5", reasoning: "high", extraModels: 0, builtIn: true,
  });
  expect(readFileSync(file, "utf8")).toBe(before.replace('[{ "model": "a/b" }, { "model": "c/d" }]', '[{"model":"anthropic-subscription/claude-opus-5-5","reasoning":"high"}]'));
  expect(readFileSync(join(root, ".omo", "omo.jsonc.bak.dori-settings"), "utf8")).toBe(before);
  expect(statSync(file).mode & 0o777).toBe(0o600);

  expect(await admin.handle({ op: "omo-model-set", machine: "local", category: "quick", model: "no-slash", reasoning: "" }))
    .toEqual({ ok: false, error: `${file}: "no-slash" is not a provider/model id` });
  expect(await admin.handle({ op: "omo-models", machine: "studio" }))
    .toEqual({ ok: false, error: "studio is not connected and the host has no ssh target for it" });
});

test("edits a connected runner's omo category models through its runner, not over ssh, even with an ssh target for it", async () => {
  const { admin, runnerHome, ssh } = world({ connected: { "mac-mini": "omo" }, ssh: { "mac-mini": "u@mac-mini-omo" } });
  const file = join(runnerHome, ".omo", "omo.jsonc");
  mkdirSync(join(runnerHome, ".omo"));
  const before = '{\n  // fallbacks\n  "categories": { "quick": { "models": [{ "model": "a/b" }, { "model": "c/d" }] } }\n}\n';
  writeFileSync(file, before);

  const row = ok(await admin.handle({ op: "list" })).machines.find((m) => m.label === "mac-mini");
  expect(row).toMatchObject({ state: "connected", config: true, omo: true });
  const read = ok(await admin.handle({ op: "omo-models", machine: "mac-mini" })).omo;
  expect(read).toMatchObject({ machine: "mac-mini", where: `mac-mini:${file}`, present: true, error: null, models: ["anthropic-subscription/claude-opus-5-5"] });
  expect(read.categories.find((c) => c.category === "quick")).toMatchObject({ model: "a/b", extraModels: 1 });

  const set = ok(await admin.handle({ op: "omo-model-set", machine: "mac-mini", category: "deep", model: "anthropic-subscription/claude-opus-5-5", reasoning: "" })).omo;
  expect(set.where).toBe(`mac-mini:${file}`);
  expect(set.categories.find((c) => c.category === "deep")).toMatchObject({ model: "anthropic-subscription/claude-opus-5-5", reasoning: null });
  expect(JSON.parse(readFileSync(file, "utf8").replace(/\/\/.*\n/, "")).categories["deep"]).toEqual({ models: [{ model: "anthropic-subscription/claude-opus-5-5" }] });
  expect(readFileSync(file, "utf8")).toContain("// fallbacks");
  expect(readFileSync(join(runnerHome, ".omo", "omo.jsonc.bak.dori-settings"), "utf8")).toBe(before);

  expect(await admin.handle({ op: "omo-model-set", machine: "mac-mini", category: "quick", model: "no-slash", reasoning: "" }))
    .toEqual({ ok: false, error: `mac-mini:${file}: "no-slash" is not a provider/model id` });
  expect(ssh).toEqual([]);
});

test("falls back to ssh for a runner too old to edit omo's models, and refuses one with no ssh target or no connection", async () => {
  const { admin, ssh } = world({ connected: { "mac-mini": "old", studio: "old" }, ssh: { studio: "u@studio-omo", attic: "u@attic-omo" } });
  const rows = ok(await admin.handle({ op: "list" })).machines;
  expect(rows.find((m) => m.label === "mac-mini")).toMatchObject({ state: "connected", config: false, omo: false });
  expect(rows.find((m) => m.label === "studio")).toMatchObject({ state: "connected", config: true, omo: true });

  const studio = ok(await admin.handle({ op: "omo-models", machine: "studio" })).omo;
  expect(studio).toMatchObject({ machine: "studio", where: "studio:~/.omo/omo.jsonc", present: false, error: null, models: [] });
  expect(studio.modelsError).toStartWith("omo --list-models failed");
  expect(ssh).toContain("sh -s read");

  expect(await admin.handle({ op: "omo-models", machine: "mac-mini" })).toEqual({
    ok: false, error: "the runner on mac-mini cannot edit omo's category models yet; update it on that machine (dori update)",
  });
  expect(await admin.handle({ op: "omo-model-set", machine: "mac-mini", category: "quick", model: "a/b", reasoning: "" })).toEqual({
    ok: false, error: "the runner on mac-mini cannot edit omo's category models yet; update it on that machine (dori update)",
  });
  // A runner that is not connected but has an ssh target is still reached over ssh.
  expect(ok(await admin.handle({ op: "omo-models", machine: "attic" })).omo.where).toBe("attic:~/.omo/omo.jsonc");
  expect(await admin.handle({ op: "omo-models", machine: "gone" })).toEqual({ ok: false, error: "gone is not connected and the host has no ssh target for it" });
});
