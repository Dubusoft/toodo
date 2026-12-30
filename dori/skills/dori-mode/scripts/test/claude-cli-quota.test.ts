import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ClaudeCliAccount, omoClaudeCliAccounts } from "../src/claude-cli-accounts.ts";
import { CLI_READ_AFTER_MS, claudeCliUsageRead, type CliUsageRead, omoSdkClaude, parseCliUsage, parseResetAt, withClaudeCliReads } from "../src/claude-cli-quota.ts";
import type { QuotaResult, UsageLookup } from "../src/claude-quota.ts";

const NOW = Date.parse("2026-12-02T06:47:54.000Z");
const SIGNAL = AbortSignal.timeout(5_000);

const USAGE_TEXT = [
  "You are currently using your subscription to power your Claude Code usage",
  "",
  "Current session: 49% used · resets Dec 2 at 7:09pm (Asia/Seoul)",
  "Current week (all models): 13% used · resets Dec 8 at 5:59pm (Asia/Seoul)",
  "Current week (Fable): 1% used · resets Dec 8 at 5:59pm (Asia/Seoul)",
  "",
  "Last 24h · 2350 requests · 144 sessions",
].join("\n");
const cliOutput = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, local_command: "usage", num_turns: 0, result: USAGE_TEXT, ...extra });

test("a /usage reset time reads in its own zone, rolling into the next year or day when it has passed", () => {
  expect(parseResetAt("Dec 2 at 7:09pm (Asia/Seoul)", NOW)).toBe(Date.parse("2026-12-02T10:09:00.000Z"));
  expect(parseResetAt("Dec 3 at 11am (Asia/Seoul)", NOW)).toBe(Date.parse("2026-12-03T02:00:00.000Z"));
  expect(parseResetAt("Dec 3, 11am (Asia/Seoul)", NOW)).toBe(Date.parse("2026-12-03T02:00:00.000Z"));
  expect(parseResetAt("Dec 2, 9:09pm (Asia/Seoul)", NOW)).toBe(Date.parse("2026-12-02T12:09:00.000Z"));
  expect(parseResetAt("Jan 4 at 12am (America/New_York)", NOW)).toBe(Date.parse("2027-01-04T05:00:00.000Z"));
  expect(parseResetAt("3:30pm (Asia/Seoul)", NOW)).toBe(Date.parse("2026-12-02T06:30:00.000Z") + 86_400_000);
  expect(parseResetAt("soon", NOW)).toBeUndefined();
  expect(parseResetAt("Dec 2 at 7pm (Not/AZone)", NOW)).toBeUndefined();
});

test("the CLI's /usage gives the session and all-models week windows, and anything but a local command gives none", () => {
  expect(parseCliUsage(cliOutput(), NOW)).toEqual([
    { label: "Five-hour", remainingPercent: 51, resetAt: "2026-12-02T10:09:00.000Z" },
    { label: "Weekly", remainingPercent: 87, resetAt: "2026-12-08T08:59:00.000Z" },
  ]);
  expect(parseCliUsage(cliOutput({ num_turns: 1 }), NOW)).toBeUndefined();
  expect(parseCliUsage(cliOutput({ is_error: true }), NOW)).toBeUndefined();
  expect(parseCliUsage(cliOutput({ result: "Usage is unavailable right now" }), NOW)).toBeUndefined();
  expect(parseCliUsage("not json", NOW)).toBeUndefined();
});

const omoRead = (account: string | undefined, reportedAt: number, weekUsed = 30): QuotaResult => ({
  kind: "success", provider: "claude-sdk-oauth", ...(account !== undefined ? { account } : {}), reportedAt,
  windows: [{ label: "Weekly", remainingPercent: 100 - weekUsed }],
});
const ACCOUNTS: ClaudeCliAccount[] = [{ name: "a", configDir: "/dirs/a" }, { name: "b", configDir: "/dirs/b" }];
const CLI_WINDOWS = [{ label: "Five-hour", remainingPercent: 40 }];

