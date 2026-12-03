import { expect, test } from "bun:test";

import { DEFAULT_AUTOPILOT } from "../src/autopilot.ts";
import { autopilotQuotaProviders, autopilotQuotaProviderText, classifyClaude, NO_CLAUDE, quotaReportText, quotaResultsOf, quotaText, readUsage, resetIn, usageLine, type OmoLimits, type QuotaResult, type UsageLookup } from "../src/claude-quota.ts";

const NOW = Date.parse("2026-10-22T03:00:00.000Z");
const RESET_5H = Date.parse("2026-10-22T06:10:00.000Z"); // 15:10 KST
const RESET_7D = Date.parse("2026-10-23T13:00:00.000Z"); // 10-23 22:00 KST

const claude = (fiveLeft: number, weekLeft: number, extra: Partial<QuotaResult> = {}): QuotaResult => ({
  kind: "success", provider: "claude-sdk-oauth",
  windows: [{ label: "Five-hour", remainingPercent: fiveLeft, resetAt: new Date(RESET_5H) }, { label: "Weekly", remainingPercent: weekLeft, resetAt: new Date(RESET_7D) }],
  ...extra,
});
const openai: QuotaResult = { kind: "success", provider: "openai-codex", windows: [{ label: "Weekly", remainingPercent: 1 }] };
const lookupOf = (...results: QuotaResult[]): UsageLookup => async () => ({ results, text: "pi-quota text" });

test("Claude usage keeps every Claude account that answered; other providers and failed reads are ignored", () => {
  const results = [openai, { kind: "unavailable", provider: "anthropic" }, claude(10, 50, { account: "a" }), claude(60, 80, { account: "b" })];
  expect(classifyClaude(results, NOW).usage).toEqual({ at: NOW, accounts: [
    { name: "a", fiveHour: { usedPct: 90, resetAt: RESET_5H }, weekly: { usedPct: 50, resetAt: RESET_7D } },
    { name: "b", fiveHour: { usedPct: 40, resetAt: RESET_5H }, weekly: { usedPct: 20, resetAt: RESET_7D } },
  ] });
  expect(classifyClaude([openai], NOW).usage).toBeUndefined();
});

test("the quota text is pi-quota's own block with no QUOTA line, with or without a Claude account", async () => {
  for (const results of [[claude(15, 50)], [openai]]) {
    expect(quotaReportText(await lookupOf(...results)(AbortSignal.timeout(5_000)), Date.now())).toBe("pi-quota text");
  }
});

test("the dori quota line names every account with each window's usage and reset time, and no gate verdict", async () => {
  const read = await readUsage(lookupOf(claude(15, 50, { account: "a" }), { kind: "success", provider: "anthropic", account: "b", windows: [{ label: "Weekly", remainingPercent: 90 }] }), NOW, AbortSignal.timeout(5_000));
  expect(read.text).toBe("pi-quota text");
  expect(usageLine(read.usage ?? { at: NOW, accounts: [] }, "Asia/Seoul")).toBe("QUOTA | Claude a: 5h 85% used (resets in 3h 10m, 10-22 15:10 KST), 7d 50% used (resets in 1d 10h, 10-23 22:00 KST) | b: 7d 10% used");
  expect(usageLine(read.usage ?? { at: NOW, accounts: [] })).toContain("(resets in 3h 10m, 10-22 06:10 UTC)");
  expect(await readUsage(lookupOf(openai), NOW, AbortSignal.timeout(5_000))).toEqual({ text: "pi-quota text", skipped: [] });
  expect(NO_CLAUDE).toBe("QUOTA | no Claude subscription usage reported");
});

const codex = (account: string, windows: OmoLimits["windows"]): OmoLimits => ({ provider: "chatgpt-subscription", account, windows, reportedAt: "2026-11-30T02:09:00.000Z" });
const OMO_RECORDS: OmoLimits[] = [
  { provider: "anthropic-subscription", account: "default", reportedAt: "2026-11-29T02:49:08.781Z", windows: [
    { label: "7d", usedPercent: 55, resetsAt: "2026-12-03T02:00:00.044Z" }, { label: "7d fable", usedPercent: 0 }, { label: "5h", usedPercent: 20 }] },
  codex("default", [{ label: "7d", usedPercent: 9, resetsAt: "2026-11-30T07:43:46.000Z" }]),
  codex("login-2", [{ label: "5h", usedPercent: 53, resetsAt: "2026-11-30T04:58:40.000Z" }, { label: "7d", usedPercent: 8, resetsAt: "2026-12-06T23:58:40.000Z" }]),
  { provider: "cursor-subscription", account: "default", windows: [{ label: "7d", usedPercent: 1 }] },
];

