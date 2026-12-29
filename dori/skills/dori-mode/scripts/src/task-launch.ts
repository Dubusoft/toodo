import { REPO_MISMATCH_FIX, taskContract, taskRepo } from "./autopilot-plan.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneReportFile, missingLaneFiles, prerequisitePlans } from "./lane-files.ts";
import { pendingBlockingDecisions, readDecisions } from "./decision-store.ts";
import { LaunchError, type TaskLaunch } from "./launch.ts";
import type { LaneMode } from "./registry.ts";
import { readRepoFacts } from "./repo-facts.ts";
import { withTaskContext } from "./task-context.ts";
import { ToodoClient } from "./toodo-client.ts";

/**
 * The shared core of every launch on a Toodo task (`dori launch --task`, `dori adopt --task`): it reads the task, its
 * dependencies and its workspace's repository, reads the contract from the task's refs (taskContract) and
 * renders the brief in memory. Nothing is written here: the brief snapshot is written by launchLane (or adoptLane) once
 * the lane's key is reserved, so a refused launch never touches an open lane's snapshot.
 */

type TaskReader = Pick<ToodoClient, "task" | "tasksByIds" | "workspaceRepository" | "taskContext">;

export type TaskLaunchDeps = Pick<FlowDeps, "config" | "tunables" | "run" | "github"> & {
  /** The Toodo reader; default a ToodoClient over `tunables.toodoEvents`. */
  readonly toodo?: () => TaskReader;
  /** The clock in milliseconds, for the wait check; default Date.now. */
  readonly now?: () => number;
};

/** The launch's own flags, which win over the task's refs and title. */
type TaskLaunchRequest = {
  readonly key: string;
  readonly task: number;
  readonly title?: string;
  readonly done?: string;
  readonly mode?: LaneMode;
  readonly model?: string;
  readonly machine?: string;
  /** Skips the wait and autopilot-executor refusals. */
  readonly force?: boolean;
};

/** A task launch ready for admission, and the base branch its worktree starts from (a task with a repository). */
type PreparedTaskLaunch = { readonly launch: TaskLaunch; readonly base?: string };

/** The largest brief a lane takes (prepareLeadLaneBrief's limit). */
const BRIEF_MAX_BYTES = 65536;

export const taskLaunch = async (deps: TaskLaunchDeps, request: TaskLaunchRequest): Promise<PreparedTaskLaunch> => {
  const { key, task: id } = request;
  const reader = (deps.toodo ?? (() => new ToodoClient(deps.tunables.toodoEvents)))();
  let read;
  try {
    const task = await reader.task(id);
    if (!task) throw new LaunchError(`LAUNCH_TASK_NOT_FOUND ${key}: task #${id} is not in Toodo (missing or archived); create the task in Toodo and launch with --task <its id>`);
    if (task.status === "done") throw new LaunchError(`LAUNCH_TASK_CLOSED ${key}: task #${id} is done (${task.resolution ?? "no resolution"}); reopen it in Toodo, or create a new task and launch with --task <its id>`);
    if (!request.force) {
      if (task.wait !== null && task.wait.until * 1000 > (deps.now ?? Date.now)()) throw new LaunchError(`LAUNCH_TASK_WAITING ${key}: task #${id} waits until ${new Date(task.wait.until * 1000).toISOString()} (wait_task); launch again after it, end the wait in Toodo first (end_wait), or launch with --force to start it now`);
      if (task.autopilot && deps.config.autopilot.executor) throw new LaunchError(`LAUNCH_TASK_AUTOPILOT ${key}: task #${id} is marked for autopilot and the supervisor's executor launches it (autopilot.executor); let the executor run it, unmark autopilot in Toodo, or launch with --force to start it yourself`);
    }
    const open = pendingBlockingDecisions(readDecisions(deps.config.stateDir).decisions, { task: id });
    if (open.length) throw new LaunchError(`LAUNCH_TASK_DECISION_OPEN ${key}: task #${id} has blocking owner decision ${open.map((d) => d.id).join(", ")} still waiting on the owner; launch again once it is answered or closed (dori decision list shows it; the lead closes it with dori decision close <id> --text TEXT)`);
    const [tasks, workspaceRepository] = await Promise.all([
      reader.tasksByIds(task.dependsOn), reader.workspaceRepository(task.workspaceId),
    ]);
    read = { task, tasks, workspaceRepository };
  } catch (e) {
    if (e instanceof LaunchError) throw e;
    throw new LaunchError(`LAUNCH_TASK_UNREADABLE ${key}: task #${id} could not be read from Toodo (${e instanceof Error ? e.message : String(e)}); check toodo-server with dori doctor and launch again`);
  }
  const { task, tasks, workspaceRepository } = read;
  const repo = taskRepo(workspaceRepository);
  // Unreadable facts keep the configured merge base, as the autopilot executor does.
  const repoFacts = repo ? await readRepoFacts(repo, deps.config.autopilot.mergeBase, deps.github).catch(() => undefined) : undefined;
  const reportFile = laneReportFile(deps.config.stateDir, key);
  const planned = taskContract({
    task, tasks: new Map(tasks.map((t) => [t.id, t])), config: deps.config.autopilot, workspaceRepository, reportFile,
    plans: prerequisitePlans(deps.config.stateDir, tasks), ...(repoFacts ? { repoFacts } : {}),
  }, {
    autopilot: false, ...(request.done !== undefined ? { done: request.done } : {}), ...(request.mode ? { mode: request.mode } : {}),
    ...(request.model ? { model: request.model } : {}), ...(request.machine ? { machine: request.machine } : {}),
  });
  if (planned.kind === "review") {
    const fix = planned.reasons.includes("repo-mismatch") ? ` (${REPO_MISMATCH_FIX})` : "";
    throw new LaunchError(`LAUNCH_TASK_REF_INVALID ${key}: task #${id}'s refs are not a valid contract (${planned.reasons.join(", ")})${fix}; fix the refs in Toodo and launch again`);
  }
  const bytes = Buffer.byteLength(planned.brief);
  if (bytes > BRIEF_MAX_BYTES) throw new LaunchError(`LANE_FILES_LIMIT ${key}: briefBytes is ${bytes}, above ${BRIEF_MAX_BYTES}; shorten task #${id}'s description in Toodo and launch again`);
  const missing = missingLaneFiles(deps.config.stateDir, planned.brief, reportFile);
  if (missing.length) throw new LaunchError(`LAUNCH_FILE_MISSING ${key}: task #${id} names lead files that do not exist (${missing.join(", ")}); fix the paths in the task's description in Toodo and launch again`);
  const { contract } = planned;
  return {
    launch: {
      kind: "task", key, task: id, title: request.title ?? task.title, done: contract.done, mode: contract.mode,
      ...(contract.model ? { model: contract.model } : {}), ...(contract.machine ? { machine: contract.machine } : {}),
      briefText: withTaskContext(planned.brief, await reader.taskContext(id)), policy: planned.policy, resultBrief: planned.resultBrief,
    },
    ...(contract.repo !== null ? { base: contract.base } : {}),
  };
};
