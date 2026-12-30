import { afterEach, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { run, type Ran, type Runner } from "../src/run.ts";
import {
  addWorktree, deleteRemoteBranch, fetchRefs, localGit, lsRemoteHead, readChanges, removeWorktree, restoreFile,
} from "../src/runner/clean-git.ts";
import { RUNNER_PATHS, runStartupCheck } from "../src/runner/fs-safety.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const success = (r: Ran) => {
  expect(r.code, r.err).toBe(0);
  return r.out;
};

const fixture = async () => {
  const base = mkdtempSync(join(tmpdir(), "clean-git-"));
  roots.push(base);
  const repo = join(base, "repo"), wt = join(base, "wt"), global = join(base, "global");
  const marks = join(base, "marks"), runner = join(base, "runner"), dir = join(runner, RUNNER_PATHS.git);
  for (const path of [marks, runner]) mkdirSync(path, { mode: 0o700 });
  const env = { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", HOME: base };
  const host: Runner = (args, opts) => run(args, { ...opts, env: { ...env, ...opts?.env } });
  const port = { run: host, dir };
  const plain = async (cwd: string, ...args: string[]) => {
    const p = Bun.spawn(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid",
      "-c", "protocol.file.allow=always", ...args], {
      cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore",
    });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return success({ code, out, err }).trim();
  };
  const git = (...args: string[]) => plain(repo, ...args);
  const trap = (name: string, body = "cat", path = join(base, name)) => {
    writeFileSync(path, `#!/bin/sh\ntouch '${join(marks, name)}'\n${body}\n`, { mode: 0o700 });
    return path;
  };
  await plain(base, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "a"), "original\n");
  writeFileSync(join(repo, "b"), "second\n");
  writeFileSync(join(repo, ".gitattributes"), "a filter=x diff=x\nb filter=y\n");
  await git("add", ".");
  await git("commit", "-qm", "initial");
  const clean = () => {
    expect(readdirSync(marks)).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  };
  return { base, repo, wt, runner, global, port, marks, trap, plain, git, clean };
};

const age = (file: string) => utimesSync(file, 1_000_000_000, 1_000_000_000);

test("the trap is live: plain status and checkout execute the lane's filters", async () => {
  const { git, repo, trap, marks } = await fixture();
  await git("config", "filter.x.clean", trap("clean"));
  await git("config", "filter.x.smudge", trap("smudge"));
  age(join(repo, "a"));
  await git("status", "--porcelain");
  rmSync(join(repo, "a"));
  await git("checkout", "--", "a");
  expect(readdirSync(marks).sort()).toEqual(["clean", "smudge"]);
});

test("status, restore and worktree operations ignore lane commands even in a populated submodule", async () => {
  const { repo, wt, git, plain, port, trap, base, clean } = await fixture();
  const sub = join(repo, "sub"), hooks = join(base, "hooks");
  await git("submodule", "add", "-q", repo, "sub");
  await git("commit", "-qm", "add submodule");
  mkdirSync(hooks);
  for (const hook of ["post-checkout", "post-index-change", "reference-transaction"]) trap(hook, "exit 0", join(hooks, hook));
  for (const key of ["filter.x.clean", "filter.x.smudge", "filter.y.process", "core.fsmonitor", "diff.external",
    "diff.x.textconv", "diff.x.command"]) await git("config", key, trap(key, "exit 1"));
  await git("config", "core.hooksPath", hooks);
  await plain(sub, "config", "core.fsmonitor", trap("submonitor", "exit 1"));
  await plain(sub, "config", "filter.x.clean", trap("subclean"));
  for (const path of [join(repo, "a"), join(repo, "b"), join(sub, "a")]) age(path);
  const index = readFileSync(join(repo, ".git/index"));
  expect(await readChanges(port, repo, "normal")).toEqual({ ok: true, entries: [] });
  expect(readFileSync(join(repo, ".git/index"))).toEqual(index);
  writeFileSync(join(sub, "a"), "modified\n");
  expect(await readChanges(port, repo, "all")).toEqual({ ok: true, entries: [{ xy: " M", path: "sub" }] });
  success(await restoreFile(port, sub, "a"));
  expect(readFileSync(join(sub, "a"), "utf8")).toBe("original\n");
  expect((await removeWorktree(port, repo, repo, 30_000)).err).toContain("contains submodules");
  success(await addWorktree(port, repo, wt, "HEAD", 30_000));
  expect(readFileSync(join(wt, "a"), "utf8")).toBe("original\n");
  rmSync(join(wt, "a"));
  success(await restoreFile(port, wt, "a"));
  age(join(wt, "a"));
  success(await removeWorktree(port, repo, wt, 30_000));
  expect(existsSync(wt)).toBe(false);
  writeFileSync(join(sub, ".git"), "gitdir: absent\n");
  expect(await readChanges(port, repo, "normal")).toMatchObject({ ok: false });
  clean();
});

