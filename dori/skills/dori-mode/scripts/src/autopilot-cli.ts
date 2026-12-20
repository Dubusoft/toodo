import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import {
  type AutopilotConfig, autopilotLaneKey, candidatesJson, type CandidatesReport, formatCandidates, type HostSummary, type Hosts, judgeAll,
  LAUNCH_ACTION, laneKeyOf, ledgerRows, ledgerState, OWNER_REF_UNVERIFIED_FIX, ownerRefFailureText, pendingReservations, type QuotaAccount,
  quotaAccountText, quotaSplit, type QuotaSummary, type Reason, REARM_ACTION, rearmedThrough, taskFingerprint, type ToodoTask, type Verdict,
} from "./autopilot.ts";
import { autopilotQuotaProviders, type ClaudeSkip, type ClaudeUsage, readUsage } from "./claude-quota.ts";
import { sharedQuotaLookup } from "./quota-cache.ts";
import { ageText, type QuotaCacheNote } from "./quota-presentation.ts";
import type { FlowDeps } from "./done-flow.ts";
import { OPEN_STATES, type OperationState, type OperationStore, plan, settleOperation } from "./operations.ts";
import { machinePin, planTask } from "./autopilot-plan.ts";
import { laneReportFile, missingLaneFiles } from "./lane-files.ts";
import { hostSummary, machineHosts } from "./launch-service.ts";
import { checkMachine, type WorkspaceHome } from "./placement.ts";
import { ToodoClient, ToodoUnreadable } from "./toodo-client.ts";
import { replaceFileAtomic } from "./durable-write.ts";
import { pendingBlockingDecisions, readDecisions } from "./decision-store.ts";
import { StateLockError } from "./state-lock.ts";
import { contractFixes } from "./autopilot-tick.ts";

/**
 * `dori autopilot` (lead-only): judges the planned toodo tasks marked for autopilot and reserves a launch. Nothing here
 * launches a lane, writes to toodo or merges: candidates only reads, launch writes and settles launch-attempt rows, rearm writes re-arm rows; the lead runs `start_task` and `dori launch` between the reservation and its
 * settle. The supervisor's autopilot tick (autopilot-tick.ts) runs the candidates judgment every `autopilot.tickSec`.
 * Autopilot is always on: a reservation needs only no pause; `pause` / `resume` set and clear the pause file.
 * With `autopilot.executor` on, the supervisor's executor (autopilot-executor.ts) owns reserve, launch and settle: `launch`
 * refuses to reserve, and refuses to settle a reservation an executor sequence owns, so one task never has two launchers.
 */

export const AUTOPILOT_USAGE = [
  "usage: dori autopilot candidates [--tasks 12,13] [--json]",
  "       dori autopilot launch <taskId> [--launched <laneKey> | --failed | --ambiguous] [--note TEXT]",
  "       dori autopilot rearm <taskId> [--note TEXT]",
  "       dori autopilot pause [--reason TEXT]",
  "       dori autopilot resume",
].join("\n");

// ---------------------------------------------------------------------------------------------------------------------
// Pause

/** The pause file: present while `dori autopilot pause` is in force. */
export const autopilotPausePath = (stateDir: string): string => join(stateDir, "autopilot-pause.json");

export type Pause = { readonly since: string; readonly reason: string | null };

