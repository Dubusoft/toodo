// Manual lanes from the web app: `POST /api/tasks/:id/manual-start` opens a lane whose agent waits for the owner and
// starts the task in it (a planned task, never started or paused, unless an autopilot lane's ref is on it), and the
// owner-only web terminal of a lane: `POST /api/lanes/:key/terminal` reserves the lane's one writer (a lease and a single-use ticket), `GET /api/lanes/:key/terminal` with the ticket attaches it and
// streams the terminal's output as server-sent events, and `POST /api/lanes/:key/terminal/:id/actions` sends input,
// resizes, credits rendered output, or closes. A manual lane's writer (a `wm-<task>-<hex10>` key) needs the task its
// start linked still in progress on it. The writer of any other lane is the owner taking over an autopilot lane, which
// no task links: the supervisor treats the lane as a web-manual one while that writer stays attached and hands it back
// to its automatic flow once the writer detaches, and it alone decides whether the lane can be taken over.
// `POST /api/lanes/:key/terminal/watch` reserves a watch-only viewer of any open lane's hc terminal instead (autopilot
// or manual): its ticket opens the same stream, which then carries the lane terminal's `size` too, and its actions
// resize, scroll, credit or close. It never types or blocks the writer: the supervisor ignores its resizes while a
// writer holds the lane. The core runs no lane and no terminal itself: the host hands each request to the supervisor
// Worker (`LaneBridge`), which checks the lane can take a writer before one attaches (a web-manual lane, or an
// autopilot lane it can hand over, answering `not-eligible` otherwise), and that it has an hc pane before a watcher
// does. A lane whose runner has no hc machine mapping (a Windows runner) is watched through its runner's screen reads,
// repainted about once a second; it gets no writer.
//
// Only the owner writes: the shared web token from this machine, or an active full device from any connection
// (relayed included); read-only devices are refused on every writer route, the stream
// included. Anyone who may read lane screens may watch: the shared web token or any active device, read-only or
// relayed included, with no linked task required. Nothing here logs a body, terminal bytes, a ticket, or the
// environment; an audit line holds the caller, lease, lane, mode, time, decision and byte counts.

import { createHash, randomBytes } from "node:crypto";
import {
  LANE_TERMINAL_INPUT_MAX_BYTES,
  LANE_TERMINAL_MAX_SIZE,
  LANE_TERMINAL_MIN_SIZE,
  LANE_TERMINAL_TICKET_HEADER,
  LANE_TERMINAL_WINDOW_BYTES,
  LANE_WATCH_MAX,
  LANE_WATCH_SCROLL_MAX_LINES,
  type LaneTerminalAction,
  type LaneTerminalCloseReason,
  type LaneTerminalEvent,
  type LaneTerminalLease,
  type LaneTerminalOutput,
  type LaneTerminalRefusal,
  type LaneTerminalReply,
  type LaneTerminalRequest,
  MANUAL_START_REQUEST_ID,
  type ManualLaneDiscard,
  type ManualLaneDiscardReply,
  type ManualLaneEnd,
  type ManualLaneEndReply,
  type ManualLaneStage,
  type ManualLaneStageReply,
  type ManualLaneStartNoLane,
  type ManualLaneStartReply,
} from "../../../src/lib/api.ts";
import type {
  LaneAnswerReply, LaneAnswerRequest, LaneConversationReply, LaneConversationRequest, LaneDirReply, LaneDirRequest,
  LaneSendReply, LaneSendRequest,
} from "../../../src/lib/lane-conversation.ts";
import { commandError } from "../commands/errors.ts";
import { mergeRefs, task as taskView } from "../commands/types.ts";
import { isExpiredAt } from "../domain/device.ts";
import { type Task, taskId, workspaceId, type WorkspaceId } from "../domain/model.ts";
import { listDevices } from "../storage/devices.ts";
import { requireTask } from "../storage/task-query.ts";
import { json, text } from "../surface/auth.ts";
import type { Caller } from "./auth.ts";
import type { Services } from "./services.ts";

/** What the core asks the supervisor for manual lanes (the host's `SupervisorHost`); each call rejects when it cannot answer. */
export type LaneBridge = {
  readonly stage: (request: ManualLaneStage) => Promise<ManualLaneStageReply>;
  readonly discard: (request: ManualLaneDiscard) => Promise<ManualLaneDiscardReply>;
  readonly end: (request: ManualLaneEnd) => Promise<ManualLaneEndReply>;
  readonly onEnded: (listener: (end: ManualLaneEnd, cause: "owner" | "exited") => void) => () => void;
  readonly terminal: (request: LaneTerminalRequest) => Promise<LaneTerminalReply>;
  /** The newest window of an open lane's omo conversation, read on its runner (`lane-conversation.ts`). */
  readonly conversation: (request: LaneConversationRequest) => Promise<LaneConversationReply>;
  /** One folder of an open lane's working folder, read on its runner (`lane-conversation.ts`). */
  readonly dir: (request: LaneDirRequest) => Promise<LaneDirReply>;
  /** Sends the owner's text to an open lane, as `dori lane send` does (`lane-conversation.ts`). */
  readonly send: (request: LaneSendRequest) => Promise<LaneSendReply>;
  /** Answers an open lane's on-screen prompt with the owner's option or text (`lane-conversation.ts`). */
  readonly answer: (request: LaneAnswerRequest) => Promise<LaneAnswerReply>;
  /** Every lease's output; the returned function stops listening. */
  readonly onOutput: (listener: (output: LaneTerminalOutput) => void) => () => void;
};

