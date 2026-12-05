// The commands of a Toodo release install (`toodo init`, `update`, `start`, `stop`, `restart`, `status`): the release bundle, the
// `toodo` binary in `bin/` with the web app in `web/`, is copied to ~/.local/lib/toodo and runs `toodo serve` as a
// systemd user service on Linux, a launchd agent on macOS, the logon task \toodo\toodo-server-<user> on Windows (where the
// release goes to %LOCALAPPDATA%\Programs\toodo and its records to %APPDATA%\toodo), or a background process with a pid
// file where none is available (or with --no-service). The choice and the address are kept in ~/.config/toodo/install.json, and the data
// directory in ~/.config/toodo/data-dir, which `toodo` of a checkout reads as well. Dori is part of Toodo: init also sets
// it up from the bundle's dori-src/ (host/src/dori-install.ts), and the service runs the supervisor; --no-dori installs
// the server alone. `toodo uninstall`
// takes all of it out again with the machine's toodo.dev sign-in, its Dori runner, and the runners its Dori installed on
// other machines (host/src/machine-uninstall.ts), and with --purge the data and Dori's state too.
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { channelOf, checkUpdate, PACKAGE } from "../../server/src/commands/updates.ts";
import { configFromEnv, DEFAULT_PORT, type Listen, listensBeyondLoopback, PLAIN_HTTP_WARNING } from "../../server/src/http/config.ts";
import { localUrl, toodoConfigDir } from "../../server/src/home/install-record.ts";
import { canonicalPath, legacyHome, resolveToodoHome } from "../../server/src/home/root.ts";
import { serverAddresses } from "../../server/src/http/machines.ts";
import { SETUP_CODE_FILE } from "../../server/src/http/setup.ts";
import { VERSION } from "../../server/src/surface/version.ts";
import { DATABASE_FILE } from "../../server/src/main.ts";
import { exportTo } from "../../server/src/storage/backup.ts";
import { openReader } from "../../server/src/storage/database.ts";
import { DORI_SRC, doriCli, type DoriSetup, installDori, registerMcp, removeDori, unregisterMcp } from "./dori-install.ts";
import { forgetLink, forgetRemoteAccess, remoteRunners, removeRemoteRunners, removeWorkerRunner, stopLeftovers, unloadUpdateJob } from "./machine-uninstall.ts";
import { hostLayout, migrateHomeCommand, MigrateRefused, systemAdapter } from "./migrate-home.ts";
import { askSecret, passwordCommand } from "./password-cli.ts";
import { remoteCommand } from "./remote-cli.ts";

export type Env = Readonly<Record<string, string | undefined>>;
export type Ran = { readonly code: number; readonly out: string };
/** Runs `argv` to completion, with `env` over the environment; its exit code and output. */
export type Run = (argv: readonly string[], env?: Env) => Promise<Ran>;
export type Manager = "systemd" | "launchd" | "task" | "process";

export const UNIT = "toodo.service";
export const LAUNCHD_LABEL = "dev.toodo.server";
export const TASK_PATH = "\\toodo\\";
/** The task name of releases that registered one task for the whole machine, which another Windows user could not replace. */
export const LEGACY_TASK_NAME = "toodo-server";

/**
 * The Windows logon task's name for the user running this: one task per Windows user, so each user of a PC can install
 * Toodo. The user name (USERNAME, else the account's) is reduced to [A-Za-z0-9._-], anything else becoming `_`, one per
 * character. The same rule is in dori/skills/dori-mode/scripts/src/doctor.ts (windowsTaskName).
 */
export const taskName = (env: Env): string => {
  const user = (env.USERNAME || userInfo().username).replace(/[^A-Za-z0-9._-]/gu, "_");
  return `${LEGACY_TASK_NAME}-${user || "_"}`;
};
/** The wrapper the Windows logon task runs, in the config directory so a new release replaces only the bundle. */
export const TASK_SCRIPT = "toodo-task.ps1";
/** The first line of the files `toodo init` writes, so it never replaces a unit of a checkout (host/toodo.service). */
export const MARKER = "# Written by toodo init; run toodo init again to change it.";
/** The host a new install listens on: every interface, so other devices reach it once it is set up. */
export const DEFAULT_HOST = "0.0.0.0";
/** A new Windows install listens on loopback only: the firewall would prompt for every interface, and remote access goes through toodo.dev. */
const defaultHost = (platform: string): string => (platform === "win32" ? "127.0.0.1" : DEFAULT_HOST);
const HEALTH_SECONDS = 30;

export type Paths = {
  readonly config: string;
  readonly lib: string;
  readonly unit: string;
  readonly plist: string;
};

/** The user's home directory: HOME, else USERPROFILE (Windows sets no HOME), else the account's. */
export const homeOf = (env: Env): string => env.HOME || env.USERPROFILE || homedir();

/** %LOCALAPPDATA%, from the profile when the variable is missing. */
const localAppData = (env: Env): string => env.LOCALAPPDATA || join(homeOf(env), "AppData", "Local");

export const paths = (env: Env, platform: string = process.platform): Paths => {
  const home = homeOf(env);
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const windows = platform === "win32";
  return {
    config: toodoConfigDir(home, (name) => env[name], platform),
    lib: windows ? join(localAppData(env), "Programs", "toodo") : join(home, ".local", "lib", "toodo"),
    unit: join(config, "systemd", "user", UNIT),
    plist: join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`),
  };
};

/** The `toodo` binary of a bundle in `lib`. */
export const binaryOf = (lib: string, platform: string): string => join(lib, "bin", platform === "win32" ? "toodo.exe" : "toodo");

export type Install = {
  readonly manager: Manager;
  readonly listen: string;
  readonly dataDir: string;
  readonly lib: string;
  /** Set once Dori is set up with this release; the service then runs the supervisor (host/src/main.ts). */
  readonly dori?: DoriSetup;
};

const readText = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

const writeAtomic = (path: string, text: string, mode = 0o644): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text, { mode });
  renameSync(`${path}.tmp`, path);
};

export const readInstall = (p: Paths): Install | undefined => {
  const text = readText(join(p.config, "install.json"));
  return text === undefined ? undefined : (JSON.parse(text) as Install);
};

/** The host part of a `HOST:PORT` address, brackets included. */
const hostOf = (listen: string): string => listen.slice(0, listen.lastIndexOf(":"));

const listenText = (listen: Listen): string => (listen.hostname.includes(":") ? `[${listen.hostname}]:${listen.port}` : `${listen.hostname}:${listen.port}`);

export { localUrl };

const environment = (install: Install): [string, string][] => [
  ["TOODO_DATA_DIR", install.dataDir],
  ["TOODO_LISTEN", install.listen],
  ["TOODO_WEB_DIR", join(install.lib, "web")],
  ...(install.dori ? [["DORI_BUN", install.dori.bun], ["PATH", install.dori.path]] as [string, string][] : []),
];

const quoteUnit = (value: string): string => (/[\s"\\]/.test(value) ? `"${value.replace(/["\\]/g, "\\$&")}"` : value);

