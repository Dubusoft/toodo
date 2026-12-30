import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { autopilotPausePath, readPause } from "./autopilot-cli.ts";
import type { DoriConfig, LeadModel } from "./config.ts";
import { type DataUsage, formatKb, readDataUsage } from "./data-usage.ts";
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
import { type Lane, type LaneStatus, type Registry, shownTask, statusOf } from "./registry.ts";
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
  /** The config's displayTimeZone: every time in the report is shown in it; absent (an older status) reads as UTC. */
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
  /** The open lanes that are not working (paused, claimed done, closed and not yet archived, ...): the Toodo panel lists them, the pages do not. */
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
  /** Finished lanes (LANE_CLOSED, CI_MERGED) the lead has not reported to the owner with dori reported, oldest first. */
  readonly unreported?: readonly { readonly lane: string; readonly since: string }[];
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
  /** Why a failed model call stopped the lane (Lane.modelStop): it is open but does not work. Absent otherwise. */
  readonly modelStop?: ModelStop["cause"];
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

/** One runner as `dori status` shows it. Fields the hub does not track yet are absent and print `-`. */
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

const readUnreported = (stateDir: string): NonNullable<Status["unreported"]> => {
  const owed = (outcomes: unknown) => (Array.isArray(outcomes) ? outcomes : [])
    .filter((entry: { lane?: unknown; since?: unknown; reportedAt?: unknown }) => typeof entry?.lane === "string" && typeof entry.since === "number" && entry.reportedAt === undefined)
    .map((entry: { lane: string; since: number }) => ({ lane: entry.lane, since: new Date(entry.since).toISOString() }))
    .sort((a, b) => a.since.localeCompare(b.since));
  return readStoreView(stateDir, {
    sqlite: (db) => {
      const row = db.query("SELECT outcomes FROM lead_state").get() as { outcomes?: string | null } | null;
      return owed(row?.outcomes ? JSON.parse(row.outcomes) : []);
    },
  }) ?? [];
};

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
    ...(l.asking ? { asking: true as const } : {}),
    ...(l.modelStop ? { modelStop: l.modelStop.cause } : {}),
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
    unreported: readUnreported(d.config.stateDir),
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

/** "- ~/.toodo 13.1G: worktree 6.2G, dori 4.2G, repos 3.8G (3시간 전 측정)" in the owner's wording, or how to measure it. */
const usageLine = (u: DataUsage | null, now: number): string => {
  if (!u) return "- 사용량 기록 없음 (dori doctor로 측정)";
  const top = u.entries.slice(0, 3).map((e) => `${e.name} ${e.kb === undefined ? "?" : formatKb(e.kb)}`).join(", ");
  const root = u.root.replace(/^\/(home\/[^/]+|Users\/[^/]+|root)(?=\/)/, "~");
  return `- ${root} ${u.partial ? ">=" : ""}${formatKb(u.totalKb)}${top ? `: ${top}` : ""} (${ago(new Date(u.at).toISOString(), now)} 측정)`;
};

/** Whitespace (newlines included) collapsed, so every item stays on one line. */
/** One line of at most n characters, cut at a word when one is near and marked "...", never inside a surrogate pair. */
const clip = (s: string, n: number): string => {
  const t = oneLine(s);
  if (t.length <= n) return t;
  const room = Math.max(1, n - 3);
  const cut = t.slice(0, room).replace(/[\uD800-\uDBFF]$/, "");
  const space = cut.lastIndexOf(" ");
  return `${(space >= room / 2 ? cut.slice(0, space) : cut).trimEnd()}...`;
};
/** "lanes 3" in the owner's wording: a count with its counter word. */
const count = (n: number, word: string, unit = "개"): string => `${word} ${n}${unit}`;
/** Whole items joined by `sep`: at most `count` of them in about `max` characters, then "N more". */
const list = (items: readonly string[], limit: number, max: number, sep = ", "): string => {
  const shown: string[] = [];
  let size = 0;
  for (const item of items.slice(0, limit)) {
    if (shown.length && size + item.length + sep.length > max - 12) break;
    const one = shown.length ? item : clip(item, max - 12);
    shown.push(one);
    size += one.length + sep.length;
  }
  const hidden = items.length - shown.length;
  return `${shown.join(sep)}${hidden ? `${sep}외 ${hidden}개` : ""}`;
};
const kilo = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
/** A duration in the owner's wording: minutes below 2 h, hours below 2 days, then days ("27 min", "3 h", "2 days"). */
const dur = (min: number): string => (min < 120 ? `${min}분` : min < 2880 ? `${Math.round(min / 60)}시간` : `${Math.round(min / 1440)}일`);
const ago = (iso: string | undefined, now: number): string => {
  if (!iso) return "없음";
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  return min < 1 ? "방금" : `${dur(min)} 전`;
};
/** "40 s ago", "5 min ago" in the owner's wording: an age in seconds. */
const agoSec = (sec: number): string => (sec < 60 ? `${sec}초 전` : `${dur(Math.round(sec / 60))} 전`);