test("omo's records become one quota result per account under its quota provider, 5h before 7d, unread ones unavailable", () => {
  const results = quotaResultsOf([...OMO_RECORDS, { provider: "anthropic-subscription", account: "b", windows: [], error: "auth stale - run /login" }]);
  expect(results).toEqual([
    { kind: "success", provider: "claude-sdk-oauth", account: "default", reportedAt: Date.parse("2026-11-29T02:49:08.781Z"), windows: [
      { label: "Five-hour", remainingPercent: 80 }, { label: "Weekly", remainingPercent: 45, resetAt: "2026-12-03T02:00:00.044Z" }] },
    { kind: "success", provider: "openai-codex", account: "default", reportedAt: Date.parse("2026-11-30T02:09:00.000Z"), windows: [{ label: "Weekly", remainingPercent: 91, resetAt: "2026-11-30T07:43:46.000Z" }] },
    { kind: "success", provider: "openai-codex", account: "login-2", reportedAt: Date.parse("2026-11-30T02:09:00.000Z"), windows: [
      { label: "Five-hour", remainingPercent: 47, resetAt: "2026-11-30T04:58:40.000Z" }, { label: "Weekly", remainingPercent: 92, resetAt: "2026-12-06T23:58:40.000Z" }] },
    { kind: "unavailable", provider: "claude-sdk-oauth", account: "b", reason: "auth stale - run /login" },
  ]);
  // A provider with one account stays unlabelled, as the quota block always showed it.
  expect(quotaResultsOf(OMO_RECORDS.slice(0, 1))[0]?.account).toBeUndefined();
  expect(classifyClaude(results, NOW).skipped).toEqual([{ name: "b", reason: "auth stale - run /login" }]);
});

test("the quota block draws a bar per window with the time left to its reset, right-aligned", () => {
  const now = Date.parse("2026-11-30T02:10:00.000Z");
  expect(quotaText(quotaResultsOf(OMO_RECORDS.slice(1, 3)), now)).toBe([
    "   [OpenAI: default]",
    "     Weekly             5h 33m",
    "     ███████████████████████░░ 91%",
    "",
    "   [OpenAI: login-2]",
    "     Five-hour          2h 48m",
    "     ████████████░░░░░░░░░░░░░ 47%",
    "     Weekly             6d 21h",
    "     ███████████████████████░░ 92%",
  ].join("\n"));
  expect(quotaText([{ kind: "unavailable", provider: "claude-sdk-oauth", reason: "auth stale - run /login" }], now)).toBe("   [Claude SDK]: auth stale - run /login");
});

test("the time to a reset counts like the Usage panel: the two largest whole units, and now in the last minute", () => {
  const H = 3_600_000;
  expect(resetIn(NOW + 54 * H + 59 * 60_000, NOW)).toBe("2d 6h");
  expect(resetIn(NOW + 48 * H + 59 * 60_000, NOW)).toBe("2d");
  expect(resetIn(NOW + 23 * H + 59 * 60_000, NOW)).toBe("23h 59m");
  expect(resetIn(NOW + 4 * H + 30_000, NOW)).toBe("4h");
  expect(resetIn(NOW + 59 * 60_000, NOW)).toBe("59m");
  expect(resetIn(NOW + 59_000, NOW)).toBe("now");
  expect(resetIn(NOW - 60_000, NOW)).toBe("now");
});

test("autopilot judges autopilot.quotaProvider when set, else the provider serving defaultModel", () => {
  const subscription = "anthropic-subscription/claude-opus-5-5";
  const derived = autopilotQuotaProviders({ defaultModel: subscription, autopilot: DEFAULT_AUTOPILOT });
  expect(derived).toEqual({ providers: new Set(["claude-sdk-oauth"]), source: "defaultModel" });
  expect(autopilotQuotaProviderText(derived, subscription)).toBe(`claude-sdk-oauth (from defaultModel ${subscription})`);
  const pinned = autopilotQuotaProviders({ defaultModel: subscription, autopilot: { ...DEFAULT_AUTOPILOT, quotaProvider: "openai-codex" } });
  expect(pinned).toEqual({ providers: new Set(["openai-codex"]), source: "autopilot.quotaProvider" });
  expect(autopilotQuotaProviderText(pinned, subscription)).toBe("openai-codex (autopilot.quotaProvider)");
  const none = autopilotQuotaProviders({ defaultModel: "bare-model", autopilot: DEFAULT_AUTOPILOT });
  expect(autopilotQuotaProviderText(none, "bare-model")).toBe("none (from defaultModel bare-model)");
});

test("the dori quota line says a window resets now in its last minute, not in 0m", () => {
  const usage = { at: RESET_5H - 30_000, accounts: [{ name: "a", fiveHour: { usedPct: 100, resetAt: RESET_5H } }] };
  expect(usageLine(usage, "Asia/Seoul")).toBe("QUOTA | Claude a: 5h 100% used (resets now, 10-22 15:10 KST)");
});
