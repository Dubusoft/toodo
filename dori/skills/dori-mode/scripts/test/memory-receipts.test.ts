import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { FlowDeps } from "../src/done-flow.ts";
import { eventClass } from "../src/event-policy.ts";
import {
  RECEIPTS_ARCHIVE_FILE, RECEIPTS_COMMIT_MESSAGE, RECEIPTS_EVERY_MS, RECEIPTS_KEEP, receiptSweep, receiptsIn, splitReceipts,
} from "../src/memory-receipts.ts";
import { type Ran, run, type RunOptions } from "../src/run.ts";
import { defaultRunnerDir } from "../src/runner/fs-safety.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const T0 = Date.parse("2026-12-23T00:00:00.000Z");
const MIN = 60_000;
const HEADER = "---\ndescription: Standing agreements\n---\n- [global] [agent] keep this rule\n\nfree text stays too\n";

let state: ReturnType<typeof withState>;
let logs: string[];
beforeEach(() => {
  state = withState();
  mkdirSync(defaultRunnerDir(home()), { recursive: true, mode: 0o700 });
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

/** Moves `path` to the test's outside directory and leaves a link to it in its place. */
const moveBehindLink = (path: string, link: (target: string, path: string) => void = symlinkSync): void => {
  const target = join(state.dir, "outside", "moved");
  mkdirSync(dirname(target), { recursive: true });
  renameSync(path, target);
  link(target, path);
};

/** Every entry of the outside directory, with the bytes of its files. */
const outside = (): Record<string, string> => {
  const root = join(state.dir, "outside");
  return Object.fromEntries((readdirSync(root, { recursive: true }) as string[]).sort().map((name) =>
    [name, lstatSync(join(root, name)).isFile() ? readFileSync(join(root, name), "hex") : "not a file"]));
};

const dangle = (path: string): void => {
  mkdirSync(join(state.dir, "outside"));
  rmSync(path);
  symlinkSync(join(state.dir, "outside", "missing.md"), path);
};
const hardLink = (path: string): void => moveBehindLink(path, linkSync);

test.each<[name: string, path: string, plant?: (path: string) => void]>([
  ["an archive link to an existing file", RECEIPTS_ARCHIVE_FILE],
  ["a dangling archive link", RECEIPTS_ARCHIVE_FILE, dangle],
  ["an archive hard link", RECEIPTS_ARCHIVE_FILE, hardLink],
  ["a reference/ link", "reference"],
  ["an agreements.md link", "system/agreements.md"],
  ["a system/ link", "system"],
  ["a HEAD reflog link", ".git/logs/HEAD"],
  ["a branch reflog link", ".git/logs/refs/heads/main"],
  ["a reflog link of a symbolic ref between HEAD and the branch", ".git/logs/refs/heads/alias"],
  ["a logs/ link", ".git/logs"],
  ["an index link", ".git/index"],
  ["a refs/heads/ link", ".git/refs/heads"],
])("%s is refused with one warning and nothing is written", async (_name, path, plant = moveBehindLink) => {
  const repo = await overRepo("lead", { [RECEIPTS_ARCHIVE_FILE]: "Archive\n" });
  await git(repo, ["branch", "-M", "main"]);
  if (path.endsWith("/alias")) {
    await git(repo, ["symbolic-ref", "refs/heads/alias", "refs/heads/main"]);
    await git(repo, ["symbolic-ref", "HEAD", "refs/heads/alias"]);
    await git(repo, ["commit", "-q", "--allow-empty", "-m", "logged to alias"]);
  }
  plant(join(repo, path));
  const inGit = path.startsWith(".git/");
  if (!inGit) {
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-q", "--allow-empty", "-m", "link"]);
  }
  // Without optional locks, status leaves the index (and so a linked one) as it is.
  const status = () => git(repo, ["--no-optional-locks", "status", "--porcelain"]);
  const head = await git(repo, ["rev-parse", "HEAD"]);
  expect(await status()).toBe("");
  const before = outside();

  const lines = await receiptSweep(depsAt(T0), home());

  expect(outside()).toEqual(before);
  expect(await git(repo, ["rev-parse", "HEAD"])).toBe(head);
  expect(await status()).toBe("");
  const link = inGit ? `git directory: ${path.slice(".git/".length)}` : path;
  expect(lines).toEqual([`MEMORY_RECEIPTS_WARN lead: ${link} is a link; replace it with a regular file or directory`]);
});

test.each<[name: string, path: () => string]>([
  ["a repo", () => repoOf("lead")],
  ["an agent directory", () => dirname(repoOf("lead"))],
  ["the memory directory", () => join(home(), ".omo", "memory")],
])("%s moved behind a link is still archived", async (_name, path) => {
  const repo = await overRepo("lead");
  moveBehindLink(path());

  expect(await receiptSweep(depsAt(T0), home())).toEqual([]);

  expect(logs).toEqual([`MEMORY_RECEIPTS archived 250 of 450 agreement receipts in lead (kept ${RECEIPTS_KEEP})`]);
  expect(receiptsIn(read(repo, RECEIPTS_ARCHIVE_FILE))).toHaveLength(250);
  expect(await commits(repo)).toBe(3);
  expect((await git(repo, ["log", "-1", "--format=%an|%s"])).trim()).toBe(`Dori|${RECEIPTS_COMMIT_MESSAGE}`);
  expect(await git(repo, ["status", "--porcelain"])).toBe("");
});

/** Each command leaves a witness outside the worktree, so the sweep still sees a clean repo. */
const trap = (name: string, body: string): string => {
  const marks = join(state.dir, "marks");
  mkdirSync(marks, { recursive: true });
  const path = join(state.dir, name);
  writeFileSync(path, `#!/bin/sh\ntouch '${join(marks, name)}'\n${body}\n`, { mode: 0o700 });
  return path;
};

test("the sweep advances the real branch without running live repository filters, textconv or signing", async () => {
  const repo = await overRepo("traps", { [RECEIPTS_ARCHIVE_FILE]: "Archive\n" });
  const branch = (await git(repo, ["symbolic-ref", "HEAD"])).trim();
  const marks = join(state.dir, "marks");
  writeFileSync(join(repo, ".git/info/attributes"),
    `system/agreements.md filter=x diff=x\n${RECEIPTS_ARCHIVE_FILE} filter=y\n`);
  await git(repo, ["config", "filter.x.clean", trap("clean", "cat")]);
  await git(repo, ["config", "filter.y.process", trap("process", "exit 1")]);
  await git(repo, ["config", "diff.x.textconv", trap("textconv", 'cat "$1"')]);
  await git(repo, ["config", "commit.gpgsign", "true"]);
  await git(repo, ["config", "gpg.program", trap("sign", "exit 1")]);
  const age = () => {
    for (const file of ["system/agreements.md", RECEIPTS_ARCHIVE_FILE]) utimesSync(join(repo, file), 1_000_000, 1_000_000);
  };
  age();
  await git(repo, ["status", "--porcelain"]);
  await git(repo, ["log", "-p", "--no-ext-diff", "--", "system/agreements.md"]);
  await expect(git(repo, ["commit", "--allow-empty", "-m", "probe"])).rejects.toThrow();
  expect(readdirSync(marks).sort()).toEqual(["clean", "process", "sign", "textconv"]);
  for (const name of readdirSync(marks)) rmSync(join(marks, name));
  age();

  expect(await receiptSweep(depsAt(T0), home())).toEqual([]);
  expect(readdirSync(marks)).toEqual([]);
  expect((await git(repo, ["symbolic-ref", "HEAD"])).trim()).toBe(branch);
  expect((await git(repo, ["log", "-1", "--format=%s", branch])).trim()).toBe(RECEIPTS_COMMIT_MESSAGE);
  expect(await git(repo, ["status", "--porcelain"])).toBe("");
});

test("a failed commit is rolled back to a clean worktree and warned as digest, and the other repos still run", async () => {
  const failing = await overRepo("a-failing");
  const good = await overRepo("b-good");
  const agreementsPath = join(failing, "system/agreements.md");
  writeFileSync(join(failing, ".git/info/attributes"), "system/agreements.md filter=x\n");
  await git(failing, ["config", "filter.x.smudge", trap("smudge", "cat")]);
  rmSync(agreementsPath);
  await git(failing, ["checkout", "--", "system/agreements.md"]);
  const mark = join(state.dir, "marks/smudge");
  expect(existsSync(mark)).toBe(true);
  rmSync(mark);
  utimesSync(agreementsPath, 1_000_000, 1_000_000);
  const runner = async (argv: readonly string[], opts?: RunOptions): Promise<Ran> =>
    argv.includes("commit") && opts?.cwd === failing ? { code: 1, out: "", err: "fatal: unable to write new index file" } : run(argv, opts);

  const lines = await receiptSweep(depsAt(T0, runner), home());

  expect(lines).toEqual(["MEMORY_RECEIPTS_WARN a-failing: git commit: fatal: unable to write new index file"]);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(existsSync(mark)).toBe(false);
  expect(await git(failing, ["status", "--porcelain"])).toBe("");
  expect(existsSync(join(failing, RECEIPTS_ARCHIVE_FILE))).toBe(false);
  expect(receiptsIn(read(failing, "system/agreements.md"))).toHaveLength(450);
  expect(await commits(good)).toBe(3);
});

test("a concurrent omo commit wins publication and the sweep rolls back only its receipt changes", async () => {
  const repo = await overRepo("race", { "system/human.md": "before\n" });
  let winner = "";
  const runner = async (argv: readonly string[], opts?: RunOptions): Promise<Ran> => {
    const result = await run(argv, opts);
    if (argv.includes("commit") && result.code === 0) {
      writeFileSync(join(repo, "system/human.md"), "after\n");
      await git(repo, ["commit", "-qm", "concurrent memory", "--only", "--", "system/human.md"]);
      winner = await git(repo, ["rev-parse", "HEAD"]);
    }
    return result;
  };

  expect(await receiptSweep(depsAt(T0, runner), home())).toEqual([expect.stringMatching(/^MEMORY_RECEIPTS_WARN race: git commit: /)]);
  expect(await git(repo, ["rev-parse", "HEAD"])).toBe(winner);
  expect(await commits(repo)).toBe(3);
  expect(read(repo, "system/human.md")).toBe("after\n");
  expect(read(repo, "system/agreements.md")).toBe(agreements(range(0, 450)));
  expect(existsSync(join(repo, RECEIPTS_ARCHIVE_FILE))).toBe(false);
  expect(await git(repo, ["status", "--porcelain"])).toBe("");
});