export const renderUnit = (install: Install): string =>
  [
    MARKER,
    "[Unit]",
    "Description=Toodo",
    "Wants=network-online.target",
    "After=network-online.target",
    "",
    "[Service]",
    ...environment(install).map(([name, value]) => `Environment=${quoteUnit(`${name}=${value}`)}`),
    `ExecStart=${quoteUnit(join(install.lib, "bin", "toodo"))} serve`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");

const xml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const renderPlist = (install: Install): string => {
  const log = xml(join(install.dataDir, "server.log"));
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!-- ${MARKER.slice(2)} -->`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    `  <key>ProgramArguments</key><array><string>${xml(join(install.lib, "bin", "toodo"))}</string><string>serve</string></array>`,
    `  <key>EnvironmentVariables</key><dict>`,
    ...environment(install).map(([name, value]) => `    <key>${name}</key><string>${xml(value)}</string>`),
    `  </dict>`,
    `  <key>RunAtLoad</key><true/>`,
    `  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>`,
    `  <key>StandardOutPath</key><string>${log}</string>`,
    `  <key>StandardErrorPath</key><string>${log}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
};

const psq = (value: string): string => `'${value.replace(/'/g, "''")}'`;

const pidFile = (install: Install): string => join(install.dataDir, "server.pid");
const wrapperPidFile = (install: Install): string => join(install.dataDir, "task-wrapper.pid");

/**
 * The wrapper the logon task runs under conhost --headless, so neither it nor the server gets a console window: the
 * Windows counterpart of the unit's Restart=on-failure. It records its own pid (stopping the task ends only conhost, so
 * `stop` kills the wrapper by pid before the server tree), starts `toodo serve` with the install's environment, appends
 * its output to server.log (rotated by size before each start), records the child's pid, and starts it again 5 s after
 * it exits. ASCII only: Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page.
 */
export const renderTaskScript = (install: Install): string =>
  [
    `# ${MARKER.slice(2)}`,
    "$ErrorActionPreference = 'Continue'",
    ...environment(install).map(([name, value]) => `$env:${name} = ${psq(value)}`),
    `$Exe = ${psq(binaryOf(install.lib, "win32"))}`,
    `$Log = ${psq(join(install.dataDir, "server.log"))}`,
    `$PidFile = ${psq(pidFile(install))}`,
    "$MaxLogBytes = 10MB",
    "$KeepLogs = 3",
    "function Write-ToodoLog([string]$Line) {",
    "  try { [IO.File]::AppendAllText($Log, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') + ' toodo-task: ' + $Line + \"`n\") } catch { }",
    "}",
    "function Step-ToodoLog {",
    "  if (-not (Test-Path -LiteralPath $Log)) { return }",
    "  if ((Get-Item -LiteralPath $Log).Length -lt $MaxLogBytes) { return }",
    "  for ($i = $KeepLogs - 1; $i -ge 1; $i--) {",
    "    $Old = $Log + '.' + $i",
    "    if (Test-Path -LiteralPath $Old) { Move-Item -LiteralPath $Old -Destination ($Log + '.' + ($i + 1)) -Force }",
    "  }",
    "  Move-Item -LiteralPath $Log -Destination ($Log + '.1') -Force",
    "}",
    `[IO.File]::WriteAllText(${psq(wrapperPidFile(install))}, [string]$PID)`,
    "while ($true) {",
    "  try {",
    "    Step-ToodoLog",
    "    $Line = '\"' + $Exe + '\" serve >> \"' + $Log + '\" 2>&1'",
    `    $Child = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /s /c "' + $Line + '"') -WorkingDirectory ${psq(install.dataDir)} -NoNewWindow -PassThru`,
    "    $null = $Child.Handle",
    "    [IO.File]::WriteAllText($PidFile, [string]$Child.Id)",
    "    $Child.WaitForExit()",
    "    Write-ToodoLog ('toodo serve exited with ' + $Child.ExitCode + '; restarting in 5 s')",
    "  } catch {",
    "    Write-ToodoLog ('start failed: ' + $_.Exception.Message + '; retrying in 5 s')",
    "  }",
    "  Start-Sleep -Seconds 5",
    "}",
    "",
  ].join("\r\n");

/** The logon task's definition; `@USER@` is the user's SID, filled in where it is registered. */
export const renderTaskXml = (install: Install, script: string, name: string): string =>
  [
    `<?xml version="1.0" encoding="UTF-16"?>`,
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <RegistrationInfo>`,
    `    <Description>Toodo: ${xml(script)} runs toodo serve and restarts it 5 s after any exit, under a headless console so no window opens. ${xml(MARKER.slice(2))}</Description>`,
    `    <URI>${TASK_PATH}${name}</URI>`,
    `  </RegistrationInfo>`,
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>@USER@</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>@USER@</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    `  <Settings>`,
    `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
    `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `    <AllowHardTerminate>true</AllowHardTerminate>`,
    `    <StartWhenAvailable>true</StartWhenAvailable>`,
    `    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>`,
    `    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>`,
    `    <AllowStartOnDemand>true</AllowStartOnDemand>`,
    `    <Enabled>true</Enabled>`,
    `    <Hidden>false</Hidden>`,
    `    <RunOnlyIfIdle>false</RunOnlyIfIdle>`,
    `    <WakeToRun>false</WakeToRun>`,
    `    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`,
    `    <Priority>7</Priority>`,
    `    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>`,
    `  </Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>conhost.exe</Command>`,
    `      <Arguments>--headless powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${xml(script)}"</Arguments>`,
    `      <WorkingDirectory>${xml(install.dataDir)}</WorkingDirectory>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
    ``,
  ].join("\r\n");

/**
 * Runs `script` in Windows PowerShell, passed encoded so no quoting of the command line can change it. Windows refuses
 * the start now and then (EPERM) while it still scans a release that was just copied, so a refused start is tried again.
 */
const powershell = async (d: Deps, script: string): Promise<Ran> => {
  const argv = ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${script}`, "utf16le").toString("base64")];
  let ran = await d.run(argv);
  for (let i = 0; i < 5 && ran.code === 127 && ran.out.includes("EPERM"); i++) {
    await d.sleep(2000);
    ran = await d.run(argv);
  }
  return ran;
};

