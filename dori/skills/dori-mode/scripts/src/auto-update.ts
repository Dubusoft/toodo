import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ServerUpdateStatus, UpdateCheck } from "../../../../../src/lib/api.ts";
import { channelOf, checkNpm, checkUpdate, PACKAGE } from "../../../../../server/src/commands/updates.ts";
import { isRecord } from "./guards.ts";
import { readJsonState, replaceFileAtomic } from "./durable-write.ts";
import { githubRepoFromRemote } from "./git-remote.ts";
import type { Ran, Runner } from "./run.ts";
import type { EventMeta } from "./supervise-journal.ts";
import { oneLine } from "./line-text.ts";
import { redactSecrets } from "./redact.ts";
import { toodoVersion } from "./runner/version.ts";
import { npmPrefixOf } from "./update.ts";

/**
 * The supervisor's automatic `dori update`. A checkout updates after the supervisor merges a PR of dori's own repo into
 * dev: the merge only records itself (noteDevMerge, a list in <stateDir>/auto-update.json, so merges in a row become one
 * run). A Toodo release install merges nothing into itself, so it asks GitHub's releases instead (an npm install asks
 * npm, which it updates from): every RELEASE_CHECK_MS the sweep compares the release's version with the newest one of
 * its channel (the `dev` channel for a prerelease, else `latest`)
 * and records a newer one as `@dubusoft/toodo@<version>`, once per version (`tried`), so a failed update waits for the
 * next version instead of failing every check. The supervisor's auto-update sweep (AutoUpdate.tick) starts the update
 * on its next pass once no lane is running, local or on a runner (AutoUpdateDeps.running): the update restarts the
 * supervisor and the runners, which would cut a working agent off mid-turn. While lanes run, the sweep holds autopilot
 * launches (AutoUpdateDeps.hold, renewed every pass for AUTO_UPDATE_HOLD_MS) so new launches cannot keep it waiting
 * for ever, and the hold stays through the run until its result is reported. A done-claimed or paused lane does not
 * count: its agent is idle, and a done-claimed lane's merge is what queues the update (an older wait that counted
 * those lanes never deployed, because some lane was nearly always open). The owner's manual start waits for nothing.
 * Before the update installs each worker runner it also holds autopilot launches and waits until no lane.start sent
 * to that runner is in flight (runner/upgrade.ts), since a runner restart that lands on a lane.start orphans the lane.
 * The update restarts the supervisor, so it never runs inline: it runs outside the supervisor's service, as the
 * transient user unit dori-auto-update (`systemd-run --user`) on Linux, as the one-shot launchd job of that label on
 * macOS, and as the one-shot scheduled task \toodo\toodo-update on Windows (which deletes itself once it ran), and
 * writes its exit code and log lines to <stateDir>/auto-update-result.json. The supervisor that reads that
 * file (usually the restarted one) reports it: digest AUTO_UPDATE_DONE on exit 0, urgent AUTO_UPDATE_FAILED on anything
 * else, a unit that could not start, or one that ended without a result.
 * The owner can also start the same update from the app (AutoUpdate.startManual, Settings > General > Version): it runs
 * at once, through the same launcher, and is reported the same way. Every run's output goes to <stateDir>/auto-update.log,
 * emptied when a run starts, and each finished run is kept in <stateDir>/last-update.json until the next one ends, so
 * the app reads a run's progress and outcome (readServerUpdateStatus) across the restart the update causes.
 */
export const AUTO_UPDATE_UNIT = "dori-auto-update";
export const AUTO_UPDATE_STATE = "auto-update.json";
export const AUTO_UPDATE_RESULT = "auto-update-result.json";
/** Where every run's output goes, stdout and stderr, emptied when a run starts. */
export const AUTO_UPDATE_LOG = "auto-update.log";
/** The last finished run (LastUpdate), kept until the next one ends. */
export const AUTO_UPDATE_LAST = "last-update.json";
/** The most of a run's log the app gets: its tail. */
const SERVER_UPDATE_LOG_LIMIT = 32_000;
/** The Windows task the update runs as, beside the logon task \toodo\toodo-server-<user> that `toodo init` stops. */
export const AUTO_UPDATE_TASK = "\\toodo\\toodo-update";
/** The script that task runs, in the state directory. */
export const AUTO_UPDATE_SCRIPT = "auto-update.ps1";
/** How often a release install asks GitHub's releases for a newer version of its channel. */
export const RELEASE_CHECK_MS = 5 * 60_000;
/**
 * The least time between two release updates the supervisor starts. Every update restarts the server, and the dev
 * channel publishes a version per merge, so merges landing minutes apart would otherwise restart it once each; a version
 * published within this time of the last update waits, and one update then installs the newest of them.
 */
