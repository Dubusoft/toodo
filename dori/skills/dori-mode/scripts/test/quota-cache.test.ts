import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { quotaSummary } from "../src/autopilot-cli.ts";
import { DEFAULT_AUTOPILOT, judge, singleHost, type ToodoTask } from "../src/autopilot.ts";
import { type QuotaResult, classifyClaude, readUsage, type UsageLookup } from "../src/claude-quota.ts";
import { cachedQuotaLookup, cachedQuotaPeek, DEFAULT_BACKOFF_SEC, STALE_READ_MAX_MS } from "../src/quota-cache.ts";
import { cacheNoteLines } from "../src/quota-presentation.ts";

const T0 = Date.parse("2026-11-12T03:00:00.000Z");
const TTL = 90_000;
const SIGNAL = AbortSignal.timeout(5_000);

const good = (account: string, weekLeft: number): QuotaResult => ({
  kind: "success", provider: "claude-sdk-oauth", account, windows: [{ label: "Weekly", remainingPercent: weekLeft }],
});
const limited = (account: string, retryAfterSeconds?: number): QuotaResult => ({
  kind: "failure", provider: "claude-sdk-oauth", account, reason: { type: "http-error", status: 429 },
  ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
});

let dir = "";
let now = T0;
let answers: QuotaResult[][] = [];
let calls = 0;

const fake: UsageLookup = async () => {
  const results = answers[Math.min(calls, answers.length - 1)] ?? [];
  calls++;
  return { results, text: `pi-quota text ${calls}` };
};
const cached = (lookup: UsageLookup = fake) => cachedQuotaLookup(lookup, { path: join(dir, "quota-cache.json"), ttlMs: TTL, now: () => now });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "quota-cache-")); now = T0; answers = []; calls = 0; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("a read within the TTL is served from the shared file without calling the endpoints; an expired one refreshes", async () => {
  answers = [[good("a", 60)], [good("a", 40)]];
  const first = await cached()(SIGNAL);
  expect(first.cache?.refreshed).toBe(true);
  now += TTL - 1;
  // A second lookup over the same file (another process) sees the first one's read.
  const second = await cached()(SIGNAL);
  expect(calls).toBe(1);
  expect(second.cache?.refreshed).toBe(false);
  expect(second.results).toEqual([good("a", 60)]);
  expect(cacheNoteLines(second.cache, now)).toEqual(["QUOTA | cached read from 1m ago"]);
  now += 1;
  const third = await cached()(SIGNAL);
  expect(calls).toBe(2);
  expect(third.results).toEqual([good("a", 40)]);
  expect(third.text).toContain("40%");
});

test("after a 429 no lookup runs until Retry-After passes, and the account is served from its last good read", async () => {
  answers = [[good("a", 60), good("b", 90)], [limited("a", 600), good("b", 80)], [good("a", 50), good("b", 70)]];
  await cached()(SIGNAL);
  now += TTL;
  const hit = await cached()(SIGNAL);
  expect(calls).toBe(2);
  expect(hit.results).toEqual([good("a", 60), good("b", 80)]);
  expect(hit.cache?.backoff).toEqual([{ name: "a", provider: "claude-sdk-oauth", account: "a", until: now + 600_000 }]);
  expect(cacheNoteLines(hit.cache, now, "UTC")).toEqual([
    "QUOTA | Claude SDK a: last good read 1m ago",
    "QUOTA | Claude SDK a: rate-limited (HTTP 429), no usage call until 11-12 03:11 UTC",
  ]);
  now += 599_000;
  const waiting = await cached()(SIGNAL);
  expect(calls).toBe(2);
  expect(waiting.cache?.stale.map((s) => s.name)).toEqual(["a", "b"]);
  expect(cacheNoteLines(waiting.cache, now)).toContain("QUOTA | Claude SDK a: last good read 11m ago");
  now += 1_000;
  const after = await cached()(SIGNAL);
  expect(calls).toBe(3);
  expect(after.results).toEqual([good("a", 50), good("b", 70)]);
  expect(after.cache?.backoff).toEqual([]);
});

test("a 429 without Retry-After backs off for the default; with no good read yet the account stays skipped as http-error 429", async () => {
  answers = [[limited("a")], [good("a", 10)]];
  const read = await readUsage(cached(), now, SIGNAL);
  expect(read.usage).toBeUndefined();
  expect(read.skipped).toEqual([{ name: "a", reason: "http-error 429" }]);
  now += DEFAULT_BACKOFF_SEC * 1000 - 1;
  await cached()(SIGNAL);
  expect(calls).toBe(1);
  now += 1;
  await cached()(SIGNAL);
  expect(calls).toBe(2);
});

