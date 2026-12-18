import type { GitHubSignal } from "../../../../../host/src/protocol.ts";

/**
 * The event queue counts as followed while the host read it this recently. The host reads it far more often (an empty
 * page included), so a queue silent this long means the host stopped following it and every repo is polled again.
 */
export const QUEUE_LIVE_MS = 5 * 60_000;
/**
 * A repo is covered by the event queue once an event for it arrived this recently. A repo with no event for a day falls
 * back to the plain poll cadence: an idle repo's poll is cheap (conditional requests answered 304), and it keeps a repo
 * whose webhooks never arrive (the App not installed there) from waiting out a whole reconciliation interval.
 */
export const COVERAGE_MS = 24 * 60 * 60_000;

/**
 * The GitHub signals the host relays from toodo.dev's event queue, waiting for the polling task. A signal only says
 * what to read again: the poll re-reads GitHub before anything acts on it, so a lost or forged signal only delays a
 * reaction. It also records when the queue was last heard from and when each repo last had an event, which decides
 * whether a repo's full poll can wait for the reconciliation interval instead of the poll interval.
 */
export class GitHubSignals {
  private pending: GitHubSignal[] = [];
  private readonly keys = new Set<string>();
  private heardAt = -Infinity;
  private readonly lastEvent = new Map<string, number>();

  /** Records one page of the queue (an empty page too); signals without a repo say nothing to re-read. */
  push(events: readonly GitHubSignal[], now: number): void {
    this.heardAt = now;
    for (const event of events) {
      const repo = event.repo?.toLowerCase();
      if (!repo) continue;
      this.lastEvent.set(repo, now);
      const signal: GitHubSignal = { event: event.event, repo, number: event.number, headSha: event.headSha, ref: event.ref };
      // The same change delivered twice before the next pass is read once.
      const key = JSON.stringify(signal);
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      this.pending.push(signal);
    }
  }

  /** The signals pushed since the last take, in arrival order. */
  take(): readonly GitHubSignal[] {
    const taken = this.pending;
    this.pending = [];
    this.keys.clear();
    return taken;
  }

  get size(): number { return this.pending.length; }

  /** Whether the host is following the queue. */
  live(now: number): boolean { return now - this.heardAt < QUEUE_LIVE_MS; }

  /** Whether events for `repo` arrive through a followed queue, so its full poll is only a reconciliation. */
  isCovered(repo: string, now: number): boolean {
    const at = this.lastEvent.get(repo.toLowerCase());
    return this.live(now) && at !== undefined && now - at < COVERAGE_MS;
  }

  /** The covered repos, lowercased; repos past the coverage window are forgotten. */
  coveredRepos(now: number): readonly string[] {
    for (const [repo, at] of this.lastEvent) if (now - at >= COVERAGE_MS) this.lastEvent.delete(repo);
    return this.live(now) ? [...this.lastEvent.keys()].sort() : [];
  }
}

/**
 * The target repos whose full poll is due at `now`: one never polled, one not covered by the event queue once
 * `pollMs` passed since its last full poll, and one covered once `reconcileMs` passed.
 */
export const duePolls = (
  repos: Iterable<string>, lastPolled: ReadonlyMap<string, number>, now: number,
  intervals: { readonly pollMs: number; readonly reconcileMs: number }, covered: (repo: string) => boolean,
): readonly string[] => [...repos].filter((repo) => {
  const last = lastPolled.get(repo);
  return last === undefined || now - last >= (covered(repo) ? intervals.reconcileMs : intervals.pollMs);
});
