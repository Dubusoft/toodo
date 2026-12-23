import { Database } from "bun:sqlite";
import { RUNNER_DIR_PS1, RUNNER_DIR_SH } from "../../../../../../server/src/home/root.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { encodedPowerShell, machineKind, sshArgv, type GuardMachine, type KindResult } from "../remote-guard.ts";
import { RUN_TIMEOUT_CODE, type Ran, type Runner } from "../run.ts";
import { hcRuntime } from "../runtime/hc.ts";
import { HC_PANE_PREFIX } from "../runtime/types.ts";
import { HC_RUNNER_TERMINAL, hcDetail } from "./install.ts";
import { readRunnerEndpoints } from "./endpoints.ts";
import { HUB_FILE, readRunnerRows } from "./hub.ts";
import { readRunnerMachines } from "./machines.ts";
import { WIN_KILL_RUNNER, WIN_TASK_NAME, WIN_TASK_PATH } from "./service.ts";
import { RUNNER_LAUNCHD_LABEL, RUNNER_UNIT } from "./unit-names.ts";
import { stepper, type Progress } from "./steps.ts";

/**
 * `dori runner remove LABEL`'s remote half, the inverse of installRunner: stops and deletes the runner on a worker over
 * ssh, or over this host's hc for a runner installed there (`transport` "hc"). POSIX workers get `removeScript` on the
 * stdin of the fixed command `sh -s` (over hc `hc exec -i --on LABEL sh -s`, after the kept terminal
 * `<label>/dori-runner` the runner runs in is closed); Windows workers get `windowsRemoveScript` as an encoded
 * PowerShell command. Either script stops the runner's service and any runner process left, signs the runner's
 * toodo.dev link (`relay/link.json`, from `dori runner relay-link`) out of the owner's account, and deletes
 * the runner directory `<root>/runner` (the Toodo root as RUNNER_DIR_SH / RUNNER_DIR_PS1 resolve it), keys included, so
 * a later install enrolls fresh; the root itself stays. hc's core and its autostart
 * unit or agent are left alone (stopping the core would end every lane on the host). An ssh runner this host's hc
 * knows as a machine for the web live view (`hcMachine`, install.ts) is then forgotten there with `hc machine rm`,
 * best-effort (its terminals keep running on the host).
 */

export const REMOVE_TIMEOUT_MS = 60_000;

export type RemoveFailure = "RUNNER_REMOVE_UNREACHABLE" | "RUNNER_REMOVE_UNSUPPORTED" | "RUNNER_REMOVE_FAILED";
/** `linkKept`: the toodo.dev service that did not sign the runner's link out; the machine stays on that account page. */
export type RemoveResult = { readonly ok: true; readonly linkKept?: string } | { readonly ok: false; readonly code: RemoveFailure; readonly detail: string };

export type RemoveDeps = {
  readonly run: Runner;
  /** How the machine runs commands; defaults to `machineKind`. */
  readonly kind?: (run: Runner, machine: GuardMachine) => Promise<KindResult>;
  /** Receives a `RUNNER_STEP` line as each step starts, finishes or fails. */
  readonly progress?: Progress;
};

/** `hcMachine`: this host's hc knows `label` as a machine. */
export type RemoveRequest = { readonly machine: GuardMachine; readonly label: string; readonly transport?: "ssh" | "hc"; readonly hcMachine?: boolean };

/** The first line the script prints over hc, which tells its own exit code from hc's. */
const HC_REMOVE_START = "DORI_REMOVE_START";

/** What a runner process's command line holds, whether its service or an hc terminal (a relative path) started it. */
const RUNNER_PROCESS = String.raw`\.(dori|toodo)/runner/bin/dori\.js runner serve`;

/**
 * The POSIX sh uninstall, branching on `uname -s`: it stops the service and any runner process left, signs the runner's
 * toodo.dev link out (DORI_LINK_FORGOTTEN, or DORI_LINK_KEPT <service> when the service did not take it; a 401 means it
 * was signed out already), deletes the runner directory, prints DORI_REMOVED and exits 0.
 */
