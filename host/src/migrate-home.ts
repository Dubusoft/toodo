// `toodo migrate-home`: moves this host from the old layout (~/.dori, /data/repos, /data/dori or a lead directory that
// config leadCwd names elsewhere, ~/.local/share/toodo-server) into the one Toodo root ~/.toodo (server/src/home/root.ts) in one stop window, leaving a
// compatibility link at each old path but the worktrees', and undoes it again from its journal: automatically when a
// step fails after the first change, or with `toodo migrate-home --rollback` after an interrupted run. A host whose
// ~/.dori was already renamed to ~/.toodo by hand (no layout marker, no ~/.dori) starts from ~/.toodo: the root move is
// skipped and no ~/.dori link is made.
//
// The order (plan 3.5″): refuse while non-allowed lanes are open or autopilot is not paused; check everything before changing
// anything; snapshot what the run changes into <source root>/backup/pre-migrate-<ts>/ (the database through the server's
// export, the unit files, crontab, and restic config as they are in prev/ and rewritten in next/); stop the services;
// move each tree with its link; write the layout marker; copy the lead's omo memory repo and drop the config path keys;
// switch the units, crontab, and restic config to next/; start and check. The journal is written before and after
// every step at <live root>/migrate-journal.json, so it moves with ~/.dori into ~/.toodo at the first move. The journal
// records the lead directory the run moves, so a rollback rebuilds the same moves without reading the restored config.
//
// Every side effect outside plain file reads and writes under the layout goes through `MigrateAdapter`, so tests run
// the whole migration on a scratch HOME with fake services; the layout's paths are fixed by the CLI.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { parseEnvFile } from "../../dori/skills/dori-mode/scripts/src/credentials.ts";
import { canonicalPath, LAYOUT_MARKER, rootRefusal, toodoDataDir } from "../../server/src/home/root.ts";
import { WEB_TOKEN_FILE } from "../../server/src/http/tokens.ts";
import { DATABASE_FILE } from "../../server/src/main.ts";

/** Where the migration reads and writes. The CLI fixes every path (`hostLayout`); tests point them at a scratch tree. */
export type MigrateLayout = {
  readonly home: string;
  /** The old data root holding repos/ (with repos/worktrees/) and dori/: /data on the host. */
  readonly dataRoot: string;
  /** The server's old data directory: ~/.local/share/toodo-server. */
  readonly serverData: string;
  /** toodo's config directory with install.json and data-dir: ~/.config/toodo. */
  readonly toodoConfig: string;
  readonly unitDir: string;
  /** $TMPDIR, which the destination root may not overlap (rootRefusal). */
  readonly tmpdir?: string;
};

export type Ran = { readonly code: number; readonly out: string };
export type Run = (argv: readonly string[]) => Promise<Ran>;

export type MigrateAdapter = {
  readonly fs: {
    readonly rename: (from: string, to: string) => void;
    readonly symlink: (target: string, path: string) => void;
    /** Copies a tree as `cp -a` does: modes, times, and symlinks kept; fails when `to` exists. */
    readonly copyTree: (from: string, to: string) => void;
  };
  readonly units: {
    readonly isActive: (unit: string) => Promise<boolean>;
    readonly stop: (units: readonly string[]) => Promise<void>;
    readonly start: (units: readonly string[]) => Promise<void>;
    readonly daemonReload: () => Promise<void>;
  };
  readonly crontab: {
    /** The user's crontab, or null when there is none. */
    readonly read: () => Promise<string | null>;
    /** Installs `text` as the user's crontab; null removes it. */
    readonly install: (text: string | null) => Promise<void>;
  };
  /** The restic configuration files whose paths the migration rewrites. */
  readonly resticConfigPaths: () => string[];
  /** A consistent snapshot of the server's database (GET /api/backups/export). */
  readonly exportDatabase: () => Promise<Uint8Array>;
  /** Keys of the lanes still open. */
  readonly openLanes: () => Promise<string[]>;
  readonly autopilotPaused: () => Promise<boolean>;
  /** Whether the restarted server answers on its address. */
  readonly serverAnswers: () => Promise<boolean>;
  /** The bun the runner's `dori` wrapper runs, for rewriting a wrapper the snapshot lacks. */
  readonly bun: string;
  readonly now: () => Date;
  readonly log: (line: string) => void;
};

export const JOURNAL_FILE = "migrate-journal.json";
/** The unit the server and the supervisor run in; always stopped and started again when active. */
export const SERVICE_UNIT = "toodo.service";

/** The migration cannot start: nothing was changed. */
export class MigrateRefused extends Error {
  constructor(reason: string) {
    super(`MIGRATE_REFUSED ${reason}`);
    this.name = "MigrateRefused";
  }
}

/** A step failed after the first change; the run was rolled back (`rollback` lists what the rollback could not undo). */
export class MigrateFailed extends Error {
  constructor(
    readonly step: string,
    readonly failure: unknown,
    readonly rollback: readonly string[],
  ) {
    super(`MIGRATE_FAILED at ${step}: ${message(failure)}; ${rollback.length ? `rollback incomplete: ${rollback.join("; ")}` : "rolled back"}`);
    this.name = "MigrateFailed";
  }
}

type StepState = "started" | "done" | "skipped" | "failed";
type Step = { name: string; state: StepState; at: string; detail: Record<string, unknown> };

