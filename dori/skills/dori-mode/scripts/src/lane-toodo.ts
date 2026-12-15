import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { depSatisfied } from "./autopilot.ts";
import type { FlowDeps } from "./done-flow.ts";
import { isRecord } from "./guards.ts";
import { laneOutputDir } from "./lane-files.ts";
import { interviewRestNotes } from "./runner/decision-doc.ts";
import { TOODO_FILES_MAX, toodoChat, toodoErrorText, toodoRef } from "./messenger/toodo-chat.ts";
import { type ClaimedPull, type Lane, type LaneStatus, statusOf } from "./registry.ts";
import { doneRepos } from "./signals.ts";
import { type ToodoClient, type ToodoFile, ToodoMcp, ToodoWriter, toAttachment } from "./toodo-client.ts";
import type { AppendOutcome } from "./task-finish.ts";

/*
 * A lane on the Toodo chat: every lane works on one task, and its output goes to that task's thread. Toodo failures never
 * fail a launch: they come back as one line.
 */

type LaneToodoDeps = Pick<FlowDeps, "config" | "tunables" | "registry">;


export const pullRequestRef = (repo: string, number: number): string =>
  `pr:https://github.com/${repo.toLowerCase()}/pull/${number}`;

/** No workspace to open a lane's task in: `--workspace` names no unarchived one, or none's repository names a Done repo. */
export class LaneWorkspaceRefused extends Error {}

/**
 * The workspace a lane without a task gets its task in: `workspace` (`dori launch --workspace`) when it is an unarchived
 * one, else the unarchived one whose repository names a repo of the lane's Done line. Never a fallback: with neither,
 * LaneWorkspaceRefused, so no task is created in a workspace it does not belong to.
 */
export const laneWorkspace = async (deps: Pick<FlowDeps, "tunables">, done: string, workspace?: number): Promise<number> => {
  const raw = await new ToodoMcp(deps.tunables.toodoWriter).call("list_workspaces", {});
  const open = (Array.isArray(raw) ? raw : []).filter((w): w is Record<string, unknown> & { id: number } =>
    isRecord(w) && Number.isSafeInteger(w.id) && (w.archivedAt ?? null) === null).sort((a, b) => a.id - b.id);
  if (workspace !== undefined) {
    if (open.some((w) => w.id === workspace)) return workspace;
    throw new LaneWorkspaceRefused(`--workspace ${workspace} is not an unarchived Toodo workspace (open: ${open.map((w) => w.id).join(", ") || "none"})`);
  }
  const repos = doneRepos(done).map((r) => r.toLowerCase());
  const named = open.find((w) => typeof w.repository === "string" && repos.some((r) => (w.repository as string).toLowerCase().includes(r)));
  if (named) return named.id;
  throw new LaneWorkspaceRefused(`no unarchived Toodo workspace's repository names a repo of the Done line (${repos.join(", ") || "none"}), so no task was created; launch with --task ID or --workspace ID`);
};

/**
 * Links a freshly launched lane to its task: a lane launched without one gets a new task titled like the lane (recorded
 * on the lane with `taskCreated`, so its close completes it), the task is started with the `lane:<key>` ref (nothing is written when it already is), and its thread is
 * found or opened. The task is created in laneWorkspace (`workspace` is `--workspace`); when it refuses, no task is made.
 * Returns the note line for the launch output.
 */
