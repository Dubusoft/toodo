import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { FlowDeps } from "../src/done-flow.ts";
import { eventClass } from "../src/event-policy.ts";
import {
  RECEIPTS_ARCHIVE_FILE, RECEIPTS_COMMIT_MESSAGE, RECEIPTS_EVERY_MS, RECEIPTS_KEEP, receiptSweep, receiptsIn, splitReceipts,
} from "../src/memory-receipts.ts";
import { type Ran, run, type RunOptions } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const T0 = Date.parse("2026-12-23T00:00:00.000Z");
const MIN = 60_000;
const HEADER = "---\ndescription: Standing agreements\n---\n- [global] [agent] keep this rule\n\nfree text stays too\n";

let state: ReturnType<typeof withState>;
let logs: string[];
beforeEach(() => {
  state = withState();
  logs = [];
  spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
});
afterEach(() => {
  (console.log as unknown as { mockRestore: () => void }).mockRestore();
  state.done();
});

const hash = (n: number): string => createHash("sha256").update(`receipt-${n}`).digest("hex");
const line = (h: string): string => `<!-- agreement-event: ${h} -->`;
/** agreements.md as omo writes it: the agreements, then every receipt sorted. */
const agreements = (hashes: readonly string[]): string => `${HEADER}${[...hashes].sort().map(line).join("\n")}\n`;
const range = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => hash(from + i));

/** git as omo runs it in a memory repo, at a fixed commit time so receipt ages differ by commit. */
const git = async (repo: string, args: readonly string[], at?: number): Promise<string> => {
  const date = at === undefined ? {} : { GIT_AUTHOR_DATE: `@${at} +0000`, GIT_COMMITTER_DATE: `@${at} +0000` };
  const p = Bun.spawn(["git", "-C", repo, "-c", "user.name=OmO Agent", "-c", "user.email=a@omo.local", ...args], {
    env: { ...process.env, ...date }, stdout: "pipe", stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out;
};

const home = (): string => join(state.dir, "home");
const repoOf = (name: string): string => join(home(), ".omo", "memory", "agents", name, "repo");

/** Commits `files` in the agent's memory repo at `at` (epoch seconds), creating the repo on first use. */
const commit = async (name: string, at: number, files: Readonly<Record<string, string>>): Promise<string> => {
  const repo = repoOf(name);
  if (!existsSync(join(repo, ".git"))) {
    mkdirSync(repo, { recursive: true });
    await git(repo, ["init", "-q"]);
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "memory"], at);
  return repo;
};

const commits = async (repo: string): Promise<number> => Number((await git(repo, ["rev-list", "--count", "HEAD"])).trim());
const read = (repo: string, path: string): string => readFileSync(join(repo, path), "utf8");

const depsAt = (now: number, runner = run): Pick<FlowDeps, "run" | "clock" | "config"> =>
  ({ ...depsFor(newWorld(), fakeClock(now), join(state.dir, "state")), run: runner });

/** 450 receipts: 300 committed on day 1, 150 more on day 2 (the file rewritten sorted each time). */
const overRepo = async (name: string, extra: Readonly<Record<string, string>> = {}): Promise<string> => {
  await commit(name, 1_000_000, { "system/agreements.md": agreements(range(0, 300)), ...extra });
  return commit(name, 2_000_000, { "system/agreements.md": agreements(range(0, 450)) });
};

test("splitReceipts keeps the newest receipts, counts unseen ones as oldest, and breaks ties by hash", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((ch) => ch.repeat(64)) as [string, string, string, string];
  const text = `${HEADER}${line(d)}\n${line(c)}\nnot <!-- agreement-event: ${a} --> a receipt\n${line(b)}\n${line(a)}\n`;
  const split = splitReceipts(text, new Map([[a, 5], [b, 5], [c, 9]]), 2);
  // d was never seen in history, so it is oldest; a and b tie at 5 and a sorts first.
  expect(split.moved).toEqual([a, d]);
  expect(split.total).toBe(4);
  expect(split.text).toBe(`${HEADER}${line(c)}\nnot <!-- agreement-event: ${a} --> a receipt\n${line(b)}\n`);
});

