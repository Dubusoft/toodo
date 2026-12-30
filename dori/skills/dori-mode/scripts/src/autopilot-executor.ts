import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import {
  attemptReleased, autopilotLaneKey, depSatisfied, laneKeyOf, LAUNCH_ACTION, ledgerRows, ledgerState, OWNER_REF, OWNER_REF_UNVERIFIED_FIX,
  notStartedReason, ownerEndedAtOf, ownerRefFailureText, ownerWordUnverified, rearmedThrough, releaseAttempt,
} from "./autopilot.ts";
import { isRecord } from "./guards.ts";
import { blogCheck } from "./autopilot-blog.ts";
import { oracleCheck } from "./autopilot-oracle.ts";
import { type AutopilotDeps, EXECUTE_ACTION as EXECUTE, autopilotLaunchLockPath, liveJudgeDeps, readPause, reserveAutopilot } from "./autopilot-cli.ts";
import { type AutopilotContract, type LanePolicy, planTask, REPO_MISMATCH_FIX, taskRepo } from "./autopilot-plan.ts";
import type { FlowDeps } from "./done-flow.ts";
import { type LaunchInput, SandboxRefusal, StartRefusal, type TaskLaunch, validateLaunch } from "./launch.ts";
import { laneReportFile, missingLaneFiles, prerequisitePlans } from "./lane-files.ts";
import { admitLaunch, createLaunchWorktree, type LaunchOutcome, placeLaunch, type PlacedLaunch } from "./launch-service.ts";
import { type Observed, type Operation, type OperationSpec, type OperationStore, perform, plan, reconcile, settleOperation } from "./operations.ts";
import type { Lane } from "./registry.ts";
import { type RepoFacts, readRepoFacts, repoBase } from "./repo-facts.ts";
import { dequeueLaunch, launchQueue, type QueuedLaunch } from "./routing.ts";
import { ensureRunnerSubdir } from "./runner/fs-safety.ts";
import { laneStartAttempted, readRunnerRows, runnerWorktreeRoot } from "./runner/hub.ts";
import { laneEventsAfter } from "./runner/lanes-hub.ts";
import { RUNNER_JOURNAL_RETENTION_MS } from "./runner/serve.ts";
import { machineRunner } from "./lane-ops.ts";
import { acquireStateLock } from "./state-lock.ts";
import { withTaskContext } from "./task-context.ts";
import { ToodoClient, ToodoWriter } from "./toodo-client.ts";

/**
 * Durable autopilot executions, one sequence and stable step ids per reserved lane key. Receipts live on the sequence
 * row before a step is verified; an interrupted effect is read back, never guessed. A launch whose lane.start may have
 * left for a runner is never sent again, even when a later read proves absence: absence fails this attempt, uncertainty
 * asks the lead once. Only a launch a restart interrupted before its lane.start left (launchNeverSent) runs again,
 * under its own key.
 *
 * HOLD admission has its own row and leaves the launch planned. A queued key is drained only by that same execution,
 * after checking pause and the contract again. Queue presence never proves an attempted launch did not happen.
 *
 * A repo task starts in its own worktree <worktree root>/<repo name>-<key> on the machine it is placed on, made before
 * the lane starts by createLaunchWorktree (`dori launch --worktree`'s runner ops, reused when a resumed launch already
 * made it): the runner names the repo's omo memory in it, and omo binds a session's memory from its cwd at start, so
 * lanes of one repo share a memory only when they start inside a worktree that names it. When no worktree can be made
 * (no checkout on that machine, a failed fetch) nothing is admitted or launched: an AUTOPILOT_WORKTREE_FAILED line is
 * logged and the task goes to review with `worktree-failed: <why>`, never to the shared checkout or a cwd-less start.
 * A placed runner that is disconnected (no admitted connection, so no request was sent and nothing started) is not a
 * failure: when the worktree, validation or the start meets it, an AUTOPILOT_RUNNER_WAIT line is logged and the
 * execution stays open and held, keeping its reservation and attempt, until that runner reconnects; the next pass then
 * runs the same execution again from the guard.
 * Remote placement deliberately drops the runner's declared checkout; the lane starts in the worktree made on that machine.
 * A local repo-less lane cannot start under stateDir (the lane sandbox hides it) and gets a work folder the owner can
 * find, so it starts in an empty <local worktree root>/<key>. The runner refuses a
 * missing explicit cwd, so
 * the directory is created first (parents recursively, then the leaf by ensureRunnerSubdir: idempotent, refuses a
 * symlink). No known root is review, never a launch.
 * The executor writes no brief file: the lane launches from the brief journaled at plan time (briefText), and launchLane
 * writes the lane's snapshot once the key is reserved.
 */

type Terminal = "launched" | "review" | "failed" | "ambiguous";

/**
 * How long an interrupted launch whose lane is registered may read back unknown before it is settled ambiguous. A
 * restart reconciles before the runner reconnects and replays the start's answer; this covers the reconnect, the
 * replay and the runner's own lane.start timeout several times over.
 */
export const LAUNCH_READBACK_GRACE_MS = 10 * 60_000;

/**
 * Starts of one execution, START_RETRY_DELAY_MS apart, that may fail with nothing started before the execution fails the
 * task's attempt: a start_task toodo-server did not apply, or a runner's sandbox check timing out (it runs under the
 * runner's own 30 s limit, which a loaded host overruns). Until then the execution stays open and tries again.
 */
export const START_ATTEMPTS = 3;
export const START_RETRY_DELAY_MS = 2 * 60_000;

