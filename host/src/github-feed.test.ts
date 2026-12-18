import { describe, expect, test } from "bun:test";

import type { GitHubEvent } from "../../src/lib/remote-access.ts";
import {
  GITHUB_FEED_FORBIDDEN_MS, GITHUB_FEED_INTERVAL_MS, GITHUB_FEED_PAGE, GitHubFeed, type GitHubFeedOptions,
} from "./github-feed.ts";
import type { GitHubSignal } from "./protocol.ts";
import type { Timers } from "./supervisor.ts";

const SERVICE = "https://toodo.example";

const event = (id: number, overrides: Partial<GitHubEvent> = {}): GitHubEvent => ({
  id, deliveryId: `d-${id}`, event: "pull_request", action: "synchronize", repo: "acme/app", number: id, headSha: `sha${id}`,
  ref: null, state: "open", merged: false, actor: "octocat", installationId: 7, receivedAt: 1_700_000_000 + id,
  ...overrides,
});

const signal = ({ event: name, repo, number, headSha, ref }: GitHubEvent): GitHubSignal => ({ event: name, repo, number, headSha, ref });

type Sent = { readonly method: string; readonly url: string; readonly authorization: string | null; readonly body: unknown };

/** A feed whose requests are answered in order from `replies`; each request is recorded in `sent`. */
const setup = (replies: Response[], options: Partial<GitHubFeedOptions> = {}) => {
  const sent: Sent[] = [];
  const delivered: (readonly GitHubSignal[])[] = [];
  const logs: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({
      method: init?.method ?? "GET",
      url: String(input),
      authorization: headers.get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error("no reply left");
    return reply;
  }) as typeof globalThis.fetch;
  const feed = new GitHubFeed({
    service: SERVICE,
    token: () => "machine-token",
    deliver: (events) => { delivered.push(events); return true; },
    fetch,
    log: (line) => { logs.push(line); },
    ...options,
  });
  return { feed, sent, delivered, logs };
};

const page = (events: unknown[], cursor: number): Response => Response.json({ events, cursor });
const ok = (): Response => Response.json({ ok: true });

