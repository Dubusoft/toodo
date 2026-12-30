import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  type LaneMachineBlock, type LaneMachinesRequest, MANUAL_START_REQUEST_ID, type ManualLaneDiscard, type ManualLaneDiscardReply, type ManualLaneStage, type ManualLaneStageReply,
  type WorkspaceLaneMachines,
} from "../../../../../src/lib/api.ts";
import { workspaceRepo } from "./autopilot-plan.ts";
import { WorktreeInstallError } from "./worktree-install.ts";
import { closeLane, type FlowDeps } from "./done-flow.ts";
import type { ManualLaunch } from "./launch.ts";
import { admitLaunch, createLaunchWorktree, defaultWorktreeBase, type LaunchOutcome, type PlacedLaunch, placeLaunch, removeLaunchWorktree, WorktreePlaceError, worktreePlace } from "./launch-service.ts";
import { resumeLane } from "./pause.ts";
import { LOCAL_MACHINE, verdictLine } from "./placement.ts";
import { LANE_KEY, type Lane, statusOf } from "./registry.ts";
import { readRunnerRows } from "./runner/hub.ts";
import { tryStateLock } from "./state-lock.ts";
import { ToodoClient } from "./toodo-client.ts";

/*
 * Web-manual lanes: the owner starts a planned task from the web app, or opens a lane in a workspace to work without a
 * task, and the core asks the supervisor to stage the lane (host -> Worker `manual-start`). The lane is placed and
 * admitted like any launch, but a held machine is answered held (nothing is queued), the agent starts sandboxed with no
 * keywords, prompt or session and waits idle, and a task is not linked here: the core commits it (in_progress with ref
 * `lane:<key>`) only after `staged`, and discards the candidate when it loses the task to another start. A workspace
 * with a GitHub repository starts the lane in its own worktree on the placed machine (createLaunchWorktree, as
 * `dori launch --worktree`), or answers failed with the next step when that cannot be made: it never falls back to the
 * runner's default folder. A repo-less workspace keeps that folder.
 *
 * A task has one manual lane at a time, which a later start of it finds again. A workspace may have several: each
 * request opens its own, recorded with `Lane.workspace` and no task. The owner may pick the machine of such a lane: it
 * is placed as `dori launch --machine` is, so it opens there or not at all. `laneMachines` says beforehand where a lane
 * opens without a pick and which machines cannot open one, by the same placement.
 */

/**
 * What a manual start reads of its task or workspace: the lane's title and the workspace placement pins the lane to.
 */
export type ManualTask = { readonly title: string; readonly machine: string | null; readonly repository: string | null };

/** FlowDeps plus the task and workspace reads (default: toodo-server's read API, as the autopilot reader). */
export type ManualStartDeps = FlowDeps & {
  readonly manualTask?: (task: number) => Promise<ManualTask | undefined>;
  readonly manualWorkspace?: (workspace: number) => Promise<ManualTask | undefined>;
};

const requestHash = (requestId: string): string => createHash("sha256").update(requestId).digest("hex").slice(0, 10);

/** The lane key of a manual start: stable for one task + request id, `wm-<task>-<first 10 hex of sha256(requestId)>`. */
export const manualLaneKey = (task: number, requestId: string): string =>
  `wm-${task}-${requestHash(requestId)}`;

/** The lane key of a lane opened in a workspace without a task, stable for one request id as `manualLaneKey` is. */
export const workspaceLaneKey = (workspace: number, requestId: string): string => `ws-${workspace}-${requestHash(requestId)}`;

const toodoManualTask = (deps: Pick<FlowDeps, "tunables">) => async (id: number): Promise<ManualTask | undefined> => {
  const client = new ToodoClient(deps.tunables.toodoEvents);
  const task = await client.task(id);
  if (!task) return undefined;
  const workspace = await client.workspace(task.workspaceId);
  return workspace && { title: task.title, ...workspace };
};

const toodoManualWorkspace = (deps: Pick<FlowDeps, "tunables">) => async (id: number): Promise<ManualTask | undefined> => {
  const workspace = await new ToodoClient(deps.tunables.toodoEvents).workspace(id);
  return workspace && { title: workspace.name ?? `Workspace ${id}`, machine: workspace.machine, repository: workspace.repository };
};