export const RELEASE_UPDATE_INTERVAL_MS = 60 * 60_000;
/**
 * How long one hold of autopilot launches lasts while an update waits for the running lanes to finish. Every pass renews
 * it, so a supervisor that dies while holding never blocks autopilot for longer than this.
 */
export const AUTO_UPDATE_HOLD_MS = 15 * 60_000;
/** The environment the unit gets from the supervisor (systemd's user manager has its own, which may lack these). */
const AUTO_UPDATE_ENV = ["PATH", "HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "TOODO_HOME", "DORI_HOME", "DORI_CONFIG", "DORI_STATE_DIR"] as const;
const UNIT_RUNNING = new Set(["active", "activating", "deactivating", "reloading"]);

type AutoUpdateEmit = (line: string, id: string, meta?: EventMeta) => Promise<void>;
/** What started a run: the owner in the app, or the supervisor's sweep. */
type UpdateTrigger = "manual" | "auto";

type AutoUpdateState = {
  /** Merges (`owner/repo#N`) or release versions (`@dubusoft/toodo@<version>`) not yet covered by a started update. */
  readonly pending?: readonly string[];
  /** The update started for these, still waiting for its result. */
  readonly running?: { readonly at: number; readonly merges: readonly string[]; readonly trigger?: UpdateTrigger };
  /** The newest release version an update was started for; a check that finds it again records nothing. */
  readonly tried?: string;
  /** When the last release update started; the next one waits until RELEASE_UPDATE_INTERVAL_MS after it. */
  readonly lastRelease?: number;
};
type UpdateResult = { readonly at: number; readonly code: number; readonly lines: readonly string[] };
/** A finished run as last-update.json keeps it: its result, when it started (null when unknown), and what started it. */
type LastUpdate = UpdateResult & { readonly startedAt: number | null; readonly trigger: UpdateTrigger };

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
const isTrigger = (v: unknown): v is UpdateTrigger => v === "manual" || v === "auto";
const isState = (v: unknown): v is AutoUpdateState =>
  isRecord(v) &&
  (v.pending === undefined || isStrings(v.pending)) &&
  (v.running === undefined || (isRecord(v.running) && typeof v.running.at === "number" && isStrings(v.running.merges)
    && (v.running.trigger === undefined || isTrigger(v.running.trigger)))) &&
  (v.tried === undefined || typeof v.tried === "string") &&
  (v.lastRelease === undefined || typeof v.lastRelease === "number");
const isResult = (v: unknown): v is UpdateResult =>
  isRecord(v) && typeof v.at === "number" && typeof v.code === "number" && isStrings(v.lines);
const isLast = (v: unknown): v is LastUpdate =>
  isRecord(v) && (v.startedAt === null || typeof v.startedAt === "number") && isTrigger(v.trigger) && isResult(v);
const writeJson = (path: string, value: unknown): void => {
  replaceFileAtomic(path, `${JSON.stringify(value)}\n`, 0o666);
};
/** The state with no run waiting for its result, rebuilt from the fields read here so keys of older supervisors drop. */
const idle = (state: AutoUpdateState): AutoUpdateState => ({
  pending: state.pending ?? [], ...(state.tried === undefined ? {} : { tried: state.tried }),
  ...(state.lastRelease === undefined ? {} : { lastRelease: state.lastRelease }),
});

/** A corrupt state file is moved aside and read as empty: merges it held wait for the next noted one. */
export const readAutoUpdateState = (stateDir: string): AutoUpdateState =>
  readJsonState(join(stateDir, AUTO_UPDATE_STATE), "AUTO_UPDATE_STATE", isState, "no pending or running update") ?? {};

/** Records a merge into dev of dori's own repo; the next auto-update run covers it (once, however many are recorded). */
export const noteDevMerge = (stateDir: string, ref: string): void => {
  const state = readAutoUpdateState(stateDir);
  const pending = state.pending ?? [];
  if (!pending.includes(ref)) writeJson(join(stateDir, AUTO_UPDATE_STATE), { ...state, pending: [...pending, ref] });
};

/** What `dori update --result <path>` leaves for the supervisor: its exit code and every line it logged. */
export const writeUpdateResult = (path: string, result: UpdateResult): void => writeJson(path, result);

/** `owner/repo` (lowercased) of a GitHub remote URL, else undefined. */
const githubRepoOf = (remote: string): string | undefined =>
  githubRepoFromRemote(remote);

/** dori's own repo: the GitHub origin of the checkout holding `packageDir`; undefined when it has none. */
export const doriRepoOf = async (run: Runner, packageDir: string): Promise<string | undefined> => {
  const r = await run(["git", "remote", "get-url", "origin"], { cwd: packageDir, timeoutMs: 10_000 });
  return r.code === 0 ? githubRepoOf(r.out) : undefined;
};

/** The pending entry of a release version, and the version of such an entry (undefined for a merge). */
const releaseRef = (version: string): string => `${PACKAGE}@${version}`;
const releaseVersionOf = (ref: string): string | undefined => (ref.startsWith(`${PACKAGE}@`) ? ref.slice(PACKAGE.length + 1) : undefined);

/** What a Toodo release install's supervisor checks for a newer version with. */
export type ReleaseUpdates = {
  /** The version the release runs (its bin/toodo --version), undefined when it prints none. */
  readonly installed: () => Promise<string | undefined>;
  /**
   * The newest version of the channel of `installed` on GitHub's releases (server/src/commands/updates.ts checkUpdate),
   * or on npm for an npm install (checkNpm).
   */
  readonly check: (installed: string) => Promise<UpdateCheck>;
};

/**
 * The release updates of the bundle at `bundle`: its toodo's version against GitHub's releases or, when the bundle is
 * an npm install (update.ts npmPrefixOf), against npm's dist-tag of its channel. `dori update` installs an npm install's
 * version from npm, which publishes it only after its GitHub release, so a GitHub version npm lacks would be `tried`
 * and skipped.
 */
export const releaseUpdates = (run: Runner, bundle: string): ReleaseUpdates => ({
  installed: () => toodoVersion(run, bundle),
  check: async (installed) => ((await npmPrefixOf(run, installed)) === undefined ? checkUpdate(installed) : checkNpm(installed, run)),
});

export type AutoUpdateDeps = {
  readonly stateDir: string;
  readonly run: Runner;
  readonly now: () => number;
  /**
   * The update command the unit runs, before `--result <path>` (e.g. bun, cli.ts, update, --dev). A release's run gets
   * `--dev` after it when the version it installs is a prerelease.
   */
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (line: string) => void;
  /** The platform the unit runs on: `darwin` starts a launchd job, `win32` a scheduled task, anything else a systemd unit. */
  readonly platform: string;
  /** Set for a Toodo release install, which checks GitHub's releases instead of waiting for merges. */
  readonly release?: ReleaseUpdates;
  /** Also told each `AUTO_UPDATE_FAILED` line the lead gets, for the owner's own channel. */
  readonly alert?: (line: string) => void;
  /**
   * Keys of the lanes running now, local or on a runner. Only lanes whose agent is working count (registry status
   * working or not-done): a paused or done-claimed lane's agent is idle, so the update need not wait for it.
   */
  readonly running: () => Promise<readonly string[]>;
  /** Holds autopilot launches until the epoch ms `until`, replacing any earlier hold of this update. */
  readonly hold: (until: number) => void;
  /** Lifts the hold, so autopilot launches again. */
  readonly releaseHold: () => void;
};

/** How the update runs outside the supervisor: whether it still runs, how to start it, what starts it, and where its log is. */
type Launcher = {
  readonly running: () => Promise<boolean>;
  readonly start: (argv: readonly string[]) => Promise<Ran>;
  readonly starter: string;
  /** What runs the update, as the lead is told it ended without a result. */
  readonly name: string;
  readonly log: string;
};

/** The transient unit, its output appended to the log file (where the app reads it) instead of the journal. */
const systemdLauncher = (d: AutoUpdateDeps): Launcher => ({
  running: async () => UNIT_RUNNING.has((await d.run(["systemctl", "--user", "is-active", AUTO_UPDATE_UNIT], { timeoutMs: 10_000 })).out.trim()),
  start: (argv) => d.run([
    "systemd-run", "--user", "--unit", AUTO_UPDATE_UNIT, "--collect", "--quiet",
    `--property=StandardOutput=append:${join(d.stateDir, AUTO_UPDATE_LOG)}`, `--property=StandardError=append:${join(d.stateDir, AUTO_UPDATE_LOG)}`,
    ...AUTO_UPDATE_ENV.flatMap((name) => d.env[name] !== undefined ? [`--setenv=${name}=${d.env[name]}`] : []),
    "--", ...argv,
  ], { timeoutMs: 30_000 }),
  starter: "systemd-run",
  name: `unit ${AUTO_UPDATE_UNIT}`,
  log: join(d.stateDir, AUTO_UPDATE_LOG),
});

const xml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The launchd job that runs `argv` once when it is bootstrapped, with the supervisor's environment, logging to `log`. */
const renderAutoUpdatePlist = (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, log: string): string => [
  `<?xml version="1.0" encoding="UTF-8"?>`,
  `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
  `<plist version="1.0">`,
  `<dict>`,
  `  <key>Label</key><string>${AUTO_UPDATE_UNIT}</string>`,
  `  <key>ProgramArguments</key><array>${argv.map((a) => `<string>${xml(a)}</string>`).join("")}</array>`,
  `  <key>EnvironmentVariables</key><dict>`,
  ...AUTO_UPDATE_ENV.flatMap((name) => env[name] !== undefined ? [`    <key>${name}</key><string>${xml(env[name])}</string>`] : []),
  `  </dict>`,
  `  <key>RunAtLoad</key><true/>`,
  `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
  `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
  `</dict>`,
  `</plist>`,
  ``,
].join("\n");

/**
 * The macOS job: a plist in the state dir bootstrapped into the user's GUI domain (the user domain when no GUI session
 * exists, as the runner's install does), apart from the agent that runs the supervisor, so `toodo init` stopping that
 * agent leaves the update running. It runs once (no KeepAlive) and stays loaded as not running; the next start boots
 * the finished one out first.
 */
const launchdLauncher = (d: AutoUpdateDeps): Launcher => {
  const uid = process.getuid?.() ?? 0;
  let chosen: Promise<string> | undefined;
  const domain = (): Promise<string> => (chosen ??= d.run(["launchctl", "print", `gui/${uid}`], { timeoutMs: 10_000 })
    .then((r) => (r.code === 0 ? `gui/${uid}` : `user/${uid}`)));
  const log = join(d.stateDir, AUTO_UPDATE_LOG);
  return {
    running: async () => {
      const r = await d.run(["launchctl", "print", `${await domain()}/${AUTO_UPDATE_UNIT}`], { timeoutMs: 10_000 });
      return r.code === 0 && /^\s*state = running$/m.test(r.out);
    },
    start: async (argv) => {
      const plist = join(d.stateDir, `${AUTO_UPDATE_UNIT}.plist`);
      replaceFileAtomic(plist, renderAutoUpdatePlist(argv, d.env, log), 0o600);
      const target = await domain();
      await d.run(["launchctl", "bootout", `${target}/${AUTO_UPDATE_UNIT}`], { timeoutMs: 30_000 });
      return d.run(["launchctl", "bootstrap", target, plist], { timeoutMs: 30_000 });
    },
    starter: "launchctl bootstrap",
    name: `unit ${AUTO_UPDATE_UNIT}`,
    log,
  };
};

const psq = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/**
 * The script the Windows task runs: the supervisor's environment, then `argv` through cmd so its output, stderr included,
 * goes to `log` as written, then the deletion of the task itself. ASCII only: Windows PowerShell 5.1 reads a script
 * without a BOM in the ANSI code page.
 */
const renderAutoUpdateScript = (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, log: string): string => [
  "$ErrorActionPreference = 'Continue'",
  ...AUTO_UPDATE_ENV.flatMap((name) => env[name] !== undefined ? [`$env:${name} = ${psq(env[name])}`] : []),
  `$Line = ${psq(`${argv.map((a) => `"${a}"`).join(" ")} >> "${log}" 2>&1`)}`,
  "$Run = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /s /c \"' + $Line + '\"') -NoNewWindow -Wait -PassThru",
  `[IO.File]::AppendAllText(${psq(log)}, 'auto-update exited with ' + $Run.ExitCode + "\`r\`n")`,
  `& schtasks.exe /Delete /TN ${psq(AUTO_UPDATE_TASK)} /F 2>&1 | Out-Null`,
  "",
].join("\r\n");

/** The Windows task's definition: no trigger (it is started once), run as `@USER@` (the SID, filled in where it is registered) while signed in. */
const renderAutoUpdateTaskXml = (script: string, cwd: string): string => [
  `<?xml version="1.0" encoding="UTF-16"?>`,
  `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
  `  <RegistrationInfo><Description>Dori: one automatic update of Toodo; ${xml(script)} deletes this task once it ran.</Description><URI>${AUTO_UPDATE_TASK}</URI></RegistrationInfo>`,
  `  <Principals><Principal id="Author"><UserId>@USER@</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
  `  <Settings>`,
  `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
  `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
  `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
  `    <AllowHardTerminate>true</AllowHardTerminate>`,
  `    <AllowStartOnDemand>true</AllowStartOnDemand>`,
  `    <Enabled>true</Enabled>`,
  `    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>`,
  `    <Priority>7</Priority>`,
  `  </Settings>`,
  `  <Actions Context="Author">`,
  `    <Exec>`,
  `      <Command>conhost.exe</Command>`,
  `      <Arguments>--headless powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${xml(script)}"</Arguments>`,
  `      <WorkingDirectory>${xml(cwd)}</WorkingDirectory>`,
  `    </Exec>`,
  `  </Actions>`,
  `</Task>`,
  ``,
].join("\r\n");

/**
 * The Windows task: registered for the signed-in user from a file in the state dir (schtasks rather than the
 * ScheduledTasks cmdlets, which go through CIM) and started at once. It is not \toodo\toodo-server-<user>, whose processes
 * `toodo init` ends, and runs dori's bun (outside the release it replaces) in the state dir, so the update outlives the
 * supervisor it replaces; a new start replaces a task left behind.
 */
const taskLauncher = (d: AutoUpdateDeps): Launcher => {
  const log = join(d.stateDir, AUTO_UPDATE_LOG);
  return {
    running: async () => {
      const r = await d.run(["schtasks.exe", "/Query", "/TN", AUTO_UPDATE_TASK, "/FO", "CSV", "/NH"], { timeoutMs: 10_000 });
      return r.code === 0 && r.out.includes('"Running"');
    },
    start: async (argv) => {
      const script = join(d.stateDir, AUTO_UPDATE_SCRIPT);
      replaceFileAtomic(script, renderAutoUpdateScript(argv, d.env, log), 0o600);
      const file = join(d.stateDir, "auto-update-task.xml");
      writeFileSync(file, `\ufeff${renderAutoUpdateTaskXml(script, d.stateDir)}`, "utf16le");
      const register = [
        "$ErrorActionPreference = 'Stop'",
        "$Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        `$File = ${psq(file)}`,
        "[IO.File]::WriteAllText($File, [IO.File]::ReadAllText($File).Replace('@USER@', $Sid), [Text.Encoding]::Unicode)",
        `$Out = & schtasks.exe /Create /TN ${psq(AUTO_UPDATE_TASK)} /XML $File /F 2>&1`,
        "$Code = $LASTEXITCODE",
        "Remove-Item -LiteralPath $File -Force",
        "if ($Code -ne 0) { Write-Output ('schtasks /Create exited with ' + $Code + ': ' + ($Out -join ' ')); exit $Code }",
        `$Out = & schtasks.exe /Run /TN ${psq(AUTO_UPDATE_TASK)} 2>&1`,
        "if ($LASTEXITCODE -ne 0) { Write-Output ('schtasks /Run exited with ' + $LASTEXITCODE + ': ' + ($Out -join ' ')); exit $LASTEXITCODE }",
        "exit 0",
      ].join("\n");
      return d.run(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
        Buffer.from(register, "utf16le").toString("base64")], { timeoutMs: 60_000 });
    },
    starter: "schtasks",
    name: `task ${AUTO_UPDATE_TASK}`,
    log,
  };
};

