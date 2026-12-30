import { join } from "node:path";

import type { HostSummary } from "./autopilot.ts";
import { endWait, type FlowDeps } from "./done-flow.ts";
import { errLine } from "./line-text.ts";
import { type LaunchInput, LaunchError, launchLane, launchReview, launchTask, SandboxRefusal } from "./launch.ts";
import { machineRunner } from "./lane-ops.ts";
import { workspaceRepo } from "./autopilot-plan.ts";
import { runnerWorktreeRoot } from "./runner/hub.ts";
import { doneRepos } from "./signals.ts";
import { readRepoFacts, repoBase } from "./repo-facts.ts";
import {
  checkMachine, checkoutOf, type LaunchPlan, LOCAL_MACHINE, type MachineCheck, type PlacementInput, placementTargets, planLaunch,
  type RunnerPlacement, runnerPlacements, type WorkspaceHome,
} from "./placement.ts";
import { ToodoClient } from "./toodo-client.ts";
import type { Lane } from "./registry.ts";
import { dequeueLaunch, enqueueLaunch, type LaunchVerdict } from "./routing.ts";
import { postSandboxNotice, postSkippedNotices } from "./sandbox-notice.ts";
import { claimSlot, precheckSlots, releaseSlot } from "./launch-admission.ts";
import { acquireStateLock, StateLockError } from "./state-lock.ts";
import { installWorktree } from "./worktree-install.ts";

/**
 * The launch admission every launcher shares (`dori launch`, `dori autopilot` and the supervisor's autopilot): where a
 * launch is placed, the HOLD queue when its machine has no room, the launch itself with its sandbox notices, and each
 * target machine's free slots for autopilot. Calling launchLane directly skips placement and the HOLD queue.
 */

/** What every runner reported about its repos, `online` unless its runner is offline, lost or revoked. */
export const placementReports = async (stateDir: string): Promise<RunnerPlacement[]> => {
  const { readRunnerRows } = await import("./runner/hub.ts");
  const { runnerView } = await import("./status.ts");
  const now = Date.now();
  return runnerPlacements(readRunnerRows(stateDir), (row) => !["offline", "lost", "revoked"].includes(runnerView(row, now).state));
};

/** Starts every reason {@link reviewRefusal} gives: a machine that cannot run a review lane at all, not one that is full. */
export const REVIEW_UNSUPPORTED = "REVIEW_UNSUPPORTED";

/**
 * Why `machine` cannot run a review lane, or undefined when it can: its runner reports agent profiles without
 * `review` (runner-config.json lacks agents.review, so the runner would refuse the start `agent-profile`), or it is
 * macOS, whose lane-sandbox has no review profile (lane-sandbox-macos.sh exits on LANE_SANDBOX_PROFILE=review). A runner
 * too old to report its profiles is not refused here; its own policy check still refuses the start.
 */
const reviewRefusal = async (ops: Pick<FlowDeps["ops"], "observeMachine">, machine: string): Promise<string | undefined> => {
  const seen = await ops.observeMachine(machine === LOCAL_MACHINE ? undefined : machine);
  // lane-ops' q.machine.observe guard does not check `profiles` yet, so its shape is checked here.
  if (Array.isArray(seen.profiles) && !seen.profiles.includes("review")) {
    return `${REVIEW_UNSUPPORTED} machine ${machine}: its runner-config has no agents.review (dori runner setup${machine === LOCAL_MACHINE ? "" : ` --machine ${machine}`} adds it)`;
  }
  if (seen.os === "darwin") return `${REVIEW_UNSUPPORTED} machine ${machine}: the macOS lane sandbox has no review profile`;
  return undefined;
};

export type PlacedLaunch = {
  readonly plan: LaunchPlan;
  /** The machine the launch goes to ("local" for this host) and the --machine to launch with (undefined for local). */
  readonly target: string;
  readonly machine?: string;
  /** The input's cwd, else the checkout the owning runner declared for a remote launch. */
  readonly cwd?: string;
  /** PLACEMENT lines, then LAUNCH_WARN when the local pane limit is off. */
  readonly lines: readonly string[];
};

type TaskWorkspace = { readonly machine: string | null; readonly repository: string | null };

