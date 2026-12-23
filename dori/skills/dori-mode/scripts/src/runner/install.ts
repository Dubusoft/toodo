import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodedPowerShell, machineKind, sshArgv, type GuardMachine, type KindResult } from "../remote-guard.ts";
import { LANE_SANDBOX_MACOS_TEMPLATE, LANE_SANDBOX_TEMPLATE, laneSandboxScript } from "../lane-sandbox-install.ts";
import { RUN_TIMEOUT_CODE, type Ran, type Runner } from "../run.ts";
import { WIN_KILL_RUNNER, WIN_TASK_NAME, WIN_TASK_PATH } from "./service.ts";
import { RUNNER_LAUNCHD_LABEL, RUNNER_UNIT } from "./unit-names.ts";
import { RUNNER_VERSION_DEFINE, sourceVersion } from "./version.ts";
import type { RunnerRelayLink } from "../../../../../../src/lib/machines.ts";
import type { SupervisorAuth } from "./auth.ts";
import { writeRunnerEndpoint } from "./endpoints.ts";
import { writeHcMachine } from "./hc-machines.ts";
import { type InstallTransport, writeRunnerTransport } from "./machines.ts";
import { decodeFrame, encodeFrame, supervisorControl, type RunnerControlBodies } from "./protocol.ts";
import { isPrivateListen } from "./ws-transport.ts";
import { stepper, type Progress } from "./steps.ts";
import { HC_CORE_UNIT, HC_CORE_UNIT_TEMPLATE, HC_INSTALL_URL, HC_LAUNCHD_LABEL, HC_LAUNCHD_PLIST_TEMPLATE, hcMachineNames, hcRuntime } from "../runtime/hc.ts";
import { HC_PANE_PREFIX } from "../runtime/types.ts";
import { OMO_INSTALL_URL, OMO_WINDOWS_INSTALL_URL } from "../tool-jobs.ts";
import { ENROLL_DIR_UNSAFE_EXIT } from "./fs-safety.ts";
import { RUNNER_DIR_PS1, RUNNER_DIR_SH } from "../../../../../../server/src/home/root.ts";
import { sha256 } from "../hash.ts";

/**
 * Installs or upgrades the runner on a remote Linux or macOS machine over ssh, as design 3.2 and 5.4 lay out. The ssh
 * command line is always the fixed `sh -s`; the whole install - the CLI bundle, the systemd unit, the launchd plist,
 * the one-time enrollment code and the supervisor key fingerprint - travels on ssh's stdin as one POSIX sh script
 * that branches on `uname -s`. The code and fingerprint
 * are shell variables inside that script and reach the enrolling process through a pipe from the `printf` builtin,
 * so they never appear in any process's argv on either machine. A first install returns the runner's `enroll` proof
 * on SSH stdout and exits 9 before starting a service. The installer accepts it with its local SupervisorAuth and
 * sends `enroll.ok` on stdin in a second pass, which pins the key and starts the service. No network listener or
 * running supervisor is needed for enrollment. Reinstalls with an already pinned key need only one pass.
 *
 * The runner directory `<root>/runner` (`$R` below) follows the Toodo root as RUNNER_DIR_SH resolves it on the host
 * (`~/.toodo` on a migrated host), and every unit, plist and wrapper the script writes names that resolved directory.
 * On both systems the script writes the bundle to `<root>/runner/bin/dori.js` through a temporary file and `mv`, the
 * `<root>/runner/bin/dori` wrapper that runs it with an absolute bun, creates `<root>/runner/evidence` (or tightens an
 * existing one) at 0700, and enrolls once (skipped when
 * `<root>/runner/keys/supervisor.pub` already exists, so a reinstall or upgrade keeps the runner's keys; a pasted
 * install enrolls every time, see EnrollIssue `reenroll`). An existing runner-config.json is normalized by the new
 * bundle (`runner normalize-config`, migrate-config.ts) when its paths still name a legacy root that is only a symlink.
 *
 * Linux needs `bun` on the remote PATH; it writes `~/.config/systemd/user/dori-runner.service`, turns on linger, and
 * enables and restarts the unit so a new bundle takes effect.
 *
 * macOS takes `bun` from PATH, then from `<root>/runner/bun/bun`, `/opt/homebrew/bin`, `/usr/local/bin` or
 * `~/.bun/bin`, and otherwise downloads the latest release zip into `<root>/runner/bun/bun`. It writes the launchd
 * user agent `~/Library/LaunchAgents/com.dori.runner.plist` (KeepAlive), boots it into `gui/<uid>` (or `user/<uid>`
 * when no GUI session exists), kickstarts it, and records that domain in `<root>/runner/launchd-domain`. Nothing
 * outside the Toodo root and that plist is touched.
 *
 * hc (herdr-core), the only terminal runtime, is looked up on the user's login-shell PATH, which becomes its core's
 * PATH (every lane shell hc opens inherits it). An hc it lacks is taken from `~/.local/bin`, or installed there with its
 * release installer, and so is omo (the lanes' agent) with its own; that directory then joins the script's PATH and the
 * login PATH, so nothing needs a new terminal. Both installs come after the enrollment, so their time does not count
 * against the one-time code's 10 minutes. When hc's installer fails the script exits 7 before any service or agent is
 * written; an omo that could not be installed is printed (`RUNNER_OMO_MISSING`) and the install goes on. Its core gets an
 * autostart (runtime/hc.ts HC_CORE_UNIT, HC_LAUNCHD_LABEL): Linux writes `~/.config/systemd/user/hc-core.service`, which
 * the runner unit only Wants= and is After=, enables it and starts it (`hc server start` is a no-op while a core runs);
 * macOS writes `~/Library/LaunchAgents/com.dori.hc.plist` (a one-shot `hc server start` at login) into the runner's
 * launchd domain and bootstraps it only when it is not loaded yet (a loaded agent is never booted out: one written by an
 * older install runs the core itself as `hc serve`, and booting it out would end the core and its lanes). It
 * prints `DORI_HC enabled` on success.
 *
 * Script exit codes: 0 installed; 3 no usable `bun`; 4 unsupported OS; 5 enrollment refused or failed; 6 service
 * manager (systemd, linger or launchd) failed; 7 no `hc` on the login PATH and its installer failed; 8 a POSIX shell on Windows (Git Bash,
 * MSYS, Cygwin), which `installRunner` retries as a Windows install; 9 enrollment response needed; 11 the runner
 * directory failed its safety check before enrolling (fs-safety.ts prints `RUNNER_DIR_UNSAFE` and a `To fix:` line; the
 * code is not used); anything else is a generic failure.
 * ssh's own 255 or a timeout is unreachable.
 *
 * An hc host (`InstallRequest.transport` "hc") is reached through the supervisor host's hc instead of ssh, and its runner
 * runs in an hc terminal rather than a service unit: the machine is added once with `hc machine add --install --name
 * <label>` (which copies hc there), the bundle and both lane-sandbox wrappers go up with `hc file write` as `.tmp` files
 * in the machine's home (HC_UPLOADS), the same script in its "hc" mode runs on `hc exec -i ... sh -s` (it moves those
 * files into the resolved runner directory instead of carrying them, writes no unit or agent, stops one an earlier ssh
 * install left, and prints `DORI_BUN <path>` and `DORI_RUNNER <runner dir>` instead of starting a service), enrollment takes the same two passes, and the runner is (re)started as the kept
 * terminal `<label>/dori-runner` (`hc run --keep`), replacing the previous one. Its first line, `DORI_INSTALL_START`,
 * tells the script's own exit codes from hc's.
 *
 * Windows workers (`machineKind` says `windows`) get `windowsInstallScript` instead, with the same exit code meanings
 * (a Windows install never exits 7: the runner installs hc there itself when its first lane opens, runtime/hc.ts ensureHc;
 * the script installs a missing omo with omo's install.ps1).
 * Nothing travels on ssh's stdin there (a large script streamed into a PowerShell console host's stdin does not reliably
 * finish): each pass uploads the script with scp as `.dori-runner-install-<random>.ps1` into the user's profile directory
 * (the scp start directory on Windows OpenSSH), then runs the short `winRun` encoded command over ssh, which reads that
 * file, deletes it (it holds the one-time enrollment code) and runs its text as a scriptblock.
 *
 * Every ssh install or upgrade, POSIX or Windows, then adds the host to this host's hc under the runner's label (`hc
 * machine add --install`, which copies hc there; Windows gets hc's x64 build) and records it in hc-machines.ts, so the
 * web live view attaches its lanes as `<label>/tN`. The runner itself stays where ssh put it. When hc cannot add it the
 * install still succeeds and the live view falls back to the runner's screen reads. Each successful install records
 * its transport (machines.ts writeRunnerTransport), which later upgrades and removes follow.
 */

export const RUNNER_REMOTE_UNIT_TEMPLATE = join(import.meta.dir, "..", "..", "templates", "dori-runner-remote.service");
export const RUNNER_LAUNCHD_PLIST_TEMPLATE = join(import.meta.dir, "..", "..", "templates", "dori-runner-launchd.plist");
export const RUNNER_CLI_ENTRY = join(import.meta.dir, "bin.ts");
export const INSTALL_TIMEOUT_MS = 180_000;
/** The ssh step of a Windows pass: a first install downloads and expands the pinned Bun zip, perhaps twice. */
export const WIN_INSTALL_TIMEOUT_MS = 600_000;
const HEREDOC = "DORI_RUNNER_EOF";
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENROLL_VALUE = /^[A-Za-z0-9_:=+/.-]+$/;

export const INSTALL_EXIT = {
  noBun: 3, notLinux: 4, enroll: 5, systemd: 6, noHc: 7, windowsShell: 8, enrollPending: 9, runnerDir: ENROLL_DIR_UNSAFE_EXIT,
} as const;

export type InstallFailure =
  | "RUNNER_INSTALL_UNREACHABLE"
  | "RUNNER_INSTALL_UNSUPPORTED"
  | "RUNNER_INSTALL_NO_BUN"
  | "RUNNER_INSTALL_NO_HC"
  | "RUNNER_INSTALL_ENROLL_FAILED"
  | "RUNNER_LISTEN_REFUSED"
  | "RUNNER_INSTALL_FAILED";
/**
 * What the install did with hc: wrote and enabled its core autostart unit (or launchd agent), `DORI_HC enabled`; or, over
 * the hc transport, started the runner in the kept hc terminal HC_RUNNER_TERMINAL.
 */
export type HcInstall = "enabled" | "terminal";
export type InstallResult =
  | { readonly ok: true; readonly version: string; readonly hc?: HcInstall }
  | { readonly ok: false; readonly code: InstallFailure; readonly detail: string };