const STOP_LINE = /^(UPDATE_FAILED|UPDATE_STASH_CONFLICT|UPDATE_NOT_FAST_FORWARD)\b/;

/** Where a failed run's log is and what to run by hand, as the lead gets them. */
type Hints = { readonly log: string; readonly hand: string };

/** What a run came after, as the lead's lines name it. */
const afterOf = (merges: readonly string[], trigger: UpdateTrigger): string =>
  trigger === "manual"
    ? `a manual start from the app${merges.length ? ` covering ${merges.join(", ")}` : ""}`
    : merges.length ? merges.join(", ") : "an earlier merge";

/** The line the lead gets for a finished run. */
const autoUpdateLine = (result: UpdateResult, merges: readonly string[], hints: Hints, trigger: UpdateTrigger = "auto"): string => {
  const after = afterOf(merges, trigger);
  const summary = result.lines.find((l) => l.startsWith("UPDATE_SUMMARY "));
  if (result.code === 0) {
    const head = result.lines.find((l) => l.startsWith("UPDATED ") || l.startsWith("UP_TO_DATE "));
    return oneLine(`AUTO_UPDATE_DONE after ${after}: ${[head, summary].filter(Boolean).join("; ") || "exit 0"}`, 300);
  }
  const why = result.lines.find((l) => STOP_LINE.test(l)) ?? summary ?? result.lines.at(-1) ?? "no output";
  return oneLine(`AUTO_UPDATE_FAILED exit ${result.code} after ${after}: ${why}; log: ${hints.log}; run ${hints.hand} by hand once fixed`, 300);
};

