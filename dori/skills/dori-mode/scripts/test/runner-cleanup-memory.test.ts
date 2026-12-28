import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type CleanupDeps, cleanupPaths, memoryAgentSuffix, runCleanup } from "../src/runner/cleanup.ts";
import { repoMemories } from "../src/runner/lane-git.ts";
import { run as realRun, type Ran, type RunOptions } from "../src/run.ts";

setDefaultTimeout(30_000);

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-28T00:00:00Z");
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const git = async (cwd: string, args: string[], at = NOW): Promise<string> => {
  const date = new Date(at).toISOString();
  const r = await realRun(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};
const commit = async (repo: string, files: Record<string, string | null>, subject: string, at = NOW): Promise<void> => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    if (text === null) rmSync(join(repo, path));
    else writeFileSync(join(repo, path), text);
  }
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", subject], at);
};

/** A repo whose origin/dev is ahead of its checkout, and the memories `shop` (the lanes') and `lead`. */
const fixture = async () => {
  const base = mkdtempSync(join(tmpdir(), "dori-memory-test-"));
  roots.push(base);
  const home = join(base, "home"), repo = join(base, "shop");
  const paths = { ...cleanupPaths("linux", { HOME: home }, "/unused"), temps: [] };
  const memory = async (name: string): Promise<string> => {
    const dir = join(paths.memoryAgents, `${name}${memoryAgentSuffix(name)}`, "repo");
    mkdirSync(dir, { recursive: true });
    await git(dir, ["init", "-q"]);
    await commit(dir, { "system/agreements.md": "rules", "notes/old-ap-7.md": "old", "skills/s/SKILL.md": "s" }, "seed", NOW - 30 * DAY);
    await commit(dir, { "notes/fresh.md": "fresh" }, "lane note", NOW - DAY);
    return dir;
  };
  mkdirSync(repo);
  await git(repo, ["init", "-q", "-b", "dev"]);
  await commit(repo, { "app.ts": "before" }, "first", NOW - 20 * DAY);
  await git(repo, ["checkout", "-q", "-b", "autopilot/7"]);
  await commit(repo, { "app.ts": "today" }, "work", NOW - 10 * DAY);
  await git(repo, ["checkout", "-q", "dev"]);
  await git(repo, ["merge", "-q", "--no-ff", "-m", "Merge pull request #1 from o/autopilot/7", "autopilot/7"], NOW - 9 * DAY);
  await git(repo, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  await git(repo, ["reset", "-q", "--hard", "HEAD~1"]);
  return { paths, repo, shop: await memory("shop"), lead: await memory("lead") };
};

const answer = (stopReason = "stop"): string => [
  { type: "message_end", message: { role: "user", content: "x" } },
  { type: "message_end", message: { role: "assistant", provider: "p", model: "m", stopReason: "toolUse", usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, content: [] } },
  { type: "message_end", message: { role: "assistant", provider: "p", model: "m", stopReason, usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }, content: [{ type: "text", text: "Removed one note." }] } },
].map((e) => JSON.stringify(e)).join("\n");

/** Sweeps with `omo` standing in for the session; every other command is real. */
const sweep = (paths: CleanupDeps["paths"], omo: (opts: RunOptions) => Promise<Ran>, over: Partial<CleanupDeps>) => runCleanup({
  paths, now: NOW, run: (argv, opts) => (argv[0] === "omo" ? omo(opts ?? {}) : realRun(argv, opts)), log: () => {}, repos: [], openLanes: [], keepAgents: [],
  inUse: async () => ({ files: [], dirs: [] }), procs: async () => [], uid: process.getuid?.(), ...over,
});

