// Running an installed server: what `toodo init` and the commands get to work with (Deps), picking the service
// manager, copying the bundle, starting and stopping the service, and checking that the server answers.
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { DORI_SRC } from "../dori-install.ts";
import { readText } from "../fs-sync.ts";
import { type Env, type Run, UNIT } from "../util.ts";
import { binaryOf, type Install, paths, writeAtomic } from "./paths.ts";
import { mustPowershell, ownsLegacyTask, pidFile, stopTaskScript, TASK_PATH, taskName, taskTn } from "./task-windows.ts";
import { LAUNCHD_LABEL } from "./unit-launchd.ts";
import { environment } from "./unit-systemd.ts";

export type Manager = "systemd" | "launchd" | "task" | "process";

const HEALTH_SECONDS = 30;
// Above launchd's ExitTimeOut of 20 s, after which it kills a server that has not left on SIGTERM.
const LAUNCHD_STOP_SECONDS = 30;

export type Deps = {
  readonly env: Env;
  readonly run: Run;
  /** Runs `argv` on this terminal (output passed through as it comes), with `env` over the environment; its exit code. */
  readonly attach: (argv: readonly string[], env?: Env) => Promise<number>;
  readonly platform: string;
  /** The running `toodo` binary; its bundle is the directory above it. */
  readonly exe: string;
  readonly log: (line: string) => void;
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly uid: number;
  /** Asks the person at this terminal a yes-or-no question; undefined when there is no terminal to ask on. */
  readonly confirm: (question: string) => Promise<boolean | undefined>;
  /** Whether log lines may carry ANSI bold and color: a terminal, and NO_COLOR not set. */
  readonly color?: boolean;
};

/** The service manager `init` uses: systemd when a user manager answers, launchd on macOS, a logon task on Windows, else a background process. */
export const pickManager = async (d: Deps, noService: boolean): Promise<Manager> => {
  if (noService) return "process";
  if (d.platform === "darwin") return "launchd";
  if (d.platform === "win32") return "task";
  if (d.platform === "linux" && (await d.run(["systemctl", "--user", "show-environment"])).code === 0) return "systemd";
  return "process";
};

/** Copies the bundle of the running binary to `lib`, unless it runs from there; the previous copy is replaced whole. */
export const copyBundle = (exe: string, lib: string): void => {
  const bundle = resolve(dirname(exe), "..");
  if (bundle === resolve(lib)) return;
  if (!existsSync(join(bundle, "web", "index.html"))) {
    throw new Error(`${bundle} is not a Toodo release bundle (no web/index.html beside bin/toodo); install Toodo with its install script or npm`);
  }
  const staged = `${lib}.new`;
  rmSync(staged, { recursive: true, force: true });
  mkdirSync(join(staged, "bin"), { recursive: true });
  cpSync(exe, join(staged, "bin", basename(exe)));
  chmodSync(join(staged, "bin", basename(exe)), 0o755);
  cpSync(join(bundle, "web"), join(staged, "web"), { recursive: true });
  if (existsSync(join(bundle, DORI_SRC))) cpSync(join(bundle, DORI_SRC), join(staged, DORI_SRC), { recursive: true });
  for (const file of ["LICENSE", "NOTICE.md"]) if (existsSync(join(bundle, file))) cpSync(join(bundle, file), join(staged, file));
  const old = `${lib}.old`;
  rmSync(old, { recursive: true, force: true });
  if (existsSync(lib)) renameSync(lib, old);
  renameSync(staged, lib);
  rmSync(old, { recursive: true, force: true });
};

const runningPid = (install: Install): number | undefined => {
  const pid = Number(readText(pidFile(install))?.trim());
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
};

const must = async (d: Deps, argv: readonly string[]): Promise<void> => {
  const ran = await d.run(argv);
  if (ran.code !== 0) throw new Error(`${argv.join(" ")} failed (exit ${ran.code}): ${ran.out.trim()}`);
};

