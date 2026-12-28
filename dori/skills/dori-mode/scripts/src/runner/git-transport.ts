import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { shellQuote } from "../line-text.ts";
import type { Ran, Runner } from "../run.ts";
import { ghExecutable } from "../runtime/gh.ts";
import { ensureRunnerSubdir } from "./fs-safety.ts";

/** Only the runner writes here. In particular, a lane can write the system temp directory. */
export type GitPort = { readonly run: Runner; readonly dir: string };

/** An origin supplies the transport, never credentials or a different repository when the caller knows the target. */
export const remoteUrl = (origin: string, repo?: string): string | undefined => {
  if (!origin || origin.startsWith("-") || /[\x00-\x1f\x7f]/.test(origin)) return undefined;
  if (isAbsolute(origin)) return repo === undefined ? origin : undefined;
  if (/\s|[?#\\]/.test(origin)) return undefined;
  const web = /^(https?):\/\/(?:[^/@]*@)?([^/]+)\/(.+)$/i.exec(origin);
  const ssh = /^(?:ssh:\/\/(?:git@)?github\.com\/|(?:git@)?github\.com:)(.+)$/i.exec(origin);
  const path = ssh?.[1] ?? (web && /^github\.com$/i.test(web[2]!) ? web[3] : undefined);
  if (path) {
    const target = repo ?? path.replace(/\/$/, "").replace(/\.git$/i, "");
    if (!/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(target)) return undefined;
    return `${ssh ? "git@github.com:" : "https://github.com/"}${target}.git`;
  }
  if (repo !== undefined) return undefined;
  if (web && !web[2]!.includes("@")) return `${web[1]}://${web[2]}/${web[3]}`;
  if (/^(?:file:\/\/\/.+|ssh:\/\/(?:[\w.-]+@)?[\w.-]+(?::\d+)?\/.+)$/i.test(origin)) return origin;
  return /^(?:[\w.-]+@)?[\w.-]+:(?!:|\/\/).+/.test(origin) ? origin : undefined;
};

const privateDir = (dir: string): string => ensureRunnerSubdir(dirname(dir), basename(dir));

/**
 * Append rather than replace: a configured helper gets the first chance to answer. The empty token variables make gh use
 * its stored sign-in: a runner never holds the env file's token, and `dori doctor`, which does, must see what it sees.
 */
const network = (run: Runner, cwd: string, args: string[], timeoutMs: number, stdin?: string): Promise<Ran> => {
  const gh = ghExecutable();
  const helper = shellQuote(process.platform === "win32" ? gh.replaceAll("\\", "/") : gh);
  return run(["git", "-c", `credential.https://github.com.helper=!${helper} auth git-credential`, ...args], {
    cwd, timeoutMs, stdin, env: {
      GH_TOKEN: "", GITHUB_TOKEN: "", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
      GIT_ALLOW_PROTOCOL: "https:http:ssh:file", GIT_CEILING_DIRECTORIES: dirname(cwd),
    },
  });
};

const fix = "On this machine, run gh auth login --hostname github.com and gh auth setup-git, or load an SSH key GitHub knows for SSH origins. The account needs write access.";

export const gitAuthProblem = (ran: Ran): string | undefined =>
  /could not read (?:username|password)|authentication failed|invalid username or token|terminal prompts disabled|permission denied \(publickey|permission to .+ denied|(?:HTTP\S*|returned error:)\s+(401|403)\b/i.test(ran.err)
    ? fix : undefined;

/** Never forward either stream: even a failed helper can print the password. */
export const gitAuth = async (run: Runner, cwd: string): Promise<
  { ok: true; username: string } | { ok: false; detail: string; fix: string }
> => {
  const r = await network(run, privateDir(cwd), ["credential", "fill"], 30_000, "protocol=https\nhost=github.com\n\n");
  const username = /^username=([^\r\n]+)$/m.exec(r.out)?.[1];
  return r.code === 0 && username ? { ok: true, username } : { ok: false, detail: "No GitHub Git credentials available", fix };
};

const failed = (err: string): Ran => ({ code: 1, out: "", err });
const fullSha = (sha: string): boolean => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha);
const branchName = (name: string): boolean => name !== "" && !name.startsWith("-")
  && !/[\s\x00-\x1f\x7f~^:?*[\\]|\.\.|@\{|(?:^|\/)(?:\.|\/)|\.lock(?:\/|$)|[./]$/.test(name);

type Remote = { repoDir: string; url: string };

/** Borrow objects, not refs, config, templates or hooks. Linked worktrees share the main checkout's object store. */
const isolated = async (
  { run, dir }: GitPort, remote: Remote, act: (cwd: string, url: string) => Promise<Ran>,
): Promise<Ran> => {
  const url = remoteUrl(remote.url);
  if (!url) return failed("Invalid Git remote");
  const common = await run(["git", "-C", remote.repoDir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0) return common;
  if (!isAbsolute(common.out) || /[\r\n]/.test(common.out)) return failed("Invalid Git object directory");
  const cwd = mkdtempSync(join(privateDir(dir), "transfer-"));
  try {
    const init = await run(["git", "init", "--bare", "--template="], { cwd });
    if (init.code !== 0) return init;
    writeFileSync(join(cwd, "objects/info/alternates"), `${join(common.out, "objects")}\n`);
    const shallow = join(common.out, "shallow");
    const stat = lstatSync(shallow, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile()) return failed("Invalid Git shallow file");
      const lines = readFileSync(shallow, "utf8").replace(/\r?\n$/, "").split(/\r?\n/);
      if (!lines.every(fullSha)) return failed("Invalid Git shallow boundary");
      writeFileSync(join(cwd, "shallow"), `${lines.join("\n")}\n`);
    }
    return await act(cwd, url);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

const push = (port: GitPort, target: Remote & { branch: string }, sha: string, lease?: string): Promise<Ran> => {
  if (!branchName(target.branch) || (lease && !fullSha(lease))) return Promise.resolve(failed("Invalid branch or lease"));
  const ref = `refs/heads/${target.branch}`;
  const force = lease === undefined ? [] : [`--force-with-lease=${ref}:${lease}`];
  return isolated(port, target, async (cwd, url) => {
    if (sha) {
      const type = await port.run(["git", "cat-file", "-t", sha], { cwd });
      if (type.code !== 0) return type;
      if (type.out !== "commit") return failed("Expected a commit");
    }
    return network(port.run, cwd, ["push", ...force, url, `${sha}:${ref}`], 60_000);
  });
};

/** Pushing to an explicit URL does not advance the checkout's remote-tracking ref as pushing to origin would. */
export const pushCommit = async (port: GitPort, target: Remote & { branch: string; sha: string; lease?: string }): Promise<Ran> => {
  if (!fullSha(target.sha)) return failed("Expected a full commit id");
  const result = await push(port, target, target.sha, target.lease);
  if (result.code !== 0) return result;
  const update = await port.run(["git", "-C", target.repoDir, "update-ref", `refs/remotes/origin/${target.branch}`, target.sha]);
  return update.code === 0 ? result : update;
};

export const deleteBranch = async (port: GitPort, target: Remote & { branch: string; sha?: string }): Promise<Ran> => {
  if (target.sha !== undefined && !fullSha(target.sha)) return failed("Expected a full commit id");
  return push(port, target, "", target.sha);
};

/** Stage the requested heads under the same names so the original refspecs apply to the local import unchanged. */
export const fetchHeads = async (port: GitPort, target: Remote & { refspecs: readonly string[] }): Promise<Ran> => {
  const staged: string[] = [];
  for (const spec of target.refspecs) {
    if (fullSha(spec)) {
      staged.push(`${spec}:refs/heads/${spec}`);
      continue;
    }
    const match = /^\+?refs\/heads\/([^:]+):refs\/remotes\/([^:]+)$/.exec(spec);
    if (!match || !branchName(match[2]!.replace(/\/\*$/, "/all"))
      || (match[1] !== "*" && !branchName(match[1]!))) return failed("Invalid fetch refspec");
    const ref = `refs/heads/${match[1]}`;
    staged.push(`${ref}:${ref}`);
  }
  if (!staged.length) return failed("Missing fetch refspec");
  const args = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance"];
  return isolated(port, target, async (cwd, url) => {
    const fetched = await network(port.run, cwd, [...args, url, ...staged], 120_000);
    if (fetched.code !== 0) return fetched;
    // Even a URL rewrite in the checkout cannot turn this into an authenticated network fetch.
    return port.run(["git", "-C", target.repoDir, ...args, cwd, ...target.refspecs], {
      timeoutMs: 120_000, env: { GIT_ALLOW_PROTOCOL: "file" },
    });
  });
};

export const lsHeads = async (port: GitPort, target: { url: string; branch: string }): Promise<Ran> => {
  const url = remoteUrl(target.url);
  if (!url || !branchName(target.branch)) return failed("Invalid Git remote or branch");
  return network(port.run, privateDir(port.dir), ["ls-remote", "--heads", url, `refs/heads/${target.branch}`], 30_000);
};
