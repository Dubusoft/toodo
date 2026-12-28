import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type Runner } from "../src/run.ts";
import { deleteBranch, fetchHeads, gitAuth, gitAuthProblem, type GitPort, lsHeads, pushCommit, remoteUrl } from "../src/runner/git-transport.ts";
import { laneGit } from "../src/runner/lane-git.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "git-transport-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("the target repository overrides only a GitHub origin; userinfo and helpers never become arguments", () => {
  for (const origin of ["http://github.com/O/R", "HTTPS://user:pass@GitHub.com/O/R.GIT"]) {
    expect(remoteUrl(origin)).toBe("https://github.com/O/R.git");
    expect(remoteUrl(origin, "a/b")).toBe("https://github.com/a/b.git");
  }
  for (const origin of ["git@GitHub.com:O/R.git", "ssh://git@GITHUB.COM/O/R"]) {
    expect(remoteUrl(origin)).toBe("git@github.com:O/R.git");
    expect(remoteUrl(origin, "a/b")).toBe("git@github.com:a/b.git");
  }
  for (const origin of ["https://github.com.other/o/r", "http://example.org/repo", "ssh://git@host/r", "host:path", "file:///repo", "/repo"]) {
    expect(remoteUrl(origin)).toBe(origin);
    expect(remoteUrl(origin, "a/b")).toBeUndefined();
  }
  for (const origin of ["ext::command", "x::y", "--upload-pack=x", "git://host/r", "../repo", "https://github.com/o/r\nx"]) {
    expect(remoteUrl(origin)).toBeUndefined();
  }
  expect(remoteUrl("https://github.com/o/r", "../bad")).toBeUndefined();
});

const fixture = async () => {
  const dir = mkdtempSync(join(root, "case-"));
  const repoDir = join(dir, "lane"), url = join(dir, "remote.git");
  const port: GitPort = {
    dir: join(dir, "git"),
    run: (argv, opts) => run(argv, { ...opts, env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...opts?.env } }),
  };
  const git = async (...args: string[]) => {
    const r = await port.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.org", ...args]);
    if (r.code !== 0) throw new Error(r.err);
    return r.out;
  };
  const local = (...args: string[]) => git("-C", repoDir, ...args);
  await git("init", "--bare", "-b", "main", url);
  await git("init", "-b", "main", repoDir);
  await local("remote", "add", "origin", url);
  await local("commit", "--allow-empty", "-m", "base");
  const sha = await local("rev-parse", "HEAD");
  return { dir, port, local, git, target: { url, repoDir, sha, branch: "feature/topic" } };
};

