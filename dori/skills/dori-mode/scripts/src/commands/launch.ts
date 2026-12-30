import { continuedSession, launchNextLine, parseLaneTask, type TaskLaunch, validateLaunch, validateThreadBinding } from "../launch.ts";
import { admitLaunch, createLaunchWorktree, defaultWorktreeBase, placeLaunch, removeLaunchWorktree } from "../launch-service.ts";
import { unansweredOwnerMessages } from "../inbox.ts";
import { settleLaunchPromises } from "../launch-promise.ts";
import { LANE_MODES, type LaneMode } from "../registry.ts";
import { verdictLine } from "../placement.ts";
import { openOperations } from "../operations.ts";
import { doneRepos } from "../signals.ts";
import { WorktreeInstallError } from "../worktree-install.ts";
import { type CliCommand, die } from "./context.ts";

/** `dori launch <key> --task <id> ...`: start a lane on a Toodo task, its brief rendered from the task. */
export const launchCommand: CliCommand = {
  options: {
    title: { type: "string" },
    // Parsed only to refuse it by name (LAUNCH_BRIEF_REMOVED) rather than as an unknown flag.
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
    "continue-from": { type: "string" },
    "allow-repo-mismatch": { type: "boolean" },
    sandbox: { type: "boolean" },
    force: { type: "boolean" },
  },
  ownFlags: true,
  run: async ({ config, deps, flags, key, opt }) => {
    // A lead session that has not confirmed reading the current skill launches nothing (SKILL_UNREAD, exit 3).
    const { requireSkillRead } = await import("../read-receipts.ts");
    requireSkillRead(config.stateDir, die);
    if (opt("brief") !== undefined) die("LAUNCH_BRIEF_REMOVED --brief was removed: write the work into a Toodo task and launch with --task <id>");
    if (opt("workspace") !== undefined) die("LAUNCH_WORKSPACE_REMOVED --workspace was removed: create the task in its Toodo workspace and launch with --task <id>");
    // Work starts only after the reply to the owner messages the lead acked (SKILL.md, Ack, one merged reply, then work).
    const unanswered = unansweredOwnerMessages(config.stateDir);
    if (unanswered) die(`LAUNCH_OWNER_UNANSWERED ${key}: ${unanswered}, then launch again`);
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
    const task = flagTask ?? reservedTask ?? die(`LAUNCH_TASK_REQUIRED ${key}: every lane works on a Toodo task; create the task in Toodo and launch with --task <id>`);
    const grantArgs = (flags.values.grant as string[] | undefined ?? []).map((g) => g.trim());
    const { GRANT_NAME } = await import("../runner/policy.ts");
    for (const g of grantArgs) if (!GRANT_NAME.test(g)) die(`--grant ${JSON.stringify(g)} is not a grant name (${GRANT_NAME.source})`);
    const grants = [...new Set(grantArgs)];
    // The brief is rendered from the task in memory; the flags below override what the task's refs say.
    const { taskLaunch } = await import("../task-launch.ts");
    const prepared = await taskLaunch(deps, {
      key: key ?? "", task, title: opt("title"), done: opt("done"), ...(mode ? { mode: mode as LaneMode } : {}), model: opt("model"), machine: opt("machine"),
      force: Boolean(flags.values.force),
    });
    const placedInput: TaskLaunch = { ...prepared.launch, thread: opt("thread"), cwd: opt("cwd"), shareThread: Boolean(flags.values["share-thread"]), allowRepoMismatch: Boolean(flags.values["allow-repo-mismatch"]), ...(sandbox === undefined ? {} : { sandbox }), ...(grants.length ? { grants } : {}) };
    const flagWorktree = opt("worktree");
    if (flagWorktree !== undefined && placedInput.cwd) die("--worktree creates the lane's directory; drop --cwd");
    // A Done line that names a repo, with no --cwd and no --worktree, still gets the lane its own worktree of that repo.
    const doneRepo = flagWorktree === undefined && !placedInput.cwd ? doneRepos(placedInput.done)[0] : undefined;
    const worktree = flagWorktree ?? doneRepo;
    if (worktree === undefined && opt("base") !== undefined) die("--base needs a worktree to make: add --worktree <owner/repo>, or drop --base");
    await validateLaunch(deps, placedInput);
    await validateThreadBinding(deps, placedInput);
    // A launch with a task works only in its task workspace's repository (LAUNCH_TASK_REPO_MISMATCH).
    const placement = await placeLaunch(deps, placedInput, flagWorktree);
    for (const line of placement.lines) console.log(line);
    // --continue-from: the closed lane's omo session, checked against the placed machine before any worktree is made.
    const continueFrom = opt("continue-from");
    const continued = continueFrom === undefined ? undefined : await continuedSession(deps, { ...placedInput, machine: placement.machine }, continueFrom);
    if (continued) console.log(continued.line);
    const input: TaskLaunch = continued ? { ...placedInput, session: continued.session } : placedInput;
    // --worktree: the lane's own worktree on the machine it was placed on, which becomes its cwd (and a held launch's).
    const made = worktree === undefined ? undefined : await (async () => {
      const base = opt("base") ?? (prepared.base ? `origin/${prepared.base}` : await defaultWorktreeBase(deps, worktree, input.done));
      try { return await createLaunchWorktree(deps, input, placement, { repo: worktree, base }); } catch (e) {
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
    // An admitted or queued launch keeps every launch the lead promised the owner so far (launch-promise.ts).
    settleLaunchPromises(config.stateDir, deps.clock.now());
    if (r.kind === "held") {
      console.log(verdictLine(r.target, r.verdict));
      console.log(`QUEUED ${input.key} (${r.queued} waiting; dori hold list)`);
      // The hold queue keeps the task and flags, not the session: the launch from the queue names it again.
      if (continued) console.log(`LAUNCH_CONTINUE_NOT_QUEUED ${input.key}: launch it again with --continue-from ${continueFrom} to continue that session`);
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