/** The hc part of the `RUNNER_INSTALLED` line: `hc=enabled ...` when the script reported it (a POSIX host), `hc=terminal ...` after an hc install, else `hc=unknown`. */
export const hcInstallNote = (hc: HcInstall | undefined): string =>
  hc === "enabled" ? "hc=enabled (its core starts at boot)" : hc === "terminal" ? `hc=terminal (the runner runs in the kept hc terminal ${HC_RUNNER_TERMINAL})` : "hc=unknown";

/** The hc terminal a runner installed over hc runs in, on its machine: `<label>/dori-runner`. */
export const HC_RUNNER_TERMINAL = "dori-runner";
/** The first line the script prints in its "hc" mode: without it, a failed `hc exec` is hc's own failure. */
const HC_SCRIPT_START = "DORI_INSTALL_START";
/**
 * Where an hc install uploads the files the script moves into place, relative to the machine's home: the runner
 * directory is known only once the script has resolved it there.
 */
const HC_UPLOADS = { bundle: ".toodo-runner-bundle.tmp", linux: ".toodo-runner-lane-sandbox.linux.tmp", macos: ".toodo-runner-lane-sandbox.macos.tmp" } as const;

/** hc's core unit and launchd plist texts (default: runtime/hc.ts HC_CORE_UNIT_TEMPLATE, HC_LAUNCHD_PLIST_TEMPLATE); their `@NAME@` markers are filled on the remote host. */
export type HcTemplates = { readonly unit: string; readonly plist: string };
const hcTemplates = (): HcTemplates => ({ unit: readFileSync(HC_CORE_UNIT_TEMPLATE, "utf8"), plist: readFileSync(HC_LAUNCHD_PLIST_TEMPLATE, "utf8") });

/**
 * The enrollment a script carries: the one-time code, the supervisor fingerprint it pins, the supervisor's reply after
 * the exchange, and for a pasted enrollment of a server signed in to toodo.dev the relay link the runner links itself
 * with (once: a runner that has `relay/link.json` keeps it). `reenroll` (a pasted enrollment) enrolls even when a
 * supervisor key is pinned already: the computer may have been removed in the web app, which revoked its key and dropped
 * its endpoints on the supervisor only, and the supervisor records a pasted runner's endpoints at the exchange.
 */
export type EnrollIssue = {
  readonly code: string; readonly fingerprint: string; readonly reply?: string; readonly relayLink?: RunnerRelayLink; readonly reenroll?: boolean;
};

export type InstallDeps = {
  readonly run: Runner;
  readonly bundle: () => Promise<string>;
  /** The remote unit template text; defaults to templates/dori-runner-remote.service. */
  readonly unitTemplate?: string;
  /** The remote launchd plist template text; defaults to templates/dori-runner-launchd.plist. */
  readonly plistTemplate?: string;
  /** hc's core unit and plist texts; default to templates/hc-core.service and templates/dori-hc-launchd.plist. */
  readonly hcTemplates?: HcTemplates;
  /** The Windows payload templates; default to the files under templates/. */
  readonly windowsTemplates?: WindowsTemplates;
  /** The lane-sandbox wrapper a Linux host gets as `<root>/runner/bin/lane-sandbox`; defaults to templates/lane-sandbox.sh. */
  readonly laneSandbox?: string;
  /** The lane-sandbox wrapper a macOS host gets there instead; defaults to templates/lane-sandbox-macos.sh. */
  readonly laneSandboxMacos?: string;
  /** How the machine runs commands; defaults to `machineKind`. */
  readonly kind?: (run: Runner, machine: GuardMachine) => Promise<KindResult>;
  /** Receives a `RUNNER_STEP` line as each step starts, finishes or fails. */
  readonly progress?: Progress;
};

export type InstallRequest = {
  readonly machine: GuardMachine;
  readonly label: string;
  /** The private IP host:port the worker listens on. */
  readonly listenAddress: string;
  readonly stateDir: string;
  /** Issues the one-time enrollment code; called only after every input checked out. */
  readonly issue: () => EnrollIssue;
  /** Accepts the request received over SSH stdout using the installer's SupervisorAuth. */
  readonly enroll: SupervisorAuth["enroll"];
  /** The lead's agent command: the `default` profile of the starter runner-config.json the script writes when there is none. */
  readonly agentCommand: readonly string[];
  /** "hc" installs through the supervisor host's hc (the machine is added to it as `label`); default "ssh". */
  readonly transport?: InstallTransport;
};

export const bundleVersion = (bundle: string): string => createHash("sha256").update(bundle).digest("hex").slice(0, 12);

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The awk program a macOS install runs as `awk <program> <old plist> <new plist>`: it prints the new plist with every
 * one-line string entry of the old plist's EnvironmentVariables that the new one lacks added at the end of that dict.
 * An operator's own variables (`DORI_CLEANUP_TARGETS` and the like) thus survive a reinstall or upgrade, while the
 * template's keys (PATH, LANG) always take the new values.
 */
export const PLIST_ENV_KEEP = String.raw`function key(s) { sub(/^[ \t]*<key>/, "", s); sub(/<\/key>.*$/, "", s); return s }
FNR == NR {
  if (e == 0 && $0 ~ /<key>EnvironmentVariables<\/key>/) { e = 1; next }
  if (e == 1 && $0 ~ /<dict>/) { e = 2; next }
  if (e != 2) next
  if ($0 ~ /<\/dict>/) { e = 3; next }
  if ($0 ~ /^[ \t]*<key>[^<]*<\/key>[ \t]*$/) { k = key($0); next }
  if (k != "" && $0 ~ /^[ \t]*<string>[^<]*<\/string>[ \t]*$/) { v = $0; sub(/^[ \t]*/, "", v); sub(/[ \t]*$/, "", v); n++; ks[n] = k; vs[n] = v }
  k = ""
  next
}
f == 0 && $0 ~ /<key>EnvironmentVariables<\/key>/ { f = 1 }
f == 1 && $0 ~ /<dict>/ { f = 2; print; next }
f == 2 && $0 ~ /^[ \t]*<key>[^<]*<\/key>/ { have[key($0)] = 1 }
f == 2 && $0 ~ /<\/dict>/ {
  for (i = 1; i <= n; i++) if (!(ks[i] in have)) { have[ks[i]] = 1; print "    <key>" ks[i] "</key>"; print "    " vs[i] }
  f = 3
}
{ print }`;

/**
 * The unit text for `label` and `listenAddress`; `@BUN@` and `@PATH@` are filled on the remote host by the script. The
 * template uses `@NAME@` markers rather than setup's `{{NAME}}`, because setup does not render it.
 */
export const remoteUnit = (template: string, label: string, listenAddress: string): string =>
  template.replaceAll("@LABEL@", label).replaceAll("@LISTEN@", listenAddress);

const BUN_RELEASE = "https://github.com/oven-sh/bun/releases/latest/download";