/** Boots the job out and waits until it has left the domain: bootout can return while the server still shuts down. */
const stopLaunchd = async (d: Deps): Promise<void> => {
  const target = `gui/${d.uid}/${LAUNCHD_LABEL}`;
  await d.run(["launchctl", "bootout", target]);
  for (let i = 0; i < LAUNCHD_STOP_SECONDS * 2; i++) {
    if ((await d.run(["launchctl", "print", target])).code !== 0) return;
    await d.sleep(500);
  }
  throw new Error(`${LAUNCHD_LABEL} is still loaded in launchd ${LAUNCHD_STOP_SECONDS} s after launchctl bootout`);
};

export const start = async (d: Deps, install: Install): Promise<void> => {
  const p = paths(d.env, d.platform);
  switch (install.manager) {
    case "systemd":
      await must(d, ["systemctl", "--user", "daemon-reload"]);
      await must(d, ["systemctl", "--user", "enable", UNIT]);
      await must(d, ["systemctl", "--user", "restart", UNIT]);
      return;
    case "launchd":
      await stopLaunchd(d);
      await must(d, ["launchctl", "bootstrap", `gui/${d.uid}`, p.plist]);
      return;
    case "task":
      // The task ignores a start while it runs, so a restart ends the running wrapper first.
      await mustPowershell(d, `starting the task ${TASK_PATH}${taskName(d.env)}`, [
        stopTaskScript(d.env, install, await ownsLegacyTask(d)),
        `$Out = & schtasks.exe /Run /TN ${taskTn(d.env)} 2>&1`,
        "if ($LASTEXITCODE -ne 0) { throw ('schtasks /Run exited with ' + $LASTEXITCODE + ': ' + ($Out -join ' ')) }",
      ].join("\n"));
      return;
    case "process": {
      if (runningPid(install) !== undefined) await stop(d, install);
      mkdirSync(install.dataDir, { recursive: true });
      const log = openSync(join(install.dataDir, "server.log"), "a");
      // Its own session, so the server outlives the terminal init ran in.
      const child = spawn(binaryOf(install.lib, d.platform), ["serve"], {
        env: { ...d.env, ...Object.fromEntries(environment(install)) },
        stdio: ["ignore", log, log],
        detached: true,
      });
      child.unref();
      if (child.pid === undefined) throw new Error(`could not start ${binaryOf(install.lib, d.platform)}`);
      writeAtomic(pidFile(install), `${child.pid}\n`);
      return;
    }
  }
};

export const stop = async (d: Deps, install: Install): Promise<void> => {
  switch (install.manager) {
    case "systemd":
      await must(d, ["systemctl", "--user", "stop", UNIT]);
      return;
    case "launchd":
      await stopLaunchd(d);
      return;
    case "task":
      await mustPowershell(d, `stopping the task ${TASK_PATH}${taskName(d.env)}`, stopTaskScript(d.env, install, await ownsLegacyTask(d)));
      return;
    case "process": {
      const pid = runningPid(install);
      if (pid !== undefined) {
        process.kill(pid, "SIGTERM");
        for (let i = 0; i < 100 && runningPid(install) !== undefined; i++) await d.sleep(100);
        if (runningPid(install) !== undefined) throw new Error(`the server (pid ${pid}) did not stop within 10 s`);
      }
      rmSync(pidFile(install), { force: true });
      return;
    }
  }
};

/** What the server answers wrongly, or undefined when `/api` asks for a token and `/` serves the web app. */
export const healthProblem = async (d: Deps, base: string): Promise<string | undefined> => {
  try {
    const api = await d.fetch(`${base}/api/rpc/list_tasks`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    if (api.status !== 401) return `POST ${base}/api/rpc/list_tasks without a token returned ${api.status}, expected 401`;
    const page = await d.fetch(`${base}/`);
    if (page.status !== 200) return `GET ${base}/ returned ${page.status}, expected 200 (the web app)`;
    return undefined;
  } catch (e) {
    return `${base} does not answer: ${e instanceof Error ? e.message : String(e)}`;
  }
};

export const waitHealthy = async (d: Deps, base: string): Promise<string | undefined> => {
  let problem = await healthProblem(d, base);
  for (let i = 0; problem !== undefined && i < HEALTH_SECONDS * 2; i++) {
    await d.sleep(500);
    problem = await healthProblem(d, base);
  }
  return problem;
};
