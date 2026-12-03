import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { channelOf } from "../commands/updates.ts";
import { checkoutHead, checkoutVersion, inCompiledBinary } from "./version.ts";

const dir = mkdtempSync(join(tmpdir(), "toodo-version-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]): string => {
  const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr.toString()}`);
  return done.stdout.toString().trim();
};

const clone = join(dir, "clone");
git(dir, "init", "-q", "-b", "main", clone);
git(clone, "commit", "-q", "--allow-empty", "-m", "first");
const first = git(clone, "rev-parse", "HEAD");
git(clone, "checkout", "-q", "-b", "dev");
git(clone, "commit", "-q", "--allow-empty", "-m", "second");
const second = git(clone, "rev-parse", "HEAD");

describe("compiled binary", () => {
  test("a module of Bun's embedded file system on Linux, macOS, and Windows is in a binary; a checkout's is not", () => {
    expect(inCompiledBinary("file:///$bunfs/root/toodo")).toBe(true);
    expect(inCompiledBinary("file:///B:/%7EBUN/root/toodo.exe")).toBe(true);
    expect(inCompiledBinary("file:///B:/~BUN/root/toodo.exe")).toBe(true);
    expect(inCompiledBinary("file:///home/me/toodo/host/src/main.ts")).toBe(false);
    expect(inCompiledBinary("file:///C:/Users/me/toodo/host/src/main.ts")).toBe(false);
  });
});

describe("checkout version", () => {
  test("a clone's branch and commit are read from its loose refs, then from packed-refs", () => {
    expect(checkoutHead(clone)).toEqual({ branch: "dev", commit: second });
    git(clone, "pack-refs", "--all");
    expect(checkoutHead(clone)).toEqual({ branch: "dev", commit: second });
  });

  test("a worktree's HEAD is its own and a detached HEAD names no branch", () => {
    const tree = join(dir, "tree");
    git(clone, "worktree", "add", "-q", tree, "main");
    expect(checkoutHead(tree)).toEqual({ branch: "main", commit: first });
    git(tree, "checkout", "-q", "--detach", second);
    expect(checkoutHead(tree)).toEqual({ branch: undefined, commit: second });
  });

  test("a directory that is no checkout has no head", () => {
    expect(checkoutHead(join(dir, "missing"))).toBeUndefined();
  });

  test("main keeps the package version; any other branch is the dev channel with its commit", () => {
    const commit = "2dc7be10a76c9362a8955e3c084bda5a48be45e2";
    expect(checkoutVersion("2.0.0", { branch: "main", commit })).toBe("2.0.0");
    expect(checkoutVersion("2.0.0", undefined)).toBe("2.0.0");
    const dev = checkoutVersion("2.0.0", { branch: "dev", commit });
    expect(dev).toBe("2.0.1-dev+2dc7be1");
    expect(channelOf(dev)).toBe("dev");
    expect(checkoutVersion("2.0.9", { branch: undefined, commit })).toBe("2.0.10-dev+2dc7be1");
  });
});