type Moved = { readonly from: string; readonly to: string; readonly link: string | null };

/** A snapshotted file and where it lives on the host; `copy` is relative to the snapshot dir. */
type Saved = { readonly path: string; readonly copy: string };

type Journal = {
  version: 1;
  status: "running" | "done" | "failed" | "rolled-back" | "rollback-failed";
  startedAt: string;
  /** Lane keys explicitly allowed to stay open; absent in journals that predate --allow-lane. */
  allowedLaneKeys?: readonly string[];
  /** The lead directory config leadCwd named outside the layout, moved to <root>/dori; absent: <dataRoot>/dori. */
  lead?: string;
  /** The snapshot dir, relative to the live root (~/.dori or ~/.toodo). */
  snapshot: string;
  /** Files restored from the snapshot on rollback: config.json, runner-config.json, install.json, data-dir. */
  configs: Saved[];
  /** Unit files (relative to the unit dir) saved in prev/units and rewritten in next/units. */
  units: string[];
  /** The user's crontab was saved in prev/crontab (absent: there was none). */
  crontab: boolean;
  /** Restic config files saved in prev/restic/<i> and rewritten in next/restic/<i>. */
  restic: string[];
  /** Units the stop step stopped, started again at the end and after a rollback. */
  stopped: string[];
  /** Tasks in the database snapshot. */
  tasks: number | null;
  steps: Step[];
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const lexists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const isRealDir = (path: string): boolean => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory();
};
const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
const readText = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/** Writes through a temp file and a rename, keeping the mode of the file it replaces. */
const writeAtomic = (path: string, text: string | Uint8Array, mode?: number): void => {
  mkdirSync(dirname(path), { recursive: true });
  const kept = mode ?? (statSync(path, { throwIfNoEntry: false })?.mode ?? 0o644) & 0o777;
  writeFileSync(`${path}.tmp`, text, { mode: kept });
  chmodSync(`${path}.tmp`, kept);
  renameSync(`${path}.tmp`, path);
};

const copyInto = (from: string, to: string): void => {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
};

type Paths = {
  readonly legacy: string;
  readonly root: string;
  /** The lead directory the move-dori step moves to <root>/dori. */
  readonly lead: string;
  readonly moves: readonly (Moved & { readonly name: string })[];
};

const pathsOf = (l: MigrateLayout, outsideLead?: string): Paths => {
  const legacy = join(l.home, ".dori");
  const root = join(l.home, ".toodo");
  const lead = outsideLead ?? join(l.dataRoot, "dori");
  return {
    legacy,
    root,
    lead,
    // Plan 3.5 [R5]: the old root first (the rest moves into it), the worktrees out of repos/ before repos/ itself,
    // which is why the worktrees keep no link (it would sit under the repos link and point into the wrong tree).
    moves: [
      { name: "move-root", from: legacy, to: root, link: ".toodo" },
      { name: "move-worktree", from: join(l.dataRoot, "repos", "worktrees"), to: join(root, "worktree"), link: null },
      { name: "move-repos", from: join(l.dataRoot, "repos"), to: join(root, "repos"), link: join(root, "repos") },
      { name: "move-dori", from: lead, to: join(root, "dori"), link: join(root, "dori") },
      { name: "move-data", from: l.serverData, to: join(root, "data"), link: join(root, "data") },
    ],
  };
};

/**
 * The root directory as it is now: ~/.toodo once the first move happened (or when ~/.dori was renamed to it by hand), else
 * ~/.dori. Before the moves it is the source root the run reads its configs from.
 */
const liveRoot = (p: Paths): string => (isRealDir(p.root) ? p.root : p.legacy);

const expandHome = (path: string, home: string): string => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);

/**
 * The values plan 3.5″ [RC3] accepts for each lead config path key; the migration drops the key. A leadCwd off the table
 * may still name a real lead directory outside the layout (`outsideLead`), which then moves to <root>/dori.
 */
const configTable = (l: MigrateLayout): Record<string, readonly string[]> => ({
  stateDir: [join(l.home, ".dori", "state"), join(l.home, ".toodo", "state")],
  leadCwd: [join(l.home, ".dori", "lead"), join(l.dataRoot, "dori")],
  worktreeRoot: ["", join(l.dataRoot, "repos", "worktrees")],
});

