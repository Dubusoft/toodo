import { tmpdir } from "node:os";

import { displayTime } from "./display-time.ts";
import type { SupervisorQuotaAccount, SupervisorQuotaWindow } from "../../../../../src/lib/supervisor-status.ts";
import { cacheNoteLines, type QuotaCacheNote } from "./quota-presentation.ts";

/** One account's quota read (see quotaResultsOf). */
export type QuotaResult = {
  readonly kind: string;
  readonly provider: string;
  readonly account?: string;
  /** Why an unavailable or failed result has no usage: a string, or `{ type, status? }` for a failure. */
  readonly reason?: unknown;
  /** A failed request's Retry-After, in seconds. */
  readonly retryAfterSeconds?: number;
  readonly windows?: readonly { readonly label: string; readonly remainingPercent: number; readonly resetAt?: Date | string }[];
  /** When the provider reported these windows (epoch ms); absent means at the lookup. */
  readonly reportedAt?: number;
};

/** Percent used (0-100) and the reset time (epoch ms) of one Claude window. */
export type ClaudeWindow = { readonly usedPct: number; readonly resetAt?: number };

/** One Claude account's windows; absent windows were not reported. */
export type ClaudeAccount = { readonly name: string; readonly fiveHour?: ClaudeWindow; readonly weekly?: ClaudeWindow };

/** Claude subscription usage of every account that answered (see classifyClaude). */
export type ClaudeUsage = { readonly at: number; readonly accounts: readonly ClaudeAccount[] };

const CLAUDE_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "claude-sdk-oauth"]);

/** The quota provider id of each omo provider id. */
const QUOTA_PROVIDER_OF: Readonly<Record<string, string>> = {
  "anthropic-subscription": "claude-sdk-oauth", "claude-sdk-oauth": "claude-sdk-oauth", anthropic: "anthropic",
  "chatgpt-subscription": "openai-codex", "openai-codex": "openai-codex",
};

/**
 * The quota provider that serves `model` ("anthropic-subscription/claude-opus-5-5"): one id, or none when the
 * model names no provider or no quota is read for it.
 */
export const quotaProvidersFor = (model: string): ReadonlySet<string> => {
  const provider = model.includes("/") ? QUOTA_PROVIDER_OF[model.slice(0, model.indexOf("/"))] : undefined;
  return new Set(provider ? [provider] : []);
};

const windowOf = (w: NonNullable<QuotaResult["windows"]>[number]): ClaudeWindow => {
  const usedPct = Math.round(Math.min(100, Math.max(0, 100 - (Number.isFinite(w.remainingPercent) ? w.remainingPercent : 0))));
  const reset = w.resetAt === undefined ? NaN : new Date(w.resetAt).getTime();
  return { usedPct, ...(Number.isFinite(reset) ? { resetAt: reset } : {}) };
};

const FIVE_HOUR = /five|5\s*h/i;
const WEEKLY = /week|7\s*d/i;

/** A Claude account whose usage could not be read (expired token, failed request, no window), so it is left out. */
export type ClaudeSkip = { readonly name: string; readonly reason: string };

const skipReason = (r: QuotaResult): string => {
  if (typeof r.reason === "string") return r.reason;
  if (typeof r.reason === "object" && r.reason !== null) {
    const { type, status } = r.reason as { type?: unknown; status?: unknown };
    if (typeof type === "string") return typeof status === "number" ? `${type} ${status}` : type;
  }
  return r.kind === "success" ? "no-quota-windows" : r.kind;
};

/**
 * Splits quota results by account of `providers` (default: anthropic and claude-sdk-oauth). `usage` has every account
 * that answered with a 5h or 7d window (undefined when none did); `skipped` has every other one, with why, and the readable
 * accounts alone decide the usage. A provider nobody signed into (unlabelled oauth-not-configured) is not an account and
 * is not listed.
 */
export const classifyClaude = (results: readonly QuotaResult[], at: number, providers = CLAUDE_PROVIDERS): { usage?: ClaudeUsage; skipped: ClaudeSkip[] } => {
  const accounts: ClaudeAccount[] = [];
  const skipped: ClaudeSkip[] = [];
  for (const r of results) {
    if (!providers.has(r.provider)) continue;
    const name = r.account || r.provider;
    let fiveHour: ClaudeWindow | undefined;
    let weekly: ClaudeWindow | undefined;
    for (const w of r.kind === "success" ? r.windows ?? [] : []) {
      if (FIVE_HOUR.test(w.label)) fiveHour = windowOf(w);
      else if (WEEKLY.test(w.label) && !weekly) weekly = windowOf(w);
    }
    if (fiveHour || weekly) accounts.push({ name, ...(fiveHour ? { fiveHour } : {}), ...(weekly ? { weekly } : {}) });
    else if (!(r.account === undefined && r.reason === "oauth-not-configured")) skipped.push({ name, reason: skipReason(r) });
  }
  return { ...(accounts.length ? { usage: { at, accounts } } : {}), skipped };
};

