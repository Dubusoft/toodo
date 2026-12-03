import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readDecisionRows, readDecisions } from "../src/decision-store.ts";
import { claimSlot, readLaunchSlotRows, releaseSlot } from "../src/launch-admission.ts";
import { closeOwnerDecision, type DecisionContext, openOwnerDecision } from "../src/owner-decisions.ts";
import type { MachineCheck } from "../src/placement.ts";
import { markRunning, readReviewJobRows, ReviewJobs } from "../src/review-jobs.ts";
import { snapshotKey, type ReviewSnapshot } from "../src/review-receipt.ts";
import { convertStateFiles } from "../src/store-import.ts";
import { openStateDb } from "../src/store.ts";
import { readWaitRows, Waits } from "../src/waits.ts";
import { withState } from "./fakes.ts";

const NOW = 1_800_000_000_000;
const FILES = ["decisions.json", "waits.json", "review-jobs.json", "launch-slots.json"];
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const choices = { question: "Which path?", options: ["Keep it", "Replace it"], recommend: 1, reason: "smaller", waiting: "the choice", blocking: true };
const decision = { ...choices, id: "d2", source: "lead", channel: "c", state: "open", openedAt: NOW - 10 };
const snapshot: ReviewSnapshot = {
  repo: "acme/app", prNumber: 7, headSha: "a".repeat(40), baseRef: "main", baseSha: "b".repeat(40),
  mergeBaseSha: "c".repeat(40), policyVersion: "p1", criteriaSha256: "d".repeat(64),
};
const jobRecord = {
  key: "an-older-key-format",
  job: { jobId: "j1", snapshot, authorLaneKey: "author", reviewerLaneKey: "reviewer-j1", round: 1, diffSha256: "e".repeat(64), authorModel: { id: "m/author" }, tokenHash: "f".repeat(64), createdAt: 1 },
  execution: { state: "queued", at: 1 },
};
const wait = { id: "w1", key: "ci-pr-7", until: "file ready", note: "n", cwd: "/", everyMs: 60_000, nextAt: NOW, failures: 0, onSuccess: "wake" };
const slot = { key: "lane-a", machine: "local", at: NOW, note: "extra field kept" };

/** A state dir holding the four json state files the way the old writers left them. */
const legacyDir = (): string => {
  const state = withState();
  cleanups.push(state.done);
  const write = (file: string, value: unknown) => writeFileSync(join(state.dir, file), JSON.stringify(value));
  write("decisions.json", { nextSeq: 3, decisions: [decision, "not an object", { id: "d1", secretRequest: { names: ["TOKEN"] } }] });
  write("waits.json", [wait]);
  write("review-jobs.json", { jobs: { j1: jobRecord } });
  write("launch-slots.json", { slots: [slot] });
  return state.dir;
};

const rows = <T>(dir: string, read: (db: ReturnType<typeof openStateDb>) => T): T => {
  const db = openStateDb(dir);
  try { return read(db); } finally { db.close(); }
};

const check = (cap: number): MachineCheck => ({ machine: "local", verdict: { ok: true, reasons: [] }, summary: "", paneCap: cap, paneCount: 1, paneIds: ["p0"] });

const context = (dir: string): DecisionContext => ({
  config: { stateDir: dir, displayTimeZone: "UTC" }, now: () => NOW, home: "/home/test",
  toodo: () => ({
    reply: async (place, body) => ({ id: 901, place, author: "agent", body, attachments: [] }),
    taskThread: async () => ({ kind: "thread", id: 1 }),
    ensureOpen: async () => {}, awaiting: async () => {},
  }),
});

