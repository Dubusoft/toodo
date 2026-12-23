// The GitHub event queue on toodo.dev (site/src/github.ts): the GitHub App's webhooks for the account, kept for the
// account's server until it acks them. The host reads it with the machine token and hands each page to the
// supervisor Worker as re-read signals (GitHubSignal in host/src/protocol.ts). An event only says when to look again:
// the supervisor reads GitHub itself before it acts, so a lost, repeated or forged event only delays or repeats a read.

import type { GitHubAckRequest, GitHubEventsReply } from "../../src/lib/remote-access.ts";
import type { GitHubSignal } from "./protocol.ts";
import { realTimers, type Timers } from "./supervisor.ts";
import { errorMessage } from "./util.ts";

/** How often the queue is read: a webhook reaches the supervisor at most this long after toodo.dev received it. */
export const GITHUB_FEED_INTERVAL_MS = 30_000;
/** How long the feed waits after a 403: this machine is not the account's server, is a runner, or is suspended. */
export const GITHUB_FEED_FORBIDDEN_MS = 30 * 60_000;
/** Events per read; a full page is followed by the next one at once. */
export const GITHUB_FEED_PAGE = 100;
/** How long one request to toodo.dev may take. */
export const GITHUB_FEED_TIMEOUT_MS = 15_000;

export type GitHubFeedOptions = {
  /** The service origin, e.g. `https://toodo.dev`. */
  readonly service: string;
  /** The machine token while this machine is signed in to the service, else null: nothing is read without one. */
  readonly token: () => string | null;
  /**
   * Hands one page to the supervisor; false when it does not run, so the page is not acked and is read again later.
   * Called for an empty page too, so the supervisor learns that the queue is being followed.
   */
  readonly deliver: (events: readonly GitHubSignal[]) => boolean;
  readonly fetch?: typeof fetch;
  readonly timers?: Timers;
  readonly log?: (line: string) => void;
};

/** What the last read found; a line is logged only when it changes, not on every read. */
type FeedState = "idle" | "following" | "forbidden" | "failing";

class FeedFailure extends Error {
  constructor(readonly status: number | null, message: string) {
    super(message);
  }
}

const isNullable = (value: unknown, type: "string" | "number"): boolean =>
  value === null || (type === "number" ? Number.isSafeInteger(value) : typeof value === type);

/** One queued event as a signal, or null when the service sent something that is not one. */
const toSignal = (value: unknown): GitHubSignal | null => {
  if (typeof value !== "object" || value === null) return null;
  const event = value as Record<string, unknown>;
  if (typeof event.event !== "string" || !isNullable(event.repo, "string") || !isNullable(event.number, "number")
    || !isNullable(event.headSha, "string") || !isNullable(event.ref, "string")) return null;
  return {
    event: event.event,
    repo: event.repo as string | null,
    number: event.number as number | null,
    headSha: event.headSha as string | null,
    ref: event.ref as string | null,
  };
};

/** A page as read: the signals of its well-formed events, how many events it held, and the cursor to ack. */
type Page = { readonly signals: readonly GitHubSignal[]; readonly size: number; readonly cursor: number };

const toPage = (reply: unknown): Page | null => {
  if (typeof reply !== "object" || reply === null) return null;
  const { events, cursor } = reply as Partial<Record<keyof GitHubEventsReply, unknown>>;
  if (!Array.isArray(events) || !Number.isSafeInteger(cursor) || (cursor as number) < 0) return null;
  const signals = events.map(toSignal).filter((signal) => signal !== null);
  return { signals, size: events.length, cursor: cursor as number };
};

/**
 * Follows the account's GitHub event queue while this machine is signed in to toodo.dev: every
 * {@link GITHUB_FEED_INTERVAL_MS} it reads the events after its cursor, hands them to the supervisor, and acks them
 * once the supervisor took them. The cursor lives in memory only: after a restart the queue is read from the start,
 * and the events not acked yet come again, which a signal tolerates.
 */
export class GitHubFeed {
  readonly #options: GitHubFeedOptions;
  readonly #fetch: typeof fetch;
  readonly #timers: Timers;
  readonly #log: (line: string) => void;
  #cursor = 0;
  #state: FeedState = "idle";
  #timer: unknown;
  #running = false;

  constructor(options: GitHubFeedOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#timers = options.timers ?? realTimers;
    this.#log = options.log ?? ((line) => { console.log(line); });
  }

  /** The id of the last event acked since the host started. */
  get cursor(): number {
    return this.#cursor;
  }

  /** Reads the queue now, then again after each read's wait until {@link stop}. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    void this.#loop();
  }

  stop(): void {
    this.#running = false;
    if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #loop(): Promise<void> {
    const wait = await this.read();
    if (this.#running) this.#timer = this.#timers.setTimeout(() => { this.#timer = undefined; void this.#loop(); }, wait);
  }

  /**
   * One read of the queue: every full page in a row, each delivered and acked before the next. Never throws; resolves
   * with how long to wait before the next read.
   */
  async read(): Promise<number> {
    const token = this.#options.token();
    if (token === null) {
      this.#set("idle", "not signed in to toodo.dev; the queue is read once this machine is");
      return GITHUB_FEED_INTERVAL_MS;
    }
    try {
      for (;;) {
        const page = await this.#readPage(token);
        this.#set("following", `following ${this.#options.service}`);
        // The supervisor is down: nothing is acked, and the same events are read again next time.
        if (!this.#options.deliver(page.signals)) break;
        // Malformed events count too: acking them keeps them from coming back on every read.
        if (page.size === 0) break;
        await this.#ack(token, page.cursor);
        this.#cursor = page.cursor;
        if (page.size < GITHUB_FEED_PAGE) break;
      }
      return GITHUB_FEED_INTERVAL_MS;
    } catch (error) {
      if (error instanceof FeedFailure && error.status === 403) {
        this.#set("forbidden", `forbidden: this machine is not the account's server; next read in ${GITHUB_FEED_FORBIDDEN_MS / 60_000} min`);
        return GITHUB_FEED_FORBIDDEN_MS;
      }
      this.#set("failing", `failing: ${errorMessage(error)}; retrying every ${GITHUB_FEED_INTERVAL_MS / 1000} s`);
      return GITHUB_FEED_INTERVAL_MS;
    }
  }

  async #readPage(token: string): Promise<Page> {
    const path = `/api/v1/github/events?after=${this.#cursor}&limit=${GITHUB_FEED_PAGE}`;
    const page = toPage(await this.#call(path, token));
    if (page === null) throw new FeedFailure(null, "toodo.dev answered a malformed event page");
    return page;
  }

  async #ack(token: string, cursor: number): Promise<void> {
    const ack: GitHubAckRequest = { cursor };
    await this.#call("/api/v1/github/events/ack", token, ack);
  }

  async #call(path: string, token: string, body?: unknown): Promise<unknown> {
    const response = await this.#fetch(new URL(path, this.#options.service), {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(GITHUB_FEED_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new FeedFailure(response.status, `${path.split("?")[0]} answered HTTP ${response.status}`);
    }
    return response.json().catch(() => null);
  }

  #set(state: FeedState, line: string): void {
    // The feed starts idle, so a machine that never signs in logs nothing.
    if (state === this.#state) return;
    this.#state = state;
    this.#log(`HOST_GITHUB_EVENTS ${line}`);
  }
}