/** The stub brief: task context on disk for the lane to read, never typed into it. */
const manualBrief = (task: number, title: string): string => [
  `# ${title.replace(/\s+/g, " ").trim()}`,
  "",
  `Toodo task #${task}, started by its owner from the Toodo web app.`,
  "This is a manual lane: its owner works in it from the web terminal. This brief is context, not a goal: wait for the owner's instructions, and leave completing the task to the owner.",
  "",
].join("\n");

const workspaceBrief = (workspace: number, name: string): string => [
  `# Work in ${name.replace(/\s+/g, " ").trim()}`,
  "",
  `The owner opened this lane from the Toodo web app to work in workspace ${workspace}, without a task.`,
  "This is a manual lane: its owner works in it from its conversation and its web terminal, and ends it. This brief is context, not a goal: wait for the owner's instructions. No Toodo task belongs to this lane.",
  "",
].join("\n");

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

/** Serializes the manual starts and closes of one task, or of one lane without a task. */
export const manualLock = (deps: FlowDeps, lane: Pick<Lane, "key" | "task">): (() => void) | undefined =>
  tryStateLock(join(deps.registry.dir, `manual-${lane.task ?? lane.key}.lock.sqlite`));

/**
 * What a lane opened in a workspace without a task gives placement: the machine the owner picked, which it never
 * leaves, else the workspace's own, which is only preferred.
 */
const workspacePlacement = (workspace: Pick<ManualTask, "machine" | "repository">, picked: string | undefined): Pick<ManualLaunch, "machine" | "home"> => {
  const machine = workspace.machine?.trim();
  return picked !== undefined ? { machine: picked } : machine ? { home: { machine, repository: workspace.repository } } : {};
};

/** Where a lane without a task opens in each workspace, and why a machine cannot open one. Starts nothing. */
export const laneMachines = async (deps: ManualStartDeps, request: LaneMachinesRequest): Promise<WorkspaceLaneMachines[]> => {
  const { stateDir } = deps.config;
  // One observation of each machine serves every workspace.
  const seen = new Map<string | undefined, ReturnType<FlowDeps["ops"]["observeMachine"]>>();
  const observeMachine: FlowDeps["ops"]["observeMachine"] = (machine) => {
    const observed = seen.get(machine) ?? deps.ops.observeMachine(machine);
    seen.set(machine, observed);
    return observed;
  };
  const cached = { ...deps, ops: { ...deps.ops, observeMachine } };
  const labels = [...new Set([LOCAL_MACHINE, ...readRunnerRows(stateDir).map((row) => row.label)])];
  return await Promise.all(request.workspaces.map(async (workspace) => {
    const key = `ws-${workspace.id}`, repo = workspaceRepo(workspace.repository);
    const place = (picked?: string) =>
      placeLaunch(cached, { kind: "manual", key, title: key, brief: "", done: "", manualRequest: "", workspace: workspace.id, ...(repo ? { repo } : {}), ...workspacePlacement(workspace, picked) });
    const blocked = async (label: string): Promise<LaneMachineBlock | null> => {
      const { machine, plan: { check } } = await place(label);
      const detail = check.verdict.reasons.join(" | ");
      // Only a machine that could not be observed has no pane cap.
      if (!check.verdict.ok && check.paneCap === undefined) return { code: "disconnected", detail };
      try {
        if (repo) await worktreePlace(deps, key, machine, repo);
      } catch (e) {
        if (!(e instanceof WorktreePlaceError)) throw e;
        return { code: e.missing === "checkout" ? "no-repository" : "no-worktree-root", detail: e.message };
      }
      return check.verdict.ok ? null : { code: "no-room", detail };
    };
    const [placed, machines] = await Promise.all([place(), Promise.all(labels.map(async (label) => ({ label, blocked: await blocked(label) })))]);
    return { workspace: workspace.id, machine: placed.target, machines };
  }));
};

/** What a manual lane is for, as its messages name it. */
export const manualSubject = (lane: Pick<Lane, "key" | "task">): string => lane.task === undefined ? `lane ${lane.key}` : `task #${lane.task}`;