export const linkLaneTask = async (deps: LaneToodoDeps, lane: Lane, workspace?: number): Promise<string | undefined> => {
  try {
    let task = lane.task;
    if (task === undefined) {
      const workspaceId = await laneWorkspace(deps, lane.done, workspace);
      const created = await new ToodoMcp(deps.tunables.toodoWriter).call("create_task", {
        workspace_id: workspaceId, task_type: "rnd", title: lane.title,
        description: `Opened for lane \`${lane.key}\`, launched without a task.`, refs: [`lane:${lane.key}`],
      });
      if (!isRecord(created) || !Number.isSafeInteger(created.id)) throw new Error("toodo-server create_task returned no task id");
      task = created.id as number;
      await deps.registry.patch(lane.key, { task, taskCreated: true });
    }
    await new ToodoWriter(deps.tunables.toodoWriter).startTask(task, { reason: `Lane ${lane.key}`, refs: [`lane:${lane.key}`] });
    const place = await toodoChat(deps.tunables.toodoWriter).taskThread(task, lane.title);
    return `LANE_TASK_LINKED ${lane.key} #${task}${lane.task === undefined ? " (created)" : ""} ${toodoRef(place)}`;
  } catch (e) {
    return `LANE_TASK_LINK_FAILED ${lane.key}: ${toodoErrorText(e)}`;
  }
};

/** The ToodoWriter writes that record a lane's status on its task (FlowDeps.laneTaskWriter). */
export type LaneTaskWriter = Pick<ToodoWriter, "review" | "pause" | "resume" | "backToInProgress" | "addProgressNote">;

/** A lane status change its task records, committed to the registry already. */
export type LaneTransition =
  | { readonly kind: "done-claimed"; readonly pulls: readonly ClaimedPull[] }
  | { readonly kind: "paused"; readonly note: string }
  | { readonly kind: "resumed" }
  | { readonly kind: "not-done"; readonly reasons: readonly string[] };

/**
 * Records a committed lane status change on the lane's Toodo task: a done claim puts it in review with a `pr:<url>` ref
 * per claimed PR and `lane:<key>`, a pause pauses it with the pause note as reason, a resume resumes it, and an objection
 * moves it back to in progress. Skipped for a lane with no task. A Toodo failure never fails the lane's operation: it is
 * logged as one TOODO_TASK_STATUS_FAILED line.
 */
export const recordLaneTransition = async (
  deps: Pick<FlowDeps, "tunables" | "laneTaskWriter">, lane: Lane, transition: LaneTransition,
): Promise<void> => {
  const task = lane.task;
  if (task === undefined) return;
  const writer = deps.laneTaskWriter ?? new ToodoWriter(deps.tunables.toodoWriter);
  try {
    switch (transition.kind) {
      case "done-claimed":
        await writer.review(task, [...transition.pulls.map((p) => pullRequestRef(p.repo, p.number)), `lane:${lane.key}`]);
        return;
      case "paused":
        await writer.pause(task, transition.note.trim() || `Lane ${lane.key} paused`);
        return;
      case "resumed":
        await writer.resume(task, `Lane ${lane.key} resumed`);
        return;
      case "not-done":
        await writer.backToInProgress(task, `Lane ${lane.key} not done: ${transition.reasons.join("; ")}`);
        return;
      default: {
        const unreachable: never = transition;
        throw new Error(`unknown lane transition ${JSON.stringify(unreachable)}`);
      }
    }
  } catch (e) {
    console.error(`TOODO_TASK_STATUS_FAILED ${lane.key} ${transition.kind}: ${toodoErrorText(e)}`);
  }
};

/** The lane statuses of a lane at work: not paused by dori and with no done claim pending (`not-done` is a lane back at work after an objection). */
export const LIVE_LANE_STATUSES: ReadonlySet<LaneStatus> = new Set(["working", "not-done"]);

/** The reason toodo-server records when it pauses an in-progress task that gains an unfinished prerequisite (task-dependencies.ts). */
const DEPENDENCY_PAUSE = "Waiting on ";

/** Whether `task` is planned, was started, its latest move is toodo-server's dependency pause, and every prerequisite is done. */
const dependencyPauseCleared = async (reader: Pick<ToodoClient, "taskMoves" | "tasksByIds">, task: number): Promise<boolean> => {
  const moves = await reader.taskMoves(task);
  if (!moves || moves.task.status !== "planned" || moves.startedAt === null) return false;
  if (moves.latest?.status !== "planned" || !moves.latest.reason?.startsWith(DEPENDENCY_PAUSE)) return false;
  const deps = await reader.tasksByIds(moves.task.dependsOn);
  return moves.task.dependsOn.every((id) => deps.some((d) => d.id === id && depSatisfied(d)));
};