const mustPowershell = async (d: Deps, what: string, script: string): Promise<void> => {
  // A script that got to its end succeeded: without the exit, a failed last statement it tolerates (a Remove-Item of a
  // file that is not there) would make powershell exit 1.
  const ran = await powershell(d, `$ErrorActionPreference = 'Stop'\n${script}\nexit 0`);
  if (ran.code !== 0) throw new Error(`${what} failed (exit ${ran.code}): ${ran.out.trim()}`);
};

// schtasks.exe rather than the ScheduledTasks cmdlets: those go through CIM, which a standard user signed in over ssh
// is refused ("Cannot connect to CIM server. Access denied"), while schtasks talks to the Task Scheduler directly.
const taskTn = (env: Env): string => psq(`${TASK_PATH}${taskName(env)}`);
const LEGACY_TN = psq(`${TASK_PATH}${LEGACY_TASK_NAME}`);

/**
 * Whether the legacy machine-wide task exists and is registered for the user running this (its principal's SID, or the
 * account it names, is this user's). A task that cannot be read, or belongs to another user, counts as not: it is never
 * touched.
 */
export const ownsLegacyTask = async (d: Deps): Promise<boolean> => {
  const ran = await powershell(d, [
    "$ErrorActionPreference = 'Continue'",
    `$Xml = & schtasks.exe /Query /TN ${LEGACY_TN} /XML 2>$null`,
    "if ($LASTEXITCODE -ne 0 -or -not $Xml) { exit 0 }",
    "try {",
    "  $Id = @(([xml]($Xml -join \"`n\")).Task.Principals.Principal)[0].UserId",
    "  if ($Id -and $Id -notmatch '^S-1-') { $Id = (New-Object Security.Principal.NTAccount($Id)).Translate([Security.Principal.SecurityIdentifier]).Value }",
    "} catch { exit 0 }",
    "Write-Output ('TOODO_LEGACY_OWNER ' + $Id)",
    "Write-Output ('TOODO_CURRENT_USER ' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)",
  ].join("\n"));
  const field = (key: string): string | undefined => ran.out.match(new RegExp(`^${key} (S-1-\\S+)\\s*$`, "m"))?.[1];
  const owner = field("TOODO_LEGACY_OWNER");
  return ran.code === 0 && owner !== undefined && owner === field("TOODO_CURRENT_USER");
};

/** Ends and unregisters the legacy task; only for one `ownsLegacyTask` found to be this user's. */
const DELETE_LEGACY_TASK = [
  `& schtasks.exe /End /TN ${LEGACY_TN} 2>&1 | Out-Null`,
  `$Out = & schtasks.exe /Delete /TN ${LEGACY_TN} /F 2>&1`,
  "if ($LASTEXITCODE -ne 0) { throw ('schtasks /Delete exited with ' + $LASTEXITCODE + ': ' + ($Out -join ' ')) }",
].join("\n");

/**
 * Gives `dir` a protected DACL, full control for the user, SYSTEM, and Administrators only, before the server writes its
 * tokens there: the Windows counterpart of mode 700, which Windows ignores.
 */
export const protectWindowsDir = (d: Deps, dir: string): Promise<void> =>
  mustPowershell(d, `protecting ${dir} with icacls`, [
    "$Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    `& icacls.exe ${psq(dir)} /inheritance:r /grant:r ('*' + $Sid + ':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null`,
    "if ($LASTEXITCODE -ne 0) { throw ('icacls exited with ' + $LASTEXITCODE) }",
  ].join("\n"));

/**
 * Writes the wrapper and registers the logon task for the user running init (by SID), replacing an earlier one, then
 * removes this user's legacy task. schtasks reads the definition from a UTF-16 file, written here and deleted again once
 * it is registered.
 */
const registerTask = async (d: Deps, install: Install, config: string): Promise<void> => {
  const script = join(config, TASK_SCRIPT);
  writeAtomic(script, renderTaskScript(install));
  const file = join(config, "toodo-task.xml");
  const name = taskName(d.env);
  writeFileSync(file, `\ufeff${renderTaskXml(install, script, name)}`, "utf16le");
  try {
    const legacy = await ownsLegacyTask(d);
    await mustPowershell(d, `registering the task ${TASK_PATH}${name}`, [
      "$Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
      `$File = ${psq(file)}`,
      "[IO.File]::WriteAllText($File, [IO.File]::ReadAllText($File).Replace('@USER@', $Sid), [Text.Encoding]::Unicode)",
      // Under 'Stop' the stderr schtasks writes on a refusal, redirected into $Out, would end the script as a
      // NativeCommandError before the definition is deleted and its exit code reported.
      "$ErrorActionPreference = 'Continue'",
      `$Out = & schtasks.exe /Create /TN ${taskTn(d.env)} /XML $File /F 2>&1`,
      "$Code = $LASTEXITCODE",
      "Remove-Item -LiteralPath $File -Force",
      "if ($Code -ne 0) { throw ('schtasks /Create exited with ' + $Code + ': ' + ($Out -join ' ')) }",
      ...(legacy ? [DELETE_LEGACY_TASK] : []),
    ].join("\n"));
  } finally {
    rmSync(file, { force: true });
  }
};

/** Unregisters the logon task, and this user's legacy task, and deletes the wrapper; the task is stopped first (`stop`). */
const removeTask = async (d: Deps, config: string): Promise<void> => {
  const legacy = await ownsLegacyTask(d);
  await mustPowershell(d, `removing the task ${TASK_PATH}${taskName(d.env)}`, [
    "$ErrorActionPreference = 'Continue'",
    ...(legacy ? [DELETE_LEGACY_TASK] : []),
    `& schtasks.exe /Query /TN ${taskTn(d.env)} 2>&1 | Out-Null`,
    "if ($LASTEXITCODE -ne 0) { exit 0 }",
    `$Out = & schtasks.exe /Delete /TN ${taskTn(d.env)} /F 2>&1`,
    "if ($LASTEXITCODE -ne 0) { throw ('schtasks /Delete exited with ' + $LASTEXITCODE + ': ' + ($Out -join ' ')) }",
  ].join("\n"));
  rmSync(join(config, TASK_SCRIPT), { force: true });
};

/** Takes `dir` off the user's PATH (HKCU\Environment); whether it was there. */
const removeFromUserPath = async (d: Deps, dir: string): Promise<boolean> => {
  const ran = await powershell(d, [
    "$Old = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "if (-not $Old) { exit 0 }",
    `$New = ($Old -split ';' | Where-Object { $_ -and $_.TrimEnd('\\') -ne ${psq(dir)} }) -join ';'`,
    "if ($New -ne $Old.TrimEnd(';')) { [Environment]::SetEnvironmentVariable('Path', $New, 'User'); Write-Output 'TOODO_PATH_REMOVED' }",
  ].join("\n"));
  return ran.code === 0 && ran.out.includes("TOODO_PATH_REMOVED");
};

