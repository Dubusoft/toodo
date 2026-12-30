import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { omoClaudeCliAccounts } from "./claude-cli-accounts.ts";
import { claudeCliUsageRead, withClaudeCliReads } from "./claude-cli-quota.ts";
import { omoQuotaLookup, type QuotaResult, quotaText, type UsageLookup } from "./claude-quota.ts";
import { replaceFileAtomic } from "./durable-write.ts";
import { acquireStateLock, StateLockError } from "./state-lock.ts";
import type { QuotaCacheNote, QuotaNoteAccount } from "./quota-presentation.ts";

/**
 * One quota read shared by every caller (the autopilot judge, `dori quota`, the status panel) through a file in the
 * state dir, so the supervisor and CLI invocations together stay well under the usage endpoints' rate limit:
 *
 * - A read younger than the TTL is served from the file without calling the endpoints.
 * - An expired read is refreshed by one caller under a state lock; the others wait for it and reuse its answer, or
 *   serve the old file when the lock is not free within LOCK_WAIT_MS.
 * - An account that answers HTTP 429 backs off for its Retry-After (DEFAULT_BACKOFF_SEC when absent). One lookup reads
 *   every account, so no lookup runs at all until every backoff has passed; meanwhile each account is
 *   served from its last answer, and a rate-limited account from its last good read.
 * - A good read is as old as its provider's report (omo keeps an account's last report while it cannot poll it), and
 *   one older than STALE_READ_MAX_MS is no longer served as usage: the account reads as `stale-read` (with `; <why>` when the
 *   read carried a reason, such as a failed CLI read), so the
 *   judge holds `quota-unreadable` once no account has a read that recent.
 * - The quota block is drawn from the results as served, so it never shows windows the results no longer count, and
 *   the cache note gives every account's read older than the TTL with its time, a `stale-read` one included.
 * - A peek (the status panel's push while no panel is open) serves the file as it stands, expired or not, with the
 *   same notes, and never looks up or takes the lock, so it costs one file read.
 */

/** Seconds an account backs off after a 429 that carried no Retry-After. */
export const DEFAULT_BACKOFF_SEC = 300;

/**
 * The oldest good read still served as usage. Quota windows move slowly (5 h and 7 d), so a read under 30 minutes old
 * still decides a launch; past that the account counts as unreadable.
 */
export const STALE_READ_MAX_MS = 30 * 60_000;

const quotaCachePath = (stateDir: string): string => join(stateDir, "quota-cache.json");

type Stamped = { readonly at: number; readonly result: QuotaResult };

type CacheEntry = {
  /** The account's answer from the last lookup. */
  readonly latest: Stamped;
  /** Its last answer with usage windows. */
  readonly good?: Stamped;
  /** Epoch ms before which no lookup runs, after a 429. */
  readonly backoffUntil?: number;
};

type CacheFile = { readonly version: 1; readonly fetchedAt: number; readonly entries: Readonly<Record<string, CacheEntry>> };

/** How a cache note names the account of `r`. */
const noteAccountOf = (r: QuotaResult): QuotaNoteAccount =>
  ({ name: r.account || r.provider, provider: r.provider, ...(r.account !== undefined ? { account: r.account } : {}) });
const keyOf = (r: QuotaResult): string => `${r.provider}/${r.account ?? ""}`;
const isGood = (r: QuotaResult): boolean => r.kind === "success" && (r.windows ?? []).length > 0;

const isRateLimited = (r: QuotaResult): boolean => {
  if (r.kind !== "failure" || typeof r.reason !== "object" || r.reason === null) return false;
  const { type, status } = r.reason as { type?: unknown; status?: unknown };
  return type === "http-error" && status === 429;
};

const readCache = (path: string): CacheFile | undefined => {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CacheFile>;
    return parsed.version === 1 && typeof parsed.fetchedAt === "number" && parsed.entries && typeof parsed.entries === "object"
      ? parsed as CacheFile : undefined;
  } catch { return undefined; }
};

const writeCache = (path: string, file: CacheFile): void => {
  mkdirSync(dirname(path), { recursive: true });
  replaceFileAtomic(path, JSON.stringify(file), 0o600);
};

const backingOff = (file: CacheFile, now: number): boolean => Object.values(file.entries).some((e) => (e.backoffUntil ?? 0) > now);

/** The file still answers without a lookup: within the TTL, or some account is backing off. */
const servable = (file: CacheFile | undefined, now: number, ttlMs: number): file is CacheFile =>
  file !== undefined && (now - file.fetchedAt < ttlMs || backingOff(file, now));