/** "10-21 09:53 KST": `ms` in the status's time zone. */
const time = (s: Status, ms: number): string => displayTime(ms, s.timeZone, "short");

/** "anthropic-subscription/claude-opus-5-5" -> "opus-5-5"; other ids keep their readable tail. */
export const shortModel = (model: string): string =>
  model.replace(/^.*\//, "").replace(/\[.*\]$/, "").replace(/^claude-/, "").replace(/-\d{8}$/, "") || model;

const EPOCH_SIGNAL = /\[\s*\$\(\s*date\s+\+%s\s*\)\s*-ge\s+(\d{9,11})\s*\]/;
/** When the wait fires, from a `[ $(date +%s) -ge N ]` signal; else null. The `deadline` field is the timeout, not this. */
export const waitFireMs = (w: Status["waits"][number]): number | null => {
  const m = EPOCH_SIGNAL.exec(w.until);
  return m ? Number(m[1]) * 1000 : null;
};
const waitTimeoutMs = (w: Status["waits"][number]): number | null => {
  const ms = w.deadline ? Date.parse(w.deadline) : NaN;
  return Number.isFinite(ms) ? ms : null;
};
/** "in 21 h" or "5 min overdue" in the owner's wording. */
const left = (ms: number, now: number): string => {
  const min = Math.round(Math.abs(ms - now) / 60_000);
  return ms >= now ? `${dur(min)} 후` : `${dur(min)} 지남`;
};

const RUN_WORDS: Readonly<Record<string, string>> = { active: "실행 중", inactive: "중지됨", failed: "실패", activating: "시작 중", deactivating: "중지 중", reloading: "다시 읽는 중", unknown: "알 수 없음" };
const unitWords = (u: UnitState): string => {
  const run = RUN_WORDS[u.active] ?? u.active;
  if (u.name === LEGACY_PRESENCE) return `${run} (예전 유닛, 꺼야 함)`;
  return u.enabled === "enabled" ? run : `${run}, ${u.enabled === "disabled" ? "부팅 시 자동 시작 안 함" : `부팅 설정 ${u.enabled === "unknown" ? "알 수 없음" : u.enabled}`}`;
};
const unitName = (u: UnitState): string => u.name.replace(/\.service$/, "");

const GATEWAY_WORDS: Readonly<Record<GatewayView["state"], string>> = { live: "정상", missing: "상태 파일 없음", stale: "응답 끊김" };
/** The heartbeat's state with the age its English text carries, in Korean. */
const gatewayDetail = (g: GatewayView): string => {
  const sec = /(\d+)s ago/.exec(g.text)?.[1];
  const beat = sec === undefined ? "" : ` (하트비트 ${agoSec(Number(sec))})`;
  return g.state === "missing" ? "상태 파일 없음 (수퍼바이저가 꺼져 있거나 예전 빌드)" : `${GATEWAY_WORDS[g.state]}${beat}`;
};

const RUNNER_WORDS: Readonly<Record<RunnerView["state"], string>> = { connected: "연결됨", stale: "응답 늦음", offline: "오프라인", lost: "끊김", revoked: "해지됨" };
const CHILD_WORDS: Readonly<Record<Verdict, string>> = { healthy: "정상", stalled: "멈춤", dead: "없음" };
const LEVEL_WORDS: Readonly<Record<RunnerMachine["level"], string>> = { ok: "정상", alert: "경고", critical: "위험" };

/** A machine as the owner reads it: "Living room Mac [mac-mini]" once it has a name, else its label. */
const machineTitle = (label: string, name: string | undefined): string => (name ? `${name} [${label}]` : label);

/** "120GB", "8.5GB": free space or memory in GB, one decimal under 10. */
const gb = (n: number): string => `${n < 10 ? n.toFixed(1) : Math.round(n)}GB`;

/**
 * One runner's machine as two lines, in the owner's wording:
 * "- local (linux): connected · lanes 3" and
 * "  CPU load 1.2 · memory free 35% · disk free 120GB · swap free 2.0/4.0GB (measured 1 min ago)".
 * The first line adds only what needs a look (an old heartbeat, a backlog, restarts, a local child that is not healthy).
 */
export const machineLines = (r: RunnerView): string[] => {
  const m = r.machine;
  const level = m && m.level !== "ok" ? `[${LEVEL_WORDS[m.level]}] ` : "";
  const head = [
    RUNNER_WORDS[r.state],
    ...(r.unsandboxed ? ["샌드박스 없음"] : []),
    ...(r.state !== "connected" && r.heartbeatAgeSec !== undefined ? [`마지막 응답 ${agoSec(r.heartbeatAgeSec)}`] : []),
    ...(r.lanes !== undefined ? [count(r.lanes, "레인")] : []),
    ...(r.outbox && r.outbox.unacked > 0 ? [`미전달 이벤트 ${r.outbox.unacked}개 (가장 오래된 것 ${agoSec(r.outbox.oldestAgeSec)})`] : []),
    ...(r.cmds > 0 ? [`응답 대기 명령 ${r.cmds}개`] : []),
    ...(r.restarts1h ? [`최근 1시간 재시작 ${r.restarts1h}회`] : []),
    ...(r.child && r.child.verdict !== "healthy" ? [`러너 프로세스 ${CHILD_WORDS[r.child.verdict]}`] : []),
    ...(r.version ? [`버전 ${r.version}`] : []),
  ];
  const os = m?.os ? ` (${m.os})` : "";
  const first = `- ${level}${machineTitle(r.label, r.name)}${os}: ${head.join(" · ")}`;
  if (!m) return [first, "  머신 샘플 없음"];
  const known = (n: number | undefined): n is number => n !== undefined && n >= 0;
  const facts = [
    ...(known(m.load1) ? [`CPU 부하 ${m.load1.toFixed(1)}`] : []),
    ...(known(m.memFreePct) ? [`메모리 여유 ${m.memFreePct}%`] : []),
    ...(known(m.diskFreeGb) ? [`디스크 여유 ${gb(m.diskFreeGb)}`] : []),
    ...(m.swapTotalGb === 0 ? ["스왑 없음"] : known(m.swapTotalGb) && known(m.swapFreeGb) ? [`스왑 여유 ${m.swapFreeGb.toFixed(1)}/${m.swapTotalGb.toFixed(1)}GB`] : []),
    ...(m.lanesRssKb !== undefined && m.lanesRssKb > 0 ? [`레인 메모리 ${gb(m.lanesRssKb / 1_048_576)}`] : []),
  ];
  return [first, `  ${facts.length ? facts.join(" · ") : "읽은 값 없음"} (${agoSec(m.ageSec)} 측정)`];
};

const LEAD_NOTES: Readonly<Record<string, string>> = {
  "pane not found in hc": "hc에 리드 터미널이 없음",
  "no agent running in the lead pane": "리드 패널에 실행 중인 에이전트 없음",
  "cannot resolve the lead session": "리드 세션을 찾지 못함",
  "lead session file not found": "리드 세션 파일 없음",
};
const modelList = (models: readonly LeadModel[]): string => models.map((m) => m.thinking ? `${m.model} (thinking ${m.thinking})` : m.model).join(" -> ");

const LEAD_WORDS: Readonly<Record<LeadState["state"], string>> = { warm: "활동 중", cold: "쉬는 중", missing: "없음", unknown: "알 수 없음" };

/** Why a failed model call stopped a lane, in the owner's wording. */
const MODEL_STOP_WORDS = { login: "로그인 필요", limit: "사용량 한도", other: "모델 호출 실패" } as const satisfies Record<ModelStop["cause"], string>;

type Problem = { readonly label: string; readonly line: string };
const problems = (s: Status, now: number): Problem[] => {
  const out: Problem[] = [];
  // hc-core is a oneshot that only starts the core (`hc server start`): enabled is all it needs to be.
  const bad = s.services.filter((u) => (u.name === LEGACY_PRESENCE ? u.active === "active" : u.enabled !== "enabled" || (u.name !== HC_CORE_UNIT && u.active !== "active")));
  for (const u of bad) out.push({ label: `${unitName(u)} ${RUN_WORDS[u.active] ?? u.active}`, line: `서비스 ${unitName(u)}: ${unitWords(u)}` });
  if (s.gateway.state !== "live") out.push({ label: `하트비트 ${GATEWAY_WORDS[s.gateway.state]}`, line: `수퍼바이저 하트비트: ${gatewayDetail(s.gateway)}` });
  const g = s.github;
  if (g.eventsLive === false) out.push({ label: "GitHub events", line: "GitHub PR/CI follow waiting for the event queue" });
  if (g.failures.length) out.push({ label: "GitHub 폴링 실패", line: `GitHub 폴링 실패: ${list(g.failures.map((f) => `${f.repo} ${ago(f.at, now)}`), 4, 200)}` });
  if (!g.issueAuthors.length) out.push({ label: "신뢰 이슈 작성자 없음", line: "신뢰하는 이슈 작성자 없음 (githubIssueAuthors): 새 이슈가 리드를 깨우지 않음" });
  if (s.lead.state === "missing" || s.lead.state === "unknown") out.push({ label: `리드 ${LEAD_WORDS[s.lead.state]}`, line: "" });
  const owed = s.unreported ?? [];
  if (owed.length) {
    out.push({
      label: `미보고 레인 ${owed.length}`,
      line: `끝났지만 오너에게 아직 보고 안 한 레인 (dori reported <key> --text SUBJECT --owner ... --next ...): ${list(owed.map((o) => `${o.lane} ${ago(o.since, now)}`), 6, 300)}`,
    });
  }
  const decisions = s.decisions ?? [];
  const waiting = decisions.filter((decision) => decision.state === "open");
  if (waiting.length) out.push({
    label: `오너 답 대기 결정 ${waiting.length}개`,
    line: `오너 답 대기 결정 ${waiting.length}개: ${waiting.map((decision) => {
      const days = Math.floor(Math.max(0, now - Date.parse(decision.since)) / 86_400_000);
      return `${decision.id}${decision.task !== undefined ? ` #${decision.task}` : ""} ${days}일`;
    }).join(", ")}`,
  });
  const recovering = (kind: "pending" | "exhausted") => s.lanes.filter((lane) => lane.recovery === kind).map((lane) => lane.key);
  const exhausted = recovering("exhausted");
  const pending = recovering("pending");
  if (exhausted.length) out.push({ label: `복구 포기 ${exhausted.length}`, line: `레인 복구 포기 (재실행·넛지 안 함): ${list(exhausted, 10, 300)}` });
  if (pending.length) out.push({ label: `복구 대기 ${pending.length}`, line: `레인 복구 대기 (넛지 안 함): ${list(pending, 10, 300)}` });
  for (const cause of ["login", "limit", "other"] as const) {
    const stopped = s.lanes.filter((lane) => lane.modelStop === cause);
    if (stopped.length) out.push({
      label: `${MODEL_STOP_WORDS[cause]} 레인 ${stopped.length}`,
      line: `${MODEL_STOP_WORDS[cause]} (레인이 멈춰 있음): ${list(stopped.map((lane) => `${lane.key}${machineMark(s, lane.machine)}`), 10, 300)}`,
    });
  }
  for (const r of s.runners ?? []) {
    const m = r.machine;
    if (!m || m.level === "ok") continue;
    out.push({ label: `머신 ${r.label} ${LEVEL_WORDS[m.level]}`, line: `머신 ${r.label} ${LEVEL_WORDS[m.level]}: ${clip(m.reasons.join(", ") || "이유 없음", 200)}` });
  }
  if (s.sources?.error) out.push({ label: "sources.json 오류", line: `sources.json 읽기 실패: ${clip(s.sources.error, 160)}` });
  for (const src of s.sources?.sources.filter((source) => source.failing) ?? []) {
    out.push({ label: `소스 ${src.name} 실패`, line: `소스 ${src.name} 실패 (${ago(iso(src.lastErrorAt), now)}부터): ${clip(src.lastError ?? "?", 160)}` });
  }
  return out;
};

type Limits = { readonly lanes: number; readonly waits: number; readonly progress: number; readonly kinds: number };
const LIMITS: readonly Limits[] = [
  { lanes: 8, waits: 6, progress: 200, kinds: 10 }, { lanes: 8, waits: 6, progress: 120, kinds: 8 }, { lanes: 5, waits: 4, progress: 80, kinds: 6 },
  { lanes: 3, waits: 3, progress: 50, kinds: 4 }, { lanes: 2, waits: 2, progress: 30, kinds: 3 }, { lanes: 1, waits: 1, progress: 20, kinds: 2 },
];

const iso = (ms: number | undefined): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());

