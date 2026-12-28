/**
 * Host Git borrows the checkout, index and objects, never the repository's command settings. A private git directory
 * keeps even a concurrent config edit out of operations that execute filters or contact a remote. System and
 * global filters (including Git LFS) still apply. Without a repo-only driver Git compares raw bytes: bytes equal
 * to the committed blob are already committed, and a stat change with different bytes reads as modified. A
 * false modification is safe; optional locks stay off so a read never writes that judgment back to the index.
 */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Ran, Runner } from "../run.ts";
import { ensureRunnerSubdir, firstLinkBelow } from "./fs-safety.ts";
import { NON_INTERACTIVE } from "./git-transport.ts";

export type GitPort = { readonly run: Runner; readonly dir: string };
export type Change = { readonly xy: string; readonly path: string };
export type Changes = { readonly ok: true; readonly entries: readonly Change[] } | { readonly ok: false; readonly err: string };

/** Even a read in the lane's own repository must not start a fetch through a planted promisor remote. */
export const localGit = (run: Runner): Runner => (argv, opts) =>
  run(argv, { ...opts, env: { ...opts?.env, GIT_NO_LAZY_FETCH: "1" } });

const failed = (err: string): Ran => ({ code: 1, out: "", err });
const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const listRefs = ["for-each-ref", "--format=%(objectname) %(refname)"];
const local = (port: GitPort, root: string, args: readonly string[], timeoutMs = 30_000, stdin?: string) =>
  localGit(port.run)(["git", "-C", root, ...args], { timeoutMs, stdin, raw: true });

const remoteUrl = async (port: GitPort, root: string, remote: string, push = false): Promise<Ran> => {
  const result = await local(port, root, ["remote", "get-url", ...push ? ["--push"] : [], "--", remote]);
  if (result.code !== 0) return result;
  const url = result.out.replace(/\n$/, "");
  return !url || url.startsWith("-") || /[\x00-\x1f\x7f]/.test(url)
    ? failed("Invalid Git remote URL") : { ...result, out: url };
};

const coreKeys = [
  "filemode", "symlinks", "ignorecase", "precomposeunicode", "autocrlf", "eol", "longpaths", "trustctime",
  "checkstat", "excludesfile", "attributesfile", "sparsecheckout", "sparsecheckoutcone",
];

/** Only fixed key names enter the file. Escape values and remote subsections separately from Git's syntax. */
const quote = (value: string): string => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
  .replaceAll("\n", "\\n").replaceAll("\t", "\\t").replaceAll("\b", "\\b")}"`;

const config = async (port: GitPort, root: string, storage?: string): Promise<Ran> => {
  const result = await local(port, root, ["config", "--list", "-z"]);
  if (result.code !== 0) return result;
  const values = new Map<string, string>();
  for (const item of result.out.split("\0")) {
    const i = item.indexOf("\n");
    if (item) values.set(i < 0 ? item : item.slice(0, i), i < 0 ? "true" : item.slice(i + 1));
  }
  const lines = ["[core]", "repositoryformatversion = 1"];
  const copy = (section: string, key: string) => {
    const value = values.get(`${section}.${key}`);
    if (value !== undefined) lines.push(`${key} = ${quote(value)}`);
  };
  for (const key of coreKeys) copy("core", key);
  lines.push("[extensions]");
  copy("extensions", "objectformat");
  const partial = values.get("extensions.partialclone");
  if (partial) {
    if (/[\x00-\x1f\x7f]/.test(partial)) return failed("Invalid promisor remote");
    const url = await remoteUrl(port, root, partial);
    if (url.code !== 0) return url;
    lines.push(`partialclone = ${quote(partial)}`, `[remote ${quote(partial)}]`, `url = ${quote(url.out)}`);
    copy(`remote.${partial}`, "promisor");
    copy(`remote.${partial}`, "partialclonefilter");
  }
  if (storage) {
    lines.push("[lfs]", `storage = ${quote(storage)}`);
    if (partial !== "origin" && values.has("remote.origin.url")) {
      const url = await remoteUrl(port, root, "origin");
      if (url.code !== 0) return url;
      lines.push('[remote "origin"]', `url = ${quote(url.out)}`);
    }
  }
  return { ...result, out: `${lines.join("\n")}\n` };
};