const sandboxTimedOut = (e: SandboxRefusal): boolean => e.code === "SANDBOX_UNAVAILABLE" && /timed out/.test(e.message);

/**
 * The runner label of an error saying that runner is disconnected, as RunnerUnavailable, LaneOpsError and launch.ts's
 * LaunchError wrapper word it; else undefined. Only `disconnected` counts: no request was sent, so nothing started.
 * A `timeout` or `lost` runner may have acted and stays a failure.
 */
const disconnectedRunner = (e: unknown): string | undefined =>
  /\bRUNNER_UNAVAILABLE runner=(\S+) disconnected\b/.exec(e instanceof Error ? e.message : String(e))?.[1];

/**
 * An execution's current result. Held and paused executions retain their original reservation. A throw is kept to its
 * task: `error` before any execution existed (nothing started), `interrupted` inside an open one (the next pass resumes it).
 */
export type ExecutorResult = {
  readonly taskId: number;
  readonly laneKey?: string;
  readonly kind: Terminal | "held" | "paused" | "disabled" | "refused" | "error" | "interrupted";
  readonly reasons?: readonly string[];
};

/** All world reads and effects are injected. notify must durably deduplicate its stable id (the supervisor journal). */
export type ExecutorDeps = Omit<AutopilotDeps, "toodo"> & {
  readonly stateDir: string;
  readonly ciMergeBase: string;
  readonly toodo: () => Pick<ToodoClient, "task" | "tasksByIds" | "flaggedTasks" | "workspaceRepository" | "ownerRefFailures" | "taskContext">;
  readonly writer: Pick<ToodoWriter, "startTask" | "read" | "reportBlocker" | "pause">;
  readonly readLane: (key: string) => Promise<Lane | null | undefined>;
  /** done requires STARTUP_OK evidence; not-done requires positive evidence nothing started, not registry absence. */
  readonly observeLaunch: (input: LaunchInput) => Promise<Observed>;
  /**
   * Whether an admission attempted at `since`, by a process that is gone, provably never sent its lane.start: true only
   * on positive evidence. Meaningless while the launching process lives, since its start may leave the next moment.
   */
  readonly launchNeverSent: (input: LaunchInput, since: number) => Promise<boolean>;
  /** Removes the reservation `token` a dead launch left on lane `key`. */
  readonly releaseReservation: (key: string, token: string) => Promise<void>;
  readonly place: (input: LaunchInput) => Promise<PlacedLaunch>;
  readonly validate: (input: LaunchInput) => Promise<void>;
  readonly admit: (input: LaunchInput, placed: PlacedLaunch) => Promise<LaunchOutcome>;
  readonly queue: () => readonly QueuedLaunch[];
  readonly dropQueued: (key: string) => void;
  /** Runner `label`'s reported worktree root (runner/hub.ts runnerWorktreeRoot); undefined for the local runner refuses local placement. */
  readonly worktreeRoot: (label: string) => string | undefined;
  /** Creates the empty local lane directory and its parents; an existing directory is fine. */
  readonly makeLaneDir: (path: string) => Promise<void>;
  /** Makes (or, already there, reuses) the lane's worktree of `repo` at `base` (`origin/<branch>`) on its placed machine; returns its path. */
  readonly makeWorktree: (input: LaunchInput, placed: PlacedLaunch, repo: string, base: string) => Promise<string>;
  readonly notify: (id: string, line: string) => void;
  /** Whether runner `runner` (a label such as `local`) has an admitted connection now. */
  readonly connected: (runner: string) => Promise<boolean>;
  /** The repo's real base branch and CI (readRepoFacts); absent or undefined keeps the configured merge base. */
  readonly repoFacts?: (repo: string) => Promise<RepoFacts | undefined>;
};

type Execution = {
  readonly taskId: number;
  readonly laneKey: string;
  readonly title: string;
  readonly contract: AutopilotContract;
  readonly brief: string;
  readonly resultBrief?: TaskLaunch["resultBrief"];
  /** The lane policy from the task's refs (planTask). Absent in executions planned before it. */
  readonly policy?: LanePolicy;
  readonly input?: LaunchInput;
  readonly placed?: PlacedLaunch;
  readonly startup?: string;
  readonly notStarted?: boolean;
  /** Binding admission returned HOLD after placement passed; no launch effect happened. */
  readonly heldAdmission?: true;
  /** A start that failed with nothing started is tried again no earlier than this (START_ATTEMPTS). */
  readonly startRetryAt?: number;
  /** The runner a step found disconnected before anything started; the execution waits for it to reconnect. */
  readonly runnerWait?: string;
  readonly notified?: boolean;
  readonly outcome?: Terminal;
  readonly reasons?: readonly string[];
};

/** A sequence row's execution, checked shallowly: corrupt or older data fails here by name, not as an undefined read later. */
const dataOf = (row: Operation): Execution => {
  let data: unknown;
  try { data = JSON.parse(row.data ?? ""); } catch { data = undefined; }
  const missing = isRecord(data)
    ? [typeof data.taskId !== "number" && "taskId", typeof data.laneKey !== "string" && "laneKey", !isRecord(data.contract) && "contract"].filter((f) => f !== false)
    : ["JSON object"];
  if (missing.length > 0) throw new Error(`AUTOPILOT_EXECUTION_MALFORMED ${row.id} data has no valid ${missing.join(", ")}`);
  return data as Execution;
};
const step = (row: Operation, name: string, data: unknown): OperationSpec =>
  ({ lane: row.lane, action: `autopilot-${name}`, target: row.target, data: JSON.stringify(data) });
