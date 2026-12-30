import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { autopilotPausePath, readPause } from "./autopilot-cli.ts";
import type { DoriConfig, LeadModel } from "./config.ts";
import { type DataUsage, readDataUsage } from "./data-usage.ts";
import { displayTime } from "./display-time.ts";
import { eventClass, eventKind, type EventClass, type EventPolicy } from "./event-policy.ts";
import { readSourceStatus, SourceSpecs, type SourceView, sourceViews } from "./event-sources.ts";
import { type ScheduleRow, scheduleRow, type ScheduleSpec } from "./schedule.ts";
import { githubSummary } from "./github-events.ts";
import { gatewayView, readGatewayStatus, type GatewayView } from "./gateway-status.ts";
import { type LaneReport, latestLaneReports } from "./lane-report-store.ts";
import { readMachineNames } from "./machine-names.ts";
import type { ModelStop } from "./runner/model-stop.ts";
import { pendingLeadRestart, type LeadRestartRequest } from "./lead-restart.ts";
import { WAKE_SOURCES, wakeSource, type WakeSource } from "./lead-wakes.ts";
import { paneRow } from "./panes.ts";
import { HC_CORE_UNIT } from "./runtime/hc.ts";
import { hostServices, supervisorUnit } from "./host-runtimes.ts";
import type { RecoveryLane } from "./recover.ts";
import { closesAt } from "./done-flow.ts";
import { awaitsOwner, type Lane, type LaneStatus, type Registry, shownTask, statusOf } from "./registry.ts";
import { Repos } from "./repos.ts";
import type { Clock, Runner } from "./run.ts";
import { procTable, resolvePaneSession, sessionDirOf } from "./session-id.ts";
import { readStoreView, readWakes } from "./store.ts";
import { readRunnerRows, RUNNER_OFFLINE_MS, RUNNER_STALE_MS, type RunnerMachine, type RunnerRow } from "./runner/hub.ts";
import { LOCAL_RUNNER } from "./runner/serve.ts";
import { probe as probeRunner, type Verdict } from "./runner/health.ts";
import { unsandboxedReason } from "./runner-sandbox.ts";
import { openOperations } from "./operations.ts";
import { openOwnerDecisions } from "./owner-decisions.ts";
import type { Tunables } from "./tunables.ts";
import { oneLine } from "./line-text.ts";
import { readWaitRows } from "./waits.ts";

export const LEGACY_PRESENCE = "dori-presence.service";

export type UnitState = { readonly name: string; readonly enabled: string; readonly active: string };

/** Read-only: is-enabled / is-active never change a unit. */
export const unitState = async (run: Runner, name: string): Promise<UnitState> => {
  const [enabled, active] = await Promise.all([
    run(["systemctl", "--user", "is-enabled", name], { timeoutMs: 5_000 }),
    run(["systemctl", "--user", "is-active", name], { timeoutMs: 5_000 }),
  ]);
  return { name, enabled: enabled.out.split("\n")[0] || "unknown", active: active.out.split("\n")[0] || "unknown" };
};

export type LeadState = {
  readonly pane: string;
  readonly state: "warm" | "cold" | "missing" | "unknown";
  readonly idleMin?: number;
  readonly tokens?: number;
  readonly note?: string;
};

export type Status = {
  readonly at: string;
  /** The config's displayTimeZone: every time in the text is shown in it; absent (an older status) reads as UTC. */
  readonly timeZone?: string;
  readonly services: readonly UnitState[];
  readonly lead: LeadState & {
    readonly cacheTtlMin: number; readonly capTokens: number; readonly pendingRestart?: LeadRestartRequest;
    /** The models an explicit `dori lead-restart` pinned in place of config.json's, until its lead model changes. */
    readonly modelOverride?: readonly LeadModel[];
  };
  /** Autopilot is always on; `paused` while `dori autopilot pause` is in force. Absent in an older status. */
  readonly autopilot?: { readonly paused: false } | { readonly paused: true; readonly since: string; readonly reason: string | null };
  readonly lanes: readonly StatusLane[];
  /**
   * The open lanes that are not working (paused, claimed done, closed and not yet archived, ...): the Toodo panel lists
   * them all, the text those not closed.
   */
  readonly otherLanes?: readonly (StatusLane & { readonly status: LaneStatus })[];
  /** The archived lanes that closed last, the latest first, when StatusDeps.recentClosed asked for them: the panel's. */
  readonly recentClosed?: readonly (StatusLane & { readonly closedAt: string })[];
  readonly waits: readonly { readonly key: string; readonly until: string; readonly deadline?: string; readonly note?: string; readonly machine?: string }[];
  readonly github: {
    readonly repos: readonly string[];
    readonly lastPollAt?: string;
    readonly eventsLive?: boolean;
    readonly failures: readonly { readonly repo: string; readonly at: string }[];
    /** Logins whose new issues wake the lead, and repos whose issues have a baseline. */
    readonly issueAuthors: readonly string[];
    readonly issueRepos: readonly string[];
  };
  readonly gateway: GatewayView;
  /** Owner decisions not yet closed, including answered decisions awaiting lead action. */
  readonly decisions?: readonly { readonly id: string; readonly state: string; readonly blocking: boolean; readonly lane?: string; readonly task?: number; readonly since: string }[];
  readonly events: EventStats;
  /** Every event source with its last event and error, and a sources.json that does not read. */
  readonly sources?: { readonly sources: readonly SourceView[]; readonly error?: string };
  /** Every scheduled job with its next run, its last run and how that ended. */
  readonly schedules?: readonly ScheduleRow[];
  /** Every runner in the hub's table (`runners.sqlite`), and always the local runner (offline until it first says hello). */
  readonly runners?: readonly RunnerView[];
  /** The working lanes grouped by runner (see laneGroups): every runner, even one with no lanes, local first. */
  readonly laneGroups?: readonly LaneGroup[];
  /** The Toodo root's disk use as `dori doctor` last measured it (data-usage.json); null when never measured, absent in an older status. */
  readonly dataUsage?: DataUsage | null;
};

