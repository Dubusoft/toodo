import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveToodoHome, type ToodoRoot } from "../../../../../../server/src/home/root.ts";
import { isRecord } from "../guards.ts";
import { writeFileAtomic } from "../durable-write.ts";
import { RUNNER_FILE_MODE } from "./fs-safety.ts";

const homePath = (value: string, home: string): string =>
  value.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home);

/**
 * Rewrites every path in a runner-config.json object that names `legacy` (spelled with `~` or `$HOME` or in full) to the
 * same path under `root`, and returns the keys it changed. Only the paths the runner reads are touched: the placement
 * roots, the head of `agents.sandboxed` and `sandboxCheck`, `allowedRoots`, `workspaces`, grant paths, and the head and
 * cwd of each host command.
 */
const rewritePaths = (config: Record<string, unknown>, home: string, legacy: string, root: string): string[] => {
  const changed = new Set<string>();
  const path = (key: string, value: unknown): unknown => {
    if (typeof value !== "string") return value;
    const full = homePath(value, home);
    if (full !== legacy && !full.startsWith(`${legacy}/`)) return value;
    changed.add(key);
    return root + full.slice(legacy.length);
  };
  const head = (key: string, value: unknown): unknown =>
    Array.isArray(value) ? value.map((entry: unknown, index) => index === 0 ? path(key, entry) : entry) : value;
  for (const key of ["reposRoot", "worktreeRoot"]) {
    if (Object.hasOwn(config, key)) config[key] = path(key, config[key]);
  }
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
  return [...changed];
};

/**
 * `dori runner normalize-config`, which `dori runner install` runs once the new bundle is in place: on a host whose
 * `~/.dori` is only a symlink to the resolved Toodo root, the paths in runner-config.json that still name `~/.dori` are
 * rewritten to that root, so the runner keeps working once the symlink is deleted. A root that is a real `~/.dori`
 * directory is never touched, nor is a file that is not a JSON object. Returns the line to print, or "" when nothing
 * changed.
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
  const config: unknown = JSON.parse(text);
  if (!isRecord(config)) throw new Error(`${file} must hold a JSON object`);
  const changed = rewritePaths(config, home, legacy, root.root);
  if (changed.length === 0) return "";
  writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`, RUNNER_FILE_MODE);
  return `RUNNER_CONFIG_NORMALIZED ${file} ${changed.join(",")}`;
};