/** The pause in force, or undefined. A file that cannot be parsed still pauses (since "?"): a brake fails closed. */
export const readPause = (path: string): Pause | undefined => {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { since: "?", reason: `pause file unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  try {
    const raw = JSON.parse(text) as { since?: unknown; reason?: unknown };
    return { since: typeof raw.since === "string" ? raw.since : "?", reason: typeof raw.reason === "string" ? raw.reason : null };
  } catch { return { since: "?", reason: null }; }
};

const pauseText = (p: Pause): string => `since ${p.since}${p.reason ? `: ${p.reason}` : ""}`;

/**
 * The hold file: present while a runner upgrade holds launches. Unlike a pause it expires on its own (`until`), so a
 * crashed upgrade never stops autopilot for good.
 */
export const autopilotHoldPath = (stateDir: string): string => join(stateDir, "autopilot-hold.json");

/** The launch lock every autopilot launch holds through its whole sequence, `lane.start` included. */
export const autopilotLaunchLockPath = (stateDir: string): string => join(stateDir, "autopilot-launch.lock.sqlite");

/** What stops launches: a pause, or a hold (the only one with `until`, epoch ms). */
export type LaunchStop = Pause & { readonly until?: number };

/**
 * Holds autopilot launches until `until` (epoch ms): a runner upgrade holds them so a runner restart never lands on a
 * `lane.start` in flight. Writing again renews the hold.
 */
export const holdAutopilot = (stateDir: string, reason: string, until: number, now: number): void => {
  const path = autopilotHoldPath(stateDir);
  mkdirSync(dirname(path), { recursive: true });
  replaceFileAtomic(path, `${JSON.stringify({ since: new Date(now).toISOString(), reason, until })}\n`, 0o666);
};

/** Lifts the hold; a missing file is fine. */
export const releaseAutopilotHold = (stateDir: string): void => { rmSync(autopilotHoldPath(stateDir), { force: true }); };

/**
 * What stops launches at `now`: the pause in force, else the hold next to the pause file while its `until` is ahead. A
 * missing, unparseable, until-less or expired hold is not in force: a hold always ends, so it never fails closed.
 */
export const readLaunchStop = (pauseFile: string, now: number): LaunchStop | undefined => {
  const pause = readPause(pauseFile);
  if (pause) return pause;
  try {
    const raw = JSON.parse(readFileSync(autopilotHoldPath(dirname(pauseFile)), "utf8")) as { since?: unknown; reason?: unknown; until?: unknown };
    if (typeof raw.until !== "number" || !(raw.until > now)) return undefined;
    return { since: typeof raw.since === "string" ? raw.since : "?", reason: typeof raw.reason === "string" ? raw.reason : null, until: raw.until };
  } catch { return undefined; }
};

const writePause = (path: string, pause: Pause): void => {
  mkdirSync(dirname(path), { recursive: true });
  replaceFileAtomic(path, `${JSON.stringify(pause)}\n`, 0o666);
};

/** The operation action of an executor sequence row (`toodo:<taskId>/autopilot-execute/<attempt>`). */
export const EXECUTE_ACTION = "autopilot-execute";

/** The hourly schedule job the supervisor's autopilot tick replaced; the supervisor removes it at startup. */
export const RECONCILE_JOB = "autopilot-reconcile";

/** The toodo reads autopilot needs; any failure throws (ToodoUnreadable from the real client). */
export type ToodoReader = {
  readonly tasksByIds: (ids: readonly number[]) => Promise<ToodoTask[]>;
  /** Planned tasks marked for autopilot, of every workspace. */
  readonly flaggedTasks: () => Promise<ToodoTask[]>;
  /** Why each checkable owner ref among `refs` fails (ToodoClient.ownerRefFailures); reads nothing when none is checkable. */
  readonly ownerRefFailures: (refs: readonly string[]) => Promise<ReadonlyMap<string, string>>;
};

/** What judging the candidates reads: toodo, the launch ledger, open lanes, quota and the host. */
export type JudgeDeps = {
  readonly config: AutopilotConfig;
  readonly store: OperationStore;
  /** autopilotPausePath of the state dir. */
  readonly pauseFile: string;
  /** Epoch ms now; a launch hold ends when it passes. */
  readonly now: () => number;
  readonly toodo: () => ToodoReader;
  /** Keys of open registry lanes. */
  readonly openLanes: () => Promise<ReadonlySet<string>>;
  /** The Toodo task of each open registry lane that names one, by lane key. */
  readonly laneTasks: () => Promise<ReadonlyMap<string, number>>;
  /** The ids of tasks with a pending blocking owner decision; a task in it holds `decision-open`. */
  readonly blockingDecisionTasks: () => ReadonlySet<number>;
  /**
   * Each readable account's highest 5h/7d use, of the provider serving the lanes' default model; must not throw (an
   * unreadable read is `{ readable: false }`).
   */
  readonly quota: () => Promise<QuotaSummary>;
  /** Where the tasks would launch and each of those machines' can-launch verdict and free slots; must not throw. */
  readonly hosts: (tasks: readonly HostTask[]) => Promise<TaskHosts>;
  /** Present: an unpaused judgment also checks each marked planned task's contract (CandidatesReport.contracts). */
  readonly contracts?: ContractDeps;
};

/** What checking a contract reads beyond the tasks: each workspace's guidelines and repository, and the lead's state dir. */
export type ContractDeps = {
  readonly stateDir: string;
  readonly toodo: () => Pick<ToodoClient, "guidelines" | "workspaceRepository">;
};

/**
 * What the launch of each marked planned task in `ids` would refuse in its contract, read as the executor plans it
 * (planTask) but without the repo's facts: its review reasons (approval-stale left out: re-approving is the lead's
 * review, not a broken contract), or `files-missing: <paths>` for the lead files its brief names that do not exist.
 * Reads each workspace's guidelines and repository once; tasks with nothing to tell are left out.
 */
const contractFindings = async (deps: ContractDeps, config: AutopilotConfig, tasks: ReadonlyMap<number, ToodoTask>, ids: readonly number[]): Promise<NonNullable<CandidatesReport["contracts"]>> => {
  const marked = ids.map((id) => tasks.get(id)).filter((t): t is ToodoTask => t !== undefined && t.autopilot && t.status === "planned");
  const reader = deps.toodo();
  const workspaces = new Map(await Promise.all([...new Set(marked.map((t) => t.workspaceId))].map(async (id) =>
    [id, await Promise.all([reader.guidelines(id), reader.workspaceRepository(id)])] as const)));
  return marked.flatMap((task) => {
    const [guidelines, workspaceRepository] = workspaces.get(task.workspaceId)!;
    const reportFile = laneReportFile(deps.stateDir, autopilotLaneKey(task.id, 1));
    const planned = planTask({ task, tasks, guidelines, config, workspaceRepository, reportFile });
    const missing = planned.kind === "ready" ? missingLaneFiles(deps.stateDir, planned.brief, reportFile) : [];
    const findings = planned.kind === "review" ? planned.reasons.filter((r) => r !== "approval-stale")
      : missing.length ? [`files-missing: ${missing.join(" ")}`] : [];
    return findings.length ? [{ taskId: task.id, findings }] : [];
  });
};

/** A task as placement sees it: its `machine:` pin and the workspace whose machine it may go to. */
export type HostTask = { readonly taskId: number; readonly machine?: string; readonly workspaceId?: number };

/** `ids` as HostTasks, from the tasks read (an id that was not read places like a task with no pin or workspace). */
const hostTasks = (tasks: ReadonlyMap<number, ToodoTask>, ids: readonly number[]): HostTask[] => ids.map((taskId) => {
  const task = tasks.get(taskId);
  const machine = task && machinePin(task);
  return { taskId, ...(machine ? { machine } : {}), ...(task ? { workspaceId: task.workspaceId } : {}) };
});

/** Each workspace's machine (WorkspaceHome) among `tasks`' workspaces; one that cannot be read, or names none, is left out. */
const workspaceHomes = async (client: ToodoClient, tasks: readonly HostTask[]): Promise<Map<number, WorkspaceHome>> => {
  const ids = [...new Set(tasks.flatMap((t) => (t.workspaceId === undefined ? [] : [t.workspaceId])))];
  const read = await Promise.all(ids.map(async (id) => { try { return await client.workspace(id); } catch { return undefined; } }));
  return new Map(ids.flatMap((id, i) => {
    const machine = read[i]?.machine?.trim();
    return machine ? [[id, { machine, repository: read[i]!.repository }] as const] : [];
  }));
};

/** Each task's target machines (most preferred first; a task not named targets `defaultMachine`) and their summaries. */
export type TaskHosts = {
  readonly defaultMachine: string;
  readonly machines: ReadonlyMap<string, HostSummary>;
  readonly targets: ReadonlyMap<number, readonly string[]>;
};

export type AutopilotDeps = JudgeDeps & {
  /** Takes the autopilot launch lock (waits for it); the result releases it. */
  readonly lock: () => Promise<() => void>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
};

/**
 * Each readable account with the highest used percentage over its 5h and 7d windows; unreadable without usage or with
 * no window at all. Skipped accounts (expired, failed, a read past the stale bound) do not count either way and are
 * only named. An account served from an older cached read (`cache.stale`) still counts and is named with its age.
 */
export const quotaSummary = (usage: ClaudeUsage | undefined, skipped: readonly ClaudeSkip[] = [], cache?: QuotaCacheNote, now = Date.now()): QuotaSummary => {
  const accounts: QuotaAccount[] = [];
  for (const a of usage?.accounts ?? []) {
    const pcts = [a.fiveHour?.usedPct, a.weekly?.usedPct].filter((p): p is number => typeof p === "number");
    if (pcts.length) accounts.push({ name: a.name, maxUsedPct: Math.max(...pcts) });
  }
  const named = skipped.length ? { skipped: skipped.map((s) => `${s.name} (${s.reason})`) } : {};
  const judged = new Set(accounts.map((a) => a.name));
  const stale = (cache?.stale ?? []).filter((s) => judged.has(s.name)).map((s) => `${s.name} (${ageText(now - s.at)})`);
  return accounts.length ? { readable: true, accounts, ...named, ...(stale.length ? { stale } : {}) } : { readable: false, ...named };
};

/** `work()` or `fallback` when it throws or takes longer than `ms`. */
export const within = async <T>(ms: number, work: () => Promise<T>, fallback: (why: string) => T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback(`no answer within ${ms} ms`)), ms); }),
    ]);
  } catch (e) {
    return fallback(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
};

const PROBE_MS = 15_000;

/** The quota read's deadline, the Usage panel's and `dori quota`'s: the lock wait plus the CLI token refresh fit. */
const QUOTA_PROBE_MS = 30_000;

/**
 * JudgeDeps over the live world: toodo-server, the registry's open lanes, the Claude quota and the can-launch check of
 * every machine a task's launch may be placed on (launch-service's machineHosts, without recording a launch verdict).
 * `dori autopilot` and the supervisor's tick share it. A task carries no repo or checkout, so it is placed like a launch
 * without one, the way the executor launches it: its `machine:` pin, else its workspace's machine (resolvePlacement), else
 * placement.defaultMachine, then the fallback machines. A workspace that cannot be read places as if it named no machine.
 */
export const liveJudgeDeps = (flow: Pick<FlowDeps, "ops" | "config" | "registry" | "tunables" | "clock">, store: OperationStore): JudgeDeps => ({
  config: flow.config.autopilot, store, pauseFile: autopilotPausePath(flow.config.stateDir), now: flow.clock.now,
  toodo: () => new ToodoClient(flow.tunables.toodoEvents),
  openLanes: async () => new Set((await flow.registry.open()).map((l) => l.key)),
  laneTasks: async () => new Map((await flow.registry.open()).flatMap((l) => l.task === undefined ? [] : [[l.key, l.task] as const])),
  blockingDecisionTasks: () => new Set(pendingBlockingDecisions(readDecisions(flow.config.stateDir).decisions, {}).flatMap((d) => d.task === undefined ? [] : [d.task])),
  quota: () => within(QUOTA_PROBE_MS, async () => {
    const read = await readUsage(sharedQuotaLookup(flow.config), flow.clock.now(), AbortSignal.timeout(QUOTA_PROBE_MS), autopilotQuotaProviders(flow.config).providers);
    return quotaSummary(read.usage, read.skipped, read.cache, flow.clock.now());
  }, (why) => ({ readable: false, skipped: [`quota read (${why})`] })),
  hosts: async (tasks) => {
    const { defaultMachine } = flow.config.placement;
    const probe = (machine: string) => within(PROBE_MS, async () => hostSummary(await checkMachine(flow.ops, flow.config, machine), flow.config.stateDir, flow.clock.now()), (why): HostSummary => ({ ok: false, reason: why }));
    try {
      const homes = await within(PROBE_MS, () => workspaceHomes(new ToodoClient(flow.tunables.toodoEvents), tasks), () => new Map<number, WorkspaceHome>());
      const inputs = tasks.map((t) => {
        const home = t.workspaceId === undefined ? undefined : homes.get(t.workspaceId);
        return { done: "", ...(t.machine ? { machine: t.machine } : {}), ...(home ? { home } : {}) };
      });
      const found = await machineHosts(flow, inputs, probe);
      return { defaultMachine, machines: found.machines, targets: new Map(tasks.map((t, i) => [t.taskId, found.targets[i]!])) };
    } catch (e) {
      return { defaultMachine, machines: new Map([[defaultMachine, { ok: false, reason: e instanceof Error ? e.message : String(e) }]]), targets: new Map() };
    }
  },
});

/** `found` with each machine's slots less the reservations waiting for it (pendingReservations). */
const slotted = (found: TaskHosts, pending: ReadonlyMap<string, number>): Hosts => ({
  machines: new Map([...found.machines].map(([m, h]) => [m, h.slots === undefined ? h : { ...h, slots: Math.max(0, h.slots - (pending.get(m) ?? 0)) }])),
  targets: (taskId) => found.targets.get(taskId) ?? [found.defaultMachine],
});

/** The free slots of every machine not held, summed (null when one has no pane limit), and each machine's when several. */
const slotsOf = (hosts: Hosts): Pick<CandidatesReport, "slots" | "machines"> => {
  const all = [...hosts.machines];
  const open = all.filter(([, h]) => h.ok);
  const slots = open.some(([, h]) => h.slots === undefined) ? null : open.reduce((sum, [, h]) => sum + h.slots!, 0);
  if (all.length < 2) return { slots };
  return { slots, machines: all.map(([machine, h]) => ({ machine, slots: h.ok ? h.slots ?? null : "hold" as const })) };
};

class UsageError extends Error {}

const FLAGS = {
  json: { type: "boolean" }, tasks: { type: "string" },
  launched: { type: "string" }, failed: { type: "boolean" }, ambiguous: { type: "boolean" }, note: { type: "string" },
  reason: { type: "string" },
} as const;
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  candidates: ["json", "tasks"], launch: ["launched", "failed", "ambiguous", "note"], rearm: ["note"], pause: ["reason"], resume: [],
};

const taskIds = (value: string | undefined): number[] => {
  const parts = (value ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length || parts.some((p) => !/^\d+$/.test(p))) throw new UsageError("--tasks must be a comma-separated list of toodo task ids");
  return [...new Set(parts.map(Number))];
};

type ReadTasks = { tasks: Map<number, ToodoTask>; ids: number[] };

/**
 * The marked planned tasks, `extraIds` and every dependency of them, plus the ids to judge (marked planned ones and
 * `extraIds`). Throws ToodoUnreadable when toodo cannot be read.
 */
const loadTasks = async (deps: JudgeDeps, extraIds: readonly number[]): Promise<ReadTasks> => {
  const tasks = new Map<number, ToodoTask>();
  const toodo = deps.toodo();
  for (const t of await toodo.flaggedTasks()) tasks.set(t.id, t);
  const extra = extraIds.filter((id) => !tasks.has(id));
  if (extra.length) for (const t of await toodo.tasksByIds(extra)) tasks.set(t.id, t);
  const missingDeps = [...tasks.values()].flatMap((t) => t.dependsOn).filter((id) => !tasks.has(id));
  if (missingDeps.length) for (const t of await toodo.tasksByIds(missingDeps)) tasks.set(t.id, t);
  return { tasks, ids: [...new Set([...[...tasks.values()].filter((t) => t.autopilot && t.status === "planned").map((t) => t.id), ...extraIds])] };
};

/** Why each failed owner ref of the marked planned tasks among `ids` fails (JudgeContext.ownerRefFailures). Throws ToodoUnreadable. */
const ownerRefFailures = (deps: JudgeDeps, { tasks, ids }: ReadTasks): Promise<ReadonlyMap<string, string>> =>
  deps.toodo().ownerRefFailures([...new Set(ids.flatMap((id) => {
    const task = tasks.get(id);
    return task?.autopilot && task.status === "planned" ? task.refs : [];
  }))]);

/** `owner-ref-unverified: <ref> (<why>)` for each failed owner ref of each task refused `owner-ref-unverified`. */
const ownerRefFindings = (verdicts: readonly Verdict[], tasks: ReadonlyMap<number, ToodoTask>, failures: ReadonlyMap<string, string>): NonNullable<CandidatesReport["contracts"]> =>
  verdicts.filter((v) => v.reasons.includes("owner-ref-unverified"))
    .map((v) => ({ taskId: v.taskId, findings: ownerRefFailureText(tasks.get(v.taskId)!.refs, failures).map((text) => `owner-ref-unverified: ${text}`) }));

/** loadTasks and the owner ref failures, or undefined after printing AUTOPILOT_TOODO_UNREADABLE when toodo cannot be read. */
const readTasks = async (deps: AutopilotDeps, extraIds: readonly number[]): Promise<(ReadTasks & { failures: ReadonlyMap<string, string> }) | undefined> => {
  try {
    const read = await loadTasks(deps, extraIds);
    return { ...read, failures: await ownerRefFailures(deps, read) };
  } catch (e) {
    if (!(e instanceof ToodoUnreadable)) throw e;
    deps.err(`AUTOPILOT_TOODO_UNREADABLE ${e.message}`);
    return undefined;
  }
};

/**
 * Judges every planned task marked for autopilot plus `extraIds`, subtracting pending reservations from host slots.
 * Quota and host are probed only when there is a task to judge. Throws ToodoUnreadable when toodo cannot be read.
 */
export const judgeCandidates = async (deps: JudgeDeps, extraIds: readonly number[] = []): Promise<CandidatesReport> => {
  const read = await loadTasks(deps, extraIds);
  const { tasks, ids } = read;
  const paused = readLaunchStop(deps.pauseFile, deps.now()) !== undefined;
  if (!ids.length) return { paused, slots: null, verdicts: [] };
  const failures = await ownerRefFailures(deps, read);
  const [openLanes, laneTasks, quota, found] = await Promise.all([deps.openLanes(), deps.laneTasks(), deps.quota(), deps.hosts(hostTasks(tasks, ids))]);
  const ledger = ledgerRows(deps.store);
  const hosts = slotted(found, pendingReservations(ledger, new Set([...openLanes, ...[...found.machines.values()].flatMap((h) => h.reservedKeys ?? [])]), found.defaultMachine));
  const verdicts = judgeAll({ tasks, ledger, openLanes, laneTasks, quota, hosts, config: deps.config, blockingDecisionTasks: deps.blockingDecisionTasks(), ownerRefFailures: failures }, ids);
  const { over, room } = quotaSplit(quota);
  const findings = new Map<number, string[]>();
  for (const c of [...ownerRefFindings(verdicts, tasks, failures), ...(deps.contracts && !paused ? await contractFindings(deps.contracts, deps.config, tasks, ids) : [])]) {
    findings.set(c.taskId, [...(findings.get(c.taskId) ?? []), ...c.findings]);
  }
  const contracts = [...findings].sort(([a], [b]) => a - b).map(([taskId, findings]) => ({ taskId, findings }));
  return {
    paused, ...slotsOf(hosts), verdicts, ...(contracts.length ? { contracts } : {}),
    ...(quota.skipped?.length ? { quotaSkipped: quota.skipped } : {}),
    ...(quota.stale?.length ? { quotaStale: quota.stale } : {}),
    ...(over.length ? { quotaOver: over.map(quotaAccountText), quotaRoom: room.map(quotaAccountText) } : {}),
  };
};

/**
 * Judges every planned task marked for autopilot plus `extraIds` and prints the report. Exit 1 with AUTOPILOT_TOODO_UNREADABLE when toodo cannot be read, since nothing can be judged.
 */
const candidates = async (deps: AutopilotDeps, json: boolean, extraIds: readonly number[]): Promise<number> => {
  let report: CandidatesReport;
  try { report = await judgeCandidates(deps, extraIds); } catch (e) {
    if (!(e instanceof ToodoUnreadable)) throw e;
    deps.err(`AUTOPILOT_TOODO_UNREADABLE ${e.message}`);
    return 1;
  }
  if (json) deps.out(JSON.stringify(candidatesJson(report), null, 2));
  else for (const line of formatCandidates(report)) deps.out(line);
  return 0;
};

/**
 * Reserves the next launch attempt of `taskId`; the caller must hold the launch lock. Re-reads toodo, the ledger, open lanes, quota and
 * the host, judges the task among every marked one (other tasks' reservations not running yet take a host slot each),
 * and only on LAUNCH writes the planned row with its lane key and the task's fingerprint (autopilot.ts taskFingerprint). Exit 1 with the verdict when it is not LAUNCH, and when a
 * pause is in force: before reading anything, and again right before the row (a pause may land during the reads).
 * `attempt` fixes the number when an execution already holds it (its earlier attempt ended before any reservation); else the ledger's last + 1.
 */
export const reserveAutopilot = async (deps: AutopilotDeps, taskId: number, attempt?: number): Promise<number> => {
  const refusePaused = (): boolean => {
    const stop = readLaunchStop(deps.pauseFile, deps.now());
    if (stop?.until !== undefined) {
      deps.err(`AUTOPILOT_LAUNCH_REFUSED #${taskId} held by a runner upgrade until ${new Date(stop.until).toISOString()}${stop.reason ? `: ${stop.reason}` : ""}`);
    } else if (stop) deps.err(`AUTOPILOT_LAUNCH_REFUSED #${taskId} paused ${pauseText(stop)} (dori autopilot resume lifts it)`);
    return stop !== undefined;
  };
  if (refusePaused()) return 1;
  const read = await readTasks(deps, [taskId]);
  if (!read) return 1;
  const ledger = ledgerRows(deps.store);
  const [openLanes, laneTasks, quota, found] = await Promise.all([deps.openLanes(), deps.laneTasks(), deps.quota(), deps.hosts(hostTasks(read.tasks, read.ids))]);
  const hosts = slotted(found, pendingReservations(ledger, new Set([...openLanes, ...[...found.machines.values()].flatMap((h) => h.reservedKeys ?? [])]), found.defaultMachine, taskId));
  const verdict = judgeAll({ tasks: read.tasks, ledger, openLanes, laneTasks, quota, hosts, config: deps.config, blockingDecisionTasks: deps.blockingDecisionTasks(), ownerRefFailures: read.failures }, read.ids)
    .find((v) => v.taskId === taskId)!;
  if (verdict.verdict !== "LAUNCH") {
    const owner = ownerRefFindings([verdict], read.tasks, read.failures)[0]?.findings ?? [];
    deps.err(`AUTOPILOT_LAUNCH_REFUSED #${taskId} ${verdict.verdict} ${verdict.reasons.join(", ")}${owner.length ? ` - ${owner.join("; ")}: ${OWNER_REF_UNVERIFIED_FIX}` : ""}`);
    return 1;
  }
  const number = attempt ?? ledgerState(ledger, taskId, openLanes).last + 1;
  const laneKey = autopilotLaneKey(taskId, number);
  // A reservation on the default machine names none, as rows written before machines were recorded.
  const machine = verdict.machine !== undefined && verdict.machine !== found.defaultMachine ? verdict.machine : undefined;
  if (refusePaused()) return 1;
  plan(deps.store, deps.now(), { lane: `toodo:${taskId}`, action: LAUNCH_ACTION, target: String(number), data: JSON.stringify({ laneKey, ...(machine ? { machine } : {}), fingerprint: taskFingerprint(read.tasks.get(taskId)!) }) });
  deps.out(`AUTOPILOT_RESERVED #${taskId} lane=${laneKey} attempt=${number}${machine ? ` machine=${machine}` : ""}`);
  return 0;
};

