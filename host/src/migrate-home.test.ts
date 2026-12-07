import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { canonicalPath, LAYOUT_MARKER, resolveToodoHome, toodoDataDir } from "../../server/src/home/root.ts";
import { DATABASE_FILE } from "../../server/src/home/data-files.ts";
import { createDatabase, openWriter } from "../../server/src/storage/database.ts";
import { insertTask, insertWorkspace } from "../../server/src/storage/testing.ts";
import {
  JOURNAL_FILE, type MigrateAdapter, MigrateFailed, migrateHome, type MigrateLayout, MigrateRefused, memoryAgentDir, rollbackHome,
} from "./migrate-home.ts";

const TASKS = 3;
const noEnv = (): string | undefined => undefined;

type Fixture = {
  readonly base: string;
  readonly home: string;
  readonly legacy: string;
  readonly root: string;
  readonly dataRoot: string;
  readonly layout: MigrateLayout;
  readonly restic: string;
  readonly texts: Record<string, string>;
  readonly memory: string;
  active: Set<string>;
  crontab: string | null;
  lanes: string[];
  paused: boolean;
  calls: string[];
};

let fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
  fixtures = [];
});

const put = (path: string, text: string, mode = 0o644): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  return text;
};

/**
 * A host in the old layout under a scratch dir: ~/.dori with config, env, runner, and wrapper; <data>/repos with a
 * worktree, <data>/dori, the server's data with a real database of TASKS tasks; toodo.service and a blog unit naming
 * the old paths; a crontab, a restic file, and the lead's omo memory repo.
 */
const fixture = (config: Record<string, unknown> | null = null): Fixture => {
  const base = mkdtempSync(join(tmpdir(), "toodo-migrate-"));
  fixtures.push(base);
  const home = join(base, "home");
  const legacy = join(home, ".dori");
  const dataRoot = join(base, "data");
  const serverData = join(home, ".local", "share", "toodo-server");
  const layout: MigrateLayout = {
    home, dataRoot, serverData, toodoConfig: join(home, ".config", "toodo"), unitDir: join(home, ".config", "systemd", "user"),
  };
  const texts: Record<string, string> = {};
  texts.config = put(join(legacy, "config.json"), `${JSON.stringify(config ?? {
    stateDir: join(legacy, "state"), leadCwd: join(dataRoot, "dori"), worktreeRoot: join(dataRoot, "repos", "worktrees"), ownerLanguage: "ko",
  }, null, 2)}\n`, 0o600);
  put(join(legacy, "env"), "SECRET_TOKEN=s3cr3t-value\nOTHER_KEY=2\n", 0o600);
  mkdirSync(join(legacy, "state"), { recursive: true });
  mkdirSync(join(legacy, "worktrees"), { recursive: true });
  texts.runnerConfig = put(join(legacy, "runner", "runner-config.json"), `${JSON.stringify({
    allowedRoots: [home], reposRoot: join(dataRoot, "repos"), worktreeRoot: join(dataRoot, "repos", "worktrees"),
    grants: { blog: { write: [join(dataRoot, "dori", "blog-writer"), join(dataRoot, "dori", "blog-writer", "runs")] } },
  }, null, 2)}\n`, 0o600);
  texts.wrapper = put(join(legacy, "runner", "bin", "dori"), '#!/bin/sh\nexec "/opt/bun" "$HOME/.dori/runner/bin/dori.js" "$@"\n', 0o700);
  put(join(legacy, "lane-sandbox-hide"), "dori/private\n");

  put(join(dataRoot, "repos", "toodo", ".git", "HEAD"), "ref: refs/heads/dev\n");
  put(join(dataRoot, "repos", "worktrees", "toodo-k1", "file.txt"), "lane work\n");
  put(join(dataRoot, "dori", "notes.md"), "lead notes\n");
  mkdirSync(join(dataRoot, "dori", "blog-writer"), { recursive: true });

  mkdirSync(serverData, { recursive: true });
  const dbPath = join(serverData, DATABASE_FILE);
  createDatabase(dbPath);
  const db = openWriter(dbPath);
  const workspace = insertWorkspace(db, "Toodo");
  for (let i = 1; i <= TASKS; i++) insertTask(db, workspace, `Task ${i}`);
  db.close();
  put(join(serverData, "web-token"), "token\n", 0o600);

  texts.install = put(join(layout.toodoConfig, "install.json"), `${JSON.stringify({ manager: "systemd", listen: "127.0.0.1:47616", dataDir: serverData, lib: join(home, ".local", "lib", "toodo") }, null, 2)}\n`);
  texts.dataDir = put(join(layout.toodoConfig, "data-dir"), `${serverData}\n`);
  texts.toodoUnit = put(join(layout.unitDir, "toodo.service"), `[Service]\nEnvironment=TOODO_DATA_DIR=${serverData}\nEnvironment=DORI_CONFIG=%h/.dori/config.json\n`);
  texts.blogUnit = put(join(layout.unitDir, "blog.service"), `[Service]\nWorkingDirectory=${join(dataRoot, "dori", "blog-writer")}\n`);
  texts.otherUnit = put(join(layout.unitDir, "other.service"), "[Service]\nExecStart=/usr/bin/true\n");
  mkdirSync(join(layout.unitDir, "default.target.wants"), { recursive: true });
  symlinkSync(join(layout.unitDir, "toodo.service"), join(layout.unitDir, "default.target.wants", "toodo.service"));
  const restic = join(base, "restic", "excludes");
  texts.restic = put(restic, `${join(dataRoot, "repos")}\n${join(dataRoot, "dori", "private")}\n`);
  const crontab = `0 3 * * * restic backup ${join(dataRoot, "dori")} --exclude-file ${restic}\n`;

  const memory = memoryAgentDir(home, join(dataRoot, "dori"));
  put(join(memory, "repo", "MEMORY.md"), "# Memory\n- the owner prefers Korean\n");
  put(join(memory, "runtime", "locks", "lead.lock"), "4242\n");
  put(join(memory, "runtime", "transcripts", "t1.txt"), `cwd ${join(dataRoot, "dori")}\n`);

  return {
    base, home, legacy, root: join(home, ".toodo"), dataRoot, layout, restic, texts, memory,
    active: new Set(["toodo.service", "blog.service"]), crontab: (texts.crontab = crontab), lanes: [], paused: true, calls: [],
  };
};