/** Reads the Toodo workspace of task `task`: its machine and repository; undefined when the task or workspace is missing. */
export type WorkspaceLookup = (task: number) => Promise<TaskWorkspace | undefined>;

/** The WorkspaceLookup over toodo-server's read API (the autopilot reader's url and token). */
const toodoWorkspaceLookup = (deps: Pick<FlowDeps, "tunables">): WorkspaceLookup => async (task) => {
  const client = new ToodoClient(deps.tunables.toodoEvents);
  const found = await client.task(task);
  return found === undefined ? undefined : client.workspace(found.workspaceId);
};

/**
 * The workspace machine placement considers for a launch with a task: the machine the task's workspace names, else
 * nothing. A failed read never fails the launch: it places as if no machine were named and says so in `note`.
 */
export const taskWorkspaceHome = async (lookup: WorkspaceLookup, task: number | undefined): Promise<{ readonly home?: WorkspaceHome; readonly note?: string }> =>
  task === undefined ? {} : workspaceHome(task, await readTaskWorkspace(lookup, task));

/** One read of the task's workspace: `error` when Toodo could not be read, else the workspace (undefined when missing). */
type TaskWorkspaceRead = { readonly workspace?: TaskWorkspace; readonly error?: string };

const readTaskWorkspace = async (lookup: WorkspaceLookup, task: number): Promise<TaskWorkspaceRead> => {
  try { return { workspace: await lookup(task) }; } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
};

const workspaceHome = (task: number, read: TaskWorkspaceRead): { readonly home?: WorkspaceHome; readonly note?: string } => {
  if (read.error !== undefined) return { note: `PLACEMENT_WORKSPACE_UNREAD #${task}: ${read.error} (placed without the workspace machine)` };
  const machine = read.workspace?.machine?.trim();
  return machine ? { home: { machine, repository: read.workspace!.repository } } : {};
};

/** Starts the refusal of a launch whose repos are not its task workspace's repository. */
export const LAUNCH_TASK_REPO_MISMATCH = "LAUNCH_TASK_REPO_MISMATCH";

/**
 * A launch with a task works only in its task workspace's repository: every repo it names (the Done line's, and
 * `--worktree`, owner/repo or a bare repo name) must be workspaceRepo(<workspace repository>), compared case-insensitively.
 * Returns the refusal, or a warning when the workspace could not be read (an unreachable Toodo never fails a launch).
 * A launch naming no repo (e.g. a file signal) is not checked.
 */
const taskRepoCheck = (input: LaunchInput, task: number, read: TaskWorkspaceRead, worktree: string | undefined): { readonly refusal?: string; readonly warning?: string } => {
  const named = doneRepos(input.done);
  const tree = worktree?.trim().toLowerCase();
  if (tree && !named.includes(tree) && !named.some((r) => r.split("/").pop() === tree)) named.push(tree);
  if (!named.length) return {};
  const unchecked = (why: string) => ({ warning: `LAUNCH_TASK_REPO_UNCHECKED #${task}: ${why} (the launch's repos ${named.join(", ")} were not checked against the task workspace's repository)` });
  if (read.error !== undefined) return unchecked(read.error);
  if (!read.workspace) return unchecked("the task or its workspace is not in Toodo");
  const repo = workspaceRepo(read.workspace.repository);
  const other = named.filter((r) => r.includes("/") ? r !== repo : r !== repo?.split("/").pop());
  if (!other.length) return {};
  const names = other.join(", ");
  return {
    refusal: repo
      ? `${LAUNCH_TASK_REPO_MISMATCH} ${input.key}: task #${task}'s workspace repository is ${repo}, but the launch names ${names}; launch with a Done line (and --worktree) for ${repo}, or move task #${task} to the workspace of ${other[0]} in Toodo`
      : `${LAUNCH_TASK_REPO_MISMATCH} ${input.key}: task #${task}'s workspace has no GitHub repository, but the launch names ${names}; set that workspace's repository to ${other[0]} in Toodo, or move task #${task} to the workspace of ${other[0]}`,
  };
};

/**
 * Places `input` (planLaunch over the runners' reports and its task's workspace machine) and checks the machine it lands on.
 * A launch with a task is first refused (LaunchError, LAUNCH_TASK_REPO_MISMATCH) when the Done line or `worktree` names a
 * repo other than its task workspace's repository.
 */
