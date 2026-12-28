import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { repoFromRemoteUrl } from "../git-remote.ts";
import type { Ran, Runner } from "../run.ts";
import {
  addWorktree, deleteRemoteBranch, fetchRefs, type GitPort, localGit, lsRemoteHead, readChanges, removeWorktree, restoreFile,
} from "./clean-git.ts";
import type { RepoMemory } from "./cleanup-memory.ts";
import type { CommandResults, LaneGitOp, LaneInspection, SupervisorCommandBodies, WorkspaceEntry } from "./protocol.ts";

/**
 * Runner-side git facts and git cleanup steps of a lane (design C7/C8, rows A17-A19): worktree discovery with each
 * worktree's dirty/ahead state, the checkout's toplevel/origin/branch, local and remote branch presence, and the
 * `lane.git` ops (`worktree-remove`, `worktree-prune`, `branch-delete`, `remote-branch-delete`) with their output capped at 4 KiB.
 * Discovery and the unpushed-work reads are copied from done-flow.ts (`discoverWorktrees`, `unpushedWorkIn`).
 * Only git reaches origin (the `ahead` read's refresh fetch, `fetch-branch` and `remote-branch-delete`); GitHub's API
 * stays with the supervisor.
 *
 * A lane can write its repository's config, attributes and hooks, and this git runs outside its sandbox. Whatever can
 * run a filter or reach a remote therefore goes through clean-git.ts, which never loads that config; only reads and ref
 * changes that do neither run in the lane's own repository (`localGit`).
 */

/** `lane.git` output (`out`, `err`) is capped at this many bytes each. */
export const GIT_OUTPUT_CAP = 4096;
/** A single local git call. */
const GIT_TIMEOUT_MS = 30_000;

/** `text` cut to at most `GIT_OUTPUT_CAP` UTF-8 bytes (never inside a character). */
export const capOutput = (text: string): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= GIT_OUTPUT_CAP) return text;
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, GIT_OUTPUT_CAP)).replace(/\uFFFD+$/, "");
};

type ListedWorktree = { readonly path: string; readonly branch?: string; readonly head?: string };

