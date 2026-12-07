import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { auditRepos, auditWorktrees, countConfigBackups, formatKb, measureDataUsage, parseWorktreeList, readDataUsage, usageSummary, writeDataUsage } from "../src/data-usage.ts";
import type { Ran, RunOptions } from "../src/run.ts";
import { fakeClock } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });
const tmp = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dori-data-usage-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const ok = (out = ""): Ran => ({ code: 0, out, err: "" });

/**
 * A repo with linked worktrees in every state: `moved` (record under /old/wt, checkout moved to the worktree root without
 * repair), `gone` (record and no checkout), `fine` (registered in place), `stray` (its admin dir points elsewhere),
 * `orphan` (its admin dir is missing), a standalone clone and an empty directory. The moved checkout names its admin dir
 * through a symlink to the repos root, as a root moved behind /data/repos -> ~/.toodo/repos does.
 */
const world = () => {
  const root = tmp();
  const repo = join(root, "repos", "toodo");
  const wt = join(root, "worktree");
  const admin = (id: string, back: string) => {
    mkdirSync(join(repo, ".git", "worktrees", id), { recursive: true });
    writeFileSync(join(repo, ".git", "worktrees", id, "gitdir"), `${back}/.git\n`);
  };
  const checkout = (name: string, id: string, via = repo) => {
    mkdirSync(join(wt, name), { recursive: true });
    writeFileSync(join(wt, name, ".git"), `gitdir: ${join(via, ".git", "worktrees", id)}\n`);
  };
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/toodo.git\n');
  symlinkSync(join(root, "repos"), join(root, "alias"));
  admin("moved", "/old/wt/moved"); checkout("moved", "moved", join(root, "alias", "toodo"));
  admin("gone", "/old/wt/gone");
  admin("fine", join(wt, "fine")); checkout("fine", "fine");
  admin("stray", "/elsewhere/stray"); checkout("stray", "stray");
  checkout("orphan", "nothere");
  mkdirSync(join(wt, "clone", ".git"), { recursive: true });
  mkdirSync(join(wt, "empty"), { recursive: true });
  const porcelain = [
    `worktree ${repo}\nHEAD 1\nbranch refs/heads/dev`,
    "worktree /old/wt/moved\nHEAD 2\ndetached\nprunable gitdir file points to non-existent location",
    "worktree /old/wt/gone\nHEAD 3\ndetached\nprunable gitdir file points to non-existent location",
    `worktree ${join(wt, "fine")}\nHEAD 4\nbranch refs/heads/fine`,
  ].join("\n\n") + "\n";
  const calls: string[] = [];
  const run = async (argv: readonly string[]): Promise<Ran> => {
    calls.push(argv.join(" "));
    return argv.join(" ") === `git -C ${repo} worktree list --porcelain` ? ok(porcelain) : { code: 128, out: "", err: "fatal: not a git repository" };
  };
  return { root, repo, wt, run, calls };
};

test("porcelain parsing skips the main worktree and marks prunable records", () => {
  expect(parseWorktreeList("worktree /r\nHEAD 1\n\nworktree /a\nHEAD 2\nprunable gone\n\nworktree /b\nHEAD 3\nlocked\n")).toEqual([
    { path: "/a", prunable: true }, { path: "/b", prunable: false },
  ]);
});

test("a prunable record whose checkout sits under a worktree root is moved, one with none is gone", async () => {
  const w = world();
  const repos = auditRepos(join(w.root, "repos"), join(w.root, "no-lead"));
  expect(repos).toEqual([w.repo]);
  const audit = await auditWorktrees(w.run, repos, [w.wt, ""]);
  expect(audit.repos).toEqual([{ repo: w.repo, moved: [{ record: "/old/wt/moved", path: join(w.wt, "moved") }], gone: ["/old/wt/gone"] }]);
  expect(audit.errors).toEqual([]);
  // Only listed: no repair, no prune.
  expect(w.calls).toEqual([`git -C ${w.repo} worktree list --porcelain`]);
});

test("checkouts git does not know are unregistered; a moved one, clones and plain directories are not", async () => {
  const w = world();
  const audit = await auditWorktrees(w.run, [w.repo], [w.wt]);
  expect(audit.unregistered).toEqual([
    { path: join(w.wt, "orphan"), admin: join(w.repo, ".git", "worktrees", "nothere"), reason: "missing admin", repo: w.repo },
    { path: join(w.wt, "stray"), admin: join(w.repo, ".git", "worktrees", "stray"), reason: "points elsewhere", repo: w.repo },
  ]);
  expect({ clones: audit.clones, noGit: audit.noGit }).toEqual({ clones: 1, noGit: 1 });
});