export const removeScript = (): string => [
  "set -u",
  RUNNER_DIR_SH,
  "OS=$(uname -s)",
  'if [ "$OS" = Linux ]; then',
  `  systemctl --user disable --now ${RUNNER_UNIT} >/dev/null 2>&1 || :`,
  `  rm -f "$HOME/.config/systemd/user/${RUNNER_UNIT}" || exit 1`,
  "  systemctl --user daemon-reload >/dev/null 2>&1 || :",
  'elif [ "$OS" = Darwin ]; then',
  '  D=$(cat "$R/launchd-domain" 2>/dev/null || echo "gui/$(id -u)")',
  `  launchctl bootout "$D/${RUNNER_LAUNCHD_LABEL}" >/dev/null 2>&1 || :`,
  `  rm -f "$HOME/Library/LaunchAgents/${RUNNER_LAUNCHD_LABEL}.plist" || exit 1`,
  "fi",
  `pkill -f '${RUNNER_PROCESS}' >/dev/null 2>&1 || :`,
  'L="$R/relay/link.json"',
  'if [ -f "$L" ]; then',
  String.raw`  S=$(sed -n 's/^ *"service": *"\([^"]*\)".*/\1/p' "$L")`,
  String.raw`  K=$(sed -n 's/^ *"machineToken": *"\([^"]*\)".*/\1/p' "$L")`,
  // The token reaches curl on its stdin as a header, never on a command line ps shows.
  "  C=$(printf 'authorization: Bearer %s\\n' \"$K\" | curl -sS -m 15 -o /dev/null -w '%{http_code}' -X POST -H @- -H 'content-type: application/json' -d '{}' \"${S%/}/api/v1/remote/forget\" 2>/dev/null) || C=000",
  "  case \"$C\" in 2??|401) printf 'DORI_LINK_FORGOTTEN\\n' ;; *) printf 'DORI_LINK_KEPT %s\\n' \"$S\" ;; esac",
  "fi",
  'rm -rf "$R" || exit 1',
  "printf 'DORI_REMOVED\\n'",
  "exit 0",
  "",
].join("\n");

const TASK = `-TaskPath '${WIN_TASK_PATH}' -TaskName '${WIN_TASK_NAME}'`;

/** The Windows uninstall, as templates/uninstall.ps1 -Purge does it. */
export const windowsRemoveScript = (): string => [
  "$ErrorActionPreference = 'Continue'",
  `if (Get-ScheduledTask ${TASK} -ErrorAction SilentlyContinue) {`,
  `  Stop-ScheduledTask ${TASK} -ErrorAction SilentlyContinue`,
  `  Unregister-ScheduledTask ${TASK} -Confirm:$false`,
  "}",
  WIN_KILL_RUNNER,
  RUNNER_DIR_PS1,
  "$L = Join-Path $R 'relay\\link.json'",
  "if (Test-Path -LiteralPath $L) {",
  "  $K = Get-Content -Raw -LiteralPath $L | ConvertFrom-Json",
  "  try {",
  "    Invoke-RestMethod -Method Post -Uri ($K.service.TrimEnd('/') + '/api/v1/remote/forget') -Headers @{ Authorization = 'Bearer ' + $K.machineToken } -ContentType 'application/json' -Body '{}' -TimeoutSec 15 | Out-Null",
  "    Write-Output 'DORI_LINK_FORGOTTEN'",
  "  } catch {",
  "    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { Write-Output 'DORI_LINK_FORGOTTEN' } else { Write-Output ('DORI_LINK_KEPT ' + $K.service) }",
  "  }",
  "}",
  "if (Test-Path -LiteralPath $R) { Remove-Item -LiteralPath $R -Recurse -Force }",
  "if (Test-Path -LiteralPath $R) { [Console]::Error.WriteLine('could not delete ' + $R); exit 1 }",
  "Write-Output 'DORI_REMOVED'",
  "exit 0",
].join("\n");

const removeResult = (r: Ran): RemoveResult => {
  if (r.code === 0) {
    const kept = /^DORI_LINK_KEPT (.*)$/m.exec(r.out)?.[1]?.trim();
    return kept === undefined ? { ok: true } : { ok: true, linkKept: kept };
  }
  const detail = (r.err.trim().split("\n").at(-1) ?? "") || `exit ${r.code}`;
  if (r.timedOut || r.code === RUN_TIMEOUT_CODE || r.code === 255) return { ok: false, code: "RUNNER_REMOVE_UNREACHABLE", detail };
  return { ok: false, code: "RUNNER_REMOVE_FAILED", detail };
};

/** How `dori runner remove` proceeds: uninstall over ssh or hc, clean up local state only, or fail as unknown. */
export type RemovePlan =
  | { readonly kind: "remote"; readonly machine: GuardMachine; readonly transport: "ssh" | "hc" }
  | { readonly kind: "local" }
  | { readonly kind: "unknown" };

