import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import type { Clock, Runner } from "./run.ts";
import { discoverRepos } from "./runner/workspaces.ts";
import { writeFileAtomic } from "./durable-write.ts";

/**
 * Read-only views of what the Toodo root holds: the git worktree records of its repos (and the lead's checkout) against
 * the directories under the worktree roots, and how much disk each top-level entry takes. Nothing here changes git or
 * deletes anything; `dori doctor` reports the fixes.
 */

/** A prunable record whose checkout was moved under a worktree root without `git worktree repair`. */
export type MovedRecord = { readonly record: string; readonly path: string };
export type RepoAudit = { readonly repo: string; readonly moved: readonly MovedRecord[]; readonly gone: readonly string[] };
/**
 * A directory under a worktree root whose `.git` file points at an admin dir that is missing, or whose admin dir's gitdir
 * points elsewhere. `repo` is the main checkout owning the admin dir, when it still exists.
 */
export type Unregistered = { readonly path: string; readonly admin: string; readonly reason: "missing admin" | "points elsewhere"; readonly repo?: string };
export type WorktreeAudit = {
  readonly repos: readonly RepoAudit[];
  readonly unregistered: readonly Unregistered[];
  /** Directories under the worktree roots with a `.git` directory (standalone clones) and with no `.git` at all. */
  readonly clones: number;
  readonly noGit: number;
  /** Repos whose worktree list could not be read. */
  readonly errors: readonly string[];
};

type WorktreeRecord = { readonly path: string; readonly prunable: boolean };

/** `git worktree list --porcelain`: each linked worktree (the main one, listed first, left out) and whether git calls it prunable. */
export const parseWorktreeList = (out: string): WorktreeRecord[] =>
  out.split(/\n\s*\n/).map((block) => block.split("\n")).slice(1).flatMap((lines) => {
    const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    return path ? [{ path, prunable: lines.some((l) => l === "prunable" || l.startsWith("prunable ")) }] : [];
  });

const isDir = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
const read = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };
const list = (dir: string): string[] => { try { return readdirSync(dir).sort(); } catch { return []; } };

/**
 * `path` with symlinks resolved as far as it exists, the missing rest appended: git keeps the paths it was given, and a
 * repos root reached through a symlink (/data/repos -> ~/.toodo/repos) names the same admin dirs.
 */
const canon = (path: string): string => {
  const abs = resolve(path);
  try { return realpathSync(abs); } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(canon(parent), basename(abs));
  }
};
/** The admin dir a worktree's `.git` file names (`gitdir: <path>`, relative to the worktree), canonical, or undefined. */
const gitdirOf = (worktree: string): string | undefined => {
  const m = /^gitdir:\s*(.+)$/m.exec(read(join(worktree, ".git")) ?? "");
  return m?.[1] ? canon(resolve(worktree, m[1].trim())) : undefined;
};
/** The worktree path an admin dir's `gitdir` file points back to (its `.git` file's parent), canonical, or undefined. */
const backOf = (admin: string): string | undefined => {
  const raw = read(join(admin, "gitdir"))?.trim();
  return raw ? canon(dirname(resolve(admin, raw))) : undefined;
};

/** The repos to audit: the checkouts under `reposRoot` (discoverRepos) and `leadCwd` when it is a checkout, once each. */
export const auditRepos = (reposRoot: string, leadCwd: string): string[] => {
  const found = discoverRepos(reposRoot, undefined).repos.map((r) => r.path);
  return [...new Set([...found, ...(isDir(join(leadCwd, ".git")) ? [leadCwd] : [])].map((p) => resolve(p)))];
};

/**
 * Classifies each repo's prunable worktree records as moved (a directory of that basename under a worktree root has a
 * `.git` file naming the record's admin dir) or gone, then scans the worktree roots for checkouts git does not know.
 * Git is only listed, never repaired or pruned.
 */