/** `git worktree list --porcelain` of `root`, or undefined when git cannot read it. */
export const listWorktrees = async (run: Runner, root: string): Promise<ListedWorktree[] | undefined> => {
  const r = await run(["git", "-C", root, "worktree", "list", "--porcelain"], { timeoutMs: GIT_TIMEOUT_MS });
  if (r.code !== 0) return undefined;
  const out: { path: string; branch?: string; head?: string }[] = [];
  for (const line of r.out.split("\n")) {
    if (line.startsWith("worktree ")) out.push({ path: line.slice(9) });
    const last = out.at(-1);
    if (!last) continue;
    if (line.startsWith("HEAD ")) last.head = line.slice(5);
    else if (line.startsWith("branch ")) last.branch = line.slice(7).replace(/^refs\/heads\//, "");
  }
  return out;
};

/**
 * The worktrees of lane `key`: in each root (the lane's cwd first, then `roots`), every linked worktree other than the
 * root itself whose branch or directory name is the key or starts with `<key>-` (a detached HEAD by its directory name
 * alone). Unreadable roots are skipped.
 */
export const discoverWorktrees = async (run: Runner, key: string, roots: readonly string[]): Promise<ListedWorktree[]> => {
  const ours = (name: string): boolean => name === key || name.startsWith(`${key}-`);
  const found = new Map<string, ListedWorktree>();
  for (const root of new Set(roots.filter(Boolean))) {
    for (const wt of (await listWorktrees(run, root)) ?? []) {
      if (wt.path === root) continue;
      if ((ours(wt.branch?.split("/").pop() ?? "") || ours(basename(wt.path))) && !found.has(wt.path)) found.set(wt.path, wt);
    }
  }
  return [...found.values()];
};

/** omo's project config, which omo's config migrations rewrite in place at startup. */
const OMO_CONFIG = ".omo/omo.jsonc";
/** The backup omo writes beside its config before a migration. */
const OMO_BACKUP = /^\.omo\/omo\.jsonc\.bak\.[^/\s"]+$/;

/** A JSONC config as an object without its top-level `_migrations` key, or undefined when it is not a JSONC object. */
const withoutMigrations = (text: string): Record<string, unknown> | undefined => {
  let parsed: unknown;
  try { parsed = Bun.JSONC.parse(text); } catch { return undefined; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { _migrations: _, ...rest } = parsed as Record<string, unknown>;
  return rest;
};

/**
 * What omo itself left in worktree `path` when that is all of its changes, else undefined: untracked
 * `.omo/omo.jsonc.bak.*` backups (gitignored ones are not changes), and `.omo/omo.jsonc` modified in the worktree only
 * (nothing staged) while it equals HEAD's once the top-level `_migrations` key is dropped from both. Any other change, a
 * staged one, a config that is deleted, untracked or does not parse is real work, and so is any git read that fails.
 */
export const omoNoise = async (port: GitPort, path: string): Promise<{ readonly config: boolean; readonly backups: readonly string[] } | undefined> => {
  const changes = await readChanges(port, path, "all");
  if (!changes.ok || !changes.entries.length) return undefined;
  const backups: string[] = [];
  let config = false;
  for (const { xy, path: file } of changes.entries) {
    if (xy === "??" && OMO_BACKUP.test(file)) backups.push(file);
    else if (xy.startsWith(" ") && file === OMO_CONFIG) config = true;
    else return undefined;
  }
  if (config) {
    const head = await localGit(port.run)(["git", "-C", path, "show", `HEAD:${OMO_CONFIG}`], { timeoutMs: GIT_TIMEOUT_MS });
    if (head.code !== 0) return undefined;
    let work: string;
    try { work = readFileSync(join(path, OMO_CONFIG), "utf8"); } catch { return undefined; }
    const committed = withoutMigrations(head.out);
    const current = withoutMigrations(work);
    if (!committed || !current || !Bun.deepEquals(committed, current)) return undefined;
  }
  return { config, backups };
};

type WorktreeFacts = LaneInspection extends { readonly git?: infer G } ? G extends { readonly worktrees: readonly (infer W)[] } ? W : never : never;

/**
 * One worktree's state: `dirty` (tracked changes or untracked files, gitignored ones excluded: a close would delete
 * them with the worktree; omo's own config migration and its backups (`omoNoise`) are not work) and `ahead` (commits on
 * HEAD that no remote has: when the local remote-tracking refs claim some, every branch of origin is fetched first (no
 * prune, so it only adds reachability) and they are recounted; a failed fetch, or no origin, keeps the first count). A
 * missing worktree is `exists: false`; an unreadable one carries `error`.
 */
export const worktreeState = async (port: GitPort, wt: ListedWorktree, exists: (path: string) => boolean): Promise<WorktreeFacts> => {
  const base = { path: wt.path, ...(wt.branch ? { branch: wt.branch } : {}), ...(wt.head ? { head: wt.head } : {}) };
  if (!exists(wt.path)) return { ...base, exists: false };
  const changes = await readChanges(port, wt.path, "normal");
  const countAhead = () => localGit(port.run)(["git", "-C", wt.path, "rev-list", "--count", "HEAD", "--not", "--remotes"], { timeoutMs: GIT_TIMEOUT_MS });
  let ahead = await countAhead();
  if (changes.ok && ahead.code === 0 && Number(ahead.out.trim()) > 0
    && (await fetchRefs(port, wt.path, "origin", ["+refs/heads/*:refs/remotes/origin/*"])).code === 0) {
    const refreshed = await countAhead();
    if (refreshed.code === 0) ahead = refreshed;
  }
  const count = Number(ahead.out.trim());
  if (!changes.ok || ahead.code !== 0 || !Number.isSafeInteger(count)) {
    const why = (!changes.ok ? changes.err : ahead.err || ahead.out).trim().slice(0, 160) || "git state unreadable";
    return { ...base, exists: true, error: why };
  }
  const dirty = changes.entries.length > 0 && !(await omoNoise(port, wt.path));
  return { ...base, exists: true, dirty, ahead: count };
};

const gitLine = async (run: Runner, cwd: string, args: readonly string[]): Promise<string | undefined> => {
  const r = await run(["git", "-C", cwd, ...args], { timeoutMs: GIT_TIMEOUT_MS });
  const out = r.out.trim();
  return r.code === 0 && out ? out : undefined;
};

/** A branch name git would take as a name, not as an option or a range. */
const plainRef = (name: string): boolean => name.length > 0 && !name.startsWith("-") && !/[\s~^:?*[\\]|\.\.|@\{/.test(name);

/**
 * Whether each branch exists locally (`refs/heads/<b>` in `cwd`) and on `origin` (`git ls-remote --heads`). A branch
 * name that is not a plain ref reads absent on both sides. Only `rev-parse --verify --quiet`'s silent exit 1 (no such
 * ref) is local absence; any other failed read, local or remote, leaves the branch out of the answer: unknown, which the
 * supervisor keeps (never "absent", so never "already gone" or past the remote-tip gate).
 */
export const branchPresence = async (port: GitPort, cwd: string, branches: readonly string[]): Promise<Record<string, { local: boolean; remote: boolean }>> => {
  const out: Record<string, { local: boolean; remote: boolean }> = {};
  for (const b of branches) {
    if (!plainRef(b)) { out[b] = { local: false, remote: false }; continue; }
    const local = await localGit(port.run)(["git", "-C", cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${b}`], { timeoutMs: GIT_TIMEOUT_MS });
    const missing = local.code === 1 && !local.timedOut && local.err.trim() === "";
    if (local.code !== 0 && !missing) continue;
    const remote = await lsRemoteHead(port, cwd, b);
    if (remote.code !== 0) continue;
    out[b] = { local: local.code === 0, remote: remote.out.trim() !== "" };
  }
  return out;
};

type GitFactsInput = {
  readonly key: string;
  /** The lane's cwd when it exists on this host; its toplevel/origin/branch are read there and it is the first root. */
  readonly cwd?: string;
  readonly roots?: readonly string[];
  readonly branches?: readonly string[];
  readonly exists?: (path: string) => boolean;
};

/** The `git` section of a `q.lane.inspect` answer. */
export const gitFacts = async (port: GitPort, input: GitFactsInput): Promise<NonNullable<LaneInspection["git"]>> => {
  const run = localGit(port.run);
  const exists = input.exists ?? existsSync;
  const roots = [...(input.cwd ? [input.cwd] : []), ...(input.roots ?? [])];
  const listed = await discoverWorktrees(run, input.key, roots);
  const worktrees: WorktreeFacts[] = [];
  for (const wt of listed) worktrees.push(await worktreeState(port, wt, exists));
  const cwd = input.cwd;
  const toplevel = cwd ? await gitLine(run, cwd, ["rev-parse", "--show-toplevel"]) : undefined;
  const origin = cwd ? await gitLine(run, cwd, ["remote", "get-url", "origin"]) : undefined;
  const branch = cwd ? await gitLine(run, cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]) : undefined;
  const where = cwd ?? input.roots?.[0];
  const branches = input.branches?.length && where ? await branchPresence(port, where, input.branches) : undefined;
  return {
    ...(toplevel ? { toplevel } : {}), ...(origin ? { origin } : {}), ...(branch ? { branch } : {}),
    worktrees, ...(branches ? { branches } : {}),
  };
};

/** A `lane.git` body the runner cannot run as given. */
export class LaneGitError extends Error {
  constructor(detail: string) {
    super(`RUNNER_LANE_GIT_INVALID ${detail}`);
    this.name = "LaneGitError";
  }
}

type GitBody = Omit<SupervisorCommandBodies["lane.git"], "cmdId">;
/** A `lane.git` body that runs git (every op but `leftover-remove`). */
type GitOpBody = GitBody & { readonly op: Exclude<LaneGitOp, "leftover-remove"> };

/** A full commit id (SHA-1 or SHA-256 hex). */
const fullSha = (sha: string): boolean => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha);

/**
 * One `lane.git` op as the call that runs it in `root`. The body is checked here, before that call and anything laneGit
 * does ahead of it: a missing or option-like field throws `LaneGitError`. A branch delete with `sha` is
 * branch-cleanup.ts's compare-and-delete: `update-ref -d refs/heads/<branch> <sha>` locally and a push with
 * `--force-with-lease=refs/heads/<branch>:<sha>` remotely, so a branch that moved off `sha` is kept; without `sha` the
 * delete is unconditional.
 */
const gitOp = (port: GitPort, body: GitOpBody): (() => Promise<Ran>) => {
  const local = (...args: string[]) => localGit(port.run)(["git", "-C", body.root, ...args], { timeoutMs: GIT_TIMEOUT_MS });
  const sha = (): string | undefined => {
    if (body.sha === undefined) return undefined;
    if (!fullSha(body.sha)) throw new LaneGitError(`sha ${JSON.stringify(body.sha)} is not a full commit id`);
    return body.sha;
  };
  const need = (field: "path" | "branch" | "remote" | "ref"): string => {
    const value = body[field];
    if (!value) throw new LaneGitError(`${body.op} needs ${field}`);
    if (value.startsWith("-")) throw new LaneGitError(`${field} ${JSON.stringify(value)} looks like an option`);
    if (field !== "path" && !plainRef(value)) throw new LaneGitError(`${field} ${JSON.stringify(value)} is not a plain name`);
    return value;
  };
  switch (body.op) {
    case "fetch-branch": {
      const remote = need("remote");
      const branch = need("branch");
      return () => fetchRefs(port, body.root, remote, [`+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
    }
    case "worktree-add": {
      const path = need("path");
      const ref = need("ref");
      return () => addWorktree(port, body.root, path, ref, GIT_TIMEOUT_MS);
    }
    case "worktree-prune": return () => local("worktree", "prune");
    case "worktree-remove": {
      const path = need("path");
      return () => removeWorktree(port, body.root, path, GIT_TIMEOUT_MS);
    }
    case "branch-delete": {
      const branch = need("branch");
      const at = sha();
      return () => at ? local("update-ref", "-d", `refs/heads/${branch}`, at) : local("branch", "-D", branch);
    }
    case "remote-branch-delete": {
      const branch = need("branch");
      const remote = need("remote");
      const at = sha();
      return () => deleteRemoteBranch(port, body.root, remote, branch, at);
    }
  }
};

/** The refusal prefix of a Git cleanup the runner did not run. */
export const LANE_GIT_REFUSED = "RUNNER_LANE_GIT_REFUSED";

/**
 * Why a branch delete must not run, or undefined: the branch is checked out in any worktree of `root`'s repository (the
 * main checkout and unrelated worktrees included, not only the lane's), or that list cannot be read.
 */
const branchHeld = async (run: Runner, root: string, branch: string): Promise<string | undefined> => {
  const listed = await listWorktrees(run, root);
  if (!listed) return `${LANE_GIT_REFUSED} cannot read the worktree list of ${root}`;
  const holder = listed.find((wt) => wt.branch === branch);
  return holder ? `${LANE_GIT_REFUSED} branch ${branch} is checked out in ${holder.path}` : undefined;
};

const strictlyUnder = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** A directory with its own .git may be a lane clone. Git only removes linked worktrees. */
const removeLaneClone = async (port: GitPort, path: string, worktreeRoot: string): Promise<CommandResults["lane.git"] | undefined> => {
  const run = localGit(port.run);
  const refuse = (why: string) => ({ code: 1, out: "", err: capOutput(`${LANE_GIT_REFUSED} ${path}: ${why}`) });
  try {
    const target = resolve(path);
    const gitDir = join(target, ".git");
    const gitStat = lstatSync(gitDir, { throwIfNoEntry: false });
    if (!gitStat?.isDirectory()) return undefined; // Linked worktrees have a .git file.

    const stat = lstatSync(target);
    const real = realpathSync(target);
    const root = realpathSync(worktreeRoot);
    if (!stat.isDirectory() || realpathSync(path) !== real
      || !strictlyUnder(worktreeRoot, target) || !strictlyUnder(root, real)) {
      return refuse("not a real directory strictly under the worktree root");
    }

    const dirs = await gitLine(run, real, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]);
    const [top, git, common, ...extra] = dirs?.split(/\r?\n/) ?? [];
    const ownGit = join(real, ".git");
    if (!top || !git || !common || extra.length || relative(real, top) || relative(ownGit, git) || relative(ownGit, common)) {
      return refuse("not a main working tree with its own .git");
    }
    const listed = await listWorktrees(run, real);
    if (listed?.length !== 1 || relative(real, listed[0]!.path)) return refuse("has linked worktrees or an unreadable worktree list");
    if (!await gitLine(run, real, ["for-each-ref", "--count=1", "--contains=HEAD", "--format=%(refname)", "refs/remotes/"])) {
      return refuse("HEAD is not contained in a remote-tracking ref");
    }
    const changes = await readChanges(port, real, "normal");
    if (!changes.ok || changes.entries.length) return refuse("dirty or unreadable working tree");

    // The Git reads yield; recheck that the same directories are still at the checked paths before deleting.
    const sameDir = (at: string, before: typeof stat): boolean => {
      const now = lstatSync(at);
      return now.isDirectory() && now.dev === before.dev && now.ino === before.ino;
    };
    if (realpathSync(path) !== real || realpathSync(worktreeRoot) !== root
      || !sameDir(target, stat) || !sameDir(real, stat) || !sameDir(ownGit, gitStat)) return refuse("directory changed during inspection");
    rmSync(real, { recursive: true });
    return { code: 0, out: "", err: "" };
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
};

/**
 * Runs one `lane.git` op and returns its exit code and capped output as data: a git that refuses (a dirty worktree,
 * an unknown branch) is `code != 0`, not a throw, so the supervisor's read-back decides. Only an unusable body throws.
 * A branch delete (local or remote) first reads the repository's complete worktree list and is refused, as data, while
 * the branch is checked out anywhere or the list is unreadable. A configured worktree root allows removal of a safe
 * standalone clone. Otherwise a worktree remove first undoes `omoNoise` and leaves the decision to `removeWorktree`.
 */
export const laneGit = async (port: GitPort, body: GitBody, worktreeRoot?: string): Promise<CommandResults["lane.git"]> => {
  if (body.op === "leftover-remove") return removeLeftover(body.path ?? "");
  const act = gitOp(port, { ...body, op: body.op });
  if (body.op === "worktree-remove" && body.path) {
    if (worktreeRoot && isAbsolute(body.path)) {
      const clone = await removeLaneClone(port, body.path, worktreeRoot);
      if (clone) return clone;
    }
    await dropOmoNoise(port, body.path);
  }
  if ((body.op === "branch-delete" || body.op === "remote-branch-delete") && body.branch) {
    const held = await branchHeld(localGit(port.run), body.root, body.branch);
    if (held) return { code: 1, out: "", err: capOutput(held) };
  }
  const r = await act();
  if (body.op === "worktree-add" && body.path && r.code === 0) {
    const named = await writeMemoryName(localGit(port.run), body.path);
    return { code: 0, out: capOutput([r.out.trimEnd(), named.out].filter(Boolean).join("\n")), err: capOutput([r.err.trimEnd(), named.err].filter(Boolean).join("\n")) };
  }
  return { code: r.code, out: capOutput(r.out), err: capOutput(r.err) };
};

/** The omo memory name of `<owner>/<repo>`: `<owner>-<repo>`, lowercased. */
const repoMemoryName = (repo: string): string => repo.replace("/", "-").toLowerCase();

/** The omo memory name of a repository with origin `url`; undefined for a local path. */
const memoryNameOf = (url: string): string | undefined => {
  const repo = repoFromRemoteUrl(url);
  return repo === undefined ? undefined : repoMemoryName(repo);
};

/** The `memory.agent` a checkout's omo config names; undefined without one. */
const configuredMemoryName = (path: string): string | undefined => {
  let text: string;
  try { text = readFileSync(join(path, OMO_CONFIG), "utf8"); } catch { return undefined; }
  const memory = withoutMigrations(text)?.memory;
  const agent = typeof memory === "object" && memory !== null && "agent" in memory ? memory.agent : undefined;
  return typeof agent === "string" ? agent.trim() : undefined;
};

/**
 * What omo hashes into the memory folder names of the checkouts `repos`: each one's path, the name writeMemoryName
 * gives its worktrees and the name its own config sets.
 */
export const repoMemorySources = (repos: readonly WorkspaceEntry[]): string[] =>
  repos.flatMap(({ repo, path }) => {
    const configured = configuredMemoryName(path);
    return [path, repoMemoryName(repo), ...(configured ? [configured] : [])];
  });

/**
 * The memories the lanes of the checkouts `repos` share, each with one checkout of its repo. Never the lead's: a memory
 * `leadCwd` is configured with is left out, and one omo derives from `leadCwd` itself has no name to match.
 */
export const repoMemories = (repos: readonly WorkspaceEntry[], leadCwd: string): RepoMemory[] => {
  const lead = configuredMemoryName(leadCwd);
  const found = new Map<string, string>();
  for (const { repo, path } of repos) {
    const name = configuredMemoryName(path) || repoMemoryName(repo);
    if (name !== lead && path !== leadCwd && !found.has(name)) found.set(name, path);
  }
  return [...found].map(([name, repo]) => ({ name, repo }));
};

/** What `writeMemoryName` puts in `info/exclude`: the config and omo's migration backups of it, at the worktree top. */
const MEMORY_EXCLUDES = [`/${OMO_CONFIG}`, `/${OMO_CONFIG}.bak.*`];

/**
 * Names the omo memory of the worktree `worktree-add` just made at `path`, so every lane of one repository shares a
 * memory whatever its path: omo derives a memory from the cwd path unless `.omo/omo.jsonc` names one. A repository that
 * tracks that file keeps it (its own name wins), and an existing file is never overwritten. Otherwise the file gets
 * `memory.agent` = memoryNameOf(origin), after its path and omo's backups of it go into the repository's shared
 * `info/exclude`, so the worktree stays clean (worktreeState) and the file is never committed. No origin URL writes
 * nothing, and neither does a repository whose `.gitignore` re-includes the file (it would not be ignored). The worktree was made either way: a failure is an `OMO_MEMORY_NAME_FAILED` line in `err`, never a failed op.
 */
const writeMemoryName = async (run: Runner, path: string): Promise<{ readonly out?: string; readonly err?: string }> => {
  const git = (...args: string[]) => run(["git", "-C", path, ...args], { timeoutMs: GIT_TIMEOUT_MS });
  const failed = (why: string) => ({ err: `OMO_MEMORY_NAME_FAILED ${path}: ${why.trim()}` });
  const tracked = await git("ls-files", "--", OMO_CONFIG);
  if (tracked.code !== 0) return failed(tracked.err || tracked.out);
  if (tracked.out.trim() !== "" || existsSync(join(path, OMO_CONFIG))) return {};
  const origin = await git("remote", "get-url", "origin");
  const name = origin.code === 0 ? memoryNameOf(origin.out) : undefined;
  if (!name) return {};
  const common = await git("rev-parse", "--git-common-dir");
  if (common.code !== 0 || !common.out.trim()) return failed(common.err || "git rev-parse --git-common-dir printed nothing");
  try {
    const exclude = resolve(path, common.out.trim(), "info", "exclude");
    const lines = existsSync(exclude) ? readFileSync(exclude, "utf8").split("\n") : [];
    const missing = MEMORY_EXCLUDES.filter((line) => !lines.includes(line));
    if (missing.length) {
      mkdirSync(dirname(exclude), { recursive: true });
      const lead = lines.length > 0 && lines.at(-1) !== "" ? "\n" : "";
      appendFileSync(exclude, `${lead}${missing.join("\n")}\n`);
    }
    // A .gitignore pattern such as `!.omo/omo.jsonc` beats info/exclude: the file would then leave the worktree dirty.
    const ignored = await git("check-ignore", "-q", "--", OMO_CONFIG);
    if (ignored.code !== 0) return failed(`${OMO_CONFIG} is not ignored there (a .gitignore re-includes it), so it is not written`);
    mkdirSync(join(path, ".omo"), { recursive: true });
    writeFileSync(join(path, OMO_CONFIG), `${JSON.stringify({ memory: { agent: name } }, null, 2)}\n`, { flag: "wx" });
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  }
  return { out: `OMO_MEMORY_NAME ${name} ${path}` };
};

/** Restores omo's migrated config to HEAD and deletes its backups in worktree `path`, when they are its only changes. */
const dropOmoNoise = async (port: GitPort, path: string): Promise<void> => {
  const noise = await omoNoise(port, path);
  if (!noise) return;
  for (const backup of noise.backups) rmSync(join(path, backup), { force: true });
  if (noise.config) await restoreFile(port, path, OMO_CONFIG);
};

/** The files omo writes in `.omo`: its config and the config's migration backups. */
const OMO_FILE = /^omo\.jsonc(?:\.bak\.[^/\s"]+)?$/;

/**
 * `leftover-remove`: deletes directory `path`, which git lists no worktree at (a worktree git already removed or pruned,
 * that omo wrote its config back into), only while omo's own files in `.omo` are all it holds. Those go first, then each
 * directory with a plain rmdir, which refuses anything that appeared in between. A `.git`, any other entry, or a
 * `.omo` that is not a plain directory refuses as data, and nothing is deleted.
 */
export const removeLeftover = (path: string): CommandResults["lane.git"] => {
  if (!path) throw new LaneGitError("leftover-remove needs path");
  const failed = (err: string) => ({ code: 1, out: "", err: capOutput(err) });
  try {
    const entries = readdirSync(path, { withFileTypes: true });
    const omo = entries.find((e) => e.name === ".omo" && e.isDirectory());
    const files = omo ? readdirSync(join(path, ".omo"), { withFileTypes: true }) : [];
    const foreign = [
      ...entries.filter((e) => e !== omo).map((e) => e.name),
      ...files.filter((f) => !f.isFile() || !OMO_FILE.test(f.name)).map((f) => `.omo/${f.name}`),
    ];
    if (foreign.length) {
      const shown = foreign.slice(0, 5).join(", ") + (foreign.length > 5 ? ` (+${foreign.length - 5} more)` : "");
      return failed(`${LANE_GIT_REFUSED} ${path} is no worktree and holds ${shown}`);
    }
    for (const f of files) rmSync(join(path, ".omo", f.name));
    if (omo) rmdirSync(join(path, ".omo"));
    rmdirSync(path);
    return { code: 0, out: "", err: "" };
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  }
};

/** The `lane.git` effect output: the detail line for the command record, with the structured result. */
export const laneGitEffect = async (port: GitPort, body: GitBody, worktreeRoot?: string): Promise<{ readonly detail: string; readonly result: CommandResults["lane.git"] }> => {
  const result = await laneGit(port, body, worktreeRoot);
  const target = body.op === "worktree-remove" || body.op === "leftover-remove" ? body.path : body.branch;
  return { detail: `git ${body.op} ${target ?? ""} exit ${result.code}`.replace(/\s+/g, " "), result };
};