const stepId = (row: Operation, name: string): string => `${row.lane}/autopilot-${name}/${row.target}`;
const resultOf = (data: Execution, kind: ExecutorResult["kind"]): ExecutorResult =>
  ({ taskId: data.taskId, laneKey: data.laneKey, kind, ...(data.reasons ? { reasons: data.reasons } : {}) });
const save = (deps: ExecutorDeps, row: Operation, patch: Partial<Execution>): Execution => {
  const current = deps.store.get(row.id)!;
  const data = { ...dataOf(current), ...patch };
  deps.store.put({ ...current, data: JSON.stringify(data), updatedAt: deps.now() });
  return data;
};

/** `attempt`: the executor runs one attempt per task, attempt 1 unless the owner covered earlier ones (ledgerState through + 1). */
const prepare = async (deps: ExecutorDeps, taskId: number, attempt: number) => {
  const reader = deps.toodo();
  const task = await reader.task(taskId);
  if (!task) return { kind: "review" as const, reasons: ["task-missing"] };
  const [tasks, workspaceRepository, ownerRefFailures] = await Promise.all([
    reader.tasksByIds(task.dependsOn), reader.workspaceRepository(task.workspaceId), reader.ownerRefFailures(task.refs),
  ]);
  const reportFile = laneReportFile(deps.stateDir, autopilotLaneKey(taskId, attempt));
  const repo = taskRepo(workspaceRepository);
  const repoFacts = repo && deps.repoFacts ? await deps.repoFacts(repo) : undefined;
  const planned = planTask({
    task, tasks: new Map(tasks.map((t) => [t.id, t])), config: deps.config, workspaceRepository, reportFile,
    plans: prerequisitePlans(deps.stateDir, tasks), ...(repoFacts ? { repoFacts } : {}),
  });
  if (planned.kind === "review") return planned;
  const reasons: string[] = [];
  // A repo without the merge base runs on its default branch; the supervisor then never merges its PR (the owner does).
  // A feature base the task chose (planTask already refused deployment branches) is merged by the owner too, so the
  // mismatch applies only to the repo's own base.
  const { base } = planned.contract;
  const ownBase = repoFacts ? repoBase(repoFacts) : deps.config.mergeBase;
  if (base === ownBase && base !== deps.ciMergeBase && !(repoFacts && !repoFacts.hasMergeBase && base === repoFacts.defaultBranch)) reasons.push("merge-base-mismatch");
  if (!task.autopilot) reasons.push("not-flagged");
  if (!task.refs.some((ref) => OWNER_REF.test(ref))) reasons.push("owner-ref-missing");
  else if (ownerWordUnverified(task.refs, ownerRefFailures)) {
    reasons.push(`owner-ref-unverified: ${ownerRefFailureText(task.refs, ownerRefFailures).join("; ")}; ${OWNER_REF_UNVERIFIED_FIX}`);
  }
  if (!task.criteria.length) reasons.push("criteria-missing");
  if (oracleCheck(task).missing.length > 0) reasons.push("oracle-missing");
  const blog = blogCheck(task);
  if (blog.applies && !blog.recorded) reasons.push("experience-missing");
  if (task.wait) reasons.push("waiting");
  for (const id of task.dependsOn) {
    const dep = tasks.find((t) => t.id === id);
    if (!dep || dep.workspaceId !== task.workspaceId || !depSatisfied(dep)) reasons.push(`prerequisite-open:${id}`);
  }
  // Nobody reads an autopilot brief before its launch: a lead file it names but cannot ship stops it here instead.
  for (const path of missingLaneFiles(deps.stateDir, planned.brief, reportFile)) reasons.push(`lane-file-missing:${path}`);
  return reasons.length ? { kind: "review" as const, reasons } : { ...planned, task };
};

/** Whether review `reasons` name only open prerequisites (`prerequisite-open:<id>`, prepare). */
const prerequisiteOnly = (reasons: readonly string[] | undefined): boolean =>
  reasons !== undefined && reasons.length > 0 && reasons.every((r) => r.startsWith("prerequisite-open:"));

/**
 * Finish the ledger and its follow-up before closing the sequence; a crash resumes any unfinished follow-up. A failed or review
 * execution that started the task pauses it back to planned (Toodo pause), so a later re-arm can relaunch it; one stopped
 * only by an open prerequisite releases its attempt instead, so the task relaunches by itself once that is done.
 */