/** The merges still pending once `covered` are taken by a run. */
const rest = (state: AutoUpdateState, covered: readonly string[]): readonly string[] => (state.pending ?? []).filter((ref) => !covered.includes(ref));

/** A JSON file's value when it is there and valid, else undefined; unlike readJsonState it never moves a file. */
const peekJson = <T>(path: string, valid: (v: unknown) => v is T): T | undefined => {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return valid(value) ? value : undefined;
  } catch { return undefined; }
};

/** Masked, and cut to its last SERVER_UPDATE_LOG_LIMIT characters. */
const appLog = (text: string): string => {
  const log = redactSecrets(text);
  return log.length > SERVER_UPDATE_LOG_LIMIT ? log.slice(-SERVER_UPDATE_LOG_LIMIT) : log;
};

const readLog = (path: string): string => {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
};

/**
 * The server update as the app shows it, read from the state dir alone so a restarted supervisor serves the same: a
 * run waiting for its result is running (with its log so far), a result not yet reported is its run's end, and
 * otherwise the last finished run (last-update.json), or idle when none ever ended.
 */
export const readServerUpdateStatus = (stateDir: string): ServerUpdateStatus => {
  const running = readAutoUpdateState(stateDir).running;
  const result = peekJson(join(stateDir, AUTO_UPDATE_RESULT), isResult);
  if (running && !result) {
    return {
      supported: true, state: "running", trigger: running.trigger ?? "auto", startedAt: running.at, endedAt: null, exitCode: null,
      log: appLog(readLog(join(stateDir, AUTO_UPDATE_LOG))),
    };
  }
  const ended: LastUpdate | undefined = result
    ? { ...result, startedAt: running?.at ?? null, trigger: running?.trigger ?? "auto" }
    : peekJson(join(stateDir, AUTO_UPDATE_LAST), isLast);
  if (!ended) return { supported: true, state: "idle", trigger: null, startedAt: null, endedAt: null, exitCode: null, log: "" };
  return {
    supported: true, state: ended.code === 0 ? "succeeded" : "failed", trigger: ended.trigger, startedAt: ended.startedAt,
    endedAt: ended.at, exitCode: ended.code, log: appLog(ended.lines.join("\n")),
  };
};