/** What a connection tells the caller rule: from this machine, or forwarded by the relay uplink. */
type Reach = { readonly local: boolean; readonly relayed: boolean };

/** The largest body of a manual start or a terminal open. */
export const LANE_OPEN_BODY_LIMIT = 1024;
/** The largest body of a terminal action: base64 of `LANE_TERMINAL_INPUT_MAX_BYTES` and its fields. */
export const LANE_ACTION_BODY_LIMIT = 8 * 1024;

/** A writer controls a lane's terminal (a manual lane's, or an autopilot lane's the owner takes over); a watcher only views any lane's. */
type Mode = "writer" | "watch";

/** How long a reserved lease's ticket opens its stream. */
const TICKET_MS = 30_000;
/** How often an open stream checks again that its caller may control the lane and, for a manual lane, that its task still names it. */
const RECHECK_MS = 30_000;
/** How often an idle stream gets a comment, so proxies and browsers keep it open. */
const KEEP_ALIVE_MS = 15_000;

/** A manual lane's key: `wm-<task>-<first 10 hex of sha256(requestId)>`, as the supervisor names it. */
export function manualLaneKey(task: number, requestId: string): string {
  return `wm-${task}-${createHash("sha256").update(requestId).digest("hex").slice(0, 10)}`;
}

/** The task a manual lane key names, or `null` for a key that is not a manual lane's. */
function keyTask(key: string): number | null {
  const match = /^wm-(\d{1,15})-[0-9a-f]{10}$/.exec(key);
  return match === null ? null : Number(match[1]);
}

const NO_STORE = { "cache-control": "no-store" } as const;

/**
 * A 5xx the server itself decided. The web app takes a non-JSON 502/503/504 for a failing gateway in front of the server
 * (`isGatewayFailure`) and starts its reachability probe, so these carry a JSON `message` instead of text.
 */
const serverFailure = (status: 502 | 503, message: string): Response => json(status, { message }, NO_STORE);

/** A manual start that can open no lane though nothing failed (`ManualLaneStartNoLane`): the task stays as it was, and the message says what to fix. */
const noLane = (status: 503, code: ManualLaneStartNoLane["code"], message: string): Response =>
  json(status, { code, message } satisfies ManualLaneStartNoLane, NO_STORE);

const UNAVAILABLE = (): Response => serverFailure(503, "Toodo API: the Dori supervisor does not run in this server or cannot answer now; retry once it runs.");

/** The next step a writer refused for another one's control takes. */
const RELEASE_THERE = "release control in that browser, then take control again";

const REFUSAL_STATUS: Record<LaneTerminalRefusal, number> = {
  "not-eligible": 404,
  busy: 409,
  stale: 409,
  sequence: 409,
  unavailable: 503,
};

const refused = (reply: Extract<LaneTerminalReply, { ok: false }>): Response => {
  const message = `Toodo API: the lane terminal refused (${reply.code}): ${reply.detail}`;
  return reply.code === "unavailable" ? serverFailure(503, message) : text(REFUSAL_STATUS[reply.code], `${message}\n`, NO_STORE);
};

const isSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= LANE_TERMINAL_MIN_SIZE && (value as number) <= LANE_TERMINAL_MAX_SIZE;

const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** The bytes of strict base64, or `null`. */
function base64(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  return new Uint8Array(Buffer.from(value, "base64"));
}

