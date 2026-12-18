import { adoptLane, parseLaneTask, validateThreadBinding } from "../launch.ts";
import { type CliCommand, die } from "./context.ts";

/** `dori adopt <key> --pane ID --task ID ...`: register an agent already running in a pane as a lane on a Toodo task. */
export const adoptCommand: CliCommand = {
  options: {
    mode: { type: "string" },
    title: { type: "string" },
    // Parsed only to refuse it by name (LAUNCH_BRIEF_REMOVED) rather than as an unknown flag.
    brief: { type: "string" },
    done: { type: "string" },
    task: { type: "string" },
    pane: { type: "string" },
    machine: { type: "string" },
    cwd: { type: "string" },
    thread: { type: "string" },
    "share-thread": { type: "boolean" },
    "allow-repo-mismatch": { type: "boolean" },
  },
  run: async ({ deps, flags, key, opt, need, needSupervisor }) => {
    if (opt("brief") !== undefined) die("LAUNCH_BRIEF_REMOVED --brief was removed: write the work into a Toodo task and adopt with --task <id>");
    if (opt("mode") !== undefined) die("--mode applies to launch only");
    const taskArg = opt("task") ?? die(`LAUNCH_TASK_REQUIRED ${key}: every lane works on a Toodo task; create the task in Toodo and adopt with --task <id>`);
    const task = parseLaneTask(taskArg) ?? die(`--task must be a positive integer (a Toodo task id), got ${JSON.stringify(taskArg)}`);
    const pane = need("pane");
    await needSupervisor();
    const { taskLaunch } = await import("../task-launch.ts");
    const { startLaneTask } = await import("../lane-toodo.ts");
    // Adopt registers an agent that already runs, so the launch-time refusals (wait, autopilot executor) do not apply.
    const prepared = await taskLaunch(deps, { key: key ?? "", task, title: opt("title"), done: opt("done"), machine: opt("machine"), force: true });
    const input = {
      ...prepared.launch, pane, cwd: opt("cwd"), thread: opt("thread"),
      shareThread: Boolean(flags.values["share-thread"]), allowRepoMismatch: Boolean(flags.values["allow-repo-mismatch"]),
    };
    await validateThreadBinding(deps, input);
    const l = await adoptLane(deps, input);
    console.log(`ADOPTED ${l.key} pane=${l.pane} thread=${l.thread}`);
    console.log(await startLaneTask(deps, l, task));
  },
};