export const placeLaunch = async (
  deps: Pick<FlowDeps, "ops" | "config" | "tunables"> & Partial<Pick<FlowDeps, "clock">> & { readonly workspaceLookup?: WorkspaceLookup },
  input: LaunchInput,
  worktree?: string,
): Promise<PlacedLaunch> => {
  const { config } = deps;
  const task = launchTask(input);
  const read = task === undefined ? undefined : await readTaskWorkspace(deps.workspaceLookup ?? toodoWorkspaceLookup(deps), task);
  const { home, note } = task === undefined || !read ? {} : workspaceHome(task, read);
  const { refusal, warning } = task === undefined || !read ? {} : taskRepoCheck(input, task, read, worktree);
  if (refusal) throw new LaunchError(refusal);
  const plan = await planLaunch({ ...input, ...(home ? { home } : {}), ...(worktree ? { repo: worktree } : {}) }, config.placement, async (machine) => {
    const check = await checkMachine(deps.ops, config, machine);
    if (!check.verdict.ok) return check;
    const refusal = launchReview(input) ? await reviewRefusal(deps.ops, machine) : undefined;
    if (refusal) return { ...check, verdict: { ok: false, reasons: [refusal] } };
    return { ...check, verdict: precheckSlots(config.stateDir, check, deps.clock?.now() ?? Date.now(), input.key).verdict };
  }, await placementReports(config.stateDir));
  const target = plan.check.machine;
  const machine = target === LOCAL_MACHINE ? undefined : target;
  // A remote launch without --cwd starts in the checkout its owning runner declared.
  const cwd = input.cwd ?? (machine && plan.placement.machine === target ? plan.placement.cwd : undefined);
  const warn = !machine && config.guard.panesMax <= 0
    ? [`LAUNCH_WARN guard.panesMax is ${config.guard.panesMax}: the pane-count limit is off, so nothing caps concurrent lanes; set guard.panesMax to re-enable it`]
    : [];
  return { plan, target, ...(machine ? { machine } : {}), ...(cwd ? { cwd } : {}), lines: [...(note ? [note] : []), ...(warning ? [warning] : []), ...plan.lines, ...warn] };
};

/** `dori launch --worktree <repo>`'s base when `--base` is not given. */
const DEFAULT_WORKTREE_BASE = "origin/dev";

/**
 * `--worktree <repo>`'s base from the repo's real facts (`origin/<merge base>`, else `origin/<default branch>`);
 * DEFAULT_WORKTREE_BASE when the repo is not one `owner/repo` or its facts cannot be read.
 */
export const defaultWorktreeBase = async (deps: FlowDeps, worktree: string, done: string): Promise<string> => {
  const name = worktree.toLowerCase();
  const repo = worktree.includes("/") ? name : doneRepos(done).find((r) => r.split("/").pop() === name);
  const facts = repo ? await readRepoFacts(repo, deps.config.ciMergeBase, deps.github).catch(() => undefined) : undefined;
  return facts ? `origin/${repoBase(facts)}` : DEFAULT_WORKTREE_BASE;
};

/**
 * `--worktree <repo> [--base <remote>/<branch>]`: `repo` is owner/repo or the bare repo name. `reuse` takes an existing
 * path as the worktree instead of refusing it: the autopilot executor resuming its own launch.
 */
type LaunchWorktree = { readonly repo: string; readonly base: string; readonly reuse?: boolean; readonly installBy?: number };

/** The lane git ref a launch worktree op runs under: the new lane's key on the placed machine's runner. */
const worktreeRef = (key: string, machine: string | undefined) => ({ key, ...(machine ? { machine } : {}) });

/** Why a machine cannot hold a launch's worktree: no checkout of the repository, or no worktree root. */
export class WorktreePlaceError extends LaunchError {
  constructor(readonly missing: "checkout" | "root", message: string) { super(message); }
}

/**
 * Where `machine` (undefined for this host) makes a worktree of `repo` for lane `key`: the checkout its runner declared
 * or detected, and the runner's worktree root (for this host, config.worktreeRoot while its runner reported none).
 */
