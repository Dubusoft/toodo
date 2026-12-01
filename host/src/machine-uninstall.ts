// What `toodo uninstall` takes off this machine beyond the files of the install (host/src/install.ts uninstall): its
// toodo.dev registrations, the Dori runner another supervisor installed here, and any process of either still running.
// - This machine's toodo.dev sign-in (remote-access.json in the data directory) and the toodo.dev link of a runner here
//   (~/.dori/runner/relay/link.json, from `dori runner relay-link`) are each a machine on the owner's account page; each
//   is signed out with its own machine token, so no server needs to run for it.
// - A runner installed here as a worker of a supervisor (`dori runner install`, or a pasted enrollment from Settings >
//   Machines & accounts > Add a computer) runs as the systemd user unit dori-runner.service, the launchd agent
//   com.dori.runner, or in an hc terminal (`.dori/runner/bin/dori.js runner serve` from the home directory); it is stopped
//   and removed with ~/.dori/runner, as `dori runner remove` does over ssh (dori/skills/dori-mode/scripts/src/runner/
//   remove.ts). hc's core and its autostart stay: hc stays, and stopping its core ends every terminal in it.
// - The local runner of a Toodo install is the supervisor's child in Toodo's service and stops with it; its keys in
//   ~/.dori/runner belong with Dori's state in ~/.dori, which only --purge deletes.
// - Runners this machine's supervisor installed on other machines are never removed from here: their labels are read
//   from Dori's state so the owner learns they keep running there.
import { existsSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

import { STATE_FILE as REMOTE_STATE_FILE } from "./remote/remote-access.ts";
import type { Deps } from "./install.ts";

/** The worker runner's systemd user unit and launchd label (runner/service.ts RUNNER_UNIT, runner/install.ts RUNNER_LAUNCHD_LABEL). */
export const RUNNER_UNIT = "dori-runner.service";
export const RUNNER_LAUNCHD_LABEL = "com.dori.runner";
/** The one-shot launchd job of Dori's automatic update on macOS (auto-update.ts AUTO_UPDATE_UNIT); it stays loaded once run. */
const AUTO_UPDATE_JOB = "dori-auto-update";
/** The runner's own command of a worker install, relative to the home directory (runner/install.ts). */
const WORKER_RUNNER = join(".dori", "runner", "bin", "dori.js");
/** The supervisor's records of runners on other machines (runner/machines.ts, runner/endpoints.ts); `local` is its own. */
const REMOTE_RUNNER_FILES = ["runner-machines.json", "runner-endpoints.json"];
const LOCAL_RUNNER = "local";
const STOP_TRIES = 50;

export const runnerDir = (home: string): string => join(home, ".dori", "runner");

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type MachineLink = { readonly service: string; readonly machineToken: string; readonly handle: string };

const readLink = (path: string): MachineLink | undefined => {
  if (!existsSync(path)) return undefined;
  const value = JSON.parse(readFileSync(path, "utf8")) as Partial<MachineLink>;
  return typeof value.service === "string" && typeof value.machineToken === "string" && typeof value.handle === "string" ? value as MachineLink : undefined;
};

/**
 * Signs the machine of the link in `path` out of its toodo.dev account and deletes the file. A token the service no
 * longer knows (401) is signed out already. When the service cannot be asked, the file stays, so a later run can try
 * again, and the line returned says how to remove the machine on the account page.
 */
export const forgetLink = async (d: Deps, path: string, what: string): Promise<string | undefined> => {
  let link: MachineLink | undefined;
  try {
    link = readLink(path);
  } catch (e) {
    return `toodo: ${path} could not be read (${message(e)}); ${what} may still be listed on your toodo.dev account page`;
  }
  if (link === undefined) return undefined;
  try {
    const response = await d.fetch(new URL("/api/v1/remote/forget", link.service).href, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${link.machineToken}` },
      body: "{}",
    });
    if (!response.ok && response.status !== 401) throw new Error(`${link.service} answered HTTP ${response.status}`);
  } catch (e) {
    return `toodo: ${what} was not signed out of ${link.service} (${message(e)}); remove it on your account page there (${link.handle}), or run toodo uninstall again`;
  }
  rmSync(path, { force: true });
  d.log(`Signed ${what} out of ${link.service} (${link.handle})`);
  return undefined;
};

/** Signs this machine's Toodo out of toodo.dev (`dataDir`'s remote-access.json); the line to print when it could not. */
export const forgetRemoteAccess = (d: Deps, dataDir: string): Promise<string | undefined> =>
  forgetLink(d, join(dataDir, REMOTE_STATE_FILE), "this machine");

/** The pid and command line of each process of this user. */
const processes = async (d: Deps): Promise<{ readonly pid: number; readonly args: string }[]> => {
  const ran = await d.run(["ps", "-ww", "-U", String(d.uid), "-o", "pid=,args="]);
  if (ran.code !== 0) return [];
  return ran.out.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), args: match[2] ?? "" }] : [];
  });
};

/** The working directory of `pid`, or undefined when it cannot be read. */
const cwdOf = async (d: Deps, pid: number): Promise<string | undefined> => {
  if (d.platform === "linux") {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return undefined;
    }
  }
  const ran = await d.run(["lsof", "-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
  return ran.out.split("\n").find((line) => line.startsWith("n"))?.slice(1);
};

/**
 * The processes left of this install: any that runs from the release in `lib` (the supervisor or its local runner,
 * when the service did not take them down), and the worker runner of `home`, by its absolute path or, in an hc
 * terminal, by the relative one from `home`.
 */
export const leftovers = async (d: Deps, home: string, lib: string): Promise<{ readonly pid: number; readonly args: string }[]> => {
  const found = [];
  // A process reports its working directory with symbolic links resolved (/var is /private/var on macOS).
  const homes = [home, existsSync(home) ? realpathSync(home) : home];
  for (const proc of await processes(d)) {
    if (proc.pid === process.pid) continue;
    if (proc.args.includes(`${lib}/`)) found.push(proc);
    else if (proc.args.includes(`${join(home, WORKER_RUNNER)} runner serve`)) found.push(proc);
    else if (new RegExp(`(^|\\s)${WORKER_RUNNER.replace(/\./g, "\\.")} runner serve`).test(proc.args) && homes.includes((await cwdOf(d, proc.pid)) ?? "")) found.push(proc);
  }
  return found;
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Stops the processes `leftovers` finds: SIGTERM, up to 5 s, then SIGKILL. Returns those still running after that. */
export const stopLeftovers = async (d: Deps, home: string, lib: string): Promise<{ readonly pid: number; readonly args: string }[]> => {
  const found = await leftovers(d, home, lib);
  for (const { pid, args } of found) {
    d.log(`Stopping ${args} (pid ${pid})`);
    try { process.kill(pid, "SIGTERM"); } catch { /* gone already */ }
  }
  for (let i = 0; i < STOP_TRIES && found.some(({ pid }) => alive(pid)); i++) await d.sleep(100);
  for (const { pid } of found) if (alive(pid)) try { process.kill(pid, "SIGKILL"); } catch { /* gone already */ }
  await d.sleep(100);
  return leftovers(d, home, lib);
};

/**
 * Stops and removes the worker runner of this machine, when one is installed: its unit or agent, its toodo.dev link,
 * and ~/.dori/runner. `unitDir` is the systemd user unit directory, `agentDir` ~/Library/LaunchAgents. Returns the
 * paths removed and the lines to print for what could not be done.
 */
export const removeWorkerRunner = async (d: Deps, home: string, unitDir: string, agentDir: string): Promise<{ removed: string[]; problems: string[] }> => {
  const removed: string[] = [];
  const problems: string[] = [];
  const dir = runnerDir(home);
  const unit = join(unitDir, RUNNER_UNIT);
  const plist = join(agentDir, `${RUNNER_LAUNCHD_LABEL}.plist`);
  if (![unit, plist, join(home, WORKER_RUNNER)].some((path) => existsSync(path))) return { removed, problems };
  d.log("Removing the Dori runner installed on this machine");
  if (existsSync(unit)) {
    await d.run(["systemctl", "--user", "disable", "--now", RUNNER_UNIT]);
    rmSync(unit, { force: true });
    removed.push(unit);
    await d.run(["systemctl", "--user", "daemon-reload"]);
  }
  if (existsSync(plist)) {
    const recorded = existsSync(join(dir, "launchd-domain")) ? readFileSync(join(dir, "launchd-domain"), "utf8").trim() : "";
    for (const domain of new Set([recorded, `gui/${d.uid}`, `user/${d.uid}`].filter(Boolean))) await d.run(["launchctl", "bootout", `${domain}/${RUNNER_LAUNCHD_LABEL}`]);
    rmSync(plist, { force: true });
    removed.push(plist);
  }
  const problem = await forgetLink(d, join(dir, "relay", "link.json"), "the Dori runner on this machine");
  if (problem !== undefined) problems.push(problem);
  if (problem === undefined && existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return { removed, problems };
};

/** Unloads Dori's update job, which a finished automatic update leaves loaded in launchd on macOS. */
export const unloadUpdateJob = async (d: Deps): Promise<void> => {
  if (d.platform === "darwin") for (const domain of [`gui/${d.uid}`, `user/${d.uid}`]) await d.run(["launchctl", "bootout", `${domain}/${AUTO_UPDATE_JOB}`]);
};

/** Dori's state directory: config.json's `stateDir` (`~` for the home directory), else ~/.dori/state. */
const stateDir = (home: string): string => {
  const config = join(home, ".dori", "config.json");
  try {
    const value = (JSON.parse(readFileSync(config, "utf8")) as { stateDir?: unknown }).stateDir;
    if (typeof value === "string" && value !== "") return value.startsWith("~/") ? join(home, value.slice(2)) : value === "~" ? home : value;
  } catch { /* no config, or not JSON: the default */ }
  return join(home, ".dori", "state");
};

/** The labels of the runners this machine's supervisor installed on other machines, from Dori's state. */
export const remoteRunners = (home: string): string[] => {
  const dir = stateDir(home);
  const labels = new Set<string>();
  for (const file of REMOTE_RUNNER_FILES) {
    try {
      for (const label of Object.keys(JSON.parse(readFileSync(join(dir, file), "utf8")) as object)) if (label !== LOCAL_RUNNER) labels.add(label);
    } catch { /* no such record */ }
  }
  return [...labels].sort();
};