/** "@mac-mini", or "@mac-mini offline" while that machine's runner is not connected (offline, lost or revoked); empty for the supervisor host. */
const machineMark = (s: Status, machine: string | undefined): string => {
  if (!machine) return "";
  const state = (s.runners ?? []).find((r) => r.label === machine)?.state;
  return `@${machine}${state === "offline" || state === "lost" || state === "revoked" ? " 오프라인" : ""}`;
};

/** "- event sources: toodo INBOUND 2 min ago, github no events, deploys (poll) ... failing" in the owner's wording: each source's last event age. */
const sourceLine = (s: Status, now: number, max: number): string[] => {
  if (!s.sources) return [];
  const parts = s.sources.sources.map((src) => {
    const last = src.lastEventAt === undefined ? "이벤트 없음" : `${src.lastKind ?? "?"} ${ago(iso(src.lastEventAt), now)}`;
    return `${src.name}${src.machine ? machineMark(s, src.machine) : ""}${src.type === "builtin" ? "" : ` (${src.type})`} ${last}${src.failing ? " 실패" : ""}`;
  });
  return parts.length ? [`- 이벤트 소스: ${list(parts, max, 400)}`] : [];
};

/** "- brief: next 10-24 09:00 KST (in 20 h)", "- backup: ..., last run failed exit 1" in the owner's wording: one line per scheduled job. */
const scheduleLines = (s: Status, now: number): string[] => (s.schedules ?? []).map((job) => {
  const next = job.waiting ? `${job.waiting} 기다리는 중` : job.nextRunAt === undefined ? "다음 실행 없음" : `다음 ${time(s, job.nextRunAt)} (${left(job.nextRunAt, now)})`;
  return clip(`- ${job.name}${job.machine ? machineMark(s, job.machine) : ""}: ${next}${job.lastResult && job.lastResult !== "ok" && job.lastResult !== "emitted" ? `, 지난 실행 ${job.lastResult}` : ""}`, 200);
});