export const worktreePlace = async (deps: Pick<FlowDeps, "config" | "runnerWorktreeRoot">, key: string, machine: string | undefined, repo: string): Promise<{ readonly checkout: string; readonly root: string }> => {
  const label = machineRunner(machine);
  const report = (await placementReports(deps.config.stateDir)).find((r) => r.machine === label);
  const checkout = report && checkoutOf(report, repo);
  if (!checkout) throw new WorktreePlaceError("checkout", `LAUNCH_WORKTREE_NO_CHECKOUT ${key}: the runner on machine ${label} declares or detects no checkout of ${repo} (dori placement lists them)`);
  const reported = (deps.runnerWorktreeRoot ?? ((l) => runnerWorktreeRoot(deps.config.stateDir, l)))(label);
  const root = (reported || (machine ? undefined : deps.config.worktreeRoot) || "").replace(/[\\/]+$/, "");
  if (!root) throw new WorktreePlaceError("root", `LAUNCH_WORKTREE_NO_ROOT ${key}: machine ${label} reports no worktree root${machine ? "" : " and config.worktreeRoot is not set"}`);
  return { checkout, root };
};

/**
 * Creates the new lane's worktree for `dori launch --worktree` on the machine the launch is placed on, through that
 * machine's runner (`lane.git` fetch-branch, then worktree-add, the merge lane's ops): `<root>/<repo name>-<key>`,
 * detached at the fetched base, in the root and from the checkout of worktreePlace. An existing path is refused before
 * any git runs (with `reuse` its checkout stays as it is). New and reused worktrees both finish lockfile setup before
 * returning, or report its skip on Windows. An install failure keeps the worktree and starts no agent. The runner's
 * worktree-add also names the repo's omo memory in the new worktree (runner/lane-git.ts writeMemoryName).
 */
export const createLaunchWorktree = async (deps: FlowDeps, input: LaunchInput, placed: PlacedLaunch, want: LaunchWorktree): Promise<{ readonly path: string; readonly checkout: string; readonly line: string; readonly installNote?: string }> => {
  const [, remote, branch] = /^([\w.-]+)\/([\w./-]+)$/.exec(want.base) ?? [];
  if (!remote || !branch || want.base.startsWith("-")) throw new LaunchError(`--base ${JSON.stringify(want.base)} must be <remote>/<branch>, e.g. ${DEFAULT_WORKTREE_BASE}`);
  const name = want.repo.split("/").pop()?.toLowerCase() ?? "";
  if (!/^[\w.-]+(?:\/[\w.-]+)?$/.test(want.repo) || name.startsWith(".")) throw new LaunchError(`--worktree ${JSON.stringify(want.repo)} must be owner/repo or a repo name`);
  const machine = placed.machine ?? LOCAL_MACHINE;
  const { checkout, root } = await worktreePlace(deps, input.key, placed.machine, want.repo);
  // A Windows runner's root is a drive path: join with its own separator.
  const path = `${root}${/^[A-Za-z]:\\/.test(root) ? "\\" : "/"}${name}-${input.key}`;
  const exists = (await deps.ops.exists(placed.machine, [path]))[0];
  const ref = worktreeRef(input.key, placed.machine);
  if (exists && !want.reuse) {
    throw new LaunchError(`LAUNCH_WORKTREE_EXISTS ${input.key}: ${path} already exists on machine ${machine}; remove it or launch with --cwd ${path}`);
  }
  if (!exists) {
    const fetched = await deps.ops.git(ref, { op: "fetch-branch", root: checkout, remote, branch });
    if (fetched.code !== 0) throw new LaunchError(`LAUNCH_WORKTREE_FAILED ${input.key}: git fetch ${want.base} in ${checkout} failed: ${(fetched.err || fetched.out).trim()}`);
    const added = await deps.ops.git(ref, { op: "worktree-add", root: checkout, path, ref: `refs/remotes/${remote}/${branch}` });
    if (added.code !== 0) throw new LaunchError(`LAUNCH_WORKTREE_FAILED ${input.key}: git worktree add ${path} failed: ${(added.err || added.out).trim()}`);
  }
  const installNote = await installWorktree(deps, { ...ref, installBy: want.installBy }, path);
  const action = exists ? `WORKTREE_REUSED ${input.key} ${path}` : `WORKTREE_CREATED ${input.key} ${path} from ${want.base}`;
  return { path, checkout, line: `${action} (checkout ${checkout}${placed.machine ? `, machine ${machine}` : ""})`, ...(installNote ? { installNote } : {}) };
};

