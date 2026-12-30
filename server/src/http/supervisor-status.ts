// The Dori status panel on the core: the supervisor Worker pushes its latest snapshot over
// loopback with the MCP token (`PUT /mcp/supervisor-status`), the core keeps that one
// snapshot in memory, and web app panels follow it over their own event stream
// (`GET /api/supervisor/status`). Nothing is stored in the database, and the snapshots stay
// out of `/api/events`, whose replay they would crowd out.

import {
  LANE_ACTIVITY_TEXT_MAX,
  SUPERVISOR_RECENT_CLOSED_MAX,
  SUPERVISOR_STATUS_EVENT,
  type SupervisorLaneStatus,
  type SupervisorMachine,
  type SupervisorStatusSnapshot,
  type SupervisorStatusWatchers,
} from "../../../src/lib/supervisor-status.ts";
import { json, text } from "../surface/auth.ts";
import { EventLog } from "./event-log.ts";

/** The largest snapshot a push may carry, in bytes: lane screens are the bulk of it. */
const SNAPSHOT_LIMIT = 2 * 1024 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string => typeof value === "string";

const isNullableText = (value: unknown): boolean => value === null || isText(value);

const isNullableNumber = (value: unknown): boolean => value === null || Number.isFinite(value);

const isQuotaWindow = (value: unknown): boolean =>
  isObject(value) && (value.window === "5h" || value.window === "7d") && Number.isFinite(value.usedPct) && isNullableNumber(value.resetAt);

const isQuotaAccount = (value: unknown): boolean =>
  isObject(value) &&
  isText(value.provider) &&
  isNullableText(value.account) &&
  Array.isArray(value.windows) &&
  value.windows.every(isQuotaWindow) &&
  isNullableText(value.unavailable) &&
  isNullableNumber(value.staleSince) &&
  isNullableNumber(value.backoffUntil);

const isQuota = (value: unknown): boolean =>
  value === null ||
  (isObject(value) &&
    (isText(value.error) ||
      (isText(value.text) &&
        isNullableNumber(value.fetchedAt) &&
        (value.accounts === undefined || (Array.isArray(value.accounts) && value.accounts.every(isQuotaAccount))))));

/** A link the panel opens: only `https`, so a snapshot cannot hand the app a script URL. */
const isOptionalLink = (value: unknown): boolean => value === undefined || (isText(value) && /^https:\/\/[^\s]+$/.test(value));

const isScreen = (value: unknown): boolean =>
  value === null || (isObject(value) && ((isText(value.text) && (value.styled === undefined || isText(value.styled))) || isText(value.error)));

const LANE_STATUSES: ReadonlySet<unknown> = new Set<SupervisorLaneStatus>([
  "working",
  "paused",
  "done-claimed",
  "verified-done",
  "not-done",
  "closed",
]);

const RUNNER_STATES: ReadonlySet<unknown> = new Set<SupervisorMachine["state"]>(["connected", "stale", "offline", "lost", "revoked"]);

const isOptionalNumber = (value: unknown): boolean => value === undefined || Number.isFinite(value);

const isSample = (value: unknown): boolean =>
  value === null ||
  (isObject(value) &&
    ["ok", "alert", "critical"].includes(value.level as string) &&
    (value.os === undefined || isText(value.os)) &&
    isOptionalNumber(value.load1) &&
    isOptionalNumber(value.memFreePct) &&
    isOptionalNumber(value.diskFreeGb) &&
    Number.isFinite(value.ageSec));

const isMachine = (value: unknown): boolean =>
  isObject(value) && isText(value.label) && RUNNER_STATES.has(value.state) && isNullableText(value.version) && isSample(value.sample);

const isReport = (value: unknown): boolean =>
  value === undefined || (isObject(value) && isText(value.kind) && isText(value.text) && Number.isFinite(value.at));

const isOptionalTotal = (value: unknown): boolean => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);

const isOptionalCost = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);