export const auditWorktrees = async (run: Runner, repos: readonly string[], worktreeRoots: readonly string[]): Promise<WorktreeAudit> => {
  const roots = [...new Set(worktreeRoots.filter(Boolean).map(canon))];
  const audits: RepoAudit[] = [];
  const errors: string[] = [];
  const movedPaths = new Set<string>();
  for (const repo of repos) {
    const ran = await run(["git", "-C", repo, "worktree", "list", "--porcelain"], { timeoutMs: 10_000 });
    if (ran.code !== 0) { errors.push(`${repo}: ${(ran.err || ran.out).trim().split("\n")[0] || `exit ${ran.code}`}`); continue; }
    const adminRoot = join(canon(repo), ".git", "worktrees");
    const adminByPath = new Map(list(adminRoot).flatMap((id) => {
      const back = backOf(join(adminRoot, id));
      return back ? [[back, join(adminRoot, id)] as const] : [];
    }));
    const moved: MovedRecord[] = [];
    const gone: string[] = [];
    for (const r of parseWorktreeList(ran.out).filter((x) => x.prunable)) {
      const admin = adminByPath.get(canon(r.path)) ?? join(adminRoot, basename(r.path));
      const path = roots.map((root) => join(root, basename(r.path))).find((p) => p !== canon(r.path) && isFile(join(p, ".git")) && gitdirOf(p) === admin);
      if (path) { moved.push({ record: r.path, path }); movedPaths.add(path); } else gone.push(r.path);
    }
    audits.push({ repo, moved, gone });
  }
  const unregistered: Unregistered[] = [];
  let clones = 0;
  let noGit = 0;
  for (const root of roots) {
    for (const name of list(root)) {
      const path = join(root, name);
      if (!isDir(path) || movedPaths.has(path)) continue;
      const git = join(path, ".git");
      if (isDir(git)) { clones++; continue; }
      if (!isFile(git)) { noGit++; continue; }
      const admin = gitdirOf(path);
      if (!admin) { noGit++; continue; }
      // <repo>/.git/worktrees/<id>: the owning checkout, when it is still there.
      const repo = dirname(dirname(dirname(admin)));
      const owner = isDir(join(repo, ".git")) ? { repo } : {};
      if (!isDir(admin)) unregistered.push({ path, admin, reason: "missing admin", ...owner });
      else if (backOf(admin) !== path) unregistered.push({ path, admin, reason: "points elsewhere", ...owner });
    }
  }
  return { repos: audits, unregistered, clones, noGit, errors };
};

/** A measured entry: its size in KiB, or undefined when `du` did not answer in time or at all. */
export type UsageEntry = { readonly name: string; readonly kb?: number };
export type DataUsage = {
  /** When it was measured, ms since the epoch. */
  readonly at: number;
  readonly root: string;
  /** The sum of the known top-level entries; `partial` when some entry is unknown. */
  readonly totalKb: number;
  readonly partial: boolean;
  /** The root's top-level entries, largest first (unknown last). */
  readonly entries: readonly UsageEntry[];
  /** The children of `dori`, largest first, the same way. */
  readonly dori: readonly UsageEntry[];
  /** The time budget ran out before every entry was measured. */
  readonly budgetExhausted: boolean;
  /** config.json backups next to the config file. */
  readonly configBackups: number;
};

export const DATA_USAGE_BUDGET_MS = 60_000;
const DU_PARALLEL = 4;

const bySize = (a: UsageEntry, b: UsageEntry): number => (b.kb ?? -1) - (a.kb ?? -1) || a.name.localeCompare(b.name);

/** `<config>.*bak*` files beside the config file: the backups setup and hand edits leave. */
export const countConfigBackups = (configPath: string): number => {
  const prefix = `${basename(configPath)}.`;
  return list(dirname(configPath)).filter((n) => n.startsWith(prefix) && n.includes("bak")).length;
};

/**
 * Sizes the root's top-level entries with `du -sk`, one call per entry, at most DU_PARALLEL at once, all within
 * `budgetMs`: a call gets only the time left, and an entry that times out or is never reached is unknown. `dori` is
 * measured as its children, so its archive and research show apart and nothing is counted twice.
 */