/** The supervisor's side of the automatic update; one per supervisor process. */
export class AutoUpdate {
  private readonly launcher: Launcher;
  private readonly hints: Hints;
  private lastCheck = -Infinity;
  /** Whether this process holds autopilot launches for the update, so it lifts only a hold it placed. */
  private held = false;
  /** The lanes the last AUTO_UPDATE_WAITING line named, so a wait is logged once and again only when they change. */
  private waitingOn: string | undefined;
  /** The sweep's pass and a manual start run one at a time, so the two never start two runs. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: AutoUpdateDeps) {
    this.launcher = d.platform === "darwin" ? launchdLauncher(d) : d.platform === "win32" ? taskLauncher(d) : systemdLauncher(d);
    this.hints = { log: this.launcher.log, hand: d.release ? "toodo update" : "dori update --dev" };
  }

  private get statePath(): string { return join(this.d.stateDir, AUTO_UPDATE_STATE); }
  private get resultPath(): string { return join(this.d.stateDir, AUTO_UPDATE_RESULT); }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Rewrites the state from a fresh read: a merge noted while this tick awaited is kept. */
  private save(mutate: (state: AutoUpdateState) => AutoUpdateState): AutoUpdateState {
    const next = mutate(readAutoUpdateState(this.d.stateDir));
    writeJson(this.statePath, next);
    return next;
  }