const finish = async (deps: ExecutorDeps, row: Operation): Promise<ExecutorResult> => {
  const data = dataOf(deps.store.get(row.id)!);
  const outcome = data.outcome!;
  const state = outcome === "launched" ? "verified" : outcome === "ambiguous" ? "ambiguous" : "failed";
  const reservationId = `${row.lane}/${LAUNCH_ACTION}/${row.target}`;
  const detail = data.reasons?.join(", ") ?? outcome;
  // The owner ended the lane while it started: its close already settled the attempt and stopped the task.
  const attempt = deps.store.get(reservationId);
  if (attempt && ownerEndedAtOf(attempt) !== undefined) {
    settleOperation(deps.store, deps.now(), row.id, state, detail);
    return resultOf(data, outcome);
  }
  const released = outcome === "review" && prerequisiteOnly(data.reasons);
  const settled = await perform(deps.store, deps.now, step(row, "settle", { laneKey: data.laneKey, reservationId, state, base: data.contract.base }),
    async () => {
      // Stopped only because a prerequisite is open, nothing launched: the attempt is released (ledgerState), so the
      // task launches again by itself once its prerequisites are done.
      const reservation = deps.store.get(reservationId);
      if (released && reservation) deps.store.put({ ...reservation, data: releaseAttempt(reservation), updatedAt: deps.now() });
      settleOperation(deps.store, deps.now(), reservationId, state, detail);
      return { ok: true, detail };
    },
    async () => !deps.store.get(reservationId) || deps.store.get(reservationId)?.state === state ? "done" : "not-done");
  if (settled.op.state !== "verified") return resultOf(data, "ambiguous");
  if (outcome === "review" || outcome === "failed") {
    const dropped = await perform(deps.store, deps.now, step(row, "drop-held", { laneKey: data.laneKey }),
      async () => { deps.dropQueued(data.laneKey); return { ok: true, detail: "removed held launch" }; },
      async () => deps.queue().some((q) => q.key === data.laneKey) ? "not-done" : "done");
    if (dropped.op.state !== "verified") return resultOf(data, outcome);
  }
  // The lead hears of it before the writes to Toodo, which may be what fails.
  // The journal enqueue is idempotent by id. A lost receipt may enqueue the same id, never a second notification.
  const id = stepId(row, "notice");
  const notified = await perform(deps.store, deps.now, step(row, "notice", { laneKey: data.laneKey, outcome, detail }), async () => {
    deps.notify(id, `AUTOPILOT_EXECUTOR_${outcome.toUpperCase()} #${data.taskId} lane=${data.laneKey} ${detail}`);
    save(deps, row, { notified: true });
    return { ok: true, detail: "journaled" };
  }, async () => dataOf(deps.store.get(row.id)!).notified ? "done" : "not-done");
  if (notified.op.state !== "verified") return resultOf(data, outcome);
  if (outcome === "failed") {
    const note = `${notStartedReason(data.laneKey)}${detail}`;
    const blocked = await perform(deps.store, deps.now, step(row, "blocker", { taskId: data.taskId, note }),
      async () => { await deps.writer.reportBlocker(data.taskId, note); return { ok: true, detail: note }; },
      async () => (await deps.writer.read(data.taskId)).notes.some((n) => n.kind === "blocker" && n.body === note) ? "done" : "not-done");
    if (blocked.op.state !== "verified") return resultOf(data, outcome);
  }
  if ((outcome === "review" || outcome === "failed") && deps.store.get(stepId(row, "start-task"))?.state === "verified") {
    const current = await deps.writer.read(data.taskId);
    if (current.status === "in_progress" && current.refs.includes(`lane:${data.laneKey}`)) {
      const reason = `${notStartedReason(data.laneKey)}${detail}`;
      const paused = await perform(deps.store, deps.now, step(row, "pause", { taskId: data.taskId, reason }),
        async () => { await deps.writer.pause(data.taskId, reason); return { ok: true, detail: reason }; },
        async () => (await deps.writer.read(data.taskId)).status === "planned" ? "done" : "not-done");
      if (paused.op.state !== "verified") return resultOf(data, outcome);
    }
  }
  settleOperation(deps.store, deps.now(), row.id, state, detail);
  return resultOf(data, outcome);
};

const stop = (deps: ExecutorDeps, row: Operation, outcome: Terminal, reasons?: readonly string[]): Promise<ExecutorResult> => {
  save(deps, row, { outcome, reasons });
  return finish(deps, row);
};

const currentContract = async (deps: ExecutorDeps, row: Operation): Promise<readonly string[]> => {
  const data = dataOf(deps.store.get(row.id)!);
  const fresh = await prepare(deps, data.taskId, Number(row.target));
  if (fresh.kind === "review") return fresh.reasons;
  if (fresh.contract.version !== data.contract.version || fresh.contract.base !== data.contract.base) return ["contract-changed"];
  if (fresh.task.status !== "planned" && !(fresh.task.status === "in_progress" && fresh.task.refs.includes(`lane:${data.laneKey}`))) return ["task-state-changed"];
  return [];
};

/** The stop result when the task or contract changed since the execution began, else undefined. */
const guard = async (deps: ExecutorDeps, row: Operation): Promise<ExecutorResult | undefined> => {
  const changed = await currentContract(deps, row);
  return changed.length ? stop(deps, row, "review", changed) : undefined;
};

const launchReadback = async (deps: ExecutorDeps, row: Operation): Promise<Observed> => {
  const data = dataOf(deps.store.get(row.id)!);
  if (data.notStarted) return "not-done";
  if (data.startup?.startsWith("STARTUP_OK") && await deps.readLane(data.laneKey)) return "done";
  if (data.heldAdmission) return "not-done";
  return deps.observeLaunch(data.input!);
};

/** Keeps the execution open and held until runner `label` reconnects; nothing started, so no attempt is used up. */
const waitForRunner = (deps: ExecutorDeps, row: Operation, label: string, why: string): ExecutorResult => {
  const data = save(deps, row, { runnerWait: label });
  deps.out(`AUTOPILOT_RUNNER_WAIT ${data.laneKey} runner=${label}: ${why}`);
  return { ...resultOf(data, "held"), reasons: [why] };
};

/**
 * Runs or resumes one execution. The contract is read again (guard) before each effect others can see: the reservation,
 * start-task, the thread and the launch. `prepared` means the caller read it under this same lock with only local writes
 * since, so the first check is that read.
 */