type Settle = { readonly state: Extract<OperationState, "verified" | "failed" | "ambiguous">; readonly laneKey?: string };

/** Settles the open reservation of `taskId`: launched (verified, its lane key must match), failed or ambiguous. */
const settle = (deps: AutopilotDeps, taskId: number, how: Settle, note: string | undefined): number => {
  const open = ledgerRows(deps.store).filter((op) => op.lane === `toodo:${taskId}` && OPEN_STATES.includes(op.state));
  const op = open.at(-1);
  if (!op) { deps.err(`AUTOPILOT_NO_RESERVATION #${taskId}`); return 1; }
  const reserved = laneKeyOf(op);
  if (how.laneKey !== undefined && how.laneKey !== reserved) {
    deps.err(`AUTOPILOT_LANE_MISMATCH #${taskId} reserved=${reserved ?? "?"} given=${how.laneKey}`);
    return 1;
  }
  const what = how.state === "verified" ? `launched ${reserved}` : how.state === "failed" ? "launch failed" : "launch outcome unknown";
  settleOperation(deps.store, deps.now(), op.id, how.state, note ? `${what}: ${note}` : what);
  deps.out(`AUTOPILOT_SETTLED #${taskId} attempt=${op.target} ${how.state} lane=${reserved ?? "?"}`);
  return 0;
};

