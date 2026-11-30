import { displayTime } from "./display-time.ts";

/** How the quota block and the panel name a quota provider. */
export const providerName = (provider: string): string =>
  ({ "openai-codex": "OpenAI", anthropic: "Anthropic", "claude-sdk-oauth": "Claude SDK" } as Readonly<Record<string, string>>)[provider] ?? provider;

/** The account a cache note names: `name` as the judge names it, `provider` and `account` as its quota result does. */
export type QuotaNoteAccount = { readonly name: string; readonly provider: string; readonly account?: string };

/** Where a served read came from. */
export type QuotaCacheNote = {
  /** When the endpoints were last called. */
  readonly fetchedAt: number;
  /** This call ran the lookup itself. */
  readonly refreshed: boolean;
  /** Accounts backing off after a 429, with the time their backoff ends. */
  readonly backoff: readonly (QuotaNoteAccount & { readonly until: number })[];
  /**
   * Accounts whose last good read is older than the TTL (a 429 fallback, no lookup during a backoff, or an old report),
   * with its time; past STALE_READ_MAX_MS the account is no longer served as usage but still listed here.
   */
  readonly stale: readonly (QuotaNoteAccount & { readonly at: number })[];
};

export const ageText = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

/** "Claude SDK default", or the provider alone when it has one account: names an account across providers. */
const noteName = (a: QuotaNoteAccount): string => `${providerName(a.provider)}${a.account !== undefined ? ` ${a.account}` : ""}`;

/** Lines saying a read came from the cache, how old an older read is and which accounts back off after a 429; none for a fresh read. */
export const cacheNoteLines = (note: QuotaCacheNote | undefined, now: number, timeZone?: string): string[] => {
  if (!note) return [];
  return [
    ...(note.refreshed ? [] : [`QUOTA | cached read from ${ageText(now - note.fetchedAt)} ago`]),
    ...note.stale.map((s) => `QUOTA | ${noteName(s)}: last good read ${ageText(now - s.at)} ago`),
    ...note.backoff.map((b) => `QUOTA | ${noteName(b)}: rate-limited (HTTP 429), no usage call until ${displayTime(b.until, timeZone, "short")}`),
  ];
};
