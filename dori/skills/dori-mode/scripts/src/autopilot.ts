import { createHash } from "node:crypto";

import { blogCheck } from "./autopilot-blog.ts";
import { oracleCheck } from "./autopilot-oracle.ts";
import { isRecord } from "./guards.ts";
import { LAUNCH_ACTION, OPEN_STATES, type Operation, type OperationStore, REARM_ACTION, settleOperation } from "./operations.ts";
import { redactSecrets } from "./redact.ts";
import type { Lane } from "./registry.ts";
import type { Wait } from "./waits.ts";
import { QUOTA_PROVIDER_IDS } from "./quota-providers.ts";

/**
 * Autopilot core: the pure selection predicate over toodo tasks the owner marked for autopilot (toodo's
 * `autopilot` field) and the launch ledger, plus slot assignment against the host guard. Autopilot is always on: a
 * marked task that judges LAUNCH may run unless `dori autopilot pause` is in force.
 * Nothing here performs I/O beyond the given OperationStore, launches a lane or mutates toodo; callers read toodo, the
 * registry, quota and the host guard and pass plain data in.
 *
 * Rows:
 * - launch attempt (written by `dori autopilot launch`): lane `toodo:<taskId>`, action `autopilot-launch`, target
 *   `<attempt number>`, data `{ laneKey, machine?, fingerprint }` (fingerprint: taskFingerprint of the task as reserved;
 *   absent on rows written before it was recorded); planned while reserved, then verified, failed or ambiguous. When its lane
 *   closes, settleLaneOutcome adds `outcome` to the data: `done` (state verified) or `failed` (state failed), with
 *   `followUp: "due"` (the unfinished-task reminder may still name it; markFollowedUp sets `sent` once it did). After the
 *   close the supervisor's Toodo follow-up adds `toodo` (markLaneToodo): what it recorded on the task, written once.
 *   An attempt the executor stopped before launching only because a prerequisite was open is settled failed with
 *   `released: "prerequisite-open"` (releaseAttempt): it counts as no attempt, so the task launches again once its
 *   prerequisites are done.
 * - re-arm (written by `dori autopilot rearm` on the owner's word): lane `toodo:<taskId>`, action `autopilot-rearm`,
 *   target `<the highest attempt number it covers>`, state verified, data `{ note? }`. Attempts it covers no longer refuse
 *   the task, so its next launch is attempt n+1.
 * The owner's word also reaches the predicate through the Toodo task itself (ownerSignal): a task paused after its latest
 * attempt holds, and once a wait set after that pause ends, the attempt counts as covered without a re-arm row. A task
 * with no attempt left to judge holds the same way when it was paused after it was marked for autopilot or re-armed.
 * When the owner ends a lane of the task, its latest attempt gets `ownerEndedAt` (ms, markOwnerEnd). Only the owner
 * releases such an attempt: marking the task for autopilot again covers it, and a changed contract does not.
 * Any other failed attempt is also covered once the task's contract changed since its reservation (its description, refs
 * other than `lane:` or criteria no longer match the row's fingerprint), up to AUTO_RETRY_LIMIT attempts since the
 * owner's last re-arm: the cause of the failure was fixed, so autopilot retries it by itself.
 */

export { LAUNCH_ACTION, REARM_ACTION };
/** A task ref naming the owner's word that marked it, e.g. `owner:discord:<channel>/<message>`. */
export const OWNER_REF = /^owner:\S+$/;

/**
 * Where a checkable owner ref points: a Toodo chat message (that must be in `channel` or `thread` when the form names one),
 * a thread that must hold at least one owner message, or `invalid` for a value starting with `toodo` in no known form.
 * The same grammar warns when the task is written: server/src/mcp/tools/autopilot-contract.ts.
 */
type OwnerRefTarget =
  | { readonly kind: "message"; readonly message: number; readonly channel?: number; readonly thread?: number }
  | { readonly kind: "thread"; readonly thread: number }
  | { readonly kind: "invalid" };

const ID = "([1-9]\\d*)";
const OWNER_REF_FORMS: readonly { readonly pattern: RegExp; readonly target: (ids: number[]) => OwnerRefTarget }[] = [
  { pattern: new RegExp(`^toodo:channel/${ID}/${ID}$`), target: ([channel, message]) => ({ kind: "message", message: message!, channel: channel! }) },
  { pattern: new RegExp(`^toodo:thread/${ID}/${ID}$`), target: ([thread, message]) => ({ kind: "message", message: message!, thread: thread! }) },
  { pattern: new RegExp(`^toodo[:/]${ID}$`), target: ([message]) => ({ kind: "message", message: message! }) },
  { pattern: new RegExp(`^toodo:thread/${ID}$`), target: ([thread]) => ({ kind: "thread", thread: thread! }) },
];

/**
 * The target of an owner ref whose value (after `owner:`) is `toodo` or starts with `toodo:` or `toodo/`; undefined for
 * any other ref, which cannot be checked (e.g. `owner:discord:<channel>/<message>`) and counts as present as it is.
 */
export const ownerRefTarget = (ref: string): OwnerRefTarget | undefined => {
  if (!OWNER_REF.test(ref)) return undefined;
  const value = ref.slice("owner:".length);
  if (value !== "toodo" && !value.startsWith("toodo:") && !value.startsWith("toodo/")) return undefined;
  for (const form of OWNER_REF_FORMS) {
    const ids = form.pattern.exec(value)?.slice(1).map(Number);
    if (ids?.every(Number.isSafeInteger)) return form.target(ids);
  }
  return { kind: "invalid" };
};

/** The why of a checkable owner ref in no known form. */
export const OWNER_REF_INVALID = "not a Toodo chat message ref";

/** A Toodo chat message as an owner ref check reads it (toodo's `get_chat_message`). */
export type OwnerRefMessage = { readonly id: number; readonly channelId: number; readonly threadId: number | null; readonly author: string };

/**
 * Why `message` (null: toodo has no such message) does not check out for a message target, else undefined: it must be
 * written by the owner (author `user`) and lie in the channel or thread the ref names.
 */
export const ownerMessageWhy = (target: Extract<OwnerRefTarget, { kind: "message" }>, message: OwnerRefMessage | null): string | undefined => {
  const id = target.message;
  if (message === null) return `message ${id} does not exist`;
  if (message.author !== "user") return `message ${id} is from the ${message.author}, not the owner`;
  if (target.channel !== undefined && message.channelId !== target.channel) return `message ${id} is not in channel ${target.channel}`;
  if (target.thread !== undefined && message.threadId !== target.thread) return `message ${id} is not in thread ${target.thread}`;
  return undefined;
};

/**
 * Whether a task's owner word is unverified: it has owner refs and every one of them is checkable and failed (in
 * `failures`, ref -> why). One ref that checks out, or one that cannot be checked, is enough.
 */
export const ownerWordUnverified = (refs: readonly string[], failures: ReadonlyMap<string, string>): boolean => {
  const owner = refs.filter((ref) => OWNER_REF.test(ref));
  return owner.length > 0 && owner.every((ref) => failures.has(ref));
};