const resume = async (deps: ExecutorDeps, row: Operation, prepared = false): Promise<ExecutorResult> => {
  let data = dataOf(deps.store.get(row.id)!);
  if (data.outcome) return finish(deps, row);
  if (data.startRetryAt !== undefined && deps.now() < data.startRetryAt) return resultOf(data, "held");
  if (data.runnerWait !== undefined) {
    if (!(await deps.connected(data.runnerWait))) return { ...resultOf(data, "held"), reasons: [`runner ${data.runnerWait} is not connected`] };
    data = save(deps, row, { runnerWait: undefined });
  }
  // Read back an attempted launch before pause or scope checks: its effect may already exist.
  const priorLaunch = deps.store.get(stepId(row, "admit"));
  if (priorLaunch && priorLaunch.state !== "planned") {
    if (data.heldAdmission) {
      if (await deps.readLane(data.laneKey)) return stop(deps, row, "ambiguous", ["held launch started outside the executor"]);
      if (!deps.queue().some((q) => q.key === data.laneKey)) return stop(deps, row, "review", ["hold-dropped"]);
      deps.store.put({ ...priorLaunch, state: "planned", detail: "held admission; may retry", updatedAt: deps.now() });
      data = save(deps, row, { heldAdmission: undefined });
    } else if (priorLaunch.state === "attempted" && await deps.launchNeverSent(data.input!, priorLaunch.updatedAt)) {
      // The launch lock is held through a launch, so an attempted row found here was left by a process that is gone.
      // Its reservation goes first: a crash in between leaves no lane, which reads as never sent again.
      const token = (await deps.readLane(data.laneKey))?.launchReservation;
      if (token) await deps.releaseReservation(data.laneKey, token);
      const detail = "interrupted before its lane.start was sent; launching again";
      deps.store.put({ ...priorLaunch, state: "planned", detail, updatedAt: deps.now() });
      // A refusal the dead process recorded belongs to that admission, not to the next one's read-back.
      data = save(deps, row, { notStarted: undefined });
      deps.out(`AUTOPILOT_LAUNCH_AGAIN ${data.laneKey}: ${detail}`);
    } else {
      // A registered, open lane may still get its runner's late answer: read again next pass rather than settle on a guess.
      if (priorLaunch.state === "attempted" && deps.now() - priorLaunch.updatedAt < LAUNCH_READBACK_GRACE_MS
        && await launchReadback(deps, row) === "unknown") {
        const lane = await deps.readLane(data.laneKey);
        if (lane && !lane.closedAt) return { taskId: data.taskId, laneKey: data.laneKey, kind: "interrupted", reasons: ["launch read-back pending: the lane is registered, its startup not yet confirmed"] };
      }
      const reconciled = await reconcile(deps.store, deps.now, priorLaunch, () => launchReadback(deps, row));
      return stop(deps, row, reconciled.state === "verified" ? "launched" : reconciled.state === "planned" || reconciled.state === "failed" ? "failed" : "ambiguous",
        reconciled.state === "verified" ? undefined : [reconciled.detail]);
    }
  }
  if (readPause(deps.pauseFile)) return resultOf(data, "paused");
  const changed = prepared ? undefined : await guard(deps, row);
  if (changed) return changed;
  await perform(deps.store, deps.now, step(row, "prepare", { taskId: data.taskId, laneKey: data.laneKey, version: data.contract.version, base: data.contract.base }),
    async () => ({ ok: true, detail: "contract prepared" }), async () => "done");

  const reserved = await perform(deps.store, deps.now, step(row, "reserve", { taskId: data.taskId, laneKey: data.laneKey, version: data.contract.version, base: data.contract.base }),
    async () => ({ ok: (await reserveAutopilot(deps, data.taskId, Number(row.target))) === 0, detail: "reserve judged" }),
    async () => deps.store.get(`${row.lane}/${LAUNCH_ACTION}/${row.target}`) ? "done" : "not-done");
  if (reserved.op.state !== "verified") {
    if (reserved.op.state === "ambiguous") return stop(deps, row, "ambiguous", [reserved.op.detail]);
    return resultOf(data, "refused");
  }
  const afterReservation = await guard(deps, row);
  if (afterReservation) return afterReservation;
  const started = await perform(deps.store, deps.now, step(row, "start-task", { taskId: data.taskId, refs: [`lane:${data.laneKey}`] }),
    async () => {
      // The start reason is the launch record of the lane's mode and why it was chosen.
      const mode = `mode ${data.contract.mode}${data.contract.modeReason ? `, ${data.contract.modeReason}` : ""}`;
      await deps.writer.startTask(data.taskId, { reason: `Autopilot ${data.laneKey}: ${mode}`, refs: [`lane:${data.laneKey}`] });
      return { ok: true, detail: "started task" };
    },
    async () => {
      const task = await deps.toodo().task(data.taskId);
      return task?.refs.includes(`lane:${data.laneKey}`) && task.status !== "planned" ? "done" : "not-done";
    });
  if (started.op.state !== "verified") {
    if (started.op.state === "ambiguous") return stop(deps, row, "ambiguous", [`at start-task, before any lane launched: ${started.op.detail}`]);
    if (started.op.attempts >= START_ATTEMPTS) return stop(deps, row, "failed", [`start-task: ${started.op.detail}`]);
    save(deps, row, { startRetryAt: deps.now() + START_RETRY_DELAY_MS });
    return { ...resultOf(data, "held"), reasons: [started.op.detail] };
  }
  // The lane launches from the rendered brief in memory with the policy from the task's refs; launchLane writes its
  // snapshot once the key is reserved. A resumed execution keeps the machine it was placed on.
  const machine = data.input?.machine ?? data.contract.machine;
  const input: TaskLaunch = {
    kind: "task", key: data.laneKey, title: data.title, briefText: data.brief,
    ...(data.resultBrief ? { resultBrief: data.resultBrief } : {}),
    // An execution planned before the policy was recorded: a repo-less task always required its report.
    policy: data.policy ?? { requiredReport: data.contract.repo === null },
    done: data.contract.done, mode: data.contract.mode, ...(data.contract.model ? { model: data.contract.model } : {}),
    ...(machine ? { machine } : {}), task: data.taskId, thread: "none",
  };
  const beforeLaunch = await guard(deps, row);
  if (beforeLaunch) return beforeLaunch;
  if (readPause(deps.pauseFile)) return resultOf(data, "paused");
  if (deps.store.get(stepId(row, "hold"))?.state === "verified") {
    // A held key left the queue without this execution: a manual launch is never repeated, a manual drop is the lead's call.
    if (await deps.readLane(data.laneKey)) return stop(deps, row, "ambiguous", ["held launch started outside the executor"]);
    if (!deps.queue().some((q) => q.key === data.laneKey)) return stop(deps, row, "review", ["hold-dropped"]);
  }
  const placement = await deps.place({ ...input, cwd: undefined });
  const repo = data.contract.repo;
  const localRoot = placement.machine ? undefined : deps.worktreeRoot(machineRunner(undefined))?.replace(/\/+$/, "");
  if (!placement.machine && !localRoot) return stop(deps, row, "review", ["worktree-root-missing"]);
  let worktree: string | undefined;
  if (repo !== null) {
    try { worktree = await deps.makeWorktree(input, placement, repo, `origin/${data.contract.base}`); } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      const waitFor = disconnectedRunner(e);
      if (waitFor) return waitForRunner(deps, row, waitFor, why);
      deps.out(`AUTOPILOT_WORKTREE_FAILED ${data.laneKey}: ${why}`);
      return stop(deps, row, "review", [`worktree-failed: ${why}`]);
    }
  }
  const localCwd = repo === null && localRoot ? join(localRoot, data.laneKey) : undefined;
  const placed = { ...placement, cwd: worktree ?? localCwd };
  const launch = { ...input, machine: placed.machine, cwd: placed.cwd };
  data = save(deps, row, { input: launch, placed });
  if (localCwd) {
    try { await deps.makeLaneDir(localCwd); } catch (e) {
      return stop(deps, row, "review", [`local-cwd-unusable: ${e instanceof Error ? e.message : String(e)}`]);
    }
  }
  try { await deps.validate(launch); } catch (e) {
    const waitFor = disconnectedRunner(e);
    if (waitFor) return waitForRunner(deps, row, waitFor, e instanceof Error ? e.message : String(e));
    return stop(deps, row, "failed", [e instanceof Error ? e.message : String(e)]);
  }
  // Placement and validation wait on the runner: a pause that landed meanwhile still stops the launch.
  if (readPause(deps.pauseFile)) return resultOf(data, "paused");
  // The worktree and validation can take a while: a prerequisite or contract change that landed meanwhile (the lead
  // adding a dependency right after creating a marked task) still stops the launch rather than running the lane.
  const beforeAdmission = await guard(deps, row);
  if (beforeAdmission) return beforeAdmission;
  if (!placed.plan.check.verdict.ok) {
    const held = await perform(deps.store, deps.now, step(row, "hold", { input: launch, placed, base: data.contract.base }),
      async () => ({ ok: (await deps.admit(launch, placed)).kind === "held", detail: "queued" }),
      async () => deps.queue().some((q) => q.key === data.laneKey) ? "done" : "not-done");
    return held.op.state === "ambiguous" ? stop(deps, row, "ambiguous", [held.op.detail]) : resultOf(data, "held");
  }
  let sandboxBusy = false;
  let waitFor: string | undefined;
  const admitted = await perform(deps.store, deps.now, step(row, "admit", { input: launch, placed, base: data.contract.base }),
    async () => {
      try {
        const result = await deps.admit(launch, placed);
        if (result.kind === "launched") save(deps, row, { startup: result.startup });
        else save(deps, row, { heldAdmission: true });
        return { ok: result.kind === "launched" && result.startup.startsWith("STARTUP_OK"), detail: result.kind === "held" ? "queued HOLD" : result.startup };
      } catch (e) {
        if (e instanceof StartRefusal) {
          sandboxBusy = e instanceof SandboxRefusal && sandboxTimedOut(e);
          save(deps, row, { notStarted: true });
        }
        waitFor = disconnectedRunner(e);
        if (waitFor) save(deps, row, { notStarted: true });
        throw e;
      }
    }, () => launchReadback(deps, row));
  if (dataOf(deps.store.get(row.id)!).heldAdmission) return resultOf(data, "held");
  if (sandboxBusy && admitted.op.state === "failed" && admitted.op.attempts < START_ATTEMPTS) {
    deps.store.put({ ...admitted.op, state: "planned", updatedAt: deps.now() });
    save(deps, row, { notStarted: undefined, startRetryAt: deps.now() + START_RETRY_DELAY_MS });
    return { ...resultOf(data, "held"), reasons: [admitted.op.detail] };
  }
  if (waitFor && admitted.op.state === "failed") {
    // Nothing started: the start is planned again and the execution waits for the runner, with no attempt cap.
    deps.store.put({ ...admitted.op, state: "planned", updatedAt: deps.now() });
    save(deps, row, { notStarted: undefined });
    return waitForRunner(deps, row, waitFor, admitted.op.detail);
  }
  return stop(deps, row, admitted.op.state === "verified" ? "launched" : admitted.op.state === "failed" ? "failed" : "ambiguous",
    admitted.op.state === "verified" ? undefined : [admitted.op.detail]);
};