export const installScript = (
  bundle: string,
  unit: string,
  label: string,
  listenAddress: string,
  issue: EnrollIssue,
  plist: string = remoteUnit(readFileSync(RUNNER_LAUNCHD_PLIST_TEMPLATE, "utf8"), label, listenAddress),
  agentCommand: readonly string[] = [],
  hc: HcTemplates = hcTemplates(),
  laneSandbox: string = laneSandboxScript(LANE_SANDBOX_TEMPLATE),
  laneSandboxMacos: string = laneSandboxScript(LANE_SANDBOX_MACOS_TEMPLATE),
  transport: InstallTransport = "ssh",
): string => {
  // Over hc the bundle and the wrappers are uploaded beforehand (HC_UPLOADS) and no unit or agent is written.
  const viaHc = transport === "hc";
  for (const text of viaHc ? [] : [bundle, unit, plist, hc.unit, hc.plist, laneSandbox, laneSandboxMacos]) {
    if (text.split("\n").some((line) => line.replace(/\r$/, "") === HEREDOC)) throw new Error(`install payload contains the heredoc delimiter ${HEREDOC}`);
  }
  const body = (text: string): string => (text.endsWith("\n") ? text : `${text}\n`);
  return [
    "set -u",
    "umask 077",
    ...(viaHc ? [`printf '${HC_SCRIPT_START}\\n'`] : []),
    "OS=$(uname -s)",
    `case "$OS" in Linux|Darwin) ;; MINGW*|MSYS*|CYGWIN*) exit ${INSTALL_EXIT.windowsShell} ;; *) exit ${INSTALL_EXIT.notLinux} ;; esac`,
    // The login shell's PATH (an ssh command gets a non-login one, without what the user's profile adds), read past
    // whatever the profile prints. hc is looked up on it before anything is written, and it becomes its core unit's
    // PATH, which the lane shells inherit.
    'SH=${SHELL:-/bin/sh}',
    String.raw`LP=$("$SH" -lc 'printf "\nDORI_LOGIN_PATH=%s\n" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^DORI_LOGIN_PATH=//p' | tail -n 1)`,
    '[ -n "$LP" ] || LP=$PATH',
    String.raw`esc() { printf '%s' "$1" | sed -e 's/[\|&]/\\&/g'; }`,
    // A plist value is XML text as well.
    String.raw`xesc() { esc "$(printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')"; }`,
    RUNNER_DIR_SH,
    'if [ "$OS" = Linux ]; then',
    `  BUN=$(command -v bun) || exit ${INSTALL_EXIT.noBun}`,
    '  mkdir -p "$R/bin" "$HOME/.config/systemd/user" || exit 1',
    "else",
    "  BUN=$(command -v bun) || BUN=",
    '  if [ -z "$BUN" ]; then',
    '    for B in "$R/bun/bun" /opt/homebrew/bin/bun /usr/local/bin/bun "$HOME/.bun/bin/bun"; do',
    '      if [ -x "$B" ]; then BUN=$B; break; fi',
    "    done",
    "  fi",
    '  if [ -z "$BUN" ]; then',
    `    case "$(uname -m)" in arm64) A=aarch64 ;; x86_64) A=x64 ;; *) exit ${INSTALL_EXIT.noBun} ;; esac`,
    `    mkdir -p "$R/bun" || exit ${INSTALL_EXIT.noBun}`,
    `    chmod 700 "$T" "$R" "$R/bun" || exit ${INSTALL_EXIT.noBun}`,
    `    DL=$(mktemp -d "$R/bun-download.XXXXXX") || exit ${INSTALL_EXIT.noBun}`,
    `    curl -fsSL -o "$DL/bun.zip" "${BUN_RELEASE}/bun-darwin-$A.zip" </dev/null && unzip -q "$DL/bun.zip" -d "$DL" </dev/null && mv -f "$DL/bun-darwin-$A/bun" "$R/bun/bun" && chmod 700 "$R/bun/bun" || { rm -rf "$DL"; exit ${INSTALL_EXIT.noBun}; }`,
    '    rm -rf "$DL"',
    '    unset DL',
    '    BUN="$R/bun/bun"',
    "  fi",
    `  "$BUN" --version </dev/null >/dev/null 2>&1 || exit ${INSTALL_EXIT.noBun}`,
    '  mkdir -p "$R/bin" "$HOME/Library/LaunchAgents" || exit 1',
    "fi",
    // `evidence/` holds lane QA artifacts on the host. It is created here, and an existing one (left 0755 by a tool that
    // made it) is tightened, since the runner refuses to start on any runner directory that is not 0700.
    'mkdir -p "$R/evidence" || exit 1',
    'chmod 700 "$T" "$R" "$R/bin" "$R/evidence" || exit 1',
    // Lanes run sandboxed through the lane-sandbox wrapper, installed beside the runner's own files: bubblewrap on Linux,
    // Seatbelt (sandbox-exec) on macOS. It needs no extra paths here: the runner socket, the lane's brief and token file
    // and its cwd are handled by the wrapper itself, and the lead's verify directory is not on this host.
    ...(viaHc ? [
      // Both wrappers were uploaded to the home; this host's one becomes lane-sandbox.tmp and the other goes.
      `case "$OS" in Linux) W=${HC_UPLOADS.linux}; X=${HC_UPLOADS.macos} ;; *) W=${HC_UPLOADS.macos}; X=${HC_UPLOADS.linux} ;; esac`,
      'mv -f "$HOME/$W" "$R/bin/lane-sandbox.tmp" || exit 1',
      'rm -f "$HOME/$X"',
      "unset W X",
    ] : [
      'if [ "$OS" = Linux ]; then',
      `cat > "$R/bin/lane-sandbox.tmp" <<'${HEREDOC}' || exit 1`,
      `${body(laneSandbox)}${HEREDOC}`,
      "else",
      `cat > "$R/bin/lane-sandbox.tmp" <<'${HEREDOC}' || exit 1`,
      `${body(laneSandboxMacos)}${HEREDOC}`,
      "fi",
    ]),
    // 0700 like `dori`: the runner refuses to start on a runner directory holding anything wider (fs-safety.ts).
    'chmod 700 "$R/bin/lane-sandbox.tmp" && mv -f "$R/bin/lane-sandbox.tmp" "$R/bin/lane-sandbox" || exit 1',
    // A starter command policy, only when the host has none: without an agent profile and a root every lane.start is
    // refused. Sandboxing is required: the `sandboxed` profile runs the agent behind the wrapper, and its `--check` runs
    // before each sandboxed start. An existing runner-config.json is the operator's and is never rewritten; what it
    // lacks for sandboxed lanes is printed instead.
    'if [ ! -e "$R/runner-config.json" ]; then',
    ...(agentCommand.length ? [
      `  A=${quote(JSON.stringify(agentCommand))}`,
      '  case "$OS" in Darwin) TR=/private/tmp ;; *) TR=/tmp ;; esac',
      `  H=$(printf '%s' "$HOME" | sed -e 's/\\\\/\\\\\\\\/g' -e 's/"/\\\\"/g')`,
      `  RJ=$(printf '%s' "$R" | sed -e 's/\\\\/\\\\\\\\/g' -e 's/"/\\\\"/g')`,
      // The sandboxed argv is the wrapper, then A's elements: A without its leading '['.
      '  W="$RJ/bin/lane-sandbox"',
      `  printf '{"agents":{"default":%s,"sandboxed":["%s",%s},"allowedRoots":["%s","%s"],"sandbox":"required","sandboxCheck":["%s","--check"]}\\n' "$A" "$W" "\${A#?}" "$H" "$TR" "$W" > "$R/runner-config.json.tmp" || exit 1`,
      '  mv -f "$R/runner-config.json.tmp" "$R/runner-config.json" || exit 1',
      "  unset A H RJ TR W",
    ] : ["  :"]),
    "else",
    "  M=",
    `  grep -Eq '"sandbox"[[:space:]]*:[[:space:]]*"required"' "$R/runner-config.json" || M="$M sandbox:required"`,
    `  grep -q '"sandboxed"' "$R/runner-config.json" || M="$M agents.sandboxed"`,
    `  grep -q '"sandboxCheck"' "$R/runner-config.json" || M="$M sandboxCheck"`,
    `  [ -z "$M" ] || printf 'RUNNER_CONFIG_SANDBOX_MISSING %s in %s; add them to sandbox lanes on this runner\\n' "\${M# }" "$R/runner-config.json"`,
    "  unset M",
    "fi",
    ...(viaHc ? [`mv -f "$HOME/${HC_UPLOADS.bundle}" "$R/bin/dori.js.tmp" && chmod 600 "$R/bin/dori.js.tmp" || exit 1`] : [`cat > "$R/bin/dori.js.tmp" <<'${HEREDOC}' || exit 1`, `${body(bundle)}${HEREDOC}`]),
    'mv -f "$R/bin/dori.js.tmp" "$R/bin/dori.js" || exit 1',
    // The `dori` a runner lane runs (its footer names this path): the bundle in lane mode.
    `printf '#!/bin/sh\\nexec "%s" "%s/bin/dori.js" "$@"\\n' "$BUN" "$R" > "$R/bin/dori" || exit 1`,
    'chmod 700 "$R/bin/dori" || exit 1',
    // An upgrade on a migrated host: paths in the operator's runner-config.json that still name ~/.dori, now only a
    // symlink to the resolved root, are rewritten to that root by the new bundle (migrate-config.ts normalizeRunnerConfig).
    `if [ -L "$HOME/.dori" ] && [ "$T" != "$HOME/.dori" ] && [ -f "$R/runner-config.json" ]; then "$BUN" "$R/bin/dori.js" runner normalize-config </dev/null || printf 'RUNNER_CONFIG_NORMALIZE_FAILED %s\\n' "$R/runner-config.json"; fi`,
    // Enrollment comes before the hc and omo installs below: a first pass stops here (exit 9) for the exchange, so the
    // time those installers take does not count against the one-time code's 10 minutes.
    ...enrollLines(label, issue),
    // hc and omo the login PATH lacks are taken from ~/.local/bin (LB), where their installers put them, and installed
    // there with those installers when they are not there either; LB then joins this script's PATH and LP, so the
    // runner, hc's core and the lane shells find them without a new terminal. hc is required (exit 7 when its installer
    // fails, before any service or agent is written); an omo that could not be installed is printed and the install goes on.
    'LB="$HOME/.local/bin"',
    'NEW=',
    'HC=$(PATH="$LP:$PATH"; command -v hc) || HC=',
    'if [ -z "$HC" ]; then',
    '  if [ ! -x "$LB/hc" ] && [ ! -x "$LB/herdr-core" ]; then',
    `    printf 'Installing hc (${HC_INSTALL_URL}) into %s ...\\n' "$LB" >&2`,
    `    curl -fsSL ${HC_INSTALL_URL} </dev/null | HC_INSTALL_DIR="$LB" sh >&2`,
    '  fi',
    '  for B in "$LB/hc" "$LB/herdr-core"; do if [ -x "$B" ]; then HC=$B; NEW=1; break; fi; done',
    `  [ -n "$HC" ] || exit ${INSTALL_EXIT.noHc}`,
    'fi',
    'if ! (PATH="$LP:$PATH"; command -v omo) >/dev/null 2>&1; then',
    '  if [ ! -x "$LB/omo" ]; then',
    `    printf 'Installing omo (${OMO_INSTALL_URL}) into %s ...\\n' "$LB" >&2`,
    `    curl -fsSL ${OMO_INSTALL_URL} </dev/null | bash >&2`,
    '  fi',
    `  if [ -x "$LB/omo" ]; then NEW=1; else printf 'RUNNER_OMO_MISSING omo could not be installed: run curl -fsSL ${OMO_INSTALL_URL} | bash on this computer, or install it from Settings > Dori\\n'; fi`,
    'fi',
    'if [ -n "$NEW" ]; then',
    '  case ":$LP:" in *":$LB:"*) ;; *) LP="$LB:$LP" ;; esac',
    '  case ":$PATH:" in *":$LB:"*) ;; *) PATH="$LB:$PATH" ;; esac',
    'fi',
    'unset NEW B',
    // A Mac's lanes run omo under the dori-lane profile (the wrapper sets OMO_PROFILE), which keeps omo's memory
    // reflection from nesting a sandbox-exec inside the lane's; the profile goes into ~/.omo/omo.jsonc. A failure is
    // printed and does not stop the install: lanes then run as before, with reflection failing.
    `if [ "$OS" = Darwin ]; then "$BUN" "$R/bin/dori.js" runner omo-profile </dev/null || printf 'OMO_LANE_PROFILE_FAILED %s\\n' "$HOME/.omo/omo.jsonc"; fi`,
    ...(viaHc ? hcModeTail(label, issue) : unitModeTail(unit, label, issue, plist, hc, body)),
  ].join("\n");
};

/**
 * The script's enrollment: once, only while `<root>/runner/keys/supervisor.pub` is missing (every time for `reenroll`,
 * whose second pass pins the reply over the old key, so it also sends `replace=1`); the code and fingerprint
 * reach the enrolling process through a pipe from the `printf` builtin, never an argv.
 */
const enrollLines = (label: string, issue: EnrollIssue): string[] => [
  `C=${quote(issue.code)}`,
  `F=${quote(issue.fingerprint)}`,
  issue.reenroll ? "if :; then" : 'if [ ! -f "$R/keys/supervisor.pub" ]; then',
  `  printf 'code=%s\\nfingerprint=%s\\n${issue.reply ? `reply=${issue.reply}\\n` : ""}${issue.reenroll ? "replace=1\\n" : ""}' "$C" "$F" | "$BUN" "$R/bin/dori.js" runner serve --enroll-only --label ${quote(label)}`,
  '  E=$?',
  `  [ "$E" -ne ${INSTALL_EXIT.enrollPending} ] || exit ${INSTALL_EXIT.enrollPending}`,
  `  [ "$E" -ne ${INSTALL_EXIT.runnerDir} ] || exit ${INSTALL_EXIT.runnerDir}`,
  `  [ "$E" -eq 0 ] || exit ${INSTALL_EXIT.enroll}`,
  "fi",
  "unset C F",
  ...(issue.relayLink ? relayLinkLines(label, issue.relayLink) : []),
];

/**
 * Links the runner to toodo.dev with the link code (through a pipe, never an argv), unless it is linked already; its
 * `runner serve --listen` then uplinks to the relay as well. A failure is printed and the install goes on: the
 * supervisor still reaches the runner on its private address.
 */
const relayLinkLines = (label: string, link: RunnerRelayLink): string[] => [
  'if [ ! -f "$R/relay/link.json" ]; then',
  `  K=${quote(link.linkCode)}`,
  `  printf 'link=%s\\n' "$K" | "$BUN" "$R/bin/dori.js" runner relay-link --link-code-stdin --label ${quote(label)} --service ${quote(link.service)} --relay ${quote(link.relay)} || printf 'RUNNER_RELAY_LINK_FAILED the supervisor reaches this runner on its private address only\\n'`,
  "  unset K",
  "fi",
];