test("a repo whose worktree list fails is reported, not classified", async () => {
  const w = world();
  const audit = await auditWorktrees(w.run, ["/nope"], [w.wt]);
  expect(audit.repos).toEqual([]);
  expect(audit.errors).toEqual(["/nope: fatal: not a git repository"]);
});

const usageRoot = () => {
  const root = tmp();
  for (const dir of ["worktree", "repos", "dori/archive", "dori/research"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "config.json"), "{}");
  for (const n of ["config.json.20261202T150552Z.bak", "config.json.bak-link", "config.json.tmp"]) writeFileSync(join(root, n), "{}");
  return root;
};
const SIZES: Record<string, number> = { worktree: 6_500_000, repos: 4_000_000, "dori/archive": 2_100_000, "dori/research": 2_400_000, "config.json": 4 };
const du = (root: string) => (argv: readonly string[]): Ran => {
  const name = (argv[2] as string).slice(root.length + 1);
  return ok(`${SIZES[name] ?? 0}\t${argv[2]}\n`);
};

test("every entry is measured, dori as its children, largest first, with the config backups counted", async () => {
  const root = usageRoot();
  const calls: string[] = [];
  const run = async (argv: readonly string[]): Promise<Ran> => { calls.push(argv.join(" ")); return du(root)(argv); };
  const u = await measureDataUsage({ run, clock: fakeClock(1_000), root, configPath: join(root, "config.json") });
  expect(calls.every((c) => c.startsWith("du -sk "))).toBe(true);
  expect(calls).not.toContain(`du -sk ${join(root, "dori")}`);
  expect(u.entries.slice(0, 3)).toEqual([{ name: "worktree", kb: 6_500_000 }, { name: "dori", kb: 4_500_000 }, { name: "repos", kb: 4_000_000 }]);
  expect(u).toMatchObject({ at: 1_000, partial: false, budgetExhausted: false, configBackups: 2 });
  expect(u.totalKb).toBe(15_000_004);
  expect(usageSummary(u, 2)).toBe("worktree 6.2G, dori 4.3G (archive 2.0G, research 2.3G)");
});

test("an entry that times out is unknown and marks the budget as spent", async () => {
  const root = usageRoot();
  const limits: number[] = [];
  const run = async (argv: readonly string[], opts?: RunOptions): Promise<Ran> => {
    limits.push(opts?.timeoutMs ?? -1);
    return argv[2] === join(root, "worktree") ? { code: 124, out: "", err: "", timedOut: true } : du(root)(argv);
  };
  const u = await measureDataUsage({ run, clock: fakeClock(0), root, configPath: join(root, "config.json"), budgetMs: 5_000 });
  expect(u.entries.find((e) => e.name === "worktree")).toEqual({ name: "worktree" });
  expect(u).toMatchObject({ partial: true, budgetExhausted: true });
  expect(limits.every((ms) => ms > 0 && ms <= 5_000)).toBe(true);
});

test("once the budget is used up the remaining entries are not run and stay unknown", async () => {
  const root = usageRoot();
  const clock = fakeClock(0);
  const calls: string[] = [];
  const run = async (argv: readonly string[]): Promise<Ran> => { calls.push(argv[2] as string); clock.at += 60_000; return du(root)(argv); };
  const u = await measureDataUsage({ run, clock, root, configPath: join(root, "config.json"), budgetMs: 60_000 });
  expect(calls).toHaveLength(1);
  expect(u.budgetExhausted).toBe(true);
  expect(u.entries.filter((e) => e.kb === undefined).length).toBe(u.entries.length - 1);
});

test("the snapshot round-trips through the state dir, and a write to a missing parent it cannot create is ignored", () => {
  const dir = tmp();
  const u = { at: 5, root: "/r", totalKb: 10, partial: false, entries: [{ name: "a", kb: 10 }], dori: [], budgetExhausted: false, configBackups: 0 };
  writeDataUsage(dir, u);
  expect(readDataUsage(dir)).toEqual(u);
  writeFileSync(join(dir, "file"), "");
  expect(() => writeDataUsage(join(dir, "file", "state"), u)).not.toThrow();
  expect(readDataUsage(join(dir, "missing"))).toBeUndefined();
});

test("sizes format in the largest unit and backups count only <config>.*bak* files", () => {
  expect([formatKb(40), formatKb(512 * 1024), formatKb(13.1 * 1024 * 1024)]).toEqual(["40K", "512M", "13.1G"]);
  expect(countConfigBackups(join(usageRoot(), "config.json"))).toBe(2);
});