/** Each failed owner ref of `refs` as `<ref> (<why>)`. */
export const ownerRefFailureText = (refs: readonly string[], failures: ReadonlyMap<string, string>): string[] =>
  refs.filter((ref) => failures.has(ref)).map((ref) => `${ref} (${failures.get(ref)})`);

/** What the lead does about `owner-ref-unverified`. */
export const OWNER_REF_UNVERIFIED_FIX =
  "point the owner: ref at the owner's message with update_task, e.g. owner:toodo:channel/1/42 for the line `INBOUND toodo:channel/1 42 owner ...`";

/** The toodo-server task fields the predicate reads (camelCase, as `list_tasks` / `get_task` return them). */
export type ToodoTask = {
  readonly id: number;
  readonly workspaceId: number;
  readonly title: string;
  readonly description: string;
  readonly status: "planned" | "in_progress" | "in_review" | "done";
  readonly resolution: "merged" | "completed" | "not_adopted" | null;
  readonly dependsOn: readonly number[];
  readonly refs: readonly string[];
  readonly criteria: readonly { readonly id: number; readonly text: string; readonly kind: string; readonly target?: string }[];
  /** `until` in seconds; a waiting in-progress task reads status planned with this set. */
  readonly wait: { readonly until: number; readonly status: string } | null;
  /** Marked for autopilot in toodo. */
  readonly autopilot: boolean;
  /** Seconds: since when it is marked; absent while it is not. */
  readonly autopilotAt?: number;
  /** Seconds: when the owner pressed Resume on the paused task; absent when nobody did or its status moved since. */
  readonly resumeRequestedAt?: number;
  /** `YYYY-MM-DD`, or null when the task has no due date. */
  readonly dueDate: string | null;
  /** Seconds: the latest move back to `planned` after work started (a pause, a wait's pause or a reopen); null when none since the latest start. */
  readonly pausedAt: number | null;
  /** The reason recorded with the move that `pausedAt` names; absent when none. */
  readonly pausedReason?: string;
  /** Seconds: when a wait was last set on the task (the progress note toodo records with `wait_task`); null when never. */
  readonly waitSetAt: number | null;
  /** Seconds: the latest completion (`milestones.completedAt`), unless the task was reopened after it; absent when none. */
  readonly completedAt?: number;
  /** What a finished task concluded; absent when it records nothing. */
  readonly completionNote?: string;
  /**
   * The task's notes, oldest first; absent when it has none. The lane brief carries the `decision` ones but those
   * `closed`: replaced or withdrawn. `byOwner`: the owner made the decision.
   */
  readonly notes?: readonly { readonly kind: string; readonly body: string; readonly closed?: true; readonly byOwner?: true }[];
};

// ---------------------------------------------------------------------------------------------------------------------
// Config

export type AutopilotConfig = {
  /** Supervisor execution is opt-in; false keeps the lead's manual launch flow. */
  readonly executor: boolean;
  readonly mergeBase: string;
  /** Seconds between the supervisor's autopilot ticks. */
  readonly tickSec: number;
  /** Seconds a quota read is reused by every caller (judge, `dori quota`, `/quota`) before the endpoints are read again. */
  readonly quotaCacheSec: number;
  /** The quota provider whose accounts are judged (QUOTA_PROVIDER_IDS); absent: the one serving defaultModel (autopilotQuotaProviders). */
  readonly quotaProvider?: string;
};

const TICK_SEC_MIN = 30;
const TICK_SEC_MAX = 3600;
const QUOTA_CACHE_SEC_MIN = 30;
const QUOTA_CACHE_SEC_MAX = 900;

export const DEFAULT_AUTOPILOT: AutopilotConfig = {
  executor: false,
  mergeBase: "dev", tickSec: 300, quotaCacheSec: 90,
};

/**
 * Keys read as nothing so an older config still loads: the bundle design's, `mode` (autopilot is always on; `dori
 * setup` removes it, see config-schema.ts), `quotaMaxUsedPct` (an account counts as spent only at 100%), and
 * `quotaUnreadable` / `crossWorkspacePrereqs` (each had one value: unreadable quota holds, a cross-workspace prerequisite refuses),
 * and `threadChannel` (lanes no longer get a Discord thread).
 */
const REMOVED_KEYS: ReadonlySet<string> = new Set(["workspaces", "bundleExpiryDays", "wip", "wipCap", "attemptCap", "onRevoke", "mode", "quotaMaxUsedPct", "quotaUnreadable", "crossWorkspacePrereqs", "threadChannel"]);

/**
 * The config's `autopilot` (absent: DEFAULT_AUTOPILOT; each key optional). Throws TypeError naming the key on an
 * unknown key or an invalid value. A removed key is ignored and named through `warn`.
 */
export const parseAutopilotConfig = (raw: unknown, warn: (line: string) => void = () => {}): AutopilotConfig => {
  if (raw === undefined) return DEFAULT_AUTOPILOT;
  if (!isRecord(raw)) throw new TypeError("autopilot must be an object");
  const known = new Set([...Object.keys(DEFAULT_AUTOPILOT), "quotaProvider"]);
  const removed = Object.keys(raw).filter((key) => REMOVED_KEYS.has(key));
  for (const key of Object.keys(raw)) if (!known.has(key) && !REMOVED_KEYS.has(key)) throw new TypeError(`autopilot.${key} is not a known key`);
  // An unknown provider is ignored rather than fatal: the judge falls back to defaultModel's provider, as before the key.
  const quotaProvider = raw.quotaProvider;
  const providerOk = typeof quotaProvider === "string" && QUOTA_PROVIDER_IDS.includes(quotaProvider);
  const ignored = [
    ...(removed.length ? [`autopilot.${removed.join(", autopilot.")} no longer apply and are ignored`] : []),
    ...(quotaProvider === undefined || providerOk ? [] : [`autopilot.quotaProvider ${JSON.stringify(quotaProvider)} is not one of ${QUOTA_PROVIDER_IDS.join(", ")} and is ignored`]),
  ];
  if (ignored.length) warn(ignored.join("; "));
  const pick = <T>(key: keyof AutopilotConfig, ok: (v: unknown) => boolean, what: string): T => {
    const v = raw[key];
    if (v === undefined) return DEFAULT_AUTOPILOT[key] as T;
    if (!ok(v)) throw new TypeError(`autopilot.${key} must be ${what}, not ${JSON.stringify(v)}`);
    return v as T;
  };
  return {
    executor: pick<boolean>("executor", (v) => typeof v === "boolean", "a boolean"),
    mergeBase: pick<string>("mergeBase", (v) => typeof v === "string" && v.trim() !== "" && v === v.trim(), "a branch name"),
    tickSec: pick<number>("tickSec", (v) => Number.isInteger(v) && (v as number) >= TICK_SEC_MIN && (v as number) <= TICK_SEC_MAX,
      `an integer from ${TICK_SEC_MIN} to ${TICK_SEC_MAX}`),
    quotaCacheSec: pick<number>("quotaCacheSec", (v) => Number.isInteger(v) && (v as number) >= QUOTA_CACHE_SEC_MIN && (v as number) <= QUOTA_CACHE_SEC_MAX,
      `an integer from ${QUOTA_CACHE_SEC_MIN} to ${QUOTA_CACHE_SEC_MAX}`),
    ...(providerOk ? { quotaProvider } : {}),
  };
};