test("a due memory gets one session with today's code, its older notes and its own memory runs off; it is due again after a week with new commits", async () => {
  const { paths, repo, shop } = await fixture();
  const seen: { config: unknown; code: string; prompt: string; cwd: string }[] = [];
  const omo = async ({ cwd = "", stdin = "" }: RunOptions): Promise<Ran> => {
    seen.push({ cwd, prompt: stdin, code: readFileSync(join(cwd, "code", "app.ts"), "utf8"), config: JSON.parse(readFileSync(join(cwd, ".omo", "omo.jsonc"), "utf8")) });
    await commit(shop, { "notes/lane.md": "written meanwhile" }, "lane note");
    if (existsSync(join(shop, "notes/old-ap-7.md"))) await commit(shop, { "notes/old-ap-7.md": null }, "Memory upkeep: the screen is gone");
    return { code: 0, out: answer(), err: "" };
  };
  const memories = [{ name: "shop", repo }];
  const first = await sweep(paths, omo, { memories });
  expect(first.errors).toEqual([]);
  expect(first.targets.memoryNotes).toMatchObject({ candidates: 1, removed: 1 });
  const off = { enabled: false };
  expect(seen[0]).toMatchObject({ code: "today", config: { memory: { agent: "shop", facts: off, reflection: off, dream: off, recall: off, nudge: off } } });
  const listed = seen[0]!.prompt.split("\n").filter((l) => l.startsWith("- notes/") || l.startsWith("- system/") || l.startsWith("- skills/"));
  expect(listed).toEqual(["- notes/old-ap-7.md (2026-11-28, task 7 merged)"]);
  expect(existsSync(seen[0]!.cwd)).toBe(false);
  const [entry] = Object.values(first.memoryNotes ?? {});
  expect(entry).toEqual({
    at: new Date(NOW).toISOString(), head: await git(shop, ["rev-parse", "HEAD"]), commits: 1, model: "p/m",
    tokens: { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 }, summary: "Removed one note.",
  });

  const unchanged = await sweep(paths, omo, { memories, now: NOW + 8 * DAY, memoryNotes: first.memoryNotes });
  await commit(shop, { "notes/new.md": "n" }, "lane note");
  const early = await sweep(paths, omo, { memories, now: NOW + 6 * DAY, memoryNotes: unchanged.memoryNotes });
  expect(seen).toHaveLength(1);
  await sweep(paths, omo, { memories, now: NOW + 7 * DAY, memoryNotes: early.memoryNotes });
  expect(seen).toHaveLength(2);
});

test("a session that never answered is tried again at the next sweep, one cut short waits its week; report mode starts none", async () => {
  const { paths, repo } = await fixture();
  const memories = [{ name: "shop", repo }];
  const silent = await sweep(paths, async () => ({ code: 1, out: "", err: "not signed in" }), { memories });
  expect(silent.targets.memoryNotes).toMatchObject({ errors: 1, removed: 0 });
  expect(silent.memoryNotes).toBeUndefined();
  for (const [ran, input] of [[{ code: 0, out: answer("error"), err: "" }, 11], [{ code: 124, out: "", err: "timed out", timedOut: true }, 0]] as const) {
    const cut = await sweep(paths, async () => ran, { memories });
    expect(cut.targets.memoryNotes).toMatchObject({ errors: 1 });
    expect(Object.values(cut.memoryNotes ?? {})).toMatchObject([{ at: new Date(NOW).toISOString(), commits: 0, tokens: { input } }]);
  }
  const report = await sweep(paths, () => { throw new Error("started"); }, { memories, settings: { dryRun: true, modes: {}, ignored: [] } });
  expect(report.targets.memoryNotes).toMatchObject({ mode: "report", candidates: 1, errors: 0 });
});

test("the lead's memory is never one of the lanes' memories, by its config or by its path", async () => {
  const { paths, repo, lead } = await fixture();
  const leadCwd = join(dirname(repo), "lead");
  mkdirSync(join(leadCwd, ".omo"), { recursive: true });
  writeFileSync(join(leadCwd, ".omo", "omo.jsonc"), '{ "memory": { "agent": "lead" } }');
  const twin = join(dirname(repo), "twin");
  mkdirSync(join(twin, ".omo"), { recursive: true });
  writeFileSync(join(twin, ".omo", "omo.jsonc"), '{ "memory": { "agent": "lead" } }');
  expect(repoMemories([{ repo: "O/shop", path: repo }, { repo: "o/lead", path: leadCwd }, { repo: "o/twin", path: twin }], leadCwd)).toEqual([{ name: "o-shop", repo }]);
  const swept = await sweep(paths, () => { throw new Error("started"); }, { memories: [{ name: "lead", repo }], leadRepo: lead });
  expect(swept.targets.memoryNotes).toMatchObject({ candidates: 0, errors: 0 });
});