export type StatusLane = {
  /** The runner's last observation of a pending on-screen question. */
  readonly asking?: true;
  readonly key: string; readonly model?: string; readonly ageMin: number; readonly progress?: string; readonly repo?: string; readonly pr?: number;
  /** The Toodo task the lane works on (Lane.task), or a continuing lane's parent task; absent when none was named. */
  readonly task?: number;
  /** The runner the lane runs on (its owning runner, else its machine, else "local"); absent in an older status reads as "local". */
  readonly machine?: string;
  /** recoveryPending: "exhausted" after every recovery attempt failed (LANE_RECOVERY_EXHAUSTED), else "pending". */
  readonly recovery?: "pending" | "exhausted";
  /** The lane's latest `dori report` row (highest seq), routed or not. */
  readonly report?: LaneReport;
  /** What the owner sees as the lane's state (registry `publicStatus`): the status panel shows it, never the lane's words. */
  readonly publicStatus?: Lane["publicStatus"];
  /** The owner started the lane from the web app (Lane.webManual); absent on every other lane. */
  readonly webManual?: true;
  /** The Toodo workspace the owner works in without a task (Lane.workspace); absent on every other lane. */
  readonly workspace?: number;
  /** The owner took the lane over in its web terminal (Lane.ownerTakeover): no automatic input reaches it. Absent otherwise. */
  readonly takeover?: true;
  /** The lane is paused, but its running turn has not stopped (Lane.stillWorking). Absent otherwise. */
  readonly stillWorking?: true;
  /** Why a failed model call stopped the lane (Lane.modelStop): it is open but does not work. Absent otherwise. */
  readonly modelStop?: ModelStop["cause"];
  /**
   * When (epoch ms) the lane closes, whose work is done and which waits for its owner's next message. Absent otherwise.
   */
  readonly closesAt?: number;
  /** The omo session id the lane's runner saw its agent run (Lane.omoSession); absent until the runner reported one. */
  readonly omoSession?: string;
};

/** One runner's working lanes as `dori status` groups them. `state` is absent for a machine no runner row names. */
export type LaneGroup = {
  readonly machine: string;
  /** The name the owner gave the machine; absent when it has none. */
  readonly name?: string;
  readonly state?: RunnerView["state"];
  /** Not offline, lost or revoked (the same reading as a wait's "@machine offline" mark). */
  readonly online: boolean;
  /** Lane keys, in the order of Status.lanes. */
  readonly lanes: readonly string[];
};

const OFFLINE_STATES: ReadonlySet<RunnerView["state"]> = new Set(["offline", "lost", "revoked"]);
const laneMachine = (lane: { readonly machine?: string }): string => lane.machine ?? LOCAL_RUNNER;

/**
 * The lanes grouped by the runner they run on: one group per runner in `runners` (in that order, so local first), lanes
 * or not, then one per other machine a lane names. Without runners (an older status) only the lanes' machines appear.
 */
export const laneGroups = (runners: readonly RunnerView[] | undefined, lanes: Status["lanes"]): LaneGroup[] => {
  const labels = (runners ?? []).map((r) => r.label);
  for (const lane of lanes) if (!labels.includes(laneMachine(lane))) labels.push(laneMachine(lane));
  return labels.map((machine) => {
    const runner = runners?.find((r) => r.label === machine);
    const state = runner?.state;
    return {
      machine, ...(runner?.name ? { name: runner.name } : {}), ...(state ? { state } : {}), online: state !== undefined && !OFFLINE_STATES.has(state),
      lanes: lanes.filter((lane) => laneMachine(lane) === machine).map((lane) => lane.key),
    };
  });
};

/** One runner as `dori status` shows it. Fields the hub does not track yet are absent. */
export type RunnerView = {
  readonly label: string;
  /** The name the owner gave the machine (machine-names.ts); absent when it has none. */
  readonly name?: string;
  readonly state: "connected" | "stale" | "offline" | "lost" | "revoked";
  readonly proto?: number;
  readonly version?: string;
  readonly gen: number;
  /** Seconds since the last heartbeat the supervisor recorded. */
  readonly heartbeatAgeSec?: number;
  readonly outbox?: { readonly unacked: number; readonly oldestAgeSec: number };
  /** Commands issued and not yet acknowledged (cmdSeq - cmdAck). */
  readonly cmds: number;
  readonly restarts1h?: number;
  /** Open registry lanes on the runner's machine (see runnerLaneCount). */
  readonly lanes?: number;
  /** The machine's readings from the runner's last guard sample (CPU load, free memory, disk, swap), and how old they are. */
  readonly machine?: Omit<RunnerMachine, "at"> & { readonly sampledAt: string; readonly ageSec: number };
  /** Why its lanes run without a sandbox (runner-sandbox.ts: a Windows runner, or allowUnsandboxed); absent: sandboxed. */
  readonly unsandboxed?: string;
  /**
   * The local runner only: its process as the supervisor's child, from the health file it writes
   * (`<runnerDir>/health`, the same reading as `dori runner probe`).
   */
  readonly child?: { readonly verdict: Verdict; readonly pid?: number; readonly healthAgeSec?: number };
};