test("porcelain preserves unquoted names and staging and refuses a nested directory", async () => {
  const { repo, git, port, clean } = await fixture();
  writeFileSync(join(repo, "a"), "staged");
  await git("add", "a");
  mkdirSync(join(repo, "nested"));
  writeFileSync(join(repo, "nested/ space\n"), "new");
  expect(await readChanges(port, repo, "all")).toEqual({ ok: true, entries: [
    { xy: "M ", path: "a" }, { xy: "??", path: "nested/ space\n" },
  ] });
  expect(await readChanges(port, join(repo, "nested"), "normal")).toMatchObject({ ok: false });
  clean();
});

test("startup reaps a crashed call without disturbing a live Git directory", async () => {
  const { runner, port, clean } = await fixture();
  mkdirSync(port.dir, { mode: 0o700 });
  const child = Bun.spawn([process.execPath, "-e", ""], { env: process.env, stdin: "ignore" });
  expect(await child.exited).toBe(0);
  const live = mkdtempSync(join(port.dir, `call-${process.pid}-`));
  const dead = mkdtempSync(join(port.dir, `call-${child.pid}-`));
  for (const path of [live, dead]) writeFileSync(join(path, "FETCH_HEAD"), "data", { mode: 0o644 });
  expect(runStartupCheck(runner, { stderr: () => {}, exit: () => {} })).toBe(true);
  expect(existsSync(dead)).toBe(false);
  expect(readFileSync(join(live, "FETCH_HEAD"), "utf8")).toBe("data");
  rmSync(live, { recursive: true });
  clean();
});

test("file transfers use default commands, honor leases and never run receive hooks or lane credential commands", async () => {
  const { repo, base, git, plain, trap, port, clean } = await fixture();
  const origin = join(base, "origin.git");
  await git("clone", "-q", "--bare", repo, origin);
  const tip = await plain(origin, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "remote change");
  for (const name of ["one", "two"]) await plain(origin, "branch", name, tip);
  for (const hook of ["pre-receive", "update", "post-receive", "reference-transaction"]) {
    trap(hook, "exit 1", join(origin, "hooks", hook));
  }
  await git("remote", "add", "origin", "../origin.git");
  await git("config", "remote.origin.uploadpack", trap("uploadpack", "exit 1"));
  await git("config", "remote.origin.receivepack", trap("receivepack", "exit 1"));
  await git("config", "credential.helper", `!${trap("helper", "exit 1")}`);
  await git("config", "core.askPass", trap("askpass", "exit 1"));
  await git("config", "protocol.ext.allow", "always");
  const ext = `ext::${trap("ext", "exit 1")}`;
  await git("config", "remote.origin.pushurl", pathToFileURL(origin).href);
  let probed = false;
  /** Exercise the transfer's credential lookup without contacting an HTTP server. */
  const probe: Runner = async (args, opts) => {
    if (args[1] === "fetch") {
      const result = await port.run(["git", "credential", "fill"], {
        ...opts, stdin: "protocol=https\nhost=example.invalid\n\n",
      });
      probed = result.code !== 0;
    }
    return port.run(args, opts);
  };
  expect(success(await lsRemoteHead(port, repo, "one"))).toBe(`${tip}\trefs/heads/one`);
  success(await fetchRefs({ ...port, run: probe }, repo, "origin", ["+refs/heads/*:refs/remotes/origin/*"]));
  expect(probed).toBe(true);
  expect(await git("rev-parse", "origin/one")).toBe(tip);
  expect(await git("cat-file", "-t", tip)).toBe("commit");
  success(await fetchRefs(port, repo, "origin", [tip]));
  expect((await deleteRemoteBranch(port, repo, "origin", "one", await git("rev-parse", "HEAD"))).code).not.toBe(0);
  expect(await git("rev-parse", "origin/one")).toBe(tip);
  success(await deleteRemoteBranch(port, repo, "origin", "one", tip));
  await git("config", "--unset", "remote.origin.pushurl");
  success(await deleteRemoteBranch(port, repo, "origin", "two"));
  expect(await plain(origin, "branch", "--list", "one", "two")).toBe("");
  expect(await git("branch", "-r", "--list", "origin/one", "origin/two")).toBe("");
  await git("config", "remote.origin.url", ext);
  expect((await fetchRefs(port, repo, "origin", [tip])).code).not.toBe(0);
  expect((await lsRemoteHead(port, repo, "main")).code).not.toBe(0);
  expect((await deleteRemoteBranch(port, repo, "origin", "main")).code).not.toBe(0);
  clean();
});