/**
 * The end of an hc install: a runner unit or agent an earlier ssh install left is stopped and removed (the runner now
 * runs in its hc terminal, and two runners must not serve one label), then enrollment, then `DORI_BUN <path>` for the
 * terminal's command line. hc's own core autostart is left alone: its core serves the lanes.
 */
const hcModeTail = (label: string, issue: EnrollIssue): string[] => [
  'if [ "$OS" = Linux ]; then',
  `  if [ -f "$HOME/.config/systemd/user/${RUNNER_UNIT}" ]; then`,
  `    systemctl --user disable --now ${RUNNER_UNIT} >/dev/null 2>&1 || :`,
  `    rm -f "$HOME/.config/systemd/user/${RUNNER_UNIT}" || exit 1`,
  "    systemctl --user daemon-reload >/dev/null 2>&1 || :",
  `    printf 'RUNNER_UNIT_REMOVED %s\\n' ${RUNNER_UNIT}`,
  "  fi",
  "else",
  `  PL="$HOME/Library/LaunchAgents/${RUNNER_LAUNCHD_LABEL}.plist"`,
  '  if [ -f "$PL" ]; then',
  '    D=$(cat "$R/launchd-domain" 2>/dev/null || echo "gui/$(id -u)")',
  `    launchctl bootout "$D/${RUNNER_LAUNCHD_LABEL}" >/dev/null 2>&1 || :`,
  '    rm -f "$PL" "$R/launchd-domain" || exit 1',
  `    printf 'RUNNER_UNIT_REMOVED %s\\n' ${RUNNER_LAUNCHD_LABEL}`,
  "  fi",
  "fi",
  `printf 'DORI_BUN %s\\n' "$BUN"`,
  `printf 'DORI_RUNNER %s\\n' "$R"`,
  "exit 0",
  "",
];

const unitModeTail = (
  unit: string, label: string, issue: EnrollIssue, plist: string, hc: HcTemplates, body: (text: string) => string,
): string[] => [
    'if [ "$OS" = Linux ]; then',
    `cat > "$R/dori-runner.service.tmp" <<'${HEREDOC}' || exit 1`,
    `${body(unit)}${HEREDOC}`,
    `sed -e "s|@BUN@|$BUN|g" -e "s|@PATH@|$PATH|g" -e "s|@RUNNER@|$(esc "$R")|g" "$R/dori-runner.service.tmp" > "$HOME/.config/systemd/user/dori-runner.service" || exit 1`,
    'rm -f "$R/dori-runner.service.tmp"',
    'chmod 644 "$HOME/.config/systemd/user/dori-runner.service"',
    `cat > "$R/${HC_CORE_UNIT}.tmp" <<'${HEREDOC}' || exit 1`,
    `${body(hc.unit)}${HEREDOC}`,
    `sed -e "s|@HC_BIN@|$(esc "$HC")|g" -e "s|@PATH@|$(esc "$LP")|g" "$R/${HC_CORE_UNIT}.tmp" > "$HOME/.config/systemd/user/${HC_CORE_UNIT}" || exit 1`,
    `rm -f "$R/${HC_CORE_UNIT}.tmp"`,
    `chmod 644 "$HOME/.config/systemd/user/${HC_CORE_UNIT}"`,
    "else",
    `PL="$HOME/Library/LaunchAgents/${RUNNER_LAUNCHD_LABEL}.plist"`,
    `cat > "$R/${RUNNER_LAUNCHD_LABEL}.plist.tmp" <<'${HEREDOC}' || exit 1`,
    `${body(plist)}${HEREDOC}`,
    `sed -e "s|@BUN@|$BUN|g" -e "s|@PATH@|$(xesc "$(dirname "$BUN"):$LP")|g" -e "s|@RUNNER@|$(xesc "$R")|g" "$R/${RUNNER_LAUNCHD_LABEL}.plist.tmp" > "$R/${RUNNER_LAUNCHD_LABEL}.plist.new" || exit 1`,
    `rm -f "$R/${RUNNER_LAUNCHD_LABEL}.plist.tmp"`,
    // Variables an operator added to the old plist's EnvironmentVariables are carried over (PLIST_ENV_KEEP); plutil
    // turns a binary plist into XML first. When that fails the new plist is written as it is and the loss is printed.
    'if [ -f "$PL" ]; then',
    `  { plutil -convert xml1 -o "$R/${RUNNER_LAUNCHD_LABEL}.plist.old" "$PL" 2>/dev/null || cp "$PL" "$R/${RUNNER_LAUNCHD_LABEL}.plist.old"; } && awk ${quote(PLIST_ENV_KEEP)} "$R/${RUNNER_LAUNCHD_LABEL}.plist.old" "$R/${RUNNER_LAUNCHD_LABEL}.plist.new" > "$R/${RUNNER_LAUNCHD_LABEL}.plist.kept" && mv -f "$R/${RUNNER_LAUNCHD_LABEL}.plist.kept" "$R/${RUNNER_LAUNCHD_LABEL}.plist.new" || printf 'RUNNER_PLIST_ENV_LOST %s: its own EnvironmentVariables could not be read and are not kept\\n' "$PL"`,
    `  rm -f "$R/${RUNNER_LAUNCHD_LABEL}.plist.old" "$R/${RUNNER_LAUNCHD_LABEL}.plist.kept"`,
    "fi",
    `mv -f "$R/${RUNNER_LAUNCHD_LABEL}.plist.new" "$PL" || exit 1`,
    'chmod 644 "$PL"',
    // launchd appends the agent's output here; created 0600 beforehand so the runner's directory check accepts it.
    ': >> "$R/runner.log" && chmod 600 "$R/runner.log" || exit 1',
    "fi",
    'if [ "$OS" = Linux ]; then',
    `loginctl enable-linger "$(id -un)" || exit ${INSTALL_EXIT.systemd}`,
    `systemctl --user daemon-reload || exit ${INSTALL_EXIT.systemd}`,
    `systemctl --user enable ${HC_CORE_UNIT} dori-runner.service || exit ${INSTALL_EXIT.systemd}`,
    // hc's core: `hc server start` is a no-op while a core runs, so starting the oneshot unit never disturbs its lanes.
    `systemctl --user start ${HC_CORE_UNIT} || exit ${INSTALL_EXIT.systemd}`,
    `systemctl --user restart dori-runner.service || exit ${INSTALL_EXIT.systemd}`,
    "printf 'DORI_HC enabled\\n'",
    "exit 0",
    "fi",
    // Enabled before bootstrap: an evacuated runner was disabled, and launchd refuses to bootstrap a disabled service.
    // bootout returns before launchd lets go of a running agent (an earlier install's runner, which keeps running when
    // the computer was removed in the web app), and a bootstrap meanwhile fails with `5: Input/output error`: so the
    // label is first waited out of the domain (up to 30 s), then bootstrap is retried, its errors kept back until the
    // last one, which is printed as RUNNER_LAUNCHD_BOOTSTRAP_FAILED. A gui domain that refuses it falls back to the user domain.
    "boot() {",
    `  launchctl bootout "$1/${RUNNER_LAUNCHD_LABEL}" >/dev/null 2>&1 || :`,
    "  N=0",
    `  while launchctl print "$1/${RUNNER_LAUNCHD_LABEL}" >/dev/null 2>&1 && [ "$N" -lt 30 ]; do N=$((N + 1)); sleep 1; done`,
    `  launchctl enable "$1/${RUNNER_LAUNCHD_LABEL}" || return 1`,
    "  N=1",
    '  until launchctl bootstrap "$1" "$PL" 2>"$R/launchd.err"; do',
    `    [ "$N" -ge 5 ] && { printf 'RUNNER_LAUNCHD_BOOTSTRAP_FAILED %s %s: %s\\n' "$1" "$PL" "$(tr '\\n' ' ' < "$R/launchd.err")"; rm -f "$R/launchd.err"; return 1; }`,
    "    N=$((N + 1))",
    "    sleep 1",
    "  done",
    '  rm -f "$R/launchd.err"',
    "}",
    'D="gui/$(id -u)"',
    `if ! { launchctl print "$D" >/dev/null 2>&1 && boot "$D"; }; then D="user/$(id -u)"; boot "$D" || exit ${INSTALL_EXIT.systemd}; fi`,
    // hc's agent asks for the core at login (`hc server start`) in the runner's domain. Loaded already: only the plist
    // file is rewritten, never booted out (an older agent's `hc serve` may be the core, and every hc lane would end with
    // it); launchd reads the file at the next load.
    `CP="$HOME/Library/LaunchAgents/${HC_LAUNCHD_LABEL}.plist"`,
    `cat > "$R/${HC_LAUNCHD_LABEL}.plist.tmp" <<'${HEREDOC}' || exit 1`,
    `${body(hc.plist)}${HEREDOC}`,
    `sed -e "s|@HC_BIN@|$(xesc "$HC")|g" -e "s|@PATH@|$(xesc "$LP")|g" -e "s|@HOME@|$(xesc "$HOME")|g" -e "s|@RUNNER@|$(xesc "$R")|g" "$R/${HC_LAUNCHD_LABEL}.plist.tmp" > "$CP" || exit 1`,
    `rm -f "$R/${HC_LAUNCHD_LABEL}.plist.tmp"`,
    'chmod 644 "$CP"',
    ': >> "$R/hc.log" && chmod 600 "$R/hc.log" || exit 1',
    `if ! launchctl print "$D/${HC_LAUNCHD_LABEL}" >/dev/null 2>&1; then launchctl enable "$D/${HC_LAUNCHD_LABEL}" || exit ${INSTALL_EXIT.systemd}; launchctl bootstrap "$D" "$CP" || exit ${INSTALL_EXIT.systemd}; fi`,
    `launchctl kickstart -k "$D/${RUNNER_LAUNCHD_LABEL}" || exit ${INSTALL_EXIT.systemd}`,
    `printf '%s\\n' "$D" > "$R/launchd-domain" || exit ${INSTALL_EXIT.systemd}`,
    `chmod 600 "$R/launchd-domain" || exit ${INSTALL_EXIT.systemd}`,
    "printf 'DORI_HC enabled\\n'",
    "exit 0",
    "",
];

/** A pinned Bun build for Windows: the release version, its zip asset and that asset's SHA-256 from the release's SHASUMS256.txt. */
export type BunPin = { readonly version: string; readonly asset: string; readonly sha256: string };

/**
 * The Bun builds a Windows runner gets, checked against these hashes on the remote host (never one fetched from the
 * same origin). `x64` needs AVX2; `baseline` is the fallback when that build does not run. Copied from
 * https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/SHASUMS256.txt when the pin changes.
 */