const run = async (results: QuotaResult[], opts: { cached?: Record<string, { at: number; result: QuotaResult }>; read?: CliUsageRead } = {}) => {
  const reads: string[] = [];
  const lookup: UsageLookup = async () => ({ results, text: "omo text" });
  const read: CliUsageRead = opts.read ?? (async () => CLI_WINDOWS);
  const looked = await withClaudeCliReads(lookup, {
    accounts: () => ACCOUNTS,
    cached: (r) => opts.cached?.[r.account ?? ""],
    read: async (account, signal) => { reads.push(account.name); return read(account, signal); },
    now: () => NOW,
  })(SIGNAL);
  return { looked, reads };
};

test("an account omo read recently is kept and no CLI runs; one omo has not read is read through the CLI", async () => {
  const codex: QuotaResult = { kind: "success", provider: "openai-codex", reportedAt: NOW - 3_600_000, windows: [{ label: "Weekly", remainingPercent: 1 }] };
  const fresh = await run([omoRead("a", NOW - CLI_READ_AFTER_MS), codex]);
  expect(fresh.reads).toEqual([]);
  expect(fresh.looked.text).toBe("omo text");

  const stale = await run([omoRead("a", NOW - CLI_READ_AFTER_MS - 1), omoRead("b", NOW - 60_000), { kind: "unavailable", provider: "claude-sdk-oauth", account: "c", reason: "no-quota-windows" }]);
  expect(stale.reads).toEqual(["a"]);
  expect(stale.looked.results).toEqual([
    { kind: "success", provider: "claude-sdk-oauth", account: "a", windows: CLI_WINDOWS, reportedAt: NOW },
    omoRead("b", NOW - 60_000),
    { kind: "unavailable", provider: "claude-sdk-oauth", account: "c", reason: "no-quota-windows" },
  ]);
  expect(stale.looked.text).toContain("[Claude SDK: a]");
});

test("a CLI read the cache made recently is reused without another CLI run, and an unread account keeps omo's result", async () => {
  const old = omoRead("a", NOW - 3_600_000);
  const cachedRead = { at: NOW - 120_000, result: { ...omoRead("a", NOW - 120_000, 70) } };
  const reused = await run([old], { cached: { a: cachedRead } });
  expect(reused.reads).toEqual([]);
  expect(reused.looked.results).toEqual([{ ...cachedRead.result, reportedAt: cachedRead.at }]);

  const failed = await run([old, omoRead("b", NOW - 3_600_000)], { read: async () => ({ failed: "exit 1" }) });
  expect(failed.reads).toEqual(["a", "b"]);
  expect(failed.looked.results).toEqual([{ ...old, reason: "cli read: exit 1" }, { ...omoRead("b", NOW - 3_600_000), reason: "cli read: exit 1" }]);
});

test("a failed CLI read says why in the reason of an account omo could not read", async () => {
  const unreadable: QuotaResult[] = [
    { kind: "unavailable", provider: "claude-sdk-oauth", account: "a", reason: "stale-read" },
    { kind: "unavailable", provider: "claude-sdk-oauth", account: "b", reason: { type: "http", status: 401 } },
  ];
  const { looked } = await run(unreadable, { read: async (account) => ({ failed: account.name === "a" ? "exit 1" : "timed out" }) });
  expect(looked.results).toEqual([
    { kind: "unavailable", provider: "claude-sdk-oauth", account: "a", reason: "stale-read; cli read: exit 1" },
    { kind: "unavailable", provider: "claude-sdk-oauth", account: "b", reason: "http 401; cli read: timed out" },
  ]);
});

test("a stale success result keeps its windows and says why after a failed CLI read", async () => {
  const stale = omoRead("a", NOW - 20 * 60_000);
  const { looked, reads } = await run([stale], { read: async () => ({ failed: "unreadable output" }) });
  expect(reads).toEqual(["a"]);
  expect(looked.results).toEqual([{ ...stale, reason: "cli read: unreadable output" }]);
});

test("the single unnamed Claude result is the single CLI account; an account omo has no dir for is not read", async () => {
  const one = await withClaudeCliReads(async () => ({ results: [omoRead(undefined, 0)], text: "" }), {
    accounts: () => ACCOUNTS.slice(0, 1), cached: () => undefined, now: () => NOW,
    read: async (account) => (account.name === "a" ? CLI_WINDOWS : { failed: "exit 1" }),
  })(SIGNAL);
  expect(one.results).toEqual([{ kind: "success", provider: "claude-sdk-oauth", windows: CLI_WINDOWS, reportedAt: NOW }]);
  const unknown = await run([omoRead("z", 0)]);
  expect(unknown.reads).toEqual([]);
});