/**
 * Ends the task (only its conhost), and this user's legacy task when `legacy`, then the wrapper and the shell it started
 * the server in, each by its recorded pid and only while that pid still runs the expected program, and then the server:
 * every process of the installed toodo.exe except this one (`toodo stop` and `toodo init` of an install run from it).
 * Stop-Process rather than taskkill, which a standard user signed in over ssh is refused ("Access denied").
 */
const stopTaskScript = (env: Env, install: Install, legacy: boolean): string => [
  "$ErrorActionPreference = 'Continue'",
  `& schtasks.exe /End /TN ${taskTn(env)} 2>&1 | Out-Null`,
  ...(legacy ? [`& schtasks.exe /End /TN ${LEGACY_TN} 2>&1 | Out-Null`] : []),
  "function Stop-Recorded([string]$File, [string]$Name) {",
  "  if (-not (Test-Path -LiteralPath $File)) { return }",
  "  $Id = ([IO.File]::ReadAllText($File)).Trim()",
  "  if ($Id -notmatch '^\\d+$') { return }",
  "  $Proc = Get-Process -Id ([int]$Id) -ErrorAction SilentlyContinue",
  "  if ($Proc -and $Proc.ProcessName -eq $Name) { Stop-Process -Id $Proc.Id -Force -ErrorAction SilentlyContinue }",
  "}",
  `Stop-Recorded ${psq(wrapperPidFile(install))} 'powershell'`,
  `Stop-Recorded ${psq(pidFile(install))} 'cmd'`,
  `Get-Process toodo -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${psq(binaryOf(install.lib, "win32"))} -and $_.Id -ne ${process.pid} } | Stop-Process -Force -ErrorAction SilentlyContinue`,
  `foreach ($File in ${psq(wrapperPidFile(install))}, ${psq(pidFile(install))}) { Remove-Item -LiteralPath $File -Force -ErrorAction SilentlyContinue }`,
].join("\n");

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