const readJson = (path: string): Record<string, unknown> | undefined => {
  const text = readText(path);
  if (text === undefined) return undefined;
  const value = JSON.parse(text) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} is not a JSON object`);
  return value as Record<string, unknown>;
};

const writeJson = (path: string, value: unknown): void => writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);

/** omo's memory repo dir for a cwd: <home>/.omo/memory/agents/<basename(cwd)>-<first 8 hex of sha256(cwd)>. */
export const memoryAgentDir = (home: string, cwd: string): string =>
  join(home, ".omo", "memory", "agents", `${basename(cwd)}-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}`);

/** The lead's cwd before the move (config leadCwd, else its default) and after (the real path of <root>/dori). */
const leadCwds = (l: MigrateLayout, config: Record<string, unknown> | undefined): { old: string; fresh: string } => ({
  old: typeof config?.leadCwd === "string" && config.leadCwd !== "" ? expandHome(config.leadCwd, l.home) : join(l.home, ".dori", "lead"),
  fresh: join(canonicalPath(l.home), ".toodo", "dori"),
});

/**
 * The old paths in unit files, crontab, and restic config, each replaced with its place under the root. One pass with
 * the longest spelling first, so `/data/repos/worktrees` is never read as `/data/repos`; a match must end the path
 * component (`/data/dori` but not `/data/dorix`). `lead` is a lead directory outside the layout, mapped to <root>/dori.
 */
export const rewritePaths = (text: string, l: MigrateLayout, lead?: string): string => {
  const root = join(l.home, ".toodo");
  const pairs: [string, string][] = [
    [join(l.dataRoot, "repos", "worktrees"), join(root, "worktree")],
    [join(l.dataRoot, "repos"), join(root, "repos")],
    [join(l.dataRoot, "dori"), join(root, "dori")],
    [l.serverData, join(root, "data")],
    [join(l.home, ".dori"), root],
    ["%h/.local/share/toodo-server", "%h/.toodo/data"],
    ["$HOME/.local/share/toodo-server", "$HOME/.toodo/data"],
    ["~/.local/share/toodo-server", "~/.toodo/data"],
    ["%h/.dori", "%h/.toodo"],
    ["${HOME}/.dori", "${HOME}/.toodo"],
    ["$HOME/.dori", "$HOME/.toodo"],
    ["~/.dori", "~/.toodo"],
  ];
  if (lead !== undefined) {
    pairs.push([lead, join(root, "dori")]);
    if (lead.startsWith(`${l.home}/`)) {
      const rel = relative(l.home, lead);
      pairs.push([`%h/${rel}`, "%h/.toodo/dori"], ["${HOME}/" + rel, "${HOME}/.toodo/dori"], [`$HOME/${rel}`, "$HOME/.toodo/dori"], [`~/${rel}`, "~/.toodo/dori"]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  const map = new Map(pairs);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<![\\w.-])(${pairs.map(([from]) => escape(from)).join("|")})(?![\\w.-])`, "g");
  return text.replace(pattern, (match) => map.get(match) ?? match);
};

/** Regular files under `dir` (symlinks skipped, so the `*.wants/` links stay out), relative to it. */
const filesUnder = (dir: string, skip: (name: string) => boolean = () => false): string[] => {
  const out: string[] = [];
  const walk = (at: string): void => {
    let names: string[];
    try { names = readdirSync(at); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const name of names.sort()) {
      if (skip(name)) continue;
      const path = join(at, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) out.push(relative(dir, path));
    }
  };
  walk(dir);
  return out;
};

/** The unit a unit file belongs to: `x.service` for `x.service` and its drop-in `x.service.d/y.conf`. */
const unitOf = (file: string): string => file.split("/")[0]!.replace(/\.d$/, "");

const stamp = (date: Date): string => date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

