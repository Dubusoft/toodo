import { type LaunchInput, launchNextLine, parseLaneTask, validateLaunch } from "../launch.ts";
import { admitLaunch, createLaunchWorktree, defaultWorktreeBase, placeLaunch, removeLaunchWorktree } from "../launch-service.ts";
import { LANE_MODES, type LaneMode } from "../registry.ts";
import { verdictLine } from "../placement.ts";
import { openOperations } from "../operations.ts";
import { doneRepos } from "../signals.ts";
import { WorktreeInstallError } from "../worktree-install.ts";
import { type CliCommand, die } from "./context.ts";

/** `dori launch <key> ...`: start a lane. */
export const launchCommand: CliCommand = {
  options: {
    title: { type: "string" },
    brief: { type: "string" },
    done: { type: "string" },
    thread: { type: "string" },
    model: { type: "string" },
    mode: { type: "string" },
    task: { type: "string" },
    workspace: { type: "string" },
    cwd: { type: "string" },
    machine: { type: "string" },
    grant: { type: "string", multiple: true },
    worktree: { type: "string" },
    base: { type: "string" },
    "share-thread": { type: "boolean" },
    "allow-repo-mismatch": { type: "boolean" },
    sandbox: { type: "boolean" },
  },
  ownFlags: true,
  run: async ({ config, deps, flags, key, opt, need }) => {
    const mode = opt("mode");
    if (mode !== undefined && !(LANE_MODES as readonly string[]).includes(mode)) die(`--mode must be one of ${LANE_MODES.join(", ")}`);
    if (flags.values["no-sandbox"]) console.error("LAUNCH_NO_SANDBOX_REMOVED --no-sandbox was removed and is ignored: every lane runs in the sandbox unless its machine is opted in with runners.<label>.allowUnsandboxed");
    const sandbox = flags.values.sandbox ? (true as const) : undefined;
    if (flags.values["toodo-start"] !== undefined) die("LAUNCH_TOODO_START_REMOVED --toodo-start was removed: launch the lane with --cwd like any other and record the task in Toodo yourself over MCP");
    const taskArg = opt("task");
    const flagTask = taskArg === undefined ? undefined : (parseLaneTask(taskArg) ?? die(`--task must be a positive integer (a Toodo task id), got ${JSON.stringify(taskArg)}`));
    // An autopilot lane carries its reservation's task id; a --task naming another task is refused.
    const reservedTask = await (async () => {
      const { ledgerRows, reservedTaskOf } = await import("../autopilot.ts");
      const store = openOperations(config);
      try { return reservedTaskOf(ledgerRows(store), key ?? ""); } finally { store.close(); }
    })();
    if (flagTask !== undefined && reservedTask !== undefined && flagTask !== reservedTask) die(`LAUNCH_TASK_MISMATCH lane ${key} is reserved by autopilot for task #${reservedTask}, not --task ${flagTask}`);
    const task = flagTask ?? reservedTask;
    const workspaceArg = opt("workspace");
    const flagWorkspace = workspaceArg === undefined ? undefined : (parseLaneTask(workspaceArg) ?? die(`--workspace must be a positive integer (a Toodo workspace id), got ${JSON.stringify(workspaceArg)}`));
    if (flagWorkspace !== undefined && task !== undefined) die("--workspace places the task a lane without one gets; a lane with --task (or an autopilot task) takes no --workspace");
    // A lane without a task gets one: refuse before anything starts when it has nowhere to go.
    const workspace = task === undefined ? await (async () => {
      const { laneWorkspace, LaneWorkspaceRefused } = await import("../lane-toodo.ts");
      try { return await laneWorkspace(deps, need("done"), flagWorkspace); } catch (e) {
        if (e instanceof LaneWorkspaceRefused) return die(`LAUNCH_WORKSPACE_REQUIRED ${key}: ${e.message}`);
        // Toodo unreachable never fails a launch: the link after the start reports it (LANE_TASK_LINK_FAILED).
        return flagWorkspace;
      }
    })() : flagWorkspace;
    const grantArgs = (flags.values.grant as string[] | undefined ?? []).map((g) => g.trim());
    const { GRANT_NAME } = await import("../runner/policy.ts");
    for (const g of grantArgs) if (!GRANT_NAME.test(g)) die(`--grant ${JSON.stringify(g)} is not a grant name (${GRANT_NAME.source})`);
    const grants = [...new Set(grantArgs)];
    const input: LaunchInput = { key: key ?? "", title: need("title"), brief: need("brief"), done: need("done"), thread: opt("thread"), model: opt("model"), ...(mode ? { mode: mode as LaneMode } : {}), ...(task !== undefined ? { task } : {}), ...(workspace !== undefined ? { workspace } : {}), cwd: opt("cwd"), machine: opt("machine"), shareThread: Boolean(flags.values["share-thread"]), allowRepoMismatch: Boolean(flags.values["allow-repo-mismatch"]), ...(sandbox === undefined ? {} : { sandbox }), ...(grants.length ? { grants } : {}) };
    const flagWorktree = opt("worktree");
    if (flagWorktree !== undefined && input.cwd) die("--worktree creates the lane's directory; drop --cwd");
    // A Done line that names a repo, with no --cwd and no --worktree, still gets the lane its own worktree of that repo.
    const doneRepo = flagWorktree === undefined && !input.cwd ? doneRepos(input.done)[0] : undefined;
    const worktree = flagWorktree ?? doneRepo;
    if (worktree === undefined && opt("base") !== undefined) die("--base needs a worktree to make: add --worktree <owner/repo>, or drop --base");
    await validateLaunch(deps, input);
    // A launch with a task works only in its task workspace's repository (LAUNCH_TASK_REPO_MISMATCH).
    const placement = await placeLaunch(deps, input, flagWorktree);
    for (const line of placement.lines) console.log(line);
    // --worktree: the lane's own worktree on the machine it was placed on, which becomes its cwd (and a held launch's).
    const made = worktree === undefined ? undefined : await (async () => {
      try { return await createLaunchWorktree(deps, input, placement, { repo: worktree, base: opt("base") ?? await defaultWorktreeBase(deps, worktree, input.done) }); } catch (e) {
        if (doneRepo === undefined || e instanceof WorktreeInstallError) throw e;
        return die(`LAUNCH_REPO_WORKTREE_FAILED ${input.key}: Done names ${doneRepo} but its worktree could not be made (${e instanceof Error ? e.message : String(e)}); fix the cause, or launch with --cwd <directory> to choose the lane's directory yourself`);
      }
    })();
    if (made) console.log(made.line);
    if (made?.installNote) console.log(made.installNote);
    const placed = made ? { ...placement, cwd: made.path } : placement;
    const r = await admitLaunch(deps, made ? { ...input, cwd: made.path } : input, placed, (line) => { console.error(line); }).catch(async (e: unknown) => {
      if (made && !(await deps.registry.read(input.key))) console.error(await removeLaunchWorktree(deps, input, placed, made.path, made.checkout));
      throw e;
    });
    if (r.kind === "held") {
      console.log(verdictLine(r.target, r.verdict));
      console.log(`QUEUED ${input.key} (${r.queued} waiting; dori hold list)`);
      process.exit(4);
    }
    for (const note of r.notes) console.log(note);
    for (const line of r.notices) console.error(line);
    console.log(`LAUNCHED ${r.lane.key} pane=${r.lane.pane} tab=${r.lane.tab ?? "?"}`);
    console.log(r.startup);
    const next = launchNextLine(r.lane.key, r.startup); if (next) console.log(next);
    process.exit(r.startup.startsWith("STARTUP_OK") ? 0 : 3);
  },
};