const perWake = (calls: number, measured: number): string => (measured ? (calls / measured).toFixed(1) : "?");

const SOURCE_WORDS: Readonly<Record<WakeSource, string>> = { owner: "소유자", lane: "레인", noise: "노이즈" };

/**
 * "- lead woken 12 times (owner 5 · lane 4 · noise 3), 8.3 model calls per wake" and "- top: INBOUND events 20 · wakes 5; ..."
 * in the owner's wording (the wake count only for kinds that woke the lead).
 */
const eventLines = (e: EventStats, max: number): string[] => {
  if (!e.kinds.length) return [];
  const split = e.wakes ? ` (${WAKE_SOURCES.map((source) => `${SOURCE_WORDS[source]} ${e.sources[source]}`).join(" · ")})` : "";
  const head = `- 리드 깨움 ${e.wakes}회${split}${e.wakes ? `, 깨울 때마다 모델 호출 ${perWake(e.calls, e.measured)}회` : ""}`;
  const shown = e.kinds.map((k) => `${k.kind} 이벤트 ${k.events}${k.wakes ? ` · 깨움 ${k.wakes}` : ""}`);
  return [head, `- 많은 순: ${list(shown, Math.min(max, 5), 220, "; ")}`];
};
/** Longest status page the status panel shows. */
export const STATUS_MAX_CHARS = 1900;