test("an over-threshold repo keeps the newest receipts by commit time in one Dori commit; an under-threshold one is untouched", async () => {
  const over = await overRepo("lead-1234abcd");
  const under = await commit("quiet-agent", 1_000_000, { "system/agreements.md": agreements(range(0, 120)) });
  mkdirSync(join(home(), ".omo", "memory", "agents", "no-repo"), { recursive: true });
  const underHead = await git(under, ["rev-parse", "HEAD"]);

  expect(await receiptSweep(depsAt(T0), home())).toEqual([]);

  // Day 2's 150 receipts are newest; the other 50 kept are day 1's with the highest hashes.
  const day1 = range(0, 300).sort();
  const kept = [...range(300, 450), ...day1.slice(-50)];
  expect(read(over, "system/agreements.md")).toBe(agreements(kept));
  expect(read(over, RECEIPTS_ARCHIVE_FILE)).toBe(
    `---\ndescription: Archived agreement-event receipts moved out of system/agreements.md, which omo only appends to\n---\n${day1.slice(0, 250).map(line).join("\n")}\n`,
  );
  expect(await commits(over)).toBe(3);
  expect((await git(over, ["log", "-1", "--format=%an <%ae>|%cn <%ce>|%s"])).trim())
    .toBe(`Dori <dori@omo.local>|Dori <dori@omo.local>|${RECEIPTS_COMMIT_MESSAGE}`);
  expect((await git(over, ["show", "--name-only", "--format=", "HEAD"])).trim().split("\n").sort()).toEqual([RECEIPTS_ARCHIVE_FILE, "system/agreements.md"]);
  expect(await git(over, ["status", "--porcelain"])).toBe("");
  expect(await git(under, ["rev-parse", "HEAD"])).toBe(underHead);
  expect(logs).toEqual([`MEMORY_RECEIPTS archived 250 of 450 agreement receipts in lead-1234abcd (kept ${RECEIPTS_KEEP})`]);
});

test("an existing archive keeps its frontmatter and gains only receipts it does not already hold", async () => {
  const day1 = range(0, 300).sort();
  const archive = `---\ndescription: Archived by hand\n---\n${line(day1[0] ?? "")}\n${line("f".repeat(64))}\n`;
  const repo = await overRepo("lead-1234abcd", { [RECEIPTS_ARCHIVE_FILE]: archive });

  expect(await receiptSweep(depsAt(T0), home())).toEqual([]);

  expect(read(repo, RECEIPTS_ARCHIVE_FILE)).toBe(`${archive}${day1.slice(1, 250).map(line).join("\n")}\n`);
  expect(receiptsIn(read(repo, RECEIPTS_ARCHIVE_FILE))).toHaveLength(251);
  expect(await git(repo, ["status", "--porcelain"])).toBe("");
});

test("a repo omo is writing (uncommitted changes or an index lock) is skipped this round", async () => {
  const dirty = await overRepo("dirty-agent");
  writeFileSync(join(dirty, "system", "human.md"), "omo mid-write\n");
  const locked = await overRepo("locked-agent");
  writeFileSync(join(locked, ".git", "index.lock"), "");

  expect(await receiptSweep(depsAt(T0), home())).toEqual([]);

  expect(await commits(dirty)).toBe(2);
  expect(await commits(locked)).toBe(2);
  expect(existsSync(join(dirty, RECEIPTS_ARCHIVE_FILE))).toBe(false);
  expect(logs).toEqual([
    "MEMORY_RECEIPTS skipped dirty-agent this round (uncommitted changes)",
    "MEMORY_RECEIPTS skipped locked-agent this round (index.lock exists)",
  ]);
});

test("the sweep runs at most once an hour", async () => {
  const repo = await commit("lead-1234abcd", 1_000_000, { "system/agreements.md": agreements(range(0, 120)) });
  expect(await receiptSweep(depsAt(T0), home())).toEqual([]);
  await commit("lead-1234abcd", 2_000_000, { "system/agreements.md": agreements(range(0, 450)) });

  expect(await receiptSweep(depsAt(T0 + RECEIPTS_EVERY_MS - MIN), home())).toEqual([]);
  expect(await commits(repo)).toBe(2);

  expect(await receiptSweep(depsAt(T0 + RECEIPTS_EVERY_MS), home())).toEqual([]);
  expect(await commits(repo)).toBe(3);
});

test("a failed commit is rolled back to a clean worktree and warned as digest, and the other repos still run", async () => {
  const failing = await overRepo("a-failing");
  const good = await overRepo("b-good");
  const runner = async (argv: readonly string[], opts?: RunOptions): Promise<Ran> =>
    argv.includes("commit") && argv[2] === failing ? { code: 1, out: "", err: "fatal: unable to write new index file" } : run(argv, opts);

  const lines = await receiptSweep(depsAt(T0, runner), home());

  expect(lines).toEqual(["MEMORY_RECEIPTS_WARN a-failing: git commit: fatal: unable to write new index file"]);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(await git(failing, ["status", "--porcelain"])).toBe("");
  expect(existsSync(join(failing, RECEIPTS_ARCHIVE_FILE))).toBe(false);
  expect(receiptsIn(read(failing, "system/agreements.md"))).toHaveLength(450);
  expect(await commits(good)).toBe(3);
});