/** What a registered web-manual lane answers a stage: staged once its start is confirmed, unconfirmed while it is not. */
const registered = (lane: Lane, wanted: Pick<Lane, "key" | "task" | "workspace">, again: string): ManualLaneStageReply => {
  if (!lane.webManual || lane.task !== wanted.task || lane.workspace !== wanted.workspace) {
    return { outcome: "failed", detail: `lane ${lane.key} is not a web-manual lane of ${wanted.workspace === undefined ? manualSubject(wanted) : `workspace ${wanted.workspace}`}` };
  }
  if (statusOf(lane) === "closed") return { outcome: "failed", detail: `lane ${lane.key} is closed; ${again}` };
  if (lane.launchReservation !== undefined || !lane.pane) return { outcome: "unconfirmed", laneKey: lane.key, detail: `the start of lane ${lane.key} is not confirmed yet` };
  return { outcome: "staged", laneKey: lane.key };
};

/** `registered`, once a lane paused with its task goes on: starting a paused manual task again resumes its lane. */
const goesOn = async (deps: FlowDeps, lane: Lane, wanted: Pick<Lane, "key" | "task" | "workspace">, again: string): Promise<ManualLaneStageReply> => {
  const reply = registered(lane, wanted, again);
  if (reply.outcome !== "staged" || statusOf(lane) !== "paused") return reply;
  const { code, lines } = await resumeLane(deps, lane, "Resumed in the app", undefined, "owner");
  return code === 3 ? { outcome: "failed", detail: `its lane ${lane.key} did not go on (${lines.join("; ")}); ${again}` } : reply;
};

/** Closes a candidate this request started that cannot be used: `failed` once it is closed, `unconfirmed` while that is unknown. */
const closeCandidate = async (deps: FlowDeps, lane: Lane, why: string): Promise<ManualLaneStageReply> => {
  try {
    const closed = await closeLane(deps, lane, `web-manual start abandoned: ${why}`, { cancelled: { reason: why }, force: true });
    if (closed.closed) return { outcome: "failed", detail: why };
    return { outcome: "unconfirmed", laneKey: lane.key, detail: `${why}; its close was refused: ${closed.lines.at(-1) ?? "unknown"}` };
  } catch (e) {
    return { outcome: "unconfirmed", laneKey: lane.key, detail: `${why}; its close failed: ${message(e)}` };
  }
};

/**
 * Places, admits (held never queues) and launches a manual lane, or finds the one this request (or, for a task, a live
 * unlinked manual lane of it) already staged. Never links the task (no linkLaneTask), never types a goal. A reused lane
 * of an earlier request is rebound to this request, so this request's discard closes it.
 */