  /** Lifts the hold on autopilot launches. */
  private lift(): void {
    this.held = false;
    this.d.releaseHold();
  }

  /** Keeps a finished run for the app until the next one ends. */
  private keep(last: LastUpdate): void {
    writeJson(join(this.d.stateDir, AUTO_UPDATE_LAST), last);
  }

  /** Starts the update (`--dev` after the command when `dev`) through the launcher, its log emptied first. */
  private launch(dev: boolean): Promise<Ran> {
    writeFileSync(join(this.d.stateDir, AUTO_UPDATE_LOG), "", { mode: 0o600 });
    return this.launcher.start([...this.d.command, ...(dev ? ["--dev"] : []), "--result", this.resultPath]);
  }

  /** Reports a result the unit left, if any, and forgets its run. Returns the state as it now stands. */
  private async report(state: AutoUpdateState, emit: AutoUpdateEmit): Promise<AutoUpdateState> {
    // A corrupt result is moved aside; a run waiting on it then ends as AUTO_UPDATE_FAILED without a result.
    const result = readJsonState(this.resultPath, "AUTO_UPDATE_RESULT", isResult, "no update result");
    if (!result) return state;
    const trigger = state.running?.trigger ?? "auto";
    // Journaled before the files change: a crash in between re-emits the same id, which the journal dedupes.
    await emit(autoUpdateLine(result, state.running?.merges ?? [], this.hints, trigger), `auto-update:${result.at}`);
    this.keep({ ...result, startedAt: state.running?.at ?? null, trigger });
    const next = this.save(idle);
    rmSync(this.resultPath, { force: true });
    this.lift();
    return next;
  }