/** `dori autopilot launch <taskId> [settle flag]`: reserve, or settle the reservation, holding the launch lock throughout. */
const launch = async (deps: AutopilotDeps, positionals: readonly string[], v: Record<string, unknown>): Promise<number> => {
  const [id, ...more] = positionals;
  if (id === undefined || more.length || !/^\d+$/.test(id)) throw new UsageError("autopilot launch takes one toodo task id");
  const settles: Settle[] = [
    ...(v.launched !== undefined ? [{ state: "verified" as const, laneKey: v.launched as string }] : []),
    ...(v.failed === true ? [{ state: "failed" as const }] : []),
    ...(v.ambiguous === true ? [{ state: "ambiguous" as const }] : []),
  ];
  if (settles.length > 1) throw new UsageError("--launched, --failed and --ambiguous exclude each other");
  const note = v.note as string | undefined;
  if (note !== undefined && !settles.length) throw new UsageError("--note goes with --launched, --failed or --ambiguous");
  const taskId = Number(id);
  if (deps.config.executor && !settles.length) {
    deps.err(`AUTOPILOT_LAUNCH_REFUSED #${taskId} executor-on: the supervisor's executor reserves and launches marked tasks (autopilot.executor)`);
    return 1;
  }
  const release = await deps.lock();
  try {
    // Checked under the lock: the executor opens its sequence row under the same lock before it reserves.
    if (deps.config.executor && deps.store.list({ lane: `toodo:${taskId}` }).some((op) => op.action === EXECUTE_ACTION)) {
      deps.err(`AUTOPILOT_LAUNCH_REFUSED #${taskId} executor-owned: the supervisor's executor settles this reservation`);
      return 1;
    }
    return settles[0] ? settle(deps, Number(id), settles[0], note) : await reserveAutopilot(deps, Number(id));
  } finally {
    release();
  }
};

