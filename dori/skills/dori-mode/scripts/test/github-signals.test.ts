import { expect, test } from "bun:test";

import type { GitHubSignal } from "../../../../../host/src/protocol.ts";
import { GitHubSignals, QUEUE_LIVE_MS } from "../src/github-signals.ts";

const signal = (patch: Partial<GitHubSignal>): GitHubSignal => ({ event: "pull_request", repo: "Acme/App", number: 7, headSha: null, ref: null, ...patch });

test("take drains the pending signals with repos lowercased, dropping ones without a repo and repeats", () => {
  const inbox = new GitHubSignals();
  inbox.push([signal({}), signal({ repo: null }), signal({ repo: "acme/app" }), signal({ number: 8 })], 0);
  expect(inbox.take()).toEqual([signal({ repo: "acme/app" }), signal({ repo: "acme/app", number: 8 })]);
  expect(inbox.take()).toEqual([]);
  inbox.push([signal({})], 1);
  expect(inbox.take()).toEqual([signal({ repo: "acme/app" })]);
});

test("the queue is live until it has been silent for the live window, and a gap is reported once", () => {
  const inbox = new GitHubSignals();
  expect(inbox.live(0)).toBe(false);
  inbox.push([], 0);
  expect(inbox.live(QUEUE_LIVE_MS - 1)).toBe(true);
  expect(inbox.live(QUEUE_LIVE_MS)).toBe(false);
  expect(inbox.takeInterruption()).toBe(false);
  inbox.push([], QUEUE_LIVE_MS);
  expect(inbox.takeInterruption()).toBe(true);
  expect(inbox.takeInterruption()).toBe(false);
});
