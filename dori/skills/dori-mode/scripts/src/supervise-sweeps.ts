import { readRunnerRows } from "./runner/hub.ts";
import { RunnerGuardBoard } from "./runner/guard.ts";
import { machineRunner } from "./lane-ops.ts";
import { LOCAL_RUNNER } from "./runner/serve.ts";
import { join } from "node:path";
import { deadPaneTick, newDeadPaneState } from "./dead-panes.ts";
import { type Emit, postLateResults, watchTick, type FlowDeps } from "./done-flow.ts";
import { newPendingCleanup } from "./closed-cleanup.ts";
import { resumeAnsweredGoals } from "./decision-resume.ts";
import { freshnessTick, sweepActLine } from "./freshness.ts";
import { recoverLanes, type RecoveryEnqueue } from "./recover.ts";
import { sweepContinuations } from "./lane-continue.ts";
import { sweepManualLanes } from "./lane-end.ts";
import { sweepSessionRecords } from "./session-record.ts";
import { memorySizeTrigger, memorySweep } from "./memory-check.ts";
import { receiptSweep } from "./memory-receipts.ts";
import { alertReasons, type GuardState, guardTick, type HostSample, memIsLow } from "./host-guard.ts";
import { type AiAccountDeps, aiAccountSweep } from "./ai-account-alerts.ts";
import { AutoUpdate, releaseUpdates } from "./auto-update.ts";
import { releaseInstallOf } from "./update.ts";
import { type GuardMachine, listGuardMachines, loadMachineGuardState, machineGuardTick, saveMachineGuardState } from "./remote-guard.ts";
import { doriBun } from "./run.ts";
import { canLaunch, clearLaunchHold, launchHeld } from "./routing.ts";
import { machineVerdict, summaryOf } from "./placement.ts";
import { SuperviseError } from "./supervise.ts";
import { type OpenPull } from "./github-events.ts";
import { driftTick, pullOwners } from "./drift.ts";
import { newSweepCache, passthroughView, type SweepView, sweepRound } from "./sweep-view.ts";
import { type LaneReportStore } from "./lane-report-store.ts";
import { criticalTick, guardAlertDetail, laneMemoryOf, MACHINE_GUARD_STATE_FILE, type PressureIo, pressureIo, warnMachineLanes } from "./supervise-guard.ts";
import { errLine } from "./line-text.ts";
import { leadCommandLine, scanLeadCommands } from "./lead-commands.ts";
import { sessionDirFor } from "./session-id.ts";

/** The dori checkout this supervisor runs from (the package dir of `dori update`). */
export const PACKAGE_DIR = join(import.meta.dir, "..");

/** A named sweep. It may hand lines over itself through `emit` (as they happen) and/or return them. */
export type Sweep = readonly [name: string, step: (emit: Emit) => Promise<readonly string[]>];

/** The same warning line is enqueued at most once per hour; the console still logs every failure. */
export const WARN_REPEAT_MS = 60 * 60_000;

/**
 * How often the watcher also walks every closed lane in the archive (their kept-worktree cleanup). A lane whose close
 * queued cleanup is swept on every pass in between (closed-cleanup.ts PendingCleanup).
 */
const ARCHIVE_SWEEP_MS = 10 * 60_000;

/**
 * The supervisor's sweeps over one long-lived state (guard transitions, dead-pane memory, pane read cache). The first
 * sweep takes the round's pane snapshot; every later sweep of the round observes panes through it.
 */