const sqliteFacts = (path: string): { check: string; tasks: number } => {
  // Not readonly: SQLite cannot open a WAL database read-only before its -shm file exists, as in a fresh export.
  const db = new Database(path, { readwrite: true, create: false });
  try {
    const check = db.query<{ quick_check: string }, []>("PRAGMA quick_check").all().map((row) => row.quick_check).join("; ");
    const tasks = db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks").get()?.n ?? 0;
    return { check, tasks };
  } finally {
    db.close();
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// Journal

const journalPaths = (p: Paths): { fresh: string | null; old: string | null } => {
  const fresh = join(p.root, JOURNAL_FILE);
  const old = join(p.legacy, JOURNAL_FILE);
  return {
    fresh: isRealDir(p.root) && existsSync(fresh) ? fresh : null,
    // Through the ~/.dori link the new journal shows here too: only a real ~/.dori holds a journal of its own.
    old: isRealDir(p.legacy) && existsSync(old) ? old : null,
  };
};

/** The journal a rollback or a resume reads: ~/.toodo's when present, else ~/.dori's; both refuse. */
const findJournal = (p: Paths): string | null => {
  const { fresh, old } = journalPaths(p);
  if (fresh !== null && old !== null) throw new MigrateRefused(`two journals: ${fresh} and ${old}`);
  return fresh ?? old;
};

const writeJournal = (p: Paths, j: Journal): void => writeAtomic(join(liveRoot(p), JOURNAL_FILE), `${JSON.stringify(j, null, 2)}\n`, 0o600);

const snapshotDir = (p: Paths, j: Journal): string => join(liveRoot(p), j.snapshot);

const findStep = (j: Journal, name: string): Step | undefined => j.steps.find((s) => s.name === name);
/** The step ran, at least in part: its changes may be on disk. */
const touched = (j: Journal, name: string): boolean => {
  const step = findStep(j, name);
  return step !== undefined && step.state !== "skipped";
};

// ---------------------------------------------------------------------------------------------------------------------
// Preflight

type Preflight = { readonly config: Record<string, unknown> | undefined; readonly lead?: string };

const within = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);

/**
 * The lead directory a leadCwd off the table names: a real directory (not a symlink) outside the old root, ~/.toodo, the
 * data root, and the server's data, not holding the home directory, while <dataRoot>/dori does not exist.
 */
const outsideLead = (l: MigrateLayout, p: Paths, value: string): string => {
  const expanded = expandHome(value, l.home);
  if (!isAbsolute(expanded) || !isRealDir(expanded)) throw new MigrateRefused(`config leadCwd=${value}`);
  const lead = resolve(expanded);
  const real = canonicalPath(lead);
  const overlaps = [p.legacy, p.root, l.dataRoot, l.serverData].some((dir) => within(lead, dir) || within(real, canonicalPath(dir)))
    || within(l.home, lead) || within(canonicalPath(l.home), real);
  if (overlaps) throw new MigrateRefused(`config leadCwd=${value}`);
  const old = join(l.dataRoot, "dori");
  if (lexists(old)) throw new MigrateRefused(`two lead directories: ${lead} (config leadCwd) and ${old}`);
  return lead;
};

const preflight = (l: MigrateLayout, p: Paths): Preflight => {
  // ~/.toodo may exist only as ~/.dori renamed by hand: a real directory without the marker, with no ~/.dori beside it.
  if (lexists(p.root) && (lexists(p.legacy) || !isRealDir(p.root) || lexists(join(p.root, LAYOUT_MARKER)))) {
    throw new MigrateRefused(`~/.toodo exists: ${p.root}`);
  }
  const refusal = rootRefusal(p.root, l.home, l.tmpdir);
  if (refusal !== null) throw new MigrateRefused(`destination root ${p.root} ${refusal}`);
  const journal = findJournal(p);
  if (journal !== null) throw new MigrateRefused(`journal ${journal} exists: run toodo migrate-home --rollback first`);
  const source = liveRoot(p);
  if (!isRealDir(source)) throw new MigrateRefused(`no ~/.dori directory to move: ${p.legacy}`);
  const config = readJson(join(source, "config.json"));
  let lead: string | undefined;
  for (const [key, allowed] of Object.entries(configTable(l))) {
    if (config === undefined || !(key in config)) continue;
    const value = config[key];
    if (typeof value === "string" && allowed.includes(expandHome(value, l.home))) continue;
    if (key === "leadCwd" && typeof value === "string") { lead = outsideLead(l, p, value); continue; }
    throw new MigrateRefused(`config ${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  const memory = memoryAgentDir(l.home, leadCwds(l, config).fresh);
  if (lexists(memory)) throw new MigrateRefused(`omo memory repo ${memory} exists`);
  return lead === undefined ? { config } : { config, lead };
};

// ---------------------------------------------------------------------------------------------------------------------
// Steps

type StepBody = (record: (detail: Record<string, unknown>) => void) => Promise<"skipped" | void>;

const runStep = async (p: Paths, j: Journal, a: MigrateAdapter, name: string, body: StepBody): Promise<void> => {
  const step: Step = { name, state: "started", at: a.now().toISOString(), detail: {} };
  j.steps.push(step);
  writeJournal(p, j);
  const record = (detail: Record<string, unknown>) => {
    Object.assign(step.detail, detail);
    writeJournal(p, j);
  };
  try {
    const result = await body(record);
    step.state = result === "skipped" ? "skipped" : "done";
  } catch (e) {
    step.state = "failed";
    step.detail.error = message(e);
    writeJournal(p, j);
    throw e;
  }
  step.at = a.now().toISOString();
  writeJournal(p, j);
  a.log(`toodo: ${name} ${step.state}`);
};

const snapshot = async (l: MigrateLayout, p: Paths, j: Journal, a: MigrateAdapter, record: (d: Record<string, unknown>) => void): Promise<void> => {
  const dir = snapshotDir(p, j);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  record({ dir });
  // Before the moves the live root is the source root: ~/.dori, or ~/.toodo when it was renamed by hand.
  const source = liveRoot(p);
  const configs: [string, string][] = [
    [join(source, "config.json"), "config.json"],
    [join(source, "runner", "runner-config.json"), "runner-config.json"],
    [join(l.toodoConfig, "install.json"), "install.json"],
    [join(l.toodoConfig, "data-dir"), "data-dir"],
  ];
  for (const [path, copy] of configs) {
    if (!existsSync(path)) continue;
    copyInto(path, join(dir, copy));
    // Paths under the old root are recorded relative to it: rollback writes them wherever the root is then.
    j.configs.push({ path: path.startsWith(source + "/") ? relative(source, path) : path, copy });
  }
  for (const [path, copy] of [[join(source, "lane-sandbox-hide"), "lane-sandbox-hide"], [join(source, "runner", "bin", "dori"), "runner-bin-dori"]] as const) {
    if (existsSync(path)) copyInto(path, join(dir, copy));
  }
  const env = readText(join(source, "env"));
  // Names only: the values are secrets and stay in the root's env, which moves with the root.
  if (env !== undefined) writeAtomic(join(dir, "env-keys"), `${parseEnvFile(env).map(([name]) => name).join("\n")}\n`, 0o600);

  for (const file of filesUnder(l.unitDir)) {
    const text = readFileSync(join(l.unitDir, file), "utf8");
    const next = rewritePaths(text, l, j.lead);
    if (next === text) continue;
    copyInto(join(l.unitDir, file), join(dir, "prev", "units", file));
    writeAtomic(join(dir, "next", "units", file), next, 0o644);
    j.units.push(file);
  }
  const crontab = await a.crontab.read();
  if (crontab !== null) {
    writeAtomic(join(dir, "prev", "crontab"), crontab, 0o600);
    writeAtomic(join(dir, "next", "crontab"), rewritePaths(crontab, l, j.lead), 0o600);
    j.crontab = true;
  }
  for (const [i, path] of a.resticConfigPaths().entries()) {
    copyInto(path, join(dir, "prev", "restic", String(i)));
    writeAtomic(join(dir, "next", "restic", String(i)), rewritePaths(readFileSync(path, "utf8"), l, j.lead), 0o600);
    j.restic.push(path);
  }
  record({ configs: j.configs.length, units: j.units, crontab: j.crontab, restic: j.restic });

  const db = join(dir, "db.sqlite3");
  writeAtomic(db, await a.exportDatabase(), 0o600);
  const size = statSync(db).size;
  if (size === 0) throw new Error(`the database export ${db} is empty`);
  const facts = sqliteFacts(db);
  if (facts.check !== "ok") throw new Error(`the database export ${db} fails quick_check: ${facts.check}`);
  j.tasks = facts.tasks;
  record({ db, size, tasks: facts.tasks });
};

const move = (a: MigrateAdapter, m: Moved, record: (d: Record<string, unknown>) => void): "skipped" | void => {
  if (!lexists(m.from)) return "skipped";
  // rename(2) would replace an empty directory there without a word.
  if (lexists(m.to)) throw new Error(`cannot move ${m.from}: ${m.to} exists`);
  record({ from: m.from, to: m.to });
  a.fs.rename(m.from, m.to);
  record({ moved: true });
  if (m.link === null) return;
  a.fs.symlink(m.link, m.from);
  record({ link: m.link });
};

const copyMemory = (l: MigrateLayout, a: MigrateAdapter, config: Record<string, unknown> | undefined, record: (d: Record<string, unknown>) => void): "skipped" | void => {
  const cwd = leadCwds(l, config);
  const from = memoryAgentDir(l.home, cwd.old);
  const to = memoryAgentDir(l.home, cwd.fresh);
  record({ oldCwd: cwd.old, newCwd: cwd.fresh, from, to });
  if (!existsSync(from)) return "skipped";
  if (lexists(to)) throw new Error(`omo memory repo ${to} exists`);
  record({ created: true });
  a.fs.copyTree(from, to);
  // The old processes' locks are not the new lead's to inherit.
  const locks = join(to, "runtime", "locks");
  for (const name of existsSync(locks) ? readdirSync(locks) : []) rmSync(join(locks, name), { recursive: true, force: true });
  // Plan 3.1 [R3]: repo/system, repo/skills, runtime/push-queue, and runtime/worktrees may not name the old cwd or agent.
  // Records in repo/notes, repo/people, and repo/reference keep it.
  const needles = [cwd.old, basename(from)];
  const hits = [["repo", "system"], ["repo", "skills"], ["runtime", "push-queue"], ["runtime", "worktrees"]].flatMap((parts) => {
    const sub = join(...parts);
    return filesUnder(join(to, sub), (name) => name === ".git").map((file) => join(to, sub, file));
  }).filter((path) => {
    const text = readFileSync(path, "utf8");
    return needles.some((needle) => text.includes(needle));
  });
  if (hits.length) throw new Error(`the copied omo memory repo names the old cwd or agent in ${hits.join(", ")}; review them before migrating`);
};

const dropConfigKeys = (l: MigrateLayout, p: Paths, record: (d: Record<string, unknown>) => void): "skipped" | void => {
  const path = join(p.root, "config.json");
  const config = readJson(path);
  if (config === undefined) return "skipped";
  const removed: Record<string, unknown> = {};
  for (const key of Object.keys(configTable(l))) {
    if (!(key in config)) continue;
    removed[key] = config[key];
    delete config[key];
  }
  record({ path, removed });
  if (Object.keys(removed).length === 0) return "skipped";
  writeJson(path, config);
};

const rewriteRunnerConfig = (l: MigrateLayout, p: Paths, record: (d: Record<string, unknown>) => void): "skipped" | void => {
  const path = join(p.root, "runner", "runner-config.json");
  const config = readJson(path);
  if (config === undefined) return "skipped";
  const changes: string[] = [];
  if (config.reposRoot === join(l.dataRoot, "repos")) { delete config.reposRoot; changes.push("reposRoot"); }
  if (config.worktreeRoot === join(l.dataRoot, "repos", "worktrees")) { delete config.worktreeRoot; changes.push("worktreeRoot"); }
  const oldDori = p.lead;
  const newDori = join(p.root, "dori");
  const moved = (path: unknown): unknown =>
    typeof path === "string" && (path === oldDori || path.startsWith(`${oldDori}/`)) ? newDori + path.slice(oldDori.length) : path;
  if (config.grants !== null && typeof config.grants === "object") {
    for (const [name, grant] of Object.entries(config.grants as Record<string, Record<string, unknown>>)) {
      for (const key of ["write", "read"]) {
        const list = grant?.[key];
        if (!Array.isArray(list)) continue;
        const next = list.map(moved);
        if (next.some((value, i) => value !== list[i])) { grant[key] = next; changes.push(`grants.${name}.${key}`); }
      }
    }
  }
  record({ path, changes });
  if (changes.length === 0) return "skipped";
  writeJson(path, config);
};

const updateInstall = (l: MigrateLayout, p: Paths, record: (d: Record<string, unknown>) => void): "skipped" | void => {
  const data = join(p.root, "data");
  const changes: string[] = [];
  const installPath = join(l.toodoConfig, "install.json");
  const install = readJson(installPath);
  if (install !== undefined && install.dataDir === l.serverData) {
    writeJson(installPath, { ...install, dataDir: data });
    changes.push(installPath);
  }
  const dataDirPath = join(l.toodoConfig, "data-dir");
  if (readText(dataDirPath)?.trim() === l.serverData) {
    writeAtomic(dataDirPath, `${data}\n`);
    changes.push(dataDirPath);
  }
  record({ changes });
  if (changes.length === 0) return "skipped";
};

const activate = async (l: MigrateLayout, p: Paths, j: Journal, a: MigrateAdapter): Promise<void> => {
  const dir = snapshotDir(p, j);
  for (const file of j.units) writeAtomic(join(l.unitDir, file), readFileSync(join(dir, "next", "units", file)));
  if (j.crontab) {
    const next = readFileSync(join(dir, "next", "crontab"), "utf8");
    if (next !== readFileSync(join(dir, "prev", "crontab"), "utf8")) await a.crontab.install(next);
  }
  for (const [i, path] of j.restic.entries()) writeAtomic(path, readFileSync(join(dir, "next", "restic", String(i))));
  await a.units.daemonReload();
};

const startAndVerify = async (l: MigrateLayout, p: Paths, j: Journal, a: MigrateAdapter, record: (d: Record<string, unknown>) => void): Promise<void> => {
  await a.units.start(j.stopped);
  if (!(await a.serverAnswers())) throw new Error("the server does not answer after the restart");
  const dataDir = toodoDataDir(l.home, (name) => (name === "TMPDIR" ? l.tmpdir : undefined));
  if (canonicalPath(dataDir) !== canonicalPath(join(p.root, "data"))) throw new Error(`the data directory resolves to ${dataDir}, not ${join(p.root, "data")}`);
  const tasks = sqliteFacts(join(dataDir, DATABASE_FILE)).tasks;
  record({ dataDir, tasks });
  if (tasks !== j.tasks) throw new Error(`the database at ${dataDir} holds ${tasks} tasks, the snapshot ${j.tasks}`);
};

// ---------------------------------------------------------------------------------------------------------------------
// Migrate

export type MigrateResult = { readonly root: string; readonly journal: string; readonly tasks: number | null };
export type MigrateOptions = { readonly allowedLaneKeys?: readonly string[] };

/** Runs the migration; throws `MigrateRefused` with nothing changed, or `MigrateFailed` after rolling back. */
export const migrateHome = async (l: MigrateLayout, a: MigrateAdapter, options: MigrateOptions = {}): Promise<MigrateResult> => {
  const allowed = new Set(options.allowedLaneKeys);
  const open = (await a.openLanes()).filter((key) => !allowed.has(key));
  if (open.length) throw new MigrateRefused(`open lanes: ${open.join(", ")}`);
  if (!(await a.autopilotPaused())) throw new MigrateRefused("autopilot is not paused: run dori autopilot pause");
  const { config, lead } = preflight(l, pathsOf(l));
  const p = pathsOf(l, lead);

  const ts = stamp(a.now());
  const j: Journal = {
    version: 1, status: "running", startedAt: a.now().toISOString(), snapshot: join("backup", `pre-migrate-${ts}`),
    allowedLaneKeys: [...allowed],
    ...(lead === undefined ? {} : { lead }),
    configs: [], units: [], crontab: false, restic: [], stopped: [], tasks: null, steps: [],
  };
  writeJournal(p, j);
  let current = "journal";
  try {
    if (allowed.size) a.log(`toodo: allowed lane keys: ${JSON.stringify(j.allowedLaneKeys)}`);
    const step = async (name: string, body: StepBody) => {
      current = name;
      await runStep(p, j, a, name, body);
    };
    await step("snapshot", (record) => snapshot(l, p, j, a, record));
    await step("stop", async (record) => {
      const candidates = [...new Set([SERVICE_UNIT, ...j.units.map(unitOf)])];
      for (const unit of candidates) if (await a.units.isActive(unit)) j.stopped.push(unit);
      record({ units: j.stopped });
      if (j.stopped.length === 0) return "skipped";
      await a.units.stop(j.stopped);
    });
    for (const m of p.moves) await step(m.name, async (record) => move(a, m, record));
    await step("marker", async (record) => {
      const marker = join(p.root, LAYOUT_MARKER);
      record({ path: marker });
      writeFileSync(marker, `${JSON.stringify({ version: 1, migratedAt: j.startedAt })}\n`, { flag: "wx", mode: 0o644 });
    });
    await step("memory", async (record) => copyMemory(l, a, config, record));
    await step("config-keys", async (record) => dropConfigKeys(l, p, record));
    await step("runner-config", async (record) => rewriteRunnerConfig(l, p, record));
    await step("install", async (record) => updateInstall(l, p, record));
    await step("activate", () => activate(l, p, j, a));
    await step("start", (record) => startAndVerify(l, p, j, a, record));
  } catch (e) {
    j.status = "failed";
    writeJournal(p, j);
    a.log(`toodo: ${current} failed: ${message(e)}; rolling back`);
    throw new MigrateFailed(current, e, await rollback(l, p, j, a));
  }
  j.status = "done";
  writeJournal(p, j);
  return { root: p.root, journal: join(p.root, JOURNAL_FILE), tasks: j.tasks };
};

// ---------------------------------------------------------------------------------------------------------------------
// Rollback

/**
 * Undoes a run from its journal in reverse order, judging each step by what is on disk, so a step cut off half way is
 * undone too. Returns what could not be undone (empty: rolled back); the journal then stays for another --rollback.
 */
const rollback = async (l: MigrateLayout, p: Paths, j: Journal, a: MigrateAdapter): Promise<string[]> => {
  const problems: string[] = [];
  const attempt = async (what: string, body: () => void | Promise<void>) => {
    try { await body(); } catch (e) { problems.push(`${what}: ${message(e)}`); }
  };
  const snap = () => snapshotDir(p, j);
  if (touched(j, "stop") && j.stopped.length) await attempt("stop", () => a.units.stop(j.stopped));

  // The marker first: without it the root reads as the old layout again whatever else is left.
  await attempt("marker", () => {
    const marker = join(p.root, LAYOUT_MARKER);
    if (touched(j, "marker") && lstatSync(marker, { throwIfNoEntry: false })?.isFile()) rmSync(marker);
  });
  await attempt("memory", () => {
    const step = findStep(j, "memory");
    if (step?.detail.created === true && typeof step.detail.to === "string") rmSync(step.detail.to, { recursive: true, force: true });
  });
  await attempt("configs", () => {
    for (const saved of j.configs) {
      const target = saved.path.startsWith("/") ? saved.path : join(liveRoot(p), saved.path);
      writeAtomic(target, readFileSync(join(snap(), saved.copy)));
    }
  });
  if (touched(j, "activate")) {
    await attempt("units", () => { for (const file of j.units) writeAtomic(join(l.unitDir, file), readFileSync(join(snap(), "prev", "units", file))); });
    await attempt("crontab", () => a.crontab.install(j.crontab ? readFileSync(join(snap(), "prev", "crontab"), "utf8") : null));
    await attempt("restic", () => { for (const [i, path] of j.restic.entries()) writeAtomic(path, readFileSync(join(snap(), "prev", "restic", String(i)))); });
  }

  // The wrapper copy is read while the snapshot is still reachable, before the moves are undone.
  const wrapper = existsSync(join(snap(), "runner-bin-dori")) ? readFileSync(join(snap(), "runner-bin-dori")) : null;
  for (const m of [...p.moves].reverse()) {
    if (!touched(j, m.name)) continue;
    await attempt(m.name, () => {
      if (isLink(m.from)) rmSync(m.from);
      if (lexists(m.to) && !lexists(m.from)) a.fs.rename(m.to, m.from);
    });
  }
  if (touched(j, "move-root")) {
    await attempt("wrapper", () => {
      const path = join(p.legacy, "runner", "bin", "dori");
      if (wrapper !== null) writeAtomic(path, wrapper, 0o700);
      else if (isRealDir(dirname(path))) writeAtomic(path, `#!/bin/sh\nexec "${a.bun}" "$HOME/.dori/runner/bin/dori.js" "$@"\n`, 0o700);
    });
  }
  if (touched(j, "stop") || touched(j, "activate")) await attempt("daemon-reload", () => a.units.daemonReload());
  if (touched(j, "stop") && j.stopped.length) await attempt("start", () => a.units.start(j.stopped));

  j.status = problems.length ? "rollback-failed" : "rolled-back";
  writeJournal(p, j);
  if (problems.length === 0) {
    // A finished rollback files its journal with the snapshot, so the next run starts clean.
    await attempt("journal", () => {
      const dir = snap();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      renameSync(join(liveRoot(p), JOURNAL_FILE), join(dir, JOURNAL_FILE));
    });
  }
  for (const problem of problems) a.log(`toodo: rollback: ${problem}`);
  return problems;
};