export const WIN_BUN = {
  x64: { version: "1.4.4", asset: "bun-windows-x64.zip", sha256: "cd2c0fccc78f3ede1f50ca827a15f063eda13d4d150a3d0674f4f6e323d864a5" },
  baseline: { version: "1.4.4", asset: "bun-windows-x64-baseline.zip", sha256: "0f20ce6674d4f2dbcc8c5d59fdf99f7ba45f8c3b367e0f5781cbfa30a1c78d99" },
} as const satisfies Record<string, BunPin>;

/** The release URL of a pinned asset. */
export const bunPinUrl = (pin: BunPin): string => `https://github.com/oven-sh/bun/releases/download/bun-v${pin.version}/${pin.asset}`;
/** The directory under `bun\` a pinned build is installed in: its version, with `-baseline` for the baseline build. */
export const bunPinDir = (pin: BunPin): string => (pin.asset.includes("-baseline") ? `${pin.version}-baseline` : pin.version);

const TEMPLATES = join(import.meta.dir, "..", "..", "templates");
/** The files a Windows install writes besides the bundle: the task XML, the task wrapper, the shims, the sampler and the uninstaller. */
export type WindowsTemplates = {
  readonly taskXml: string;
  readonly runnerTask: string;
  readonly ps1: string;
  readonly cmd: string;
  readonly sh: string;
  readonly sampler: string;
  readonly uninstall: string;
};
export const windowsTemplates = (): WindowsTemplates => {
  const read = (name: string): string => readFileSync(join(TEMPLATES, name), "utf8");
  return {
    taskXml: read("dori-runner-task.xml"), runnerTask: read("runner-task.ps1"), ps1: read("dori.ps1"), cmd: read("dori.cmd"),
    sh: read("dori"), sampler: read("runner-sample.ps1"), uninstall: read("uninstall.ps1"),
  };
};

/**
 * The scp command that uploads a Windows install script to `remoteName`, relative to the scp start directory (the
 * user's profile directory on Windows OpenSSH).
 */
export const scpArgv = (target: string, localFile: string, remoteName: string): string[] =>
  ["scp", "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", localFile, `${target}:${remoteName}`];

/**
 * The PowerShell a Windows pass runs over ssh as an encoded command: it reads the uploaded script from the profile
 * directory, deletes the file before anything runs (it holds the one-time enrollment code), and runs the text as a
 * scriptblock, so the execution policy does not apply and the command line stays far under cmd.exe's limit.
 */
export const winRun = (remoteName: string): string =>
  `$ErrorActionPreference='Stop'; $f = Join-Path $env:USERPROFILE '${remoteName}'; $s = [IO.File]::ReadAllText($f); Remove-Item -LiteralPath $f -Force; & ([scriptblock]::Create($s)); exit $LASTEXITCODE`;

const psq = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const TASK = `-TaskPath '${WIN_TASK_PATH}' -TaskName '${WIN_TASK_NAME}'`;

/**
 * The PowerShell install script for a Windows worker, uploaded with scp and run from that file by `winRun`. Each step
 * appends `<ISO time> <step>` to `runner-install.log` in the Toodo root (RUNNER_DIR_PS1's `$T`) as it starts, so a hang shows where it
 * stopped. It is pure ASCII: the bundle and every template travel as base64 literals written byte-exact with `[IO.File]::WriteAllBytes`, so no code
 * page, BOM or line-ending conversion can touch them. In order it:
 *
 * - refuses anything but x64 Windows 10 1809+ (exit 4);
 * - creates the runner directory (`$R`, `<root>\runner`) with a protected DACL (the user, SYSTEM and Administrators) and the user as
 *   owner, through icacls;
 * - installs the pinned Bun into `bun\<dir>\` after checking the zip's SHA-256, and falls back to the baseline build
 *   when `bun.exe --version` fails (exit 3 when none works); bun directories other than the new and the previous one
 *   are removed;
 * - writes every file as `.tmp`, checks the bundle's full SHA-256, stops a running runner (task and recorded tree),
 *   and moves the files into `bin\`; `bin\bun.txt` names the Bun directory the shims and the wrapper use;
 * - removes the sandbox executors an older install put in `mxc\` (Windows has no lane sandbox any more);
 * - writes a starter runner-config.json (allowedRoots `%USERPROFILE%` and `%TEMP%`, `sandbox: "optional"`, only the
 *   `default` profile: Windows lanes run without a sandbox, and the lead says so at each launch) when there is none.
 *   An existing one is the operator's, except that a policy from an older install still running lanes behind the
 *   removed `dori.ps1 lane-sandbox` loses that profile and its check and becomes `sandbox: "optional"`
 *   (`RUNNER_CONFIG_UNSANDBOXED`); one that still says `sandbox: "required"` is printed
 *   (`RUNNER_CONFIG_SANDBOX_REQUIRED`), since its lanes are refused;
 * - enrolls once, skipped when `keys\supervisor.pub` exists (unless `reenroll`): the code and fingerprint go to the enrolling process's
 *   stdin through a ProcessStartInfo, never its argv (exit 5 when it fails);
 * - installs omo with its install.ps1 when none is found (a failure is printed as `RUNNER_OMO_MISSING`);
 * - registers and starts the `\dori\dori-runner` task (exit 6 when the Task Scheduler refuses).
 */