/** The local runner child's state from its health file in `runnerDir`. */
const localChildState = (runnerDir: string, now: number): NonNullable<RunnerView["child"]> => {
  const p = probeRunner({ runnerDir, now: () => now });
  return {
    verdict: p.verdict,
    ...(p.pid !== undefined ? { pid: p.pid } : {}),
    ...(p.healthAgeMs !== undefined ? { healthAgeSec: Math.floor(p.healthAgeMs / 1000) } : {}),
  };
};

/**
 * Every runner row, the local runner always first: an install whose supervisor never opened the hub (or whose local
 * runner never said hello) still shows `RUNNER local offline`, and `child` adds the local child's own state.
 */
export const runnerViews = (rows: readonly RunnerRow[], now: number, opts: {
  readonly restarts?: (label: string) => number | undefined; readonly lanes?: (label: string) => number; readonly child?: RunnerView["child"];
  readonly unsandboxed?: (label: string, os: string | undefined) => string | undefined;
} = {}): RunnerView[] => {
  const local = rows.find((r) => r.label === LOCAL_RUNNER) ?? { label: LOCAL_RUNNER, eventAck: 0, maxGen: 0, cmdSeq: 0, cmdAck: 0 };
  return [local, ...rows.filter((r) => r.label !== LOCAL_RUNNER)].map((row) => {
    const why = opts.unsandboxed?.(row.label, row.machine?.os);
    const view = { ...runnerView(row, now, opts.restarts?.(row.label), opts.lanes?.(row.label)), ...(why ? { unsandboxed: why } : {}) };
    return row.label === LOCAL_RUNNER && opts.child ? { ...view, child: opts.child } : view;
  });
};

/**
 * A runner's view from its persisted row. `connected` while the last heartbeat is younger than RUNNER_STALE_MS and the
 * connection has not closed since; `stale` up to RUNNER_OFFLINE_MS; otherwise (or never heard from) `offline`. The
 * heartbeat time is the supervisor's own wall clock, written by the hub on this host.
 */
/** Restarts the liveness monitor planned for `label` in the last hour (operations rows `runner:<label>/restart/...`). */
const runnerRestarts = (ops: ReturnType<typeof openOperations>, label: string, now: number): number | undefined =>
  ops.list({ lane: `runner:${label}` }).filter((op) => op.action === "restart" && now - op.at < 60 * 60_000).length;

/**
 * The open lanes on runner `label`'s machine, read from the registry so the count follows every launch and close: the
 * lanes it owns, and the unowned lanes on its host (no machine for the local runner, else `machine` is the label).
 */
export const runnerLaneCount = (lanes: readonly Lane[], label: string): number =>
  lanes.filter((l) => !l.closedAt && (l.runner ? l.runner === label : label === LOCAL_RUNNER ? !l.machine : l.machine === label)).length;

export const runnerView = (row: RunnerRow, now: number, restarts1h?: number, lanes?: number): RunnerView => {
  const hb = row.lastHeartbeatAt;
  const age = hb === undefined ? undefined : Math.max(0, now - hb);
  const closed = hb === undefined || (row.disconnectedAt !== undefined && row.disconnectedAt >= hb);
  const state = closed || age === undefined || age >= RUNNER_OFFLINE_MS ? "offline" : age >= RUNNER_STALE_MS ? "stale" : "connected";
  return {
    label: row.label, state, gen: row.maxGen, cmds: Math.max(0, row.cmdSeq - row.cmdAck),
    ...(row.proto !== undefined ? { proto: row.proto } : {}),
    ...(row.version !== undefined ? { version: row.version } : {}),
    ...(age !== undefined ? { heartbeatAgeSec: Math.floor(age / 1000) } : {}),
    ...(row.outbox ? { outbox: { unacked: row.outbox.unacked, oldestAgeSec: Math.floor(row.outbox.oldestAgeMs / 1000) } } : {}),
    ...(lanes !== undefined ? { lanes } : {}),
    ...(restarts1h !== undefined ? { restarts1h } : {}),
    ...(row.machine ? { machine: machineView(row.machine, now) } : {}),
  };
};

const machineView = ({ at, ...rest }: RunnerMachine, now: number): NonNullable<RunnerView["machine"]> =>
  ({ ...rest, sampledAt: new Date(at).toISOString(), ageSec: Math.max(0, Math.floor((now - at) / 1000)) });