/**
 * Resumes the task of every live lane (LIVE_LANE_STATUSES) that toodo-server paused for a newly added prerequisite once
 * every prerequisite is done (merged or completed): the task is planned, was started, and its latest move is that
 * `Waiting on ` pause, so a manual pause or a dori lane pause is never undone. A resume is one LANE_TASK_RESUMED line;
 * a lane whose task cannot be read or resumed is one TOODO_TASK_STATUS_FAILED line, never thrown. A task left as it is
 * logs nothing.
 */
export const resumeWaitingLaneTasks = async (
  lanes: readonly Lane[], reader: Pick<ToodoClient, "taskMoves" | "tasksByIds">, writer: Pick<ToodoWriter, "resume">,
  log: (line: string) => void = (line) => { console.error(line); },
): Promise<void> => {
  for (const lane of lanes) {
    const task = lane.task;
    if (task === undefined || !LIVE_LANE_STATUSES.has(statusOf(lane))) continue;
    try {
      if (!await dependencyPauseCleared(reader, task)) continue;
      await writer.resume(task, `Lane ${lane.key} is running and its prerequisites are done; resumed after a dependency pause`);
      log(`LANE_TASK_RESUMED ${lane.key} #${task}`);
    } catch (e) {
      log(`TOODO_TASK_STATUS_FAILED ${lane.key} resume-ready: ${toodoErrorText(e)}`);
    }
  }
};

/**
 * Records a routed milestone report as a kind "progress" note on the lane's Toodo task (idempotent by exact text). A
 * decision interview's summary (runner/decision-doc.ts) also records a kind "decision" note for each item the owner's
 * "나머지는 추천대로" closed without a card of its own. Skipped for a lane with no task or an empty text. A Toodo failure is
 * logged as one TOODO_TASK_NOTE_FAILED line, never thrown.
 */
export const recordLaneMilestone = async (deps: Pick<FlowDeps, "tunables" | "laneTaskWriter">, lane: Lane, text: string): Promise<void> => {
  if (lane.task === undefined || !text.trim()) return;
  const writer = deps.laneTaskWriter ?? new ToodoWriter(deps.tunables.toodoWriter);
  for (const [note, kind] of [[text, "progress"] as const, ...interviewRestNotes(text).map((n) => [n, "decision"] as const)]) {
    try {
      await writer.addProgressNote(lane.task, note, kind);
    } catch (e) {
      console.error(`TOODO_TASK_NOTE_FAILED ${lane.key} milestone${kind === "decision" ? " interview decision" : ""}: ${toodoErrorText(e)}`);
    }
  }
};

/** Where a lane post landed on the Toodo chat: the message as `toodo:<id>` and its place's ref. */
export type ToodoPosted = { readonly message: string; readonly target: string };

/**
 * Posts `text` from lane `lane` into its task's thread, headed by `label` (the report kind), with `files` attached (at
 * most TOODO_FILES_MAX; the rest, and any whose upload fails, are named under the text instead), and returns where it
 * landed. Undefined for a lane without a task, and on a failure, which is logged as
 * TOODO_CHAT_POST_FAILED and never thrown.
 */
export const postLaneToodo = async (
  deps: Pick<FlowDeps, "config" | "tunables">, lane: Lane, label: string, text: string, files: readonly ToodoFile[] = [],
): Promise<ToodoPosted | undefined> => {
  if (lane.task === undefined) return undefined;
  try {
    const chat = toodoChat(deps.tunables.toodoWriter);
    const ids: number[] = [], unsent: string[] = files.slice(TOODO_FILES_MAX).map((f) => f.name);
    for (const file of files.slice(0, TOODO_FILES_MAX)) {
      try { ids.push((await chat.upload(file)).id); } catch (e) {
        unsent.push(file.name);
        console.error(`TOODO_CHAT_UPLOAD_FAILED ${lane.key} ${label} ${file.name}: ${toodoErrorText(e)}`);
      }
    }
    // The thread is the task's own, so the post names no lane: people never see lane keys in the chat.
    const body = `[${label}]\n${text}${unsent.length ? `\nNot attached: ${unsent.join(", ")}` : ""}`;
    const sent = await chat.reply(await chat.taskThread(lane.task, lane.title), body, [], ids);
    return { message: `toodo:${sent.id}`, target: toodoRef(sent.place) };
  } catch (e) {
    console.error(`TOODO_CHAT_POST_FAILED ${lane.key} ${label}: ${toodoErrorText(e)}`);
    return undefined;
  }
};