/**
 * Execute LAUNCH candidates serially under the same lock as the CLI. Existing executions resume their original key.
 * A settled execution is never run again, except one that stopped with review before any reservation row existed: it had
 * no effect, so it does not use up the attempt and the next one takes the number after the highest execution (its ids stay taken).
 * A task that throws (an unreadable Toodo) gets its own error result; earlier results stand and later tasks still run.
 */
export const runExecutor = async (deps: ExecutorDeps, taskIds: readonly number[]): Promise<ExecutorResult[]> => {
  const results: ExecutorResult[] = [];
  for (const taskId of new Set(taskIds)) {
    if (!deps.config.executor) { results.push({ taskId, kind: "disabled" }); continue; }
    const release = await deps.lock();
    let row: Operation | undefined;
    try {
      // Sequences and attempts that are covered (a re-arm, a pause and a wait that ended since, or a failed attempt whose
      // task's contract changed since; autopilot.ts ledgerState) are forgotten; the next one is attempt through + 1. The
      // task is read only when an attempt is left to cover.
      const ledger = ledgerRows(deps.store);
      const executions = deps.store.list({ lane: `toodo:${taskId}` }).filter((op) => op.action === EXECUTE);
      const running = executions.find((op) => ["planned", "attempted"].includes(op.state) && Number(op.target) > rearmedThrough(ledger, taskId));
      if (running) { row = running; results.push(await resume(deps, running)); continue; }
      const rearmed = ledgerState(ledger, taskId, new Set());
      const task = rearmed.attempts > 0 ? await deps.toodo().task(taskId) : undefined;
      const state = task ? ledgerState(ledger, taskId, new Set(), task) : rearmed;
      const effectFree = (op: Operation) => {
        if (op.state !== "failed" || dataOf(op).outcome !== "review") return false;
        const reservation = deps.store.get(`${op.lane}/${LAUNCH_ACTION}/${op.target}`);
        return !reservation || attemptReleased(reservation);
      };
      const existing = executions.find((op) => Number(op.target) > state.through && !effectFree(op));
      if (existing) { results.push(resultOf(dataOf(existing), dataOf(existing).outcome!)); continue; }
      if (readPause(deps.pauseFile)) { results.push({ taskId, kind: "paused" }); continue; }
      if (state.attempts > 0) { results.push({ taskId, kind: "refused" }); continue; }
      const attempt = Math.max(state.through, ...executions.map((op) => Number(op.target))) + 1;
      const ready = await prepare(deps, taskId, attempt);
      if (ready.kind === "review") {
        const fix = ready.reasons.includes("repo-mismatch") ? ` (${REPO_MISMATCH_FIX})` : "";
        deps.out(`AUTOPILOT_EXECUTOR_REVIEW #${taskId} ${ready.reasons.join(", ")}${fix}`);
        results.push({ taskId, kind: "review", reasons: ready.reasons });
        continue;
      }
      const laneKey = autopilotLaneKey(taskId, attempt);
      const brief = withTaskContext(ready.brief, await deps.toodo().taskContext(taskId));
      const data: Execution = {
        taskId, laneKey, title: ready.task.title, contract: ready.contract, brief, policy: ready.policy,
        resultBrief: ready.resultBrief,
      };
      row = plan(deps.store, deps.now(), { lane: `toodo:${taskId}`, action: EXECUTE, target: String(attempt), data: JSON.stringify(data) });
      results.push(await resume(deps, row, true));
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      deps.err(`AUTOPILOT_EXECUTOR_ERROR #${taskId} ${why}`);
      // laneKeyOf, not dataOf: the throw may be the row's own malformed data.
      const laneKey = row ? laneKeyOf(row) : undefined;
      results.push(row ? { taskId, ...(laneKey ? { laneKey } : {}), kind: "interrupted", reasons: [why] } : { taskId, kind: "error", reasons: [why] });
    } finally { release(); }
  }
  return results;
};