/** Fake services over the fixture: real node:fs, systemctl and crontab kept in memory, the export read from the DB file. */
const adapter = (f: Fixture, overrides: Partial<MigrateAdapter["units"]> = {}): MigrateAdapter => {
  let clock = Date.parse("2026-12-02T06:00:00Z");
  return {
    fs: {
      rename: renameSync,
      symlink: (target, path) => { symlinkSync(target, path); },
      copyTree: (from, to) => { cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false }); },
    },
    units: {
      isActive: async (unit) => f.active.has(unit),
      stop: async (units) => { f.calls.push(`stop ${units.join(" ")}`); for (const unit of units) f.active.delete(unit); },
      start: async (units) => { f.calls.push(`start ${units.join(" ")}`); for (const unit of units) f.active.add(unit); },
      daemonReload: async () => { f.calls.push("daemon-reload"); },
      ...overrides,
    },
    crontab: {
      read: async () => { f.calls.push("crontab -l"); return f.crontab; },
      install: async (text) => { f.calls.push("crontab install"); f.crontab = text; },
    },
    resticConfigPaths: () => [f.restic],
    exportDatabase: async () => {
      f.calls.push("export");
      const db = new Database(join(f.layout.serverData, DATABASE_FILE), { readonly: true });
      try { return db.serialize(); } finally { db.close(); }
    },
    openLanes: async () => f.lanes,
    autopilotPaused: async () => f.paused,
    serverAnswers: async () => f.active.has("toodo.service"),
    bun: "/opt/bun",
    now: () => new Date((clock += 1_000)),
    log: () => {},
  };
};

const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);

