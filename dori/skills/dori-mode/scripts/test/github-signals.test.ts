import { expect, test } from "bun:test";

import type { GitHubSignal } from "../../../../../host/src/protocol.ts";
import { COVERAGE_MS, duePolls, GitHubSignals, QUEUE_LIVE_MS } from "../src/github-signals.ts";

const signal = (patch: Partial<GitHubSignal>): GitHubSignal => ({ event: "pull_request", repo: "Acme/App", number: 7, headSha: null, ref: null, ...patch });

test("take drains the pending signals with repos lowercased, dropping ones without a repo and repeats", () => {
  const inbox = new GitHubSignals();
  inbox.push([signal({}), signal({ repo: null }), signal({ repo: "acme/app" }), signal({ number: 8 })], 0);
  expect(inbox.size).toBe(2);
  expect(inbox.take()).toEqual([signal({ repo: "acme/app" }), signal({ repo: "acme/app", number: 8 })]);
  expect(inbox.take()).toEqual([]);
  inbox.push([signal({})], 1);
  expect(inbox.take()).toEqual([signal({ repo: "acme/app" })]);
});

test("a repo is covered while the queue is heard from within the live window and its last event is within a day", () => {
  const inbox = new GitHubSignals();
  expect(inbox.isCovered("acme/app", 0)).toBe(false);
  inbox.push([], 0);
  expect(inbox.live(0)).toBe(true);
  expect(inbox.isCovered("acme/app", 0)).toBe(false);
  inbox.push([signal({})], 1_000);
  expect(inbox.isCovered("ACME/app", 1_000)).toBe(true);
  expect(inbox.coveredRepos(1_000)).toEqual(["acme/app"]);
  // The host stopped following the queue: nothing is covered until it is heard from again.
  expect(inbox.isCovered("acme/app", 1_000 + QUEUE_LIVE_MS)).toBe(false);
  expect(inbox.coveredRepos(1_000 + QUEUE_LIVE_MS)).toEqual([]);
  // Empty pages keep the queue live, but a repo with no event for a day falls back to the poll cadence.
  inbox.push([], COVERAGE_MS);
  expect(inbox.isCovered("acme/app", COVERAGE_MS)).toBe(true);
  inbox.push([], COVERAGE_MS + 1_000);
  expect(inbox.isCovered("acme/app", COVERAGE_MS + 1_000)).toBe(false);
  expect(inbox.coveredRepos(COVERAGE_MS + 1_000)).toEqual([]);
});

test("a full poll is due at once for a new repo, after the poll interval uncovered, and after the reconcile interval covered", () => {
  const intervals = { pollMs: 90_000, reconcileMs: 1_200_000 };
  const last = new Map([["acme/app", 0], ["acme/covered", 0]]);
  const covered = (repo: string) => repo === "acme/covered";
  const repos = ["acme/app", "acme/covered", "acme/new"];
  expect(duePolls(repos, last, 89_999, intervals, covered)).toEqual(["acme/new"]);
  expect(duePolls(repos, last, 90_000, intervals, covered)).toEqual(["acme/app", "acme/new"]);
  expect(duePolls(repos, last, 1_199_999, intervals, covered)).toEqual(["acme/app", "acme/new"]);
  expect(duePolls(repos, last, 1_200_000, intervals, covered)).toEqual(repos);
});
