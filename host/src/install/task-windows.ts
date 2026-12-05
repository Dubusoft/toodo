// The Windows logon task: its name, the wrapper script it runs and its definition, and registering, stopping, and
// removing it through PowerShell and schtasks.exe.
import { rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

import type { Env, Ran } from "../util.ts";
import type { Deps } from "./lifecycle.ts";
import { binaryOf, type Install, writeAtomic } from "./paths.ts";
import { xml } from "./unit-launchd.ts";
import { environment, MARKER } from "./unit-systemd.ts";

export const TASK_PATH = "\\toodo\\";
/** The task name of releases that registered one task for the whole machine, which another Windows user could not replace. */
const LEGACY_TASK_NAME = "toodo-server";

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
const TASK_SCRIPT = "toodo-task.ps1";

const psq = (value: string): string => `'${value.replace(/'/g, "''")}'`;

export const pidFile = (install: Install): string => join(install.dataDir, "server.pid");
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

export const mustPowershell = async (d: Deps, what: string, script: string): Promise<void> => {
  // A script that got to its end succeeded: without the exit, a failed last statement it tolerates (a Remove-Item of a
  // file that is not there) would make powershell exit 1.
  const ran = await powershell(d, `$ErrorActionPreference = 'Stop'\n${script}\nexit 0`);
  if (ran.code !== 0) throw new Error(`${what} failed (exit ${ran.code}): ${ran.out.trim()}`);
};

// schtasks.exe rather than the ScheduledTasks cmdlets: those go through CIM, which a standard user signed in over ssh
// is refused ("Cannot connect to CIM server. Access denied"), while schtasks talks to the Task Scheduler directly.
export const taskTn = (env: Env): string => psq(`${TASK_PATH}${taskName(env)}`);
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
export const registerTask = async (d: Deps, install: Install, config: string): Promise<void> => {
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
export const removeTask = async (d: Deps, config: string): Promise<void> => {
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
export const removeFromUserPath = async (d: Deps, dir: string): Promise<boolean> => {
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
export const stopTaskScript = (env: Env, install: Install, legacy: boolean): string => [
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