/** A review file the owner looks at in the task thread: an image (GIFs included) or a video, by its extension's MIME type. */
const isReviewMedia = (contentType: string): boolean => contentType.startsWith("image/") || contentType.startsWith("video/");

/** The reports a lane writes at the top of DORI_LANE_OUT, whose text its report post carries. */
const REPORT_FILES = new Set(["report.md", "not-adopted.md"]);

/**
 * The files lane `key` left in DORI_LANE_OUT, as installed on the lead (lane-files.ts laneOutputDir), in path order,
 * that `keep` takes by their path there and media type. Dot files and dot directories never count: dori's receipt
 * (lane-file-contract.ts MARKER) and other hidden files are not outputs.
 */
const outputFiles = (stateDir: string, key: string, keep: (path: string, contentType: string) => boolean): ToodoFile[] => {
  const dir = laneOutputDir(stateDir, key);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()
    .filter((path) => !path.split(/[\\/]/).some((part) => part.startsWith(".")) && keep(path, Bun.file(join(dir, path)).type)
      && statSync(join(dir, path)).isFile())
    .map((path) => ({ name: basename(path), data: new Uint8Array(readFileSync(join(dir, path))), contentType: Bun.file(join(dir, path)).type }));
};

/**
 * The review files of lane `key`'s output: its images, GIFs and videos, which the task thread shows as attachments.
 * Nothing else is attached or named there: report.md and not-adopted.md are the report's text already, and any other
 * file (a secret, data, a hand-off for the lead) stays in the lane's research directory.
 */
export const laneOutputFiles = (stateDir: string, key: string): ToodoFile[] =>
  outputFiles(stateDir, key, (_, contentType) => isReviewMedia(contentType));

/**
 * The outputs of lane `key` its task keeps as attachments, which open from the task in the app: the review files and
 * the report itself (report.md, not-adopted.md). Every other file stays in the lane's research directory, as for the
 * thread.
 */
export const laneTaskFiles = (stateDir: string, key: string): ToodoFile[] =>
  outputFiles(stateDir, key, (path, contentType) => REPORT_FILES.has(path) || isReviewMedia(contentType));

/**
 * Attaches `files` to task `task` of lane `key`. A file the task has already, by name and size, is not attached again.
 * A file whose upload fails is logged as TOODO_TASK_UPLOAD_FAILED and left out; reading the task or attaching throws.
 */
const attachTaskFiles = async (deps: Pick<FlowDeps, "tunables">, task: number, key: string, files: readonly ToodoFile[]): Promise<void> => {
  const mcp = new ToodoMcp(deps.tunables.toodoWriter);
  const read = await mcp.call("get_task", { id: task });
  const listed = isRecord(read) && Array.isArray(read.attachments) ? read.attachments : [];
  const kept = new Set(listed.flatMap((raw) => { const a = toAttachment(raw); return a ? [`${a.size} ${a.name}`] : []; }));
  const ids: number[] = [];
  for (const file of files.filter((f) => !kept.has(`${f.data.byteLength} ${f.name}`))) {
    try { ids.push((await mcp.uploadAttachment(file)).id); } catch (e) {
      console.error(`TOODO_TASK_UPLOAD_FAILED ${key} ${file.name}: ${toodoErrorText(e)}`);
    }
  }
  for (let i = 0; i < ids.length; i += TOODO_FILES_MAX) {
    await mcp.call("attach_to_task", { task_id: task, attachments: ids.slice(i, i + TOODO_FILES_MAX) });
  }
};