// ---------------------------------------------------------------------------------------------------------------------
// Ledger

/**
 * The task's contract as a short stable hash: its trimmed description, its refs sorted without the `lane:` refs
 * start_task adds, and its criteria in order as [kind, text, target]. A failed attempt whose task no longer matches the
 * fingerprint recorded at its reservation is retried (ledgerState).
 */
export const taskFingerprint = (task: ToodoTask): string =>
  createHash("sha256").update(JSON.stringify([
    task.description.trim(),
    [...task.refs].filter((ref) => !ref.startsWith("lane:")).sort(),
    task.criteria.map((c) => [c.kind, c.text, c.target ?? null]),
  ])).digest("hex").slice(0, 16);

/** Attempts since the owner's last re-arm after which a changed contract no longer releases a failed attempt by itself. */
export const AUTO_RETRY_LIMIT = 3;

/**
 * What the owner did to a task since `since` (ms: its latest attempt, see ledgerState), as Toodo shows it: `paused`
 * when the task was paused (or reopened) back to planned since then and no wait was set after that pause, `waiting`
 * while a wait set after the pause runs, `released` once that wait has ended (its next launch runs again); undefined
 * when it was not paused since.
 */
type OwnerSignal = "paused" | "waiting" | "released";

const ownerSignal = (task: ToodoTask, since: number): OwnerSignal | undefined => {
  if (task.pausedAt === null || task.pausedAt * 1000 < since) return undefined;
  if (task.waitSetAt === null || task.waitSetAt < task.pausedAt) return "paused";
  return task.wait !== null ? "waiting" : "released";
};

/**
 * Whether the owner marked `task` for autopilot again after ending its lane at `endedAt` (ms), with no pause since. The
 * end took the mark off, so a mark from the same second is a new one.
 */
const markedAgain = (task: ToodoTask, endedAt: number): boolean =>
  task.autopilotAt !== undefined && task.autopilotAt >= Math.floor(endedAt / 1000) && task.autopilotAt >= (task.pausedAt ?? 0);

/** Whether the owner asked to resume `task` since `since` (ms: its latest attempt); a later one needs a new request. */
const resumeRequested = (task: ToodoTask, since: number): boolean =>
  task.resumeRequestedAt !== undefined && task.resumeRequestedAt * 1000 >= since;

/** Starts the reason of the executor's own pause of a task it started for lane `laneKey` but launched nothing for. */
export const notStartedReason = (laneKey: string): string => `Autopilot ${laneKey} did not start: `;

/**
 * Whether the latest pause of `task` only waits for its prerequisites, so nobody has to resume it: toodo-server's own
 * pause when an unfinished prerequisite was added (`Waiting on #<id> ...`, which the blocker note written with it tells
 * from a person's reason that reads alike), or the executor's pause of one of `attempts` it released (attemptReleased).
 */
const prerequisitePause = (task: ToodoTask, attempts: readonly Operation[]): boolean => {
  const reason = task.pausedReason;
  if (reason === undefined) return false;
  if (reason.startsWith("Waiting on #")) {
    const body = `Paused: waiting on ${reason.slice("Waiting on ".length)}`;
    return task.notes?.some((note) => note.kind === "blocker" && note.body === body) ?? false;
  }
  return attempts.some((op) => attemptReleased(op) && reason.startsWith(notStartedReason(laneKeyOf(op) ?? "")));
};

/**
 * `through` is the highest attempt number the owner covered: by a re-arm, or the latest attempt once ownerSignal,
 * markedAgain or resumeRequested released it. `attempts` and `ambiguous` count only the attempts above it; `live` counts every attempt;
 * `last` is the highest attempt number taken or covered (0: none), so the next attempt is `last + 1`. `signal` is
 * ownerSignal against the latest attempt above the re-arm, or without one against the task's mark for autopilot or its
 * re-arm (`released` too when markedAgain or resumeRequested), present only when the task was given and it has one.
 * `changed` is set when that latest attempt failed and the task's contract changed since its reservation, so it counts
 * as covered (`through` is its number); `retryLimit` when the contract changed but AUTO_RETRY_LIMIT attempts were taken
 * since the last re-arm and the owner released none of them, so it stays uncovered.
 */
type LedgerState = {
  readonly attempts: number; readonly last: number; readonly through: number; readonly ambiguous: boolean; readonly live: boolean;
  readonly signal?: OwnerSignal; readonly changed?: true; readonly retryLimit?: true;
};

/** Every ledger row in the store: launch attempts and re-arms. */
export const ledgerRows = (store: OperationStore): Operation[] =>
  store.list().filter((op) => (op.action === LAUNCH_ACTION || op.action === REARM_ACTION) && op.lane.startsWith("toodo:"));

const rearmsOf = (rows: readonly Operation[], taskId: number): Operation[] =>
  rows.filter((op) => op.action === REARM_ACTION && op.lane === `toodo:${taskId}`);

/** The highest attempt number a re-arm of `taskId` covers, 0 when it was never re-armed. */
export const rearmedThrough = (rows: readonly Operation[], taskId: number): number =>
  Math.max(0, ...rearmsOf(rows, taskId).map((op) => Number(op.target)));

/** When `taskId` was last re-armed (ms), 0 when it never was. */
const rearmedAt = (rows: readonly Operation[], taskId: number): number =>
  Math.max(0, ...rearmsOf(rows, taskId).map((op) => op.at));

const rowsOf = (rows: readonly Operation[], taskId: number): Operation[] =>
  rows.filter((op) => op.action === LAUNCH_ACTION && op.lane === `toodo:${taskId}`);

/** The lane key of a task's launch attempt: deterministic, so the reservation names its lane before it exists. */
export const autopilotLaneKey = (taskId: number, attempt: number): string => `ap-${taskId}-${attempt}`;

/** Whether an autopilot attempt launched the lane: its key is one of its own task's attempts. */
export const isAutopilotLane = (lane: { readonly key: string; readonly task?: number }): boolean =>
  lane.task !== undefined && new RegExp(`^ap-${lane.task}-\\d+$`).test(lane.key);

export const laneKeyOf = (op: Operation): string | undefined => {
  try {
    const data = JSON.parse(op.data ?? "") as unknown;
    return isRecord(data) && typeof data.laneKey === "string" ? data.laneKey : undefined;
  } catch { return undefined; }
};