type Lanes = Status["lanes"];
/**
 * "- ops (27 min · opus-5-5 · dori-mode #55 · task #949): Full run" in the owner's wording; a lane in recovery starts
 * with the recovery-abandoned or recovery-pending mark, one a failed model call stopped with why.
 */
const laneLine = (lane: Lanes[number], progress: number): string => {
  const where = [lane.repo, lane.pr !== undefined ? `#${lane.pr}` : ""].filter(Boolean).join(" ");
  const facts = [dur(lane.ageMin), lane.model ? shortModel(lane.model) : "", where, lane.task !== undefined ? `태스크 #${lane.task}` : ""].filter(Boolean).join(" · ");
  const flag = (lane.recovery ? `[복구 ${lane.recovery === "exhausted" ? "포기" : "대기"}] ` : "") + (lane.takeover ? "[주인 직접 조작] " : "")
    + (lane.modelStop ? `[${MODEL_STOP_WORDS[lane.modelStop]}] ` : "");
  return `- ${flag}${lane.key} (${facts})${lane.progress ? `: ${clip(lane.progress, progress)}` : ""}`;
};

/** "▸ local: connected · lanes 2", "▸ mac-mini: offline · no lanes" in the owner's wording: a runner's heading over its lanes. */
const groupLine = (g: LaneGroup): string =>
  `▸ ${machineTitle(g.machine, g.name)}: ${g.state ? RUNNER_WORDS[g.state] : "미확인"} · ${g.lanes.length ? count(g.lanes.length, "레인") : "레인 없음"}`;

