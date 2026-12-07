import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveToodoHome, type ToodoRoot } from "../../../../../../server/src/home/root.ts";
import { isRecord } from "../guards.ts";
import { writeFileAtomic } from "../durable-write.ts";
import { RUNNER_FILE_MODE } from "./fs-safety.ts";

export class MigrationRefused extends Error {
  constructor(readonly reason: string) { super(`MIGRATE_REFUSED ${reason}`); }
}

export const migrationObject = (text: string, file: string): Record<string, unknown> => {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new MigrationRefused(`${file} is not valid JSON`);
  }
  if (!isRecord(value)) throw new MigrationRefused(`${file} must hold a JSON object`);
  return value;
};

export type MigrationPaths = {
  readonly home: string;
  readonly legacy: string;
  readonly unified: string;
  readonly repos: string;
  readonly worktrees: string;
  readonly newRepos: string;
  readonly newWorktree: string;
};

const homePath = (value: string, home: string): string =>
  value.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home);

export const migrateConfig = (text: string, p: MigrationPaths) => {
  const config = migrationObject(text, "runner-config.json");
  const changed = new Set<string>();
  for (const [key, old] of [["reposRoot", p.repos], ["worktreeRoot", p.worktrees]] as const) {
    if (!Object.hasOwn(config, key)) continue;
    const value = config[key];
    if (typeof value !== "string" || homePath(value, p.home).replace(/\/+$/, "") !== old) {
      throw new MigrationRefused(`config ${key}=${JSON.stringify(value)}`);
    }
    delete config[key];
    changed.add(key);
  }
  const prefixes = [[p.repos, p.newRepos], [p.worktrees, p.newWorktree], [p.legacy, p.unified]] as const;
  const path = (key: string, value: unknown): unknown => {
    if (typeof value !== "string") return value;
    const full = homePath(value, p.home);
    for (const [old, next] of prefixes) {
      if (full !== old && !full.startsWith(`${old}/`)) continue;
      changed.add(key);
      return next + full.slice(old.length);
    }
    return value;
  };
  const head = (key: string, value: unknown): unknown =>
    Array.isArray(value) ? value.map((entry: unknown, index) => index === 0 ? path(key, entry) : entry) : value;
  if (isRecord(config.agents) && Object.hasOwn(config.agents, "sandboxed")) {
    config.agents.sandboxed = head("agents.sandboxed[0]", config.agents.sandboxed);
  }
  if (Object.hasOwn(config, "sandboxCheck")) config.sandboxCheck = head("sandboxCheck[0]", config.sandboxCheck);
  if (Array.isArray(config.allowedRoots)) config.allowedRoots = config.allowedRoots.map((entry: unknown) => path("allowedRoots", entry));
  if (isRecord(config.workspaces)) {
    for (const [name, entry] of Object.entries(config.workspaces)) config.workspaces[name] = path("workspaces", entry);
  }
  if (isRecord(config.grants)) {
    for (const grant of Object.values(config.grants)) {
      if (!isRecord(grant)) continue;
      for (const kind of ["read", "write"]) {
        const entries = grant[kind];
        if (Array.isArray(entries)) grant[kind] = entries.map((entry: unknown) => path("grants", entry));
      }
    }
  }
  if (isRecord(config.hostCommands)) {
    for (const command of Object.values(config.hostCommands)) {
      if (!isRecord(command)) continue;
      if (Object.hasOwn(command, "argv")) command.argv = head("hostCommands", command.argv);
      if (Object.hasOwn(command, "cwd")) command.cwd = path("hostCommands", command.cwd);
    }
  }
  return {
    text: changed.size === 0 ? text : `${JSON.stringify(config, null, 2)}\n`,
    changed: [...changed],
  };
};

/**
 * `dori runner normalize-config`, which `dori runner install` runs once the new bundle is in place: on a host whose
 * `~/.dori` is only a symlink to the resolved Toodo root, the paths in runner-config.json that still name `~/.dori` are
 * rewritten to that root (migrateConfig), so the runner keeps working once the symlink is deleted. A root that is a real
 * `~/.dori` directory (a host not migrated yet) is never touched. Returns the line to print, or "" when nothing changed.
 */
export const normalizeRunnerConfig = (home: string, root: Pick<ToodoRoot, "root" | "real" | "runner"> = resolveToodoHome(home)): string => {
  const legacy = join(home, ".dori");
  if (root.root === legacy || lstatSync(legacy, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return "";
  let target: string;
  try { target = realpathSync(legacy); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  if (target !== root.real) return "";
  const file = join(root.runner, "runner-config.json");
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  const migrated = migrateConfig(text, {
    home, legacy, unified: root.root,
    repos: join(legacy, "repos"), worktrees: join(legacy, "worktree"), newRepos: join(root.root, "repos"), newWorktree: join(root.root, "worktree"),
  });
  if (migrated.changed.length === 0) return "";
  writeFileAtomic(file, migrated.text, RUNNER_FILE_MODE);
  return `RUNNER_CONFIG_NORMALIZED ${file} ${migrated.changed.join(",")}`;
};