/** The scheduled jobs in sources.json with their next run; none when it does not read (dori status shows that error). */
const scheduleRows = (stateDir: string, now: number): ScheduleRow[] => {
  let specs: ScheduleSpec[] = [];
  try { specs = new SourceSpecs(stateDir).list().filter((spec): spec is ScheduleSpec => spec.type === "schedule"); } catch { return []; }
  const status = readSourceStatus(stateDir)?.sources ?? {};
  return specs.map((spec) => scheduleRow(spec, status[spec.name], now));
};

/** Per event kind over the last `hours`: events journaled, lead wakes it triggered and the model calls of those wakes. */
type KindStats = {
  readonly kind: string;
  /** Absent for a trigger with no event line, such as "(restart)". */
  readonly cls?: EventClass;
  readonly events: number;
  readonly wakes: number;
  /** Wakes closed with a readable call count, and their calls: calls per wake is calls / measured. */
  readonly measured: number;
  readonly calls: number;
};
export type EventStats = {
  readonly hours: number;
  readonly wakes: number;
  /** The wakes by who they were for (lead-wakes.ts wakeSource); they add up to `wakes`. */
  readonly sources: Readonly<Record<WakeSource, number>>;
  readonly measured: number;
  readonly calls: number;
  /** Most wakes first, then most events. A wake triggered by several kinds counts once for each. */
  readonly kinds: readonly KindStats[];
};

const STATS_HOURS = 24;

const eventStats = (config: DoriConfig, policy: EventPolicy, now: number): EventStats => {
  const since = now - STATS_HOURS * 3_600_000;
  const lines = readStoreView(config.stateDir, {
    sqlite: (db) => (db.query("SELECT line FROM events WHERE at >= ?").all(since) as { line: string }[]).map((row) => row.line),
  }) ?? [];
  const kinds = new Map<string, { cls?: EventClass; events: number; wakes: number; measured: number; calls: number }>();
  const of = (kind: string) => {
    let entry = kinds.get(kind);
    if (!entry) kinds.set(kind, entry = { events: 0, wakes: 0, measured: 0, calls: 0 });
    return entry;
  };
  for (const line of lines) {
    const entry = of(eventKind(line, policy));
    entry.cls ??= eventClass(line, policy);
    entry.events++;
  }
  const wakes = readWakes(config.stateDir, since);
  let measured = 0;
  let calls = 0;
  const sources = Object.fromEntries(WAKE_SOURCES.map((source) => [source, 0])) as Record<WakeSource, number>;
  for (const wake of wakes) {
    sources[wakeSource(wake.trigger)]++;
    if (wake.calls !== undefined) { measured++; calls += wake.calls; }
    for (const kind of wake.trigger) {
      const entry = of(kind);
      entry.wakes++;
      if (wake.calls !== undefined) { entry.measured++; entry.calls += wake.calls; }
    }
  }
  return {
    hours: STATS_HOURS, wakes: wakes.length, sources, measured, calls,
    kinds: [...kinds].map(([kind, s]) => ({ kind, ...s })).sort((a, b) => b.wakes - a.wakes || b.events - a.events || a.kind.localeCompare(b.kind)),
  };
};

export type StatusDeps = {
  readonly run: Runner;
  readonly clock: Clock;
  readonly config: DoriConfig;
  readonly tunables: Tunables;
  readonly registry: Registry;
  /** The runner directory whose health file tells the local runner child's state; without it no child state is shown. */
  readonly runnerDir?: string;
  /**
   * The archived lanes that closed last, none of the given open keys (status-panel.ts recentClosedReader): only the
   * Toodo panel passes it; without it the status has no `recentClosed`.
   */
  readonly recentClosed?: (open: ReadonlySet<string>) => Promise<readonly Lane[]>;
  /** This host's OS (default `process.platform`): on win32 the lead's session is its newest session file. */
  readonly platform?: string;
};

const lastTokens = (file: string): number => {
  for (const line of readFileSync(file, "utf8").trimEnd().split("\n").reverse()) {
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    const usage = (entry as { message?: { usage?: { totalTokens?: unknown } } } | null)?.message?.usage;
    if (usage && typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) return usage.totalTokens;
  }
  return 0;
};

const leadState = async (d: StatusDeps): Promise<LeadState> => {
  const pane = d.config.leadPane;
  try {
    const found = await paneRow(d.run, pane);
    if (!found) return { pane, state: "missing", note: "pane not found in hc" };
    if (!found.agent) return { pane, state: "cold", note: "no agent running in the lead pane" };
    const cwd = found.cwd ?? d.config.leadCwd;
    const lookup = { run: d.run, sessionsDir: d.tunables.sessionsDir, platform: d.platform ?? process.platform };
    const hit = await resolvePaneSession(pane, cwd, await procTable(d.run, lookup.platform), lookup);
    if (!hit.id) return { pane, state: "unknown", note: "cannot resolve the lead session" };
    const dir = sessionDirOf(hit, d.tunables.sessionsDir, cwd);
    const files = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: dir, absolute: true, onlyFiles: true }));
    const started = existsSync(hit.id) ? hit.id :
      files.find((path) => path.endsWith(`_${hit.id}.jsonl`) || path.endsWith(`/${hit.id}.jsonl`));
    if (!started) return { pane, state: "unknown", note: "lead session file not found" };
    // The omo process keeps the session id it was launched with, and /new opens a newer session file in the same directory.
    // File names start with their creation time, so the current lead session is the latest-written file created after the launch one.
    const file = files.filter((path) => basename(path) > basename(started))
      .reduce((best, path) => statSync(path).mtimeMs > statSync(best).mtimeMs ? path : best, started);
    const idleMs = d.clock.now() - statSync(file).mtimeMs;
    return { pane, state: idleMs < d.tunables.cacheTtlMin * 60_000 ? "warm" : "cold", idleMin: Math.floor(idleMs / 60_000), tokens: lastTokens(file) };
  } catch (e) {
    return { pane, state: "unknown", note: e instanceof Error ? e.message.slice(0, 80) : "lookup failed" };
  }
};

