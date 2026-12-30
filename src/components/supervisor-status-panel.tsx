import { useEffect, useState } from "react";
import { Card } from "@astryxdesign/core/Card";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { useI18n, useMessages } from "@/lib/i18n";
import type { Messages } from "@/locales/en";
import type { SupervisorQuotaAccount, SupervisorQuotaWindow, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { formatClock } from "@/lib/timeline";

/** A snapshot older than this means the supervisor stopped reporting: it pushes every 10 s while a panel is open. */
export const STALE_AFTER_MS = 2 * 60_000;

export function age(ms: number, t: Messages["settings"]["supervisorPanel"]): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return t.seconds(seconds);
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? t.minutes(minutes) : t.hours(Math.round(minutes / 60));
}

export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A window used this much or more is close to its limit and drawn as such. */
const HIGH_USAGE_PCT = 90;

/** Whole days, hours, and minutes until `ms` has passed, rounded down, for the reset and backoff texts. */
function until(ms: number): { days: number; hours: number; minutes: number } {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  return { days: Math.floor(minutes / 1440), hours: Math.floor((minutes % 1440) / 60), minutes: minutes % 60 };
}

function QuotaWindow({ name, window, now }: { name: string; window: SupervisorQuotaWindow; now: number }) {
  const { locale, m } = useI18n();
  const t = m.settings.supervisorPanel;
  const high = window.usedPct >= HIGH_USAGE_PCT;
  const label = window.window === "5h" ? t.fiveHour : t.weekly;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground">{label}</span>
        <span className={high ? "font-semibold tabular-nums text-destructive" : "font-medium tabular-nums"}>{t.used(window.usedPct)}</span>
      </div>
      <ProgressBar label={`${name} ${label}`} isLabelHidden value={window.usedPct} variant={high ? "error" : "accent"} />
      {window.resetAt !== null && <span className="text-xs text-muted-foreground">{t.resetsIn(until(window.resetAt - now), formatClock(window.resetAt / 1000, locale))}</span>}
    </div>
  );
}

/**
 * Why an account has no usage: the sentence for the reason the supervisor names first (`stale-read; cli read: ...`
 * names `stale-read`), else the reason as it came, for one this app has no sentence for.
 */
function unavailableLine(reason: string, t: Messages["settings"]["supervisorPanel"]): string {
  const sentences: Readonly<Record<string, string>> = t.unavailableReasons;
  const code = reason.split(";")[0].trim();
  return Object.hasOwn(sentences, code) ? sentences[code] : t.unavailable(reason);
}

/** One account's usage: a bar per window with its reset, and one line on how old the read is. */
function QuotaAccountCard({ account, fetchedAt, now }: { account: SupervisorQuotaAccount; fetchedAt: number | null; now: number }) {
  const t = useMessages().settings.supervisorPanel;
  const name = account.account ?? account.provider;
  const note =
    account.backoffUntil !== null && account.backoffUntil > now
      ? t.rateLimited(until(account.backoffUntil - now))
      : account.staleSince !== null
        ? t.staleRead(age(now - account.staleSince, t))
        : fetchedAt !== null
          ? t.readAgo(age(now - fetchedAt, t))
          : null;
  return (
    <Card padding={3}>
      <section aria-label={name} className="flex flex-col gap-3">
        <h3 className="flex min-w-0 items-baseline gap-2">
          <span className="truncate font-medium" title={name}>{name}</span>
          {account.account !== null && <span className="shrink-0 text-xs text-muted-foreground">{account.provider}</span>}
        </h3>
        {account.windows.length === 0 ? (
          <p className="break-words text-muted-foreground">{unavailableLine(account.unavailable ?? "", t)}</p>
        ) : (
          account.windows.map((window) => <QuotaWindow key={window.window} name={name} window={window} now={now} />)
        )}
        {note !== null && <p className="text-xs text-muted-foreground">{note}</p>}
      </section>
    </Card>
  );
}

/** Dori's usage of its AI accounts, one card per account, as the account menu's Usage shows it. */
export function Quota({ quota }: { quota: SupervisorStatusSnapshot["quota"] }) {
  const m = useMessages();
  const t = m.settings.supervisorPanel;
  const now = useNow();
  if (quota === null) return <p className="text-muted-foreground">{t.readingQuota}</p>;
  if ("error" in quota) {
    return (
      <p role="alert" className="break-words text-destructive">
        {t.quotaFailure(quota.error)}
      </p>
    );
  }
  // An older supervisor sends the text alone, lined up in columns, so it keeps its lines and scrolls sideways.
  if (quota.accounts === undefined) return <pre className="overflow-x-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs leading-snug whitespace-pre">{quota.text}</pre>;
  if (quota.accounts.length === 0) return <p className="text-muted-foreground">{t.noAccounts}</p>;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {quota.accounts.map((account) => (
        <QuotaAccountCard key={`${account.provider}/${account.account ?? ""}`} account={account} fetchedAt={quota.fetchedAt} now={now} />
      ))}
    </div>
  );
}
