import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRunnerFile } from "./fs-safety.ts";

/**
 * The web live view's settings (supervise-worker.ts, web-terminal.ts). Its `hcMachines` maps a runner label to the
 * machine name this host's hc knows that runner's host by, so a lane on it is attached as `<machine>/tN`; a runner
 * without one is watched through its runner's screen reads. `dori runner install` writes the entry, remove drops it.
 */
export const WEB_TERMINAL_FILE = "web-terminal.json";

const readFile = (stateDir: string): Record<string, unknown> => {
  const path = join(stateDir, WEB_TERMINAL_FILE);
  if (!existsSync(path)) return {};
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
};

const machinesOf = (file: Record<string, unknown>): Record<string, string> => {
  const raw = file.hcMachines;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
};

/** runner label -> hc machine name, as the file holds it now. */
export const readHcMachines = (stateDir: string): Record<string, string> => machinesOf(readFile(stateDir));

/** Atomically writes `hcMachines`, keeping the file's other keys; mode 0600. */
const writeMachines = (stateDir: string, file: Record<string, unknown>, machines: Record<string, string>): void => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeRunnerFile(join(stateDir, WEB_TERMINAL_FILE), `${JSON.stringify({ ...file, hcMachines: machines }, null, 2)}\n`);
};

/** Sets one runner's hc machine, keeping the other runners and keys. */
export const writeHcMachine = (stateDir: string, runner: string, machine: string): void => {
  const file = readFile(stateDir);
  writeMachines(stateDir, file, { ...machinesOf(file), [runner]: machine });
};

/** Drops one runner's hc machine, keeping the rest; no file or no entry is a no-op. */
export const removeHcMachine = (stateDir: string, runner: string): void => {
  const file = readFile(stateDir);
  const { [runner]: gone, ...rest } = machinesOf(file);
  if (gone === undefined) return;
  writeMachines(stateDir, file, rest);
};