/** Every entry under `dir`: path, type, mode, and content hash or link target. */
const listing = (dir: string, skip: RegExp | null = null): string[] => {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const rel = relative(dir, path);
      if (skip?.test(rel)) continue;
      const stat = lstatSync(path);
      const mode = (stat.mode & 0o777).toString(8);
      if (stat.isSymbolicLink()) out.push(`${rel} link ${readlinkSync(path)}`);
      else if (stat.isDirectory()) { out.push(`${rel} dir ${mode}`); walk(path); }
      else out.push(`${rel} file ${mode} ${sha(path)}`);
    }
  };
  walk(dir);
  return out;
};

/** What a rollback leaves besides the original tree: the snapshot (with the filed journal) and SQLite's side files. */
const ROLLBACK_LEFTOVERS = /^home\/\.dori\/backup(\/|$)|-(wal|shm)$/;

const taskCount = (dataDir: string): number => {
  const db = new Database(join(dataDir, DATABASE_FILE), { readonly: true });
  try { return db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks").get()!.n; } finally { db.close(); }
};

const isRealDir = (path: string): boolean => lstatSync(path).isDirectory();
const linkOf = (path: string): string | null => (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(path) : null);

const snapshots = (root: string): string[] =>
  readdirSync(join(root, "backup")).filter((name) => name.startsWith("pre-migrate-")).map((name) => join(root, "backup", name));

/** The host is back in the old layout exactly as the fixture built it. */
const expectRolledBack = (f: Fixture, before: string[]) => {
  expect(existsSync(f.root)).toBe(false);
  for (const path of [f.legacy, join(f.dataRoot, "repos"), join(f.dataRoot, "repos", "worktrees"), join(f.dataRoot, "dori"), f.layout.serverData]) {
    expect(isRealDir(path)).toBe(true);
  }
  expect(listing(f.base, ROLLBACK_LEFTOVERS)).toEqual(before.filter((line) => !ROLLBACK_LEFTOVERS.test(line.split(" ")[0]!)));
  expect(readFileSync(join(f.layout.unitDir, "toodo.service"), "utf8")).toBe(f.texts.toodoUnit!);
  expect(readFileSync(join(f.layout.unitDir, "blog.service"), "utf8")).toBe(f.texts.blogUnit!);
  expect(f.crontab).toBe(f.texts.crontab!);
  expect(readFileSync(f.restic, "utf8")).toBe(f.texts.restic!);
  expect(readFileSync(join(f.legacy, "runner", "bin", "dori"), "utf8")).toBe(f.texts.wrapper!);
  expect(existsSync(memoryAgentDir(f.home, join(canonicalPath(f.home), ".toodo", "dori")))).toBe(false);
  expect([...f.active].sort()).toEqual(["blog.service", "toodo.service"]);
  expect(existsSync(join(f.legacy, JOURNAL_FILE))).toBe(false);
  const filed = snapshots(f.legacy).map((dir) => join(dir, JOURNAL_FILE)).filter(existsSync);
  expect(filed.length).toBeGreaterThan(0);
  expect(JSON.parse(readFileSync(filed.at(-1)!, "utf8")).status).toBe("rolled-back");
};

const expectLegacyResolution = (f: Fixture) => {
  const root = resolveToodoHome(f.home, noEnv);
  expect(root.source).toBe("legacy");
  expect(root.unified).toBe(false);
  expect(root.root).toBe(f.legacy);
  const dataDir = toodoDataDir(f.home, noEnv);
  expect(dataDir).toBe(f.layout.serverData);
  expect(taskCount(dataDir)).toBe(TASKS);
};

const expectMigrated = (f: Fixture) => {
  expect(isRealDir(f.root)).toBe(true);
  expect(linkOf(f.legacy)).toBe(".toodo");
  expect(linkOf(join(f.dataRoot, "repos"))).toBe(join(f.root, "repos"));
  expect(linkOf(join(f.dataRoot, "dori"))).toBe(join(f.root, "dori"));
  expect(linkOf(f.layout.serverData)).toBe(join(f.root, "data"));
  expect(readFileSync(join(f.root, "worktree", "toodo-k1", "file.txt"), "utf8")).toBe("lane work\n");
  expect(existsSync(join(f.root, "repos", "worktrees"))).toBe(false);
  expect(readFileSync(join(f.root, "repos", "toodo", ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/dev\n");
  expect(readFileSync(join(f.root, "dori", "notes.md"), "utf8")).toBe("lead notes\n");
  expect(statSync(join(f.root, LAYOUT_MARKER)).isFile()).toBe(true);

  const root = resolveToodoHome(f.home, noEnv);
  expect(root.source).toBe("marker");
  expect(root.unified).toBe(true);
  expect(root.root).toBe(f.root);
  expect(root.lead).toBe(join(f.root, "dori"));
  expect(root.worktree).toBe(join(f.root, "worktree"));
  expect(root.repos).toBe(join(f.root, "repos"));
  const dataDir = toodoDataDir(f.home, noEnv);
  expect(dataDir).toBe(join(f.root, "data"));
  expect(taskCount(dataDir)).toBe(TASKS);
};

/**
 * Turns the fixture into a host whose lead lives at ~/work/dori (config leadCwd "~/work/dori", no <data>/dori) with its
 * omo memory repo and a crontab line naming it; `preMoved` also renames ~/.dori to ~/.toodo, as done by hand.
 */
const outsideLeadFixture = (preMoved = false): Fixture & { lead: string } => {
  const f = fixture({ stateDir: preMoved ? "~/.toodo/state" : "~/.dori/state", leadCwd: "~/work/dori", worktreeRoot: "", ownerLanguage: "ko" });
  const lead = join(f.home, "work", "dori");
  mkdirSync(dirname(lead), { recursive: true });
  renameSync(join(f.dataRoot, "dori"), lead);
  const memory = memoryAgentDir(f.home, lead);
  mkdirSync(dirname(memory), { recursive: true });
  renameSync(f.memory, memory);
  f.crontab = f.texts.crontab = `${f.texts.crontab}0 4 * * * tar cf /backup/lead.tar ~/work/dori\n`;
  if (preMoved) renameSync(f.legacy, f.root);
  return Object.assign(f, { lead });
};

const freshMemory = (f: Fixture): string => memoryAgentDir(f.home, join(canonicalPath(f.home), ".toodo", "dori"));

describe("toodo migrate-home", () => {
  test("① moves every tree under ~/.toodo with its links, marker, configs, units, and memory repo", async () => {
    const f = fixture();
    const result = await migrateHome(f.layout, adapter(f));
    expect(result).toEqual({ root: f.root, journal: join(f.root, JOURNAL_FILE), tasks: TASKS });
    expectMigrated(f);

    const config = JSON.parse(readFileSync(join(f.root, "config.json"), "utf8"));
    expect(config).toEqual({ ownerLanguage: "ko" });
    const runner = JSON.parse(readFileSync(join(f.root, "runner", "runner-config.json"), "utf8"));
    expect(runner).toEqual({ allowedRoots: [f.home], grants: { blog: { write: [join(f.root, "dori", "blog-writer"), join(f.root, "dori", "blog-writer", "runs")] } } });
    expect(JSON.parse(readFileSync(join(f.layout.toodoConfig, "install.json"), "utf8")).dataDir).toBe(join(f.root, "data"));
    expect(readFileSync(join(f.layout.toodoConfig, "data-dir"), "utf8")).toBe(`${join(f.root, "data")}\n`);

    expect(readFileSync(join(f.layout.unitDir, "toodo.service"), "utf8")).toBe(`[Service]\nEnvironment=TOODO_DATA_DIR=${join(f.root, "data")}\nEnvironment=DORI_CONFIG=%h/.toodo/config.json\n`);
    expect(readFileSync(join(f.layout.unitDir, "blog.service"), "utf8")).toBe(`[Service]\nWorkingDirectory=${join(f.root, "dori", "blog-writer")}\n`);
    expect(readFileSync(join(f.layout.unitDir, "other.service"), "utf8")).toBe(f.texts.otherUnit!);
    expect(f.crontab).toBe(`0 3 * * * restic backup ${join(f.root, "dori")} --exclude-file ${f.restic}\n`);
    expect(readFileSync(f.restic, "utf8")).toBe(`${join(f.root, "repos")}\n${join(f.root, "dori", "private")}\n`);

    const memory = memoryAgentDir(f.home, join(canonicalPath(f.home), ".toodo", "dori"));
    expect(readFileSync(join(memory, "repo", "MEMORY.md"), "utf8")).toBe("# Memory\n- the owner prefers Korean\n");
    expect(readdirSync(join(memory, "runtime", "locks"))).toEqual([]);
    expect(existsSync(join(f.memory, "runtime", "locks", "lead.lock"))).toBe(true);

    const [snapshot] = snapshots(f.root);
    expect(statSync(snapshot!).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(snapshot!, "env-keys"), "utf8")).toBe("SECRET_TOKEN\nOTHER_KEY\n");
    expect(readFileSync(join(snapshot!, "prev", "units", "toodo.service"), "utf8")).toBe(f.texts.toodoUnit!);
    expect(readFileSync(join(snapshot!, "prev", "crontab"), "utf8")).toBe(f.texts.crontab!);
    expect(readFileSync(join(snapshot!, "runner-bin-dori"), "utf8")).toBe(f.texts.wrapper!);
    const snapshotDb = new Database(join(snapshot!, "db.sqlite3"), { readonly: true });
    expect(snapshotDb.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks").get()!.n).toBe(TASKS);
    snapshotDb.close();

    const journal = JSON.parse(readFileSync(join(f.root, JOURNAL_FILE), "utf8"));
    expect(journal.status).toBe("done");
    expect(journal.steps.map((s: { name: string; state: string }) => `${s.name}:${s.state}`)).toEqual([
      "snapshot:done", "stop:done", "move-root:done", "move-worktree:done", "move-repos:done", "move-dori:done", "move-data:done",
      "marker:done", "memory:done", "config-keys:done", "runner-config:done", "install:done", "activate:done", "start:done",
    ]);
    expect(journal.steps.find((s: { name: string }) => s.name === "config-keys").detail.removed).toEqual({
      stateDir: join(f.legacy, "state"), leadCwd: join(f.dataRoot, "dori"), worktreeRoot: join(f.dataRoot, "repos", "worktrees"),
    });
    expect(f.calls).toEqual(["crontab -l", "export", "stop toodo.service blog.service", "crontab install", "daemon-reload", "start toodo.service blog.service"]);
  });

  test("memory records keep the old cwd byte-for-byte", async () => {
    const f = fixture();
    const facts = `cwd ${join(f.dataRoot, "dori")}\n`;
    const observations = `cwd ${join(f.dataRoot, "dori")}\n`;
    put(join(f.memory, "repo", "notes", "facts", "x.md"), facts);
    put(join(f.memory, "repo", "people", "p", "observations.md"), observations);

    await migrateHome(f.layout, adapter(f));

    const memory = memoryAgentDir(f.home, join(canonicalPath(f.home), ".toodo", "dori"));
    expect(readFileSync(join(memory, "repo", "notes", "facts", "x.md"))).toEqual(Buffer.from(facts));
    expect(readFileSync(join(memory, "repo", "people", "p", "observations.md"))).toEqual(Buffer.from(observations));
    expect(readFileSync(join(memory, "repo", "MEMORY.md"), "utf8")).toBe("# Memory\n- the owner prefers Korean\n");
    expect(readdirSync(join(memory, "runtime", "locks"))).toEqual([]);
    expect(existsSync(join(f.memory, "runtime", "locks", "lead.lock"))).toBe(true);
  });

  test("an old cwd in repo/system fails the memory step and rolls back", async () => {
    const f = fixture();
    put(join(f.memory, "repo", "system", "identity.md"), `cwd ${join(f.dataRoot, "dori")}\n`);
    const before = listing(f.base);

    const error = await migrateHome(f.layout, adapter(f)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MigrateFailed);
    expect((error as MigrateFailed).step).toBe("memory");
    expect(existsSync(memoryAgentDir(f.home, join(canonicalPath(f.home), ".toodo", "dori")))).toBe(false);
    expectRolledBack(f, before);
  });

  const boundaries = [
    { after: 1, failing: "move-worktree", obstacle: (f: Fixture) => put(join(f.legacy, "worktree"), "in the way\n") },
    { after: 2, failing: "move-repos", obstacle: (f: Fixture) => put(join(f.legacy, "repos"), "in the way\n") },
    { after: 3, failing: "move-dori", obstacle: (f: Fixture) => put(join(f.legacy, "dori"), "in the way\n") },
    { after: 4, failing: "move-data", obstacle: (f: Fixture) => put(join(f.legacy, "data"), "in the way\n") },
    // The marker path of ~/.toodo is ~/.dori/.layout until the first move; a directory there fails only the marker write.
    { after: 5, failing: "marker", obstacle: (f: Fixture) => mkdirSync(join(f.legacy, LAYOUT_MARKER)) },
  ];

  for (const { after, failing, obstacle } of boundaries) {
    test(`② a failure after move ${after} (${failing}) rolls everything back`, async () => {
      const f = fixture();
      obstacle(f);
      const before = listing(f.base);
      const error = await migrateHome(f.layout, adapter(f)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MigrateFailed);
      expect((error as MigrateFailed).step).toBe(failing);
      expect((error as MigrateFailed).rollback).toEqual([]);
      expectRolledBack(f, before);
      const [snapshot] = snapshots(f.legacy);
      const journal = JSON.parse(readFileSync(join(snapshot!, JOURNAL_FILE), "utf8"));
      const moved = journal.steps.filter((s: { name: string; state: string }) => s.name.startsWith("move-") && s.state === "done").length;
      expect(moved).toBe(after);
      expect(journal.steps.at(-1)).toMatchObject({ name: failing, state: "failed" });
      if (failing === "marker") {
        expect(isRealDir(join(f.legacy, LAYOUT_MARKER))).toBe(true);
        rmSync(join(f.legacy, LAYOUT_MARKER), { recursive: true });
      }
      expectLegacyResolution(f);
    });
  }

  test("③ refuses when ~/.toodo exists in any form and changes nothing", async () => {
    for (const make of [(path: string) => mkdirSync(path), (path: string) => symlinkSync("/nonexistent", path), (path: string) => put(path, "")]) {
      const f = fixture();
      make(f.root);
      const before = listing(f.base);
      const error = await migrateHome(f.layout, adapter(f)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MigrateRefused);
      expect((error as Error).message).toStartWith("MIGRATE_REFUSED ~/.toodo exists");
      expect(listing(f.base)).toEqual(before);
      expect(f.calls).toEqual([]);
    }
  });

  test("④ --rollback restores an interrupted run from the journal at the new location", async () => {
    const f = fixture();
    const before = listing(f.base);
    let reached!: () => void;
    const atReload = new Promise<void>((resolve) => { reached = resolve; });
    // The run stops for good inside the activate step, as when the process is killed there.
    void migrateHome(f.layout, adapter(f, { daemonReload: () => { reached(); return new Promise<void>(() => {}); } })).catch(() => {});
    await atReload;
    expect(linkOf(f.legacy)).toBe(".toodo");
    const journal = JSON.parse(readFileSync(join(f.root, JOURNAL_FILE), "utf8"));
    expect(journal.status).toBe("running");
    expect(journal.steps.at(-1)).toMatchObject({ name: "activate", state: "started" });

    const { problems } = await rollbackHome(f.layout, adapter(f));
    expect(problems).toEqual([]);
    expectRolledBack(f, before);
    expectLegacyResolution(f);
  });

  test("⑤ migrate, roll back, and migrate again", async () => {
    const f = fixture();
    const before = listing(f.base);
    await migrateHome(f.layout, adapter(f));
    expectMigrated(f);
    expect((await rollbackHome(f.layout, adapter(f))).problems).toEqual([]);
    expectRolledBack(f, before);
    expectLegacyResolution(f);
    await migrateHome(f.layout, adapter(f));
    expectMigrated(f);
    expect(JSON.parse(readFileSync(join(f.root, JOURNAL_FILE), "utf8")).status).toBe("done");
  });

  test("refuses a config path key off the table and changes nothing", async () => {
    const f = fixture({ stateDir: "~/.dori/state", leadCwd: "~/.dori/lead", worktreeRoot: "/somewhere/else" });
    const before = listing(f.base);
    const error = await migrateHome(f.layout, adapter(f)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrateRefused);
    expect((error as Error).message).toBe("MIGRATE_REFUSED config worktreeRoot=/somewhere/else");
    expect(listing(f.base)).toEqual(before);
    expect(f.calls).toEqual([]);
  });

  test("refuses while lanes are open or autopilot runs", async () => {
    const f = fixture();
    const before = listing(f.base);
    f.lanes = ["ap-1-1"];
    expect(((await migrateHome(f.layout, adapter(f)).catch((e: unknown) => e)) as Error).message).toBe("MIGRATE_REFUSED open lanes: ap-1-1");
    f.lanes = [];
    f.paused = false;
    expect(await migrateHome(f.layout, adapter(f)).catch((e: unknown) => e)).toBeInstanceOf(MigrateRefused);
    expect(listing(f.base)).toEqual(before);
  });

  test("moves a lead directory config leadCwd names outside the layout and links its old path", async () => {
    const f = outsideLeadFixture();
    await migrateHome(f.layout, adapter(f));

    expect(linkOf(f.legacy)).toBe(".toodo");
    expect(readFileSync(join(f.root, "dori", "notes.md"), "utf8")).toBe("lead notes\n");
    expect(linkOf(f.lead)).toBe(join(f.root, "dori"));
    expect(statSync(join(f.root, LAYOUT_MARKER)).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(join(f.root, "config.json"), "utf8"))).toEqual({ ownerLanguage: "ko" });
    expect(readFileSync(join(freshMemory(f), "repo", "MEMORY.md"), "utf8")).toBe("# Memory\n- the owner prefers Korean\n");
    expect(f.crontab).toContain("tar cf /backup/lead.tar ~/.toodo/dori\n");
    expect(toodoDataDir(f.home, noEnv)).toBe(join(f.root, "data"));
    const journal = JSON.parse(readFileSync(join(f.root, JOURNAL_FILE), "utf8"));
    expect(journal).toMatchObject({ status: "done", lead: f.lead });
    expect(journal.steps.find((s: { name: string }) => s.name === "move-dori")).toMatchObject({ state: "done", detail: { from: f.lead } });
  });

  test("a failure after moving an outside lead directory rolls it back to its old path", async () => {
    const f = outsideLeadFixture();
    const before = listing(f.base);
    let failed = false;
    const units = adapter(f).units;
    const start = async (list: readonly string[]) => {
      if (!failed) { failed = true; throw new Error("start failed"); }
      await units.start(list);
    };

    const error = await migrateHome(f.layout, adapter(f, { start })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MigrateFailed);
    expect((error as MigrateFailed).step).toBe("start");
    expect((error as MigrateFailed).rollback).toEqual([]);
    expect(isRealDir(f.lead)).toBe(true);
    expect(readFileSync(join(f.lead, "notes.md"), "utf8")).toBe("lead notes\n");
    expect(existsSync(f.root)).toBe(false);
    expect(existsSync(join(f.legacy, LAYOUT_MARKER))).toBe(false);
    expect(existsSync(freshMemory(f))).toBe(false);
    expect(listing(f.base, ROLLBACK_LEFTOVERS)).toEqual(before.filter((line) => !ROLLBACK_LEFTOVERS.test(line.split(" ")[0]!)));
    expect(f.crontab).toBe(f.texts.crontab!);
    expectLegacyResolution(f);
  });

  test("migrates a root already renamed to ~/.toodo without the marker, never making ~/.dori", async () => {
    const f = outsideLeadFixture(true);
    await migrateHome(f.layout, adapter(f));

    expect(lstatSync(f.legacy, { throwIfNoEntry: false })).toBeUndefined();
    expect(linkOf(f.lead)).toBe(join(f.root, "dori"));
    expect(readFileSync(join(f.root, "dori", "notes.md"), "utf8")).toBe("lead notes\n");
    expect(linkOf(f.layout.serverData)).toBe(join(f.root, "data"));
    const root = resolveToodoHome(f.home, noEnv);
    expect(root).toMatchObject({ source: "marker", unified: true, root: f.root, lead: join(f.root, "dori") });
    const dataDir = toodoDataDir(f.home, noEnv);
    expect(dataDir).toBe(join(f.root, "data"));
    expect(taskCount(dataDir)).toBe(TASKS);
    expect(JSON.parse(readFileSync(join(f.root, "config.json"), "utf8"))).toEqual({ ownerLanguage: "ko" });
    expect(existsSync(join(freshMemory(f), "repo", "MEMORY.md"))).toBe(true);
    const journal = JSON.parse(readFileSync(join(f.root, JOURNAL_FILE), "utf8"));
    expect(journal.steps.find((s: { name: string }) => s.name === "move-root").state).toBe("skipped");
  });

  test("--rollback of a pre-moved root keeps ~/.toodo unmarked and makes no ~/.dori", async () => {
    const f = outsideLeadFixture(true);
    const before = listing(f.base);
    await migrateHome(f.layout, adapter(f));

    expect((await rollbackHome(f.layout, adapter(f))).problems).toEqual([]);

    const leftovers = /^home\/\.toodo\/backup(\/|$)|-(wal|shm)$/;
    expect(listing(f.base, leftovers)).toEqual(before.filter((line) => !leftovers.test(line.split(" ")[0]!)));
    expect(lstatSync(f.legacy, { throwIfNoEntry: false })).toBeUndefined();
    expect(isRealDir(f.root)).toBe(true);
    expect(existsSync(join(f.root, LAYOUT_MARKER))).toBe(false);
    expect(isRealDir(f.lead)).toBe(true);
    expect(f.crontab).toBe(f.texts.crontab!);
    expect(toodoDataDir(f.home, noEnv)).toBe(f.layout.serverData);
    // The rolled-back host migrates again.
    await migrateHome(f.layout, adapter(f));
    expect(resolveToodoHome(f.home, noEnv).unified).toBe(true);
  });

  test("refuses an outside lead directory while <data>/dori exists and changes nothing", async () => {
    const f = outsideLeadFixture();
    put(join(f.dataRoot, "dori", "notes.md"), "second lead\n");
    const before = listing(f.base);
    const error = await migrateHome(f.layout, adapter(f)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrateRefused);
    expect((error as Error).message).toBe(`MIGRATE_REFUSED two lead directories: ${f.lead} (config leadCwd) and ${join(f.dataRoot, "dori")}`);
    expect(listing(f.base)).toEqual(before);
    expect(f.calls).toEqual([]);
  });

  test("refuses a leadCwd that is a symlink or names the layout", async () => {
    for (const make of [
      (f: Fixture & { lead: string }) => { renameSync(f.lead, `${f.lead}-real`); symlinkSync(`${f.lead}-real`, f.lead); },
      (f: Fixture & { lead: string }) => writeFileSync(join(f.legacy, "config.json"), JSON.stringify({ leadCwd: "~/.dori/elsewhere" })),
    ]) {
      const f = outsideLeadFixture();
      make(f);
      const before = listing(f.base);
      const error = await migrateHome(f.layout, adapter(f)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MigrateRefused);
      expect((error as Error).message).toStartWith("MIGRATE_REFUSED config leadCwd=");
      expect(listing(f.base)).toEqual(before);
    }
  });

  test("migrates with only the allowed lane open and records its key", async () => {
    const f = fixture();
    f.lanes = ["operator"];
    const logs: string[] = [];
    const result = await migrateHome(f.layout, { ...adapter(f), log: (line) => logs.push(line) }, { allowedLaneKeys: ["operator"] });
    expectMigrated(f);
    expect(JSON.parse(readFileSync(result.journal, "utf8"))).toMatchObject({ status: "done", allowedLaneKeys: ["operator"] });
    expect(logs).toContain('toodo: allowed lane keys: ["operator"]');
  });
});