let agentDir = "";
afterEach(() => { if (agentDir) rmSync(agentDir, { recursive: true, force: true }); agentDir = ""; });

const fakeClaude = (name: string, script: string): string => {
  agentDir ||= mkdtempSync(join(tmpdir(), "fake-claude-"));
  const path = join(agentDir, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
};

test("the CLI runs in the account's config dir without a foreign token; a missing or hanging CLI leaves the account unread", async () => {
  const answer = fakeClaude("claude", `[ "$CLAUDE_CONFIG_DIR" = /dirs/a ] && [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] && [ "$*" = "-p /usage --output-format json --no-session-persistence" ] || exit 1\ncat <<'EOF'\n${cliOutput()}\nEOF`);
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "other-login";
  try {
    const read = await claudeCliUsageRead(() => answer)(ACCOUNTS[0] as ClaudeCliAccount, SIGNAL);
    expect(Array.isArray(read) && read.map((w) => [w.label, w.remainingPercent])).toEqual([["Five-hour", 51], ["Weekly", 87]]);
    expect(await claudeCliUsageRead(() => answer)(ACCOUNTS[1] as ClaudeCliAccount, SIGNAL)).toEqual({ failed: "exit 1" });
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
  }
  expect(await claudeCliUsageRead(() => join(agentDir, "no-such-claude"))(ACCOUNTS[0] as ClaudeCliAccount, SIGNAL)).toEqual({ failed: "could not run" });
  expect(await claudeCliUsageRead(() => undefined)(ACCOUNTS[0] as ClaudeCliAccount, SIGNAL)).toEqual({ failed: "no SDK executable" });
  const hang = fakeClaude("hanging-claude", "exec sleep 30");
  const started = Date.now();
  expect(await claudeCliUsageRead(() => hang, 200)(ACCOUNTS[0] as ClaudeCliAccount, SIGNAL)).toEqual({ failed: "timed out" });
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("the executable is the SDK one the newest omo version pins and has downloaded; no runtime, pin or file gives none", () => {
  agentDir = mkdtempSync(join(tmpdir(), "omo-runtime-"));
  expect(omoSdkClaude(join(agentDir, "absent"))).toBeUndefined();
  const sdk = "@anthropic-ai+claude-agent-sdk-linux-x64";
  const install = (omo: string, pin: unknown, downloaded?: string): string => {
    mkdirSync(join(agentDir, omo), { recursive: true });
    writeFileSync(join(agentDir, omo, "claude-code-pin.json"), JSON.stringify(pin));
    if (downloaded === undefined) return "";
    mkdirSync(join(agentDir, omo, "claude-code", sdk, downloaded), { recursive: true });
    const path = join(agentDir, omo, "claude-code", sdk, downloaded, "claude");
    writeFileSync(path, "");
    return path;
  };
  const pin = { name: "@anthropic-ai/claude-agent-sdk-linux-x64", version: "0.3.321" };
  install("5.1.100", pin); // pinned, not downloaded yet
  install("5.1.95", { name: "../../elsewhere", version: "0.3.321" }, "0.3.321");
  expect(omoSdkClaude(agentDir)).toBeUndefined();
  install("5.1.9", pin, "0.3.321");
  const newest = install("5.1.90", pin, "0.3.321");
  install("5.1.90", pin, "0.3.300"); // an older download beside the pinned one
  expect(omoSdkClaude(agentDir)).toBe(newest);
});

test("omo's Claude CLI accounts are named with their config dirs; other slots and an unreadable auth.json give none", () => {
  agentDir = mkdtempSync(join(tmpdir(), "omo-agent-"));
  expect(omoClaudeCliAccounts(agentDir)).toEqual([]);
  const dirId = "b810153022bca8c8a45c50c8d05186ec";
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "anthropic-subscription": { type: "oauth", accounts: [
    { name: "a", store: "claude-cli", dirId },
    { name: "linked", store: "keychain", dirId },
    { name: "bad-dir", store: "claude-cli", dirId: "../x" },
    { name: "signed-out", store: "claude-cli", dirId, signInRequired: true },
  ] } }));
  expect(omoClaudeCliAccounts(agentDir)).toEqual([{ name: "a", configDir: join(agentDir, "anthropic-subscription-claude", dirId) }]);
});