/** The waits table in list order; none when the store or the table is missing or a row does not decode. */
const readWaits = (stateDir: string): Status["waits"] => readStoreView(stateDir, {
  sqlite: (db) => readWaitRows(db).map((w) => ({
    key: w.key, until: w.until, ...(w.deadline !== undefined ? { deadline: new Date(w.deadline).toISOString() } : {}),
    ...(w.note.trim() ? { note: w.note } : {}), ...(w.machine ? { machine: w.machine } : {}),
  })),
}) ?? [];

const readModelOverride = (stateDir: string): readonly LeadModel[] | undefined => readStoreView(stateDir, {
  sqlite: (db) => {
    const row = db.query("SELECT models FROM lead_state").get() as { models?: string | null } | null;
    return row?.models ? JSON.parse(row.models) as LeadModel[] : undefined;
  },
});

/**
 * Cheap, offline guess at a lane's repo (owner/name from a gh -R in its Done signal, else the worktree directory) and PR
 * number; the first PR of its done claim wins, since that is the PR the lane opened.
 */
const laneRepoPr = (l: Lane): { repo?: string; pr?: number } => {
  const claimed = l.claim?.pulls?.[0];
  if (claimed) return { repo: claimed.repo, pr: claimed.number };
  const text = `${l.done} ${l.title}`;
  const repo = /"-R"\s*,\s*"([\w.-]+\/[\w.-]+)"/.exec(text)?.[1] ?? /(?:^|\s)-R\s+([\w.-]+\/[\w.-]+)/.exec(text)?.[1]
    ?? /\/worktrees\/([^/]+)\//.exec(l.worktrees?.[0] ?? l.cwd ?? "")?.[1];
  // Only explicit PR references: a "(#N)" in a title may be a task or issue id, not a PR.
  const m = /\/pull\/(\d+)|\bpr\s+(?:view|checks|merge)\s+"?(\d+)/i.exec(l.done);
  const pr = m ? Number(m[1] ?? m[2]) : undefined;
  return { ...(repo ? { repo } : {}), ...(pr !== undefined ? { pr } : {}) };
};