/** The lookup's answers laid over the previous file. An account the lookup no longer reports is dropped. */
const merge = (prev: CacheFile | undefined, looked: { readonly results: readonly QuotaResult[] }, now: number): CacheFile => {
  const entries: Record<string, CacheEntry> = {};
  for (const result of looked.results) {
    const key = keyOf(result);
    const at = isGood(result) ? Math.min(now, result.reportedAt ?? now) : now;
    const good = isGood(result) ? { at, result } : prev?.entries[key]?.good;
    const backoffUntil = isRateLimited(result) ? now + (result.retryAfterSeconds ?? DEFAULT_BACKOFF_SEC) * 1000 : undefined;
    entries[key] = { latest: { at, result }, ...(good ? { good } : {}), ...(backoffUntil !== undefined ? { backoffUntil } : {}) };
  }
  return { version: 1, fetchedAt: now, entries };
};

const serve = (file: CacheFile, now: number, ttlMs: number, refreshed: boolean) => {
  const results: QuotaResult[] = [];
  const stale: QuotaCacheNote["stale"][number][] = [];
  const backoff: QuotaCacheNote["backoff"][number][] = [];
  for (const entry of Object.values(file.entries)) {
    const { latest, good } = entry;
    if ((entry.backoffUntil ?? 0) > now) backoff.push({ ...noteAccountOf(latest.result), until: entry.backoffUntil ?? 0 });
    const served = isRateLimited(latest.result) && good ? good : latest;
    if (!isGood(served.result)) { results.push(served.result); continue; }
    if (now - served.at >= ttlMs) stale.push({ ...noteAccountOf(served.result), at: served.at });
    if (now - served.at > STALE_READ_MAX_MS) {
      results.push({ kind: "unavailable", provider: served.result.provider, ...(served.result.account !== undefined ? { account: served.result.account } : {}), reason: typeof served.result.reason === "string" ? `stale-read; ${served.result.reason}` : "stale-read" });
      continue;
    }
    results.push(served.result);
  }
  const cache: QuotaCacheNote = { fetchedAt: file.fetchedAt, refreshed, backoff, stale };
  return { results, text: quotaText(results, now), cache };
};

type QuotaCacheOptions = { readonly path: string; readonly ttlMs: number; readonly now: () => number };

/** `lookup` behind the shared cache file at `path` (see the module comment). */
export const cachedQuotaLookup = (lookup: UsageLookup, { path, ttlMs, now }: QuotaCacheOptions): UsageLookup => async (signal) => {
  const first = readCache(path);
  if (servable(first, now(), ttlMs)) return serve(first, now(), ttlMs, false);
  let release: () => void;
  try {
    release = await acquireStateLock(`${path}.lock`);
  } catch (e) {
    // Another caller is still refreshing: its old answer is better than a second lookup.
    if (e instanceof StateLockError && first) return serve(first, now(), ttlMs, false);
    throw e;
  }
  try {
    const current = readCache(path);
    if (servable(current, now(), ttlMs)) return serve(current, now(), ttlMs, false);
    const looked = await lookup(signal);
    const merged = merge(current, looked, now());
    writeCache(path, merged);
    return serve(merged, merged.fetchedAt, ttlMs, true);
  } finally {
    release();
  }
};

/** The read of the cache file at `path` as it stands, without a lookup; undefined while there is no readable file. */
export type QuotaPeek = () => Awaited<ReturnType<UsageLookup>> | undefined;

/** The cache file at `path` served as it stands (see the module comment). */
export const cachedQuotaPeek = ({ path, ttlMs, now }: QuotaCacheOptions): QuotaPeek => () => {
  const file = readCache(path);
  return file && serve(file, now(), ttlMs, false);
};

type SharedQuotaConfig = { readonly stateDir: string; readonly autopilot: { readonly quotaCacheSec: number } };
const sharedCacheOptions = (config: SharedQuotaConfig): QuotaCacheOptions =>
  ({ path: quotaCachePath(config.stateDir), ttlMs: config.autopilot.quotaCacheSec * 1000, now: Date.now });

/**
 * The live quota lookup every dori caller shares: omo's subscription limits, with the Claude accounts omo cannot read
 * read through the Claude CLI (claude-cli-quota.ts), behind the cache in `stateDir`.
 */
export const sharedQuotaLookup = (config: SharedQuotaConfig): UsageLookup => {
  const options = sharedCacheOptions(config);
  const lookup = withClaudeCliReads(omoQuotaLookup(), {
    accounts: () => omoClaudeCliAccounts(),
    cached: (result) => readCache(options.path)?.entries[keyOf(result)]?.good,
    read: claudeCliUsageRead(),
    now: options.now,
  });
  return cachedQuotaLookup(lookup, options);
};

/** The peek at the cache `sharedQuotaLookup` keeps. */
export const sharedQuotaPeek = (config: SharedQuotaConfig): QuotaPeek => cachedQuotaPeek(sharedCacheOptions(config));