/** A terminal action body, or why it is refused: `400` for its shape, `413` for input past the limit. */
function parseAction(body: string): { action: LaneTerminalAction; bytes: Uint8Array | null } | 400 | 413 {
  const value = parseJson(body);
  if (!isObject(value)) return 400;
  switch (value.type) {
    case "input": {
      if (!isSeq(value.seq)) return 400;
      const bytes = base64(value.bytesB64);
      if (bytes === null) return 400;
      if (bytes.length > LANE_TERMINAL_INPUT_MAX_BYTES) return 413;
      return { action: { type: "input", seq: value.seq, bytesB64: value.bytesB64 as string }, bytes };
    }
    case "resize":
      return isSeq(value.seq) && isSize(value.cols) && isSize(value.rows)
        ? { action: { type: "resize", seq: value.seq, cols: value.cols, rows: value.rows }, bytes: null }
        : 400;
    case "scroll":
      return Number.isSafeInteger(value.lines) && value.lines !== 0 && Math.abs(value.lines as number) <= LANE_WATCH_SCROLL_MAX_LINES
        ? { action: { type: "scroll", lines: value.lines as number }, bytes: null }
        : 400;
    case "credit":
      return Number.isSafeInteger(value.through) && (value.through as number) >= 0
        ? { action: { type: "credit", through: value.through as number }, bytes: null }
        : 400;
    case "close":
      return { action: { type: "close" }, bytes: null };
    default:
      return 400;
  }
}

/** A caller as the audit line and the bindings name it. */
const callerName = (caller: Caller): string => (caller.kind === "shared" ? "web" : `device:${caller.id}`);

function audit(decision: string, fields: Record<string, string | number>): void {
  const detail = Object.entries(fields).map(([key, value]) => `${key}=${value}`).join(" ");
  console.log(`toodo-server: lane terminal ${decision} at=${new Date().toISOString()} ${detail}`);
}

type Ticket = {
  readonly ticket: string;
  readonly lease: string;
  readonly laneKey: string;
  readonly caller: string;
  readonly mode: Mode;
  /** The lane generation a writer attaches at; a watcher has none. */
  readonly gen: number | null;
  readonly cols: number;
  readonly rows: number;
  readonly expiresAt: number;
};

type Lease = {
  readonly id: string;
  readonly laneKey: string;
  readonly mode: Mode;
  readonly caller: Caller;
  readonly reach: Reach;
  attached: boolean;
  closed: boolean;
  /** The offset just past the last output byte sent, and past the last one the browser rendered. */
  sent: number;
  credited: number;
  bytesIn: number;
  /** Output that came before the attach answered, sent after `ready`. */
  readonly early: LaneTerminalOutput[];
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  readonly stops: Array<() => void>;
};

const encoder = new TextEncoder();
const event = (sent: LaneTerminalEvent): Uint8Array => encoder.encode(`event: ${sent.type}\ndata: ${JSON.stringify(sent)}\n\n`);

export class LaneRoutes {
  readonly #services: Services;
  readonly #bridge: LaneBridge | null;
  readonly #now: () => number;
  /** Tasks with a manual start in flight. */
  readonly #starting = new Set<number>();
  readonly #tickets = new Map<string, Ticket>();
  readonly #leases = new Map<string, Lease>();

