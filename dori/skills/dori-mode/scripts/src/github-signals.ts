import type { GitHubSignal } from "../../../../../host/src/protocol.ts";

/**
 * The event queue counts as followed while the host read it this recently. The host reads it far more often (an empty
 * page included), so a queue silent this long means PR and CI updates wait for the host to reconnect.
 */
export const QUEUE_LIVE_MS = 5 * 60_000;

/**
 * The GitHub signals the host relays from toodo.dev's event queue, waiting for the supervisor's next GitHub pass. A
 * signal only says what to read again: nothing acts on its contents without reading GitHub.
 */
export class GitHubSignals {
  private pending: GitHubSignal[] = [];
  private readonly keys = new Set<string>();
  private heardAt = -Infinity;
  private interrupted = false;

  /** Records one page of the queue (an empty page too); signals without a repo say nothing to re-read. */
  push(events: readonly GitHubSignal[], now: number): void {
    // A long pass can span an entire outage, including the first empty page after it.
    if (Number.isFinite(this.heardAt) && !this.live(now)) this.interrupted = true;
    this.heardAt = now;
    for (const event of events) {
      const repo = event.repo?.toLowerCase();
      if (!repo) continue;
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

  /** Whether the host is following the queue. */
  live(now: number): boolean { return now - this.heardAt < QUEUE_LIVE_MS; }

  takeInterruption(): boolean {
    const gap = this.interrupted;
    this.interrupted = false;
    return gap;
  }
}

export type GitHubPass = {
  readonly sync: boolean;
  readonly issues: boolean;
  readonly named: readonly GitHubSignal[];
  readonly repos: ReadonlySet<string>;
  readonly issueRepos: ReadonlySet<string>;
};

/** One drain per supervisor pass, shared by waits and PR follow-up. Only the issue clock runs without events. */
export class GitHubSchedule {
  private live?: boolean;
  private lastIssues = -Infinity;

  constructor(private readonly inbox?: GitHubSignals) {}

  next(now: number, issueSeconds: number): GitHubPass {
    const live = this.inbox?.live(now) ?? false;
    const gap = this.inbox?.takeInterruption();
    if ((!live && this.live !== false) || (gap && this.live)) {
      const reason = this.inbox ? "no recent queue page" : "no host feed";
      console.error(`GITHUB_EVENTS_DOWN ${reason}; PR/CI follow waiting for the event queue`);
    }
    const recovered = live && (this.live === false || (this.live === true && gap));
    if (recovered) console.log("GITHUB_EVENTS_UP host resumed queue delivery; syncing PRs");
    const sync = this.live === undefined || Boolean(recovered);
    this.live = live;
    const issues = now - this.lastIssues >= issueSeconds * 1_000;
    if (issues) this.lastIssues = now;
    const named = this.inbox?.take() ?? [];
    const repos = new Set<string>();
    const issueRepos = new Set<string>();
    for (const signal of named) {
      if (!signal.repo) continue;
      repos.add(signal.repo);
      if (signal.event === "issues") issueRepos.add(signal.repo);
    }
    return { sync, issues, named, repos, issueRepos };
  }
}