export const supervisorSweeps = (
  deps: FlowDeps, home: string, enqueueRecovery?: RecoveryEnqueue,
  laneReports: () => LaneReportStore | undefined = () => undefined,
  io: PressureIo = pressureIo(deps),
  runnerGuard: () => RunnerGuardBoard | undefined = () => undefined,
  openPulls: () => readonly OpenPull[] = () => [],
  ownerAlert: (text: string) => void = () => undefined,
  onAutoUpdate: (autoUpdate: AutoUpdate) => void = () => undefined,
  announce: AiAccountDeps["announce"] = () => undefined,
): readonly Sweep[] => {
  const guard: GuardState = { alerting: false };
  const critical = new Map<string, boolean>();
  const machineCritical = new Map<string, boolean>();
  const warnedAt = new Map<string, number>();
  const machineGuardPath = join(deps.config.stateDir, MACHINE_GUARD_STATE_FILE);
  const machineGuard = loadMachineGuardState(machineGuardPath);
  const seen = new Set<string>();
  const dead = newDeadPaneState();
  const cache = newSweepCache();
  let view: SweepView = passthroughView(deps.ops);
  let lastArchive = -Infinity;
  const pendingCleanup = newPendingCleanup();
  const aiAccounts = aiAccountSweep(deps, { announce, admitted: (machine) => admitted(machine) });
  // The lead's calls before this supervisor started are never warned; each call is warned (and logged) once.
  const leadCommandsSince = deps.clock.now();
  const leadCommandsWarned = new Set<string>();
  // The watch, dead-panes and freshness sweeps read a machine only through an admitted runner connection. A runner
  // without one (right after a restart, before its hello, or gone) is one RUNNER_UNAVAILABLE line per outage, by
  // runner label (the machine it serves as value), instead of one warning per lane and sweep every round.
  const admitted = (machine?: string): Promise<boolean> => deps.ops.connected(machine);
  const unavailable = new Map<string, string | undefined>();
  // A Toodo release (dori-src/ beside bin/toodo, no checkout) follows its npm channel instead of dori's merges.
  const release = releaseInstallOf(join(PACKAGE_DIR, "..", "..", "..", ".."), process.env);
  const autoUpdate = new AutoUpdate({
    stateDir: deps.config.stateDir, run: deps.run, now: deps.clock.now, env: process.env, log: (line) => { console.error(line); },
    platform: process.platform,
    command: [doriBun(), join(PACKAGE_DIR, "src", "cli.ts"), "update", ...(release ? [] : ["--dev"])],
    ...(release ? { release: releaseUpdates(deps.run, release.bundle) } : {}),
    alert: (line) => { ownerAlert(`Toodo 자동 업데이트가 끝까지 되지 않았습니다. ${line}`); },
  });
  // The app's server update starts this same run (AutoUpdate.startManual), one at a time with the sweep's.
  onAutoUpdate(autoUpdate);
  return [
    ["snapshot", async (emit) => {
      view = passthroughView(deps.ops);
      // A bad deadline warns every round and the sweeps read per lane.
      if (!Number.isFinite(deps.tunables.sweepMachineDeadlineMs) || deps.tunables.sweepMachineDeadlineMs <= 0) throw new SuperviseError("sweepMachineDeadlineMs must be positive");
      const open = await deps.registry.open();
      const machines = new Map<string, string | undefined>([
        [machineRunner(undefined), undefined], ...open.flatMap((l) => l.machine ? [[machineRunner(l.machine), l.machine] as const] : []), ...unavailable,
      ]);
      for (const [label, machine] of machines) {
        if (await admitted(machine)) unavailable.delete(label);
        else if (!unavailable.has(label)) {
          unavailable.set(label, machine);
          await emit(`RUNNER_UNAVAILABLE runner=${label} no admitted connection: watch, dead-panes and freshness skip its lanes until it says hello`);
        }
      }
      view = await sweepRound(deps.ops, cache, open, { now: deps.clock.now, deadlineMs: deps.tunables.sweepMachineDeadlineMs });
      return [];
    }],
    ["watch", async (emit) => {
      // The archive's lanes are local: their pass waits for the local runner, so it runs right after its hello.
      const archived = deps.clock.now() - lastArchive >= ARCHIVE_SWEEP_MS && await admitted(undefined);
      await watchTick(deps, emit, archived, admitted, pendingCleanup);
      if (archived) {
        await postLateResults(deps, emit);
        lastArchive = deps.clock.now();
      }
      return [];
    }],
    // This host's numbers are the local runner's guard sample (it samples and kills on its host); without a fresh one
    // the sweep says nothing, and the liveness monitor reports the runner.
    ["guard", async (emit) => {
      const board = runnerGuard();
      const fromRunner = board?.sampleFor(LOCAL_RUNNER);
      if (!board || !fromRunner) return [];
      const s = fromRunner.sample;
      const sample: HostSample = {
        load1: s.load1, memFreePct: s.memFreePct, diskFreeGb: s.diskFreeGb, swapFreeGb: s.swapFreeGb, swapTotalGb: s.swapTotalGb, panes: fromRunner.panes ?? -1,
      };
      const memory = fromRunner.lanes ? laneMemoryOf(fromRunner.lanes) : undefined;
      const memJustLow = memIsLow(sample, deps.config.guard, guard.memLow) && !guard.memLow;
      const detail = (memJustLow || (!guard.alerting && alertReasons(sample, deps.config.guard).length)) ? await guardAlertDetail(deps, sample, memory, warnedAt, deps.clock.now) : undefined;
      for (const line of guardTick(sample, deps.config.guard, guard, detail)) await emit(line);
      const criticalLine = await criticalTick(deps, { kind: "local" }, s, await deps.registry.open(), critical, board.takeKills(LOCAL_RUNNER), io, memory);
      if (criticalLine) await emit(criticalLine);
      // Work queued on a HOLD from `dori can-launch` resumes on this, whichever host threshold kept it held. An
      // unreadable pane count (-1) proves no room.
      if (sample.panes >= 0 && launchHeld(deps.config.stateDir) && canLaunch(sample, deps.config.guard).ok) {
        await emit(`LAUNCH_READY the host has room again (load ${sample.load1.toFixed(0)}, memory free ${sample.memFreePct}%, disk free ${sample.diskFreeGb.toFixed(0)} GB, panes ${sample.panes}); start the held work after dori can-launch`);
        clearLaunchHold(deps.config.stateDir);
      }
      return [];
    }],
    ["dead-panes", async () => deadPaneTick(deps.ops, deps.config, seen, new Date(deps.clock.now()).toISOString().slice(0, 13), dead, await deps.registry.open(), view, deps.clock.now, admitted)],
    // Recovery notices are journaled with stable ids before recover saves the flags that suppress them.
    ["recover", async () => recoverLanes(deps, undefined, enqueueRecovery, view)],
    ["manual-ended", async () => sweepManualLanes(deps)],
    ["lane-continue", async () => sweepContinuations(deps)],
    ["session-record", async (emit) => sweepSessionRecords(deps, emit)],
    // A lane that parked its goal on its own blocking ask gets it resumed once the answer reached it and its turn ended.
    ["decision-resume", async () => resumeAnsweredGoals(deps, view, admitted)],
    ["freshness", async () => (await freshnessTick(deps, view, laneReports(), admitted)).map(sweepActLine)],
    // Urgent LANE_DRIFT for a working lane failing CI head after head; reads the last GitHub snapshot only.
    ["drift", async (emit) => {
      await driftTick({
        stateDir: deps.config.stateDir, drift: deps.config.drift, openLanes: () => deps.registry.open(), owners: pullOwners(deps.ops),
      }, openPulls(), emit);
      return [];
    }],
    // The size trigger runs every round in its own unit, so a failing daily check never costs its urgent line.
    ["memory-size", async () => memorySizeTrigger(deps, home)],
    ["memory", async () => memorySweep(deps, home)],
    // Hourly: old omo agreement-event receipts move out of every agent repo's system/ into reference/, committed.
    ["memory-receipts", async () => receiptSweep(deps, home)],
    // `dori update --dev` after a merge of dori's own repo into dev (a release: `dori update` once npm has a newer version
    // of its channel), in its own unit on the next pass, whatever lanes are open.
    ["auto-update", async (emit) => {
      await autoUpdate.tick(emit);
      return [];
    }],
    // Urgent LEAD_HOST_COMMAND when the lead itself ran a command that is not short and easily undone (rm -r, kill, stopping
    // a unit, a merge, ...) instead of handing it to a lane. Lanes run elsewhere, so their sessions are never read.
    ["lead-commands", async (emit) => {
      for (const hit of scanLeadCommands(sessionDirFor(deps.tunables.sessionsDir, deps.config.leadCwd), leadCommandsSince)) {
        if (leadCommandsWarned.has(hit.id)) continue;
        const line = leadCommandLine(hit);
        console.log(line);
        await emit(line, `lead-host-command:${hit.id}`);
        leadCommandsWarned.add(hit.id);
      }
      return [];
    }],
    // Each machine's AI accounts: the owner hears once of one that must sign in again or soon will, and the lanes a
    // refused sign-in stopped go on once one works.
    ["ai-accounts", aiAccounts],
    // Each worker machine with an enrolled runner is judged from its runner's guard sample; nothing is sampled over ssh.
    ["machine-guard", async (emit) => {
      const now = deps.clock.now();
      // Only machines with an enrolled runner are guarded (a machine without one is not); each is judged from its runner's
      // fresh sample, and one whose runner is quiet is skipped this round (the liveness monitor reports it). An enrolled
      // label missing from the machine list is its own ssh target. The runner kills by itself, so a machine's critical
      // stage reports the kills it sent.
      const board = runnerGuard();
      if (!board) return [];
      const listedByLabel = new Map(listGuardMachines(deps.config.guardMachines, deps.config.stateDir).map((m) => [m.label, m] as const));
      const enrolled = [...new Set(readRunnerRows(deps.config.stateDir).map((row) => row.label))].filter((label) => label !== LOCAL_RUNNER);
      const results = enrolled.flatMap((label) => {
        const fromRunner = board.sampleFor(label);
        return fromRunner ? [{ machine: listedByLabel.get(label) ?? { label, target: label }, result: fromRunner, sample: fromRunner.sample, fromRunner }] : [];
      });
      if (!results.length) return [];
      const open = await deps.registry.open();
      // Lane memory is read from this host's /proc, so a machine's ALERT names the lanes running there instead.
      // A machine newly in ALERT for low memory warns its lanes first, so its ALERT line can say so.
      const warned = new Map<string, string>();
      await Promise.all(results.map(async ({ machine, sample }) => {
        if (machineGuard.get(machine.label)?.alerting) return;
        const note = await warnMachineLanes(deps.ops, machine, sample, open, deps.config.guard.memFreeMinPct).catch((e) => `warning failed: ${errLine(e, 160)}`);
        if (note) warned.set(machine.label, note);
      }));
      const lanesOn = (m: GuardMachine): string | undefined => {
        const keys = open.filter((l) => l.machine === m.label).map((l) => l.key);
        return [keys.length ? `lanes on this machine: ${keys.join(", ")}` : "", warned.get(m.label) ?? ""].filter(Boolean).join("; ") || undefined;
      };
      const lines = machineGuardTick(results, deps.config.guard, machineGuard, lanesOn, now);
      try {
        for (const line of lines) await emit(line);
        // A machine held by `dori can-launch --machine` or a queued launch resumes the same way, from this round's pane list.
        for (const { machine: { label }, result, sample, fromRunner } of results) {
          if (!launchHeld(deps.config.stateDir, label)) continue;
          const panes = fromRunner.panes ?? await view.panes(label).then((p) => p.length, () => -1);
          if (!machineVerdict(result, panes, deps.config.guard, label).ok) continue;
          await emit(`LAUNCH_READY machine=${label} the machine has room again (${summaryOf(sample.memFreePct, sample.diskFreeGb, panes)}); start the held work after dori can-launch --machine ${label}`);
          clearLaunchHold(deps.config.stateDir, label);
        }
        const criticalLines = await Promise.all(results.map(({ machine, sample, fromRunner }) =>
          criticalTick(deps, { kind: "machine", machine }, sample, open, machineCritical, board.takeKills(machine.label), io, fromRunner.lanes ? laneMemoryOf(fromRunner.lanes) : [])));
        for (const line of criticalLines) if (line) await emit(line);
      } finally {
        saveMachineGuardState(machineGuardPath, machineGuard);
      }
      return [];
    }],
  ];
};