  constructor(services: Services, bridge: LaneBridge | null, now: () => number = Date.now) {
    this.#services = services;
    this.#bridge = bridge;
    this.#now = now;
    bridge?.onEnded((end, cause) => this.#manualLaneEnded(end, cause));
    // A task change can end a manual lane's link at once: a finished or paused task closes its writer.
    services.onChange(() => {
      for (const lease of this.#leases.values()) if (lease.attached) this.#recheck(lease);
    });
  }

  /** `POST /api/lanes/:key/end`. A stale task ref never authorizes a close. */
  async endManualLane(caller: Caller, reach: Reach, key: string, body: string | null): Promise<Response> {
    const refusal = this.#refuse(caller, reach);
    if (refusal !== null) return refusal;
    if (body === null) return text(413, `Toodo API: a manual lane end is at most ${LANE_OPEN_BODY_LIMIT} bytes.\n`, NO_STORE);
    const parsed = parseJson(body);
    const task = isObject(parsed) ? parsed.task : undefined;
    if (typeof task !== "number" || !Number.isSafeInteger(task) || task <= 0)
      return text(400, "Toodo API: the body is not a manual lane end: send { \"task\": <task id> }.\n", NO_STORE);
    const found = this.#services.storage.getTask(taskId(task));
    if (found === null) return text(404, `Toodo API: there is no task ${task}.\n`, NO_STORE);
    if (keyTask(key) !== task || !found.refs.includes(`lane:${key}`))
      return text(409, `Toodo API: task ${task} does not name this manual lane.\n`, NO_STORE);
    if (this.#bridge === null) return UNAVAILABLE();
    const end = { task, laneKey: key };
    let reply: ManualLaneEndReply;
    try { reply = await this.#bridge.end(end); } catch { return UNAVAILABLE(); }
    if (reply.outcome === "ended") this.#manualLaneEnded(end, "owner");
    return json(200, reply, NO_STORE);
  }

  #manualLaneEnded({ task, laneKey }: ManualLaneEnd, cause: "owner" | "exited"): void {
    for (const [ticket, held] of this.#tickets) if (held.laneKey === laneKey) this.#tickets.delete(ticket);
    // Deliver "ended" before tasksChanged can revoke a writer as an unlinked lane.
    for (const lease of this.#leases.values()) if (lease.laneKey === laneKey) this.#end(lease, "ended", true);
    const { storage } = this.#services;
    const workspace = storage.transaction(() => {
      const found = storage.getTask(taskId(task));
      if (found?.status !== "in_progress" || !found.refs.includes(`lane:${laneKey}`)) return undefined;
      const reason = cause === "owner" ? "Web-manual lane ended by owner" : "Web-manual lane agent exited";
      return storage.pauseTask(found.id, `${reason}: ${laneKey}`).workspaceId;
    }, "immediate");
    if (workspace !== undefined) this.#services.tasksChanged(workspace);
  }

  /** Why `caller` may not start or control manual lanes over this connection, or `null` when it may. */
  #refusal(caller: Caller, reach: Reach): { status: 401 | 403; reason: LaneTerminalCloseReason; message: string } | null {
    const invalid = this.#watchRefusal(caller);
    if (invalid !== null) return invalid;
    if (caller.kind === "device") {
      const device = listDevices(this.#services.reader.db).find((found) => found.id === caller.id);
      if (device?.scope !== "full") {
        return {
          status: 403,
          reason: "revoked",
          message: "this device signed in read-only, so it cannot start or control lanes; control the lane from a device with full access, or revoke this device under Settings > Account & devices and sign in again with the shared web token, choosing full access",
        };
      }
    }
    if (reach.local) return null;
    if (caller.kind === "device") return null;
    return {
      status: 403,
      reason: "revoked",
      message: "lanes are started and controlled from this machine, or from a device signed in with full access; open the web app on this machine, or sign this browser in with the shared web token, choosing full access",
    };
  }

  /** Why `caller` may not watch lanes: only a device that is revoked or expired; `null` when it may. */
  #watchRefusal(caller: Caller): { status: 401; reason: LaneTerminalCloseReason; message: string } | null {
    if (caller.kind !== "device") return null;
    const { reader } = this.#services;
    const device = listDevices(reader.db).find((found) => found.id === caller.id);
    if (device === undefined || device.revokedAt !== null) {
      return { status: 401, reason: "revoked", message: "this device's token was revoked; sign in again" };
    }
    if (isExpiredAt(device, reader.now())) return { status: 401, reason: "expired", message: "this device's token has expired; sign in again" };
    return null;
  }

  /** The refusal response for a caller that may not read lane screens (a revoked or expired device), or `null`. */
  refuseWatch(caller: Caller, reach: Reach): Response | null {
    return this.#refuse(caller, reach, "watch");
  }

  /** The refusal response for a caller that may not control a lane's terminal (a read-only device, ...), or `null`. */
  refuseControl(caller: Caller, reach: Reach): Response | null {
    return this.#refuse(caller, reach);
  }

  /** The refusal response for `mode`, or `null` when `caller` may go on. */
  #refuse(caller: Caller, reach: Reach, mode: Mode = "writer"): Response | null {
    const refusal = mode === "watch" ? this.#watchRefusal(caller) : this.#refusal(caller, reach);
    return refusal === null ? null : text(refusal.status, `Toodo API: ${refusal.message}.\n`, NO_STORE);
  }

  /** The task whose start linked lane `key`: in progress with the ref `lane:<key>`; `null` for any other lane. */
  #linkedTask(key: string): Task | null {
    const id = keyTask(key);
    if (id === null) return null;
    const found = this.#services.reader.getTask(taskId(id));
    return found !== null && found.status === "in_progress" && found.refs.includes(`lane:${key}`) ? found : null;
  }

  /**
   * Whether the core lets lane `key` have a writer: a manual lane only while its task is linked (`#linkedTask`). Any other
   * lane is an autopilot lane the owner takes over, which no web start linked: the supervisor alone decides that one,
   * refusing a lane it cannot hand over as `not-eligible`.
   */
  #writable(key: string): boolean {
    return keyTask(key) === null || this.#linkedTask(key) !== null;
  }

  /** `POST /api/tasks/:id/manual-start`. */
  async manualStart(caller: Caller, reach: Reach, id: number, body: string | null): Promise<Response> {
    const refusal = this.#refuse(caller, reach);
    if (refusal !== null) return refusal;
    if (body === null) return text(413, `Toodo API: a manual start is at most ${LANE_OPEN_BODY_LIMIT} bytes.\n`, NO_STORE);
    const parsed = parseJson(body);
    const requestId = isObject(parsed) ? parsed.requestId : undefined;
    if (typeof requestId !== "string" || !MANUAL_START_REQUEST_ID.test(requestId)) {
      return text(400, "Toodo API: the body is not a manual start: send { \"requestId\": <8 to 64 of A-Z a-z 0-9 _ -> }.\n", NO_STORE);
    }
    const bridge = this.#bridge;
    if (bridge === null) {
      return noLane(503, "no-supervisor", "Toodo API: this server runs no Dori supervisor, so no lane can open; run Dori on this server, then start the task again.");
    }
    const { storage } = this.#services;
    const current = storage.getTask(taskId(id));
    if (current === null) return text(404, `Toodo API: there is no task ${id}.\n`, NO_STORE);
    const laneKey = manualLaneKey(id, requestId);
    if (current.status === "in_progress" && current.refs.includes(`lane:${laneKey}`)) {
      return json(200, { outcome: "started", task: taskView(current), laneKey } satisfies ManualLaneStartReply, NO_STORE);
    }
    if (this.#starting.has(id)) return text(409, `Toodo API: task ${id} is being started already.\n`, NO_STORE);
    const preflight = this.#startable(current, current.workspaceId);
    if (preflight !== null) return text(409, `Toodo API: ${preflight}.\n`, NO_STORE);
    const workspace = storage.getWorkspace(current.workspaceId);
    this.#starting.add(id);
    try {
      let staged: ManualLaneStageReply;
      try {
        staged = await bridge.stage({ task: id, requestId });
      } catch {
        audit("start unavailable", { caller: callerName(caller), task: id });
        return UNAVAILABLE();
      }
      audit(`start ${staged.outcome}`, { caller: callerName(caller), task: id, ...(staged.outcome === "staged" || staged.outcome === "unconfirmed" ? { lane: staged.laneKey } : {}) });
      switch (staged.outcome) {
        case "held":
          return json(200, staged satisfies ManualLaneStartReply, NO_STORE);
        case "unconfirmed":
          return json(200, staged satisfies ManualLaneStartReply, NO_STORE);
        case "failed":
          return serverFailure(502, `Toodo API: the lane did not start: ${staged.detail}`);
        case "staged":
          return await this.#commit(bridge, id, requestId, staged.laneKey, current.workspaceId, workspace?.machine ?? null);
      }
    } finally {
      this.#starting.delete(id);
    }
  }

  /** Why `found` cannot be started by a manual start now, or `null` when it can. */
  #startable(found: Task, workspace: WorkspaceId, machine?: string | null): string | null {
    if (found.status !== "planned") return `task ${found.id} is ${found.status}, not planned`;
    // A paused task resumes through a manual lane too, unless an autopilot lane (a `lane:` ref no manual key matches) resumes it.
    const autopilot = found.refs.find((ref) => ref.startsWith("lane:") && keyTask(ref.slice("lane:".length)) === null);
    if (autopilot !== undefined) return `task ${found.id} is paused in lane ${autopilot.slice("lane:".length)}; resume it instead`;
    if (found.workspaceId !== workspace) return `task ${found.id} moved to another workspace`;
    const space = this.#services.storage.getWorkspace(found.workspaceId);
    if (space === null || space.archivedAt !== null) return `the workspace of task ${found.id} is archived`;
    if (machine !== undefined && space.machine !== machine) return `the workspace of task ${found.id} moved to another machine`;
    try {
      this.#services.storage.ensureReady(found.id);
    } catch (error) {
      return commandError(error).message;
    }
    return null;
  }

  /** Starts task `id` in lane `laneKey` after one more check of the task and its workspace; on losing it, discards the lane. */
  async #commit(
    bridge: LaneBridge, id: number, requestId: string, laneKey: string, workspace: WorkspaceId, machine: string | null,
  ): Promise<Response> {
    const { storage } = this.#services;
    const reason = `Started from the web app in lane ${laneKey}`;
    let started: ReturnType<typeof taskView> | null = null;
    try {
      started = storage.transaction(() => {
        const found = requireTask(storage.db, taskId(id));
        if (this.#startable(found, workspace, machine) !== null) return null;
        // Keep the task's own refs, and swap the lane an earlier manual start left on it for this one.
        const earlier = found.refs.filter((ref) => ref.startsWith("lane:"));
        return taskView(storage.startTask(found.id, reason, mergeRefs(found.refs, [`lane:${laneKey}`], earlier)));
      }, "immediate");
    } catch {
      started = null;
    }
    if (started !== null) {
      this.#services.tasksChanged(workspaceId(started.workspaceId));
      this.#services.pushWorker?.tasksSeen();
      return json(200, { outcome: "started", task: started, laneKey } satisfies ManualLaneStartReply, NO_STORE);
    }
    const now = storage.getTask(taskId(id));
    if (now !== null && now.status === "in_progress" && now.refs.includes(`lane:${laneKey}`)) {
      return json(200, { outcome: "started", task: taskView(now), laneKey } satisfies ManualLaneStartReply, NO_STORE);
    }
    let discarded: ManualLaneDiscardReply;
    try {
      discarded = await bridge.discard({ laneKey, requestId });
    } catch (error) {
      discarded = { outcome: "unconfirmed", detail: error instanceof Error ? error.message : String(error) };
    }
    audit(`start lost, lane ${discarded.outcome}`, { task: id, lane: laneKey });
    if (discarded.outcome === "unconfirmed") {
      return json(200, { outcome: "unconfirmed", laneKey, detail: discarded.detail } satisfies ManualLaneStartReply, NO_STORE);
    }
    return text(409, `Toodo API: task ${id} changed or was started elsewhere while its lane opened; the lane was closed.\n`, NO_STORE);
  }

  #dropExpiredTickets(): void {
    const now = this.#now();
    for (const [ticket, held] of this.#tickets) if (held.expiresAt <= now) this.#tickets.delete(ticket);
  }

  /** The writer attached to lane `key`; watchers never count. */
  #attachedLease(key: string): Lease | undefined {
    for (const lease of this.#leases.values()) if (lease.laneKey === key && lease.mode === "writer") return lease;
    return undefined;
  }

  /** Sends a new lease and records its ticket. */
  #reserve(caller: string, mode: Mode, key: string, gen: number | null, cols: number, rows: number): Response {
    const lease: LaneTerminalLease = {
      id: randomBytes(16).toString("hex"),
      ticket: randomBytes(32).toString("base64url"),
      expiresAt: this.#now() + TICKET_MS,
    };
    this.#tickets.set(lease.ticket, { ticket: lease.ticket, lease: lease.id, laneKey: key, caller, mode, gen, cols, rows, expiresAt: lease.expiresAt });
    audit("reserved", { caller, lane: key, lease: lease.id, mode });
    return json(200, lease, NO_STORE);
  }