test("a good read is as old as omo's report: an old report is stale at once, and unreadable past the stale bound", async () => {
  answers = [[{ ...good("a", 60), reportedAt: T0 - 5 * 60_000 }, { ...good("b", 70), reportedAt: T0 - STALE_READ_MAX_MS - 1 }]];
  const read = await cached()(SIGNAL);
  expect(read.cache?.stale).toEqual([
    { name: "a", provider: "claude-sdk-oauth", account: "a", at: T0 - 5 * 60_000 },
    { name: "b", provider: "claude-sdk-oauth", account: "b", at: T0 - STALE_READ_MAX_MS - 1 },
  ]);
  expect(classifyClaude(read.results, now).skipped).toEqual([{ name: "b", reason: "stale-read" }]);
  // The block shows b as unread, not with the windows of its old report, and the note says how old that report is.
  expect(read.text).toContain("[Claude SDK: b]: stale-read");
  expect(read.text).not.toContain("30%");
  expect(cacheNoteLines(read.cache, now)).toContain("QUOTA | Claude SDK b: last good read 30m ago");
});

test("a stale read that carries a reason keeps it after stale-read", async () => {
  answers = [[{ ...good("a", 60), reason: "cli read: exit 1", reportedAt: T0 - STALE_READ_MAX_MS - 1 }]];
  const read = await readUsage(cached(), now, SIGNAL);
  expect(read.skipped).toEqual([{ name: "a", reason: "stale-read; cli read: exit 1" }]);
  expect(quotaSummary(read.usage, read.skipped, read.cache, now)).toEqual({ readable: false, skipped: ["a (stale-read; cli read: exit 1)"] });
});

test("cache notes name the provider, so same-named accounts of different providers stay apart", async () => {
  const old = T0 - 5 * 60_000;
  answers = [[{ ...good("default", 60), reportedAt: old }, { kind: "success", provider: "openai-codex", account: "default", windows: [{ label: "Weekly", remainingPercent: 90 }], reportedAt: old }]];
  const read = await cached()(SIGNAL);
  expect(cacheNoteLines(read.cache, now)).toEqual(["QUOTA | Claude SDK default: last good read 5m ago", "QUOTA | OpenAI default: last good read 5m ago"]);
});

test("the judge counts a stale read with its age as readable, and holds quota-unreadable once it passes the stale bound", async () => {
  answers = [[good("a", 60)], [limited("a", 3 * 3600)]];
  await cached()(SIGNAL);
  now += TTL;
  await cached()(SIGNAL);
  now += 20 * 60_000;
  const stale = await readUsage(cached(), now, SIGNAL);
  const summary = quotaSummary(stale.usage, stale.skipped, stale.cache, now);
  expect(summary).toEqual({ readable: true, accounts: [{ name: "a", maxUsedPct: 40 }], stale: ["a (21m)"] });

  now = T0 + STALE_READ_MAX_MS + 1;
  const expired = await readUsage(cached(), now, SIGNAL);
  expect(calls).toBe(2);
  expect(classifyClaude((await cached()(SIGNAL)).results, now).skipped).toEqual([{ name: "a", reason: "stale-read" }]);
  const unreadable = quotaSummary(expired.usage, expired.skipped, expired.cache, now);
  expect(unreadable).toEqual({ readable: false, skipped: ["a (stale-read)"] });
  const task: ToodoTask = {
    id: 1, workspaceId: 1, title: "t", description: "d", status: "planned", resolution: null, dependsOn: [], refs: ["owner:x"],
    criteria: [{ id: 11, text: "c", kind: "manual" }], wait: null, autopilot: true, dueDate: null, pausedAt: null, waitSetAt: null,
  };
  const ctx = { tasks: new Map([[1, task]]), ledger: [], openLanes: new Set<string>(), laneTasks: new Map(), hosts: singleHost({ ok: true }), config: DEFAULT_AUTOPILOT, blockingDecisionTasks: new Set<number>(), ownerRefFailures: new Map<string, string>() };
  expect(judge({ ...ctx, taskId: 1, quota: summary }).verdict).toBe("LAUNCH");
  expect(judge({ ...ctx, taskId: 1, quota: unreadable }).reasons).toContain("quota-unreadable");
});

test("a peek serves the file as it stands, expired with its stale note, never looks up, and has nothing without a file", async () => {
  const peek = cachedQuotaPeek({ path: join(dir, "quota-cache.json"), ttlMs: TTL, now: () => now });
  expect(peek()).toBeUndefined();
  answers = [[good("a", 60)]];
  await cached()(SIGNAL);
  now += TTL + 60_000;
  const read = peek();
  expect(calls).toBe(1);
  expect(read?.results).toEqual([good("a", 60)]);
  expect(read?.cache).toEqual({ fetchedAt: T0, refreshed: false, backoff: [], stale: [{ name: "a", provider: "claude-sdk-oauth", account: "a", at: T0 }] });
});

test("concurrent callers on an expired cache run one lookup; the rest wait for it and share its answer", async () => {
  let open = (): void => {};
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const slow: UsageLookup = async (signal) => { await gate; return fake(signal); };
  answers = [[good("a", 30)]];
  const reads = Promise.all(Array.from({ length: 5 }, () => cached(slow)(SIGNAL)));
  open();
  const all = await reads;
  expect(calls).toBe(1);
  expect(all.map((r) => r.results)).toEqual(Array.from({ length: 5 }, () => [good("a", 30)]));
  expect(all.filter((r) => r.cache?.refreshed).length).toBe(1);
});
