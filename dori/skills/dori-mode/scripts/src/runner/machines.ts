import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRunnerFile } from "./fs-safety.ts";
import { LABEL_PATTERN } from "./protocol.ts";

export const RUNNER_MACHINES_FILE = "runner-machines.json";
/**
 * label -> how `dori runner install` last deployed that runner: "ssh" (a service unit, scheduled task or launchd agent)
 * or "hc" (the kept hc terminal). Its own file: runner-machines.json holds only `install <target>` machines, and
 * runner-endpoints.json is read strictly by older supervisors.
 */
export const RUNNER_TRANSPORTS_FILE = "runner-transports.json";

export type InstallTransport = "ssh" | "hc";

const USER = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$|^\[[0-9A-Fa-f:.]+\]$/;

/** `user@host`, `host` or `[v6]`; throws on empty input, whitespace, a leading `-` (an ssh option) or a malformed part. */
export const parseInstallTarget = (raw: string): { target: string; host: string } => {
  const at = raw.lastIndexOf("@");
  const user = at < 0 ? undefined : raw.slice(0, at);
  const host = at < 0 ? raw : raw.slice(at + 1);
  if (!raw || (user !== undefined && !USER.test(user)) || !HOST.test(host)) throw new Error(`RUNNER_TARGET_INVALID ${JSON.stringify(raw)}`);
  return { target: raw, host };
};

/** A LABEL_PATTERN-safe slug of the host part: 100.64.1.2 -> 100-64-1-2, mini.lan -> mini-lan. */
export const labelFromHost = (host: string): string => {
  const label = host.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!LABEL_PATTERN.test(label)) throw new Error(`RUNNER_TARGET_INVALID cannot derive a label from ${JSON.stringify(host)}; pass --label`);
  return label;
};

/** A label -> string state file: entries with a bad label or a value `accept` refuses are dropped; a bad file reads as empty. */
const readLabels = <T extends string>(stateDir: string, file: string, accept: (value: unknown) => value is T): Record<string, T> => {
  const path = join(stateDir, file);
  if (!existsSync(path)) return {};
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((e): e is [string, T] => LABEL_PATTERN.test(e[0]) && accept(e[1])));
  } catch {
    return {};
  }
};

/** Atomically writes the whole file; mode 0600. */
const writeLabels = (stateDir: string, file: string, labels: Record<string, string>): void => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeRunnerFile(join(stateDir, file), `${JSON.stringify(labels, null, 2)}\n`);
};

/** Atomically drops one label, keeping the others; no file or no entry is a no-op. */
const removeLabel = <T extends string>(stateDir: string, file: string, accept: (value: unknown) => value is T, label: string): void => {
  const { [label]: gone, ...rest } = readLabels(stateDir, file, accept);
  if (gone !== undefined) writeLabels(stateDir, file, rest);
};

const isTarget = (value: unknown): value is string => typeof value === "string" && value !== "";
const isTransport = (value: unknown): value is InstallTransport => value === "ssh" || value === "hc";

/** label -> ssh target of machines installed by `dori runner install <target>`; supervisor state, not config. A bad file reads as empty. */
export const readRunnerMachines = (stateDir: string): Record<string, string> => readLabels(stateDir, RUNNER_MACHINES_FILE, isTarget);

/** Atomically add or replace one label, keeping the others; mode 0600. */
export const writeRunnerMachine = (stateDir: string, label: string, target: string): void => {
  writeLabels(stateDir, RUNNER_MACHINES_FILE, { ...readRunnerMachines(stateDir), [label]: target });
};

/** Atomically drop one label, keeping the others; no file or no entry is a no-op. */
export const removeRunnerMachine = (stateDir: string, label: string): void => {
  removeLabel(stateDir, RUNNER_MACHINES_FILE, isTarget, label);
};

/** Records how installRunner just deployed `label`, keeping the other labels. */
export const writeRunnerTransport = (stateDir: string, label: string, transport: InstallTransport): void => {
  writeLabels(stateDir, RUNNER_TRANSPORTS_FILE, { ...readLabels(stateDir, RUNNER_TRANSPORTS_FILE, isTransport), [label]: transport });
};

export const removeRunnerTransport = (stateDir: string, label: string): void => {
  removeLabel(stateDir, RUNNER_TRANSPORTS_FILE, isTransport, label);
};

/**
 * How `dori runner install`, `upgrade` and `remove` reach `label`: as its last install recorded. A runner installed
 * before transports were recorded is hc's when this host's hc knows its label (`hcNames`, `hc machine ls`): until then
 * only hc-transport installs added a machine there, while every install now adds one for the web live view.
 */
export const installedTransport = (stateDir: string, label: string, hcNames: ReadonlySet<string>): InstallTransport =>
  readLabels(stateDir, RUNNER_TRANSPORTS_FILE, isTransport)[label] ?? (hcNames.has(label) ? "hc" : "ssh");
