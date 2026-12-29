# Removes the dori runner from this Windows user: ends the runner, unregisters the \dori\dori-runner task, and
# deletes bin, bun, logs and the pid files. -Purge also deletes keys, state, outbox and everything else in the
# runner directory. Run dori runner evacuate from the supervisor first, so unacknowledged events are exported.
# The install fills in the functions that stop the runner (WIN_RUNNER_FUNCTIONS in service.ts). ASCII only.
param([switch]$Purge)

$ErrorActionPreference = 'Continue'
$R = Split-Path -Parent $PSScriptRoot
# @RUNNER_FUNCTIONS@

Stop-DoriRunner
Invoke-DoriTask '/Query' -Try
if ($LASTEXITCODE -eq 0) { Invoke-DoriTask '/Delete', '/F' }

if ($Purge) {
  Remove-Item -LiteralPath $R -Recurse -Force
} else {
  foreach ($Name in 'bin', 'bun', 'logs', 'runner-task.pid', 'runner-task-wrapper.pid') {
    $Path = Join-Path $R $Name
    if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }
  }
}
