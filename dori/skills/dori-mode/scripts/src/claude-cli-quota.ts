import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { type QuotaResult, quotaText, skipReason, type UsageLookup } from "./claude-quota.ts";

/**
 * Claude usage read through omo's Claude Agent SDK executable for the accounts omo cannot read itself.
 *
 * omo polls a Claude account's usage with the access token it finds in the account's `.credentials.json`. On macOS the
 * CLI keeps that token in the login keychain instead, and omo never refreshes a token (the CLI does, only right before
 * a request), so an idle or keychain-stored account keeps omo's last report forever and turns `stale-read`.
 *
 * For such an account `claude -p /usage` runs with the account's `CLAUDE_CONFIG_DIR`: a local command (no model turn,
 * no cost) that refreshes an expired token through the CLI's own lock and store, then prints the usage. Dori never
 * reads a token or calls the OAuth token endpoint, so the CLI and omo's lanes keep one refresh token between them.
 *
 * The `claude` that runs is the one omo downloads for its own Claude sessions (`omoSdkClaude`), never one on PATH, so
 * dori needs no Claude CLI install of its own.
 */

/** An omo read older than this means omo is not polling the account (omo polls Claude usage every 5 minutes). */
export const CLI_READ_AFTER_MS = 10 * 60_000;

/** A Claude account omo signed in through the Claude CLI: omo's account name and its `CLAUDE_CONFIG_DIR`. */
export type ClaudeCliAccount = { readonly name: string; readonly configDir: string };

const DIR_ID = /^[0-9a-f]{32}$/;

/** The Claude CLI accounts in omo's `auth.json` under `agentDir` (only their names and dirs); none when unreadable. */
export const omoClaudeCliAccounts = (agentDir = join(homedir(), ".omo", "agent")): ClaudeCliAccount[] => {
  let stored: unknown;
  try {
    stored = (JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>)["anthropic-subscription"];
  } catch { return []; }
  const accounts = (stored as { accounts?: unknown } | undefined)?.accounts;
  return (Array.isArray(accounts) ? accounts : []).flatMap((a: { name?: unknown; store?: unknown; dirId?: unknown; signInRequired?: unknown }) =>
    typeof a.name === "string" && a.store === "claude-cli" && typeof a.dirId === "string" && DIR_ID.test(a.dirId) && a.signInRequired === undefined
      ? [{ name: a.name, configDir: join(agentDir, "anthropic-subscription-claude", a.dirId) }] : []);
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const wallOf = (ms: number, timeZone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    .formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]));
  return { year: parts.year ?? 0, month: (parts.month ?? 1) - 1, day: parts.day ?? 1, hour: parts.hour ?? 0, minute: parts.minute ?? 0 };
};