/** What each HOLD reason waits on, for the rearm verdict. */
const HOLD_NEXT: Readonly<Partial<Record<Reason, string>>> = {
  waiting: "the task's wait has not ended (end_wait in Toodo, or it ends at its time)",
  paused: "autopilot is paused (dori autopilot resume)",
  "lane-live": "a lane for the task is still live",
  "quota-unreadable": "no account has a usable quota read",
  "quota-over-threshold": "every account is spent",
  "host-hold": "no host can take the lane yet",
  "no-slot": "every host slot is taken",
  "decision-open": "a blocking decision awaits the owner's answer",
};

/** The concrete step that clears each REFUSE reason, for the rearm verdict. */
const REFUSE_NEXT = (reason: Reason, taskId: number, attempt: number): string => {
  switch (reason) {
    case "not-planned": return `Toodo does not show the task planned, so it will not launch; pause it in Toodo (pause_task) to let attempt ${attempt} run`;
    case "task-missing": return "Toodo has no task with this id; check the id";
    case "not-flagged": return "the task is not marked for autopilot; mark it in Toodo";
    case "owner-ref-missing": case "criteria-missing": case "oracle-missing": case "experience-missing": return contractFixes([reason]);
    case "prerequisite-missing": return "a prerequisite is gone from Toodo; remove it with remove_dependency";
    case "prerequisite-open": return "complete the prerequisites first (or remove_dependency)";
    case "prerequisite-not-adopted": return "a prerequisite was concluded not adopted; remove_dependency if the task no longer needs it";
    case "cross-workspace-prerequisite": return "a prerequisite lives in another workspace; remove_dependency";
    case "already-attempted": return "the attempts so far still refuse it";
    case "ledger-ambiguous": return `settle the ambiguous launch attempt (dori autopilot launch ${taskId} --failed)`;
    case "retry-limit": return "the task failed too often in a row; ask the owner to rearm it again after fixing the cause";
    default: return reason;
  }
};

