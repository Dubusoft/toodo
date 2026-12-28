/**
 * Shares the app's long-lived streams among the tabs of a browser: over HTTP/1.1 a browser opens at most six
 * connections to a server for all its tabs, and a few tabs with two or three streams each would leave none for
 * requests. The hub runs in a SharedWorker (`stream-worker.ts`), and each page follows it through `shared-streams.ts`.
 *
 * The followers of one path with one sign-in share an upstream: the first opens it, the last one leaving aborts it. A
 * follower that joins later first gets what the server would open its stream with, from what the hub kept. The Dori
 * status is followed with `?watch=0` only while no follower wants it without; when that changes, the upstream is
 * replaced under the followers, whose streams stay open. An upstream that ends, fails, or sends nothing for
 * `IDLE_TIMEOUT_MS` ends the streams of its followers, and each page reopens its own.
 *
 * A tab that crashed or was frozen never says that it left, so the hub sends every follower a comment each
 * `KEEP_ALIVE_MS` and drops one that left `MAX_UNANSWERED` unanswered. It sends them on its own clock because the
 * server comments only on an idle stream, which one with regular events never is.
 */
import { MACHINE_JOB_KEPT_UPDATES } from "@/lib/machines";
import { IDLE_TIMEOUT_MS, parseServerSentEvents } from "@/web/server-sent-events";

/** A page's request to follow `path`; its headers have lower-case names, and `port` carries the stream. */
export type StreamRequest = { path: string; headers: Record<string, string>; port: HubPort };

/** What the hub tells a follower. After `refused`, `failed` or `end`, which come last, the page closes the port. */
export type HubMessage =
  | { type: "open"; status: number; headers: [string, string][] }
  | { type: "text"; text: string }
  | { type: "refused"; status: number; headers: [string, string][]; body: string }
  | { type: "failed"; message: string }
  | { type: "end" };

/** What a page tells the hub: `alive` answers a comment; after `leave`, which comes last, the hub closes the port. */
export type PageMessage = "alive" | "leave";

type HubPort = Pick<MessagePort, "postMessage" | "onmessage" | "close">;

/** The keep-alive the hub sends its followers, which a page answers with `alive`. */
export const COMMENT = ":\n\n";

const KEEP_ALIVE_MS = 15_000;
const MAX_UNANSWERED = 3;

const EVENTS_PATH = "/api/events";
const STATUS_PATH = "/api/supervisor/status";
const JOBS_PATH = "/api/machines/jobs";

/** The latest events a joining follower gets, by path; a stream of `EVENTS_PATH` resumes by id instead. */
const KEPT_EVENTS: Record<string, number> = { [STATUS_PATH]: 1, [JOBS_PATH]: MACHINE_JOB_KEPT_UPDATES };

/** Whether `path` is a stream the tabs share. */
export function isSharedPath(path: string): boolean {
  return path === EVENTS_PATH || path === JOBS_PATH || path === STATUS_PATH || path === `${STATUS_PATH}?watch=0`;
}

type Follower = {
  readonly port: HubPort;
  readonly path: string;
  readonly lastEventId: string | null;
  /** The comments sent since the page last answered one. */
  unanswered: number;
};

type Upstream = {
  readonly key: string;
  readonly pathname: string;
  readonly headers: Record<string, string>;
  readonly followers: Set<Follower>;
  readonly keepAlive: ReturnType<typeof setInterval>;
  /** The path of the open connection, with its query; null before the first. */
  path: string | null;
  controller: AbortController;
  /** The server's answer, once it accepted the stream: every follower was told it, and one that joins is at once. */
  answer: HubMessage | null;
  /** The latest events, as many as `KEPT_EVENTS` says. */
  kept: string[];
  /** The id a stream of `EVENTS_PATH` has reached; null while none is known. */
  lastId: string | null;
};

function post(follower: Follower, message: HubMessage): void {
  follower.port.postMessage(message);
}

/** An event without data at `id`, as the server opens a stream with (`server/src/http/event-log.ts`). */
function marker(event: "ready" | "resync", id: string): string {
  return `id: ${id}\nevent: ${event}\ndata: \n\n`;
}

/** What a follower that joins `upstream` has to get before the next event. */
function catchUp({ lastId, kept }: Upstream, { lastEventId }: Follower): string {
  if (lastId === null || lastEventId === lastId) return kept.join("");
  return marker(lastEventId === null ? "ready" : "resync", lastId);
}

export class StreamHub {
  readonly #upstreams = new Map<string, Upstream>();

  /** Streams `path` to `port` until the page leaves or the stream ends. */
  follow({ path, headers, port }: StreamRequest): void {
    const pathname = path.replace(/\?.*$/, "");
    const follower: Follower = { port, path, lastEventId: headers["last-event-id"] ?? null, unanswered: 0 };
    const key = `${headers.authorization} ${pathname}`;
    const upstream = this.#upstreams.get(key) ?? this.#create(key, pathname, headers);
    port.onmessage = ({ data }: MessageEvent<PageMessage>) => {
      if (data === "alive") {
        follower.unanswered = 0;
        return;
      }
      port.close();
      this.#leave(upstream, follower);
    };
    upstream.followers.add(follower);
    if (upstream.answer !== null) this.#welcome(upstream, follower, upstream.answer);
    this.#connect(upstream);
  }

