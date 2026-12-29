import { RUNNER_DIR_PS1, RUNNER_DIR_SH } from "../../../../../../server/src/home/root.ts";
import { encodedPowerShell, type MachineKind } from "../remote-guard.ts";
import { RUNNER_LAUNCHD_LABEL, RUNNER_UNIT } from "./unit-names.ts";

/** The Windows runner's scheduled task. */
const WIN_TASK = "\\dori\\dori-runner";

/**
 * PowerShell functions that control the Windows runner in the runner directory `$R`, which the script using them sets
 * first. Windows refuses CIM (the ScheduledTasks cmdlets, Win32_Process) and `taskkill` to a standard user signed in
 * over ssh, so they use schtasks.exe, Get-Process and Stop-Process; `taskkill` only adds the children where allowed.
 *
 * - `Invoke-DoriTask` runs `schtasks.exe` on the runner's task; a failure throws unless `-Try` is given.
 * - `Stop-DoriRunner` ends the task, then the processes behind it: the wrapper first, since ending the task ends only
 *   its conhost and the wrapper would start the runner again 5 s later, then the shell the wrapper started, then the
 *   runner itself, whose pid is in its `health` file even when the wrapper's records were lost. A process is ended only
 *   when it has the expected name and started before its record was written, so a reused pid is never killed. A process
 *   that is still there after 10 s throws and keeps its record: an old runner left running would hold the serve lock,
 *   and the new one could never start.
 */
export const WIN_RUNNER_FUNCTIONS = [
  "function Invoke-DoriTask([string[]]$Argv, [switch]$Try) {",
  "  $ErrorActionPreference = 'Continue'",
  `  $Out = & schtasks.exe @Argv /TN '${WIN_TASK}' 2>&1`,
  "  if ($LASTEXITCODE -ne 0 -and -not $Try) { throw ('schtasks ' + $Argv[0] + ' exited with ' + $LASTEXITCODE + ': ' + ($Out -join ' ')) }",
  "}",
  "function Stop-DoriProcess([string]$Record, [string]$Name) {",
  "  $ErrorActionPreference = 'Continue'",
  "  $Path = Join-Path $R $Record",
  "  if (-not (Test-Path -LiteralPath $Path)) { return }",
  "  if (-not ([IO.File]::ReadAllText($Path) -match '^\\s*(?:\\{\"pid\":)?(\\d+)')) { return }",
  "  $Id = [int]$Matches[1]",
  "  $Proc = Get-Process -Id $Id -ErrorAction SilentlyContinue",
  "  if (-not $Proc -or $Proc.ProcessName -ne $Name -or $Proc.StartTime -gt (Get-Item -LiteralPath $Path).LastWriteTime) { return }",
  "  & taskkill.exe /PID $Id /T /F 2>&1 | Out-Null",
  "  Stop-Process -Id $Id -Force -ErrorAction SilentlyContinue",
  "  for ($N = 0; Get-Process -Id $Id -ErrorAction SilentlyContinue; $N++) {",
  "    if ($N -ge 40) { throw ('the old runner is still running: Windows did not end ' + $Name + ' (pid ' + $Id + ')') }",
  "    Start-Sleep -Milliseconds 250",
  "  }",
  "}",
  "function Stop-DoriRunner {",
  "  Invoke-DoriTask '/End' -Try",
  "  Stop-DoriProcess 'runner-task-wrapper.pid' 'powershell'",
  "  Stop-DoriProcess 'runner-task.pid' 'cmd'",
  "  Stop-DoriProcess 'health' 'bun'",
  "  foreach ($Name in 'runner-task-wrapper.pid', 'runner-task.pid') { Remove-Item -LiteralPath (Join-Path $R $Name) -Force -ErrorAction SilentlyContinue }",
  "}",
].join("\n");

/**
 * The runner CLI on a worker. POSIX: the install wrapper when present, else the bundle run with the bun the login would
 * find. Windows: the installed `dori.ps1` shim through an encoded PowerShell command, with its exit status. Both look in
 * the runner directory the host resolves (RUNNER_DIR_SH, RUNNER_DIR_PS1).
 */
export const remoteRunnerCli = (args: string, kind: MachineKind = "posix"): string =>
  kind === "windows"
    ? encodedPowerShell(`${RUNNER_DIR_PS1}; & (Join-Path $R 'bin\\dori.ps1') ${args}; exit $LASTEXITCODE`)
    : `${RUNNER_DIR_SH}; if [ -x "$R/bin/dori" ]; then "$R/bin/dori" ${args}; else PATH="$HOME/.bun/bin:$PATH" bun "$R/bin/dori.js" ${args}; fi`;

/**
 * Restarts or stops the runner's service on a worker. POSIX: launchd on Darwin and systemd elsewhere; the exit status is
 * the service manager's. Windows: restart stops the runner (`Stop-DoriRunner`) and starts its task; stop disables the
 * task and stops the runner; a scheduler error or a runner that does not end exits 1.
 */
export const remoteRunnerService = (action: "restart" | "stop", kind: MachineKind = "posix"): string => {
  if (kind === "windows") {
    const steps = action === "restart"
      ? ["Stop-DoriRunner", "Invoke-DoriTask '/Run'"]
      : ["Invoke-DoriTask '/Change', '/DISABLE'", "Stop-DoriRunner"];
    return encodedPowerShell([
      "$ErrorActionPreference = 'Stop'",
      RUNNER_DIR_PS1,
      WIN_RUNNER_FUNCTIONS,
      "try {",
      ...steps,
      "} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }",
      "exit 0",
    ].join("\n"));
  }
  const darwin = action === "restart"
    ? `launchctl kickstart -k "$D/${RUNNER_LAUNCHD_LABEL}"`
    : `launchctl disable "$D/${RUNNER_LAUNCHD_LABEL}" && launchctl bootout "$D/${RUNNER_LAUNCHD_LABEL}"`;
  return `if [ "$(uname -s)" = Darwin ]; then ${RUNNER_DIR_SH}; D=$(cat "$R/launchd-domain" 2>/dev/null || echo "gui/$(id -u)"); ${darwin}; else systemctl --user ${action} ${RUNNER_UNIT}; fi`;
};