/**
 * Report, once per attempt, an ambiguous start-task that never reached hold or admit while Toodo shows the task
 * in_progress with its lane ref and no lane or queued launch exists for the key. Each attempt is checked until one read
 * answers, then recorded either way; an unreadable task or lane is unknown and waits for a later tick. Never pauses, edits or relaunches the task.
 */
const reportOrphans = async (deps: ExecutorDeps): Promise<void> => {
  const ledger = ledgerRows(deps.store);
  const candidates = deps.store.list({ states: ["ambiguous"] }).filter((op) => op.action === EXECUTE
    && deps.store.get(stepId(op, "start-task"))?.state === "ambiguous"
    && !deps.store.get(stepId(op, "admit")) && !deps.store.get(stepId(op, "hold"))
    && deps.store.get(stepId(op, "orphan"))?.state !== "verified"
    && Number(op.target) > rearmedThrough(ledger, dataOf(op).taskId));
  for (const row of candidates) {
    const { taskId, laneKey } = dataOf(row);
    let orphaned: boolean;
    try {
      const task = await deps.toodo().task(taskId);
      orphaned = task?.status === "in_progress" && task.refs.includes(`lane:${laneKey}`)
        && !(await deps.readLane(laneKey)) && !deps.queue().some((q) => q.key === laneKey);
    } catch { continue; }
    let journaled = false;
    await perform(deps.store, deps.now, step(row, "orphan", { taskId, laneKey }), async () => {
      journaled = true;
      if (!orphaned) return { ok: true, detail: "not orphaned" };
      deps.notify(stepId(row, "orphan"), `AUTOPILOT_EXECUTOR_ORPHAN #${taskId} lane=${laneKey} Toodo shows the task in_progress with lane:${laneKey} `
        + `but no lane was ever launched (start-task was ambiguous, nothing held or admitted); check nobody works it, then pause it in Toodo `
        + `and leave the next attempt to the owner: a wait set after the pause runs attempt ${Number(row.target) + 1} when it ends, \`dori autopilot rearm ${taskId}\` runs it now`);
      return { ok: true, detail: "journaled" };
    }, async () => journaled ? "done" : "not-done");
  }
};