test("the four json state files convert once, read back as their old readers returned them, and retire read-only", () => {
  const dir = legacyDir();
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(convertStateFiles(dir, NOW)).toEqual(FILES);
  } finally { error.mockRestore(); }
  expect(rows(dir, readDecisionRows)).toEqual({ nextSeq: 3, decisions: [decision] as never });
  expect(rows(dir, readWaitRows)).toEqual([{ id: "w1", key: "ci-pr-7", until: "file ready", note: "n", cwd: "/", everyMs: 60_000, nextAt: NOW }]);
  expect(rows(dir, readReviewJobRows)).toEqual({ j1: { ...jobRecord, key: snapshotKey(snapshot) } } as never);
  expect(rows(dir, readLaunchSlotRows)).toEqual([slot]);
  for (const file of FILES) {
    expect(existsSync(join(dir, file))).toBe(false);
    expect(statSync(join(dir, `${file}.pre-sqlite`)).mode & 0o777).toBe(0o400);
  }
  expect(convertStateFiles(dir, NOW + 1)).toEqual([]);
});

test("after the conversion the public APIs act on the converted state", async () => {
  const dir = legacyDir();
  const error = spyOn(console, "error").mockImplementation(() => {});
  try { convertStateFiles(dir, NOW); } finally { error.mockRestore(); }

  const ctx = context(dir);
  expect((await closeOwnerDecision(ctx, "d2", { text: "Keep it.", choice: 1 })).decision.state).toBe("closed");
  await expect(closeOwnerDecision(ctx, "d2", { text: "Again" })).rejects.toMatchObject({ code: "DECISION_ALREADY_CLOSED" });
  expect((await openOwnerDecision(ctx, { ...choices, source: "lead" })).decision.id).toBe("d3");
  expect(readDecisions(dir).decisions.map((d) => d.id)).toEqual(["d2", "d3"]);

  const waits = new Waits(dir);
  expect(() => waits.register({ key: "ci-pr-7", until: "file ready", note: "again", cwd: dir }, NOW)).toThrow("already exists");
  waits.register({ key: "release", until: "file ready", note: "tell owner", cwd: dir }, NOW);
  expect(waits.cancel("ci-pr-7")).toBe(true);
  expect(waits.list().map((w) => w.key)).toEqual(["release"]);

  expect(markRunning(new ReviewJobs(dir), NOW, "j1", "reviewer-j1").execution.state).toBe("running");

  expect(claimSlot(dir, check(2), "lane-b", NOW).ok).toBe(false);
  releaseSlot(dir, "lane-a");
  expect(claimSlot(dir, check(2), "lane-b", NOW)).toEqual({ ok: true, reasons: [] });
  releaseSlot(dir, "lane-b");
  expect(rows(dir, readLaunchSlotRows)).toEqual([]);
});

test("a file that reads back differently is refused, rolled back and left in place", () => {
  const dir = legacyDir();
  const path = join(dir, "decisions.json");
  writeFileSync(path, JSON.stringify({ nextSeq: 3, decisions: [decision, { ...decision, question: "Same id twice?" }] }));
  const before = readFileSync(path, "utf8");
  expect(() => convertStateFiles(dir, NOW)).toThrow("STORE_IMPORT_MISMATCH decisions.json");
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(existsSync(`${path}.pre-sqlite`)).toBe(false);
  expect(rows(dir, readDecisionRows)).toEqual({ nextSeq: 1, decisions: [] });
});

test("a file that does not parse is not converted: it stays with its old reader's warning and the others convert", () => {
  const dir = legacyDir();
  const path = join(dir, "waits.json");
  writeFileSync(path, "{not json");
  const lines: string[] = [];
  const error = spyOn(console, "error").mockImplementation((line: string) => { lines.push(line); });
  try {
    expect(convertStateFiles(dir, NOW)).toEqual(["decisions.json", "review-jobs.json", "launch-slots.json"]);
  } finally { error.mockRestore(); }
  expect(readFileSync(path, "utf8")).toBe("{not json");
  expect(existsSync(`${path}.pre-sqlite`)).toBe(false);
  expect(lines.filter((line) => line.startsWith("WAITS_CORRUPT"))).toEqual([expect.stringMatching(new RegExp(`^WAITS_CORRUPT ${path} was not converted: .*; continuing with no waits$`))]);
  expect(rows(dir, readWaitRows)).toEqual([]);
});