  #create(key: string, pathname: string, headers: Record<string, string>): Upstream {
    const upstream: Upstream = {
      key,
      pathname,
      headers,
      followers: new Set(),
      keepAlive: setInterval(() => this.#checkFollowers(upstream), KEEP_ALIVE_MS),
      path: null,
      controller: new AbortController(),
      answer: null,
      kept: [],
      lastId: pathname === EVENTS_PATH ? (headers["last-event-id"] ?? null) : null,
    };
    this.#upstreams.set(key, upstream);
    return upstream;
  }

  #welcome(upstream: Upstream, follower: Follower, answer: HubMessage): void {
    post(follower, answer);
    post(follower, { type: "text", text: COMMENT + catchUp(upstream, follower) });
  }

  #leave(upstream: Upstream, follower: Follower): void {
    // A follower of an upstream that ended has left already.
    if (!upstream.followers.delete(follower)) return;
    if (upstream.followers.size === 0) this.#forget(upstream);
    else this.#connect(upstream);
  }

  #forget(upstream: Upstream): void {
    this.#upstreams.delete(upstream.key);
    clearInterval(upstream.keepAlive);
    upstream.controller.abort();
  }

  /** Ends `upstream`: `last` tells those who wait for an answer why there is none; open streams just end. */
  #finish(upstream: Upstream, last: HubMessage): void {
    // Before anyone is told, so a follower that rejoins at once opens a new upstream.
    this.#forget(upstream);
    const followers = [...upstream.followers];
    upstream.followers.clear();
    for (const follower of followers) post(follower, upstream.answer === null ? last : { type: "end" });
  }

  #checkFollowers(upstream: Upstream): void {
    if (upstream.answer === null) return;
    for (const follower of [...upstream.followers]) {
      if (follower.unanswered === MAX_UNANSWERED) {
        // A tab that was only frozen reads this when it thaws, and reconnects.
        post(follower, { type: "end" });
        this.#leave(upstream, follower);
      } else {
        follower.unanswered += 1;
        post(follower, { type: "text", text: COMMENT });
      }
    }
  }

  /** Opens the connection the followers need, replacing one of the other kind; nothing to do when it is open. */
  #connect(upstream: Upstream): void {
    const { pathname, followers } = upstream;
    const path = [...followers].some((follower) => follower.path === pathname) ? pathname : `${pathname}?watch=0`;
    if (upstream.path === path) return;
    upstream.controller.abort();
    upstream.path = path;
    upstream.controller = new AbortController();
    void this.#read(upstream, path, upstream.controller.signal);
  }

  /** Reads `path` for the followers of `upstream` until it ends or `signal` aborts, after which it touches nothing. */
  async #read(upstream: Upstream, path: string, signal: AbortSignal): Promise<void> {
    const finish = (last: HubMessage) => {
      if (!signal.aborted) this.#finish(upstream, last);
    };
    let idle: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      clearTimeout(idle);
      idle = setTimeout(
        () => finish({ type: "failed", message: `${path} sent nothing for ${IDLE_TIMEOUT_MS / 1000} s` }),
        IDLE_TIMEOUT_MS,
      );
    };
    heard();
    try {
      const response = await fetch(path, { headers: upstream.headers, signal });
      const { status } = response;
      const headers = [...response.headers];
      if (!response.ok || response.body === null) {
        finish({ type: "refused", status, headers, body: await response.text() });
        return;
      }
      if (signal.aborted) return;
      if (upstream.answer === null) {
        const answer: HubMessage = { type: "open", status, headers };
        upstream.answer = answer;
        for (const follower of upstream.followers) this.#welcome(upstream, follower, answer);
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        heard();
        const { value, done } = await reader.read();
        if (signal.aborted) return;
        if (done) {
          finish({ type: "end" });
          return;
        }
        const blocks = (buffer + value).split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) this.#deliver(upstream, `${block}\n\n`);
      }
    } catch (error) {
      finish({ type: "failed", message: error instanceof Error ? error.message : String(error) });
    } finally {
      clearTimeout(idle);
    }
  }

  /** Passes a block of the upstream on whole, so nobody joins in the middle of one. Its comments stay here. */
  #deliver(upstream: Upstream, block: string): void {
    const [event] = parseServerSentEvents(block).events;
    if (event === undefined) return;
    const id = upstream.pathname === EVENTS_PATH ? (event.id ?? null) : null;
    // The first id of a stream opened without one: a follower that waited with another id missed what came between.
    const firstId = upstream.lastId === null ? id : null;
    upstream.lastId = id ?? upstream.lastId;
    const kept = KEPT_EVENTS[upstream.pathname];
    if (kept !== undefined) upstream.kept = [...upstream.kept, block].slice(-kept);
    for (const follower of upstream.followers) {
      const missed = firstId !== null && follower.lastEventId !== null && follower.lastEventId !== firstId;
      post(follower, { type: "text", text: missed ? marker("resync", firstId) : block });
    }
  }
}
