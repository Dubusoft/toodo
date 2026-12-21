import { expect, test } from "bun:test";
import type { WorkerToHost } from "../../../../../host/src/protocol.ts";
import { workerGitHubTokens } from "../src/github-token.ts";

function setup() {
  const sent: Extract<WorkerToHost, { type: "github-token" }>[] = [];
  const timers = new Map<() => void, number>();
  const controller = new AbortController();
  const provider = workerGitHubTokens((message) => sent.push(message), {
    signal: controller.signal,
    schedule(run, ms) {
      timers.set(run, ms);
      return () => { timers.delete(run); };
    },
  });
  return { ...provider, sent, timers, controller };
}

const refusal = { ok: false, error: "permissions", detail: "Permission denied" } as const;

test("routes out-of-order replies by id and ignores unknown and duplicate ids", async () => {
  const { tokens, answer, sent, timers } = setup();
  const read = tokens("acme/app", "observe");
  const write = tokens("acme/tools", "push");
  const [first, second] = sent;
  if (!first || !second) throw new Error("Missing token request");
  expect(first).toMatchObject({ type: "github-token", repo: "acme/app", purpose: "observe" });
  expect(second).toMatchObject({ type: "github-token", repo: "acme/tools", purpose: "push" });
  expect(first.id).not.toBe(second.id);
  answer({ type: "github-token", id: -1, result: refusal });
  answer({ type: "github-token", id: second.id, result: refusal });
  answer({ type: "github-token", id: second.id, result: refusal });
  expect(timers.size).toBe(1);
  const result = { ok: true, repo: "acme/app", purpose: "observe", token: "read", installationId: 1,
    expiresAt: 600_000, botLogin: "app[bot]" } as const;
  answer({ type: "github-token", id: first.id, result });
  expect(await read).toEqual(result);
  expect(await write).toEqual(refusal);
  expect(timers.size).toBe(0);
});

test("answers unavailable after fifteen seconds and ignores a late reply", async () => {
  const { tokens, answer, sent, timers } = setup();
  const pending = tokens("acme/app", "merge");
  expect([...timers.values()]).toEqual([15_000]);
  for (const run of timers.keys()) run();
  expect(await pending).toMatchObject({ ok: false, error: "unavailable" });
  expect(timers.size).toBe(0);
  const request = sent[0];
  if (!request) throw new Error("Missing token request");
  answer({ type: "github-token", id: request.id, result: refusal });
});

test("shutdown rejects all pending requests and posts no more", async () => {
  const { tokens, timers, controller, sent } = setup();
  const requests = Promise.allSettled([tokens("acme/app", "push"), tokens("acme/app", "observe")]);
  controller.abort();
  const rejected = { status: "rejected", reason: controller.signal.reason } as const;
  expect(await requests).toEqual([rejected, rejected]);
  expect(timers.size).toBe(0);
  expect(await Promise.allSettled([tokens("acme/app", "merge")])).toEqual([rejected]);
  expect(sent).toHaveLength(2);
});