/** The lanes in runner-group order, each with its group; pages 2.. continue from page 1 in this order. */
const groupedLanes = (s: Status): { readonly lane: Lanes[number]; readonly group: LaneGroup }[] => {
  const byKey = new Map(s.lanes.map((lane) => [lane.key, lane]));
  return laneGroups(s.runners, s.lanes).flatMap((group) => group.lanes.map((key) => ({ lane: byKey.get(key)!, group })));
};

const leadLine = (l: Status["lead"]): string => {
  const state = l.state === "cold" && l.idleMin === undefined ? "멈춤" : LEAD_WORDS[l.state];
  const parts = [
    `${state}${l.idleMin !== undefined ? ` (마지막 턴 ${l.idleMin < 1 ? "방금" : `${dur(l.idleMin)} 전`}, 프롬프트 캐시 ${l.state === "warm" ? "유지" : "만료"})` : ""}`,
    ...(l.tokens !== undefined ? [`컨텍스트 ${kilo(l.tokens)}/${kilo(l.capTokens)} 토큰`] : []),
  ];
  const note = l.note ? LEAD_NOTES[l.note] ?? l.note : undefined;
  return `- ${l.pane || "(리드 패널 기록 없음)"}: ${parts.join(" · ")}${note ? ` - ${clip(note, 100)}` : ""}`;
};

/** The line under page 1's lanes naming how many more there are (and, paged, where). */
type More = (hidden: number) => string;
const plainMore: More = (hidden) => `외 ${hidden}개`;

