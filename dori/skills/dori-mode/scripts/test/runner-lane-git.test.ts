import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closedWorktreeSweep } from "../src/closed-cleanup.ts";
import type { Lane } from "../src/registry.ts";
import { type Ran, run as realRun, type Runner } from "../src/run.ts";
import {
  branchPresence, capOutput, discoverWorktrees, GIT_OUTPUT_CAP, gitFacts, gitOpArgv, LANE_GIT_REFUSED, LaneGitError, laneGit, laneGitEffect, listWorktrees, worktreeState,
} from "../src/runner/lane-git.ts";
import { SQLITE_FILE, SqliteStore } from "../src/store.ts";
import { depsFor, fakeClock, newWorld } from "./fakes.ts";

const originalLocale = process.env.LC_ALL;
const runnerDir = mkdtempSync(join(tmpdir(), "lane-runner-"));
process.env.LC_ALL = "C";
afterAll(() => {
  rmSync(runnerDir, { recursive: true, force: true });
  if (originalLocale === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = originalLocale;
});

test("leftover-remove deletes a directory holding only omo's files (or nothing) and refuses, deleting nothing, one holding anything else", async () => {
  const base = mkdtempSync(join(tmpdir(), "leftover-"));
  const unused = recording(() => undefined).run;
  const dir = (name: string, files: Record<string, string> = {}): string => {
    const path = join(base, name);
    mkdirSync(path);
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(path, file, ".."), { recursive: true });
      writeFileSync(join(path, file), text);
    }
    return path;
  };
  try {
    const omoOnly = dir("omo-only", { ".omo/omo.jsonc": "{}", ".omo/omo.jsonc.bak.1": "{}" });
    const empty = dir("empty");
    for (const path of [omoOnly, empty]) {
      expect(await laneGit(unused, { key: "k", op: "leftover-remove", root: path, path }, runnerDir)).toEqual({ code: 0, out: "", err: "" });
      expect(existsSync(path)).toBe(false);
    }
    const report = dir("report", { ".omo/omo.jsonc": "{}", "report.md": "work" });
    const checkout = dir("checkout", { ".git": "gitdir: /elsewhere" });
    const omoExtra = dir("omo-extra", { ".omo/notes.md": "x" });
    const linked = dir("linked");
    symlinkSync(omoExtra, join(linked, ".omo"));
    for (const [path, holds] of [[report, "report.md"], [checkout, ".git"], [omoExtra, ".omo/notes.md"], [linked, ".omo"]] as const) {
      const r = await laneGit(unused, { key: "k", op: "leftover-remove", root: path, path }, runnerDir);
      expect(r.code).toBe(1);
      expect(r.err).toBe(`RUNNER_LANE_GIT_REFUSED ${path} is no worktree and holds ${holds}`);
    }
    expect(readFileSync(join(report, "report.md"), "utf8")).toBe("work");
    expect(existsSync(join(report, ".omo/omo.jsonc"))).toBe(true);
    expect(existsSync(join(omoExtra, ".omo/notes.md"))).toBe(true);
    expect((await laneGitEffect(unused, { key: "k", op: "leftover-remove", root: report, path: report }, runnerDir)).detail).toBe(`git leftover-remove ${report} exit 1`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

type Script = (argv: readonly string[]) => Ran | undefined;
const ok = (out = ""): Ran => ({ code: 0, out, err: "" });

const recording = (script: Script): { run: Runner; calls: string[][] } => {
  const calls: string[][] = [];
  return { calls, run: async (argv) => { calls.push([...argv]); return script(argv) ?? { code: 1, out: "", err: `unexpected ${argv.join(" ")}` }; } };
};

const PORCELAIN = [
  "worktree /repo", "HEAD 1111", "branch refs/heads/main", "",
  "worktree /repo/.wt/demo-lane", "HEAD 2222", "branch refs/heads/demo-lane", "",
  "worktree /repo/.wt/demo-lane-2", "HEAD 3333", "branch refs/heads/feature/demo-lane-2", "",
  "worktree /repo/.wt/other", "HEAD 4444", "branch refs/heads/other", "",
  "worktree /repo/.wt/detached", "HEAD 5555", "detached", "",
  "worktree /repo/.wt/demo-lane-3", "HEAD 6666", "detached", "",
].join("\n");

const repo: Script = (argv) => {
  const a = argv.join(" ");
  if (a === "git -C /repo worktree list --porcelain") return ok(PORCELAIN);
  if (a.startsWith("git -C /repo/.wt/demo-lane status")) return ok(" M file.ts\n");
  if (a.startsWith("git -C /repo/.wt/demo-lane rev-list")) return ok("2\n");
  if (a.startsWith("git -C /repo/.wt/demo-lane-2 status")) return ok("");
  if (a.startsWith("git -C /repo/.wt/demo-lane-2 rev-list")) return { code: 128, out: "", err: "fatal: bad HEAD" };
  if (a.startsWith("git -C /repo/.wt/demo-lane-3 status")) return ok("");
  if (a.startsWith("git -C /repo/.wt/demo-lane-3 rev-list")) return ok("0\n");
  if (a === "git -C /repo rev-parse --show-toplevel") return ok("/repo\n");
  if (a === "git -C /repo config --get remote.origin.url") return ok("git@github.com:o/r.git\n");
  if (a === "git -C /repo symbolic-ref --quiet --short HEAD") return ok("main\n");
  if (a === "git -C /repo rev-parse --verify --quiet refs/heads/demo-lane") return ok("2222\n");
  if (a === "git -C /repo rev-parse --verify --quiet refs/heads/gone") return { code: 1, out: "", err: "" };
  if (a.endsWith(" ls-remote --heads git@github.com:o/r.git refs/heads/demo-lane")) return ok("2222\trefs/heads/demo-lane\n");
  if (a.endsWith(" ls-remote --heads git@github.com:o/r.git refs/heads/gone")) return ok("");
  return undefined;
};

test("listWorktrees parses path, HEAD and branch", async () => {
  const { run } = recording(repo);
  const list = await listWorktrees(run, "/repo");
  expect(list?.[1]).toEqual({ path: "/repo/.wt/demo-lane", head: "2222", branch: "demo-lane" });
  expect(list?.[4]).toEqual({ path: "/repo/.wt/detached", head: "5555" });
  expect(await listWorktrees(recording(() => undefined).run, "/nope")).toBeUndefined();
});

test("discoverWorktrees finds the key's worktrees by branch or directory (a detached one by directory), never the root or others", async () => {
  const { run } = recording(repo);
  const found = await discoverWorktrees(run, "demo-lane", ["/repo", "/repo", "/unreadable"]);
  expect(found.map((w) => w.path)).toEqual(["/repo/.wt/demo-lane", "/repo/.wt/demo-lane-2", "/repo/.wt/demo-lane-3"]);
});

test("gitFacts: dirty/ahead per worktree, an unreadable one carries error, a missing one exists:false", async () => {
  const { run } = recording(repo);
  const facts = await gitFacts(run, { runnerDir, key: "demo-lane", cwd: "/repo", branches: ["demo-lane", "gone"], exists: (p) => p !== "/repo/.wt/demo-lane-missing" });
  expect(facts).toEqual({
    toplevel: "/repo", origin: "git@github.com:o/r.git", branch: "main",
    worktrees: [
      { path: "/repo/.wt/demo-lane", branch: "demo-lane", head: "2222", exists: true, dirty: true, ahead: 2 },
      { path: "/repo/.wt/demo-lane-2", branch: "feature/demo-lane-2", head: "3333", exists: true, error: "fatal: bad HEAD" },
      { path: "/repo/.wt/demo-lane-3", head: "6666", exists: true, dirty: false, ahead: 0 },
    ],
    branches: { "demo-lane": { local: true, remote: true }, gone: { local: false, remote: false } },
  });
  const gone = await gitFacts(run, { runnerDir, key: "demo-lane", roots: ["/repo"], exists: () => false });
  expect(gone.worktrees.every((w) => !w.exists && w.dirty === undefined)).toBe(true);
  expect(gone.toplevel).toBeUndefined();
});

test("branchPresence reads an option-like name as absent without running git", async () => {
  const { run, calls } = recording(repo);
  expect(await branchPresence(run, "/repo", ["--all"], runnerDir)).toEqual({ "--all": { local: false, remote: false } });
  expect(calls).toEqual([]);
});

test("gitOpArgv builds each op and refuses missing or option-like fields", () => {
  expect(gitOpArgv({ key: "k", op: "worktree-remove", root: "/repo", path: "/repo/.wt/k" })).toEqual(["git", "-C", "/repo", "worktree", "remove", "/repo/.wt/k"]);
  expect(gitOpArgv({ key: "k", op: "worktree-prune", root: "/repo" })).toEqual(["git", "-C", "/repo", "worktree", "prune"]);
  expect(gitOpArgv({ key: "k", op: "branch-delete", root: "/repo", branch: "k" })).toEqual(["git", "-C", "/repo", "branch", "-D", "k"]);
  expect(gitOpArgv({ key: "k", op: "remote-branch-delete", root: "/repo", branch: "k", remote: "origin" })).toEqual(["git", "-C", "/repo", "config", "--get", "remote.origin.url"]);
  expect(() => gitOpArgv({ key: "k", op: "worktree-remove", root: "/repo" })).toThrow(LaneGitError);
  expect(() => gitOpArgv({ key: "k", op: "branch-delete", root: "/repo", branch: "--force" })).toThrow("looks like an option");
  expect(() => gitOpArgv({ key: "k", op: "remote-branch-delete", root: "/repo", branch: "k" })).toThrow("needs remote");
  expect(() => gitOpArgv({ key: "k", op: "branch-delete", root: "/repo", branch: "a..b" })).toThrow("not a plain name");
});

test("branch deletes with a sha compare and delete like branch-cleanup.ts; without one they stay unconditional", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  expect(gitOpArgv({ key: "k", op: "branch-delete", root: "/repo", branch: "k-fix", sha }))
    .toEqual(["git", "-C", "/repo", "update-ref", "-d", "refs/heads/k-fix", sha]);
  const push = async (at?: string) => {
    const calls: string[][] = [];
    const run: Runner = async (argv, opts) => {
      if (argv.includes("init")) return realRun(argv, opts);
      if (argv.includes("config")) return ok("/origin");
      if (argv.includes("--git-common-dir")) return ok(runnerDir);
      if (argv.includes("push")) calls.push(argv.slice(argv.indexOf("push")));
      return ok();
    };
    await laneGit(run, { key: "k", op: "remote-branch-delete", root: "/repo", branch: "k-fix", remote: "origin", sha: at }, runnerDir);
    return calls;
  };
  expect(await push(sha)).toEqual([["push", `--force-with-lease=refs/heads/k-fix:${sha}`, "/origin", ":refs/heads/k-fix"]]);
  expect(gitOpArgv({ key: "k", op: "branch-delete", root: "/repo", branch: "k-fix" })).toEqual(["git", "-C", "/repo", "branch", "-D", "k-fix"]);
  expect(await push()).toEqual([["push", "/origin", ":refs/heads/k-fix"]]);
  // A short, option-like or non-hex sha is refused before git runs.
  for (const bad of ["0123abc", `--${sha}`, "z".repeat(40)]) {
    expect(() => gitOpArgv({ key: "k", op: "branch-delete", root: "/repo", branch: "k-fix", sha: bad })).toThrow("not a full commit id");
  }
  // A branch that moved off the sha: git refuses the compare-and-delete, which comes back as data for the read-back.
  const { run, calls } = recording((argv) => argv.includes("worktree")
    ? ok("worktree /repo\nHEAD 1111\nbranch refs/heads/main\n")
    : { code: 1, out: "", err: `error: cannot lock ref 'refs/heads/k-fix': is at 89ab but expected ${sha}` });
  const moved = await laneGit(run, { key: "k", op: "branch-delete", root: "/repo", branch: "k-fix", sha }, runnerDir);
  expect(moved.code).toBe(1);
  expect(moved.err).toContain("expected");
  expect(calls).toEqual([["git", "-C", "/repo", "worktree", "list", "--porcelain"], ["git", "-C", "/repo", "update-ref", "-d", "refs/heads/k-fix", sha]]);
});

test("branchPresence reports a failed git read as unknown (omitted), never as absent; only rev-parse's silent exit 1 is absent", async () => {
  const denied: Ran = { code: 128, out: "", err: "fatal: permission denied" };
  const { run } = recording((argv) => {
    const a = argv.join(" ");
    if (argv.includes("config")) return ok("/origin");
    if (a.endsWith("refs/heads/gone") && a.includes("rev-parse")) return { code: 1, out: "", err: "" };
    if (a.endsWith("refs/heads/gone")) return ok("");
    if (a.includes("rev-parse") && a.endsWith("refs/heads/local-err")) return denied;
    if (a.includes("rev-parse")) return ok("2222\n");
    if (a.includes("ls-remote") && a.endsWith("refs/heads/remote-err")) return denied;
    if (a.includes("ls-remote") && a.endsWith("refs/heads/remote-timeout")) return { code: 124, out: "", err: "timed out", timedOut: true };
    return ok("2222\trefs/heads/x\n");
  });
  expect(await branchPresence(run, "/repo", ["gone", "local-err", "remote-err", "remote-timeout", "here"], runnerDir)).toEqual({
    gone: { local: false, remote: false },
    here: { local: true, remote: true },
  });
});

const realGit = async (...args: string[]): Promise<string> => {
  const r = await realRun(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out.trim();
};

const withLaneClone = async (fn: (fixture: { dir: string; root: string; path: string; origin: string }) => Promise<void>) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "lane-git-clone-"));
  try {
    const root = join(dir, "worktrees");
    const origin = join(dir, "origin");
    const path = join(root, "app-k");
    await realGit("init", "-q", "-b", "main", origin);
    writeFileSync(join(origin, "a"), "pushed");
    await realGit("-C", origin, "add", "a");
    await realGit("-C", origin, "commit", "-qm", "initial");
    mkdirSync(root);
    await realGit("clone", "-q", origin, path);
    await fn({ dir, root, path, origin });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const removeOwn = (path: string) => ({ key: "k", op: "worktree-remove" as const, root: path, path });

test("the closed sweep removes a clean standalone lane clone and emits only WORKTREE_CLEANED", async () => {
  await withLaneClone(async ({ dir, root, path, origin }) => {
    // Containment, not an exact tip or an upstream, is enough.
    await realGit("-C", origin, "commit", "-qm", "remote advance", "--allow-empty");
    await realGit("-C", path, "fetch", "-q");
    await realGit("-C", path, "checkout", "-q", "--detach", "HEAD");
    new SqliteStore(join(dir, SQLITE_FILE), { create: true }).close();
    const now = new Date().toISOString();
    const lane: Lane = { key: "k", title: "clone", thread: "none", pane: "w:p1", brief: "/b.md", done: "", openedAt: now, closedAt: now, cwd: path };
    const base = depsFor(newWorld(), fakeClock(Date.parse(now)), dir, { leadCwd: origin, worktreeRoot: root });
    const removals: Ran[] = [];
    const deps = {
      ...base, runnerWorktreeRoot: () => root,
      ops: {
        ...base.ops,
        exists: async (_machine, paths) => paths.map(existsSync),
        inspect: async (lane, input) => ({
          status: "missing",
          cwd: path,
          cwdExists: existsSync(path),
          git: await gitFacts(realRun, { runnerDir, key: lane.key, cwd: input.cwd }),
        }),
        git: async (_lane, body) => {
          expect(body).toEqual({ op: "worktree-remove", root: path, path });
          const { result } = await laneGitEffect(realRun, { key: lane.key, ...body }, runnerDir, root);
          removals.push(result);
          return result;
        },
      } satisfies typeof base.ops,
    };
    expect(await closedWorktreeSweep(deps, lane)).toEqual([`WORKTREE_CLEANED k ${path}`]);
    expect(removals).toEqual([{ code: 0, out: "", err: "" }]);
    expect(existsSync(path)).toBe(false);
    expect(await closedWorktreeSweep(deps, lane)).toEqual([]);
  });
}, 30_000);

for (const [why, prepare] of [
  ["dirty", async (path: string) => { writeFileSync(join(path, "a"), "local changes"); }],
  ["untracked", async (path: string) => {
    await realGit("-C", path, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(path, "new"), "local work");
  }],
  ["unpushed", async (path: string) => { await realGit("-C", path, "commit", "-qm", "local only", "--allow-empty"); }],
  ["linked worktree registered", async (path: string, dir: string) => {
    await realGit("-C", path, "worktree", "add", "-q", "--detach", join(dir, "linked"));
  }],
] as const) {
  test(`worktree-remove keeps a lane clone with ${why} state`, async () => {
    await withLaneClone(async ({ dir, root, path }) => {
      await prepare(path, dir);
      const result = await laneGit(realRun, removeOwn(path), runnerDir, root);
      expect(result.code).toBe(1);
      expect(result.err).toStartWith(LANE_GIT_REFUSED);
      expect(existsSync(join(path, ".git"))).toBe(true);
    });
  }, 30_000);
}

test("worktree-remove keeps a clone outside or equal to the worktree root, through a symlink, or with no configured root", async () => {
  await withLaneClone(async ({ dir, root, path, origin }) => {
    const outside = join(dir, "worktrees-sibling");
    await realGit("clone", "-q", origin, outside);
    const link = join(root, "link");
    symlinkSync(path, link, "dir");
    const escape = join(root, "escape");
    symlinkSync(dir, escape, "dir");
    for (const [target, allowed] of [[outside, root], [path, path], [link, root], [join(escape, "worktrees-sibling"), root]] as const) {
      const result = await laneGit(realRun, removeOwn(target), runnerDir, allowed);
      expect(result.code).toBe(1);
      expect(result.err).toStartWith(LANE_GIT_REFUSED);
      expect(existsSync(join(target, ".git"))).toBe(true);
    }
    const noRoot = await laneGit(realRun, removeOwn(path), runnerDir);
    expect(noRoot.code).not.toBe(0);
    expect(noRoot.err).toContain("main working tree");
    expect(existsSync(join(path, ".git"))).toBe(true);
  });
}, 30_000);

/** A bare origin holding main and feat-x, and a seed clone that pushed them; `holder` makes `repo` (a checkout with feat-x checked out somewhere). */
const heldBranch = async (holder: (dir: string, origin: string, repo: string) => Promise<string>) => {
  const dir = mkdtempSync(join(tmpdir(), "lane-git-held-"));
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  await realGit("init", "-q", "--bare", "-b", "main", origin);
  await realGit("clone", "-q", origin, seed);
  writeFileSync(join(seed, "a"), "a");
  await realGit("-C", seed, "add", "a");
  await realGit("-C", seed, "commit", "-q", "-m", "a");
  await realGit("-C", seed, "push", "-q", "origin", "HEAD:main", "HEAD:feat-x");
  const sha = await realGit("-C", seed, "rev-parse", "HEAD");
  const repo = join(dir, "repo");
  const at = await holder(dir, origin, repo);
  return { dir, repo, sha, at };
};

for (const [name, holder] of [
  ["the main checkout", async (_dir: string, origin: string, repo: string) => { await realGit("clone", "-q", "-b", "feat-x", origin, repo); return repo; }],
  ["an unrelated worktree", async (dir: string, origin: string, repo: string) => {
    await realGit("clone", "-q", origin, repo);
    await realGit("-C", repo, "branch", "-q", "feat-x", "origin/feat-x");
    const other = join(dir, "unrelated");
    await realGit("-C", repo, "worktree", "add", "-q", other, "feat-x");
    return other;
  }],
] as const) {
  test(`a branch checked out in ${name} is never deleted, locally or on the remote, even at the expected sha`, async () => {
    const { dir, repo, sha, at } = await heldBranch(holder);
    try {
      const local = await laneGit(realRun, { key: "k", op: "branch-delete", root: repo, branch: "feat-x", sha }, runnerDir);
      expect(local.code).not.toBe(0);
      expect(local.err).toContain(`RUNNER_LANE_GIT_REFUSED branch feat-x is checked out in ${at}`);
      const remote = await laneGit(realRun, { key: "k", op: "remote-branch-delete", root: repo, branch: "feat-x", remote: "origin", sha }, runnerDir);
      expect(remote.code).not.toBe(0);
      expect(remote.err).toContain("RUNNER_LANE_GIT_REFUSED");
      expect(await realGit("-C", repo, "rev-parse", "--verify", "refs/heads/feat-x")).toBe(sha);
      expect(await realGit("-C", repo, "ls-remote", "origin", "refs/heads/feat-x")).toStartWith(sha);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
}

test("omo's config migration and its backups alone leave a worktree clean and removable; any other change keeps it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-git-omo-"));
  try {
    const repo = join(dir, "repo");
    const config = '{\n  // lane memory\n  "memory": { "agent": "dori-mode" },\n}\n';
    const migrated = '{\n  "memory": { "agent": "dori-mode" },\n  "_migrations": ["2026-08-reasoning-unification"]\n}\n';
    await realGit("init", "-q", "-b", "main", repo);
    mkdirSync(join(repo, ".omo"));
    writeFileSync(join(repo, ".omo/omo.jsonc"), config);
    writeFileSync(join(repo, "a"), "a");
    await realGit("-C", repo, "add", "-A");
    await realGit("-C", repo, "commit", "-q", "-m", "a");
    /** A lane worktree after omo migrated its config, with `change` applied on top. */
    const worktree = async (name: string, change: (wt: string) => Promise<void> | void = () => {}) => {
      const wt = join(dir, name);
      await realGit("-C", repo, "worktree", "add", "-q", "-b", name, wt);
      writeFileSync(join(wt, ".omo/omo.jsonc"), migrated);
      writeFileSync(join(wt, ".omo/omo.jsonc.bak.2026-11-11T21-13-59-633Z"), config);
      await change(wt);
      return wt;
    };
    const dirty = async (wt: string) => (await worktreeState(realRun, { path: wt }, existsSync, runnerDir)).dirty;
    const remove = (wt: string) => laneGit(realRun, { key: "k", op: "worktree-remove", root: repo, path: wt }, runnerDir, dir);

    const noise = await worktree("noise");
    expect(await dirty(noise)).toBe(false);
    expect((await remove(noise)).code).toBe(0);
    expect(existsSync(noise)).toBe(false);

    const kept: Record<string, (wt: string) => Promise<void> | void> = {
      "another file": (wt) => writeFileSync(join(wt, "a"), "work"),
      "another config key": (wt) => writeFileSync(join(wt, ".omo/omo.jsonc"), migrated.replace('"dori-mode"', '"other"')),
      "a staged config": async (wt) => { await realGit("-C", wt, "add", ".omo/omo.jsonc"); },
      "an unparseable config": (wt) => writeFileSync(join(wt, ".omo/omo.jsonc"), "{ nope"),
    };
    for (const [i, [why, change]] of Object.entries(kept).entries()) {
      const wt = await worktree(`kept-${i}`, change);
      expect({ why, dirty: await dirty(wt) }).toEqual({ why, dirty: true });
      expect({ why, code: (await remove(wt)).code }).not.toEqual({ why, code: 0 });
      expect({ why, backup: existsSync(join(wt, ".omo/omo.jsonc.bak.2026-11-11T21-13-59-633Z")) }).toEqual({ why, backup: true });
      expect({ why, restored: readFileSync(join(wt, ".omo/omo.jsonc"), "utf8") === config }).toEqual({ why, restored: false });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("worktree-add names the repo's omo memory in every new worktree, excluded from git, unless the repo tracks its own config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-git-memory-"));
  try {
    /** A repo with origin `origin` (none when undefined) and `files` committed on main. */
    const repo = async (name: string, origin: string | undefined, files: Record<string, string>) => {
      const path = join(dir, name);
      await realGit("init", "-q", "-b", "main", path);
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(join(path, file, ".."), { recursive: true });
        writeFileSync(join(path, file), text);
      }
      await realGit("-C", path, "add", "-A");
      await realGit("-C", path, "commit", "-q", "-m", "init");
      if (origin) await realGit("-C", path, "remote", "add", "origin", origin);
      return path;
    };
    const add = (root: string, name: string) => laneGit(realRun, { key: name, op: "worktree-add", root, path: join(dir, name), ref: "main" }, runnerDir);
    const config = (wt: string) => readFileSync(join(wt, ".omo/omo.jsonc"), "utf8");

    const plain = await repo("plain", "git@github.com:Acme/Web-App.git", { a: "a" });
    const named = [await add(plain, "plain-k1"), await add(plain, "plain-k2")];
    for (const [i, r] of named.entries()) {
      const wt = join(dir, `plain-k${i + 1}`);
      expect(r.code).toBe(0);
      expect(r.out).toContain(`OMO_MEMORY_NAME acme-web-app ${wt}`);
      expect(Bun.JSONC.parse(config(wt))).toEqual({ memory: { agent: "acme-web-app" } });
      expect(await realGit("-C", wt, "status", "--porcelain", "--untracked-files=all")).toBe("");
    }
    const exclude = readFileSync(join(plain, ".git/info/exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l.startsWith("/.omo/"))).toEqual(["/.omo/omo.jsonc", "/.omo/omo.jsonc.bak.*"]);
    // omo migrates the config and backs it up at its first start: still clean, still removable.
    const migrated = join(dir, "plain-k1");
    writeFileSync(join(migrated, ".omo/omo.jsonc.bak.2026-12-08T00-00-00-000Z"), config(migrated));
    writeFileSync(join(migrated, ".omo/omo.jsonc"), '{"memory":{"agent":"acme-web-app"},"_migrations":["m1"]}\n');
    expect((await worktreeState(realRun, { path: migrated }, existsSync, runnerDir)).dirty).toBe(false);
    expect((await laneGit(realRun, { key: "k", op: "worktree-remove", root: plain, path: migrated }, runnerDir, dir)).code).toBe(0);
    expect(existsSync(migrated)).toBe(false);

    const ownConfig = '{ "memory": { "agent": "web" } }\n';
    const tracking = await repo("tracking", "https://github.com/acme/web.git", { ".omo/omo.jsonc": ownConfig });
    const kept = await add(tracking, "tracking-k");
    expect(kept.code).toBe(0);
    expect(kept.out).not.toContain("OMO_MEMORY_NAME");
    expect(config(join(dir, "tracking-k"))).toBe(ownConfig);
    expect(readFileSync(join(tracking, ".git/info/exclude"), "utf8")).not.toContain(".omo");

    const reincluding = await repo("reincluding", "https://github.com/acme/api.git", { ".gitignore": ".omo/*\n!.omo/omo.jsonc\n" });
    const skipped = await add(reincluding, "reincluding-k");
    expect(skipped.code).toBe(0);
    expect(skipped.err).toContain("OMO_MEMORY_NAME_FAILED");
    expect(existsSync(join(dir, "reincluding-k", ".omo/omo.jsonc"))).toBe(false);
    expect(await realGit("-C", join(dir, "reincluding-k"), "status", "--porcelain", "--untracked-files=all")).toBe("");

    const local = await repo("local", undefined, { a: "a" });
    const bare = await add(local, "local-k");
    expect(bare.code).toBe(0);
    expect(existsSync(join(dir, "local-k", ".omo"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("worktreeState refreshes origin before counting unpushed commits, so a merged and deleted remote branch is not ahead", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "lane-git-stale-"));
  try {
    const origin = join(dir, "origin.git");
    const a = join(dir, "a");
    const b = join(dir, "b");
    const c = join(dir, "c");
    const noOrigin = join(dir, "none");
    await realGit("init", "-q", "--bare", "-b", "main", origin);
    await realGit("clone", "-q", origin, a);
    writeFileSync(join(a, "a"), "a");
    await realGit("-C", a, "add", "a");
    await realGit("-C", a, "commit", "-qm", "a");
    await realGit("-C", a, "push", "-q", "origin", "HEAD:main");
    // The lane clone pushes its branch, then the branch is merged into main and deleted remotely.
    await realGit("clone", "-q", origin, b);
    await realGit("-C", b, "checkout", "-q", "-b", "lane");
    await realGit("-C", b, "commit", "-qm", "lane work", "--allow-empty");
    await realGit("-C", b, "push", "-q", "origin", "lane");
    await realGit("-C", a, "fetch", "-q");
    await realGit("-C", a, "merge", "-q", "--no-ff", "-m", "merge lane", "origin/lane");
    await realGit("-C", a, "push", "-q", "origin", "HEAD:main", ":lane");
    // B's refs are stale: it never saw the merge, and its remote-tracking ref of the branch is gone.
    await realGit("-C", b, "update-ref", "-d", "refs/remotes/origin/lane");
    expect(await realGit("-C", b, "rev-list", "--count", "HEAD", "--not", "--remotes")).toBe("1");
    expect((await worktreeState(realRun, { path: b }, existsSync, runnerDir)).ahead).toBe(0);

    // A genuinely unpushed commit stays counted after the refresh.
    await realGit("clone", "-q", origin, c);
    await realGit("-C", c, "commit", "-qm", "local only", "--allow-empty");
    expect((await worktreeState(realRun, { path: c }, existsSync, runnerDir)).ahead).toBe(1);

    // No origin: the first count stands and nothing fails.
    await realGit("init", "-q", "-b", "main", noOrigin);
    await realGit("-C", noOrigin, "commit", "-qm", "first", "--allow-empty");
    expect(await worktreeState(realRun, { path: noOrigin }, existsSync, runnerDir)).toMatchObject({ dirty: false, ahead: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("a branch delete refuses when the worktree list cannot be read, without running the delete", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const { run, calls } = recording((argv) => argv.includes("worktree") ? { code: 128, out: "", err: "fatal: permission denied" } : ok());
  for (const op of ["branch-delete", "remote-branch-delete"] as const) {
    const r = await laneGit(run, { key: "k", op, root: "/repo", branch: "k-fix", remote: "origin", sha }, runnerDir);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("RUNNER_LANE_GIT_REFUSED cannot read the worktree list of /repo");
  }
  expect(calls.every((c) => c.includes("worktree"))).toBe(true);
});

test("laneGit returns a git refusal as data with output capped at 4 KiB", async () => {
  const big = "x".repeat(GIT_OUTPUT_CAP * 2);
  const { run, calls } = recording(() => ({ code: 128, out: big, err: `fatal: contains modified files ${big}` }));
  const r = await laneGit(run, { key: "k", op: "worktree-remove", root: "/repo", path: "/repo/.wt/k" }, runnerDir);
  expect(r.code).toBe(128);
  expect(Buffer.byteLength(r.out)).toBe(GIT_OUTPUT_CAP);
  expect(Buffer.byteLength(r.err)).toBeLessThanOrEqual(GIT_OUTPUT_CAP);
  expect(r.err.startsWith("fatal: contains modified files")).toBe(true);
  expect(calls).toEqual([["git", "-C", "/repo/.wt/k", "diff", "--cached", "--name-only"], ["git", "-C", "/repo", "worktree", "remove", "/repo/.wt/k"]]);
  const effect = await laneGitEffect(recording(() => ok("")).run, { key: "k", op: "branch-delete", root: "/repo", branch: "k" }, runnerDir);
  expect(effect).toEqual({ detail: "git branch-delete k exit 0", result: { code: 0, out: "", err: "" } });
});

test("capOutput never cuts inside a multi-byte character", () => {
  const s = "é".repeat(GIT_OUTPUT_CAP);
  const cut = capOutput(s);
  expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(GIT_OUTPUT_CAP);
  expect(cut).toBe("é".repeat(GIT_OUTPUT_CAP / 2));
  expect(capOutput("short")).toBe("short");
});

test("fetch-branch and worktree-add build their argv, refuse option-shaped fields and cap output at 4 KiB", async () => {
  const fetch = { key: "k", op: "fetch-branch" as const, root: "/repo", remote: "origin", branch: "feat/x" };
  const add = { key: "k", op: "worktree-add" as const, root: "/repo", path: "/wt/app/k", ref: "refs/remotes/origin/feat/x" };
  const big = "x".repeat(GIT_OUTPUT_CAP * 2);
  const calls: string[][] = [];
  const run: Runner = async (argv, opts) => {
    if (argv.includes("init")) return realRun(argv, opts);
    if (argv.includes("--git-common-dir")) return ok(runnerDir);
    if (argv.includes("config")) return ok("/origin");
    if (argv.includes("fetch") && opts?.cwd) return ok();
    if (argv.includes("fetch")) expect(opts?.env?.GIT_ALLOW_PROTOCOL).toBe("file");
    calls.push([...argv]);
    return { code: 128, out: big, err: big };
  };
  const fetched = await laneGit(run, fetch, runnerDir);
  const added = await laneGit(run, add, runnerDir);
  expect(calls).toEqual([
    ["git", "-C", "/repo", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance",
      expect.stringContaining(join(runnerDir, "git", "transfer-")), "+refs/heads/feat/x:refs/remotes/origin/feat/x"],
    ["git", "-C", "/repo", "worktree", "add", "--detach", "/wt/app/k", "refs/remotes/origin/feat/x"],
  ]);
  for (const r of [fetched, added]) {
    expect(r.code).toBe(128);
    expect(Buffer.byteLength(r.out)).toBeLessThanOrEqual(GIT_OUTPUT_CAP);
    expect(Buffer.byteLength(r.err)).toBeLessThanOrEqual(GIT_OUTPUT_CAP);
  }
  expect(() => gitOpArgv({ ...fetch, branch: "--upload-pack=x" })).toThrow("RUNNER_LANE_GIT_INVALID");
  expect(() => gitOpArgv({ ...fetch, remote: "--upload-pack=x" })).toThrow("looks like an option");
  expect(() => gitOpArgv({ ...fetch, remote: undefined })).toThrow("needs remote");
  expect(() => gitOpArgv({ ...add, path: "-f" })).toThrow("looks like an option");
  expect(() => gitOpArgv({ ...add, ref: "--orphan" })).toThrow("looks like an option");
  expect(() => gitOpArgv({ ...add, ref: undefined })).toThrow("needs ref");
});