  /** A release install records the newest version of its channel when it is newer and no update was tried for it. */
  private async checkRelease(state: AutoUpdateState): Promise<AutoUpdateState> {
    const release = this.d.release;
    if (!release || this.d.now() - this.lastCheck < RELEASE_CHECK_MS) return state;
    this.lastCheck = this.d.now();
    const installed = await release.installed();
    if (installed === undefined) {
      this.d.log("AUTO_UPDATE_CHECK_FAILED the release's toodo --version printed no version");
      return state;
    }
    const check = await release.check(installed);
    if (check.error !== null) this.d.log(`AUTO_UPDATE_CHECK_FAILED ${check.error}`);
    if (!check.newer || check.latest === null || check.latest === state.tried) return state;
    const ref = releaseRef(check.latest);
    if (state.pending?.includes(ref)) return state;
    this.d.log(`AUTO_UPDATE_NEWER ${PACKAGE} ${installed} -> ${check.latest} (${check.channel})`);
    return this.save((s) => ({ ...idle(s), pending: [...rest(s, [ref]), ref] }));
  }

  tick(lead: AutoUpdateEmit): Promise<void> {
    return this.exclusive(() => this.pass(lead));
  }

  private async pass(lead: AutoUpdateEmit): Promise<void> {
    const d = this.d;
    const emit: AutoUpdateEmit = async (line, id, meta) => {
      await lead(line, id, meta);
      if (line.startsWith("AUTO_UPDATE_FAILED")) d.alert?.(line);
    };
    let state = await this.report(readAutoUpdateState(d.stateDir), emit);
    if (state.running) {
      if (await this.launcher.running()) return;
      // The unit may have written its result and exited since the first read.
      state = await this.report(state, emit);
      if (state.running) {
        const { at, merges, trigger = "auto" } = state.running;
        await emit(`AUTO_UPDATE_FAILED after ${afterOf(merges, trigger)}: ${this.launcher.name} ended without a result; log: ${this.hints.log}; run ${this.hints.hand} by hand`, `auto-update-lost:${at}`);
        this.keep({ at: d.now(), code: -1, lines: ["ended without a result"], startedAt: at, trigger });
        state = this.save(idle);
        this.lift();
      }
    }
    state = await this.checkRelease(state);
    const merges = state.pending ?? [];
    if (!merges.length) {
      this.waitingOn = undefined;
      if (this.held) this.lift();
      return;
    }
    // A release run installs the newest version it covers; it tracks the dev channel when that version is a prerelease.
    const target = merges.map(releaseVersionOf).filter((v): v is string => v !== undefined).at(-1);
    const tried = target === undefined ? {} : { tried: target };
    // A unit already running (started just before a crash that lost its record) covers these merges.
    if (await this.launcher.running()) {
      this.save((s) => ({ ...idle(s), pending: rest(s, merges), running: { at: d.now(), merges, trigger: "auto" }, ...tried }));
      return;
    }
    if (target !== undefined && state.lastRelease !== undefined && d.now() - state.lastRelease < RELEASE_UPDATE_INTERVAL_MS) return;
    const busy = await d.running();
    if (busy.length) {
      // Renewed every pass: a supervisor that dies here lets the hold lapse by itself.
      d.hold(d.now() + AUTO_UPDATE_HOLD_MS);
      this.held = true;
      const keys = busy.join(",");
      if (keys !== this.waitingOn) d.log(`AUTO_UPDATE_WAITING lanes running: ${keys}`);
      this.waitingOn = keys;
      return;
    }
    this.waitingOn = undefined;
    const at = d.now();
    const started = await this.launch(target !== undefined && channelOf(target) === "dev");
    if (started.code !== 0) {
      const why = `${this.launcher.starter} exit ${started.code}: ${started.err || started.out}`;
      await emit(oneLine(`AUTO_UPDATE_FAILED after ${merges.join(", ")}: ${why}; run ${this.hints.hand} by hand`, 300), `auto-update-start:${at}`);
      this.keep({ at: d.now(), code: started.code, lines: [why], startedAt: at, trigger: "auto" });
      this.save((s) => ({ ...idle(s), pending: rest(s, merges), ...tried }));
      this.lift();
      return;
    }
    this.save((s) => ({ ...idle(s), pending: rest(s, merges), running: { at, merges, trigger: "auto" }, ...tried, ...(target === undefined ? {} : { lastRelease: at }) }));
    d.log(`AUTO_UPDATE_STARTED unit=${AUTO_UPDATE_UNIT} after ${merges.join(", ")}`);
  }