/** Short titled sections: a two-line summary, then problems, services, lead, lanes, waits, schedules, machines, connections, activity. */
const build = (s: Status, lim: Limits, more: More = plainMore): string => {
  const now = Date.parse(s.at);
  const probs = problems(s, now);
  const counts = `작업 중 레인 ${s.lanes.filter((lane) => !lane.modelStop).length}개 · ${s.waits.length ? `대기 ${s.waits.length}개` : "대기 없음"}`;
  const lines = [
    `도리 상태 · ${time(s, now)}`,
    probs.length ? `⚠️ 확인 필요: ${probs.slice(0, 3).map((p) => p.label).join(", ")}${probs.length > 3 ? ` 외 ${probs.length - 3}건` : ""} · ${counts}` : `✅ 모두 정상 · ${counts}`,
  ];
  const section = (title: string, items: readonly string[]) => { if (items.length) lines.push("", `■ ${title}`, ...items); };

  section("문제", probs.filter((p) => p.line).map((p) => `- ${p.line}`));
  section("서비스", s.services.filter((u) => u.name !== LEGACY_PRESENCE || u.active === "active").map((u) => `- ${unitName(u)}: ${unitWords(u)}`));

  const l = s.lead;
  section("리드", [
    leadLine(l),
    ...(s.autopilot ? [s.autopilot.paused
      ? clip(`- 오토파일럿: 일시정지 (${s.autopilot.since}부터${s.autopilot.reason ? `: ${s.autopilot.reason}` : ""}; dori autopilot resume)`, 200)
      : "- 오토파일럿: 켜짐 (autopilot 표시된 작업만 실행)"] : []),
    ...(l.modelOverride ? [clip(`- 리드 모델 override: ${modelList(l.modelOverride)} - lead-restart로 지정됨, config 변경 시 해제`, 300)] : []),
    ...(l.pendingRestart ? [clip(`- 재시작 ${l.pendingRestart.id} 대기 중: ${modelList(l.pendingRestart.models)}, 다음 유휴 때`, 300)] : []),
  ]);

  const groups = laneGroups(s.runners, s.lanes);
  const byKey = new Map(s.lanes.map((lane) => [lane.key, lane]));
  let room = lim.lanes;
  section(`레인 (${s.lanes.length})`, groups.length ? [
    ...groups.flatMap((g) => {
      const shown = g.lanes.slice(0, room);
      room -= shown.length;
      return [groupLine(g), ...shown.map((key) => laneLine(byKey.get(key)!, lim.progress))];
    }),
    ...(s.lanes.length > lim.lanes ? [`- ${more(s.lanes.length - lim.lanes)}`] : []),
  ] : ["- 없음"]);

  section(`대기 (${s.waits.length})`, s.waits.length ? [
    ...s.waits.slice(0, lim.waits).map((w) => {
      const fire = waitFireMs(w);
      const timeout = waitTimeoutMs(w);
      const when = fire !== null ? `${time(s, fire)}에 실행 (${left(fire, now)})`
        : timeout !== null ? `신호 대기, ${time(s, timeout)} 시한 (${left(timeout, now)})`
        : `조건: ${clip(w.until, 50)}`;
      return `- ${w.key}${w.machine ? machineMark(s, w.machine) : ""}: ${when}${w.note ? ` - ${clip(w.note, lim.progress)}` : ""}`;
    }),
    ...(s.waits.length > lim.waits ? [`- 외 ${s.waits.length - lim.waits}개`] : []),
  ] : ["- 없음"]);

  section("예약 작업", scheduleLines(s, now));
  section(`머신 (${(s.runners ?? []).length})`, (s.runners ?? []).flatMap(machineLines));

  const g = s.github;
  section("연결", [
    `- 수퍼바이저 하트비트: ${gatewayDetail(s.gateway)}`,
    `- GitHub: 저장소 ${g.repos.length}개 감시, 마지막 폴링 ${ago(g.lastPollAt, now)}${g.failures.length ? `, ${g.failures.length}개 실패` : ""}`,
    g.issueAuthors.length ? `- 이슈: 저장소 ${g.issueRepos.length}개 감시` : "- 이슈: 꺼짐 (신뢰 작성자 없음)",
    ...sourceLine(s, now, lim.kinds),
  ]);

  section(`활동 (최근 ${s.events.hours}시간)`, eventLines(s.events, lim.kinds));
  if (s.dataUsage !== undefined) section("데이터", [usageLine(s.dataUsage, now)]);
  return lines.join("\n");
};