export const startManualLane = async (deps: ManualStartDeps, stage: ManualLaneStage): Promise<ManualLaneStageReply> => {
  // The host stops waiting after 150s. Leave 55s for the 45s startup probe and reply.
  const installBy = deps.clock.now() + 95_000;
  const { requestId } = stage;
  const picked = "machine" in stage ? stage.machine : undefined;
  const [task, workspace] = "task" in stage ? [stage.task, undefined] : [undefined, stage.workspace];
  const id = task ?? workspace;
  const subject = task === undefined ? "workspace" : "task";
  if (id === undefined || !Number.isSafeInteger(id) || id <= 0 || !MANUAL_START_REQUEST_ID.test(requestId)) {
    return { outcome: "failed", detail: `the ${subject} id or request id is malformed` };
  }
  const key = task === undefined ? workspaceLaneKey(id, requestId) : manualLaneKey(id, requestId);
  const target = { key, ...(task === undefined ? { workspace: id } : { task }) };
  const again = task === undefined ? "open the lane again" : "start the task again";
  const release = manualLock(deps, target);
  if (!release) return { outcome: "unconfirmed", laneKey: key, detail: `another manual start of ${manualSubject(target)} is still running` };
  try {
    const own = await deps.registry.read(key);
    if (own) return await goesOn(deps, own, target, again);
    const live = task === undefined ? undefined : (await deps.registry.open()).find((l) => l.webManual && l.task === task);
    if (live) {
      const reply = await goesOn(deps, live, target, again);
      if (reply.outcome === "staged") await deps.registry.patch(live.key, { manualRequest: requestId });
      return reply;
    }
    let wanted: ManualTask | undefined;
    const named = task === undefined ? `workspace ${id}` : `task #${task} or its workspace`;
    try {
      wanted = await (task === undefined ? (deps.manualWorkspace ?? toodoManualWorkspace(deps))(id) : (deps.manualTask ?? toodoManualTask(deps))(task));
    } catch (e) {
      return { outcome: "failed", detail: `${named} is unreadable: ${message(e)}` };
    }
    if (!wanted) return { outcome: "failed", detail: `${named} is not in Toodo` };
    const brief = join(deps.config.stateDir, "manual", key, "brief.md");
    mkdirSync(dirname(brief), { recursive: true });
    writeFileSync(brief, task === undefined ? workspaceBrief(id, wanted.title) : manualBrief(task, wanted.title), { mode: 0o600 });
    const repo = workspaceRepo(wanted.repository);
    const input: ManualLaunch = {
      kind: "manual", title: wanted.title, brief, done: "", thread: "none", manualRequest: requestId, ...target, ...(repo ? { repo } : {}),
      // A task launch reads its workspace's machine itself (placeLaunch).
      ...(task === undefined ? workspacePlacement(wanted, picked) : {}),
    };
    let outcome: LaunchOutcome;
    let made: { readonly path: string; readonly checkout: string; readonly line: string } | undefined;
    let placed: PlacedLaunch | undefined;
    // A worktree made by this call (not a reused one) goes when no lane was registered to own it.
    const removeMade = async (): Promise<void> => {
      if (placed && made?.line.startsWith("WORKTREE_CREATED ")) await removeLaunchWorktree(deps, input, placed, made.path, made.checkout);
    };
    try {
      placed = await placeLaunch({ ...deps, workspaceLookup: async () => wanted }, input);
      const { verdict } = placed.plan.check;
      // A machine without room gets no worktree.
      if (!verdict.ok) return { outcome: "held", detail: verdictLine(placed.target, verdict) };
      if (repo) {
        try {
          // reuse: a retried request of this key may already have made the worktree.
          made = await createLaunchWorktree(deps, input, placed, { repo, base: await defaultWorktreeBase(deps, repo, input.done), reuse: true, installBy });
        } catch (e) {
          if (e instanceof WorktreeInstallError) return { outcome: "failed", cause: "install", detail: e.message };
          return { outcome: "failed", cause: "worktree", detail: `${message(e)}; add a checkout of ${repo} to machine ${placed.target}'s runner (dori placement lists them) or clear the workspace repository, then ${again}` };
        }
        placed = { ...placed, cwd: made.path };
      }
      outcome = await admitLaunch(deps, made ? { ...input, cwd: made.path } : input, placed, () => {});
    } catch (e) {
      // A launch that may have started keeps its reservation (launch.ts startFailure): the key is reconciled, not reused.
      const left = await deps.registry.read(key);
      if (!left) await removeMade();
      return left && statusOf(left) !== "closed" ? { outcome: "unconfirmed", laneKey: key, detail: message(e) } : { outcome: "failed", detail: message(e) };
    }
    if (outcome.kind === "held") {
      // The last slot went to another launch while the worktree was made.
      await removeMade();
      return { outcome: "held", detail: verdictLine(outcome.target, outcome.verdict) };
    }
    if (outcome.startup.startsWith("STARTUP_OK ")) return { outcome: "staged", laneKey: key };
    return await closeCandidate(deps, outcome.lane, `its agent did not start idle (${outcome.startup})`);
  } finally { release(); }
};

/**
 * Closes the lane `discard.laneKey` only when it is a webManual lane with manualRequest === discard.requestId. Any other
 * lane (or none) is left alone and answers `closed`: nothing this request staged runs there.
 */
export const discardManualLane = async (deps: FlowDeps, discard: ManualLaneDiscard): Promise<ManualLaneDiscardReply> => {
  if (!LANE_KEY.test(discard.laneKey)) return { outcome: "closed" };
  const lane = await deps.registry.read(discard.laneKey);
  if (!lane || !lane.webManual || lane.manualRequest !== discard.requestId || statusOf(lane) === "closed") return { outcome: "closed" };
  const release = manualLock(deps, lane);
  if (!release) return { outcome: "unconfirmed", detail: `a manual start of ${manualSubject(lane)} is still running` };
  try {
    const fresh = await deps.registry.read(lane.key);
    if (!fresh || fresh.manualRequest !== discard.requestId || statusOf(fresh) === "closed") return { outcome: "closed" };
    const reply = await closeCandidate(deps, fresh, "the task was started elsewhere");
    return reply.outcome === "unconfirmed" ? { outcome: "unconfirmed", detail: reply.detail } : { outcome: "closed" };
  } finally { release(); }
};