/**
 * `dori autopilot rearm <taskId>`, on the owner's word: the task's attempts so far (launch attempts and executor
 * sequences) stop refusing it, so once it judges LAUNCH again (e.g. its wait ended) its next launch is attempt n+1.
 * Writes one verified re-arm row covering the highest attempt number, under the launch lock; launches nothing and works
 * while paused. Refuses while an attempt still runs; re-arming again with no attempt since changes nothing. After the
 * REARMED line (exit 0 either way) it releases the lock and judges the task as the tick does: LAUNCH prints
 * AUTOPILOT_REARM_CANDIDATE, HOLD prints AUTOPILOT_REARM_HELD (it launches once the hold clears), both to out; REFUSE goes
 * to err as AUTOPILOT_REARM_NOT_CANDIDATE naming the fix; an unreadable task or a failed judge gives AUTOPILOT_REARM_UNCHECKED.
 */
const rearm = async (deps: AutopilotDeps, positionals: readonly string[], note: string | undefined): Promise<number> => {
  const [id, ...more] = positionals;
  if (id === undefined || more.length || !/^\d+$/.test(id)) throw new UsageError("autopilot rearm takes one toodo task id");
  const taskId = Number(id);
  const release = await deps.lock();
  let last: number;
  try {
    const ledger = ledgerRows(deps.store);
    const state = ledgerState(ledger, taskId, await deps.openLanes());
    const executions = deps.store.list({ lane: `toodo:${taskId}` }).filter((op) => op.action === EXECUTE_ACTION);
    if (state.live || executions.some((op) => OPEN_STATES.includes(op.state))) {
      deps.err(`AUTOPILOT_REARM_REFUSED #${taskId} lane-live: an attempt is still running`);
      return 1;
    }
    last = Math.max(state.last, ...executions.map((op) => Number(op.target)));
    if (last === 0) { deps.err(`AUTOPILOT_REARM_NOTHING #${taskId}: no launch attempt to re-arm`); return 1; }
    const already = last <= rearmedThrough(ledger, taskId);
    if (!already) {
      const why = note?.trim();
      const row = plan(deps.store, deps.now(), { lane: `toodo:${taskId}`, action: REARM_ACTION, target: String(last), data: JSON.stringify(why ? { note: why } : {}) });
      settleOperation(deps.store, deps.now(), row.id, "verified", why ? `re-armed: ${why}` : "re-armed");
    }
    deps.out(`AUTOPILOT_REARMED #${taskId} through=${last} next=${autopilotLaneKey(taskId, last + 1)}${already ? " (already)" : ""}`);
  } finally {
    release();
  }
  // Judged after the lock is released: the judge probes quota and hosts for up to 15 s.
  try {
    const verdict = (await judgeCandidates(deps, [taskId])).verdicts.find((v) => v.taskId === taskId);
    if (verdict === undefined) throw new Error("the judge returned no verdict for the task");
    const reasons = verdict.reasons.join(",");
    if (verdict.verdict === "LAUNCH") deps.out(`AUTOPILOT_REARM_CANDIDATE #${taskId} LAUNCH: attempt ${last + 1} launches on the next autopilot pass`);
    else if (verdict.verdict === "HOLD") deps.out(`AUTOPILOT_REARM_HELD #${taskId} HOLD ${reasons}: ${verdict.reasons.map((r) => HOLD_NEXT[r] ?? r).join("; ")}; attempt ${last + 1} launches on its own once the hold clears`);
    else deps.err(`AUTOPILOT_REARM_NOT_CANDIDATE #${taskId} REFUSE ${reasons}: ${[...new Set(verdict.reasons.map((r) => REFUSE_NEXT(r, taskId, last + 1)))].join("; ")}, then run dori autopilot rearm ${taskId} again to see the verdict`);
  } catch (e) {
    deps.err(`AUTOPILOT_REARM_UNCHECKED #${taskId} ${e instanceof Error ? e.message : String(e)}`);
  }
  return 0;
};