  /** The size of a terminal open body, or `null` for one that is not. */
  #openSize(body: string): { cols: number; rows: number } | null {
    const size = parseJson(body);
    return isObject(size) && isSize(size.cols) && isSize(size.rows) ? { cols: size.cols, rows: size.rows } : null;
  }

  /** `POST /api/lanes/:key/terminal/watch`: reserves a watch-only viewer of the lane's terminal. */
  watch(caller: Caller, reach: Reach, key: string, body: string | null): Response {
    const refusal = this.#refuse(caller, reach, "watch");
    if (refusal !== null) return refusal;
    if (body === null) return text(413, `Toodo API: a terminal open is at most ${LANE_OPEN_BODY_LIMIT} bytes.\n`, NO_STORE);
    const size = this.#openSize(body);
    if (size === null) {
      return text(400, `Toodo API: send { "cols", "rows" }, whole numbers from ${LANE_TERMINAL_MIN_SIZE} to ${LANE_TERMINAL_MAX_SIZE}.\n`, NO_STORE);
    }
    if (this.#bridge === null) return UNAVAILABLE();
    this.#dropExpiredTickets();
    let watching = 0;
    for (const lease of this.#leases.values()) if (lease.mode === "watch") watching++;
    for (const held of this.#tickets.values()) if (held.mode === "watch") watching++;
    if (watching >= LANE_WATCH_MAX) return text(409, "Toodo API: too many lane terminals are watched now; close one and retry.\n", NO_STORE);
    return this.#reserve(callerName(caller), "watch", key, null, size.cols, size.rows);
  }

  /** `POST /api/lanes/:key/terminal`: reserves the lane's writer without attaching it. */
  async open(caller: Caller, reach: Reach, key: string, body: string | null): Promise<Response> {
    const refusal = this.#refuse(caller, reach);
    if (refusal !== null) return refusal;
    if (body === null) return text(413, `Toodo API: a terminal open is at most ${LANE_OPEN_BODY_LIMIT} bytes.\n`, NO_STORE);
    const size = this.#openSize(body);
    if (size === null) {
      return text(400, `Toodo API: send { "cols", "rows" }, whole numbers from ${LANE_TERMINAL_MIN_SIZE} to ${LANE_TERMINAL_MAX_SIZE}.\n`, NO_STORE);
    }
    const bridge = this.#bridge;
    if (bridge === null) return UNAVAILABLE();
    if (!this.#writable(key)) return text(404, "Toodo API: no task in progress was started from the web app in this lane.\n", NO_STORE);
    this.#dropExpiredTickets();
    const name = callerName(caller);
    if (this.#attachedLease(key) !== undefined) return text(409, `Toodo API: someone controls this lane's terminal already; ${RELEASE_THERE}.\n`, NO_STORE);
    for (const [ticket, held] of this.#tickets) {
      if (held.laneKey !== key || held.mode !== "writer") continue;
      if (held.caller !== name) return text(409, `Toodo API: someone is taking control of this lane's terminal; ${RELEASE_THERE}.\n`, NO_STORE);
      this.#tickets.delete(ticket);
    }
    let checked: LaneTerminalReply;
    try {
      checked = await bridge.terminal({ op: "check", laneKey: key });
    } catch {
      return UNAVAILABLE();
    }
    if (!checked.ok) {
      audit(`open refused ${checked.code}`, { caller: name, lane: key });
      return refused(checked);
    }
    if (checked.gen === undefined) return UNAVAILABLE();
    return this.#reserve(name, "writer", key, checked.gen, size.cols, size.rows);
  }

  /** `GET /api/lanes/:key/terminal`: attaches the ticket's lease (a writer or a watcher) and streams the terminal. */
  async stream(request: Request, caller: Caller, reach: Reach & { readonly keepOpen: () => void }, key: string): Promise<Response> {
    const presented = request.headers.get(LANE_TERMINAL_TICKET_HEADER);
    // A watch ticket asks only that its caller may watch; any other request is held to the writer's rule.
    const refusal = this.#refuse(caller, reach, presented === null ? "writer" : this.#tickets.get(presented)?.mode ?? "writer");
    if (refusal !== null) return refusal;
    if (presented === null) return text(400, `Toodo API: send the lease's ticket in ${LANE_TERMINAL_TICKET_HEADER}.\n`, NO_STORE);
    const bridge = this.#bridge;
    if (bridge === null) return UNAVAILABLE();
    this.#dropExpiredTickets();
    const name = callerName(caller);
    const held = this.#tickets.get(presented);
    if (held === undefined || held.caller !== name || held.laneKey !== key) {
      return text(409, "Toodo API: the ticket is unknown, used, expired, or not this lane's; take control again.\n", NO_STORE);
    }
    this.#tickets.delete(presented);
    if (held.mode === "writer") {
      if (!this.#writable(key)) return text(404, "Toodo API: no task in progress was started from the web app in this lane.\n", NO_STORE);
      if (this.#attachedLease(key) !== undefined) return text(409, `Toodo API: someone controls this lane's terminal already; ${RELEASE_THERE}.\n`, NO_STORE);
    }

    const lease: Lease = {
      id: held.lease, laneKey: key, mode: held.mode, caller, reach: { local: reach.local, relayed: reach.relayed },
      attached: false, closed: false, sent: 0, credited: 0, bytesIn: 0, early: [], controller: null, stops: [],
    };
    this.#leases.set(lease.id, lease);
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => { lease.controller = controller; },
      cancel: () => this.#end(lease, "closed", true),
    });
    // Listen before attaching: the first paint may come before the attach answers.
    lease.stops.push(bridge.onOutput((output) => {
      if (output.lease !== lease.id || lease.closed) return;
      if (lease.attached) this.#deliver(lease, output);
      else lease.early.push(output);
    }));
    let attached: LaneTerminalReply;
    try {
      attached = await bridge.terminal(held.gen === null
        ? { op: "watch", lease: lease.id, laneKey: key, cols: held.cols, rows: held.rows }
        : { op: "attach", lease: lease.id, laneKey: key, gen: held.gen, cols: held.cols, rows: held.rows });
    } catch {
      this.#forget(lease);
      return UNAVAILABLE();
    }
    if (!attached.ok) {
      this.#forget(lease);
      audit(`attach refused ${attached.code}`, { caller: name, lane: key, lease: lease.id, mode: lease.mode });
      return refused(attached);
    }
    if (lease.closed) return UNAVAILABLE();
    reach.keepOpen();
    lease.attached = true;
    lease.controller?.enqueue(event({ type: "ready" }));
    for (const output of lease.early.splice(0)) this.#deliver(lease, output);
    const keepAlive = setInterval(() => lease.controller?.enqueue(encoder.encode(":\n\n")), KEEP_ALIVE_MS);
    const recheck = setInterval(() => this.#recheck(lease), RECHECK_MS);
    lease.stops.push(() => clearInterval(keepAlive), () => clearInterval(recheck));
    audit("attached", { caller: name, lane: key, lease: lease.id, mode: lease.mode });
    return new Response(body, { headers: { "content-type": "text/event-stream", ...NO_STORE } });
  }

  /** `POST /api/lanes/:key/terminal/:id/actions`. */
  async action(caller: Caller, reach: Reach, key: string, id: string, body: string | null): Promise<Response> {
    const own = this.#leases.get(id);
    const watch = own !== undefined && own.mode === "watch" && callerName(own.caller) === callerName(caller);
    const refusal = this.#refuse(caller, reach, watch ? "watch" : "writer");
    if (refusal !== null) return refusal;
    if (body === null) return text(413, `Toodo API: a terminal action is at most ${LANE_ACTION_BODY_LIMIT} bytes.\n`, NO_STORE);
    const parsed = parseAction(body);
    if (parsed === 413) return text(413, `Toodo API: one input carries at most ${LANE_TERMINAL_INPUT_MAX_BYTES} bytes.\n`, NO_STORE);
    if (parsed === 400) return text(400, "Toodo API: the body is not a terminal action.\n", NO_STORE);
    const bridge = this.#bridge;
    if (bridge === null) return UNAVAILABLE();
    const lease = this.#leases.get(id);
    if (lease === undefined || !lease.attached || lease.closed || lease.laneKey !== key || callerName(lease.caller) !== callerName(caller)) {
      return text(404, "Toodo API: no such terminal lease of yours on this lane.\n", NO_STORE);
    }
    const { action, bytes } = parsed;
    if (lease.mode === "watch") {
      if (action.type === "input") return text(403, "Toodo API: a watch-only terminal takes no input.\n", NO_STORE);
    } else if (action.type === "scroll") {
      return text(403, "Toodo API: a writer scrolls through its own input.\n", NO_STORE);
    } else if (!this.#writable(key)) {
      this.#end(lease, "lane", true);
      return text(404, "Toodo API: the task no longer runs in this lane.\n", NO_STORE);
    }
    let request: LaneTerminalRequest;
    switch (action.type) {
      case "input":
        request = { op: "input", lease: id, seq: action.seq, bytes: bytes! };
        break;
      case "resize":
        request = { op: "resize", lease: id, seq: action.seq, cols: action.cols, rows: action.rows };
        break;
      case "scroll":
        request = { op: "scroll", lease: id, lines: action.lines };
        break;
      case "credit":
        if (action.through > lease.sent) return text(400, "Toodo API: the credit is past the output sent.\n", NO_STORE);
        // Counted before the supervisor hears it: crediting frees its queued output, which can arrive before its reply,
        // and would otherwise be measured against the old credit and end a stream that kept to its window as `overflow`.
        lease.credited = Math.max(lease.credited, action.through);
        request = { op: "credit", lease: id, through: action.through };
        break;
      case "close":
        request = { op: "close", lease: id };
        break;
    }
    let reply: LaneTerminalReply;
    try {
      reply = await bridge.terminal(request);
    } catch {
      return UNAVAILABLE();
    }
    if (action.type === "close") {
      this.#end(lease, "closed", false);
      return reply.ok ? new Response(null, { status: 204, headers: NO_STORE }) : refused(reply);
    }
    if (!reply.ok) return refused(reply);
    if (action.type === "input") lease.bytesIn += bytes!.length;
    return new Response(null, { status: 204, headers: NO_STORE });
  }

  #deliver(lease: Lease, output: LaneTerminalOutput): void {
    if (output.type === "end") {
      this.#end(lease, output.reason, false);
      return;
    }
    if (output.type === "size") {
      lease.controller?.enqueue(event({ type: "size", cols: output.cols, rows: output.rows }));
      return;
    }
    lease.sent = output.offset + output.bytes.length;
    if (lease.sent - lease.credited > LANE_TERMINAL_WINDOW_BYTES) {
      this.#end(lease, "overflow", true);
      return;
    }
    lease.controller?.enqueue(event({ type: "data", offset: output.offset, bytesB64: Buffer.from(output.bytes).toString("base64") }));
  }

  /** Ends an attached lease whose caller lost access or, for a manual lane's writer, whose task no longer names its lane. */
  #recheck(lease: Lease): void {
    if (lease.closed) return;
    const refusal = lease.mode === "watch" ? this.#watchRefusal(lease.caller) : this.#refusal(lease.caller, lease.reach);
    if (refusal !== null) this.#end(lease, refusal.reason, true);
    else if (lease.mode === "writer" && !this.#writable(lease.laneKey)) this.#end(lease, "lane", true);
  }

  /** Drops a lease that never attached. */
  #forget(lease: Lease): void {
    lease.closed = true;
    for (const stop of lease.stops) stop();
    this.#leases.delete(lease.id);
    try {
      lease.controller?.close();
    } catch {
      // The browser went away first.
    }
  }

  /** Sends `closed` and ends the stream, once; `tellBridge` when the core decided it, so the supervisor detaches. */
  #end(lease: Lease, reason: LaneTerminalCloseReason, tellBridge: boolean): void {
    if (lease.closed) return;
    lease.closed = true;
    for (const stop of lease.stops) stop();
    this.#leases.delete(lease.id);
    try {
      lease.controller?.enqueue(event({ type: "closed", reason }));
      lease.controller?.close();
    } catch {
      // The browser went away first.
    }
    if (tellBridge && lease.attached) this.#bridge?.terminal({ op: "close", lease: lease.id }).catch(() => {});
    audit(`closed ${reason}`, { caller: callerName(lease.caller), lane: lease.laneKey, lease: lease.id, mode: lease.mode, bytesIn: lease.bytesIn, bytesOut: lease.sent });
  }
}