/** Read-only and no LLM: unit states, files under stateDir, one hc terminal list. */
export const collectStatus = async (d: StatusDeps): Promise<Status> => {
  const now = d.clock.now();
  const [lead, open] = await Promise.all([
    leadState(d),
    existsSync(d.registry.dir) ? d.registry.open() : Promise.resolve([]),
  ]);
  const services = await Promise.all([...hostServices(await supervisorUnit(d.run)), LEGACY_PRESENCE].map((name) => unitState(d.run, name)));
  const gh = githubSummary(d.config.stateDir);
  const heartbeat = readGatewayStatus(d.config.stateDir);
  const pendingRestart = pendingLeadRestart(d.config.stateDir);
  const modelOverride = readModelOverride(d.config.stateDir);
  const pause = readPause(autopilotPausePath(d.config.stateDir));
  let repos: string[] = [];
  try { repos = new Repos(d.config.stateDir).list(); } catch { /* unreadable list: show none */ }
  const reports = latestLaneReports(d.config);
  const decisions = openOwnerDecisions(d.config.stateDir);
  const statusLane = (l: Lane): StatusLane => ({
    key: l.key, ...(l.model ? { model: l.model } : {}), ...laneRepoPr(l), ...(shownTask(l) !== undefined ? { task: shownTask(l) } : {}),
    ageMin: Math.max(0, Math.floor((now - Date.parse(l.openedAt)) / 60_000)),
    ...(l.lastProgressPost ? { progress: l.lastProgressPost } : {}),
    ...(l.recoveryPending ? { recovery: (l as RecoveryLane).recoveryExhausted ? "exhausted" as const : "pending" as const } : {}),
    ...(reports.has(l.key) ? { report: reports.get(l.key) } : {}),
    ...(l.publicStatus ? { publicStatus: l.publicStatus } : {}),
    ...(l.webManual ? { webManual: true as const } : {}),
    ...(l.workspace !== undefined ? { workspace: l.workspace } : {}),
    ...(l.ownerTakeover ? { takeover: true as const } : {}),
    ...(l.stillWorking ? { stillWorking: true as const } : {}),
    ...(l.asking ? { asking: true as const } : {}),
    ...(l.modelStop ? { modelStop: l.modelStop.cause } : {}),
    ...(awaitsOwner(l) ? { closesAt: closesAt(d, l)! } : {}),
    ...(l.omoSession ? { omoSession: l.omoSession } : {}),
    // The same owner rule as runnerLaneCount: the owning runner, else the unowned lane's machine, else local.
    machine: l.runner ?? (l.machine || LOCAL_RUNNER),
  });
  const lanes = open.filter((l) => statusOf(l) === "working").map(statusLane);
  const otherLanes = open.filter((l) => statusOf(l) !== "working").map((l) => ({ ...statusLane(l), status: statusOf(l) }));
  const recentClosed = d.recentClosed
    ? (await d.recentClosed(new Set(open.map((l) => l.key)))).flatMap((l) => (l.closedAt ? [{ ...statusLane(l), closedAt: l.closedAt }] : []))
    : undefined;
  const ops = openOperations(d.config);
  let runners: RunnerView[];
  try {
    runners = runnerViews(readRunnerRows(d.config.stateDir), now, {
      restarts: (label) => runnerRestarts(ops, label, now), lanes: (label) => runnerLaneCount(open, label),
      unsandboxed: (label, os) => (label === LOCAL_RUNNER ? undefined : unsandboxedReason(d.config, label, os)),
      ...(d.runnerDir ? { child: localChildState(d.runnerDir, now) } : {}),
    });
    const names = readMachineNames(d.config.stateDir);
    runners = runners.map((r) => (names[r.label] ? { ...r, name: names[r.label] } : r));
  } finally {
    ops.close();
  }
  return {
    at: new Date(now).toISOString(),
    timeZone: d.config.displayTimeZone,
    services,
    lead: { ...lead, cacheTtlMin: d.tunables.cacheTtlMin, capTokens: d.tunables.leadContextCapTokens, ...(pendingRestart ? { pendingRestart } : {}), ...(modelOverride?.length ? { modelOverride } : {}) },
    autopilot: pause ? { paused: true, ...pause } : { paused: false },
    lanes,
    otherLanes,
    ...(recentClosed ? { recentClosed } : {}),
    waits: readWaits(d.config.stateDir),
    github: {
      repos,
      ...(heartbeat?.githubEventsLive !== undefined ? { eventsLive: heartbeat.githubEventsLive } : {}),
      ...(gh.polledAt !== undefined ? { lastPollAt: new Date(gh.polledAt).toISOString() } : {}),
      failures: Object.entries(gh.failures).map(([repo, at]) => ({ repo, at: new Date(at).toISOString() })),
      issueAuthors: d.config.githubIssueAuthors,
      issueRepos: gh.issueRepos,
    },
    gateway: gatewayView(heartbeat, now),
    decisions: decisions.map((decision) => ({
      id: decision.id, state: decision.state, blocking: decision.blocking,
      ...(decision.lane ? { lane: decision.lane } : {}),
      ...(decision.task !== undefined ? { task: decision.task } : {}),
      since: new Date(decision.openedAt).toISOString(),
    })),
    events: eventStats(d.config, d.tunables.eventPolicy, now),
    sources: sourceViews(d.config.stateDir),
    schedules: scheduleRows(d.config.stateDir, now),
    runners,
    laneGroups: laneGroups(runners, lanes),
    dataUsage: readDataUsage(d.config.stateDir) ?? null,
  };
};

/** One line of at most n characters, cut at a word when one is near and marked "...", never inside a surrogate pair. */
const clip = (s: string, n: number): string => {
  const t = oneLine(s);
  if (t.length <= n) return t;
  const room = Math.max(1, n - 3);
  const cut = t.slice(0, room).replace(/[\uD800-\uDBFF]$/, "");
  const space = cut.lastIndexOf(" ");
  return `${(space >= room / 2 ? cut.slice(0, space) : cut).trimEnd()}...`;
};
const kilo = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
/** "27m", "3h", "2d": minutes below 2 h, hours below 2 days, then days. */
const dur = (min: number): string => (min < 120 ? `${min}m` : min < 2880 ? `${Math.round(min / 60)}h` : `${Math.round(min / 1440)}d`);
const age = (ms: number, now: number): string => dur(Math.max(0, Math.round((now - ms) / 60_000)));
/** "10-22 07:00 KST (in 21h)" or "... (overdue 5m)". */
const due = (s: Status, ms: number): string => {
  const now = Date.parse(s.at);
  const time = displayTime(ms, s.timeZone, "short");
  return ms >= now ? `${time} (in ${age(now, ms)})` : `${time} (overdue ${age(ms, now)})`;
};
const quoted = (text: string, n: number): string => JSON.stringify(clip(text, n));

const EPOCH_SIGNAL = /\[\s*\$\(\s*date\s+\+%s\s*\)\s*-ge\s+(\d{9,11})\s*\]/;
/** When the wait fires, from a `[ $(date +%s) -ge N ]` signal; else null. The `deadline` field is the timeout, not this. */
export const waitFireMs = (w: Status["waits"][number]): number | null => {
  const m = EPOCH_SIGNAL.exec(w.until);
  return m ? Number(m[1]) * 1000 : null;
};

/** One thing that needs a look. `kind` and `state` are fixed words; `subject` names which one of several. */
export type Problem = { readonly kind: string; readonly state: string; readonly subject?: string; readonly detail?: string };