/** "default (token-expired), account-3 (http-error 429)". */
export const skippedText = (skipped: readonly ClaudeSkip[]): string => skipped.map((s) => `${s.name} (${s.reason})`).join(", ");

/**
 * Time left until a reset, as the quota block shows it: whole days plus whole hours ("2d 6h", days alone when no hour
 * remains) from 24h up, half-hours below 24h, whole minutes below 1h. Every step rounds down.
 */
export const resetIn = (resetAt: number, now: number): string => {
  if (resetAt - now <= 0) return "now";
  const totalMinutes = Math.floor((resetAt - now) / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const days = Math.floor(totalMinutes / 1440);
  if (days > 0) {
    const hours = Math.floor((totalMinutes % 1440) / 60);
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  return `${Math.floor(totalMinutes / 30) / 2}h`;
};

const windowText = (name: string, w: ClaudeWindow, now: number, timeZone: string | undefined): string =>
  `${name} ${w.usedPct}% used${w.resetAt !== undefined ? ` (resets in ${resetIn(w.resetAt, now)}, ${displayTime(w.resetAt, timeZone, "short")})` : ""}`;

/** One line: "QUOTA | Claude default: 5h 85% used (resets in 3h, ...), 7d 40% used | login-2: 7d 10% used". Usage only, no verdict. */
export const usageLine = (usage: ClaudeUsage, timeZone?: string): string =>
  `QUOTA | Claude ${usage.accounts.map((a) => `${a.name}: ${[
    ...(a.fiveHour ? [windowText("5h", a.fiveHour, usage.at, timeZone)] : []),
    ...(a.weekly ? [windowText("7d", a.weekly, usage.at, timeZone)] : []),
  ].join(", ")}`).join(" | ")}`;

export const NO_CLAUDE = "QUOTA | no Claude subscription usage reported";

/** A Claude usage read: the quota results plus their formatted text, and where a cached read came from (quota-cache.ts). */
export type UsageLookup = (signal: AbortSignal) => Promise<{ readonly results: readonly QuotaResult[]; readonly text: string; readonly cache?: QuotaCacheNote }>;

/** omo's record of one subscription account's limit windows (RPC `get_subscription_limits`). */
export type OmoLimits = {
  readonly provider: string;
  readonly account: string;
  readonly windows: readonly { readonly label: string; readonly usedPercent: number; readonly resetsAt?: string }[];
  readonly reportedAt?: string;
  readonly error?: string;
};

/** omo's window labels as the quota block names them, in its order; other windows (per-model weekly limits) are not shown. */
const WINDOW_LABELS: readonly (readonly [string, string])[] = [["5h", "Five-hour"], ["7d", "Weekly"]];

/**
 * omo's records as quota results, one per account: the provider under its quota id (QUOTA_PROVIDER_OF; others are
 * dropped), the account named only when its provider has more than one, `reportedAt` from omo's report. A record with
 * no 5h or 7d window is unavailable with omo's error, so an unread account never reads as 0%.
 */
export const quotaResultsOf = (records: readonly OmoLimits[]): QuotaResult[] => {
  const known = records.flatMap((r) => (QUOTA_PROVIDER_OF[r.provider] ? [{ ...r, provider: QUOTA_PROVIDER_OF[r.provider] ?? r.provider }] : []));
  return known.map((r): QuotaResult => {
    const account = known.filter((o) => o.provider === r.provider).length > 1 ? { account: r.account } : {};
    const windows = WINDOW_LABELS.flatMap(([id, label]) => {
      const w = r.windows.find((x) => x.label === id);
      return w && Number.isFinite(w.usedPercent) ? [{ label, remainingPercent: 100 - w.usedPercent, ...(w.resetsAt ? { resetAt: w.resetsAt } : {}) }] : [];
    });
    if (!windows.length) return { kind: "unavailable", provider: r.provider, ...account, reason: r.error ?? "no-quota-windows" };
    const reportedAt = r.reportedAt === undefined ? NaN : Date.parse(r.reportedAt);
    return { kind: "success", provider: r.provider, ...account, windows, ...(Number.isFinite(reportedAt) ? { reportedAt } : {}) };
  });
};

const DISPLAY_NAMES: Readonly<Record<string, string>> = { "openai-codex": "OpenAI", anthropic: "Anthropic", "claude-sdk-oauth": "Claude SDK" };
const ROW_INDENT = " ".repeat(5);
const BAR_WIDTH = 25;

const windowRows = (w: NonNullable<QuotaResult["windows"]>[number], now: number): string[] => {
  const percent = Number.isNaN(w.remainingPercent) ? 0 : Math.round(Math.min(100, Math.max(0, w.remainingPercent)));
  const head = `${ROW_INDENT}${w.label}`;
  const reset = w.resetAt === undefined ? NaN : new Date(w.resetAt).getTime();
  const resetText = Number.isFinite(reset) ? resetIn(reset, now) : "";
  const filled = Math.round((percent * BAR_WIDTH) / 100);
  return [
    resetText ? `${head}${" ".repeat(Math.max(1, ROW_INDENT.length + BAR_WIDTH - head.length - resetText.length))}${resetText}` : head,
    `${ROW_INDENT}${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)} ${percent}%`,
  ];
};

/** The quota block omo's `/quota` showed: per account a `[Provider: account]` header and a bar per window, or why it has none. */
export const quotaText = (results: readonly QuotaResult[], now: number): string => results.map((r) => {
  const head = `   [${DISPLAY_NAMES[r.provider] ?? r.provider}${r.account !== undefined ? `: ${r.account}` : ""}]`;
  return r.kind === "success" ? [head, ...(r.windows ?? []).flatMap((w) => windowRows(w, now))].join("\n") : `${head}: ${skipReason(r)}`;
}).join("\n\n");

/**
 * The same results per account, as the status panel draws them: its provider's display name, its 5h and 7d windows as
 * percent used, why it has none, and the cache notes that name it (a stale read, a backoff after a 429).
 */
export const quotaAccounts = (results: readonly QuotaResult[], cache?: QuotaCacheNote): SupervisorQuotaAccount[] => results.map((r) => {
  const same = (n: { readonly provider: string; readonly account?: string }) => n.provider === r.provider && n.account === r.account;
  const windows = (r.kind === "success" ? r.windows ?? [] : []).flatMap((w): SupervisorQuotaWindow[] => {
    const window = FIVE_HOUR.test(w.label) ? "5h" : WEEKLY.test(w.label) ? "7d" : undefined;
    if (!window) return [];
    const { usedPct, resetAt } = windowOf(w);
    return [{ window, usedPct, resetAt: resetAt ?? null }];
  });
  return {
    provider: DISPLAY_NAMES[r.provider] ?? r.provider,
    account: r.account ?? null,
    windows,
    unavailable: windows.length ? null : skipReason(r),
    staleSince: cache?.stale.find(same)?.at ?? null,
    backoffUntil: cache?.backoff.find(same)?.until ?? null,
  };
});

/** The omo command that answers RPC requests with no session, context files or skills. */
const OMO_RPC: readonly string[] = ["omo", "--mode", "rpc", "--no-session", "--no-context-files", "--no-skills"];

const REQUEST_ID = "dori-quota";

type RpcRecord = { readonly id?: unknown; readonly type?: unknown; readonly success?: boolean; readonly error?: string; readonly data?: { readonly accounts?: readonly OmoLimits[] } };

/** The response to REQUEST_ID among omo's RPC output lines (events and other records come first). */
const responseOf = async (stdout: ReadableStream<Uint8Array>): Promise<RpcRecord> => {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of stdout) {
    buffered += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (!line.includes(REQUEST_ID)) continue;
      const record = JSON.parse(line) as RpcRecord;
      if (record.id === REQUEST_ID && record.type === "response") return record;
    }
  }
  throw new Error("omo exited before answering get_subscription_limits");
};