export const start = async (d: Deps, install: Install): Promise<void> => {
  const p = paths(d.env, d.platform);
  switch (install.manager) {
    case "systemd":
      await must(d, ["systemctl", "--user", "daemon-reload"]);
      await must(d, ["systemctl", "--user", "enable", UNIT]);
      await must(d, ["systemctl", "--user", "restart", UNIT]);
      return;
    case "launchd":
      await d.run(["launchctl", "bootout", `gui/${d.uid}/${LAUNCHD_LABEL}`]);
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
      await d.run(["launchctl", "bootout", `gui/${d.uid}/${LAUNCHD_LABEL}`]);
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

const waitHealthy = async (d: Deps, base: string): Promise<string | undefined> => {
  let problem = await healthProblem(d, base);
  for (let i = 0; problem !== undefined && i < HEALTH_SECONDS * 2; i++) {
    await d.sleep(500);
    problem = await healthProblem(d, base);
  }
  return problem;
};

const logHint = (env: Env, install: Install): string =>
  install.manager === "systemd"
    ? `journalctl --user -u ${UNIT}`
    : install.manager === "task"
      ? `the log ${join(install.dataDir, "server.log")}; the logon task ${TASK_PATH}${taskName(env)} runs only while you are signed in to Windows at its desktop (not in an ssh session), and starts at each sign-in`
      : `the log ${join(install.dataDir, "server.log")}`;

const USAGE = `Usage: toodo init [--port N | --listen HOST:PORT] [--data-dir DIR] [--no-service] [--no-mcp] [--no-dori]
       toodo update [--force]
       toodo start | stop | restart | status
       toodo uninstall [--purge [--yes]]
       toodo remote connect [--link CODE] | status | disconnect | forget
       toodo password [set | off | status]
       toodo migrate-home [--rollback] [--allow-lane KEY]...
       toodo serve
       toodo --version | --help

Toodo ${VERSION}: a task tracker for planned work, used by people and coding agents.

Commands:
  init     install this release to ~/.local/lib/toodo and run it as a service: a systemd user
           service on Linux, a launchd agent on macOS, the logon task
           \\toodo\\toodo-server-<user> on Windows (release in
           %LOCALAPPDATA%\\Programs\\toodo), or a background process (--no-service, or
           where none is available); then wait until it answers and print
           where to open it. It sets up Dori, Toodo's executor, with it: installs bun, hc, and
           omo, connects omo to this server over MCP, and runs the Dori supervisor in the
           service (needs git). Run it again to update or change the address; the data stays.
             --port N            listen on port N (default ${DEFAULT_PORT}) of the address it had
             --listen HOST:PORT  listen on HOST:PORT (default ${DEFAULT_HOST}:${DEFAULT_PORT}, every
                                 interface, for a new install, 127.0.0.1:${DEFAULT_PORT} on Windows;
                                 an update keeps the address it had). Until a server password
                                 is set, other devices reach only the sign-in page and the
                                 first-run setup, which asks for the setup code init prints;
                                 127.0.0.1:PORT keeps it to this machine
             --data-dir DIR      database, backups, and tokens (default
                                 <Toodo root>/data when the root holds the .layout marker, else
                                 $XDG_DATA_HOME/toodo-server or ~/.local/share/toodo-server;
                                 %LOCALAPPDATA%\\toodo-server on Windows)
             --no-mcp            do not print how to connect coding agents over MCP
             --no-dori           install the server alone, without Dori and its supervisor
  update   install the newest version of this install's channel (prereleases when this is
           a -dev version) and restart on it; the data stays. Installed with npm, it runs
           npm install -g ${PACKAGE}@<version> and that version's toodo init; installed
           with install.sh, dori update, which runs the new release's install.sh
             --force             install even when this version is the newest
  start    start the installed server
  stop     stop it
  restart  restart it
  status   print whether it runs and answers; exits 0 when it does, 3 when it does not
  uninstall
           take out what init installed: stop the service and remove it, the release in
           ~/.local/lib/toodo, Toodo's bun, the dori command, and omo's MCP server toodo;
           sign this machine out of toodo.dev; stop and remove a Dori runner installed
           here (dori-runner.service, the launchd agent com.dori.runner, or one in an hc
           terminal) with the Toodo root's runner/ and its toodo.dev link; and stop any
           process of the release still running. The data directory and the Toodo root
           (~/.toodo, or TOODO_HOME; ~/.dori on an older install) with Dori's settings and
           state stay, so toodo init picks them up again (remote access then
           needs toodo remote connect); hc and omo stay too, as other programs may use
           them. Runners Dori installed on other machines are removed there too, over
           ssh or hc; one that cannot be reached is named with what is left of it and
           the commands that take it off, and the rest goes on
             --purge             also delete the data directory and the Toodo root (and a
                                 ~/.dori left beside it), after saving a copy of the
                                 database in the temporary directory and asking first
             --yes               do not ask (needed for --purge without a terminal)
  remote   turn remote access through toodo.dev on or off from this terminal, with no web
           app needed: connect prints the approval link and code to open on any device and
           waits until the relay is online; see toodo remote --help
  password set the server password, which signs a new browser in from another machine over
           HTTPS or a private network without running the sign-in command here; off turns
           it off, status shows
           whether it is on; see toodo password --help
  migrate-home
           move the legacy host layout into ~/.toodo on a Linux systemd user install, with
           autopilot paused and no open lanes except those allowed; --rollback undoes a run
           from its journal. Repeat --allow-lane KEY to permit named idle lanes; rollback
           ignores it.
  serve    run the server in the foreground (what the service runs)`;

// `--scope user` makes Toodo reach Claude Code in every project, not only the directory the
// command runs in; Codex reads the token from the environment it starts in.
const mcpHint = (base: string, dataDir: string, bold: (text: string) => string): string[] => {
  const token = join(dataDir, "mcp-token");
  return [
    `${bold("Connect coding agents over MCP")} (the token is in ${token})`,
    "  Claude Code:",
    `    claude mcp add --scope user --transport http toodo ${base}/mcp --header "Authorization: Bearer $(cat ${token})"`,
    "  Codex (add the export line to your shell profile too):",
    `    export TOODO_MCP_TOKEN=$(cat ${token})`,
    `    codex mcp add toodo --url ${base}/mcp --bearer-token-env-var TOODO_MCP_TOKEN`,
  ];
};

/** Bold and yellow text on a terminal that takes color, plain text elsewhere. */
const styles = (color: boolean) => ({
  bold: (text: string): string => (color ? `\x1b[1m${text}\x1b[22m` : text),
  yellow: (text: string): string => (color ? `\x1b[33m${text}\x1b[39m` : text),
});

/**
 * Where other devices open a server that listens beyond loopback (its first two private addresses, LAN first), and,
 * while it waits for its first-run setup, the setup code that setup asks a browser on another device for
 * (`server/src/http/setup.ts`).
 */
const network = async (d: Deps, url: string, listen: Listen, dataDir: string): Promise<{ addresses: string[]; setupCode: string | undefined }> => {
  if (!listensBeyondLoopback(listen)) return { addresses: [], setupCode: undefined };
  const addresses = serverAddresses(listen, listen.port).slice(0, 2).map((address) => `${address}/`);
  const setup: { needed?: unknown } = await d.fetch(`${url}/api/setup`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  const code = readText(join(dataDir, SETUP_CODE_FILE))?.trim();
  return { addresses, setupCode: setup.needed === true && code ? code : undefined };
};

export const init = async (d: Deps, argv: readonly string[]): Promise<number> => {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      port: { type: "string" },
      listen: { type: "string" },
      "data-dir": { type: "string" },
      "no-service": { type: "boolean", default: false },
      "no-mcp": { type: "boolean", default: false },
      // Dori is always set up; the flag of older command lines (an older `dori update`) is still taken.
      "with-dori": { type: "boolean", default: false },
      "no-dori": { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.port !== undefined && values.listen !== undefined) throw new Error("use either --port or --listen");
  if (values.port !== undefined && !/^\d+$/.test(values.port)) throw new Error(`--port takes a port number, got ${JSON.stringify(values.port)}`);
  const serverOnly = values["no-dori"];
  const windows = d.platform === "win32";
  const p = paths(d.env, d.platform);
  const previous = readInstall(p);
  const recorded = readText(join(p.config, "data-dir"))?.trim();
  const host = defaultHost(d.platform);
  // A new install listens on every interface (loopback on Windows); an update keeps the address it had, and --port only its port.
  const listenValue = values.listen ?? (values.port !== undefined ? `${previous ? hostOf(previous.listen) : host}:${values.port}` : previous?.listen);
  const config = configFromEnv((name) => {
    if (name === "TOODO_LISTEN") return listenValue ?? d.env.TOODO_LISTEN ?? `${host}:${DEFAULT_PORT}`;
    if (name === "TOODO_DATA_DIR") {
      return values["data-dir"] ?? d.env.TOODO_DATA_DIR ?? previous?.dataDir ?? (recorded || undefined) ?? (windows ? join(localAppData(d.env), "toodo-server") : undefined);
    }
    return d.env[name];
  });
  const manager = await pickManager(d, values["no-service"]);
  const base: Install = { manager, listen: listenText(config.listen), dataDir: resolve(config.dataDir), lib: p.lib };

  for (const file of [p.unit, p.plist]) {
    const text = readText(file);
    if (text !== undefined && !text.includes(MARKER.slice(2))) {
      throw new Error(`${file} was not written by toodo init (a checkout's toodo.service?); remove it or run Toodo from that checkout instead`);
    }
  }
  const legacy = [join(dirname(p.unit), "toodo-server.service"), join(dirname(p.plist), "toodo-server.plist")].find(existsSync);
  if (legacy) {
    throw new Error(`${legacy} runs Toodo 1.x; move its data over and remove it first (docs/releases/v2.0.0.md, "Upgrading from 1.x")`);
  }
  // The standalone dori-mode's supervisor takes the same supervisor lock in ~/.dori/state that the service's supervisor needs.
  const standalone = join(dirname(p.unit), "dori-supervisor.service");
  if (existsSync(standalone)) {
    throw new Error(`${standalone} runs a standalone Dori supervisor, which Toodo's service replaces; remove it first: systemctl --user disable --now dori-supervisor.service && rm ${standalone} (docs/releases/v2.0.0.md, "From standalone dori-mode")`);
  }
  if (!serverOnly && !existsSync(join(resolve(dirname(d.exe), ".."), DORI_SRC)) && !existsSync(join(p.lib, DORI_SRC))) {
    throw new Error(`this release carries no Dori (no ${DORI_SRC}/ beside bin/toodo); install Toodo with its install script or npm`);
  }
  if (previous) await stop(d, previous).catch((e: unknown) => { d.log(`toodo: stopping the previous server: ${e instanceof Error ? e.message : String(e)}`); });
  const url = localUrl(base.listen);
  if ((await healthProblem(d, url)) === undefined) {
    throw new Error(`a server already answers on ${url}; stop it, or pick another address with --port or --listen`);
  }

  d.log(`Installing Toodo ${VERSION} to ${p.lib}`);
  copyBundle(d.exe, p.lib);
  // Toodo is started either way: a Dori that could not be set up leaves it running alone, and init exits 1. With
  // --no-dori it is not set up at all, and init exits 0 once the server answers.
  let doriFailure: string | undefined;
  const dori = serverOnly ? undefined : await installDori(d, p.lib).catch((e: unknown) => { doriFailure = e instanceof Error ? e.message : String(e); return undefined; });
  const install: Install = dori ? { ...base, dori } : base;
  mkdirSync(install.dataDir, { recursive: true, mode: 0o700 });
  if (windows) await protectWindowsDir(d, install.dataDir);
  writeAtomic(join(p.config, "data-dir"), `${install.dataDir}\n`);
  writeAtomic(join(p.config, "install.json"), `${JSON.stringify(install, null, 2)}\n`);
  if (manager === "systemd") writeAtomic(p.unit, renderUnit(install));
  if (manager === "launchd") writeAtomic(p.plist, renderPlist(install));
  if (manager === "task") await registerTask(d, install, p.config);
  if (previous?.manager === "systemd" && manager !== "systemd") rmSync(p.unit, { force: true });
  if (previous?.manager === "launchd" && manager !== "launchd") rmSync(p.plist, { force: true });
  if (previous?.manager === "task" && manager !== "task") await removeTask(d, p.config);

  const how = manager === "systemd"
    ? `the systemd user service ${UNIT}`
    : manager === "launchd" ? `the launchd agent ${LAUNCHD_LABEL}` : manager === "task" ? `the logon task ${TASK_PATH}${taskName(d.env)}` : "a background process";
  d.log(`Starting it as ${how}`);
  await start(d, install);
  const problem = await waitHealthy(d, url);
  if (problem !== undefined) {
    d.log(`toodo: the server did not come up: ${problem}; see ${logHint(d.env, install)}`);
    return 1;
  }
  // Dori reaches the server at the address and with the tokens recorded in install.json (its tunables).
  const mcp = install.dori ? registerMcp(d, url, install.dataDir) : undefined;
  // The summary of what runs, then the numbered steps left to the person, then the MCP commands, each under its heading.
  const { bold, yellow } = styles(d.color === true);
  const field = (label: string, value: string): string => `  ${`${label}:`.padEnd(15)}${value}`;
  const reach = await network(d, url, config.listen, install.dataDir);
  const steps = [
    ...(reach.setupCode
      ? [`Link this server to your toodo.dev account: open ${reach.addresses[0] ?? "this server's address"} on another device, enter the setup code ${bold(reach.setupCode)}, and choose "Link to your toodo.dev account"`]
      : [`Link this server to your toodo.dev account: run toodo remote connect here`]),
    `Then sign in with that account from any browser. To sign in without toodo.dev, set a server password instead: run toodo password here`,
    `Open the web app here: ${url}/ (to sign a browser in, run the command its sign-in screen shows in a terminal here)`,
    ...(install.dori ? ["Sign in an AI account in Settings > Machines & accounts, then write to Dori in the chat"] : []),
  ];
  if (manager === "systemd" && (await d.run(["loginctl", "show-user", d.env.USER ?? "", "--property=Linger"])).out.trim() !== "Linger=yes") {
    steps.push(`Keep the service running after you log out (it stops then): loginctl enable-linger ${d.env.USER ?? "$USER"}`);
  }
  const lines = [
    "",
    bold(`Toodo ${VERSION} is running on ${url}`),
    field("Web app", `${url}/`),
    ...(reach.addresses.length > 0 ? [field("Other devices", reach.addresses.join(" or "))] : []),
    field("Data", install.dataDir),
    field("Dori", install.dori
      ? `on; omo reaches this server over MCP (${mcp ?? `no ${join(install.dataDir, "mcp-token")} yet: run toodo init again once the server wrote it`})`
      : serverOnly
        ? "not installed (--no-dori); run toodo init without it to set Dori up"
        : `could not be set up (${doriFailure}); Toodo runs without it until then. Run toodo init again once that is fixed`),
    ...(listensBeyondLoopback(config.listen) ? [`  ${yellow("Warning:")} ${PLAIN_HTTP_WARNING}`] : []),
    "",
    bold("Next steps"),
    ...steps.map((step, i) => `  ${i + 1}. ${step}`),
    ...(values["no-mcp"] ? [] : ["", ...mcpHint(url, install.dataDir, bold)]),
  ];
  for (const line of lines) d.log(line);
  return doriFailure === undefined ? 0 : 1;
};

const installed = (d: Deps): Install => {
  const install = readInstall(paths(d.env, d.platform));
  if (!install) throw new Error("Toodo is not installed for this user; run toodo init first");
  return install;
};

export const status = async (d: Deps): Promise<number> => {
  const install = installed(d);
  const base = localUrl(install.listen);
  const problem = await healthProblem(d, base);
  d.log(`Toodo ${VERSION}, run by ${install.manager === "process" ? "a background process" : install.manager}`);
  d.log(`  ${problem === undefined ? `running on ${base}` : `not answering: ${problem}`}`);
  d.log(`  data: ${install.dataDir}`);
  return problem === undefined ? 0 : 3;
};

/** The root of the npm package `@dubusoft/toodo` when `exe` is the binary its launcher fetched (vendor/bin/toodo), else undefined. */
export const npmPackageOf = (exe: string): string | undefined => {
  const vendor = resolve(dirname(exe), "..");
  const manifest = readText(join(vendor, "..", "package.json"));
  if (basename(vendor) !== "vendor" || manifest === undefined) return undefined;
  return (JSON.parse(manifest) as { name?: unknown }).name === PACKAGE ? resolve(vendor, "..") : undefined;
};

/**
 * `toodo update`: an npm install installs the newest version of its npm channel globally and runs that version's
 * `toodo init`; an install.sh install hands over to `dori update` of the installed bundle, which runs the newest
 * release's install.sh (dori/skills/dori-mode/scripts/src/update.ts).
 */
export const update = async (d: Deps, argv: readonly string[]): Promise<number> => {
  const { values } = parseArgs({ args: [...argv], options: { force: { type: "boolean", default: false } }, strict: true });
  const install = installed(d);
  const noService = install.manager === "process" ? ["--no-service"] : [];
  if (npmPackageOf(d.exe) === undefined) {
    if (!install.dori) throw new Error("Dori, whose dori update updates this install, is not set up; run install.sh again to update");
    const cli = doriCli(install.lib);
    const args = ["update", ...(channelOf(VERSION) === "dev" ? ["--dev"] : []), ...(values.force ? ["--force"] : [])];
    d.log(`toodo: dori ${args.join(" ")} (release ${install.lib})`);
    return d.attach([install.dori.bun, cli, ...args], { PATH: install.dori.path, DORI_BUN: install.dori.bun });
  }
  const check = await checkUpdate(VERSION, d.env.TOODO_NPM_REGISTRY || undefined);
  if (check.latest === null) throw new Error(check.error ?? `npm has no ${check.channel} version of ${PACKAGE}`);
  if (!check.newer && !values.force) {
    d.log(`Toodo ${VERSION} is the newest ${check.channel} version of ${PACKAGE}`);
    return 0;
  }
  const spec = `${PACKAGE}@${check.latest}`;
  d.log(`Updating Toodo ${VERSION} to ${check.latest}: npm install -g ${spec}`);
  if ((await d.attach(["npm", "install", "-g", spec])) !== 0) {
    d.log(`toodo: npm install -g ${spec} failed; Toodo ${VERSION} keeps running`);
    return 1;
  }
  const prefix = await d.run(["npm", "prefix", "-g"]);
  if (prefix.code !== 0) throw new Error(`npm prefix -g failed (exit ${prefix.code}): ${prefix.out.trim()}`);
  // The prefix is the first line: `out` is stdout followed by stderr, where npm prints its warnings.
  return d.attach([join(prefix.out.trim().split("\n")[0] ?? "", "bin", "toodo"), "init", ...noService]);
};

/** The unit Dori's autostart setup writes beside its own (NOTIFY_UNIT of dori/skills/dori-mode/scripts/src/setup.ts), which runs a script in ~/.dori. */
const DORI_NOTIFY_UNIT = "dori-failure-notify@.service";

const writtenByInit = (path: string): boolean => readText(path)?.includes(MARKER.slice(2)) === true;

/** Removes `dir` and each parent above it while they are empty, stopping below `home`. */
const pruneEmpty = (dir: string, home: string): void => {
  for (let at = dir; at.startsWith(`${home}${sep}`) && existsSync(at) && readdirSync(at).length === 0; at = dirname(at)) rmSync(at, { recursive: true });
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * `toodo uninstall`: stops and removes the service, removes what init installed (the release, Dori's bun, command, and
 * skill link, omo's MCP server toodo, the install record), and takes the machine's registrations off with it
 * (host/src/machine-uninstall.ts): the toodo.dev sign-in, a Dori runner installed here with its toodo.dev link, the
 * runners its Dori installed on other machines, and any process left of either. The data directory and the Toodo root
 * (~/.toodo, or TOODO_HOME; ~/.dori on an older install) stay, so a later `toodo init` picks them up, unless `--purge`,
 * which deletes both, with a link to the root and a ~/.dori left beside it, after the person confirms (or `--yes`)
 * and a copy of the database is saved in the temporary directory. hc and omo stay: other programs may use them. Exits 1 when something could not be taken off.
 */
export const uninstall = async (d: Deps, argv: readonly string[]): Promise<number> => {
  const { values } = parseArgs({
    args: [...argv],
    options: { purge: { type: "boolean", default: false }, yes: { type: "boolean", short: "y", default: false } },
    strict: true,
  });
  const install = installed(d);
  const p = paths(d.env, d.platform);
  const home = homeOf(d.env);
  const root = resolveToodoHome(home, (name) => d.env[name]);
  const legacy = legacyHome(home, root);
  const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  // What --purge deletes: the root's real directory first (the root when it is no link itself), then the links to it.
  const rootDir = lstatSync(root.root, { throwIfNoEntry: false })?.isSymbolicLink() ? root.real : root.root;
  const targets = [...new Set([rootDir, root.root, ...(legacy ? [legacy.path] : [])])];
  const what = (path: string): string => path === rootDir
    ? `Dori's settings, secrets, state, and the lead's folder${root.unified ? ", with the clones and worktrees" : ""}`
    : legacy?.kind === "own" && path === legacy.path ? "a Dori root left from before the move to the Toodo root" : `a link to ${root.real}`;
  const base = localUrl(install.listen);
  const elsewhere = remoteRunners(home);
  if (values.purge && !values.yes) {
    const answer = await d.confirm([
      "toodo uninstall --purge also deletes, for good:",
      `  ${install.dataDir}: the database, its backups, chat attachments, tokens, and the toodo.dev sign-in`,
      ...targets.filter(present).map((path) => `  ${path}: ${what(path)}`),
      "Delete them?",
    ].join("\n"));
    if (answer === undefined) throw new Error("--purge deletes the data directory and Dori's state; with no terminal to ask on, add --yes to confirm");
    if (!answer) {
      d.log("Nothing was changed.");
      return 1;
    }
  }

  d.log("Stopping Toodo");
  await stop(d, install).catch((e: unknown) => { d.log(`toodo: stopping the server: ${message(e)}`); });
  if ((await healthProblem(d, base)) === undefined) throw new Error(`the server still answers on ${base}; stop it (${logHint(d.env, install)}) and run toodo uninstall again`);

  // The server is down, so its relay uplink is too: the sign-out goes to toodo.dev with the saved machine token.
  const problems: string[] = [];
  const signedIn = await forgetRemoteAccess(d, install.dataDir);
  if (signedIn !== undefined) problems.push(signedIn);
  const worker = await removeWorkerRunner(d, home, dirname(p.unit), dirname(p.plist));
  problems.push(...worker.problems);
  // Before the release goes: Dori's own command takes each runner off its machine.
  const remote = await removeRemoteRunners(d, elsewhere, install.dori ? { ...install.dori, cli: doriCli(install.lib) } : undefined);
  problems.push(...remote.problems);
  await unloadUpdateJob(d);
  for (const { pid, args } of await stopLeftovers(d, home, p.lib)) problems.push(`toodo: ${args} (pid ${pid}) is still running; stop it with kill ${pid}`);

  const removed: string[] = [...worker.removed];
  const remove = (path: string): void => {
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    rmSync(path, { recursive: true, force: true });
    removed.push(path);
  };
  if (writtenByInit(p.unit)) {
    await d.run(["systemctl", "--user", "disable", UNIT]);
    remove(join(dirname(p.unit), "default.target.wants", UNIT));
    remove(p.unit);
    remove(`${p.unit}.d`);
    await d.run(["systemctl", "--user", "daemon-reload"]);
    await d.run(["systemctl", "--user", "reset-failed", UNIT]);
  }
  if (writtenByInit(p.plist)) {
    await d.run(["launchctl", "bootout", `gui/${d.uid}/${LAUNCHD_LABEL}`]);
    remove(p.plist);
  }
  if (install.manager === "task") {
    await removeTask(d, p.config).catch((e: unknown) => { problems.push(`toodo: ${message(e)}`); });
    removed.push(`the logon task ${TASK_PATH}${taskName(d.env)}`);
  }

  // The copy is taken once the server is stopped, so it holds every write; without one the data is not deleted.
  let snapshot: string | undefined;
  let purge = values.purge;
  const database = join(install.dataDir, DATABASE_FILE);
  if (purge && existsSync(database)) {
    try {
      // A directory of its own (mode 700) and the file's mode 600 keep the copy as private as the data directory.
      snapshot = join(mkdtempSync(join(tmpdir(), "toodo-uninstall-")), DATABASE_FILE);
      const db = openReader(database);
      try {
        exportTo(db, snapshot);
      } finally {
        db.close();
      }
      chmodSync(snapshot, 0o600);
    } catch (e) {
      d.log(`toodo: could not save a copy of the database (${message(e)}); the data directory and ${root.root} stay`);
      snapshot = undefined;
      purge = false;
    }
  }

  // Windows deletes no program while it runs, but moves one: the toodo.exe running this goes to the temporary directory,
  // to be deleted once this command has exited (no process it starts outlives it to do that).
  let running: string | undefined;
  if (d.platform === "win32" && resolve(d.exe).toLowerCase().startsWith(`${resolve(p.lib).toLowerCase()}${sep}`)) {
    running = join(tmpdir(), `toodo-uninstall-${process.pid}.exe`);
    renameSync(d.exe, running);
  }
  for (const dir of [p.lib, `${p.lib}.new`, `${p.lib}.old`]) remove(dir);
  removed.push(...removeDori(home, p.lib));
  // install.sh links ~/.local/bin/toodo to the release; install.ps1 puts the release's bin\ on the user's PATH.
  const command = join(home, ".local", "bin", "toodo");
  if (lstatSync(command, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(command) === join(p.lib, "bin", "toodo")) remove(command);
  if (d.platform === "win32" && (await removeFromUserPath(d, join(p.lib, "bin")))) removed.push(`${join(p.lib, "bin")} from the user's PATH`);
  const mcp = unregisterMcp(home, base);
  if (mcp !== undefined) d.log(`Removed the MCP server toodo from ${mcp}`);
  remove(join(p.config, "install.json"));
  if (purge) {
    remove(join(p.config, "data-dir"));
    if (existsSync(install.dataDir) && !existsSync(database) && readdirSync(install.dataDir).length > 0) {
      d.log(`toodo: ${install.dataDir} holds no Toodo database (${DATABASE_FILE}); left it as it is`);
    } else {
      remove(install.dataDir);
    }
    const link = await forgetLink(d, join(root.runner, "relay", "link.json"), "the Dori runner on this machine");
    if (link === undefined) for (const path of targets) remove(path);
    else problems.push(link, `toodo: ${root.root} stays, as it holds that runner's toodo.dev link`);
    remove(join(dirname(p.unit), DORI_NOTIFY_UNIT));
  }
  for (const dir of [p.config, join(dirname(p.unit), "default.target.wants"), dirname(p.lib), join(home, ".agents", "skills"), ...(purge ? [dirname(install.dataDir)] : [])]) pruneEmpty(dir, home);

  for (const path of removed) d.log(`Removed ${path}`);
  if (running !== undefined) d.log(`Moved the running toodo.exe to ${running}; delete it once this command has exited: Remove-Item '${running}'`);
  d.log("");
  d.log("Toodo is uninstalled.");
  if (snapshot !== undefined) d.log(`  A copy of the database is in ${snapshot}; it is in the temporary directory, so move it to keep it`);
  if (!purge) {
    const data = canonicalPath(install.dataDir);
    const inRoot = data === root.real || data.startsWith(`${root.real}${sep}`);
    const kept = [...(inRoot ? [] : [install.dataDir]), ...targets].filter(present);
    if (kept.length > 0) d.log(`  Kept the data: ${kept.join(" and ")}. toodo init picks it up again; to delete it too: rm -rf ${kept.map((dir) => `'${dir}'`).join(" ")}`);
  }
  if (install.dori) d.log(`  hc and omo stay in ${join(home, ".local", "bin")}, as other programs may use them; remove them with their own uninstallers when nothing does`);
  if (remote.removed.length > 0) d.log(`  Removed Dori's runners on other machines: ${remote.removed.join(", ")}`);
  if (npmPackageOf(d.exe) !== undefined) d.log(`  The toodo command stays: npm uninstall -g ${PACKAGE} removes it`);
  for (const problem of problems) d.log(problem);
  return (values.purge && !purge) || problems.length > 0 ? 1 : 0;
};

export const installCommand = async (d: Deps, command: string, argv: readonly string[]): Promise<number> => {
  switch (command) {
    case "init":
      return init(d, argv);
    case "uninstall":
      return uninstall(d, argv);
    case "update":
      return update(d, argv);
    case "migrate-home":
      return migrateHomeCommand({ ...d, error: d.log }, argv, (rollback) => {
        const p = paths(d.env);
        const install = readInstall(p);
        if (install?.manager !== "systemd") throw new MigrateRefused(`migrate-home requires an installed ${UNIT} systemd user service`);
        const home = d.env.HOME || homedir();
        const layout = hostLayout(d.env, home, dirname(p.unit));
        // The journal always describes the legacy source, even after install.json has been switched to ~/.toodo/data.
        if (!rollback && resolve(install.dataDir) !== layout.serverData) {
          throw new MigrateRefused(`the installed data directory ${install.dataDir} is not the legacy directory ${layout.serverData}`);
        }
        return {
          layout,
          adapter: systemAdapter({
            ...d, home, base: localUrl(install.listen), dataDir: install.dataDir,
            bun: d.env.DORI_BUN || install.dori?.bun || "bun",
          }),
        };
      });
    case "start":
    case "restart": {
      const install = installed(d);
      await start(d, install);
      const problem = await waitHealthy(d, localUrl(install.listen));
      if (problem !== undefined) {
        d.log(`toodo: the server did not come up: ${problem}; see ${logHint(d.env, install)}`);
        return 1;
      }
      d.log(`Toodo is running on ${localUrl(install.listen)}`);
      return 0;
    }
    case "stop":
      await stop(d, installed(d));
      d.log("Toodo is stopped");
      return 0;
    case "status":
      return status(d);
    case "remote": {
      const install = installed(d);
      return remoteCommand(d, { base: localUrl(install.listen), dataDir: install.dataDir }, argv);
    }
    case "password":
      return passwordCommand({ log: d.log, ask: askSecret, terminal: process.stdin.isTTY === true }, installed(d).dataDir, argv);
    default:
      d.log(USAGE);
      return command === "--help" || command === "-h" || command === "help" ? 0 : 2;
  }
};