test("local reads never fetch missing objects and private lazy fetch uses default upload-pack", async () => {
  const { repo, base, git, plain, trap, port, clean } = await fixture();
  const origin = join(base, "origin.git");
  await git("clone", "-q", "--bare", "--no-local", repo, origin);
  await plain(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  await git("remote", "add", "origin", origin);
  await git("config", "core.repositoryformatversion", "1");
  await git("config", "extensions.partialclone", "origin");
  await git("config", "remote.origin.promisor", "true");
  await git("config", "remote.origin.uploadpack", trap("lazy", "exit 1"));
  const blob = await git("rev-parse", "HEAD:a");
  rmSync(join(repo, ".git/objects", blob.slice(0, 2), blob.slice(2)));
  rmSync(join(repo, "a"));
  expect((await localGit(port.run)(["git", "cat-file", "-p", blob], { cwd: repo })).code).not.toBe(0);
  success(await restoreFile(port, repo, "a"));
  expect(readFileSync(join(repo, "a"), "utf8")).toBe("original\n");
  clean();
});

for (const scope of ["global", "local"]) {
  test(`${scope} pointer filter: racy status preserves the index and removal keeps a same-size edit`, async () => {
    const { repo, wt, git, plain, port, clean } = await fixture();
    await git("config", `--${scope}`, "filter.x.clean", "sed 's/^original$/pointer/'");
    await git("config", `--${scope}`, "filter.x.smudge", "sed 's/^pointer$/original/'");
    await git("add", "--renormalize", "a");
    await git("commit", "-qm", "store pointer");
    expect(await git("show", "HEAD:a")).toBe("pointer");
    success(await addWorktree(port, repo, wt, "HEAD", 30_000));
    const file = join(wt, "a");
    const index = await plain(wt, "rev-parse", "--path-format=absolute", "--git-path", "index");
    /** An index older than its entries forces Git to compare content even when the cached stat matches. */
    age(index);
    const before = readFileSync(index);
    expect(readFileSync(file, "utf8")).toBe(scope === "global" ? "original\n" : "pointer\n");
    expect(await readChanges(port, wt, "normal")).toEqual({ ok: true, entries: [] });
    expect(readFileSync(index)).toEqual(before);
    writeFileSync(file, scope === "global" ? "replaced\n" : "changed\n");
    utimesSync(file, 1_100_000_000, 1_100_000_000);
    expect(await readChanges(port, wt, "normal")).toEqual({ ok: true, entries: [{ xy: " M", path: "a" }] });
    expect(await removeWorktree(port, repo, wt, 30_000)).toMatchObject({
      code: 1, err: `fatal: '${wt}' contains modified or untracked files, use --force to delete it`,
    });
    expect(readFileSync(file, "utf8")).toBe(scope === "global" ? "replaced\n" : "changed\n");
    clean();
  });
}

test("a failed required smudge removes the incomplete checkout and registration", async () => {
  const { repo, wt, git, port, clean } = await fixture();
  await git("config", "--global", "filter.x.smudge", "exit 1");
  await git("config", "--global", "filter.x.required", "true");
  expect((await addWorktree(port, repo, wt, "HEAD", 30_000)).code).not.toBe(0);
  expect(existsSync(wt)).toBe(false);
  expect(await git("worktree", "list", "--porcelain")).not.toContain(wt);
  clean();
});