export const windowsInstallScript = (
  bundle: string,
  label: string,
  listenAddress: string,
  issue: EnrollIssue,
  agentCommand: readonly string[] = [],
  files: WindowsTemplates = windowsTemplates(),
  pins: readonly BunPin[] = [WIN_BUN.x64, WIN_BUN.baseline],
): string => {
  const payloads: readonly (readonly [string, string])[] = [
    ["dori.js", bundle],
    ["dori.ps1", files.ps1],
    ["dori.cmd", files.cmd],
    ["dori", files.sh],
    ["runner-task.ps1", files.runnerTask],
    ["runner-sample.ps1", files.sampler],
    ["uninstall.ps1", files.uninstall],
    ["dori-runner-task.xml", remoteUnit(files.taskXml, label, listenAddress)],
  ];
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "function Exit-Dori([int]$Code, [string]$Why) { [Console]::Error.WriteLine($Why); exit $Code }",
    RUNNER_DIR_PS1,
    "function Step([string]$N) { [void][IO.Directory]::CreateDirectory($T); [IO.File]::AppendAllText((Join-Path $T 'runner-install.log'), ([DateTime]::UtcNow.ToString('o') + ' ' + $N + [char]10), [Text.Encoding]::ASCII) }",
    "Step 'start'",
    "Step 'checks'",
    "$Arch = $env:PROCESSOR_ARCHITEW6432",
    "if (-not $Arch) { $Arch = $env:PROCESSOR_ARCHITECTURE }",
    "$Build = [Environment]::OSVersion.Version.Build",
    `if ($Arch -ne 'AMD64' -or $Build -lt 17763) { Exit-Dori ${INSTALL_EXIT.notLinux} ('unsupported Windows host: ' + $Arch + ' build ' + $Build + '; a runner needs x64 Windows 10 1809 or later') }`,
    "Step 'acl'",
    "$Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$Bin = Join-Path $R 'bin'",
    "[void][IO.Directory]::CreateDirectory($R)",
    // Protected (no inheritance from the profile), full control for the user, SYSTEM and Administrators only; children inherit it.
    "& icacls.exe $R /inheritance:r /grant:r ('*' + $Sid + ':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { Exit-Dori 1 'icacls could not protect the runner directory' }",
    // An elevated (administrator) ssh session creates files owned by Administrators, which the runner refuses as unsafe,
    // so the owner is set again after the files are moved in and after enrollment writes the keys.
    "function Set-DoriOwner { & icacls.exe $R /setowner ('*' + $Sid) /T /C /Q | Out-Null; if ($LASTEXITCODE -ne 0) { Exit-Dori 1 'icacls could not make the user the owner of the runner directory' } }",
    "Set-DoriOwner",
    "foreach ($D in 'bin', 'bun', 'logs', 'evidence') { [void][IO.Directory]::CreateDirectory((Join-Path $R $D)) }",
    // Bun: a pinned build, checked against the hash carried here, and run once before it is used.
    "Step 'bun'",
    "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12",
    "$Pins = @(",
    pins.map((p) => `  @{ Dir = ${psq(bunPinDir(p))}; Asset = ${psq(p.asset)}; Folder = ${psq(p.asset.replace(/\.zip$/, ""))}; Url = ${psq(bunPinUrl(p))}; Sha256 = ${psq(p.sha256)} }`).join(",\n"),
    ")",
    "function Get-DoriBun($Pin) {",
    "  $Exe = Join-Path $R ('bun\\' + $Pin.Dir + '\\bun.exe')",
    "  if (Test-Path -LiteralPath $Exe) { return $Exe }",
    "  $T = Join-Path $R ('bun\\download-' + [Guid]::NewGuid().ToString('N'))",
    "  try {",
    "    [void][IO.Directory]::CreateDirectory($T)",
    "    $Zip = Join-Path $T $Pin.Asset",
    "    Invoke-WebRequest -UseBasicParsing -Uri $Pin.Url -OutFile $Zip",
    "    $Got = (Get-FileHash -Algorithm SHA256 -LiteralPath $Zip).Hash.ToLowerInvariant()",
    "    if ($Got -ne $Pin.Sha256) { throw ('bun checksum mismatch for ' + $Pin.Asset + ': ' + $Got) }",
    "    Expand-Archive -LiteralPath $Zip -DestinationPath $T -Force",
    "    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Exe))",
    "    Move-Item -LiteralPath (Join-Path (Join-Path $T $Pin.Folder) 'bun.exe') -Destination $Exe -Force",
    "    return $Exe",
    "  } catch { [Console]::Error.WriteLine($_.Exception.Message); return $null }",
    "  finally { Remove-Item -LiteralPath $T -Recurse -Force -ErrorAction SilentlyContinue }",
    "}",
    "function Test-DoriBun([string]$Exe) {",
    "  $ErrorActionPreference = 'Continue'",
    "  try { & $Exe --version | Out-Null; return ($LASTEXITCODE -eq 0) } catch { return $false }",
    "}",
    "$BunDir = $null",
    "foreach ($Pin in $Pins) {",
    "  $Exe = Get-DoriBun $Pin",
    "  if ($Exe -and (Test-DoriBun $Exe)) { $BunDir = $Pin.Dir; break }",
    "}",
    `if (-not $BunDir) { Exit-Dori ${INSTALL_EXIT.noBun} 'no usable bun: the pinned bun-windows-x64 builds could not be downloaded, verified or run' }`,
    "$Bun = Join-Path $R ('bun\\' + $BunDir + '\\bun.exe')",
    // An older install's lane sandbox executors: nothing runs them any more.
    "$OldSandbox = Join-Path $R 'mxc'",
    "if (Test-Path -LiteralPath $OldSandbox) { Remove-Item -LiteralPath $OldSandbox -Recurse -Force -ErrorAction SilentlyContinue }",
    // Every file is written beside its target first; the bundle's hash is checked before anything is replaced.
    "Step 'files'",
    "function Write-DoriFile([string]$Name, [string]$Data) { [IO.File]::WriteAllBytes((Join-Path $Bin ($Name + '.tmp')), [Convert]::FromBase64String($Data)) }",
    ...payloads.map(([name, text]) => `Write-DoriFile ${psq(name)} '${b64(text)}'`),
    `if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Bin 'dori.js.tmp')).Hash.ToLowerInvariant() -ne '${sha256(bundle)}') { Exit-Dori 1 'dori.js does not match its SHA-256 after writing' }`,
    // A running runner is stopped before its files are replaced: the task first, so its wrapper does not start it again.
    "Step 'stop-runner'",
    `if (Get-ScheduledTask ${TASK} -ErrorAction SilentlyContinue) { Stop-ScheduledTask ${TASK} }`,
    WIN_KILL_RUNNER,
    "Step 'move'",
    "function Move-DoriFile([string]$Name) {",
    "  $To = Join-Path $Bin $Name",
    "  for ($N = 1; ; $N++) {",
    "    try { Move-Item -LiteralPath ($To + '.tmp') -Destination $To -Force; return }",
    "    catch { if ($N -ge 10) { throw }; Start-Sleep -Milliseconds 500 }",
    "  }",
    "}",
    ...payloads.map(([name]) => `Move-DoriFile ${psq(name)}`),
    // The previous bun stays until the next install (the runner using it may not have said hello on the new one yet).
    "$BunTxt = Join-Path $Bin 'bun.txt'",
    "$Prev = ''",
    "if (Test-Path -LiteralPath $BunTxt) { $Prev = ([IO.File]::ReadAllText($BunTxt)).Trim() }",
    "Get-ChildItem -LiteralPath (Join-Path $R 'bun') -Directory | Where-Object { $_.Name -ne $BunDir -and $_.Name -ne $Prev } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }",
    "[IO.File]::WriteAllText($BunTxt, $BunDir)",
    // A starter command policy, only when the host has none; an existing runner-config.json is the operator's.
    "Step 'config'",
    // Windows has no lane sandbox: lanes run unsandboxed under the `default` profile, which needs `sandbox: "optional"`.
    ...(agentCommand.length ? [
      "$Cfg = Join-Path $R 'runner-config.json'",
      "if (-not (Test-Path -LiteralPath $Cfg)) {",
      `  $Agent = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(JSON.stringify(agentCommand))}'))`,
      `  $Json = '{"agents":{"default":' + $Agent + '},"allowedRoots":[' + (ConvertTo-Json $env:USERPROFILE) + ',' + (ConvertTo-Json $env:TEMP) + '],"sandbox":"optional"}'`,
      "  [IO.File]::WriteAllText($Cfg + '.tmp', $Json + [char]10)",
      "  Move-Item -LiteralPath ($Cfg + '.tmp') -Destination $Cfg -Force",
      "} else {",
      "  $Have = [IO.File]::ReadAllText($Cfg)",
      // An older install's policy runs sandboxed lanes behind the removed `dori.ps1 lane-sandbox`: that profile and its
      // check go, and the lanes run unsandboxed; everything else in the file is kept.
      "  if ($Have -match '\"lane-sandbox\"') {",
      "    try {",
      "      $O = $Have | ConvertFrom-Json",
      "      if ($O.agents) { $O.agents.PSObject.Properties.Remove('sandboxed') }",
      "      $O.PSObject.Properties.Remove('sandboxCheck')",
      "      $O | Add-Member -NotePropertyName sandbox -NotePropertyValue 'optional' -Force",
      "      [IO.File]::WriteAllText($Cfg + '.tmp', ($O | ConvertTo-Json -Depth 20 -Compress) + [char]10)",
      "      Move-Item -LiteralPath ($Cfg + '.tmp') -Destination $Cfg -Force",
      "      Write-Output ('RUNNER_CONFIG_UNSANDBOXED ' + $Cfg + ': dropped the lane-sandbox profile and sandboxCheck, sandbox is optional')",
      "    } catch { Write-Output ('RUNNER_CONFIG_SANDBOX_REQUIRED ' + $Cfg + ' could not be rewritten (' + $_.Exception.Message + '); remove agents.sandboxed and sandboxCheck and set \"sandbox\": \"optional\": Windows lanes run without a sandbox') }",
      "  } elseif ($Have -match '\"sandbox\"\\s*:\\s*\"required\"') {",
      "    Write-Output ('RUNNER_CONFIG_SANDBOX_REQUIRED ' + $Cfg + ' says \"sandbox\": \"required\"; set it to \"optional\": Windows lanes run without a sandbox, so this runner refuses them')",
      "  }",
      "}",
    ] : []),
    "Set-DoriOwner",
    "Step 'enroll'",
    `$C = ${psq(issue.code)}`,
    `$F = ${psq(issue.fingerprint)}`,
    issue.reenroll ? "if ($true) {" : "if (-not (Test-Path -LiteralPath (Join-Path $R 'keys\\supervisor.pub'))) {",
    "  $Psi = New-Object System.Diagnostics.ProcessStartInfo",
    "  $Psi.FileName = $Bun",
    `  $Psi.Arguments = '"' + (Join-Path $Bin 'dori.js') + '" runner serve --enroll-only --label ' + ${psq(label)}`,
    "  $Psi.UseShellExecute = $false",
    "  $Psi.RedirectStandardInput = $true",
    "  $Psi.WorkingDirectory = $R",
    "  $Enroll = [System.Diagnostics.Process]::Start($Psi)",
    "  $Enroll.StandardInput.Write('code=' + $C + [char]10 + 'fingerprint=' + $F + [char]10)",
    ...(issue.reply ? [`  $Enroll.StandardInput.Write('reply=${issue.reply}' + [char]10)`] : []),
    ...(issue.reenroll ? ["  $Enroll.StandardInput.Write('replace=1' + [char]10)"] : []),
    "  $Enroll.StandardInput.Close()",
    "  $Enroll.WaitForExit()",
    `  if ($Enroll.ExitCode -eq ${INSTALL_EXIT.enrollPending}) { exit ${INSTALL_EXIT.enrollPending} }`,
    `  if ($Enroll.ExitCode -eq ${INSTALL_EXIT.runnerDir}) { Exit-Dori ${INSTALL_EXIT.runnerDir} 'the runner directory failed its safety check (RUNNER_DIR_UNSAFE above); nothing was enrolled' }`,
    `  if ($Enroll.ExitCode -ne 0) { Exit-Dori ${INSTALL_EXIT.enroll} ('enrollment failed with exit ' + $Enroll.ExitCode) }`,
    "}",
    "Remove-Variable C, F",
    ...(issue.relayLink ? [
      "Step 'relay-link'",
      "if (-not (Test-Path -LiteralPath (Join-Path $R 'relay\\link.json'))) {",
      "  $Psi = New-Object System.Diagnostics.ProcessStartInfo",
      "  $Psi.FileName = $Bun",
      `  $Psi.Arguments = '"' + (Join-Path $Bin 'dori.js') + '" runner relay-link --link-code-stdin --label ' + ${psq(label)} + ' --service ' + ${psq(issue.relayLink.service)} + ' --relay ' + ${psq(issue.relayLink.relay)}`,
      "  $Psi.UseShellExecute = $false",
      "  $Psi.RedirectStandardInput = $true",
      "  $Psi.WorkingDirectory = $R",
      "  $Link = [System.Diagnostics.Process]::Start($Psi)",
      `  $Link.StandardInput.Write('link=' + ${psq(issue.relayLink.linkCode)} + [char]10)`,
      "  $Link.StandardInput.Close()",
      "  $Link.WaitForExit()",
      "  if ($Link.ExitCode -ne 0) { Write-Output 'RUNNER_RELAY_LINK_FAILED the supervisor reaches this runner on its private address only' }",
      "}",
    ] : []),
    "Set-DoriOwner",
    // omo, the lanes' agent, with its own installer (into %USERPROFILE%\.local\bin, which it adds to the user's PATH) when
    // none is found, in a child PowerShell so its exit cannot end this script; a failure is printed and the install goes
    // on. hc is not installed here: the runner installs it when its first lane opens (runtime/hc.ts ensureHc).
    "Step 'omo'",
    "$Omo = Join-Path $env:USERPROFILE '.local\\bin\\omo.exe'",
    "if (-not (Get-Command omo -ErrorAction SilentlyContinue) -and -not (Test-Path -LiteralPath $Omo)) {",
    "  Write-Output 'Installing omo ...'",
    `  try { & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command 'irm ${OMO_WINDOWS_INSTALL_URL} | iex' | ForEach-Object { Write-Output "$_" } } catch { Write-Output $_.Exception.Message }`,
    `  if (-not (Test-Path -LiteralPath $Omo)) { Write-Output 'RUNNER_OMO_MISSING omo could not be installed: run irm ${OMO_WINDOWS_INSTALL_URL} | iex in PowerShell on this computer' }`,
    "}",
    "Step 'task'",
    "try {",
    "  $Xml = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes((Join-Path $Bin 'dori-runner-task.xml'))).Replace('@RUNNER@', [Security.SecurityElement]::Escape($R)).Replace('@USER@', $Sid)",
    `  Register-ScheduledTask ${TASK} -Xml $Xml -Force | Out-Null`,
    `  Enable-ScheduledTask ${TASK} | Out-Null`,
    `  Start-ScheduledTask ${TASK}`,
    `} catch { Exit-Dori ${INSTALL_EXIT.systemd} ('task scheduler: ' + $_.Exception.Message) }`,
    "Step 'done'",
    "Write-Output ('DORI_BUN ' + $BunDir)",
    "exit 0",
    "",
  ];
  return lines.join("\n");
};

const NOT_POSIX = /not recognized|is not recognized as|CommandNotFoundException/i;

export type InstallKind = "posix" | "windows";

