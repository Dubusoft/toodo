// What `toodo uninstall` takes off this machine beyond the files of the install (host/src/install.ts uninstall): its
// toodo.dev registrations, the Dori runner another supervisor installed here, and any process of either still running.
// - This machine's toodo.dev sign-in (remote-access.json in the data directory) and the toodo.dev link of a runner here
//   (runner/relay/link.json in the Toodo root, from `dori runner relay-link`) are each a machine on the owner's account page; each
//   is signed out with its own machine token, so no server needs to run for it.
// - A runner installed here as a worker of a supervisor (`dori runner install`, or a pasted enrollment from Settings >
//   Dori > Add a computer) runs as the systemd user unit dori-runner.service, the launchd agent
//   com.dori.runner, or in an hc terminal (`.dori/runner/bin/dori.js runner serve` from the home directory); it is stopped
//   and removed with the Toodo root's runner/, as `dori runner remove` does over ssh (dori/skills/dori-mode/scripts/src/runner/
//   remove.ts). hc's core and its autostart stay: hc stays, and stopping its core ends every terminal in it.
// - The local runner of a Toodo install is the supervisor's child in Toodo's service and stops with it; its keys in
//   the Toodo root's runner/ belong with Dori's state in that root, which only --purge deletes.
// - Runners this machine's supervisor installed on other machines (their labels in Dori's state) are removed there with
//   `dori runner remove --force` of the release, before it goes: over ssh as its service, or over this host's hc from
//   its kept terminal (dori/skills/dori-mode/scripts/src/runner/remove.ts). One that cannot be reached is named with
//   what is left of it and the commands that take it off on that machine, and the rest of the uninstall goes on.
import { existsSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

import { RUNNER_LAUNCHD_LABEL, RUNNER_UNIT } from "../../dori/skills/dori-mode/scripts/src/runner/unit-names.ts";
import { resolveToodoHome, RUNNER_DIR_PS1, RUNNER_DIR_SH, type Variable } from "../../server/src/home/root.ts";
import { STATE_FILE as REMOTE_STATE_FILE } from "./remote/remote-access.ts";
import type { Deps } from "./install/lifecycle.ts";
import { errorMessage } from "./util.ts";

/** The one-shot launchd job of Dori's automatic update on macOS (auto-update.ts AUTO_UPDATE_UNIT); it stays loaded once run. */
const AUTO_UPDATE_JOB = "dori-auto-update";
/** Its Windows counterpart, a one-shot scheduled task (auto-update.ts AUTO_UPDATE_TASK); it deletes itself once it ran. */
const AUTO_UPDATE_TASK = "\\toodo\\toodo-update";
/** The runner's own command of a worker install, under its runner directory (runner/install.ts). */
const WORKER_RUNNER = join("bin", "dori.js");
/** The same command as an hc terminal runs it, relative to the home directory, under either name of the Toodo root. */
const WORKER_RUNNER_RELATIVE = /(^|\s)\.(dori|toodo)\/runner\/bin\/dori\.js runner serve/;
/** The supervisor's records of runners on other machines (runner/machines.ts, runner/endpoints.ts); `local` is its own. */
const REMOTE_RUNNER_FILES = ["runner-machines.json", "runner-endpoints.json"];
const LOCAL_RUNNER = "local";
const STOP_TRIES = 50;

/** `runner/` in the Toodo root of `home` (resolveToodoHome: ~/.dori/runner on an install from before the move). */
const runnerDir = (home: string, variable?: Variable): string => resolveToodoHome(home, variable).runner;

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
    return `toodo: ${path} could not be read (${errorMessage(e)}); ${what} may still be listed on your toodo.dev account page`;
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
    return `toodo: ${what} was not signed out of ${link.service} (${errorMessage(e)}); remove it on your account page there (${link.handle}), or run toodo uninstall again`;
  }
  rmSync(path, { force: true });
  d.log(`Signed ${what} out of ${link.service} (${link.handle})`);
  return undefined;
};