/**
 * `dori autopilot pause`: new reservations refuse until `resume`; running lanes go on. Pausing twice keeps the first.
 * The file is written first, so every later check refuses; then the launch lock is taken once, so the reserve or
 * executor launch already holding it (past its last pause check) has finished before this answers. Exit 1 when that
 * lock stays busy: the pause is in force, but the launch under way may still start its lane.
 */
const pause = async (deps: AutopilotDeps, reason: string | undefined): Promise<number> => {
  const current = readPause(deps.pauseFile);
  const next: Pause = current ?? { since: new Date(deps.now()).toISOString(), reason: reason?.trim() || null };
  if (!current) writePause(deps.pauseFile, next);
  deps.out(`AUTOPILOT_PAUSED ${pauseText(next)}${current ? " (already paused)" : ""}`);
  try { (await deps.lock())(); } catch (e) {
    if (!(e instanceof StateLockError)) throw e;
    deps.err("AUTOPILOT_PAUSE_UNSETTLED a launch under way still holds the launch lock and may start its lane; run pause again to confirm it finished");
    return 1;
  }
  return 0;
};

/** `dori autopilot resume`: lifts the pause. */
const resume = (deps: AutopilotDeps): number => {
  if (!readPause(deps.pauseFile)) { deps.out("AUTOPILOT_NOT_PAUSED"); return 0; }
  rmSync(deps.pauseFile, { force: true });
  deps.out("AUTOPILOT_RESUMED");
  return 0;
};