export const measureDataUsage = async (d: { readonly run: Runner; readonly clock: Clock; readonly root: string; readonly configPath: string; readonly budgetMs?: number }): Promise<DataUsage> => {
  const start = d.clock.now();
  const deadline = start + (d.budgetMs ?? DATA_USAGE_BUDGET_MS);
  const top = list(d.root);
  const doriChildren = top.includes("dori") && isDir(join(d.root, "dori")) ? list(join(d.root, "dori")).map((n) => `dori/${n}`) : [];
  const targets = [...top.filter((n) => !(n === "dori" && doriChildren.length)), ...doriChildren];
  const sizes = new Map<string, number | undefined>();
  let exhausted = false;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const name = targets[next++] as string;
      const left = deadline - d.clock.now();
      if (left <= 0) { exhausted = true; sizes.set(name, undefined); continue; }
      const ran = await d.run(["du", "-sk", join(d.root, name)], { timeoutMs: left });
      if (ran.timedOut || ran.code === 124) exhausted = true;
      // du exits 1 on an unreadable file inside the entry and still prints the total it could read.
      const kb = ran.timedOut ? undefined : Number(/^(\d+)\s/.exec(ran.out)?.[1] ?? Number.NaN);
      sizes.set(name, kb !== undefined && Number.isFinite(kb) ? kb : undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DU_PARALLEL, targets.length) }, worker));
  const dori = doriChildren.map((name) => ({ name: name.slice("dori/".length), ...(sizes.get(name) !== undefined ? { kb: sizes.get(name) } : {}) })).sort(bySize);
  const doriKb = dori.length && dori.every((e) => e.kb !== undefined) ? dori.reduce((s, e) => s + (e.kb ?? 0), 0) : undefined;
  const entries = top.map((name): UsageEntry => {
    const kb = name === "dori" && doriChildren.length ? doriKb : sizes.get(name);
    return { name, ...(kb !== undefined ? { kb } : {}) };
  }).sort(bySize);
  return {
    at: start, root: d.root,
    totalKb: entries.reduce((s, e) => s + (e.kb ?? 0), 0) + (doriKb === undefined ? dori.reduce((s, e) => s + (e.kb ?? 0), 0) : 0),
    partial: entries.some((e) => e.kb === undefined),
    entries, dori, budgetExhausted: exhausted, configBackups: countConfigBackups(d.configPath),
  };
};

/** "13.1G", "512M", "40K": a KiB count in the largest unit at or above 1. */
export const formatKb = (kb: number): string =>
  kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)}G` : kb >= 1024 ? `${Math.round(kb / 1024)}M` : `${kb}K`;

/** "worktree 6.2G, dori 4.2G (archive 2.0G, research 2.3G), repos 3.8G": the `limit` largest entries, unknown ones as "?". */
export const usageSummary = (u: Pick<DataUsage, "entries" | "dori">, limit = 5): string =>
  u.entries.slice(0, limit).map((e) => {
    const size = e.kb === undefined ? "?" : formatKb(e.kb);
    const parts = e.name === "dori" ? ["archive", "research"].flatMap((name) => u.dori.filter((c) => c.name === name)) : [];
    return `${e.name} ${size}${parts.length ? ` (${parts.map((c) => `${c.name} ${c.kb === undefined ? "?" : formatKb(c.kb)}`).join(", ")})` : ""}`;
  }).join(", ");

export const DATA_USAGE_FILE = "data-usage.json";
export const dataUsagePath = (stateDir: string): string => join(stateDir, DATA_USAGE_FILE);

/** Saves the last measurement for `dori status`; a failed write (a read-only state dir in a lane sandbox) is ignored. */
export const writeDataUsage = (stateDir: string, usage: DataUsage): void => {
  try { writeFileAtomic(dataUsagePath(stateDir), `${JSON.stringify(usage)}\n`, 0o600); } catch { /* status then shows the older snapshot or none */ }
};

/** The last measurement `dori doctor` saved, or undefined when there is none or it does not read. */
export const readDataUsage = (stateDir: string): DataUsage | undefined => {
  const path = dataUsagePath(stateDir);
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DataUsage>;
    return typeof raw.at === "number" && typeof raw.totalKb === "number" && Array.isArray(raw.entries) && Array.isArray(raw.dori) ? raw as DataUsage : undefined;
  } catch {
    return undefined;
  }
};