/**
 * Runs each sweep on its own. Lines are enqueued as each sweep produces them, so a later failure cannot drop them,
 * and a sweep that throws costs only its own remaining lines: it becomes one digest warning (LANE_WATCH_WARN for the
 * watcher, SWEEP_WARN <name> otherwise) and the next sweep still runs. Nothing here ends the supervisor.
 */
export const runSweeps = async (sweeps: readonly Sweep[], emit: Emit, now: () => number, recent: Map<string, number>, log: (line: string) => void): Promise<void> => {
  const put: Emit = async (line, id, meta) => {
    if (/^\S*_WARN\b/.test(line)) {
      for (const [seen, at] of recent) if (now() - at >= WARN_REPEAT_MS) recent.delete(seen);
      const last = recent.get(line);
      if (last !== undefined && now() - last < WARN_REPEAT_MS) return;
      recent.set(line, now());
    }
    await emit(line, id, meta);
  };
  for (const [name, step] of sweeps) {
    try {
      for (const line of await step(put)) await put(line);
    } catch (e) {
      const message = errLine(e);
      log(`SWEEP_ERROR ${name} ${message}`);
      try { await put(name === "watch" ? `LANE_WATCH_WARN ${message}` : `SWEEP_WARN ${name} ${message}`); }
      catch (w) { log(`SWEEP_WARN_LOST ${name} ${w instanceof Error ? w.message : String(w)}`); }
    }
  }
};