/** Removes a worktree createLaunchWorktree made for a launch that registered no lane; git refuses one that changed meanwhile. */
export const removeLaunchWorktree = async (deps: FlowDeps, input: LaunchInput, placed: PlacedLaunch, path: string, checkout: string): Promise<string> => {
  const removed = await deps.ops.git(worktreeRef(input.key, placed.machine), { op: "worktree-remove", root: checkout, path }).catch((e: unknown) => ({ code: 1, out: "", err: e instanceof Error ? e.message : String(e) }));
  return removed.code === 0 ? `WORKTREE_REMOVED ${input.key} ${path} (the launch registered no lane)` : `WORKTREE_KEPT ${input.key} ${path}: ${(removed.err || removed.out).trim()}`;
};

/**
 * Closes lanes on `placed`'s machine that only wait for their owner's next message, the longest waiting first, until the
 * claimed launch `key` fits beside the panes and lanes there. One launch at a time makes room on a machine, for every
 * launch claimed there, and reads the machine again after each close, so launches at once close no lane too many. A lane
 * that does not close (its owner just wrote to it) is passed over.
 */
const makeRoom = async (deps: FlowDeps, placed: MachineCheck, key: string): Promise<LaunchVerdict> => {
  const { stateDir } = deps.config;
  const short = (check: MachineCheck) => precheckSlots(stateDir, check, deps.clock.now(), key).over > 0;
  if (!short(placed)) return { ok: true, reasons: [] };
  let release: () => void;
  try { release = await acquireStateLock(join(stateDir, `launch-room-${placed.machine}.lock.sqlite`)); } catch (e) {
    if (!(e instanceof StateLockError)) throw e;
    return { ok: false, reasons: [`another launch is still making room on machine ${placed.machine}`] };
  }
  try {
    const passed = new Set<string>();
    for (;;) {
      const check = await checkMachine(deps.ops, deps.config, placed.machine);
      if (check.paneCap === undefined) return check.verdict;
      if (!short(check)) return { ok: true, reasons: [] };
      const next = check.waiting?.find((lane) => !passed.has(lane));
      if (next === undefined) return { ok: false, reasons: [`no free slot on machine ${check.machine}: its lanes that wait for their owner did not close`] };
      passed.add(next);
      const lane = await deps.registry.read(next);
      try {
        if (lane && await endWait(deps, lane)) console.error(`LANE_WAIT_ENDED ${next} closed to make room for ${key} on ${check.machine}`);
      } catch (e) { console.error(`LANE_WAIT_NOT_ENDED ${next}: ${errLine(e)}`); }
    }
  } finally { release(); }
};

export type LaunchOutcome =
  /** The machine held: the launch waits in launch-hold.json (`queued` launches wait there now). */
  | { readonly kind: "held"; readonly target: string; readonly verdict: LaunchVerdict; readonly queued: number }
  /** `notices`: the lines of the owner notices posted for a launch that ran unsandboxed. */
  | { readonly kind: "launched"; readonly lane: Lane; readonly startup: string; readonly notes: readonly string[]; readonly notices: readonly string[] };

/**
 * Admits a placed launch, for which lanes that wait for their owner give up their slots (makeRoom): a held machine
 * queues it in launch-hold.json (a web-manual launch and one that continues a closed lane are answered held and never
 * queued, as the owner starts them again, and so is one that records a session, which the supervisor starts again);
 * otherwise it launches there and leaves the queue. A held task lane keeps its task and flags, not a brief: `dori
 * launch <key> --task <id>` renders it again from the task when there is room. A held internal lane keeps its brief
 * file, its parent task and its review profile. A sandbox refusal reaches the owner (its notice lines go to `err`)
 * before it is rethrown.
 */