/** At startup and each tick, resume open sequences (including HOLD) and report orphaned starts; settled or ambiguous launches never relaunch. */
export const reconcileExecutions = async (deps: ExecutorDeps): Promise<ExecutorResult[]> => {
  const results = await runExecutor(deps, deps.store.list({ states: ["planned", "attempted"] }).filter((op) => op.action === EXECUTE)
    // The task id from the row's lane, so one malformed row is that task's interrupted result, not the whole pass's throw.
    .map((op) => Number(op.lane.slice("toodo:".length))));
  if (!deps.config.executor) return results;
  const release = await deps.lock();
  try { await reportOrphans(deps); } finally { release(); }
  return results;
};

/**
 * Live dependencies over FlowDeps and a caller-owned operation store. notify enqueues a stable supervisor event id;
 * log receives admission and reservation lines. No credentials or remote calls are needed until an execution runs.
 */
export const liveExecutorDeps = (
  flow: FlowDeps, store: OperationStore, notify: ExecutorDeps["notify"], log: (line: string) => void = console.log,
): ExecutorDeps => {
  return {
    ...liveJudgeDeps(flow, store), stateDir: flow.config.stateDir, ciMergeBase: flow.config.ciMergeBase,
    toodo: () => new ToodoClient(flow.tunables.toodoEvents), writer: new ToodoWriter(flow.tunables.toodoWriter),
    now: flow.clock.now, out: log, err: log, notify,
    lock: () => acquireStateLock(autopilotLaunchLockPath(flow.config.stateDir)),
    readLane: (key) => flow.registry.read(key),
    repoFacts: (repo) => readRepoFacts(repo, flow.config.autopilot.mergeBase, flow.github),
    observeLaunch: async (input) => {
      const lane = await flow.registry.read(input.key);
      const journaled = laneEventsAfter(flow.config.stateDir, 0).filter(({ label }) => label === machineRunner(input.machine));
      // The runner's own lane.started, whose pane the open, confirmed lane holds, proves the start over a failed
      // answer: a runner restarted mid-start can answer failed for a lane it did start (startFailure keeps it).
      if (lane?.pane && !lane.closedAt && !lane.launchReservation && journaled.some(({ frame }) =>
        frame.type === "lane.started" && frame.body.key === input.key && frame.body.pane === lane.pane)) return "done";
      const events = journaled.filter(({ frame }) => frame.type === "cmd.result" && frame.body.cmdId.startsWith(`lane-start:${input.key}:`));
      for (const { frame } of events.reverse()) {
        if (frame.type !== "cmd.result") continue;
        if (frame.body.state === "failed" && !lane?.pane) return "not-done";
        const result = frame.body.result as { startup?: { verdict?: string }; pane?: string } | undefined;
        if (frame.body.state === "verified" && result?.startup?.verdict === "ok" && lane?.pane === result.pane) return "done";
      }
      return "unknown";
    },
    launchNeverSent: async (input, since) => {
      const { stateDir } = flow.config;
      // Records that may be gone prove nothing: the journal is pruned by age, and `dori runner remove` drops the
      // runner's row together with its attempts.
      if (flow.clock.now() - since >= RUNNER_JOURNAL_RETENTION_MS) return false;
      if (!readRunnerRows(stateDir).some(({ label }) => label === machineRunner(input.machine))) return false;
      // Attempts before the journal: a result is journaled before its attempt is dropped, so one of the two shows it.
      if (laneStartAttempted(stateDir, input.key)) return false;
      if (laneEventsAfter(stateDir, 0).some(({ frame }) =>
        (frame.type === "lane.started" && frame.body.key === input.key)
        || (frame.type === "cmd.result" && frame.body.cmdId.startsWith(`lane-start:${input.key}:`)))) return false;
      const lane = await flow.registry.read(input.key);
      return !lane || Boolean(lane.launchReservation && !lane.closedAt && !lane.pane && !lane.launchUnconfirmed);
    },
    releaseReservation: async (key, token) => { await flow.registry.releaseReservation(key, token); },
    place: (input) => placeLaunch(flow, input), validate: (input) => validateLaunch(flow, input),
    admit: (input, placed) => admitLaunch(flow, input, placed, log),
    connected: (runner) => flow.ops.connected(runner),
    queue: () => launchQueue(flow.config.stateDir), dropQueued: (key) => { dequeueLaunch(flow.config.stateDir, key); },
    // The local runner's own report first; config.worktreeRoot is the lead's fallback for that host (ci-follow.ts does the same).
    worktreeRoot: (label) => (flow.runnerWorktreeRoot ?? ((l) => runnerWorktreeRoot(flow.config.stateDir, l)))(label) || flow.config.worktreeRoot || undefined,
    makeLaneDir: async (path) => { mkdirSync(dirname(path), { recursive: true }); ensureRunnerSubdir(dirname(path), basename(path)); },
    makeWorktree: async (input, placed, repo, base) => {
      const made = await createLaunchWorktree(flow, input, placed, { repo, base, reuse: true });
      log(made.line);
      if (made.installNote) log(made.installNote);
      return made.path;
    },
  };
};
