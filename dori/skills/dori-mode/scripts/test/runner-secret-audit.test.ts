import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secretAuditFile } from "../src/runner/secret-audit.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (): string => { const dir = mkdtempSync(join(tmpdir(), "runner-secret-audit-")); dirs.push(dir); return dir; };

const lines = (path: string): unknown[] => readFileSync(path, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));

test("each use appends one JSON line with an ISO-8601 UTC time, in a 0600 file", () => {
  const path = join(tempDir(), "secret-audit.jsonl");
  const logs: string[] = [];
  const audit = secretAuditFile(path, { now: () => Date.UTC(2026, 11, 16, 9, 30, 0, 5), log: (l) => { logs.push(l); } });
  audit({ lane: "lane-a", verb: "exec", target: "gradle", allowed: true, names: ["API_TOKEN"] });
  audit({ lane: "lane-a", verb: "run", target: "deploy", allowed: false, code: "RUNNER_SECRET_DENIED" });
  expect(lines(path)).toEqual([
    { at: "2026-12-16T09:30:00.005Z", lane: "lane-a", verb: "exec", target: "gradle", allowed: true, names: ["API_TOKEN"] },
    { at: "2026-12-16T09:30:00.005Z", lane: "lane-a", verb: "run", target: "deploy", allowed: false, code: "RUNNER_SECRET_DENIED" },
  ]);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(logs).toEqual([]);
});

test("a file past maxBytes moves to .1 before the next append, replacing an older .1", () => {
  const path = join(tempDir(), "secret-audit.jsonl");
  const audit = secretAuditFile(path, { now: () => 0, log: () => {}, maxBytes: 10 });
  audit({ lane: "first", verb: "grant", allowed: true, names: [] });
  expect(existsSync(`${path}.1`)).toBe(false);
  audit({ lane: "second", verb: "grant", allowed: true, names: [] });
  expect(lines(`${path}.1`)).toMatchObject([{ lane: "first" }]);
  expect(lines(path)).toMatchObject([{ lane: "second" }]);
  audit({ lane: "third", verb: "grant", allowed: true, names: [] });
  expect(lines(`${path}.1`)).toMatchObject([{ lane: "second" }]);
  expect(lines(path)).toMatchObject([{ lane: "third" }]);
});

test("a write failure logs one line and does not throw", () => {
  const path = join(tempDir(), "missing-dir", "secret-audit.jsonl");
  const logs: string[] = [];
  const audit = secretAuditFile(path, { now: () => 0, log: (l) => { logs.push(l); } });
  expect(() => { audit({ lane: "lane-a", verb: "grant", allowed: false, code: "RUNNER_LANE_AUTH_FAILED" }); }).not.toThrow();
  expect(logs).toHaveLength(1);
  expect(logs[0]).toStartWith("RUNNER_SECRET_AUDIT_FAILED ");
});