/** The task id of the launch attempt reserved for `laneKey` (its ledger row names the lane), else undefined. */
export const reservedTaskOf = (rows: readonly Operation[], laneKey: string): number | undefined => {
  const op = rows.find((row) => row.action === LAUNCH_ACTION && row.lane.startsWith("toodo:") && laneKeyOf(row) === laneKey);
  const id = op ? Number(op.lane.slice("toodo:".length)) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

/**
 * The keys of `lanes` that still run for their task. One whose task's result is handed over only stays open for its
 * owner: its task may run again meanwhile, and counts as any task whose lane ended.
 */
export const laneRuns = (lanes: readonly Lane[]): Set<string> => new Set(lanes.filter((l) => !l.finished).map((l) => l.key));

/** A row still running: open (planned/attempted), or verified with its laneKey an open registry lane. */
const rowLive = (op: Operation, openLanes: ReadonlySet<string>): boolean => {
  if (OPEN_STATES.includes(op.state)) return true;
  if (op.state !== "verified") return false;
  const key = laneKeyOf(op);
  return key !== undefined && openLanes.has(key);
};

/** The task fingerprint recorded at a launch attempt's reservation (`data.fingerprint`), else undefined (a row written before it was recorded). */
const fingerprintOf = (op: Operation): string | undefined => {
  try {
    const data = JSON.parse(op.data ?? "") as unknown;
    return isRecord(data) && typeof data.fingerprint === "string" ? data.fingerprint : undefined;
  } catch { return undefined; }
};

/**
 * Whether the executor released this launch attempt (`data.released`): it stopped before any lane launched only because a
 * prerequisite of the task was still open, so the attempt counts as no attempt (ledgerState) and the task launches again
 * by itself once its prerequisites are done.
 */
export const attemptReleased = (op: Operation): boolean => {
  try {
    const data = JSON.parse(op.data ?? "") as unknown;
    return isRecord(data) && data.released === "prerequisite-open";
  } catch { return false; }
};

/** When the owner ended a lane of the task after launch attempt `op` (`data.ownerEndedAt`, ms), else undefined. */
export const ownerEndedAtOf = (op: Operation): number | undefined => {
  try {
    const data = JSON.parse(op.data ?? "") as unknown;
    return isRecord(data) && typeof data.ownerEndedAt === "number" ? data.ownerEndedAt : undefined;
  } catch { return undefined; }
};

/** The data of launch attempt `op` marked released (attemptReleased), keeping the rest of it. */
export const releaseAttempt = (op: Operation): string => {
  let data: unknown;
  try { data = JSON.parse(op.data ?? ""); } catch { data = undefined; }
  return JSON.stringify({ ...(isRecord(data) ? data : {}), released: "prerequisite-open" });
};

/** The machine a launch attempt was reserved on (`data.machine`), else undefined (a row written before it was recorded). */
const reservedMachineOf = (op: Operation): string | undefined => {
  try {
    const data = JSON.parse(op.data ?? "") as unknown;
    return isRecord(data) && typeof data.machine === "string" ? data.machine : undefined;
  } catch { return undefined; }
};

/**
 * Reservations of other tasks not running as a lane yet (open rows whose laneKey is no open lane), by the machine each
 * was reserved on (`defaultMachine` for a row that names none): each takes one slot of that machine that its pane count
 * does not show.
 */
export const pendingReservations = (rows: readonly Operation[], openLanes: ReadonlySet<string>, defaultMachine: string, exceptTaskId?: number): Map<string, number> => {
  const pending = new Map<string, number>();
  for (const op of rows) {
    if (op.action !== LAUNCH_ACTION || (exceptTaskId !== undefined && op.lane === `toodo:${exceptTaskId}`) || !OPEN_STATES.includes(op.state)) continue;
    const key = laneKeyOf(op);
    if (key !== undefined && openLanes.has(key)) continue;
    const machine = reservedMachineOf(op) ?? defaultMachine;
    pending.set(machine, (pending.get(machine) ?? 0) + 1);
  }
  return pending;
};

/** A stable key for local autopilot state that can change without a toodo event. */
export const autopilotLocalStateKey = (store: OperationStore, openLanes: ReadonlySet<string>): string =>
  JSON.stringify([
    [...openLanes].sort(),
    store.list({ states: OPEN_STATES })
      .filter((op) => op.action === LAUNCH_ACTION && op.lane.startsWith("toodo:"))
      .map((op) => `${op.id}:${op.state}`).sort(),
    ledgerRows(store).filter((op) => op.action === REARM_ACTION).map((op) => op.id).sort(),
  ]);

/**
 * The lines settleLaneOutcome returns. A done one asks the lead to complete the task unless the supervisor did
 * (task-finish.ts rewrites it `toodo=done`); a failed one goes to the owner with the task's blocker recorded.
 */
export const LANE_DONE_EVENT = "AUTOPILOT_LANE_DONE";
export const LANE_FAILED_EVENT = "AUTOPILOT_LANE_FAILED";
export const isLaneOutcomeLine = (line: string): boolean => line.startsWith(`${LANE_DONE_EVENT} `) || line.startsWith(`${LANE_FAILED_EVENT} `);
/** The journal id of a lane's outcome line: one per lane, so a close resumed after a crash announces it once. */
export const laneOutcomeEventId = (laneKey: string): string => `autopilot-outcome:${laneKey}`;

const outcomeOf = (op: Operation): unknown => {
  try { const data = JSON.parse(op.data ?? "") as unknown; return isRecord(data) ? data.outcome : undefined; } catch { return undefined; }
};

const doneOutcomeLine = (op: Operation, laneKey: string): string => {
  const task = op.lane.slice("toodo:".length);
  return `${LANE_DONE_EVENT} #${task} lane=${laneKey} attempt=${op.target}: complete toodo task #${task}`;
};

/** Rebuilds an already settled outcome for a pending supervisor close, without rewriting the attempt. */
export const settledDoneOutcome = (store: OperationStore, laneKey: string): string | undefined => {
  const op = laneAttempt(store, laneKey);
  return op && outcomeOf(op) === "done" ? doneOutcomeLine(op, laneKey) : undefined;
};

/**
 * Settles the launch attempt whose lane `laneKey` just closed, once. A close with `failed` set (cancelled: the lane did
 * not start, was given up, or its Done can never hold) settles the row `failed`; any other close (every Done signal held,
 * its PR merged) marks it done. Returns the line for the lead, or undefined when no launch attempt names the lane (not an
 * autopilot lane), the row already has an outcome, or the launch itself was settled failed or ambiguous. A failed task
 * is not relaunched as it is: the predicate holds or refuses it until the owner covers the attempt (a re-arm, or a pause
 * and then a wait that ends) or its contract changes (ledgerState `changed`, up to AUTO_RETRY_LIMIT attempts). `quiet` is
 * for a lane its owner ended (lane-end.ts): the lead gets no line and no later reminder of it.
 */
export const settleLaneOutcome = (store: OperationStore, now: number, laneKey: string, failed?: string, quiet = false): string | undefined => {
  const op = ledgerRows(store).find((row) => laneKeyOf(row) === laneKey);
  if (!op || outcomeOf(op) !== undefined || op.state === "failed" || op.state === "ambiguous") return undefined;
  const data = JSON.stringify({
    ...(JSON.parse(op.data ?? "{}") as Record<string, unknown>), outcome: failed === undefined ? "done" : "failed", ...(quiet ? {} : { followUp: "due" }),
  });
  if (failed === undefined) {
    store.put({ ...op, state: "verified", detail: `lane ${laneKey} closed done`, data, updatedAt: now });
    return doneOutcomeLine(op, laneKey);
  }
  const taskId = op.lane.slice("toodo:".length);
  const why = redactSecrets(failed.replace(/\s+/g, " ").trim()).slice(0, 200);
  const head = `#${taskId} lane=${laneKey} attempt=${op.target}`;
  store.put({ ...op, state: "failed", detail: `lane ${laneKey} closed without finishing${why ? `: ${why}` : ""}`, data, updatedAt: now });
  if (quiet) return undefined;
  return `${LANE_FAILED_EVENT} ${head}${why ? ` ${why}` : ""}: tell the owner; autopilot retries it once the task's description, refs or criteria change (up to ${AUTO_RETRY_LIMIT} attempts since the last re-arm)`;
};

/** The launch attempt whose lane is `laneKey`, else undefined (not an autopilot lane). */
export const laneAttempt = (store: OperationStore, laneKey: string): Operation | undefined =>
  ledgerRows(store).find((row) => laneKeyOf(row) === laneKey);

/** What the supervisor recorded on the Toodo task of an attempt's closed lane (`data.toodo`), else undefined. */
export const toodoMarkOf = (op: Operation): string | undefined => {
  try {
    const data = JSON.parse(op.data ?? "") as unknown;
    return isRecord(data) && typeof data.toodo === "string" ? data.toodo : undefined;
  } catch { return undefined; }
};

/**
 * Records on the launch attempt of `laneKey` what the supervisor wrote to its Toodo task when the lane closed (e.g.
 * `done`, `blocked`): the terminal mark that keeps a resumed or repeated close from writing to the task or telling the
 * lead again. Returns false when the lane has no attempt or the mark is already there.
 */
export const markLaneToodo = (store: OperationStore, now: number, laneKey: string, mark: string): boolean => {
  const op = laneAttempt(store, laneKey);
  if (!op || toodoMarkOf(op) !== undefined) return false;
  // Found by the laneKey in its data, so the data is a JSON object.
  const data = JSON.parse(op.data ?? "{}") as Record<string, unknown>;
  store.put({ ...op, data: JSON.stringify({ ...data, toodo: mark }), updatedAt: now });
  return true;
};

/**
 * Records on the latest launch attempt of `taskId`, if it has one, that the owner ended a lane of the task at `now`,
 * whether the attempt launched that lane or a manual start did.
 */
export const markOwnerEnd = (store: OperationStore, now: number, taskId: number): void => {
  const op = rowsOf(ledgerRows(store), taskId).sort((a, b) => Number(b.target) - Number(a.target))[0];
  if (!op) return;
  store.put({ ...op, data: JSON.stringify({ ...(JSON.parse(op.data ?? "{}") as Record<string, unknown>), ownerEndedAt: now }) });
};

/** A task whose autopilot lane closed at least the follow-up window ago while the task is still not done (autopilot-tick.ts unfinishedLine). */
export type UnfinishedAttempt = {
  readonly taskId: number; readonly laneKey: string; readonly attempt: number; readonly outcome: "done" | "failed";
  readonly mark: string | undefined; readonly status: ToodoTask["status"];
};

const followUpOf = (op: Operation): unknown => {
  try { const data = JSON.parse(op.data ?? "") as unknown; return isRecord(data) ? data.followUp : undefined; } catch { return undefined; }
};

/**
 * Marks the launch attempt of `laneKey` as reminded (`data.followUp: "sent"`), keeping the rest of its data, so the
 * unfinished-task reminder names a lane at most once. Returns false when the lane has no attempt or is not due.
 */
export const markFollowedUp = (store: OperationStore, now: number, laneKey: string): boolean => {
  const op = laneAttempt(store, laneKey);
  if (!op || followUpOf(op) !== "due") return false;
  // Found by the laneKey in its data, so the data is a JSON object.
  const data = JSON.parse(op.data ?? "{}") as Record<string, unknown>;
  store.put({ ...op, data: JSON.stringify({ ...data, followUp: "sent" }), updatedAt: now });
  return true;
};

/**
 * Each task's latest launch attempt whose lane closed (it has an outcome) at least `afterMs` before `now` (its last
 * update) and whose follow-up is still due (`data.followUp: "due"`: rows settled before the reminder existed lack it and
 * are never named, rows already reminded say `sent`), with its lane key no open lane, no newer attempt and no re-arm
 * covering it: the candidates of unfinishedAttempts.
 */
export const closedAttempts = (rows: readonly Operation[], openLanes: ReadonlySet<string>, now: number, afterMs: number): Operation[] => {
  const latest = new Map<string, Operation>();
  for (const op of rows) {
    if (op.action !== LAUNCH_ACTION) continue;
    const prev = latest.get(op.lane);
    if (!prev || Number(op.target) > Number(prev.target)) latest.set(op.lane, op);
  }
  return [...latest.values()].filter((op) => {
    const key = laneKeyOf(op);
    const outcome = outcomeOf(op);
    return (outcome === "done" || outcome === "failed") && followUpOf(op) === "due" && key !== undefined && !openLanes.has(key) && now - op.updatedAt >= afterMs &&
      Number(op.target) > rearmedThrough(rows, Number(op.lane.slice("toodo:".length)));
  });
};

/**
 * The closedAttempts whose Toodo task (in `tasks`) is not done and not held: not on a Toodo wait, not paused by the owner
 * after the lane closed (ownerSignal against the attempt's last update; the supervisor's own pause at the close comes
 * before that update and does not hold it), and not in `heldTaskIds` (tasks an open dori wait names, waitedTaskIds).
 * A task missing from `tasks` is skipped.
 */
export const unfinishedAttempts = (
  rows: readonly Operation[], tasks: ReadonlyMap<number, ToodoTask>, openLanes: ReadonlySet<string>, now: number, afterMs: number,
  heldTaskIds: ReadonlySet<number>,
): UnfinishedAttempt[] =>
  closedAttempts(rows, openLanes, now, afterMs).flatMap((op) => {
    const taskId = Number(op.lane.slice("toodo:".length));
    const task = tasks.get(taskId);
    if (!task || task.status === "done" || task.wait !== null || heldTaskIds.has(taskId)) return [];
    if (ownerSignal(task, op.updatedAt + 1) !== undefined) return [];
    return [{ taskId, laneKey: laneKeyOf(op)!, attempt: Number(op.target), outcome: outcomeOf(op) as "done" | "failed", mark: toodoMarkOf(op), status: task.status }];
  });

const WAITED_TASK = /(?:(?<![\w#])#|(?<![\w-])toodo:)(\d+)(?!\d)|(?<![\w-])ap-(\d+)-\d+(?!\d)/g;

/**
 * The Toodo task ids the open dori waits (no outcome yet) name in their key or note, as `#<n>`, `toodo:<n>` or an
 * autopilot lane key `ap-<n>-<attempt>`: tasks the owner or the lead is waiting on, which the unfinished reminder skips.
 */
export const waitedTaskIds = (waits: readonly Pick<Wait, "key" | "note" | "outcome">[]): Set<number> => {
  const ids = new Set<number>();
  for (const w of waits) {
    if (w.outcome !== undefined) continue;
    for (const m of `${w.key} ${w.note}`.matchAll(WAITED_TASK)) ids.add(Number(m[1] ?? m[2]));
  }
  return ids;
};

/** The latest attempt of `taskId` above its last re-arm; a released one (attemptReleased) does not count. */
const latestAttempt = (rows: readonly Operation[], taskId: number): Operation | undefined => {
  const rearmed = rearmedThrough(rows, taskId);
  return rowsOf(rows, taskId).filter((op) => !attemptReleased(op) && Number(op.target) > rearmed)
    .sort((a, b) => Number(b.target) - Number(a.target))[0];
};

/**
 * The ledger of `taskId`. With its Toodo `task`, the latest attempt is covered when it failed and the task's contract
 * changed since its reservation (below AUTO_RETRY_LIMIT attempts since the re-arm; this wins over the supervisor's own
 * pause of a cancelled lane's task), when the owner asked to resume the task after it (resumeRequested), or when a
 * pause and an ended wait followed it (ownerSignal). Once the owner ended the task's lane, a changed contract no longer
 * covers it; marking the task for autopilot again does (markedAgain). With no attempt above the re-arm, the owner's
 * latest word to run the task (its mark for autopilot or the re-arm) stands in for the attempt, so a pause after it
 * holds until the owner resumes the task; a pause that only waits for prerequisites (prerequisitePause) does not.
 */
export const ledgerState = (rows: readonly Operation[], taskId: number, openLanes: ReadonlySet<string>, task?: ToodoTask): LedgerState => {
  const all = rowsOf(rows, taskId);
  // A released attempt (attemptReleased) launched nothing: it is not counted or judged, but its number stays taken.
  const mine = all.filter((op) => !attemptReleased(op));
  const rearmed = rearmedThrough(rows, taskId);
  const latest = latestAttempt(rows, taskId);
  const endedAt = latest && ownerEndedAtOf(latest);
  const fingerprint = task && latest?.state === "failed" && endedAt === undefined ? fingerprintOf(latest) : undefined;
  const changed = fingerprint !== undefined && taskFingerprint(task!) !== fingerprint;
  const overLimit = changed && Number(latest!.target) - rearmed >= AUTO_RETRY_LIMIT;
  const released = changed && !overLimit;
  const again = task !== undefined && endedAt !== undefined && markedAgain(task, endedAt);
  const since = latest?.at ?? Math.max((task?.autopilotAt ?? 0) * 1000, rearmedAt(rows, taskId));
  const requested = task !== undefined && resumeRequested(task, since);
  const judged = task && !released && (latest !== undefined || !prerequisitePause(task, all));
  const signal = again || requested ? "released" : judged ? ownerSignal(task, since) : undefined;
  const through = latest && (released || signal === "released") ? Number(latest.target) : rearmed;
  const retryLimit = overLimit && signal !== "released";
  const counted = mine.filter((op) => Number(op.target) > through);
  return {
    attempts: counted.length, last: Math.max(through, ...all.map((op) => Number(op.target))), through,
    ambiguous: counted.some((op) => op.state === "ambiguous"), live: mine.some((op) => rowLive(op, openLanes)),
    ...(signal ? { signal } : {}), ...(released ? { changed: true } : {}), ...(retryLimit ? { retryLimit: true } : {}),
  };
};

/**
 * The attempt that used up the owner's resume request on planned `task`: it ended before the task started, which would
 * have cleared the request, so the request covers no attempt anymore and the judge never launches for it. Undefined
 * without a request, and while the task still runs or launches by itself.
 */
export const spentResume = (rows: readonly Operation[], task: ToodoTask, openLanes: ReadonlySet<string>): Operation | undefined => {
  if (task.resumeRequestedAt === undefined) return undefined;
  const ledger = ledgerState(rows, task.id, openLanes, task);
  return ledger.live || ledger.attempts === 0 ? undefined : latestAttempt(rows, task.id);
};

// ---------------------------------------------------------------------------------------------------------------------
// Predicate

export type VerdictKind = "LAUNCH" | "HOLD" | "REFUSE";

export const REFUSE_REASONS = [
  "not-flagged", "owner-ref-missing", "owner-ref-unverified", "criteria-missing", "oracle-missing", "experience-missing", "task-missing", "not-planned", "prerequisite-missing",
  "prerequisite-open", "cross-workspace-prerequisite", "already-attempted", "ledger-ambiguous",
  "retry-limit",
] as const;
export const HOLD_REASONS = ["waiting", "paused", "lane-live", "quota-unreadable", "quota-over-threshold", "host-hold", "no-slot", "decision-open"] as const;
export type Reason = (typeof REFUSE_REASONS)[number] | (typeof HOLD_REASONS)[number];

export type Verdict = {
  readonly taskId: number;
  readonly verdict: VerdictKind;
  readonly reasons: readonly Reason[];
  /** LAUNCH from judgeAll: the machine whose slot the task took. */
  readonly machine?: string;
  /**
   * Open prerequisites (not done-and-satisfied, same workspace, present in tasks) whose refs include one of the task's
   * own `owner:` refs: siblings of one owner request chained without a real prerequisite relation. Only a flag; the
   * verdict does not change. Absent when none.
   */
  readonly siblingChain?: readonly number[];
};

/** One readable Claude account and the highest used percentage over its 5h and 7d windows. */
export type QuotaAccount = { readonly name: string; readonly maxUsedPct: number };

/**
 * `accounts` are the readable Claude accounts (non-empty when `readable`); `skipped` names the accounts left out of the
 * judgment as "name (reason)".
 */
export type QuotaSummary = {
  readonly readable: boolean;
  readonly accounts?: readonly QuotaAccount[];
  readonly skipped?: readonly string[];
  /** Accounts judged on a read older than the quota cache TTL, as "name (age)"; still readable up to STALE_READ_MAX_MS. */
  readonly stale?: readonly string[];
};

/**
 * The readable accounts split by use: `over` has a spent window (100% used), `room` has every window below 100%. omo
 * moves a lane off an account that hits its usage limit, so one account with room is enough to launch.
 */
export const quotaSplit = (quota: QuotaSummary): { over: QuotaAccount[]; room: QuotaAccount[] } => {
  const accounts = quota.accounts ?? [];
  return { over: accounts.filter((a) => a.maxUsedPct >= 100), room: accounts.filter((a) => a.maxUsedPct < 100) };
};

/** "default (100%)". */
export const quotaAccountText = (a: QuotaAccount): string => `${a.name} (${a.maxUsedPct}%)`;
/**
 * One machine's `dori can-launch` verdict; `slots` is how many more lanes its pane limit allows (absent when the pane
 * limit is off, so nothing caps the count).
 */
export type HostSummary = {
  readonly ok: boolean; readonly reason?: string; readonly slots?: number;
  /** Keys already charged to slots by shared admission, so autopilot does not charge them again. */
  readonly reservedKeys?: readonly string[];
};

/**
 * The machines the judged tasks would launch on: each one's summary (its slots already less the reservations waiting
 * for it), and each task's target machines, most preferred first (where its launch is placed, then the fallbacks a
 * movable placement may take).
 */
export type Hosts = {
  readonly machines: ReadonlyMap<string, HostSummary>;
  readonly targets: (taskId: number) => readonly string[];
};

/** Hosts of one machine every task targets. */
export const singleHost = (host: HostSummary, machine = "local"): Hosts => ({ machines: new Map([[machine, host]]), targets: () => [machine] });

export type JudgeContext = {
  /** Tasks returned by toodo, keyed by id, including every dependency. */
  readonly tasks: ReadonlyMap<number, ToodoTask>;
  /** Launch-attempt rows (ledgerRows). */
  readonly ledger: readonly Operation[];
  /** Keys of open registry lanes. */
  readonly openLanes: ReadonlySet<string>;
  /** The Toodo task each open lane that names one works on (the registry lane's `task`), by lane key. */
  readonly laneTasks: ReadonlyMap<string, number>;
  /** Each readable Claude account's highest 5h/7d use. */
  readonly quota: QuotaSummary;
  readonly hosts: Hosts;
  readonly config: AutopilotConfig;
  /** Ids of tasks with a pending blocking owner decision (pendingBlockingDecisions); such a task holds `decision-open`. */
  readonly blockingDecisionTasks: ReadonlySet<number>;
  /**
   * Each checkable owner ref (ownerRefTarget) of the judged tasks that does not name an owner's chat message, with why
   * (e.g. `message 99 does not exist`); a task whose owner refs all fail refuses `owner-ref-unverified`.
   */
  readonly ownerRefFailures: ReadonlyMap<string, string>;
};

type JudgeInput = JudgeContext & { readonly taskId: number };

const REFUSE_SET: ReadonlySet<string> = new Set(REFUSE_REASONS);
const ORDER: readonly Reason[] = [...REFUSE_REASONS, ...HOLD_REASONS];

/**
 * Whether the task's ref `lane:<key>` names a lane still running for it: the lane is open and works on this task or on
 * none named. An open lane that works on another task (its registry `task`, else the autopilot reservation it was
 * launched for) is that task's, e.g. the lane whose finding the task was written from.
 */
const laneRefLive = (input: JudgeInput, key: string): boolean => {
  if (!input.openLanes.has(key)) return false;
  const owner = input.laneTasks.get(key) ?? reservedTaskOf(input.ledger, key);
  return owner === undefined || owner === input.taskId;
};

/** A dependency counts as satisfied once it is done, whatever its resolution (merged, completed, or not adopted). */
export const depSatisfied = (dep: ToodoTask): boolean => dep.status === "done";

const verdictOf = (taskId: number, found: ReadonlySet<Reason>, siblingChain: readonly number[] = []): Verdict => {
  const reasons = ORDER.filter((r) => found.has(r));
  const verdict: VerdictKind = reasons.some((r) => REFUSE_SET.has(r)) ? "REFUSE" : reasons.length > 0 ? "HOLD" : "LAUNCH";
  return { taskId, verdict, reasons, ...(siblingChain.length > 0 ? { siblingChain } : {}) };
};

/**
 * Judges one task on its own (no slot assignment; judgeAll adds that). Every failing reason is collected; the verdict
 * is REFUSE if any reason is a refusal, else HOLD if any reason holds, else LAUNCH. Reasons come in REFUSE_REASONS then
 * HOLD_REASONS order. Any earlier launch attempt that is not covered refuses. The owner covers it with a re-arm, by
 * resuming the paused task in the app, or by
 * pausing the task and then setting a wait: paused without a wait it holds `paused`, while that wait runs it holds
 * `waiting`, and once the wait ends it judges afresh as attempt n+1. After ending the task's lane, the owner covers the
 * attempt by marking the task for autopilot again. Any other failed attempt is also covered by itself once the
 * task's description, refs or criteria change (the cancelled close paused the task, so it reads planned), and the task
 * judges afresh as attempt n+1; after AUTO_RETRY_LIMIT attempts since the last re-arm such a change refuses
 * `retry-limit` instead, until the owner re-arms it.
 */
export const judge = (input: JudgeInput): Verdict => {
  const { taskId, tasks, config } = input;
  const found = new Set<Reason>();
  const task = tasks.get(taskId);
  const siblingChain: number[] = [];

  if (!task) found.add("task-missing");
  else {
    if (!task.autopilot) found.add("not-flagged");
    if (!task.refs.some((ref) => OWNER_REF.test(ref))) found.add("owner-ref-missing");
    else if (ownerWordUnverified(task.refs, input.ownerRefFailures)) found.add("owner-ref-unverified");
    if (task.criteria.length === 0) found.add("criteria-missing");
    if (oracleCheck(task).missing.length > 0) found.add("oracle-missing");
    const blog = blogCheck(task);
    if (blog.applies && !blog.recorded) found.add("experience-missing");
    if (task.wait !== null) found.add("waiting");
    else if (task.status !== "planned") found.add("not-planned");
    if (task.refs.some((ref) => ref.startsWith("lane:") && laneRefLive(input, ref.slice("lane:".length)))) found.add("lane-live");
    for (const depId of new Set(task.dependsOn)) {
      const dep = tasks.get(depId);
      if (!dep) { found.add("prerequisite-missing"); continue; }
      if (dep.workspaceId !== task.workspaceId) found.add("cross-workspace-prerequisite");
      if (!depSatisfied(dep)) {
        found.add("prerequisite-open");
        if (dep.workspaceId === task.workspaceId && dep.refs.some((ref) => OWNER_REF.test(ref) && task.refs.includes(ref))) siblingChain.push(depId);
      }
    }
  }

  const ledger = ledgerState(input.ledger, taskId, input.openLanes, task);
  if (ledger.live) found.add("lane-live");
  else if (ledger.signal === "paused") found.add("paused");
  // `waiting` (the task's wait, above) holds it until the wait ends and releases the attempt.
  else if (ledger.attempts > 0 && ledger.signal !== "waiting") found.add("already-attempted");
  if (ledger.ambiguous) found.add("ledger-ambiguous");
  if (ledger.retryLimit) found.add("retry-limit");
  if (input.blockingDecisionTasks.has(taskId)) found.add("decision-open");

  if (!input.quota.readable) found.add("quota-unreadable");
  else if (quotaSplit(input.quota).room.length === 0) found.add("quota-over-threshold");
  if (!input.hosts.targets(taskId).some((machine) => input.hosts.machines.get(machine)?.ok)) found.add("host-hold");

  return verdictOf(taskId, found, siblingChain);
};

/** Launch order among LAUNCH tasks: a due date first (earliest first), then ascending id. */
const launchOrder = (tasks: ReadonlyMap<number, ToodoTask>) => (a: number, b: number): number => {
  const da = tasks.get(a)?.dueDate ?? null;
  const db = tasks.get(b)?.dueDate ?? null;
  if (da !== db) {
    if (da === null) return 1;
    if (db === null) return -1;
    return da < db ? -1 : 1;
  }
  return a - b;
};

/**
 * Judges `taskIds` (ascending by id), then assigns free slots machine by machine: in launch order each LAUNCH task takes
 * a slot of its first target machine that is not held and has one left, and keeps LAUNCH naming that `machine`; a task
 * none of whose targets has a slot left HOLDs `no-slot`. A machine without `slots` never runs out.
 */
export const judgeAll = (ctx: JudgeContext, taskIds: readonly number[]): Verdict[] => {
  const verdicts = [...new Set(taskIds)].sort((a, b) => a - b).map((taskId) => judge({ ...ctx, taskId }));
  const free = new Map([...ctx.hosts.machines].map(([machine, h]) => [machine, h.slots ?? Number.POSITIVE_INFINITY]));
  const placed = new Map<number, string>();
  for (const taskId of verdicts.filter((v) => v.verdict === "LAUNCH").map((v) => v.taskId).sort(launchOrder(ctx.tasks))) {
    const machine = ctx.hosts.targets(taskId).find((m) => ctx.hosts.machines.get(m)?.ok && (free.get(m) ?? 0) > 0);
    if (machine === undefined) continue;
    free.set(machine, free.get(machine)! - 1);
    placed.set(taskId, machine);
  }
  return verdicts.map((v) => {
    if (v.verdict !== "LAUNCH") return v;
    const machine = placed.get(v.taskId);
    return machine === undefined ? verdictOf(v.taskId, new Set<Reason>(["no-slot"])) : { ...v, machine };
  });
};

// ---------------------------------------------------------------------------------------------------------------------
// Output

export type CandidatesReport = {
  /** `dori autopilot pause` is in force: nothing launches. */
  readonly paused: boolean;
  /** Free slots of every machine not held, summed; null when one of them has the pane limit off. */
  readonly slots: number | null;
  /** Each target machine's free slots (null: no pane limit) or `hold`; present only when the tasks target two or more. */
  readonly machines?: readonly { readonly machine: string; readonly slots: number | null | "hold" }[];
  readonly verdicts: readonly Verdict[];
  /** Claude accounts the quota read left out, as "name (reason)"; absent when none was. */
  readonly quotaSkipped?: readonly string[];
  /** Accounts judged on a stale read (a 429 fallback or a backoff), as "name (age)"; absent when none was. */
  readonly quotaStale?: readonly string[];
  /** When an account is spent: the spent accounts and the ones with room, as "name (pct%)". */
  readonly quotaOver?: readonly string[];
  readonly quotaRoom?: readonly string[];
  /**
   * Marked planned tasks whose launch would refuse their contract: `owner-ref-unverified: <ref> (<why>)` for each failed
   * owner ref of a task refused `owner-ref-unverified`, and, unpaused with JudgeDeps `contracts`, the contract-ref review
   * reasons or `files-missing: <paths>`. Absent when nothing was found; never part of a verdict's reasons.
   */
  readonly contracts?: readonly { readonly taskId: number; readonly findings: readonly string[] }[];
};

/** The quota notes a report may carry, in output order: header label and CandidatesReport key (quotaOver is followed by quotaRoom). */
const QUOTA_NOTES = [["quota-skipped", "quotaSkipped"], ["quota-stale", "quotaStale"], ["quota-over", "quotaOver"]] as const;

/** Text output of `dori autopilot candidates`: a header line and one line per verdict, or AUTOPILOT_NO_CANDIDATES. */
export const formatCandidates = (report: CandidatesReport): string[] => {
  if (report.verdicts.length === 0) return ["AUTOPILOT_NO_CANDIDATES"];
  const quota = QUOTA_NOTES.filter(([, key]) => report[key]?.length)
    .map(([label, key]) => ` ${label}: ${report[key]!.join(", ")}${key === "quotaOver" ? ` quota-room: ${report.quotaRoom?.length ? report.quotaRoom.join(", ") : "none"}` : ""}`).join("");
  return [
    `AUTOPILOT${report.paused ? " paused: nothing launches" : ""} slots=${report.slots ?? "unlimited"}${report.machines ? ` machines=${report.machines.map((m) => `${m.machine}:${m.slots ?? "unlimited"}`).join(",")}` : ""} candidates=${report.verdicts.length}${quota}`,
    ...report.verdicts.map((v) => `AUTOPILOT_CANDIDATE #${v.taskId} ${v.verdict} ${v.verdict === "LAUNCH" ? `would-launch${report.machines && v.machine ? ` machine=${v.machine}` : ""}` : v.reasons.join(", ")}${v.siblingChain ? ` sibling-chain: ${v.siblingChain.map((id) => `#${id}`).join(",")} (same owner: ref; remove_dependency unless the task needs their result)` : ""}${findingsText(report, v.taskId)}`),
  ];
};

const findingsOf = (report: CandidatesReport, taskId: number): readonly string[] | undefined =>
  report.contracts?.find((c) => c.taskId === taskId)?.findings;

/** ` - <findings>` of the task's contract findings, else empty. */
const findingsText = (report: CandidatesReport, taskId: number): string => {
  const findings = findingsOf(report, taskId);
  return findings ? ` - ${findings.join("; ")}` : "";
};

/** The `--json` shape of `dori autopilot candidates`. */
export const candidatesJson = (report: CandidatesReport) => ({
  paused: report.paused,
  slots: report.slots,
  ...(report.machines ? { machines: report.machines } : {}),
  candidates: report.verdicts.map((v) => {
    const findings = findingsOf(report, v.taskId);
    return { taskId: v.taskId, verdict: v.verdict, reasons: v.reasons, ...(report.machines && v.machine ? { machine: v.machine } : {}), ...(v.siblingChain ? { siblingChain: v.siblingChain } : {}), ...(findings ? { findings } : {}) };
  }),
  ...Object.fromEntries(QUOTA_NOTES.filter(([, key]) => report[key]?.length)
    .flatMap(([, key]): [string, unknown][] => key === "quotaOver" ? [[key, report[key]], ["quotaRoom", report.quotaRoom ?? []]] : [[key, report[key]]])),
});