  /**
   * The owner's update from the app: the same run as the sweep's, started now (no wait for a merge, a newer release or
   * RELEASE_UPDATE_INTERVAL_MS), or `running` without a second start while one runs. A release tracks the dev channel
   * when the installed version is a prerelease (as `toodo update` does). It covers what is pending, so the sweep does
   * not start another run right after it. A launcher that cannot start it ends the run at once as failed.
   */
  startManual(): Promise<"started" | "running"> {
    return this.exclusive(async () => {
      const d = this.d;
      if (readAutoUpdateState(d.stateDir).running || await this.launcher.running()) return "running";
      const installed = d.release ? await d.release.installed() : undefined;
      const at = d.now();
      const started = await this.launch(installed !== undefined && channelOf(installed) === "dev");
      if (started.code !== 0) {
        const why = oneLine(`${this.launcher.starter} exit ${started.code}: ${started.err || started.out}`, 300);
        this.keep({ at: d.now(), code: started.code, lines: [why], startedAt: at, trigger: "manual" });
        d.log(`AUTO_UPDATE_START_FAILED manual ${why}`);
        return "started";
      }
      this.save((s) => {
        const merges = s.pending ?? [];
        const target = merges.map(releaseVersionOf).filter((v): v is string => v !== undefined).at(-1);
        return {
          ...idle(s), pending: [], running: { at, merges, trigger: "manual" },
          ...(target === undefined ? {} : { tried: target }), ...(d.release ? { lastRelease: at } : {}),
        };
      });
      d.log(`AUTO_UPDATE_STARTED unit=${AUTO_UPDATE_UNIT} manual`);
      return "started";
    });
  }
}