export const admitLaunch = async (deps: FlowDeps, input: LaunchInput, placed: PlacedLaunch, err: (line: string) => void): Promise<LaunchOutcome> => {
  const { stateDir } = deps.config;
  let verdict = placed.plan.check.verdict.ok
    ? claimSlot(stateDir, placed.plan.check, input.key, deps.clock.now())
    : placed.plan.check.verdict;
  if (verdict.ok) {
    verdict = await makeRoom(deps, placed.plan.check, input.key);
    if (!verdict.ok) releaseSlot(stateDir, input.key);
  }
  if (!verdict.ok) {
    if (input.kind === "manual" || (input.kind === "internal" && (input.internal === "continue" || input.internal === "record"))) {
      return { kind: "held", target: placed.target, verdict, queued: 0 };
    }
    const repos = doneRepos(input.done);
    const task = launchTask(input);
    const queue = enqueueLaunch(stateDir, {
      key: input.key, title: input.title, done: input.done, queuedAt: new Date().toISOString(), reasons: [verdict.reasons.join(" | ")],
      ...(input.kind === "task" ? {} : { brief: input.brief }),
      ...(placed.cwd ? { cwd: placed.cwd } : {}), ...(repos.length ? { repos } : {}), ...(input.thread ? { thread: input.thread } : {}), ...(input.model ? { model: input.model } : {}),
      ...(input.mode === "mass-ulw" ? { mode: input.mode } : {}), ...(task !== undefined ? { task } : {}),
      ...(input.kind === "internal" && input.parentTask !== undefined ? { parentTask: input.parentTask } : {}),
      ...(placed.machine ? { machine: placed.machine } : {}),
      ...(input.grants?.length ? { grants: input.grants } : {}),
      ...(launchReview(input) ? { review: true as const } : {}),
    });
    return { kind: "held", target: placed.target, verdict, queued: queue.length };
  }
  // A refused sandbox and an allowed unsandboxed run both reach the owner (sandbox-notice.ts).
  const r = await launchLane(deps, { ...input, machine: placed.machine, ...(placed.cwd ? { cwd: placed.cwd } : {}) }).catch(async (e: unknown) => {
    releaseSlot(stateDir, input.key);
    if (e instanceof SandboxRefusal) for (const line of await postSandboxNotice(deps, input, e.message)) err(line);
    throw e;
  });
  dequeueLaunch(stateDir, input.key);
  return { kind: "launched", lane: r.lane, startup: r.startup, notes: r.notes, notices: await postSkippedNotices(deps, r.lane, r.notes) };
};

type MachineHosts = {
  /** The machine a launch with no placement flag goes to (placement.defaultMachine). */
  readonly defaultMachine: string;
  /** Each target machine's can-launch summary, before any reservation is subtracted. */
  readonly machines: ReadonlyMap<string, HostSummary>;
  /** Each input's target machines, most preferred first (placementTargets). */
  readonly targets: readonly (readonly string[])[];
};

export const hostSummary = (c: MachineCheck, stateDir?: string, now = Date.now()): HostSummary => {
  const admission = stateDir && c.paneCap !== undefined ? precheckSlots(stateDir, c, now) : undefined;
  const free = admission ? admission.free : c.freeSlots;
  const slots = free === undefined || free === Infinity ? {} : { slots: free };
  const verdict = admission?.verdict ?? c.verdict;
  const reserved = admission?.reservedKeys.length ? { reservedKeys: admission.reservedKeys } : {};
  return verdict.ok ? { ok: true, ...slots, ...reserved } : { ok: false, reason: verdict.reasons.join(" | "), ...slots, ...reserved };
};

/**
 * Where launches placed like `inputs` may go and how much room each of those machines has: every target machine is
 * checked once (without recording a launch verdict), through `check`.
 */
export const machineHosts = async (
  deps: Pick<FlowDeps, "config">, inputs: readonly PlacementInput[], check: (machine: string) => Promise<HostSummary>,
): Promise<MachineHosts> => {
  const { placement } = deps.config;
  const reports = await placementReports(deps.config.stateDir);
  const targets = inputs.map((input) => placementTargets(input, placement, reports));
  const names = [...new Set(targets.flat())];
  const summaries = await Promise.all(names.map(check));
  return { defaultMachine: placement.defaultMachine, machines: new Map(names.map((m, i) => [m, summaries[i]!])), targets };
};
