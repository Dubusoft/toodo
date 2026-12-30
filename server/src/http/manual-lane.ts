// The manual start from the web app: `POST /api/tasks/:id/manual-start` opens a lane whose agent waits for the owner
// and starts the task in it (a planned task, never started or paused, unless an autopilot lane's ref is on it). The
// supervisor stages the lane first, then the core links the task to it in one transaction after one more check of the
// task and its workspace, discarding the lane when that check is lost, so a task is never left started without a lane
// nor a lane left open without a task. `POST /api/workspaces/:id/lanes` opens a lane the owner works in without a task:
// it is started once staged, as nothing links to it, on the machine the body names or else where Dori places it, which
// `GET /api/lane-machines` tells beforehand. A lane's key is derived from its task or workspace and the request
// id, so a retried start finds its lane again. Only the owner starts a lane: the caller rule of
// `LaneRoutes.refuseControl` applies, and nothing here logs a body; an audit line holds the caller, task or workspace,
// lane, time and decision.

import { createHash } from "node:crypto";
import {
  MANUAL_START_REQUEST_ID,
  type ManualLaneDiscardReply,
  type ManualLaneStageReply,
  type ManualLaneStartNoLane,
  type ManualLaneStartReply,
  type WorkspaceLaneFailure,
  type WorkspaceLaneMachines,
  type WorkspaceLaneStartReply,
} from "../../../src/lib/api.ts";
import { commandError } from "../commands/errors.ts";
import { mergeRefs, task as taskView } from "../commands/types.ts";
import { type Task, taskId, type WorkspaceId, workspaceId } from "../domain/model.ts";
import { requireTask } from "../storage/task-query.ts";
import { json, text } from "../surface/auth.ts";
import type { Caller } from "./auth.ts";
import {
  audit, callerName, isObject, LANE_OPEN_BODY_LIMIT, type LaneBridge, type LaneRoutes, NO_STORE, parseJson, type Reach,
  serverFailure, UNAVAILABLE,
} from "./lane-terminal.ts";
import type { Services } from "./services.ts";

/** A manual lane's key: `wm-<task>-<first 10 hex of sha256(requestId)>`, as the supervisor names it. */
export function manualLaneKey(task: number, requestId: string): string {
  return `wm-${task}-${createHash("sha256").update(requestId).digest("hex").slice(0, 10)}`;
}

/** The task a manual lane key names, or `null` for a key that is not a manual lane's. */
export function keyTask(key: string): number | null {
  const match = /^wm-(\d{1,15})-[0-9a-f]{10}$/.exec(key);
  return match === null ? null : Number(match[1]);
}

/**
 * A manual start that can open no lane though nothing failed (`ManualLaneStartNoLane`): the task stays as it was, and
 * the message says what to fix.
 */
const noLane = (status: 503, code: ManualLaneStartNoLane["code"], message: string): Response =>
  json(status, { code, message } satisfies ManualLaneStartNoLane, NO_STORE);