/**
 * A label this host's hc knows as a machine (`viaHc`, as `dori runner install` decides) is uninstalled over hc, one
 * among `machines` over ssh; any other is cleaned up locally when it has local state, else unknown.
 */
export const planRemove = (machines: readonly GuardMachine[], label: string, hasLocalState: boolean, viaHc = false): RemovePlan => {
  const machine = machines.find((m) => m.label === label);
  if (viaHc) return { kind: "remote", machine: machine ?? { label, target: label }, transport: "hc" };
  if (machine) return { kind: "remote", machine, transport: "ssh" };
  return hasLocalState ? { kind: "local" } : { kind: "unknown" };
};

/** Whether the supervisor holds anything for `label`: a `runners` or `runner_keys` row, an endpoint, or a machine. */
export const hasLocalRunnerState = (stateDir: string, label: string): boolean => {
  if (readRunnerRows(stateDir).some((r) => r.label === label)) return true;
  if (label in readRunnerEndpoints(stateDir) || label in readRunnerMachines(stateDir)) return true;
  const path = join(stateDir, HUB_FILE);
  if (!existsSync(path)) return false;
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT 1 FROM runner_keys WHERE label = ?").get(label) !== null;
  } catch {
    return false;
  } finally {
    db.close();
  }
};

/** removeRunner over this host's hc: the kept terminal goes first, then the script runs on `hc exec`. */
const removeOverHc = async (deps: RemoveDeps, req: RemoveRequest, step: ReturnType<typeof stepper>): Promise<RemoveResult> => {
  const terminal = `${req.label}/${HC_RUNNER_TERMINAL}`;
  step("connect", "done", `hc machine ${req.label}`);
  step("uninstall", "start", `close the hc terminal ${terminal}, stop the runner, delete its runner directory`);
  await hcRuntime(deps.run).close(`${HC_PANE_PREFIX}${terminal}`);
  const r = await deps.run(["hc", "exec", "-i", "--on", req.label, "sh", "-s"], { stdin: `printf '${HC_REMOVE_START}\\n'\n${removeScript()}`, timeoutMs: REMOVE_TIMEOUT_MS });
  // Without the script's first line the exit code is hc's own (the machine is unreachable, hc failed), not the script's.
  const result: RemoveResult = r.code !== 0 && !r.out.includes(HC_REMOVE_START)
    ? { ok: false, code: "RUNNER_REMOVE_UNREACHABLE", detail: hcDetail("exec", r) }
    : removeResult(r);
  if (result.ok) step("uninstall", "done");
  else step("uninstall", "failed", `${result.code} ${result.detail}`);
  return result;
};

export const removeRunner = async (deps: RemoveDeps, req: RemoveRequest): Promise<RemoveResult> => {
  const step = stepper(deps.progress, req.label);
  step("connect", "start", req.transport === "hc" ? `hc machine ${req.label}` : req.machine.target);
  if (req.transport === "hc") return removeOverHc(deps, req, step);
  const k = await (deps.kind ?? machineKind)(deps.run, req.machine);
  if (!k.ok) {
    const code = k.unsupported ? "RUNNER_REMOVE_UNSUPPORTED" : "RUNNER_REMOVE_UNREACHABLE";
    step("connect", "failed", `${code} ${k.detail}`);
    return { ok: false, code, detail: k.detail };
  }
  step("connect", "done", k.kind);
  step("uninstall", "start", k.kind === "windows" ? "stop and unregister the scheduled task, delete the runner directory" : "stop and delete the runner service, delete the runner directory");
  const r = k.kind === "windows"
    ? await deps.run(sshArgv(req.machine.target, encodedPowerShell(windowsRemoveScript())), { timeoutMs: REMOVE_TIMEOUT_MS })
    : await deps.run(sshArgv(req.machine.target, "sh -s"), { stdin: removeScript(), timeoutMs: REMOVE_TIMEOUT_MS });
  const result = removeResult(r);
  if (result.ok) step("uninstall", "done");
  else step("uninstall", "failed", `${result.code} ${result.detail}`);
  if (result.ok && req.hcMachine) {
    const rm = await deps.run(["hc", "--json", "machine", "rm", req.label], { timeoutMs: REMOVE_TIMEOUT_MS });
    if (rm.code === 0) step("live view", "done", `hc machine ${req.label} forgotten`);
    else step("live view", "failed", `${hcDetail("machine rm", rm)}; run hc machine rm ${req.label} here`);
  }
  return result;
};