describe("GitHubFeed", () => {
  test("reads the queue with the machine token, delivers the signals, and acks the reply's cursor", async () => {
    const events = [event(4), event(5, { event: "push", number: null, headSha: "abc", ref: "refs/heads/dev" })];
    const { feed, sent, delivered } = setup([page(events, 5), ok(), page([], 5)]);
    expect(await feed.read()).toBe(GITHUB_FEED_INTERVAL_MS);
    expect(delivered).toEqual([events.map(signal)]);
    expect(sent).toEqual([
      { method: "GET", url: `${SERVICE}/api/v1/github/events?after=0&limit=${GITHUB_FEED_PAGE}`, authorization: "Bearer machine-token", body: null },
      { method: "POST", url: `${SERVICE}/api/v1/github/events/ack`, authorization: "Bearer machine-token", body: { cursor: 5 } },
    ]);
    expect(feed.cursor).toBe(5);
    await feed.read();
    expect(sent.at(-1)?.url).toBe(`${SERVICE}/api/v1/github/events?after=5&limit=${GITHUB_FEED_PAGE}`);
  });

  test("reads the next page at once after a full one", async () => {
    const full = Array.from({ length: GITHUB_FEED_PAGE }, (_, i) => event(i + 1));
    const { feed, sent, delivered } = setup([page(full, 100), ok(), page([event(101)], 101), ok()]);
    await feed.read();
    expect(delivered.map((events) => events.length)).toEqual([GITHUB_FEED_PAGE, 1]);
    expect(sent.map(({ method, url }) => `${method} ${url.replace(SERVICE, "")}`)).toEqual([
      `GET /api/v1/github/events?after=0&limit=${GITHUB_FEED_PAGE}`, "POST /api/v1/github/events/ack",
      `GET /api/v1/github/events?after=100&limit=${GITHUB_FEED_PAGE}`, "POST /api/v1/github/events/ack",
    ]);
    expect(feed.cursor).toBe(101);
  });

  test("acks nothing and reads the same events again while the supervisor does not take them", async () => {
    let running = false;
    const { feed, sent } = setup([page([event(1)], 1), page([event(1)], 1), ok()], {
      deliver: () => running,
    });
    await feed.read();
    expect(sent.map(({ method }) => method)).toEqual(["GET"]);
    expect(feed.cursor).toBe(0);
    running = true;
    await feed.read();
    expect(sent.map(({ method, url }) => `${method} ${url.replace(SERVICE, "")}`)).toEqual([
      `GET /api/v1/github/events?after=0&limit=${GITHUB_FEED_PAGE}`,
      `GET /api/v1/github/events?after=0&limit=${GITHUB_FEED_PAGE}`, "POST /api/v1/github/events/ack",
    ]);
    expect(feed.cursor).toBe(1);
  });

  test("delivers an empty page so the supervisor knows the queue is followed, and acks nothing", async () => {
    const { feed, sent, delivered, logs } = setup([page([], 0)]);
    await feed.read();
    expect(delivered).toEqual([[]]);
    expect(sent).toHaveLength(1);
    expect(logs).toEqual([`HOST_GITHUB_EVENTS following ${SERVICE}`]);
  });

  test("sends nothing while this machine is not signed in", async () => {
    const { feed, sent, delivered, logs } = setup([], { token: () => null });
    expect(await feed.read()).toBe(GITHUB_FEED_INTERVAL_MS);
    expect(sent).toEqual([]);
    expect(delivered).toEqual([]);
    expect(logs).toEqual([]);
  });

  test("backs off for 30 minutes on 403 and logs once per change of state", async () => {
    const forbidden = () => Response.json({ error: "forbidden", message: "not the server" }, { status: 403 });
    const { feed, delivered, logs } = setup([forbidden(), forbidden(), new Response("", { status: 502 }), page([], 0)]);
    expect(await feed.read()).toBe(GITHUB_FEED_FORBIDDEN_MS);
    expect(await feed.read()).toBe(GITHUB_FEED_FORBIDDEN_MS);
    expect(await feed.read()).toBe(GITHUB_FEED_INTERVAL_MS);
    expect(await feed.read()).toBe(GITHUB_FEED_INTERVAL_MS);
    expect(delivered).toEqual([[]]);
    expect(logs).toHaveLength(3);
    expect(logs[0]).toStartWith("HOST_GITHUB_EVENTS forbidden:");
    expect(logs[1]).toStartWith("HOST_GITHUB_EVENTS failing: /api/v1/github/events answered HTTP 502");
    expect(logs[2]).toBe(`HOST_GITHUB_EVENTS following ${SERVICE}`);
  });

  test("drops malformed events but acks past them, and treats a malformed page as a failure", async () => {
    const malformed = [null, "push", { id: 2, event: 7 }, { ...event(3), number: "3" }];
    const { feed, sent, delivered, logs } = setup([page([...malformed, event(4)], 4), ok(), Response.json({ events: "x" })]);
    await feed.read();
    expect(delivered).toEqual([[signal(event(4))]]);
    expect(sent.at(-1)?.body).toEqual({ cursor: 4 });
    expect(await feed.read()).toBe(GITHUB_FEED_INTERVAL_MS);
    expect(delivered).toHaveLength(1);
    expect(logs.at(-1)).toStartWith("HOST_GITHUB_EVENTS failing: toodo.dev answered a malformed event page");
  });

  test("start reads at once and then every interval until stop", async () => {
    const due: { run: () => void; ms: number }[] = [];
    let onSchedule: () => void = () => {};
    const timers: Timers = {
      now: () => 0,
      setTimeout: (run, ms) => { due.push({ run, ms }); onSchedule(); return due.length; },
      clearTimeout: () => { due.length = 0; },
    };
    // Each read ends by scheduling the next one, so that call is the signal that a read finished.
    const scheduled = () => new Promise<void>((resolve) => { onSchedule = resolve; });
    const { feed, sent } = setup([page([], 0), page([], 0)], { timers });
    let next = scheduled();
    feed.start();
    await next;
    expect(sent).toHaveLength(1);
    expect(due.map(({ ms }) => ms)).toEqual([GITHUB_FEED_INTERVAL_MS]);
    next = scheduled();
    due.shift()?.run();
    await next;
    expect(sent).toHaveLength(2);
    feed.stop();
    expect(due).toEqual([]);
  });
});