const isDagNode = (value: unknown): boolean =>
  isObject(value) &&
  isText(value.id) &&
  (value.label === undefined || isText(value.label)) &&
  isText(value.state) &&
  Array.isArray(value.dependsOn) &&
  value.dependsOn.every(isText) &&
  Number.isSafeInteger(value.attempt) &&
  (value.paused === undefined || value.paused === true) &&
  (value.startedAt === undefined || isText(value.startedAt)) &&
  (value.completedAt === undefined || isText(value.completedAt)) &&
  (value.error === undefined || isText(value.error)) &&
  isOptionalTotal(value.turns) &&
  isOptionalTotal(value.toolCalls) &&
  isOptionalCost(value.costUsd);

const isDagRun = (value: unknown): boolean =>
  isObject(value) &&
  isText(value.runId) &&
  isNullableText(value.name) &&
  isText(value.status) &&
  isText(value.createdAt) &&
  isText(value.updatedAt) &&
  (value.completedAt === undefined || isText(value.completedAt)) &&
  isObject(value.counts) &&
  Object.values(value.counts).every(Number.isSafeInteger) &&
  Array.isArray(value.nodes) &&
  value.nodes.length <= 128 &&
  value.nodes.every(isDagNode) &&
  Array.isArray(value.waves) &&
  value.waves.every((wave) => Array.isArray(wave) && wave.every(isText));

const isOptionalText = (value: unknown): boolean => value === undefined || isText(value);

const isLaneTask = (value: unknown): boolean =>
  isObject(value) &&
  isText(value.id) &&
  isText(value.state) &&
  ["label", "createdAt", "startedAt", "completedAt", "error", "category", "agent", "model", "output"].every((key) => isOptionalText(value[key])) &&
  isOptionalTotal(value.turns) &&
  isOptionalTotal(value.toolCalls) &&
  isOptionalCost(value.costUsd);

const isDag = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (isObject(value) && isText(value.error)) ||
  (isObject(value) &&
    Number.isFinite(value.at) &&
    Array.isArray(value.runs) &&
    value.runs.length <= 5 &&
    value.runs.every(isDagRun) &&
    (value.tasks === undefined || (Array.isArray(value.tasks) && value.tasks.length <= 12 && value.tasks.every(isLaneTask))));

const isActivityLine = (value: unknown): boolean =>
  isText(value) && value.trim() !== "" && !/[\r\n\u2028\u2029]/.test(value) && Array.from(value).length <= LANE_ACTIVITY_TEXT_MAX;

const isActivity = (value: unknown): boolean =>
  isObject(value) &&
  isActivityLine(value.doing) &&
  typeof value.at === "number" && Number.isSafeInteger(value.at) && value.at >= 0 &&
  (value.text === undefined || isActivityLine(value.text)) &&
  (value.step === undefined || isActivityLine(value.step));

const isLane = (value: unknown): boolean =>
  isObject(value) &&
  isText(value.key) &&
  (value.status === undefined || LANE_STATUSES.has(value.status)) &&
  (value.activity === undefined || (value.status === "working" && isActivity(value.activity))) &&
  (value.task === null || Number.isSafeInteger(value.task)) &&
  isText(value.machine) &&
  isNullableText(value.model) &&
  Number.isFinite(value.ageMin) &&
  (value.closedAt === undefined || Number.isFinite(value.closedAt)) &&
  (value.closesAt === undefined || Number.isFinite(value.closesAt)) &&
  isNullableText(value.progress) &&
  isReport(value.report) &&
  isOptionalLink(value.prUrl) &&
  (value.webManual === undefined || value.webManual === true) &&
  (value.modelStop === undefined || value.modelStop === "login" || value.modelStop === "limit" || value.modelStop === "other") &&
  (value.workspace === undefined || Number.isSafeInteger(value.workspace)) &&
  (value.recordedTasks === undefined ||
    (Array.isArray(value.recordedTasks) && value.recordedTasks.every(Number.isSafeInteger))) &&
  (value.takeover === undefined || value.takeover === true) &&
  (value.stillWorking === undefined || value.stillWorking === true) &&
  (value.omoSession === undefined || (isText(value.omoSession) && value.omoSession !== "")) &&
  isDag(value.dag) &&
  isScreen(value.screen);