type Checkout = {
  readonly git: Runner; readonly gitDir: string; readonly common: string; readonly refs: string; readonly head: string;
};

/** Resolve HEAD without dereferencing objects. A missing or unborn HEAD is unreadable, never a clean checkout. */
const isolated = async <T>(
  port: GitPort, path: string, act: (checkout: Checkout) => Promise<T>, smudge = false,
): Promise<T | Ran> => {
  try {
    const root = resolve(path);
    const dirs = await local(port, root, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir",
      "--show-toplevel", "--verify", "HEAD"]);
    if (dirs.code !== 0) return dirs;
    const [gitDir, common, top, head, ...extra] = dirs.out.replace(/\n$/, "").split("\n");
    if (!gitDir || !common || !top || !head || extra.length || !isAbsolute(gitDir) || !isAbsolute(common)
      || realpathSync(top) !== realpathSync(root) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) {
      return failed(`Not a readable worktree root: ${path}`);
    }
    const settings = await config(port, root, smudge ? join(common, "lfs") : undefined);
    if (settings.code !== 0) return settings;
    const refs = await local(port, root, listRefs);
    if (refs.code !== 0) return refs;
    const parent = ensureRunnerSubdir(dirname(port.dir), basename(port.dir));
    const dir = mkdtempSync(join(parent, `call-${process.pid}-`));
    try {
      for (const name of ["objects", "refs", "info"]) mkdirSync(join(dir, name), { mode: 0o700 });
      const write = (name: string, data: string | Buffer) => writeFileSync(join(dir, name), data, { mode: 0o600 });
      write("HEAD", `${head}\n`);
      write("packed-refs", refs.out);
      write("config", settings.out);
      for (const name of ["info/exclude", "info/attributes", "info/sparse-checkout", "shallow"]) {
        const source = join(name === "info/sparse-checkout" ? gitDir : common, name);
        const stat = present(source);
        if (!stat) continue;
        if (!stat.isFile()) return failed(`Invalid Git file: ${source}`);
        write(name, readFileSync(source));
      }
      const git: Runner = (args, opts) => port.run(["git", ...args], {
        timeoutMs: 30_000, ...opts, cwd: root, env: {
          ...NON_INTERACTIVE, GIT_ALLOW_PROTOCOL: "https:http:ssh:git:file", GIT_DIR: dir, GIT_WORK_TREE: root,
          GIT_INDEX_FILE: join(gitDir, "index"), GIT_OBJECT_DIRECTORY: join(common, "objects"), GIT_OPTIONAL_LOCKS: "0",
        },
      });
      return await act({ git, gitDir, common, refs: refs.out, head });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch (e) {
    return failed(errorText(e));
  }
};

/** Compare gitlink commits in the parent, but never let status spawn a child in a lane-controlled submodule. */
const inspect = (port: GitPort, path: string, untracked: "normal" | "all") =>
  isolated(port, path, async ({ git, gitDir }) => {
    const status = await git(["status", "--porcelain", "-z", "--no-renames", `--untracked-files=${untracked}`,
      "--ignore-submodules=dirty"], { raw: true });
    if (status.code !== 0) return status;
    const entries = status.out.split("\0").filter(Boolean).map(line => ({ xy: line.slice(0, 2), path: line.slice(3) }));
    const index = await git(["ls-files", "-s", "-z"], { raw: true });
    if (index.code !== 0) return index;
    let populated = Boolean(present(join(gitDir, "modules")));
    for (const row of index.out.split("\0")) {
      if (!row.startsWith("160000 ")) continue;
      const name = row.slice(row.indexOf("\t") + 1);
      const sub = join(path, name);
      if (!present(sub)?.isDirectory() || !present(join(sub, ".git"))) continue;
      populated = true;
      const nested = await readChanges(port, sub, untracked);
      if (!nested.ok) return failed(nested.err);
      if (nested.entries.length && !entries.some(entry => entry.path === name)) entries.push({ xy: " M", path: name });
    }
    return { entries, populated };
  });

export const readChanges = async (port: GitPort, path: string, untracked: "normal" | "all"): Promise<Changes> => {
  const result = await inspect(port, path, untracked);
  return "code" in result ? { ok: false, err: result.err || "Git status unreadable" } : { ok: true, entries: result.entries };
};

export const readLog = (port: GitPort, path: string, args: readonly string[]): Promise<Ran> =>
  isolated(port, path, ({ git }) => git(["log", ...args], { timeoutMs: 60_000, raw: true }));

/** Commit from a clean index. The private refs omit real reflogs and other worktrees, so never prune shared
 * objects here. Advance the real branch only if nobody else has committed since we detached HEAD. */
export const commitFiles = (
  port: GitPort, path: string, files: readonly string[], message: string,
): Promise<Ran & { readonly step?: "add" }> =>
  isolated(port, path, async ({ git, head }) => {
    const added = await git(["--literal-pathspecs", "add", "--", ...files]);
    if (added.code !== 0) return { ...added, step: "add" as const };
    const committed = await git(["-c", "user.name=Dori", "-c", "user.email=dori@omo.local",
      "-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "--no-verify", "-m", message]);
    if (committed.code !== 0) return committed;
    const tip = await git(["rev-parse", "--verify", "HEAD"]);
    if (tip.code !== 0) return tip;
    return local(port, path, ["update-ref", "-m", `commit: ${message}`, "HEAD", tip.out.trim(), head]);
  });

/**
 * Fails, naming the link, when a file commitFiles updates in place in the real repository is or sits behind a link:
 * the index, HEAD's reflog, and the ref and reflog of the branch HEAD names. Symbolic refs to that branch are checked
 * too, because HEAD may reach it through one and Git logs the update to each ref on the way. The git directory itself
 * and objects/ may be links: a relocated .git and a shared object store are normal, and no existing object changes.
 */
export const checkCommitLinks = (port: GitPort, path: string): Promise<Ran> =>
  isolated(port, path, async ({ gitDir, common }) => {
    const targets: [root: string, file: string][] = [[gitDir, "index"], [gitDir, "logs/HEAD"]];
    const branch = await local(port, path, ["symbolic-ref", "-q", "HEAD"]);
    // With -q, a detached HEAD is exit 1 without a message.
    if (branch.code !== 0 && (branch.code !== 1 || branch.err)) return branch;
    if (branch.code === 0) {
      const ref = branch.out.trim();
      const symbolic = await local(port, path, ["for-each-ref", "--format=%(symref) %(refname)"]);
      if (symbolic.code !== 0) return symbolic;
      const aliases = symbolic.out.split("\n").filter(line => line.startsWith(`${ref} `))
        .map(line => line.slice(ref.length + 1));
      for (const name of [ref, ...aliases]) targets.push([common, name], [common, `logs/${name}`]);
    }
    for (const [root, file] of targets) {
      const link = firstLinkBelow(root, file);
      if (link) return failed(`${link} is a link; replace it with a regular file or directory`);
    }
    return { code: 0, out: "", err: "" };
  });

export const unstageFiles = (port: GitPort, path: string, files: readonly string[]): Promise<Ran> =>
  isolated(port, path, ({ git }) => git(["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...files]));

export const restoreFile = (port: GitPort, path: string, file: string): Promise<Ran> =>
  isolated(port, path, ({ git }) => git(["--literal-pathspecs", "checkout", "--", file]));

/** Register the worktree without checkout, so only the private repository can run smudge filters. */
export const addWorktree = async (
  port: GitPort, root: string, path: string, ref: string, timeoutMs: number,
): Promise<Ran> => {
  const added = await local(port, root, ["worktree", "add", "--no-checkout", "--detach", "--", path, ref], timeoutMs);
  if (added.code !== 0) return added;
  const filled = await isolated(port, resolve(root, path), ({ git }) => git(["reset", "--hard"], { timeoutMs }), true);
  if (filled.code === 0) return filled;
  await local(port, root, ["worktree", "remove", "--force", "--", path], timeoutMs);
  return filled;
};

/** One force skips Git's unsafe status check after our own, but still respects a worktree lock. */
export const removeWorktree = async (
  port: GitPort, root: string, path: string, timeoutMs: number,
): Promise<Ran> => {
  const target = resolve(root, path);
  try {
    if (!present(target)) return local(port, root, ["worktree", "remove", "--", path], timeoutMs);
  } catch (e) {
    return failed(errorText(e));
  }
  const state = await inspect(port, target, "normal");
  if ("code" in state) return state;
  if (state.entries.length) return failed(`fatal: '${path}' contains modified or untracked files, use --force to delete it`);
  if (state.populated) return failed(`fatal: '${path}' contains submodules, use --force to delete it`);
  return local(port, root, ["worktree", "remove", "--force", "--", path], timeoutMs);
};

/** Objects already landed in the shared store. Publish only changed tracking refs, in one Git transaction. */
export const fetchRefs = async (
  port: GitPort, root: string, remote: string, refspecs: readonly string[],
): Promise<Ran> => {
  const url = await remoteUrl(port, root, remote);
  if (url.code !== 0) return url;
  return isolated(port, root, async ({ git, refs }) => {
    const fetched = await git(["fetch", "--quiet", "--no-tags", "--no-auto-maintenance", "--no-recurse-submodules",
      "--end-of-options", url.out, ...refspecs], { timeoutMs: 120_000 });
    if (fetched.code !== 0) return fetched;
    const after = await git([...listRefs, "refs/remotes/"]);
    if (after.code !== 0) return after;
    const before = new Set(refs.split("\n"));
    const updates = after.out.split("\n").filter(line => line && !before.has(line))
      .map(line => line.replace(/^(\S+) (refs\/remotes\/\S+)$/, "update $2 $1\n")).join("");
    return updates ? local(port, root, ["update-ref", "--no-deref", "--stdin"], 30_000, updates) : fetched;
  });
};

export const lsRemoteHead = async (port: GitPort, root: string, branch: string): Promise<Ran> => {
  const url = await remoteUrl(port, root, "origin");
  if (url.code !== 0) return url;
  return isolated(port, root, ({ git }) => git(["ls-remote", "--heads", "--", url.out, `refs/heads/${branch}`]));
};

/** A local receive-pack loses the host's config environment. Disable its hooks and maintenance on its own argv. */
export const deleteRemoteBranch = async (
  port: GitPort, root: string, remote: string, branch: string, sha?: string,
): Promise<Ran> => {
  const url = await remoteUrl(port, root, remote, true);
  if (url.code !== 0) return url;
  const ref = `refs/heads/${branch}`;
  const lease = sha === undefined ? [] : [`--force-with-lease=${ref}:${sha}`];
  const file = isAbsolute(url.out) || /^file:\/\//i.test(url.out) || !/^[^/:]+:/.test(url.out);
  const receive = file
    ? ["--receive-pack=git -c core.hooksPath=/dev/null -c receive.autogc=false -c gc.auto=0 -c maintenance.auto=false receive-pack"]
    : [];
  const result = await isolated(port, root, ({ git }) =>
    git(["push", ...lease, ...receive, "--", url.out, `:${ref}`], { timeoutMs: 60_000 }));
  if (result.code !== 0) return result;
  const updated = await local(port, root, ["update-ref", "--no-deref", "-d", `refs/remotes/${remote}/${branch}`]);
  return updated.code === 0 ? result : updated;
};