/** Over the limit even at the tightest LIMITS row: drop whole lines from the end, never part of one. */
const bounded = (text: string): string => {
  if (text.length <= STATUS_MAX_CHARS) return text;
  const note = "(나머지 생략)";
  const lines = text.split("\n");
  let size = text.length;
  while (lines.length > 1 && size + note.length + 1 > STATUS_MAX_CHARS) size -= lines.pop()!.length + 1;
  const kept = lines.length === 1 ? [clip(lines[0]!, STATUS_MAX_CHARS - note.length - 1)] : lines;
  return [...kept, note].join("\n");
};

/** The first LIMITS row whose page 1 fits, and that text. */
const fit = (s: Status, more: More): { readonly text: string; readonly lim: Limits } => {
  for (const lim of LIMITS) {
    const text = build(s, lim, more);
    if (text.length <= STATUS_MAX_CHARS) return { text, lim };
  }
  const lim = LIMITS[LIMITS.length - 1]!;
  return { text: bounded(build(s, lim, more)), lim };
};

/** Plain text, at most STATUS_MAX_CHARS, in short titled sections. */
export const renderStatus = (s: Status): string => fit(s, plainMore).text;

/** Lane lines on pages 2+: progress clipped like the roomiest page 1, and a line never longer than this. */
const PAGE_PROGRESS = 120;
const PAGE_LINE_MAX = 300;
/** Room left on a page for its header and its "next" line. */
const PAGE_BODY_MAX = STATUS_MAX_CHARS - 120;

/**
 * The status as pages (the status panel's), each at most STATUS_MAX_CHARS: page 1 is renderStatus (the report with its first lanes) naming the
 * pages that hold the rest, and pages 2.. list the remaining lanes in order, as many as fit, under a short header.
 */
export const statusPages = (s: Status): string[] => {
  // Choose page 1's limits with the longest "more" line it can get, so the real one never pushes it over.
  const { lim } = fit(s, (hidden) => `외 ${hidden}개 (2-99999쪽)`);
  const ordered = groupedLanes(s);
  const rest = ordered.slice(lim.lanes);
  if (!rest.length) return [renderStatus(s)];
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let size = 0;
  // A runner's heading opens its group; a page that starts inside a group repeats it marked "continued".
  let prev = ordered[lim.lanes - 1]?.group.machine;
  for (const { lane, group } of rest) {
    const line = clip(laneLine(lane, PAGE_PROGRESS), PAGE_LINE_MAX);
    let head = group.machine !== prev ? groupLine(group) : undefined;
    if (chunk.length && size + line.length + 1 + (head ? head.length + 1 : 0) > PAGE_BODY_MAX) { chunks.push(chunk); chunk = []; size = 0; }
    if (!chunk.length && !head) head = `▸ ${machineTitle(group.machine, group.name)} 이어서`;
    if (head) { chunk.push(head); size += head.length + 1; }
    chunk.push(line);
    size += line.length + 1;
    prev = group.machine;
  }
  chunks.push(chunk);
  const total = chunks.length + 1;
  const now = time(s, Date.parse(s.at));
  const first = bounded(build(s, lim, (hidden) => `외 ${hidden}개 (${total > 2 ? `2-${total}` : "2"}쪽)`));
  return [first, ...chunks.map((lines, i) => [
    `도리 레인 · ${i + 2}/${total}쪽 · ${now}`,
    "",
    `■ 레인 (${s.lanes.length}) 이어서`,
    ...lines,
    ...(i + 2 < total ? ["", `다음: ${i + 3}쪽`] : []),
  ].join("\n"))];
};

/** One page of the status (1-based, `dori status --page N`); a page past the end says how many there are. */
export const statusPage = (s: Status, page: number): string => {
  const pages = statusPages(s);
  return pages[page - 1] ?? `도리 상태는 ${pages.length}쪽까지 있습니다. ${page}쪽은 없습니다.`;
};