const installResult = (kind: InstallKind, r: Ran, bundle: string): InstallResult => {
  // PowerShell over a non-tty ssh appends its progress stream to stderr as CLIXML, which hides the real error line.
  const detail = r.err.trim().split("\n").filter((line) => !/^(#< CLIXML|<Objs )/.test(line.trim())).at(-1) || `exit ${r.code}`;
  const windows = kind === "windows";
  if (r.code === 0) {
    const hc = /^DORI_HC enabled$/m.test(r.out) ? "enabled" as const : undefined;
    return { ok: true, version: bundleVersion(bundle), ...(hc ? { hc } : {}) };
  }
  if (r.timedOut || r.code === RUN_TIMEOUT_CODE || r.code === 255) {
    return { ok: false, code: "RUNNER_INSTALL_UNREACHABLE", detail: windows ? `${detail} (progress: runner-install.log in the Toodo root on the host)` : detail };
  }
  if (windows && r.code === INSTALL_EXIT.notLinux) return { ok: false, code: "RUNNER_INSTALL_UNSUPPORTED", detail: `unsupported OS: a Windows runner needs x64 Windows 10 1809 or later (${detail})` };
  if (!windows && (r.code === INSTALL_EXIT.notLinux || NOT_POSIX.test(r.err))) return { ok: false, code: "RUNNER_INSTALL_UNSUPPORTED", detail: `unsupported OS: only Linux and macOS machines take a runner (${detail})` };
  if (r.code === INSTALL_EXIT.noBun) {
    return { ok: false, code: "RUNNER_INSTALL_NO_BUN", detail: windows ? `no usable bun: the pinned Windows build could not be downloaded, verified or run (${detail})` : "no usable bun on the remote host (Linux needs it on PATH; on macOS it could not be found or downloaded)" };
  }
  if (!windows && r.code === INSTALL_EXIT.noHc) return { ok: false, code: "RUNNER_INSTALL_NO_HC", detail: `no hc on the remote host's login PATH and its installer failed (${detail}): install hc (curl -fsSL ${HC_INSTALL_URL} | sh) there and try again` };
  if (r.code === INSTALL_EXIT.enroll) return { ok: false, code: "RUNNER_INSTALL_ENROLL_FAILED", detail };
  if (r.code === INSTALL_EXIT.runnerDir) return { ok: false, code: "RUNNER_INSTALL_FAILED", detail: `the runner directory failed its safety check, so nothing was enrolled: ${detail}` };
  return { ok: false, code: "RUNNER_INSTALL_FAILED", detail: r.code === INSTALL_EXIT.systemd ? `${windows ? "task scheduler" : "service manager"}: ${detail}` : detail };
};

/**
 * The supervisor's `enroll.ok` reply (base64) to the `RUNNER_ENROLL_REQUEST` line a first install pass printed on `out`,
 * accepted with the installer's SupervisorAuth; throws when the request is missing, malformed or refused.
 */
export const enrollReply = (out: string, req: Pick<InstallRequest, "label" | "enroll">, where: string): string => {
  const line = /^RUNNER_ENROLL_REQUEST (.+)$/m.exec(out)?.[1];
  if (!line) throw new Error(`missing enrollment request on ${where}`);
  const frame = decodeFrame(line, "runner");
  if (frame.type !== "enroll" || frame.runner !== req.label) throw new Error("unexpected enrollment request");
  const body = frame.body as RunnerControlBodies["enroll"];
  if (body.label !== req.label) throw new Error("enrollment request label differs from install label");
  const accepted = req.enroll(body);
  if (!accepted.ok) throw new Error(`${accepted.code} ${accepted.detail}`);
  return Buffer.from(encodeFrame(supervisorControl({ runner: req.label, gen: 0, epoch: 0 }, "enroll.ok", accepted.reply))).toString("base64");
};

/** An hc command's failure: hc's JSON error message when it printed one, else its last output line. */
export const hcDetail = (what: string, r: Ran): string => {
  const last = (r.err.trim() || r.out.trim()).split("\n").at(-1) ?? "";
  try {
    const message = (JSON.parse(last) as { error?: { message?: unknown } }).error?.message;
    if (typeof message === "string") return `hc ${what}: ${message}`;
  } catch { /* not hc's JSON error: the line itself */ }
  return `hc ${what}: ${last || `exit ${r.code}`}`;
};

const unreachableRan = (r: Ran): boolean => r.timedOut === true || r.code === RUN_TIMEOUT_CODE;

/**
 * An ssh install's last step: this host's hc adds the host as machine `label` (once) and the web live view records it.
 * A failure is reported and leaves the live view on screen reads; it never fails the install.
 */
const addLiveViewMachine = async (run: Runner, req: InstallRequest, step: ReturnType<typeof stepper>): Promise<void> => {
  const fallback = "the web live view falls back to screen polling";
  step("live view", "start", `hc machine ${req.label}`);
  let known: boolean;
  try {
    known = (await hcMachineNames(run)).has(req.label);
  } catch (error) {
    step("live view", "failed", `${error instanceof Error ? error.message : String(error)}; ${fallback}`);
    return;
  }
  if (!known) {
    const added = await run(["hc", "--json", "machine", "add", "--install", "--name", req.label, req.machine.target], { timeoutMs: INSTALL_TIMEOUT_MS })
      .catch((error: unknown) => ({ code: 127, out: "", err: error instanceof Error ? error.message : String(error) }) as Ran);
    if (added.code !== 0) {
      step("live view", "failed", `${hcDetail("machine add", added)}; ${fallback}`);
      return;
    }
  }
  writeHcMachine(req.stateDir, req.label, req.label);
  step("live view", "done", `hc machine ${req.label}${known ? " (already added)" : ""}; web live view attaches over hc`);
};

/** installRunner over the supervisor host's hc (`req.transport` "hc"); see the module comment. */
const installOverHc = async (deps: InstallDeps, req: InstallRequest): Promise<InstallResult> => {
  const { run } = deps;
  const label = req.label;
  const step = stepper(deps.progress, label);
  const hc = (argv: readonly string[], stdin?: string): Promise<Ran> =>
    run(["hc", ...argv], stdin === undefined ? { timeoutMs: INSTALL_TIMEOUT_MS } : { timeoutMs: INSTALL_TIMEOUT_MS, stdin });
  const fail = (stage: string, code: InstallFailure, detail: string): InstallResult => {
    step(stage, "failed", `${code} ${detail}`);
    return { ok: false, code, detail };
  };
  step("connect", "start", `hc machine ${label} (${req.machine.target})`);
  let known: boolean;
  try {
    known = (await hcMachineNames(run)).has(label);
  } catch (error) {
    return fail("connect", "RUNNER_INSTALL_UNREACHABLE", error instanceof Error ? error.message : String(error));
  }
  if (!known) {
    // --install copies this host's hc there when it has none or an older one; the machine is named after the runner.
    const added = await hc(["--json", "machine", "add", "--install", "--name", label, req.machine.target]);
    if (added.code !== 0) return fail("connect", "RUNNER_INSTALL_UNREACHABLE", hcDetail("machine add", added));
  }
  step("connect", "done", known ? "already an hc machine" : "added as an hc machine");
  step("upload", "start", "bundling the runner");
  let bundle: string;
  try {
    bundle = await deps.bundle();
  } catch (error) {
    step("upload", "failed", error instanceof Error ? error.message : String(error));
    throw error;
  }
  step("upload", "done", `bundle ${bundleVersion(bundle)}; each install pass writes it and the lane-sandbox wrappers with hc file write`);
  const uploads: readonly (readonly [string, string])[] = [
    [HC_UPLOADS.bundle, bundle],
    [HC_UPLOADS.linux, deps.laneSandbox ?? laneSandboxScript(LANE_SANDBOX_TEMPLATE)],
    [HC_UPLOADS.macos, deps.laneSandboxMacos ?? laneSandboxScript(LANE_SANDBOX_MACOS_TEMPLATE)],
  ];
  const issue = req.issue();
  if (!ENROLL_VALUE.test(issue.code) || !ENROLL_VALUE.test(issue.fingerprint)) return { ok: false, code: "RUNNER_INSTALL_FAILED", detail: "bad enrollment code or fingerprint" };
  // A pass uploads the files it moves into place (a first pass moved them already), then runs the script; the script,
  // enrollment code included, travels only on hc exec's stdin.
  const install = async (enrollment: EnrollIssue): Promise<Ran | InstallResult> => {
    for (const [path, text] of uploads) {
      const wrote = await hc(["--json", "file", "write", "--on", label, path], text);
      if (wrote.code !== 0) return fail("install", unreachableRan(wrote) ? "RUNNER_INSTALL_UNREACHABLE" : "RUNNER_INSTALL_FAILED", hcDetail(`file write ${path}`, wrote));
    }
    return hc(["exec", "-i", "--on", label, "sh", "-s"], installScript("", "", label, req.listenAddress, enrollment, "", req.agentCommand, { unit: "", plist: "" }, "", "", "hc"));
  };
  step("install", "start", "files, bun and enrollment in one hc exec pass");
  let pass = await install(issue);
  if ("ok" in pass) return pass;
  let r = pass;
  if (r.code === INSTALL_EXIT.enrollPending && r.out.includes(HC_SCRIPT_START)) {
    step("enroll", "start", "the host sent an enrollment request");
    try {
      const reply = enrollReply(r.out, req, "hc exec stdout");
      step("enroll", "done", "accepted");
      step("install", "start", "again with the supervisor's enrollment reply");
      pass = await install({ ...issue, reply });
      if ("ok" in pass) return pass;
      r = pass;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      step("enroll", "failed", detail);
      return { ok: false, code: "RUNNER_INSTALL_ENROLL_FAILED", detail };
    }
  }
  // Without the script's first line the exit code is hc's own (the machine is unreachable, hc failed), not the script's.
  if (r.code !== 0 && !r.out.includes(HC_SCRIPT_START)) return fail("install", "RUNNER_INSTALL_UNREACHABLE", hcDetail("exec", r));
  if (r.code === INSTALL_EXIT.windowsShell) return fail("install", "RUNNER_INSTALL_UNSUPPORTED", "unsupported OS: an hc install takes Linux and macOS machines");
  const result = installResult("posix", r, bundle);
  if (!result.ok) return fail("install", result.code, result.detail);
  const bun = /^DORI_BUN (.+)$/m.exec(r.out)?.[1]?.trim();
  if (!bun) return fail("install", "RUNNER_INSTALL_FAILED", "the install pass did not report its bun");
  const runnerDir = /^DORI_RUNNER (.+)$/m.exec(r.out)?.[1]?.trim();
  if (!runnerDir) return fail("install", "RUNNER_INSTALL_FAILED", "the install pass did not report its runner directory");
  step("install", "done");
  // The previous runner's terminal goes first: its name is taken while it lives, and one label has one runner.
  step("service", "start", `hc terminal ${label}/${HC_RUNNER_TERMINAL}`);
  await hcRuntime(run).close(`${HC_PANE_PREFIX}${label}/${HC_RUNNER_TERMINAL}`);
  const started = await hc([
    "--json", "run", "--on", label, "--bg", "--keep", "--no-parent", "--no-notify", "--name", HC_RUNNER_TERMINAL, "--label", `dori.runner=${label}`,
    // The unit's UMask=0077.
    "--", "sh", "-c", 'umask 077 && exec "$@"', "sh", bun, `${runnerDir}/bin/dori.js`, "runner", "serve", "--label", label, "--listen", req.listenAddress,
  ]);
  if (started.code !== 0) return fail("service", "RUNNER_INSTALL_FAILED", hcDetail("run", started));
  const removed = [...r.out.matchAll(/^RUNNER_UNIT_REMOVED (.+)$/gm)].map((m) => m[1]);
  step("service", "done", `runner started in the kept hc terminal ${label}/${HC_RUNNER_TERMINAL}${removed.length ? `; removed the earlier ${removed.join(", ")}` : ""}`);
  step("verify", "start");
  writeRunnerEndpoint(req.stateDir, label, req.listenAddress);
  writeRunnerTransport(req.stateDir, label, "hc");
  // The machine is named after the runner, so the web live view attaches its lanes as `<label>/tN`.
  writeHcMachine(req.stateDir, label, label);
  step("verify", "done", `hc exec pass exited 0, version=${result.version}, endpoint ${req.listenAddress} and live view machine recorded`);
  return { ok: true, version: result.version, hc: "terminal" };
};

export const installRunner = async (deps: InstallDeps, req: InstallRequest): Promise<InstallResult> => {
  if (!LABEL.test(req.label)) return { ok: false, code: "RUNNER_INSTALL_FAILED", detail: `bad label ${req.label}` };
  if (!isPrivateListen(req.listenAddress)) return { ok: false, code: "RUNNER_LISTEN_REFUSED", detail: `${req.listenAddress} is not a private host:port` };
  if (req.transport === "hc") return installOverHc(deps, req);
  const step = stepper(deps.progress, req.label);
  step("connect", "start", req.machine.target);
  const k = await (deps.kind ?? machineKind)(deps.run, req.machine);
  if (!k.ok) {
    const code = k.unsupported ? "RUNNER_INSTALL_UNSUPPORTED" : "RUNNER_INSTALL_UNREACHABLE";
    step("connect", "failed", `${code} ${k.detail}`);
    return { ok: false, code, detail: k.detail };
  }
  step("connect", "done", k.kind);
  step("upload", "start", "bundling the runner");
  let bundle: string;
  try {
    bundle = await deps.bundle();
  } catch (error) {
    step("upload", "failed", error instanceof Error ? error.message : String(error));
    throw error;
  }
  step("upload", "done", `bundle ${bundleVersion(bundle)}; ${k.kind === "windows" ? "each install pass copies its script over scp" : "each install pass sends it over ssh stdin"}`);
  const unit = remoteUnit(deps.unitTemplate ?? readFileSync(RUNNER_REMOTE_UNIT_TEMPLATE, "utf8"), req.label, req.listenAddress);
  const plist = remoteUnit(deps.plistTemplate ?? readFileSync(RUNNER_LAUNCHD_PLIST_TEMPLATE, "utf8"), req.label, req.listenAddress);
  const issue = req.issue();
  if (!ENROLL_VALUE.test(issue.code) || !ENROLL_VALUE.test(issue.fingerprint)) return { ok: false, code: "RUNNER_INSTALL_FAILED", detail: "bad enrollment code or fingerprint" };
  let kind: InstallKind = k.kind;
  const target = req.machine.target;
  // A Windows pass: scp uploads the script to the profile directory, then ssh runs it from there with an empty stdin.
  // An scp failure is returned as the install's result and the ssh step is skipped.
  const installWindows = async (script: string): Promise<Ran | InstallResult> => {
    // The state dir, not /tmp: the script embeds the bundle, and a supervisor host's /tmp may be a small, quota'd tmpfs.
    const dir = mkdtempSync(join(req.stateDir, "runner-install-"));
    try {
      const local = join(dir, "install.ps1");
      writeFileSync(local, script, { mode: 0o600 });
      const remoteName = `.dori-runner-install-${randomBytes(8).toString("hex")}.ps1`;
      const up = await deps.run(scpArgv(target, local, remoteName), { timeoutMs: INSTALL_TIMEOUT_MS });
      if (up.code !== 0) {
        const detail = `scp: ${(up.err.trim().split("\n").at(-1) ?? "") || `exit ${up.code}`}`;
        const unreachable = up.timedOut || up.code === RUN_TIMEOUT_CODE || up.code === 255;
        return { ok: false, code: unreachable ? "RUNNER_INSTALL_UNREACHABLE" : "RUNNER_INSTALL_FAILED", detail };
      }
      return await deps.run(sshArgv(target, encodedPowerShell(winRun(remoteName))), { timeoutMs: WIN_INSTALL_TIMEOUT_MS });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const install = (enrollment: EnrollIssue): Promise<Ran | InstallResult> => {
    if (kind === "windows") return installWindows(windowsInstallScript(bundle, req.label, req.listenAddress, enrollment, req.agentCommand, deps.windowsTemplates ?? windowsTemplates()));
    const script = installScript(bundle, unit, req.label, req.listenAddress, enrollment, plist, req.agentCommand, deps.hcTemplates, deps.laneSandbox, deps.laneSandboxMacos);
    return deps.run(sshArgv(target, "sh -s"), { stdin: script, timeoutMs: INSTALL_TIMEOUT_MS });
  };
  const failed = (result: InstallResult): InstallResult => {
    if (!result.ok) step("install", "failed", `${result.code} ${result.detail}`);
    return result;
  };
  step("install", "start", "files, bun, enrollment and service registration in one remote pass");
  let pass = await install(issue);
  if ("ok" in pass) return failed(pass);
  let r = pass;
  // A POSIX shell on Windows: powershell.exe is reachable from it, so the Windows install runs instead.
  if (kind === "posix" && r.code === INSTALL_EXIT.windowsShell) {
    kind = "windows";
    step("install", "start", "again as a Windows install (the ssh shell is a POSIX shell on Windows)");
    pass = await install(issue);
    if ("ok" in pass) return failed(pass);
    r = pass;
  }
  if (r.code === INSTALL_EXIT.enrollPending) {
    step("enroll", "start", "the host sent an enrollment request");
    try {
      const reply = enrollReply(r.out, req, "SSH stdout");
      step("enroll", "done", "accepted");
      step("install", "start", "again with the supervisor's enrollment reply");
      pass = await install({ ...issue, reply });
      if ("ok" in pass) return failed(pass);
      r = pass;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      step("enroll", "failed", detail);
      return { ok: false, code: "RUNNER_INSTALL_ENROLL_FAILED", detail };
    }
  }
  const result = installResult(kind, r, bundle);
  if (!result.ok) {
    // Exit `systemd` is the script's service-manager stage, so everything before it went through.
    if (r.code !== INSTALL_EXIT.systemd) return failed(result);
    step("install", "done");
    step("service", "failed", `${result.code} ${result.detail}`);
    return result;
  }
  step("install", "done");
  step("service", "done", kind === "windows" ? "scheduled task registered and started" : `runner service registered and started; ${hcInstallNote(result.hc)}`);
  if (kind === "windows") {
    // Windows has no lane sandbox; a policy that still requires one refuses this host's lanes (the install went through).
    const refused = [...r.out.matchAll(/^RUNNER_CONFIG_SANDBOX_REQUIRED .*$/gm)].map((m) => m[0].trim());
    const migrated = [...r.out.matchAll(/^RUNNER_CONFIG_UNSANDBOXED .*$/gm)].map((m) => m[0].trim());
    step("sandbox", refused.length ? "failed" : "done", [...refused, ...migrated, "none: Windows has no lane sandbox, so lanes here run unsandboxed (SANDBOX_SKIPPED at each launch)"].join("; "));
  }
  await addLiveViewMachine(deps.run, req, step);
  step("verify", "start");
  writeRunnerEndpoint(req.stateDir, req.label, req.listenAddress);
  writeRunnerTransport(req.stateDir, req.label, "ssh");
  step("verify", "done", `remote pass exited 0, version=${result.version}, endpoint ${req.listenAddress} recorded`);
  return result;
};

/**
 * The install script a computer enrolled by a pasted command downloads (runner/paste-enroll.ts) and runs itself: the
 * same POSIX or Windows script an ssh install sends, with the default templates, for `bundle`, `label`, `listenAddress`
 * and `issue` (its `reply` set on the pass after the enrollment exchange).
 */
export const pasteInstallScript = (
  kind: InstallKind, bundle: string, label: string, listenAddress: string, issue: EnrollIssue, agentCommand: readonly string[],
): string => {
  if (!LABEL.test(label)) throw new Error(`bad label ${label}`);
  if (!isPrivateListen(listenAddress)) throw new Error(`RUNNER_LISTEN_REFUSED ${listenAddress} is not a private host:port`);
  if (!ENROLL_VALUE.test(issue.code) || !ENROLL_VALUE.test(issue.fingerprint) || (issue.reply !== undefined && !ENROLL_VALUE.test(issue.reply))) {
    throw new Error("bad enrollment code, fingerprint or reply");
  }
  const link = issue.relayLink;
  if (link !== undefined && (!/^[0-9a-f]{64}$/.test(link.linkCode) || !/^https?:\/\/[^\s'"/]+$/.test(link.service) || !/^wss?:\/\/[^\s'"/@]+$/.test(link.relay))) {
    throw new Error("bad relay link");
  }
  const pasted: EnrollIssue = { ...issue, reenroll: true };
  if (kind === "windows") return windowsInstallScript(bundle, label, listenAddress, pasted, agentCommand);
  const unit = remoteUnit(readFileSync(RUNNER_REMOTE_UNIT_TEMPLATE, "utf8"), label, listenAddress);
  return installScript(bundle, unit, label, listenAddress, pasted, undefined, agentCommand);
};

/**
 * Bundles the CLI for a remote runner. The bundle has no git checkout on the remote host, so the source's short SHA is
 * baked in as `DORI_RUNNER_VERSION` (version.ts), which the runner reports in its hello. The bundle is written under
 * `scratchRoot` (the supervisor passes its state dir): /tmp on a supervisor host may be a quota'd tmpfs that is full.
 */
export const buildBundle = (run: Runner, entry: string = RUNNER_CLI_ENTRY, scratchRoot: string = tmpdir()) => async (): Promise<string> => {
  const dir = mkdtempSync(join(scratchRoot, "dori-runner-bundle-"));
  try {
    const out = join(dir, "dori.js");
    const version = await sourceVersion(run, import.meta.dir);
    const define = version ? ["--define", `${RUNNER_VERSION_DEFINE}=${JSON.stringify(version)}`] : [];
    const r = await run(["bun", "build", entry, "--target=bun", ...define, "--outfile", out], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new Error(`RUNNER_BUNDLE_FAILED ${r.err.trim().split("\n").at(-1) ?? `exit ${r.code}`}`);
    return readFileSync(out, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