/** A runner label, as Dori names a machine. */
const MACHINE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class ManualLaneRoutes {
  readonly #services: Services;
  readonly #bridge: LaneBridge | null;
  readonly #lanes: LaneRoutes;
  /** Tasks with a manual start in flight. */
  readonly #starting = new Set<number>();

  constructor(services: Services, bridge: LaneBridge | null, lanes: LaneRoutes) {
    this.#services = services;
    this.#bridge = bridge;
    this.#lanes = lanes;
  }

  /** `POST /api/tasks/:id/manual-start`, from the app `client` (its `CLIENT_HEADER`). */
  async start(caller: Caller, reach: Reach, id: number, body: string | null, client: string | null): Promise<Response> {
    const ready = this.#ready(caller, reach, body, "start the task again");
    if (ready instanceof Response) return ready;
    const { bridge, requestId } = ready;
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
          return await this.#commit(bridge, id, requestId, staged.laneKey, current.workspaceId, workspace?.machine ?? null, client);
      }
    } finally {
      this.#starting.delete(id);
    }
  }

  /**
   * `POST /api/workspaces/:id/lanes`: opens a lane in workspace `id` for the owner to work in without a task. Several
   * may be open at once; a retry of the same request answers with the lane it opened.
   */
  async open(caller: Caller, reach: Reach, id: number, body: string | null): Promise<Response> {
    const ready = this.#ready(caller, reach, body, "open the lane again");
    if (ready instanceof Response) return ready;
    const { bridge, requestId, machine } = ready;
    if (machine !== undefined && (typeof machine !== "string" || !MACHINE.test(machine))) {
      return text(400, "Toodo API: \"machine\" is not a machine's label; leave it out to let Dori place the lane.\n", NO_STORE);
    }
    const workspace = this.#services.storage.getWorkspace(workspaceId(id));
    if (workspace === null) return text(404, `Toodo API: there is no workspace ${id}.\n`, NO_STORE);
    if (workspace.archivedAt !== null) return text(409, `Toodo API: workspace ${id} is archived.\n`, NO_STORE);
    let staged: ManualLaneStageReply;
    try {
      staged = await bridge.stage({ workspace: id, requestId, ...(machine === undefined ? {} : { machine }) });
    } catch {
      audit("open unavailable", { caller: callerName(caller), workspace: id });
      return UNAVAILABLE();
    }
    audit(`open ${staged.outcome}`, { caller: callerName(caller), workspace: id, ...("laneKey" in staged ? { lane: staged.laneKey } : {}) });
    if (staged.outcome === "failed") {
      const code = staged.cause === undefined ? {} : { code: `${staged.cause}-failed` as const };
      return json(502, { ...code, message: `Toodo API: ${staged.detail}` } satisfies WorkspaceLaneFailure, NO_STORE);
    }
    const reply: WorkspaceLaneStartReply = staged.outcome === "staged" ? { outcome: "started", laneKey: staged.laneKey } : staged;
    return json(200, reply, NO_STORE);
  }

  /**
   * `GET /api/lane-machines`: where a lane without a task opens in each open workspace, and which machines cannot open
   * one, for whoever may see lanes.
   */
  async machines(caller: Caller, reach: Reach): Promise<Response> {
    const refusal = this.#lanes.refuseWatch(caller, reach);
    if (refusal !== null) return refusal;
    if (this.#bridge === null) return noLane(503, "no-supervisor", "Toodo API: this server runs no Dori supervisor, so no lane can open.");
    const workspaces = this.#services.reader.listWorkspaces().filter(({ archivedAt }) => archivedAt === null)
      .map(({ id, machine, repository }) => ({ id, machine, repository }));
    const reply = await this.#bridge.machines({ workspaces }).catch(() => null);
    if (reply === null) return UNAVAILABLE();
    return reply.ok ? json(200, reply.workspaces satisfies WorkspaceLaneMachines[], NO_STORE) : serverFailure(502, `Toodo API: ${reply.error}`);
  }

  /**
   * The supervisor, the request id and the unchecked `machine` of a manual start `caller` may make, or its refusal;
   * `again` is what to do once Dori runs.
   */
  #ready(caller: Caller, reach: Reach, body: string | null, again: string): { bridge: LaneBridge; requestId: string; machine: unknown } | Response {
    const refusal = this.#lanes.refuseControl(caller, reach);
    if (refusal !== null) return refusal;
    if (body === null) return text(413, `Toodo API: a manual start is at most ${LANE_OPEN_BODY_LIMIT} bytes.\n`, NO_STORE);
    const parsed = parseJson(body);
    const requestId = isObject(parsed) ? parsed.requestId : undefined;
    if (typeof requestId !== "string" || !MANUAL_START_REQUEST_ID.test(requestId)) {
      return text(400, "Toodo API: the body is not a manual start: send { \"requestId\": <8 to 64 of A-Z a-z 0-9 _ -> }.\n", NO_STORE);
    }
    if (this.#bridge === null) {
      return noLane(503, "no-supervisor", `Toodo API: this server runs no Dori supervisor, so no lane can open; run Dori on this server, then ${again}.`);
    }
    return { bridge: this.#bridge, requestId, machine: isObject(parsed) ? parsed.machine : undefined };
  }

  /** Why `found` cannot be started by a manual start now, or `null` when it can. */
  #startable(found: Task, workspace: WorkspaceId, machine?: string | null): string | null {
    if (found.status !== "planned") return `task ${found.id} is ${found.status}, not planned`;
    // A paused task resumes through a manual lane too, unless an autopilot lane (a `lane:` ref no manual key matches)
    // resumes it.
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
    client: string | null,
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
      this.#services.tasksChangedInApp(client);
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
}