/** `toodo migrate-home --rollback`: undoes the run the stored journal describes. */
export const rollbackHome = async (l: MigrateLayout, a: MigrateAdapter): Promise<{ readonly problems: readonly string[] }> => {
  const p = pathsOf(l);
  const path = findJournal(p);
  if (path === null) throw new MigrateRefused(`no journal in ${p.root} or ${p.legacy}`);
  const j = JSON.parse(readFileSync(path, "utf8")) as Journal;
  if (j.version !== 1) throw new MigrateRefused(`journal ${path} has version ${String(j.version)}`);
  return { problems: await rollback(l, pathsOf(l, j.lead), j, a) };
};

/** Both CLIs supply the service configuration from their own installation. */
export const migrateHomeCommand = async (
  d: { platform: string; log: MigrateAdapter["log"]; error: MigrateAdapter["log"] },
  argv: readonly string[],
  setup: (rollback: boolean) => { layout: MigrateLayout; adapter: MigrateAdapter },
): Promise<number> => {
  const { values } = parseArgs({
    args: [...argv], options: { rollback: { type: "boolean" }, "allow-lane": { type: "string", multiple: true, default: [] } }, strict: true,
  });
  if (d.platform !== "linux") {
    d.error(`toodo: migrate-home works on ${SERVICE_UNIT}, a systemd user service on a Linux host`);
    return 1;
  }
  try {
    const { layout, adapter } = setup(values.rollback === true);
    if (values.rollback) {
      const { problems } = await rollbackHome(layout, adapter);
      d.log(problems.length ? "toodo: rollback incomplete; run toodo migrate-home --rollback again" : "toodo: rolled back to ~/.dori");
      return problems.length ? 1 : 0;
    }
    const result = await migrateHome(layout, adapter, { allowedLaneKeys: values["allow-lane"] });
    d.log(`toodo: moved into ${result.root} (${result.tasks ?? 0} tasks); journal ${result.journal}`);
    return 0;
  } catch (e) {
    if (!(e instanceof MigrateRefused || e instanceof MigrateFailed)) throw e;
    d.error(`toodo: ${e.message}`);
    return 1;
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// The host's layout and adapter

/** The layout of this host: the paths are fixed (plan 3.5″ [RC2]); only the home and config dirs come from `env`. */
export const hostLayout = (env: Readonly<Record<string, string | undefined>>, home: string, unitDir: string): MigrateLayout => ({
  home,
  dataRoot: "/data",
  serverData: join(home, ".local", "share", "toodo-server"),
  toodoConfig: join(env.XDG_CONFIG_HOME || join(home, ".config"), "toodo"),
  unitDir,
  ...(env.TMPDIR ? { tmpdir: env.TMPDIR } : {}),
});

export type SystemDeps = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly run: Run;
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** The running server's loopback origin and data directory (for its web token). */
  readonly base: string;
  readonly dataDir: string;
  readonly bun: string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
};

const SERVER_WAIT_TRIES = 30;

/** The adapter on this host: node:fs, `systemctl --user`, `crontab`, and the local server's HTTP API. */
export const systemAdapter = (d: SystemDeps): MigrateAdapter => {
  // The root the run starts from: a real ~/.dori, else ~/.toodo (renamed by hand, or moved there by the run).
  const sourceRoot = (): string => (isRealDir(join(d.home, ".dori")) ? join(d.home, ".dori") : join(d.home, ".toodo"));
  const legacyConfig = readJson(join(sourceRoot(), "config.json"));
  const stateDir = typeof legacyConfig?.stateDir === "string" && legacyConfig.stateDir !== ""
    ? expandHome(legacyConfig.stateDir, d.home)
    : join(sourceRoot(), "state");
  const must = async (argv: readonly string[]): Promise<void> => {
    const ran = await d.run(argv);
    if (ran.code !== 0) throw new Error(`${argv.join(" ")} failed: ${ran.out}`);
  };
  return {
    fs: {
      rename: renameSync,
      symlink: (target, path) => { symlinkSync(target, path); },
      copyTree: (from, to) => { cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false }); },
    },
    units: {
      isActive: async (unit) => (await d.run(["systemctl", "--user", "is-active", unit])).out.trim() === "active",
      stop: (units) => must(["systemctl", "--user", "stop", ...units]),
      start: (units) => must(["systemctl", "--user", "start", ...units]),
      daemonReload: () => must(["systemctl", "--user", "daemon-reload"]),
    },
    crontab: {
      read: async () => {
        const ran = await d.run(["crontab", "-l"]);
        if (ran.code === 0) return ran.out === "" || ran.out.endsWith("\n") ? ran.out : `${ran.out}\n`;
        if (/no crontab/i.test(ran.out)) return null;
        throw new Error(`crontab -l failed: ${ran.out}`);
      },
      install: async (text) => {
        if (text === null) {
          const ran = await d.run(["crontab", "-r"]);
          if (ran.code !== 0 && !/no crontab/i.test(ran.out)) throw new Error(`crontab -r failed: ${ran.out}`);
          return;
        }
        const file = join(sourceRoot(), "backup", `crontab-${process.pid}.tmp`);
        writeAtomic(file, text, 0o600);
        try { await must(["crontab", file]); } finally { rmSync(file, { force: true }); }
      },
    },
    resticConfigPaths: () => {
      const dir = join(d.env.XDG_CONFIG_HOME || join(d.home, ".config"), "restic");
      return filesUnder(dir).map((file) => join(dir, file));
    },
    exportDatabase: async () => {
      const token = readFileSync(join(d.dataDir, WEB_TOKEN_FILE), "utf8").trim();
      const reply = await d.fetch(`${d.base}/api/backups/export`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120_000) });
      if (!reply.ok) throw new Error(`GET ${d.base}/api/backups/export answered HTTP ${reply.status}`);
      return new Uint8Array(await reply.arrayBuffer());
    },
    openLanes: async () => {
      const dir = join(stateDir, "lanes");
      return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)).sort() : [];
    },
    // `dori autopilot pause` holds while its file exists, readable or not (autopilotPausePath in autopilot-cli.ts, which
    // this package cannot import under its stricter compiler options).
    autopilotPaused: async () => lexists(join(stateDir, "autopilot-pause.json")),
    serverAnswers: async () => {
      for (let i = 0; i < SERVER_WAIT_TRIES; i++) {
        try {
          await d.fetch(`${d.base}/api/host`, { signal: AbortSignal.timeout(2_000) });
          return true;
        } catch {
          await d.sleep(1_000);
        }
      }
      return false;
    },
    bun: d.bun,
    now: () => new Date(),
    log: d.log,
  };
};