/**
 * omo's subscription limits (RPC `get_subscription_limits`, which only reads: no session or model turn) as quota results
 * and their text. omo polls every signed-in Claude and ChatGPT subscription account's usage itself.
 */
export const omoQuotaLookup = (argv: readonly string[] = OMO_RPC): UsageLookup => async (signal) => {
  signal.throwIfAborted();
  const proc = Bun.spawn([...argv], { cwd: tmpdir(), stdin: "pipe", stdout: "pipe", stderr: "ignore", signal });
  try {
    proc.stdin.write(`${JSON.stringify({ id: REQUEST_ID, type: "get_subscription_limits" })}\n`);
    proc.stdin.flush();
    const response = await responseOf(proc.stdout).catch((e: unknown) => { signal.throwIfAborted(); throw e; });
    if (!response.success) throw new Error(`omo get_subscription_limits failed: ${response.error ?? "no reason given"}`);
    const results = quotaResultsOf(response.data?.accounts ?? []);
    return { results, text: quotaText(results, Date.now()) };
  } finally {
    proc.kill();
  }
};

/** The quota text, the Claude usage when a Claude account answered, and the Claude accounts left out. */
export type UsageRead = { readonly text: string; readonly usage?: ClaudeUsage; readonly skipped: readonly ClaudeSkip[]; readonly cache?: QuotaCacheNote };

/** `providers` narrows which quota providers count (default: the Claude ones, see classifyClaude). */
export const readUsage = async (lookup: UsageLookup, now: number, signal: AbortSignal, providers = CLAUDE_PROVIDERS): Promise<UsageRead> => {
  const { results, text, cache } = await lookup(signal);
  return { text, ...classifyClaude(results, now, providers), ...(cache ? { cache } : {}) };
};

/**
 * The quota text of one read made at `now`, as the status panel shows it (status-panel.ts): the usage block (it
 * already shows reset times), after lines saying when it came from the cache, which accounts are stale and which
 * back off after a 429.
 */
export const quotaReportText = ({ text, cache }: { readonly text: string; readonly cache?: QuotaCacheNote }, now: number, timeZone?: string): string => {
  const notes = cacheNoteLines(cache, now, timeZone);
  return notes.length ? `${notes.join("\n")}\n\n${text}` : text;
};