const zonedTime = (year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number => {
  const wanted = Date.UTC(year, month, day, hour, minute);
  let ms = wanted;
  for (let i = 0; i < 2; i++) {
    const w = wallOf(ms, timeZone);
    ms += wanted - Date.UTC(w.year, w.month, w.day, w.hour, w.minute);
  }
  return ms;
};

/**
 * The reset time `/usage` prints ("Dec 2 at 7:09pm (Asia/Seoul)", "Dec 2, 7:09pm (Asia/Seoul)", "11am (Asia/Seoul)") as epoch ms, the first such
 * time after a day before `now`; undefined when it does not read as one.
 */
export const parseResetAt = (text: string, now: number): number | undefined => {
  const m = /^(?:([A-Z][a-z]{2}) (\d{1,2})(?:,? (\d{4}))?(?: at|,) )?(\d{1,2})(?::(\d{2}))?\s*(am|pm) \(([^)]+)\)$/i.exec(text.trim());
  if (!m) return undefined;
  const [, mon, day, year, hourText, minuteText, meridiem, timeZone = ""] = m;
  const hour = (Number(hourText) % 12) + (meridiem?.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(minuteText ?? 0);
  try {
    const today = wallOf(now, timeZone);
    if (mon === undefined) {
      const at = zonedTime(today.year, today.month, today.day, hour, minute, timeZone);
      return at < now - 60_000 ? zonedTime(today.year, today.month, today.day + 1, hour, minute, timeZone) : at;
    }
    const month = MONTHS.findIndex((name) => name.toLowerCase() === mon.toLowerCase());
    if (month < 0) return undefined;
    if (year !== undefined) return zonedTime(Number(year), month, Number(day), hour, minute, timeZone);
    const at = zonedTime(today.year, month, Number(day), hour, minute, timeZone);
    return at < now - 86_400_000 ? zonedTime(today.year + 1, month, Number(day), hour, minute, timeZone) : at;
  } catch {
    return undefined; // not a time zone Intl knows
  }
};

/** `/usage`'s window lines under the labels the quota block uses; other lines (per-model weeks, advice) are not windows. */
const USAGE_LINES: readonly (readonly [RegExp, string])[] = [[/^Current session:/i, "Five-hour"], [/^Current week \(all models\):/i, "Weekly"]];

/**
 * The windows of `claude -p /usage --output-format json` output: a local `usage` command with no model turn whose
 * text has a session or all-models week line. Undefined for anything else (a failure, a CLI that sent `/usage` to the
 * model, a text it no longer prints that way), so an unread account never reads as 0%.
 */
export const parseCliUsage = (stdout: string, now: number): NonNullable<QuotaResult["windows"]> | undefined => {
  let out: { type?: unknown; is_error?: unknown; local_command?: unknown; num_turns?: unknown; result?: unknown };
  try { out = JSON.parse(stdout) as typeof out; } catch { return undefined; }
  if (out.type !== "result" || out.is_error !== false || out.local_command !== "usage" || out.num_turns !== 0 || typeof out.result !== "string") return undefined;
  const windows = out.result.split("\n").flatMap((line) => {
    const label = USAGE_LINES.find(([pattern]) => pattern.test(line.trim()))?.[1];
    const m = label ? /:\s*(\d{1,3})% used(?:\s*·\s*resets (.+))?$/.exec(line.trim()) : null;
    if (!label || !m) return [];
    const resetAt = m[2] === undefined ? undefined : parseResetAt(m[2], now);
    return [{ label, remainingPercent: 100 - Math.min(100, Number(m[1])), ...(resetAt !== undefined ? { resetAt: new Date(resetAt).toISOString() } : {}) }];
  });
  return windows.length ? windows : undefined;
};

const SDK_PACKAGE = /^@anthropic-ai\/claude-agent-sdk-[a-z0-9-]+$/;
const SDK_VERSION = /^\d+\.\d+\.\d+[0-9A-Za-z.-]*$/;

/**
 * The Claude Agent SDK executable omo downloaded under `runtimeRoot`:
 * `<omo version>/claude-code/@anthropic-ai+claude-agent-sdk-<platform>/<sdk version>/claude`, the package and version
 * being the ones `<omo version>/claude-code-pin.json` pins. The newest omo version that has it wins; undefined when
 * none does (omo has not run a Claude session yet, or keeps it elsewhere).
 */
export const omoSdkClaude = (runtimeRoot = join(homedir(), ".omo", "binary-runtime")): string | undefined => {
  let versions: string[];
  try { versions = readdirSync(runtimeRoot); } catch { return undefined; }
  for (const omo of versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    try {
      const pin = JSON.parse(readFileSync(join(runtimeRoot, omo, "claude-code-pin.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (typeof pin.name !== "string" || !SDK_PACKAGE.test(pin.name) || typeof pin.version !== "string" || !SDK_VERSION.test(pin.version)) continue;
      const path = join(runtimeRoot, omo, "claude-code", pin.name.replace("/", "+"), pin.version, "claude");
      if (statSync(path).isFile()) return path;
    } catch { /* no pin or no executable in this omo version */ }
  }
  return undefined;
};

/** Variables that would make the CLI use another credential than the account's own login. */
const FOREIGN_AUTH_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/** How long one `claude -p /usage` may run (it takes a few seconds) before the account is left unread. */
export const CLI_READ_TIMEOUT_MS = 10_000;

/** One account's usage windows from a CLI read, or why the read failed (a short reason for the account's hold). */
export type CliUsage = NonNullable<QuotaResult["windows"]> | { readonly failed: string };

/**
 * One account's usage from `claude -p /usage` run in its config dir; it never throws, and a failed read says why
 * (including when omo has no SDK executable), so the read is optional.
 */
export type CliUsageRead = (account: ClaudeCliAccount, signal: AbortSignal) => Promise<CliUsage>;

const abortWhy = (caller: AbortSignal): string => (caller.aborted ? "aborted" : "timed out");

export const claudeCliUsageRead = (executable: () => string | undefined = omoSdkClaude, timeoutMs = CLI_READ_TIMEOUT_MS): CliUsageRead => async (account, caller) => {
  const path = executable();
  if (path === undefined) return { failed: "no SDK executable" };
  const signal = AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]);
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: account.configDir };
  for (const name of FOREIGN_AUTH_ENV) delete env[name];
  try {
    const proc = Bun.spawn([path, "-p", "/usage", "--output-format", "json", "--no-session-persistence"], { cwd: tmpdir(), env, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal });
    const stdout = await new Response(proc.stdout).text();
    const code = await proc.exited;
    // An aborted read kills the process, which then exits non-zero: name the abort, not the exit code.
    if (signal.aborted) return { failed: abortWhy(caller) };
    if (code !== 0) return { failed: `exit ${code}` };
    return parseCliUsage(stdout, Date.now()) ?? { failed: "unreadable output" };
  } catch {
    return { failed: signal.aborted ? abortWhy(caller) : "could not run" }; // the executable went away, or aborted
  }
};

export type ClaudeCliReadsOptions = {
  /** The Claude CLI accounts omo has; read only when some Claude result needs a CLI read. */
  readonly accounts: () => readonly ClaudeCliAccount[];
  /** The newest good read the shared cache holds for an account, with when it was made (quota-cache.ts). */
  readonly cached: (result: QuotaResult) => { readonly at: number; readonly result: QuotaResult } | undefined;
  readonly read: CliUsageRead;
  readonly now: () => number;
};

const CLAUDE_PROVIDER = "claude-sdk-oauth";
const hasWindows = (r: QuotaResult): boolean => r.kind === "success" && (r.windows ?? []).length > 0;

/**
 * `lookup` with every Claude account omo has not read within CLI_READ_AFTER_MS replaced by its newest read: the
 * shared cache's when that one is recent enough, else a fresh `claude -p /usage`. An account the CLI cannot read
 * either keeps omo's windows when that one has some (the cache still counts it stale by its age) with `reason` saying
 * why the CLI read failed, else becomes unavailable with omo's reason and why the CLI read failed.
 */
export const withClaudeCliReads = (lookup: UsageLookup, { accounts, cached, read, now }: ClaudeCliReadsOptions): UsageLookup => async (signal) => {
  const looked = await lookup(signal);
  const at = now();
  const readAt = (r: QuotaResult): number => (hasWindows(r) ? r.reportedAt ?? at : -Infinity);
  const due = looked.results.filter((r) => r.provider === CLAUDE_PROVIDER && at - readAt(r) > CLI_READ_AFTER_MS);
  if (!due.length) return looked;
  const known = accounts();
  const claudeResults = looked.results.filter((r) => r.provider === CLAUDE_PROVIDER).length;
  const replaced = new Map(await Promise.all(due.map(async (r): Promise<[QuotaResult, QuotaResult]> => {
    const prior = cached(r);
    if (prior && hasWindows(prior.result) && prior.at > readAt(r) && at - prior.at <= CLI_READ_AFTER_MS) return [r, { ...prior.result, reportedAt: prior.at }];
    // omo names an account only when its provider has more than one (claude-quota.ts quotaResultsOf).
    const account = known.find((a) => a.name === r.account) ?? (r.account === undefined && claudeResults === 1 && known.length === 1 ? known[0] : undefined);
    if (!account) return [r, r];
    const got = await read(account, signal);
    if (Array.isArray(got)) return [r, { kind: "success", provider: r.provider, ...(r.account !== undefined ? { account: r.account } : {}), windows: got, reportedAt: now() }];
    const why = (got as { failed: string }).failed;
    if (hasWindows(r)) return [r, { ...r, reason: `cli read: ${why}` }];
    return [r, { kind: "unavailable", provider: r.provider, ...(r.account !== undefined ? { account: r.account } : {}), reason: `${skipReason(r)}; cli read: ${why}` }];
  })));
  const results = looked.results.map((r) => replaced.get(r) ?? r);
  return { ...looked, results, text: quotaText(results, at) };
};
