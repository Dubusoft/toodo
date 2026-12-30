import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closedWorktreeSweep } from "../src/closed-cleanup.ts";
import type { Lane } from "../src/registry.ts";
import { type Ran, run as realRun, type Runner } from "../src/run.ts";
import {
  branchPresence, capOutput, discoverWorktrees, GIT_OUTPUT_CAP, gitFacts, LANE_GIT_REFUSED, LaneGitError, laneGit, laneGitEffect, listWorktrees, worktreeState,
} from "../src/runner/lane-git.ts";
import type { GitPort } from "../src/runner/clean-git.ts";
import { SQLITE_FILE, SqliteStore } from "../src/store.ts";
import { depsFor, fakeClock, newWorld } from "./fakes.ts";

const originalLocale = process.env.LC_ALL;
process.env.LC_ALL = "C";
afterAll(() => {
  if (originalLocale === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = originalLocale;
});

test("leftover-remove deletes a directory holding only omo's files (or nothing) and refuses, deleting nothing, one holding anything else", async () => {
  const base = mkdtempSync(join(tmpdir(), "leftover-"));
  const unused = portIn(base, recording(() => undefined).run);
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
      expect(await laneGit(unused, { key: "k", op: "leftover-remove", root: path, path })).toEqual({ code: 0, out: "", err: "" });
      expect(existsSync(path)).toBe(false);
    }
    const report = dir("report", { ".omo/omo.jsonc": "{}", "report.md": "work" });
    const checkout = dir("checkout", { ".git": "gitdir: /elsewhere" });
    const omoExtra = dir("omo-extra", { ".omo/notes.md": "x" });
    const linked = dir("linked");
    symlinkSync(omoExtra, join(linked, ".omo"));
    for (const [path, holds] of [[report, "report.md"], [checkout, ".git"], [omoExtra, ".omo/notes.md"], [linked, ".omo"]] as const) {
      const r = await laneGit(unused, { key: "k", op: "leftover-remove", root: path, path });
      expect(r.code).toBe(1);
      expect(r.err).toBe(`RUNNER_LANE_GIT_REFUSED ${path} is no worktree and holds ${holds}`);
    }
    expect(readFileSync(join(report, "report.md"), "utf8")).toBe("work");
    expect(existsSync(join(report, ".omo/omo.jsonc"))).toBe(true);
    expect(existsSync(join(omoExtra, ".omo/notes.md"))).toBe(true);
    expect((await laneGitEffect(unused, { key: "k", op: "leftover-remove", root: report, path: report })).detail).toBe(`git leftover-remove ${report} exit 1`);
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

/** A port on `run` whose private git directories live in the test's own `dir`. */
const portIn = (dir: string, run: Runner = realRun): GitPort => ({ run, dir: join(dir, "runner-git") });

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
  const { dir, repo, sha } = await heldBranch(cloneOnMain);
  try {
    const wt = (name: string) => join(realpathSync(dir), name);
    const add = (name: string, ...ref: string[]) => realGit("-C", repo, "worktree", "add", "-q", wt(name), ...ref);
    await add("demo-lane", "-b", "demo-lane");
    await realGit("-C", wt("demo-lane"), "push", "-q", "origin", "demo-lane");
    for (const n of ["one", "two"]) await realGit("-C", wt("demo-lane"), "commit", "-qm", n, "--allow-empty");
    writeFileSync(join(wt("demo-lane"), "a"), "work");
    await add("demo-lane-2", "-b", "feature/demo-lane-2");
    await add("demo-lane-3", "--detach");
    const head = await realGit("-C", wt("demo-lane"), "rev-parse", "HEAD");
    // The branch names a commit the repository does not have.
    const lost = "3".repeat(40);
    writeFileSync(join(repo, ".git/refs/heads/feature/demo-lane-2"), `${lost}\n`);
    const facts = await gitFacts(portIn(dir), { key: "demo-lane", cwd: repo, branches: ["demo-lane", "gone"] });
    expect(facts).toEqual({
      toplevel: realpathSync(repo), origin: join(dir, "origin.git"), branch: "main",
      worktrees: [
        { path: wt("demo-lane"), branch: "demo-lane", head, exists: true, dirty: true, ahead: 2 },
        { path: wt("demo-lane-2"), branch: "feature/demo-lane-2", head: lost, exists: true, error: expect.stringContaining("fatal: bad object") },
        { path: wt("demo-lane-3"), head: sha, exists: true, dirty: false, ahead: 0 },
      ],
      branches: { "demo-lane": { local: true, remote: true }, gone: { local: false, remote: false } },
    });
    const gone = await gitFacts(portIn(dir), { key: "demo-lane", roots: [repo], exists: () => false });
    expect(gone.worktrees).toHaveLength(3);
    expect(gone.worktrees.every((w) => !w.exists && w.dirty === undefined)).toBe(true);
    expect(gone.toplevel).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("branchPresence reads an option-like name as absent without running git", async () => {
  const { run, calls } = recording(repo);
  expect(await branchPresence(portIn("/unused", run), "/repo", ["--all"])).toEqual({ "--all": { local: false, remote: false } });
  expect(calls).toEqual([]);
});

test("laneGit runs each local op in the repository and refuses missing or option-like fields before any git runs", async () => {
  const { run, calls } = recording(() => ok());
  const git = (body: Omit<Parameters<typeof laneGit>[1], "key" | "root">) => laneGit(portIn("/unused", run), { key: "k", root: "/repo", ...body });
  const list = ["git", "-C", "/repo", "worktree", "list", "--porcelain"];
  await git({ op: "worktree-prune" });
  expect(calls.splice(0)).toEqual([["git", "-C", "/repo", "worktree", "prune"]]);
  await git({ op: "branch-delete", branch: "k" });
  expect(calls.splice(0)).toEqual([list, ["git", "-C", "/repo", "branch", "-D", "k"]]);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  await git({ op: "branch-delete", branch: "k-fix", sha });
  expect(calls.splice(0)).toEqual([list, ["git", "-C", "/repo", "update-ref", "-d", "refs/heads/k-fix", sha]]);

  const fetch = { op: "fetch-branch", remote: "origin", branch: "feat/x" } as const;
  const add = { op: "worktree-add", path: "/wt/app/k", ref: "refs/remotes/origin/feat/x" } as const;
  await expect(git({ op: "worktree-remove" })).rejects.toThrow(LaneGitError);
  await expect(git({ op: "worktree-remove", path: "--force" })).rejects.toThrow("looks like an option");
  await expect(git({ op: "branch-delete", branch: "--force" })).rejects.toThrow("looks like an option");
  await expect(git({ op: "remote-branch-delete", branch: "k" })).rejects.toThrow("needs remote");
  await expect(git({ op: "branch-delete", branch: "a..b" })).rejects.toThrow("not a plain name");
  await expect(git({ ...fetch, branch: "--upload-pack=x" })).rejects.toThrow("RUNNER_LANE_GIT_INVALID");
  await expect(git({ ...fetch, remote: "--upload-pack=x" })).rejects.toThrow("looks like an option");
  await expect(git({ ...fetch, remote: undefined })).rejects.toThrow("needs remote");
  await expect(git({ ...add, path: "-f" })).rejects.toThrow("looks like an option");
  await expect(git({ ...add, ref: "--orphan" })).rejects.toThrow("looks like an option");
  await expect(git({ ...add, ref: undefined })).rejects.toThrow("needs ref");
  // A short, option-like or non-hex sha is refused too, for a local and a remote delete.
  for (const bad of ["0123abc", `--${sha}`, "z".repeat(40)]) {
    await expect(git({ op: "branch-delete", branch: "k-fix", sha: bad })).rejects.toThrow("not a full commit id");
    await expect(git({ op: "remote-branch-delete", branch: "k-fix", remote: "origin", sha: bad })).rejects.toThrow("not a full commit id");
  }
  expect(calls).toEqual([]);
});

test("branch deletes with a sha compare and delete, so a branch that moved is kept as data; without one they are unconditional", async () => {
  const { dir, repo, sha } = await heldBranch(cloneOnMain);
  try {
    const port = portIn(dir);
    const stale = await realGit("-C", repo, "commit-tree", "-m", "other", "HEAD^{tree}");
    const remove = (op: "branch-delete" | "remote-branch-delete", at?: string) =>
      laneGit(port, { key: "k", op, root: repo, branch: "feat-x", remote: "origin", ...(at ? { sha: at } : {}) });
    const localTip = async () => (await realRun(["git", "-C", repo, "rev-parse", "--verify", "--quiet", "refs/heads/feat-x"])).out.trim();
    const remoteTip = async () => (await realGit("-C", repo, "ls-remote", "origin", "refs/heads/feat-x")).split(/\s+/)[0];
    for (const at of [sha, undefined]) {
      await realGit("-C", repo, "branch", "-f", "feat-x", sha);
      await realGit("-C", repo, "push", "-q", "origin", "feat-x");
      const moved = await remove("branch-delete", stale);
      expect(moved.code).not.toBe(0);
      expect(moved.err).toContain("expected");
      expect((await remove("remote-branch-delete", stale)).code).not.toBe(0);
      expect([await localTip(), await remoteTip()]).toEqual([sha, sha]);
      expect((await remove("branch-delete", at)).code).toBe(0);
      expect((await remove("remote-branch-delete", at)).code).toBe(0);
      expect([await localTip(), await remoteTip()]).toEqual(["", ""]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("branchPresence reports a failed git read as unknown (omitted), never as absent; only rev-parse's silent exit 1 is absent", async () => {
  const { dir, repo } = await heldBranch(cloneOnMain);
  try {
    for (const b of ["local-err", "remote-err", "remote-timeout", "here"]) await realGit("-C", repo, "branch", "-q", b);
    await realGit("-C", repo, "push", "-q", "origin", "here");
    const denied: Ran = { code: 128, out: "", err: "fatal: permission denied" };
    const run: Runner = async (argv, opts) => {
      const ref = argv.at(-1);
      if (argv.includes("rev-parse") && ref === "refs/heads/local-err") return denied;
      if (argv.includes("ls-remote") && ref === "refs/heads/remote-err") return denied;
      if (argv.includes("ls-remote") && ref === "refs/heads/remote-timeout") return { code: 124, out: "", err: "timed out", timedOut: true };
      return realRun(argv, opts);
    };
    expect(await branchPresence(portIn(dir, run), repo, ["gone", "local-err", "remote-err", "remote-timeout", "here"])).toEqual({
      gone: { local: false, remote: false },
      here: { local: true, remote: true },
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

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
          git: await gitFacts(portIn(dir), { key: lane.key, cwd: input.cwd }),
        }),
        git: async (_lane, body) => {
          expect(body).toEqual({ op: "worktree-remove", root: path, path });
          const { result } = await laneGitEffect(portIn(dir), { key: lane.key, ...body }, root);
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
      const result = await laneGit(portIn(dir), removeOwn(path), root);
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
      const result = await laneGit(portIn(dir), removeOwn(target), allowed);
      expect(result.code).toBe(1);
      expect(result.err).toStartWith(LANE_GIT_REFUSED);
      expect(existsSync(join(target, ".git"))).toBe(true);
    }
    const noRoot = await laneGit(portIn(dir), removeOwn(path));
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

/** A `holder` that checks feat-x out nowhere. */
const cloneOnMain = async (_dir: string, origin: string, repo: string): Promise<string> => {
  await realGit("clone", "-q", origin, repo);
  return repo;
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
      const local = await laneGit(portIn(dir), { key: "k", op: "branch-delete", root: repo, branch: "feat-x", sha });
      expect(local.code).not.toBe(0);
      expect(local.err).toContain(`RUNNER_LANE_GIT_REFUSED branch feat-x is checked out in ${at}`);
      const remote = await laneGit(portIn(dir), { key: "k", op: "remote-branch-delete", root: repo, branch: "feat-x", remote: "origin", sha });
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
    const dirty = async (wt: string) => (await worktreeState(portIn(dir), { path: wt }, existsSync)).dirty;
    const remove = (wt: string) => laneGit(portIn(dir), { key: "k", op: "worktree-remove", root: repo, path: wt }, dir);

    const noise = await worktree("noise");
    expect(await dirty(noise)).toBe(false);
    expect((await remove(noise)).code).toBe(0);
    expect(existsSync(noise)).toBe(false);

    const kept: Record<string, (wt: string) => Promise<void> | void> = {
      "another file": (wt) => writeFileSync(join(wt, "a"), "work"),
      "another config key": (wt) => writeFileSync(join(wt, ".omo/omo.jsonc"), migrated.replace('"dori-mode"', '"other"')),
      "a staged config": async (wt) => { await realGit("-C", wt, "add", ".omo/omo.jsonc"); },
      "an unparseable config": (wt) => writeFileSync(join(wt, ".omo/omo.jsonc"), "{ nope"),
      "a deleted config": (wt) => rmSync(join(wt, ".omo/omo.jsonc")),
      "a config taken out of git": async (wt) => { await realGit("-C", wt, "rm", "-q", "--cached", ".omo/omo.jsonc"); },
    };
    for (const [i, [why, change]] of Object.entries(kept).entries()) {
      const wt = await worktree(`kept-${i}`, change);
      expect({ why, dirty: await dirty(wt) }).toEqual({ why, dirty: true });
      expect({ why, code: (await remove(wt)).code }).not.toEqual({ why, code: 0 });
      expect({ why, backup: existsSync(join(wt, ".omo/omo.jsonc.bak.2026-11-11T21-13-59-633Z")) }).toEqual({ why, backup: true });
      expect({ why, restored: existsSync(join(wt, ".omo/omo.jsonc")) && readFileSync(join(wt, ".omo/omo.jsonc"), "utf8") === config }).toEqual({ why, restored: false });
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
    const add = (root: string, name: string) => laneGit(portIn(dir), { key: name, op: "worktree-add", root, path: join(dir, name), ref: "main" });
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
    expect((await worktreeState(portIn(dir), { path: migrated }, existsSync)).dirty).toBe(false);
    expect((await laneGit(portIn(dir), { key: "k", op: "worktree-remove", root: plain, path: migrated }, dir)).code).toBe(0);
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
    expect((await worktreeState(portIn(dir), { path: b }, existsSync)).ahead).toBe(0);

    // A genuinely unpushed commit stays counted after the refresh.
    await realGit("clone", "-q", origin, c);
    await realGit("-C", c, "commit", "-qm", "local only", "--allow-empty");
    expect((await worktreeState(portIn(dir), { path: c }, existsSync)).ahead).toBe(1);

    // No origin: the first count stands and nothing fails.
    await realGit("init", "-q", "-b", "main", noOrigin);
    await realGit("-C", noOrigin, "commit", "-qm", "first", "--allow-empty");
    expect(await worktreeState(portIn(dir), { path: noOrigin }, existsSync)).toMatchObject({ dirty: false, ahead: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("every git call that reaches a remote runs without prompts and outside the lane's config; the ones on the lane's repository get neither prompt settings nor a lazy fetch", async () => {
  const { dir, repo } = await heldBranch(cloneOnMain);
  try {
    await realGit("-C", repo, "commit", "-qm", "unpushed", "--allow-empty");
    const seen: { verb: string; lane: boolean; quiet: boolean; lazy: boolean }[] = [];
    const port = portIn(dir, async (argv, opts) => {
      const lane = argv[1] === "-C";
      const quiet = opts?.env?.GIT_TERMINAL_PROMPT === "0" && opts.env.GCM_INTERACTIVE === "never" && opts.env.GIT_SSH_COMMAND === "ssh -oBatchMode=yes";
      seen.push({ verb: argv[lane ? 3 : 1] ?? "", lane, quiet, lazy: opts?.env?.GIT_NO_LAZY_FETCH !== "1" });
      return realRun(argv, opts);
    });
    expect(await worktreeState(port, { path: repo }, existsSync)).toMatchObject({ dirty: false, ahead: 1 });
    await branchPresence(port, repo, ["main"]);
    await laneGit(port, { key: "k", op: "fetch-branch", root: repo, branch: "main", remote: "origin" });
    await laneGit(port, { key: "k", op: "remote-branch-delete", root: repo, branch: "feat-x", remote: "origin" });
    const remote = seen.filter((c) => ["fetch", "ls-remote", "push"].includes(c.verb));
    expect(remote.map((c) => c.verb)).toEqual(["fetch", "ls-remote", "fetch", "push"]);
    for (const c of remote) expect(c).toMatchObject({ lane: false, quiet: true });
    for (const c of seen.filter((c) => c.lane)) expect(c).toMatchObject({ quiet: false, lazy: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("a branch delete refuses when the worktree list cannot be read, without running the delete", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const { run, calls } = recording((argv) => argv.includes("worktree") ? { code: 128, out: "", err: "fatal: permission denied" } : ok());
  for (const op of ["branch-delete", "remote-branch-delete"] as const) {
    const r = await laneGit(portIn("/unused", run), { key: "k", op, root: "/repo", branch: "k-fix", remote: "origin", sha });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("RUNNER_LANE_GIT_REFUSED cannot read the worktree list of /repo");
  }
  expect(calls.every((c) => c.includes("worktree"))).toBe(true);
});

test("laneGit returns a git refusal as data with output capped at 4 KiB", async () => {
  const big = "x".repeat(GIT_OUTPUT_CAP * 2);
  const { run, calls } = recording(() => ({ code: 128, out: big, err: `fatal: contains modified files ${big}` }));
  const r = await laneGit(portIn("/unused", run), { key: "k", op: "worktree-remove", root: "/repo", path: "/repo/.wt/k" });
  expect(r.code).toBe(128);
  expect(Buffer.byteLength(r.out)).toBe(GIT_OUTPUT_CAP);
  expect(Buffer.byteLength(r.err)).toBeLessThanOrEqual(GIT_OUTPUT_CAP);
  expect(r.err.startsWith("fatal: contains modified files")).toBe(true);
  expect(calls.map((c) => c.slice(0, 4))).toEqual([["git", "-C", "/repo/.wt/k", "rev-parse"], ["git", "-C", "/repo", "worktree"]]);
  expect(calls[1]).toEqual(["git", "-C", "/repo", "worktree", "remove", "--", "/repo/.wt/k"]);
  const effect = await laneGitEffect(portIn("/unused", recording(() => ok("")).run), { key: "k", op: "branch-delete", root: "/repo", branch: "k" });
  expect(effect).toEqual({ detail: "git branch-delete k exit 0", result: { code: 0, out: "", err: "" } });
});

test("capOutput never cuts inside a multi-byte character", () => {
  const s = "é".repeat(GIT_OUTPUT_CAP);
  const cut = capOutput(s);
  expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(GIT_OUTPUT_CAP);
  expect(cut).toBe("é".repeat(GIT_OUTPUT_CAP / 2));
  expect(capOutput("short")).toBe("short");
});

test("fetch-branch updates the remote-tracking ref, worktree-add checks it out detached, and their failures are data capped at 4 KiB", async () => {
  const { dir, repo } = await heldBranch(cloneOnMain);
  try {
    const seed = join(dir, "seed");
    const path = join(dir, "wt");
    const ref = "refs/remotes/origin/feat/x";
    const fetch = { key: "k", op: "fetch-branch" as const, root: repo, remote: "origin", branch: "feat/x" };
    const add = { key: "k", op: "worktree-add" as const, root: repo, path, ref };
    writeFileSync(join(seed, "b"), "b");
    await realGit("-C", seed, "add", "b");
    await realGit("-C", seed, "commit", "-qm", "b");
    await realGit("-C", seed, "push", "-q", "origin", "HEAD:feat/x");
    expect((await laneGit(portIn(dir), fetch)).code).toBe(0);
    expect((await laneGit(portIn(dir), add)).code).toBe(0);
    const tip = await realGit("-C", seed, "rev-parse", "HEAD");
    expect(await realGit("-C", repo, "rev-parse", ref)).toBe(tip);
    expect(await realGit("-C", path, "rev-parse", "HEAD")).toBe(tip);
    expect((await realRun(["git", "-C", path, "symbolic-ref", "--quiet", "HEAD"])).code).toBe(1);
    expect(readFileSync(join(path, "b"), "utf8")).toBe("b");

    const big = "x".repeat(GIT_OUTPUT_CAP * 2);
    const failing = portIn(dir, async () => ({ code: 128, out: big, err: big }));
    for (const body of [fetch, add]) {
      const r = await laneGit(failing, body);
      expect(r.code).toBe(128);
      expect(Buffer.byteLength(r.out)).toBeLessThanOrEqual(GIT_OUTPUT_CAP);
      expect(Buffer.byteLength(r.err)).toBeLessThanOrEqual(GIT_OUTPUT_CAP);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("a lane's planted filter, fsmonitor, hooks and uploadpack never run while its worktrees are read and removed, and an edit in a filtered file keeps one", async () => {
  const { dir, repo } = await heldBranch(cloneOnMain);
  try {
    const marks = join(dir, "marks");
    const hooks = join(dir, "hooks");
    for (const path of [marks, hooks]) mkdirSync(path);
    const trap = (name: string, body: string, path = join(dir, name)) => {
      writeFileSync(path, `#!/bin/sh\ntouch '${join(marks, name)}'\n${body}\n`, { mode: 0o755 });
      return path;
    };
    writeFileSync(join(repo, ".gitattributes"), "a filter=x\n");
    await realGit("-C", repo, "add", ".gitattributes");
    await realGit("-C", repo, "commit", "-qm", "attributes");
    const clean = join(realpathSync(dir), "demo-lane");
    const edited = join(realpathSync(dir), "demo-lane-edited");
    for (const wt of [clean, edited]) await realGit("-C", repo, "worktree", "add", "-q", "--detach", wt);
    for (const [key, value] of [
      ["filter.x.clean", trap("clean", "cat")], ["filter.x.smudge", trap("smudge", "cat")], ["core.fsmonitor", trap("fsmonitor", "exit 1")],
      ["remote.origin.uploadpack", trap("uploadpack", 'exec git-upload-pack "$@"')], ["core.hooksPath", hooks],
    ] as const) await realGit("-C", repo, "config", key, value);
    for (const hook of ["post-checkout", "post-index-change", "reference-transaction"]) trap(hook, "exit 0", join(hooks, hook));
    /** Gives the filtered file a new mtime, so git has to compare its content. */
    const touch = (wt: string, at: number) => utimesSync(join(wt, "a"), at, at);

    // The traps are live: the host's plain git runs the filter and the uploadpack.
    touch(clean, 1_000_000_000);
    await realGit("-C", clean, "status", "--porcelain");
    await realGit("-C", clean, "fetch", "-q", "origin");
    expect(readdirSync(marks).sort()).toEqual(["clean", "uploadpack"]);
    for (const mark of readdirSync(marks)) rmSync(join(marks, mark));

    touch(clean, 1_100_000_000);
    writeFileSync(join(edited, "a"), "b");
    touch(edited, 1_100_000_000);
    const facts = await gitFacts(portIn(dir), { key: "demo-lane", cwd: repo, branches: ["feat-x"] });
    expect(facts.worktrees).toMatchObject([{ path: clean, dirty: false, ahead: 1 }, { path: edited, dirty: true, ahead: 1 }]);
    expect(facts.branches).toEqual({ "feat-x": { local: false, remote: true } });
    const remove = (path: string) => laneGit(portIn(dir), { key: "demo-lane", op: "worktree-remove", root: repo, path }, dir);
    expect((await remove(clean)).code).toBe(0);
    expect(existsSync(clean)).toBe(false);
    const kept = await remove(edited);
    expect(kept.code).not.toBe(0);
    expect(kept.err).toContain("contains modified or untracked files");
    expect(readFileSync(join(edited, "a"), "utf8")).toBe("b");
    expect(readdirSync(marks)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