/** What needs a look in the status, empty when all is well. */
export const statusProblems = (s: Status): Problem[] => {
  const now = Date.parse(s.at);
  const out: Problem[] = [];
  for (const u of s.services) {
    // hc-core is a oneshot that only starts the core (`hc server start`): enabled is all it needs to be.
    const bad = u.name === LEGACY_PRESENCE ? u.active === "active" : u.enabled !== "enabled" || (u.name !== HC_CORE_UNIT && u.active !== "active");
    if (bad) out.push({
      kind: "service", subject: u.name.replace(/\.service$/, ""), state: u.active,
      ...(u.name === LEGACY_PRESENCE ? { detail: "legacy unit, turn it off" } : u.enabled !== "enabled" ? { detail: `enabled=${u.enabled}` } : {}),
    });
  }
  if (s.gateway.state !== "live") out.push({ kind: "supervisor-heartbeat", state: s.gateway.state, detail: s.gateway.text });
  if (s.github.eventsLive === false) out.push({ kind: "github-events", state: "waiting", detail: "PR and CI follow waits for the event queue" });
  for (const f of s.github.failures) out.push({ kind: "github-poll", subject: f.repo, state: "failed", detail: `${age(Date.parse(f.at), now)} ago` });
  if (!s.github.issueAuthors.length) out.push({ kind: "issue-authors", state: "none", detail: "githubIssueAuthors is empty: new issues do not wake the lead" });
  if (s.lead.state === "missing" || s.lead.state === "unknown") out.push({ kind: "lead", state: s.lead.state, ...(s.lead.note ? { detail: s.lead.note } : {}) });
  for (const d of s.decisions ?? []) if (d.state === "open") out.push({ kind: "decision", subject: d.id, state: "open" });
  for (const lane of s.lanes) {
    if (lane.recovery) out.push({ kind: "lane", subject: lane.key, state: `recovery-${lane.recovery}` });
    if (lane.modelStop) out.push({ kind: "lane", subject: lane.key, state: `model-stop-${lane.modelStop}` });
  }
  for (const g of laneGroups(s.runners, s.lanes)) {
    if (g.state && !g.online && g.lanes.length) out.push({ kind: "machine", subject: g.machine, state: g.state, detail: `working lanes there: ${g.lanes.length}` });
  }
  for (const r of s.runners ?? []) {
    if (r.machine && r.machine.level !== "ok") out.push({ kind: "machine", subject: r.label, state: r.machine.level, detail: clip(r.machine.reasons.join(", ") || "no reason given", 200) });
  }
  if (s.sources?.error) out.push({ kind: "sources-file", state: "unreadable", detail: clip(s.sources.error, 160) });
  for (const src of s.sources?.sources ?? []) {
    if (src.failing) out.push({ kind: "source", subject: src.name, state: "failing", detail: clip(`${src.lastErrorAt === undefined ? "" : `${age(src.lastErrorAt, now)} ago: `}${src.lastError ?? "unknown error"}`, 200) });
  }
  return out;
};

/** "lane model-stop-limit: ap-1, ap-2; machine critical: mac-mini": every problem, grouped by kind and state. */
const verdictLine = (problems: readonly Problem[]): string => {
  const groups = Map.groupBy(problems, (p) => `${p.kind} ${p.state}`);
  const named = [...groups].map(([what, of]) => {
    const subjects = of.flatMap((p) => p.subject ?? []);
    return subjects.length ? `${what}: ${subjects.join(", ")}` : what;
  });
  return named.length ? `status: problem - ${named.join("; ")}` : "status: ok - no problems";
};

/** "ap-12-1 paused task=#12 machine=mac-mini age=3h pr=o/r#7 ...". */
const laneLine = (s: Status, lane: StatusLane, status: LaneStatus): string => [
  lane.key, lane.closesAt === undefined ? status : "waiting-for-owner",
  ...(lane.task !== undefined ? [`task=#${lane.task}`] : []),
  ...(lane.workspace !== undefined ? [`workspace=${lane.workspace}`] : []),
  `machine=${laneMachine(lane)}`, `age=${dur(lane.ageMin)}`,
  ...(lane.closesAt !== undefined ? [`closes=${due(s, lane.closesAt)}`] : []),
  ...(lane.pr !== undefined ? [`pr=${lane.repo ?? ""}#${lane.pr}`] : []),
  ...(lane.recovery ? [`recovery=${lane.recovery}`] : []),
  ...(lane.modelStop ? [`model-stop=${lane.modelStop}`] : []),
  ...(lane.stillWorking ? ["still-working"] : []),
  ...(lane.asking ? ["asking"] : []),
  ...(lane.takeover ? ["owner-takeover"] : []),
].join(" ");

const waitLine = (s: Status, w: Status["waits"][number]): string => {
  const fire = waitFireMs(w);
  const deadline = w.deadline ? Date.parse(w.deadline) : NaN;
  return [
    w.key, ...(w.machine ? [`machine=${w.machine}`] : []),
    ...(fire !== null ? [`fires=${due(s, fire)}`] : [`until=${quoted(w.until, 80)}`, ...(Number.isFinite(deadline) ? [`deadline=${due(s, deadline)}`] : [])]),
    ...(w.note ? [`note=${quoted(w.note, 80)}`] : []),
  ].join(" ");
};