/** A lane of `recentClosed`: a lane that is closed, at a time a date can hold. */
const isClosedLane = (value: unknown): boolean =>
  isLane(value) &&
  isObject(value) &&
  value.status === "closed" &&
  typeof value.closedAt === "number" &&
  !Number.isNaN(new Date(value.closedAt).getTime());

/** Whether a pushed body is a snapshot the panel can show. */
function isSnapshot(value: unknown): value is SupervisorStatusSnapshot {
  return (
    isObject(value) &&
    Number.isFinite(value.at) &&
    Array.isArray(value.status) &&
    value.status.every(isText) &&
    isQuota(value.quota) &&
    Array.isArray(value.lanes) &&
    value.lanes.every(isLane) &&
    (value.recentClosed === undefined ||
      (Array.isArray(value.recentClosed) &&
        value.recentClosed.length <= SUPERVISOR_RECENT_CLOSED_MAX &&
        value.recentClosed.every(isClosedLane))) &&
    (value.machines === undefined || (Array.isArray(value.machines) && value.machines.every(isMachine)))
  );
}

/** The latest snapshot and the panels that follow it. */
export class SupervisorStatusFeed {
  // One kept event each: a stream opens with the latest snapshot, then gets each new one.
  // Panels that show lane screens and the quota are counted, so the supervisor reads them;
  // views that show only lanes and machines (the app's navigation) follow `#quiet`.
  readonly #log = new EventLog(undefined, 1);
  readonly #quiet = new EventLog(undefined, 1);
  #latest: SupervisorStatusSnapshot | null = null;

  /** How many panels that show screens and the quota are open now. */
  get watchers(): number {
    return this.#log.streams;
  }

  /** `PUT /mcp/supervisor-status`: keeps the snapshot and sends it to every open panel. */
  async push(request: Request): Promise<Response> {
    const body = await request.text();
    if (new TextEncoder().encode(body).length > SNAPSHOT_LIMIT) {
      return text(413, `the snapshot is larger than ${SNAPSHOT_LIMIT} bytes`);
    }
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(body);
    } catch {
      return text(400, "the snapshot is not JSON");
    }
    if (!isSnapshot(snapshot)) return text(400, "the snapshot is not a supervisor status snapshot");
    this.#send(snapshot, body);
    return this.count();
  }

  /**
   * Drops a machine the supervisor just removed from the kept snapshot and sends that to every open panel, so the
   * navigation stops showing it at once instead of at the supervisor's next push, up to half a minute later.
   */
  forget(machine: string): void {
    const latest = this.#latest;
    if (latest?.machines === undefined || !latest.machines.some((m) => m.label === machine)) return;
    const snapshot = { ...latest, machines: latest.machines.filter((m) => m.label !== machine) };
    this.#send(snapshot, JSON.stringify(snapshot));
  }

  #send(snapshot: SupervisorStatusSnapshot, body: string): void {
    this.#latest = snapshot;
    this.#log.send(SUPERVISOR_STATUS_EVENT, body);
    this.#quiet.send(SUPERVISOR_STATUS_EVENT, body);
  }

  /** `GET /mcp/supervisor-status`: how many panels are open, so the supervisor reads screens
   * and quota only for someone. */
  count(): Response {
    return json(200, { watchers: this.watchers } satisfies SupervisorStatusWatchers);
  }

  /** `GET /api/supervisor/status`: the latest snapshot, then each new one; `ready` first when
   * none came yet. A stream that is not `watching` (`?watch=0`) is not counted as a panel. */
  stream(watching = true): Response {
    const log = watching ? this.#log : this.#quiet;
    const last = log.last;
    const stream = log.stream(last === 0 ? null : log.id(last - 1));
    return new Response(stream.body(), {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }
}