test("network Git ignores lane helpers, rewrites, hooks and remote commands, including on the local import", async () => {
  const { dir, port, local, target } = await fixture();
  const { repoDir, url, sha, branch } = target;
  const hooks = join(dir, "hooks"), marker = join(dir, "ran");
  mkdirSync(hooks);
  const trap = `touch '${marker}'`;
  for (const hook of ["pre-push", "reference-transaction"]) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\n${trap}\nexit 1\n`, { mode: 0o700 });
  }
  for (const [key, value] of Object.entries({
    "core.hooksPath": hooks, "core.sshCommand": trap, "credential.helper": `!${trap}`,
    "credential.https://github.com.helper": `!${trap}`, "remote.origin.uploadpack": trap,
    "protocol.ext.allow": "always", [`url.ext::${trap}.insteadOf`]: url,
  })) await local("config", key, value);
  expect((await pushCommit(port, { ...target, lease: "" })).code).toBe(0);
  const ref = `refs/remotes/origin/${branch}`;
  await local("update-ref", "-d", ref);
  expect(await laneGit(port.run, { key: "k", op: "fetch-branch", root: repoDir, branch, remote: "origin" }, dir))
    .toMatchObject({ code: 0 });
  expect(await local("rev-parse", ref)).toBe(sha);
  expect((await lsHeads(port, target)).out).toContain(sha);
  expect(existsSync(marker)).toBe(false);
  expect(readdirSync(port.dir)).toEqual([]);
});

test("a moved tip rejects stale pushes and deletes; only the current lease permits rewritten history", async () => {
  const { port, target, local } = await fixture();
  expect((await pushCommit(port, target)).code).toBe(0);
  await local("commit", "--allow-empty", "-m", "advance");
  const moved = await local("rev-parse", "HEAD");
  expect((await pushCommit(port, { ...target, sha: moved })).code).toBe(0);
  await local("commit", "--amend", "--allow-empty", "-m", "rewritten");
  const sha = await local("rev-parse", "HEAD");
  for (const lease of ["", target.sha]) {
    expect((await pushCommit(port, { ...target, sha, lease })).code).not.toBe(0);
    expect(readdirSync(port.dir)).toEqual([]);
  }
  expect((await deleteBranch(port, target)).code).not.toBe(0);
  expect((await lsHeads(port, target)).out).toContain(moved);
  expect((await pushCommit(port, { ...target, sha, lease: moved })).code).toBe(0);
  expect((await lsHeads(port, target)).out).toContain(sha);
  expect((await deleteBranch(port, { ...target, sha })).code).toBe(0);
  expect(await lsHeads(port, target)).toMatchObject({ code: 0, out: "" });
  expect(readdirSync(port.dir)).toEqual([]);
});

test("a linked worktree pushes from the common object store; a fresh checkout imports just the review commit", async () => {
  const { port, target, local, dir, git } = await fixture();
  const repoDir = join(dir, "linked");
  await local("worktree", "add", "--detach", repoDir);
  await git("-C", repoDir, "commit", "--allow-empty", "-m", "linked");
  const sha = await git("-C", repoDir, "rev-parse", "HEAD");
  expect((await pushCommit(port, { ...target, repoDir, sha })).code).toBe(0);
  expect(await local("rev-parse", `origin/${target.branch}`)).toBe(sha);
  const review = join(dir, "review");
  await git("init", review);
  expect(await fetchHeads(port, { repoDir: review, url: target.url, refspecs: [sha] })).toMatchObject({ code: 0 });
  expect(await git("-C", review, "cat-file", "-t", sha)).toBe("commit");
  expect(readdirSync(port.dir)).toEqual([]);
});

test("invalid names, non-commits and malformed shallow boundaries fail before publication", async () => {
  const { port, target, local } = await fixture();
  for (const change of [{ branch: "-bad" }, { branch: "a:b" }, { sha: "HEAD" }, { sha: await local("rev-parse", "HEAD^{tree}") }]) {
    expect((await pushCommit(port, { ...target, ...change })).code).not.toBe(0);
  }
  writeFileSync(join(target.repoDir, ".git/shallow"), "not a commit\n");
  expect((await pushCommit(port, target)).code).not.toBe(0);
  expect(readdirSync(port.dir)).toEqual([]);
});

test("the machine helper answers before gh; no credential appears in arguments or the probe result", async () => {
  const dir = mkdtempSync(join(root, "auth-"));
  const global = join(dir, "global");
  const secret = "fixture-password";
  writeFileSync(global, `[credential]\n\thelper = "!echo username=owner; echo password=${secret}; :"\n`);
  const probe: Runner = async (argv, opts) => {
    expect(argv.some((arg) => arg.includes(secret))).toBe(false);
    expect(argv.join(" ")).toContain("credential.https://github.com.helper=!");
    expect(opts?.cwd).toBe(dir);
    expect(opts?.env).toMatchObject({
      GH_TOKEN: "", GITHUB_TOKEN: "", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
      GIT_ALLOW_PROTOCOL: "https:http:ssh:file",
    });
    return run(argv, { ...opts, env: { ...opts?.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0" } });
  };
  const result = await gitAuth(probe, dir);
  expect(JSON.stringify(result).includes(secret)).toBe(false);
  expect(result).toEqual({ ok: true, username: "owner" });
  const failed = await gitAuth(async () => ({ code: 1, out: secret, err: secret }), dir);
  expect(JSON.stringify(failed).includes(secret)).toBe(false);
  expect(failed.ok).toBe(false);
});

test("only authentication errors point to machine sign-in and write access", () => {
  const problem = (err: string) => gitAuthProblem({ code: 128, out: "", err });
  for (const err of ["could not read Username", "Authentication failed", "Invalid username or token", "terminal prompts disabled",
    "Permission denied (publickey)", "HTTP 401", "The requested URL returned error: 403", "Permission to o/r denied to u"]) {
    expect(problem(err)).toMatch(/gh auth login --hostname github.com.*gh auth setup-git.*SSH key.*write access/);
  }
  expect(problem("stale info")).toBeUndefined();
});
