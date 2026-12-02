import { homedir } from "node:os";
import { join } from "node:path";
import { LAYOUT_MARKER, ToodoHomeRefused } from "../../../../../../server/src/home/root.ts";
import macSandbox from "../../templates/lane-sandbox-macos.sh" with { type: "text" };
import linuxSandbox from "../../templates/lane-sandbox.sh" with { type: "text" };
import { renderLaneSandbox } from "../lane-sandbox-install.ts";
import { DOMAIN, migrationArtifacts } from "./migrate-artifacts.ts";
import { migrationObject, MigrationRefused, type MigrationPaths } from "./migrate-config.ts";
import { migrationFs, type MigrationFs } from "./migrate-fs.ts";
import { openJournal, type Journal, type MigrationStep } from "./migrate-journal.ts";
import { systemMigrationService, type MigrationService } from "./migrate-service.ts";
import { LANES_FILE } from "./lanes.ts";

export type MigrationAdapter = {
  readonly home: string;
  readonly fs: MigrationFs;
  readonly service: MigrationService;
  readonly now: () => number;
  readonly bun?: string;
};

class MigrationFailed extends Error {
  constructor(message: string, cause: unknown) { super(`MIGRATE_FAILED ${message}`, { cause }); }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const links = { root: ".toodo", repos: "../.toodo/repos" } as const;

export const migrateRunnerHome = async (rollback: boolean, adapter?: MigrationAdapter): Promise<string> => {
  const home = adapter?.home ?? homedir();
  const fs = adapter?.fs ?? migrationFs;
  const os = process.platform;
  if (!adapter && os !== "darwin" && os !== "linux") throw new MigrationRefused(`unsupported platform ${os}`);
  const service = adapter?.service ?? systemMigrationService(os === "darwin" ? "darwin" : "linux", home, fs);
  const paths: MigrationPaths = {
    home, legacy: join(home, ".dori"), unified: join(home, ".toodo"),
    repos: join(home, "work/repos"), worktrees: join(home, "work/worktrees"),
    newRepos: join(home, ".toodo/repos"), newWorktree: join(home, ".toodo/worktree"),
  };
  const { legacy, unified, repos, worktrees, newRepos, newWorktree } = paths;
  const marker = join(unified, LAYOUT_MARKER);
  const store = openJournal(fs, paths);
  const artifacts = migrationArtifacts({ fs, service, bun: adapter?.bun }, paths);
  const recovery = store.read();
  const realDir = (path: string) => {
    if (!fs.stat(path)?.isDirectory()) throw new MigrationRefused(`${path} is not a real directory`);
  };
  const empty = (path: string) => {
    if (fs.stat(path)) throw new MigrationRefused(`${path} already exists`);
  };
  const noLanes = (root: string) => {
    const file = join(root, "runner", LANES_FILE);
    const stat = fs.stat(file);
    if (!stat) return;
    if (!stat.isFile()) throw new MigrationRefused(`${file} is not a regular file`);
    const keys = Object.keys(migrationObject(fs.read(file), LANES_FILE));
    if (keys.length) throw new MigrationRefused(`open lanes: ${keys.join(", ")}`);
  };
  const domainOf = (root: string) => {
    if (service.platform === "linux") return "";
    const file = join(root, DOMAIN);
    if (!fs.stat(file)?.isFile()) throw new MigrationRefused(`missing launchd domain ${file}`);
    const domain = fs.read(file).trim();
    if (!/^(gui|user)\/\d+$/.test(domain)) throw new MigrationRefused("invalid launchd domain");
    return domain;
  };
  const rename = (from: string, to: string) => {
    empty(to);
    fs.rename(from, to);
  };
  const undoMove = (from: string, to: string, written: "before" | "after") => {
    if (fs.stat(to)?.isDirectory() && (written === "before" || !fs.stat(from))) return;
    realDir(from);
    rename(from, to);
  };
  const undoLink = (path: string, target: string) => {
    if (fs.stat(path)?.isSymbolicLink() && fs.readlink(path) === target) fs.unlink(path);
  };
  const verify = async (root: string, domain: string, cursor?: number) => {
    const resolved = fs.resolveHome(home);
    if (resolved.root !== root || resolved.unified !== (root === unified)) {
      throw new MigrationRefused(`runner home did not resolve to the expected layout at ${root}`);
    }
    if (root === legacy) {
      realDir(legacy);
      realDir(repos);
    }
    await service.probe(join(root, "runner/bin/dori"));
    const current = fs.outboxCursor(join(root, "runner"));
    if (cursor !== undefined && current < cursor) {
      throw new MigrationFailed("runner outbox sequence went backwards", undefined);
    }
    await service.verifyOnline(domain);
  };
  const recover = async (saved: Journal, domain: string) => {
    let journal: Journal = { ...saved, status: "rolling-back" };
    store.write(journal);
    const undo = (step: MigrationStep, act: (written: "before" | "after") => void) => {
      const written = journal.steps[step];
      if (written === undefined || written === "undone") return;
      act(written);
      journal = { ...journal, steps: { ...journal.steps, [step]: "undone" } };
      store.write(journal);
    };
    undo("marker", () => {
      const stat = fs.stat(marker);
      if (!stat) return;
      if (stat.isFile() && stat.size === 0) fs.unlink(marker);
      else rename(marker, `${marker}.blocked-${saved.backup}`);
    });
    const root = fs.stat(unified)?.isDirectory() && !fs.stat(legacy)?.isDirectory() ? unified : legacy;
    const rewriteWasAttempted = journal.steps.rewrite === "before" || journal.steps.rewrite === "after";
    if (rewriteWasAttempted) undo("rewrite", () => artifacts.restore(root, saved.backup, true));
    else artifacts.restore(root, saved.backup, false);
    undo("repos-link", () => undoLink(repos, links.repos));
    undo("root-link", () => undoLink(legacy, links.root));
    const mode = journal.emptyWorktreesMode;
    undo("new-worktree", () => {
      if (fs.stat(newWorktree)?.isDirectory()) fs.rmdir(newWorktree);
    });
    undo("worktree", (written) => {
      if (mode === null) undoMove(newWorktree, worktrees, written);
      else if (!fs.stat(worktrees)) fs.mkdir(worktrees, { mode });
    });
    undo("repos", (written) => undoMove(newRepos, repos, written));
    undo("root", (written) => undoMove(unified, legacy, written));
    await service.start(domain);
    await verify(legacy, domain, saved.outboxCursor);
    store.write({ ...journal, status: "rolled-back" });
  };

  if (rollback) {
    if (!recovery || recovery.journal.status === "rolled-back") throw new MigrationRefused("no migration to roll back");
    realDir(join(recovery.root, "runner"));
    noLanes(recovery.root);
    const domain = domainOf(recovery.root);
    await service.preflight(domain);
    await service.stop(domain);
    await recover(recovery.journal, domain);
    return `MIGRATE_ROLLED_BACK ${legacy}`;
  }

  empty(unified);
  realDir(legacy);
  empty(join(legacy, LAYOUT_MARKER));
  if (recovery && recovery.journal.status !== "rolled-back") throw new MigrationRefused("unfinished migration; use --rollback");
  realDir(join(legacy, "runner"));
  realDir(join(legacy, "runner/bin"));
  noLanes(legacy);
  try {
    if (fs.resolveHome(home).root !== legacy || fs.resolveHome(home, (name) => name === "TOODO_HOME" ? unified : undefined).root !== unified) {
      throw new MigrationRefused("the active Toodo root is not the legacy runner home");
    }
    if (!adapter && (process.env.TOODO_HOME || process.env.DORI_HOME)) throw new MigrationRefused("unset TOODO_HOME and DORI_HOME");
  } catch (error) {
    if (error instanceof ToodoHomeRefused) throw new MigrationRefused(error.message);
    throw error;
  }
  realDir(join(home, "work"));
  realDir(repos);
  realDir(worktrees);
  empty(join(legacy, "repos"));
  empty(join(legacy, "worktree"));
  const plan = await artifacts.plan();
  const domain = domainOf(legacy);
  await service.preflight(domain);
  const idle = await service.notRunning(domain);
  if (idle.length) throw new MigrationRefused(`${idle.join("; ")}; fix the service before migrating`);
  const sandbox = renderLaneSandbox(service.platform === "darwin" ? macSandbox : linuxSandbox, "lane-sandbox");
  const ts = new Date((adapter?.now ?? Date.now)()).toISOString().replaceAll(":", "-");
  const backup = `pre-runner-migrate-${ts}`;
  let journal: Journal | undefined;
  try {
    await service.stop(domain);
    // Autopilot is paused by the operator; still check for a lane admitted before the service stopped.
    noLanes(legacy);
    const emptyMode = fs.entries(worktrees).length === 0 ? (fs.stat(worktrees)?.mode ?? 0o700) & 0o777 : null;
    const outboxCursor = fs.outboxCursor(join(legacy, "runner"));
    artifacts.backup(legacy, backup);
    journal = { version: 1, backup, outboxCursor, emptyWorktreesMode: emptyMode, changedKeys: plan.config?.changed ?? [], status: "migrating", steps: {} };
    store.write(journal);
    const step = (name: MigrationStep, act: () => void) => {
      if (!journal) throw new MigrationFailed("journal is missing", undefined);
      journal = { ...journal, steps: { ...journal.steps, [name]: "before" } };
      store.write(journal);
      act();
      journal = { ...journal, steps: { ...journal.steps, [name]: "after" } };
      store.write(journal);
    };
    step("root", () => rename(legacy, unified));
    step("root-link", () => fs.symlink(links.root, legacy));
    step("repos", () => rename(repos, newRepos));
    step("repos-link", () => fs.symlink(links.repos, repos));
    step("worktree", () => { if (emptyMode === null) rename(worktrees, newWorktree); else fs.rmdir(worktrees); });
    if (emptyMode !== null) step("new-worktree", () => fs.mkdir(newWorktree, { mode: 0o700 }));
    step("marker", () => fs.create(marker, ""));
    step("rewrite", () => artifacts.rewrite(plan, sandbox));
    await service.start(domain);
    await verify(unified, domain, journal.outboxCursor);
    store.write({ ...journal, status: "complete" });
    return `MIGRATE_COMPLETE ${unified}`;
  } catch (error) {
    try {
      if (journal) {
        await service.stop(domain);
        await recover(journal, domain);
      } else {
        await service.start(domain);
        await verify(legacy, domain);
      }
    } catch (rollbackError) {
      throw new MigrationFailed(`${message(error)}; rollback failed: ${message(rollbackError)}`, error);
    }
    throw new MigrationFailed(`${message(error)}; rolled back`, error);
  }
};