/** `dori autopilot <sub> ...`; returns the exit code (2 on a usage error). */
export const autopilotMain = async (args: readonly string[], deps: AutopilotDeps): Promise<number> => {
  try {
    let parsed;
    try { parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true, options: FLAGS }); }
    catch (e) { throw new UsageError(e instanceof Error ? e.message : String(e)); }
    const [sub = "", ...extra] = parsed.positionals;
    const allowed = ALLOWED[sub];
    if (!allowed) throw new UsageError(sub ? `unknown subcommand ${sub}` : "a subcommand is required");
    const stray = Object.keys(parsed.values).filter((f) => !allowed.includes(f));
    if (stray.length) throw new UsageError(`${stray.map((f) => `--${f}`).join(", ")} is not an option of autopilot ${sub}`);
    const v = parsed.values as Record<string, unknown>;
    if (sub === "launch") return await launch(deps, extra, v);
    if (sub === "rearm") return await rearm(deps, extra, v.note as string | undefined);
    if (extra.length) throw new UsageError(`autopilot ${sub} takes no arguments`);
    if (sub === "pause") return await pause(deps, v.reason as string | undefined);
    if (sub === "resume") return resume(deps);
    const extraIds = v.tasks === undefined ? [] : taskIds(v.tasks as string);
    return await candidates(deps, v.json === true, extraIds);
  } catch (e) {
    if (e instanceof UsageError) { deps.err(`${e.message}\n${AUTOPILOT_USAGE}`); return 2; }
    if (e instanceof TypeError || e instanceof ToodoUnreadable) { deps.err(`AUTOPILOT_FAILED ${e.message}`); return 1; }
    throw e;
  }
};
