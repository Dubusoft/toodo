// The names the owner gives machines in the web app (MACHINES > a machine's menu > Rename): label -> name, supervisor
// state beside runner-machines.json. A name is only what the owner sees and may call the machine by: the label stays
// the machine's id in the registry, the runner's key, the hub, placement and the workspaces set to live there, so a
// rename touches no open lane. `dori status` and the status panel show the name, and `--machine` takes it
// (commands/context.ts) as well as the label.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { MACHINE_NAME_LIMIT } from "../../../../../src/lib/machines.ts";
import { writeRunnerFile } from "./runner/fs-safety.ts";

export const MACHINE_NAMES_FILE = "machine-names.json";

/** C0 and C1 control characters, which a name shown on one line never holds. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** `name` trimmed, or why it cannot be a machine's name. */
export const checkMachineName = (name: string): { name: string } | { error: string } => {
  const trimmed = name.trim();
  if (CONTROL.test(trimmed)) return { error: "a machine's name cannot hold control characters" };
  if ([...trimmed].length > MACHINE_NAME_LIMIT) return { error: `a machine's name is at most ${MACHINE_NAME_LIMIT} characters` };
  return { name: trimmed };
};

/** label -> name; a missing or bad file, and an entry that is no name, read as none. */
export const readMachineNames = (stateDir: string): Record<string, string> => {
  const path = join(stateDir, MACHINE_NAMES_FILE);
  if (!existsSync(path)) return {};
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => {
      if (typeof e[1] !== "string") return false;
      const checked = checkMachineName(e[1]);
      return "name" in checked && checked.name === e[1] && e[1] !== "";
    }));
  } catch {
    return {};
  }
};

/** Atomically sets `label`'s name, or drops it for `undefined`, keeping the others; mode 0600. Dropping no name is a no-op. */
export const writeMachineName = (stateDir: string, label: string, name: string | undefined): void => {
  const { [label]: old, ...rest } = readMachineNames(stateDir);
  if (name === undefined && old === undefined) return;
  const next = name === undefined ? rest : { ...rest, [label]: name };
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeRunnerFile(join(stateDir, MACHINE_NAMES_FILE), `${JSON.stringify(next, null, 2)}\n`);
};

/** The label of the machine named `value` (case-insensitively), or `value` itself when no machine has that name. */
export const machineLabelOf = (stateDir: string, value: string): string => {
  const wanted = value.toLowerCase();
  return Object.entries(readMachineNames(stateDir)).find(([, name]) => name.toLowerCase() === wanted)?.[0] ?? value;
};