const scheduleLine = (s: Status, job: ScheduleRow): string => [
  job.name, ...(job.machine ? [`machine=${job.machine}`] : []), ...(job.paused ? ["paused"] : []),
  ...(job.waiting ? [`waiting=${quoted(job.waiting, 80)}`] : job.nextRunAt !== undefined ? [`next=${due(s, job.nextRunAt)}`] : []),
  ...(job.lastResult && job.lastResult !== "ok" && job.lastResult !== "emitted" ? [`last=${quoted(job.lastResult, 80)}`] : []),
].join(" ");

/** "mac-mini connected", then only what needs a look: a backlog, restarts, the readings of a machine in alert. */
const machineLine = (r: RunnerView): string => {
  const m = r.machine && r.machine.level !== "ok" ? r.machine : undefined;
  const reading = (name: string, n: number | undefined, unit = ""): string[] => (n !== undefined && n >= 0 ? [`${name}=${Math.round(n * 10) / 10}${unit}`] : []);
  return [
    r.label, r.state, ...(r.name ? [`name=${JSON.stringify(r.name)}`] : []),
    ...(r.state !== "connected" && r.heartbeatAgeSec !== undefined ? [`heartbeat=${dur(Math.round(r.heartbeatAgeSec / 60))} ago`] : []),
    ...(r.unsandboxed ? ["unsandboxed"] : []),
    ...(r.child && r.child.verdict !== "healthy" ? [`process=${r.child.verdict}`] : []),
    ...(r.outbox?.unacked ? [`undelivered-events=${r.outbox.unacked}`] : []),
    ...(r.cmds ? [`unacked-commands=${r.cmds}`] : []),
    ...(r.restarts1h ? [`restarts-1h=${r.restarts1h}`] : []),
    ...(r.state === "connected" && !r.machine ? ["readings=none"] : []),
    ...(m ? [`level=${m.level}`, ...reading("load", m.load1), ...reading("mem-free", m.memFreePct, "%"), ...reading("disk-free", m.diskFreeGb, "GB"), ...(m.swapTotalGb ? reading("swap-free", m.swapFreeGb, "GB") : [])] : []),
  ].join(" ");
};

const modelList = (models: readonly LeadModel[]): string => models.map((m) => (m.thinking ? `${m.model}(${m.thinking})` : m.model)).join(",");

/**
 * The status an agent reads: the verdict with every problem on the first line, then one `key: value` line or titled
 * list per topic, one item per line. Keys and states are fixed English words; what is empty or as it should be is left
 * out, and every lane that is not closed is listed.
 */
export const statusText = (s: Status): string => {
  const problems = statusProblems(s);
  const lines = [verdictLine(problems), `at: ${displayTime(Date.parse(s.at), s.timeZone, "short")}`];
  const section = (title: string, items: readonly string[]) => { if (items.length) lines.push(`${title}:`, ...items.map((item) => `  ${item}`)); };
  // The lead's own line below carries its note.
  section("problems", problems.filter((p) => p.detail && p.kind !== "lead").map((p) => `${[p.kind, p.subject, p.state].filter(Boolean).join(" ")}: ${p.detail}`));
  const l = s.lead;
  lines.push(["lead:", l.state,
    ...(l.idleMin !== undefined ? [`idle=${dur(l.idleMin)}`] : []), ...(l.tokens !== undefined ? [`context=${kilo(l.tokens)}/${kilo(l.capTokens)}`] : []),
    ...(l.note ? (l.state === "cold" ? ["agent=none"] : [`note=${quoted(l.note, 100)}`]) : []), ...(l.modelOverride ? [`model-override=${modelList(l.modelOverride)}`] : []),
    ...(l.pendingRestart ? [`pending-restart=${l.pendingRestart.id} restart-models=${modelList(l.pendingRestart.models)}`] : []),
  ].join(" "));
  if (s.autopilot?.paused) lines.push(`autopilot: paused since=${displayTime(Date.parse(s.autopilot.since), s.timeZone, "short")}${s.autopilot.reason ? ` reason=${quoted(s.autopilot.reason, 120)}` : ""}`);
  section("lanes", [
    ...s.lanes.map((lane) => laneLine(s, lane, "working")),
    ...(s.otherLanes ?? []).filter((lane) => lane.status !== "closed").map((lane) => laneLine(s, lane, lane.status)),
  ]);
  section("decisions", (s.decisions ?? []).map((d) => [
    d.id, d.state, ...(d.task !== undefined ? [`task=#${d.task}`] : []), ...(d.lane ? [`lane=${d.lane}`] : []), `age=${age(Date.parse(d.since), Date.parse(s.at))}`, ...(d.blocking ? ["blocking"] : []),
  ].join(" ")));
  section("waits", s.waits.map((w) => waitLine(s, w)));
  section("schedules", (s.schedules ?? []).map((job) => scheduleLine(s, job)));
  section("machines", (s.runners ?? []).map(machineLine));
  return lines.join("\n");
};

/** `dori status --json`: the verdict and its problems, then the whole status. */
export const statusJson = (s: Status): { readonly verdict: "ok" | "problem"; readonly problems: readonly Problem[] } & Status => {
  const problems = statusProblems(s);
  return { verdict: problems.length ? "problem" : "ok", problems, ...s };
};