/** Signs this machine's Toodo out of toodo.dev (`dataDir`'s remote-access.json); the line to print when it could not. */
export const forgetRemoteAccess = (d: Deps, dataDir: string): Promise<string | undefined> =>
  forgetLink(d, join(dataDir, REMOTE_STATE_FILE), "this machine");

/**
 * Windows has no `ps`: this lists every process as `<pid> <command line>` from Win32_Process, as Dori's process table
 * does (session-id.ts WIN32_PROC_TABLE). Windows withholds other users' command lines, so those come out empty and are
 * skipped, which keeps the listing to this user's processes in practice.
 */
const WIN32_PROCESSES = [
  "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.CommandLine }",
];

/** The pid and command line of each process of this user. */
const processes = async (d: Deps): Promise<{ readonly pid: number; readonly args: string }[]> => {
  const windows = d.platform === "win32";
  const ran = await d.run(windows ? WIN32_PROCESSES : ["ps", "-ww", "-U", String(d.uid), "-o", "pid=,args="]);
  if (ran.code !== 0) return [];
  return ran.out.split(windows ? /\r?\n/ : "\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match && !(windows && match[2]?.trim() === "") ? [{ pid: Number(match[1]), args: match[2] ?? "" }] : [];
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
  // No working directory of a Windows process can be read from outside it.
  if (d.platform === "win32") return undefined;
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
    if (proc.args.includes(`${lib}/`) || (d.platform === "win32" && proc.args.includes(`${lib}\\`))) found.push(proc);
    else if (proc.args.includes(`${join(runnerDir(home, (name) => d.env[name]), WORKER_RUNNER)} runner serve`)) found.push(proc);
    else if (WORKER_RUNNER_RELATIVE.test(proc.args) && homes.includes((await cwdOf(d, proc.pid)) ?? "")) found.push(proc);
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
 * and the Toodo root's runner/. `unitDir` is the systemd user unit directory, `agentDir` ~/Library/LaunchAgents. Returns the
 * paths removed and the lines to print for what could not be done.
 */
export const removeWorkerRunner = async (d: Deps, home: string, unitDir: string, agentDir: string): Promise<{ removed: string[]; problems: string[] }> => {
  const removed: string[] = [];
  const problems: string[] = [];
  const dir = runnerDir(home, (name) => d.env[name]);
  const unit = join(unitDir, RUNNER_UNIT);
  const plist = join(agentDir, `${RUNNER_LAUNCHD_LABEL}.plist`);
  if (![unit, plist, join(dir, WORKER_RUNNER)].some((path) => existsSync(path))) return { removed, problems };
  d.log("Removing the Dori runner installed on this machine");
  // A Windows runner runs as the logon task \dori\dori-runner; its own uninstaller ends the task and the runner tree
  // before the directory goes.
  const windowsUninstall = join(dir, "bin", "uninstall.ps1");
  if (d.platform === "win32" && existsSync(windowsUninstall)) {
    const ran = await d.run(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", windowsUninstall]);
    if (ran.code !== 0) {
      problems.push(`toodo: ${windowsUninstall} failed (exit ${ran.code}): ${ran.out.trim()}; ${dir} stays`);
      return { removed, problems };
    }
  }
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

/**
 * Unloads Dori's update job, which a finished automatic update leaves loaded in launchd on macOS, and deletes the
 * Windows task of one that never got to delete itself.
 */
export const unloadUpdateJob = async (d: Deps): Promise<void> => {
  if (d.platform === "darwin") for (const domain of [`gui/${d.uid}`, `user/${d.uid}`]) await d.run(["launchctl", "bootout", `${domain}/${AUTO_UPDATE_JOB}`]);
  if (d.platform === "win32") await d.run(["schtasks.exe", "/Delete", "/TN", AUTO_UPDATE_TASK, "/F"]);
};

/** Dori's state directory: config.json's `stateDir` (`~` for the home directory), else `state/` in the Toodo root. */
const stateDir = (home: string): string => {
  const root = resolveToodoHome(home);
  const config = root.config;
  try {
    const value = (JSON.parse(readFileSync(config, "utf8")) as { stateDir?: unknown }).stateDir;
    if (typeof value === "string" && value !== "") return value.startsWith("~/") ? join(home, value.slice(2)) : value === "~" ? home : value;
  } catch { /* no config, or not JSON: the default */ }
  return root.state;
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

/** Dori's CLI and how it runs: the install's bun and PATH (install.ts DoriSetup), and the release's cli.ts. */
type DoriCommand = { readonly bun: string; readonly path: string; readonly cli: string };

/** What is left of the runner `label` that could not be removed, why, and the commands that take it off on its machine. */
const leftBehind = (label: string, why: string): string => [
  `toodo: the Dori runner on ${label} was not removed (${why}). Left there: its service (dori-runner.service, the launchd agent com.dori.runner, or the scheduled task \\dori\\dori-runner) or its hc terminal ${label}/dori-runner, the Toodo root's runner/ with its keys, and its toodo.dev link. To take it off on ${label}:`,
  `  Linux:   systemctl --user disable --now dori-runner.service; rm -f ~/.config/systemd/user/dori-runner.service; ${RUNNER_DIR_SH}; rm -rf "$R"`,
  `  macOS:   launchctl bootout gui/$(id -u)/com.dori.runner; rm -f ~/Library/LaunchAgents/com.dori.runner.plist; ${RUNNER_DIR_SH}; rm -rf "$R"`,
  `  Windows: Unregister-ScheduledTask -TaskPath '\\dori\\' -TaskName 'dori-runner' -Confirm:$false; ${RUNNER_DIR_PS1}; Remove-Item -Recurse -Force $R`,
  `  hc:      hc kill ${label}/dori-runner on this machine (or stop its runner/bin/dori.js runner serve there), then there: ${RUNNER_DIR_SH}; rm -rf "$R"`,
  "  A runner linked to toodo.dev stays on the account page until it is removed there.",
].join("\n");

/**
 * Removes each runner of `labels` from its machine with `dori runner remove --force` (open lanes on it do not stop an
 * uninstall). Returns the labels removed and the lines to print for the others, each with what is left there and how to
 * take it off; without `dori` (an install whose Dori was never set up) nothing can reach them.
 */
export const removeRemoteRunners = async (d: Deps, labels: readonly string[], dori: DoriCommand | undefined): Promise<{ removed: string[]; problems: string[] }> => {
  const removed: string[] = [];
  const problems: string[] = [];
  for (const label of labels) {
    if (dori === undefined) {
      problems.push(leftBehind(label, "Dori is not set up in this install, so nothing here can reach it"));
      continue;
    }
    d.log(`Removing the Dori runner on ${label}`);
    const ran = await d.run(["env", `PATH=${dori.path}`, dori.bun, dori.cli, "runner", "remove", "--force", label]);
    const lines = ran.out.split("\n").map((line) => line.trim()).filter(Boolean);
    for (const line of lines) d.log(`  ${line}`);
    const done = lines.find((line) => line.startsWith(`RUNNER_REMOVED runner=${label}`));
    if (ran.code === 0 && done !== undefined && !done.includes("local-only")) {
      removed.push(label);
      const kept = lines.find((line) => line.startsWith("RUNNER_LINK_KEPT "));
      if (kept !== undefined) problems.push(`toodo: the runner on ${label} was removed, but ${kept.replace(/^RUNNER_LINK_KEPT runner=\S+ /, "")}`);
      continue;
    }
    // A runner added by a pasted command or linked over toodo.dev has no saved machine: Dori forgot it here only.
    const why = done !== undefined ? "no ssh or hc machine is saved to reach it by; only its records here were removed" : (lines.findLast((line) => /^(RUNNER_(?!STEP)[A-Z_]+ |error: )/.test(line)) ?? lines.at(-1) ?? `exit ${ran.code}`);
    problems.push(leftBehind(label, why));
  }
  return { removed, problems };
};
