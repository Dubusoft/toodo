import { depSatisfied, laneKeyOf, notStartedReason, spentResume, type ToodoTask } from "./autopilot.ts";
import type { FlowDeps } from "./done-flow.ts";
import { sendToLane } from "./lane-send.ts";
import { LIVE_LANE_STATUSES } from "./lane-toodo.ts";
import { toodoErrorText } from "./messenger/toodo-chat.ts";
import type { Operation } from "./operations.ts";
import { resumeLane } from "./pause.ts";
import { type Lane, statusOf } from "./registry.ts";
import { type ToodoClient, ToodoWriter } from "./toodo-client.ts";

type Reader = Pick<ToodoClient, "flaggedTasks" | "tasksByIds">;
type Log = (line: string) => void;

const CONTINUE = "The owner resumed this lane's task in the app. Continue your brief from where you stopped.";

/** Whether every prerequisite of `task` is done; one may have been added after the owner's request. */
const ready = async (reader: Reader, task: ToodoTask): Promise<boolean> => {
  if (task.dependsOn.length === 0) return true;
  const deps = await reader.tasksByIds(task.dependsOn);
  return task.dependsOn.every((id) => deps.some((d) => d.id === id && depSatisfied(d)));
};

/**
 * Has live lane `lane` go on with `task`, then puts the task in progress. An idle agent is told to continue, once per
 * request (the request's time names the message). A lane the owner took over or that shows a question is the owner's to
 * move on; any other refusal leaves the task waiting for the next pass.
 */
const continueLane = async (deps: FlowDeps, lane: Lane, task: ToodoTask, log: Log): Promise<void> => {
  if ((await deps.ops.status(lane)).status !== "working") {
    const sent = await sendToLane(deps, lane, CONTINUE, "lead", `resume-${task.id}-${task.resumeRequestedAt}`);
    if (!sent.ok && sent.refusal !== "takeover" && sent.refusal !== "asking") {
      log(`TASK_RESUME_WAITING ${lane.key} #${task.id}: ${sent.line}`);
      return;
    }
  }
  await (deps.laneTaskWriter ?? new ToodoWriter(deps.tunables.toodoWriter)).resume(task.id, `Lane ${lane.key} resumed`);
  log(`TASK_RESUMED ${lane.key} #${task.id}`);
};

/**
 * Pauses `task` again when launch attempt `attempt` used up its request without starting it, with why as the reason:
 * the owner can then press Resume again, which asks for one more attempt.
 */
const withdrawResume = async (deps: FlowDeps, task: ToodoTask, attempt: Operation, log: Log): Promise<void> => {
  const laneKey = laneKeyOf(attempt) ?? "";
  const reason = `${notStartedReason(laneKey)}${attempt.detail}`;
  await (deps.laneTaskWriter ?? new ToodoWriter(deps.tunables.toodoWriter)).withdrawResume(task.id, reason);
  log(`TASK_RESUME_WITHDRAWN ${laneKey} #${task.id}: ${attempt.detail}`);
};

/**
 * Answers the owner's Resume on paused autopilot tasks (`resumeRequestedAt`) that still have an open lane: a live lane
 * goes on, a paused one is resumed, and either puts the task in progress. A task none of whose lanes is open is left to
 * the autopilot judge, which the request releases (autopilot.ts ledgerState), unless an attempt of launch ledger `rows`
 * already used the request up (spentResume); one whose lane is finishing waits for its close. A task that cannot be
 * resumed keeps its request and is tried again on the next pass; its failure is one log line and never stops the others.
 */
export const resumeRequestedTasks = async (
  deps: FlowDeps, reader: Reader, rows: readonly Operation[], log: Log = (line) => { console.error(line); },
): Promise<void> => {
  const requested = (await reader.flaggedTasks()).filter((task) => task.resumeRequestedAt !== undefined);
  if (requested.length === 0) return;
  // One whose task's result is handed over only stays open for its owner: the task runs again in a lane of its own.
  const open = (await deps.registry.open()).filter((lane) => !lane.finished);
  const openKeys = new Set(open.map((lane) => lane.key));
  for (const task of requested) {
    // A launch reservation reads as paused only to keep recovery off it: its launch is already under way.
    const lanes = open.filter((lane) => lane.task === task.id && !lane.launchReservation);
    const live = lanes.find((lane) => LIVE_LANE_STATUSES.has(statusOf(lane)));
    const paused = lanes.find((lane) => statusOf(lane) === "paused");
    const spent = open.some((lane) => lane.task === task.id) ? undefined : spentResume(rows, task, openKeys);
    try {
      if (spent) await withdrawResume(deps, task, spent, log);
      if ((!live && !paused) || !(await ready(reader, task))) continue;
      if (live) await continueLane(deps, live, task, log);
      else for (const line of (await resumeLane(deps, paused!, "the owner resumed the task in the app", undefined, "owner")).lines) log(line);
    } catch (e) {
      log(`TASK_RESUME_FAILED ${(live ?? paused)?.key ?? (spent && laneKeyOf(spent))} #${task.id}: ${toodoErrorText(e)}`);
    }
  }
};