/**
 * Attaches lane `lane`'s outputs (laneTaskFiles) to its task. A file the task has already, by name and size, is not
 * attached again, so a report posted again adds nothing twice. A file whose upload fails is logged as
 * TOODO_TASK_UPLOAD_FAILED and left out; any other failure is logged as TOODO_TASK_ATTACH_FAILED. Never throws.
 */
export const attachLaneOutput = async (deps: Pick<FlowDeps, "config" | "tunables">, lane: Lane): Promise<void> => {
  if (lane.task === undefined) return;
  const files = laneTaskFiles(deps.config.stateDir, lane.key);
  if (files.length === 0) return;
  try {
    await attachTaskFiles(deps, lane.task, lane.key, files);
  } catch (e) {
    console.error(`TOODO_TASK_ATTACH_FAILED ${lane.key}: ${toodoErrorText(e)}`);
  }
};

/** The name of the task attachment that keeps lane `key`'s last workflow DAG after the lane closes (attachLaneDag). */
export const laneDagAttachmentName = (key: string): string => `lane-dag-${key}.json`;

/**
 * Attaches lane `lane`'s last workflow DAG, as its runner reads it (`ops.dag`, so a remote-runner lane's too), to its
 * task as `lane-dag-<key>.json` (application/json, the DAG's JSON), so the app still shows the graph once the lane is
 * closed and its DAG file is gone. Called by the close before the runner retires the lane's files. Nothing is written
 * for a lane without a task or a DAG with no run and no task; the same file, by name and size, is not attached again,
 * and a re-run's newer DAG is attached beside the older one (the app shows the newest). Any failure is logged as
 * TOODO_LANE_DAG_ATTACH_FAILED. Never throws.
 */
export const attachLaneDag = async (deps: Pick<FlowDeps, "tunables" | "ops">, lane: Lane): Promise<void> => {
  if (lane.task === undefined) return;
  try {
    const dag = await deps.ops.dag(lane);
    if (dag === undefined || (dag.runs.length === 0 && !dag.tasks?.length)) return;
    const file: ToodoFile = { name: laneDagAttachmentName(lane.key), data: new TextEncoder().encode(JSON.stringify(dag)), contentType: "application/json" };
    await attachTaskFiles(deps, lane.task, lane.key, [file]);
  } catch (e) {
    console.error(`TOODO_LANE_DAG_ATTACH_FAILED ${lane.key}: ${toodoErrorText(e)}`);
  }
};

/**
 * A follow-up to a lane's report (a merge or finished-task fact line, `dori reported --append`): the text goes into the
 * lane's task thread as its own post, whatever thread the lane was bound to at launch (a lane bound to a Discord thread
 * before Dori's Discord code was removed included). Skipped (`appended: false`) for a lane without a task; throws when
 * the post fails (postLaneToodo logs TOODO_CHAT_POST_FAILED).
 */
export const appendLaneToodo = async (
  deps: Pick<FlowDeps, "config" | "tunables">, lane: Lane, text: string,
): Promise<AppendOutcome & { readonly target?: string }> => {
  if (lane.task === undefined) return { appended: false, why: "the lane has no Toodo task" };
  const posted = await postLaneToodo(deps, lane, "follow-up", text);
  if (!posted) throw new Error(`the follow-up did not reach Toodo task #${lane.task}'s thread`);
  return { appended: true, message: posted.message, target: posted.target };
};

/**
 * A lane's outcome report (report-post.ts) into its task thread, with the review files of its output attached, and its
 * outputs attached to the task itself (attachLaneOutput).
 */
export const postLaneReportToodo = async (
  deps: Pick<FlowDeps, "config" | "tunables">, lane: Lane, text: string,
): Promise<ToodoPosted | undefined> => {
  if (lane.task === undefined) return undefined;
  const posted = await postLaneToodo(deps, lane, "report", text, laneOutputFiles(deps.config.stateDir, lane.key));
  await attachLaneOutput(deps, lane);
  return posted;
};
