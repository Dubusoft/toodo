import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { laneKeyMatches, laneModel, laneModelRefusal } from "./config.ts";
import { laneConversationMode } from "./lane-conversation.ts";
import { ToodoMcp } from "./toodo-client.ts";
import { isToodoRef, parseToodoRef, toodoChat, type ToodoChat } from "./messenger/toodo-chat.ts";
import { threadRefusal } from "./thread-guard.ts";
import type { FlowDeps } from "./done-flow.ts";
import { LaneOpsError, machineRunner, type StartInput } from "./lane-ops.ts";
import { startLaneTask } from "./lane-toodo.ts";
import type { LanePolicy } from "./autopilot-plan.ts";
import type { WorkspaceHome } from "./placement.ts";
import { writeFileAtomic } from "./durable-write.ts";
import { LANE_KEY, type Lane, type LaneMode, statusOf } from "./registry.ts";
import { iso } from "./run.ts";
import { browserMachines, runnerBrowser, runnerWorktreeRoot } from "./runner/hub.ts";
import { laneCwdRefusal, laneRoot } from "./runner/policy.ts";
import { runnerOs } from "./runner-sandbox.ts";
import type { StartupVerdict } from "./runner/protocol.ts";
import { doneRepos, doneSyntaxErrors } from "./signals.ts";
import { acquireStateLock } from "./state-lock.ts";
import { githubRepoFromRemote } from "./git-remote.ts";
import { briefBody, FILE_FOOTER_HEADING, prepareLaneAttachment, prepareLaneBrief, readLaneAttachmentPin, writeLaneAttachmentPin } from "./lane-files.ts";
import { checkLaneFilesBody, LaneFileError } from "./lane-file-contract.ts";
import { runnerJournalHead } from "./runner/lanes-hub.ts";
import type { LaneBriefFiles } from "./runner/protocol.ts";
import type { RecoveryLane } from "./recover.ts";
import { footer } from "./launch-footer.ts";
import { readRepoFacts, type RepoFacts } from "./repo-facts.ts";
import { runnerProfileRefusal } from "./launch-profile.ts";
import { checkLocalSandbox, runnerSandboxRefusal, sandboxChoice } from "./launch-sandbox.ts";

// The startup check runs inside the runner's lane.start; re-exported for its callers.
export { screenLines, startupFailure, STARTUP_POLL_MS, STARTUP_POLLS, STARTUP_READY_READS } from "./runner/lane-control.ts";

/** Return the follow-up instruction when startup did not succeed. */
export function launchNextLine(key: string, startup: string): string | undefined {
  return startup.startsWith("STARTUP_OK")
    ? undefined
    : `LAUNCH_NEXT the lane is registered; cancel it with dori close ${key} --cancelled --reason TEXT before relaunching`;
}

/** What every launch carries, whatever made it. */
type LaunchCommon = {
  readonly key: string;
  readonly title: string;
  readonly done: string;
  readonly thread?: string;
  readonly model?: string;
  /** Opening keywords: `ulw` (default, `launchKeywords`) or `mass-ulw` (`massLaunchKeywords`). */
  readonly mode?: LaneMode;
  readonly cwd?: string;
  readonly machine?: string;
  /** Allow a second open lane on the same messenger thread (`--share-thread`); the lanes are recorded in `threadSharedWith`. */
  readonly shareThread?: boolean;
  /** Allow a cwd whose git remotes name none of the Done line's repos (`--allow-repo-mismatch`). */
  readonly allowRepoMismatch?: boolean;
  /** `--sandbox` (or a relaunch of a lane recorded as sandboxed): every lane is sandboxed by default now, so this changes nothing. */
  readonly sandbox?: true;
  /**
   * Resume this agent session (recovery), or continue a closed lane's (`--continue-from`, continuedSession): the
   * runner passes `--session <id>` for a session of the lane's cwd and `--fork <id>` for one of another, when its
   * profile allows.
   */
  readonly session?: string;
  /** `--grant NAME` (repeatable): names in the lane's runner's runner-config `grants`, recorded on the lane as `grants`. */
  readonly grants?: readonly string[];
};

/**
 * A new lane on a Toodo task (`dori launch --task`, `dori adopt --task`, the autopilot executor): its brief is rendered
 * from the task in memory (task-launch.ts taskLaunch; no footer) and written as the lane's snapshot
 * (`<stateDir>/briefs/<key>.md`) only once the key is reserved. Its policy comes from the task's refs, never its text.
 */
export type TaskLaunch = LaunchCommon & {
  readonly kind: "task";
  readonly task: number;
  readonly briefText: string;
  readonly resultBrief?: Lane["resultBrief"];
  readonly policy: LanePolicy;
};

/**
 * A lane dori starts for its own work: a review lane (the review profile, an ordinary slot), a CI merge lane, a lane
 * that continues closed lane `continues` for the owner (lane-continue.ts), or one that records the session of closed
 * lane `records` (session-record.ts). Its brief is the file its generator wrote; it records the task it serves as
 * `parentTask` and never starts or completes a task.
 */
export type InternalLaunch = LaunchCommon & {
  readonly kind: "internal";
  readonly internal: "review" | "merge" | "continue" | "record";
  readonly brief: string;
  readonly parentTask?: number;
  /** The closed lane a `continue` lane goes on from, recorded as `continues`. */
  readonly continues?: string;
  /** The closed lane a `record` lane records, recorded as `records`. */
  readonly records?: string;
};

/**
 * A web-manual lane (manual-start.ts): sandboxed, with no opening keywords, prompt or session, its Done line empty (the
 * owner completes its task), never linked to its task by the launch. Recorded on the lane with `manualRequest`. It has
 * either a task or the `workspace` its owner works in without one, whose machine placement reads from `home`.
 */
export type ManualLaunch = LaunchCommon & {
  readonly kind: "manual";
  readonly task?: number;
  readonly workspace?: number;
  readonly home?: WorkspaceHome;
  /** The workspace's repository, which the lane's worktree is made of; its Done line is empty. */
  readonly repo?: string;
  readonly brief: string;
  /** The ManualLaneStage request id. */
  readonly manualRequest: string;
};

/** A registered lane started again from its own record (recovery): its stored brief snapshot, task and profile as recorded. */
export type Relaunch = LaunchCommon & {
  readonly kind: "relaunch";
  readonly brief: string;
  readonly task?: number;
  readonly parentTask?: number;
  readonly review?: true;
  readonly webManual?: true;
  readonly manualRequest?: string;
};

export type LaunchInput = TaskLaunch | InternalLaunch | ManualLaunch | Relaunch;

/** Where a task lane's brief snapshot lives; review and merge lanes write theirs beside it. */
export const laneBriefPath = (stateDir: string, key: string): string => join(stateDir, "briefs", `${key}.md`);

/** The brief file a launch records on its lane. */
export const launchBrief = (stateDir: string, input: LaunchInput): string =>
  input.kind === "task" ? laneBriefPath(stateDir, input.key) : input.brief;

/** The Toodo task the lane works on (recorded as `task`); internal lanes have none. */
export const launchTask = (input: LaunchInput): number | undefined => input.kind === "internal" ? undefined : input.task;

/** The task an internal lane serves (recorded as `parentTask`). */
const launchParentTask = (input: LaunchInput): number | undefined =>
  input.kind === "internal" || input.kind === "relaunch" ? input.parentTask : undefined;

/** Whether the launch runs the review profile: the one place `internal: "review"` becomes the lane's `review: true`. */
export const launchReview = (input: LaunchInput): boolean =>
  input.kind === "internal" ? input.internal === "review" : input.kind === "relaunch" && input.review === true;

/** Whether the launch is a web-manual lane, fresh or relaunched. */
const launchWebManual = (input: LaunchInput): boolean => input.kind === "manual" || (input.kind === "relaunch" && input.webManual === true);

/**
 * The omo session a `dori launch --continue-from <closed key>` starts from, and the line that says so: the closed
 * lane's recorded `omoSession`, which the new lane's runner forks into the new lane's directory. That session file
 * lives on the machine the closed lane ran on, so `input` (already placed) must go to that lane's runner, and that
 * runner must have announced LANE_SESSION_FORK_FEATURE: an older one passes `--session` in another cwd and leaves the
 * lane on omo's confirm prompt. Refused with a LAUNCH_CONTINUE_* LaunchError.
 */
export const continuedSession = async (
  deps: Pick<FlowDeps, "registry" | "ops">, input: LaunchInput, from: string,
): Promise<{ readonly session: string; readonly line: string }> => {
  const closed = await deps.registry.read(from);
  if (!closed) throw new LaunchError(`LAUNCH_CONTINUE_UNKNOWN ${input.key}: --continue-from ${from} names no registered lane`);
  if (!closed.closedAt) throw new LaunchError(`LAUNCH_CONTINUE_OPEN ${input.key}: lane ${from} is not closed; continue its work in that lane, or close it first`);
  if (closed.webManual) throw new LaunchError(`LAUNCH_CONTINUE_MANUAL ${input.key}: lane ${from} was a web-manual lane; its session belongs to its owner`);
  if (!closed.omoSession) throw new LaunchError(`LAUNCH_CONTINUE_NO_SESSION ${input.key}: lane ${from} recorded no omo session; launch without --continue-from`);
  if (launchWebManual(input)) throw new LaunchError(`LAUNCH_CONTINUE_MANUAL ${input.key}: a web-manual lane never continues a saved session`);
  const runner = closed.runner ?? machineRunner(closed.machine);
  const placed = machineRunner(input.machine);
  if (runner !== placed) {
    throw new LaunchError(`LAUNCH_CONTINUE_MACHINE ${input.key}: lane ${from} ran on runner ${runner} and its session file stays there, but this launch is placed on ${placed}; launch with --machine ${runner}, or without --continue-from`);
  }
  if (!(await deps.ops.sessionForkSupported(input.machine))) {
    throw new LaunchError(`LAUNCH_CONTINUE_RUNNER_OUTDATED ${input.key}: runner ${placed} is not connected or does not announce lane-session-fork-v1 (dori update on that machine); launch without --continue-from`);
  }
  return { session: closed.omoSession, line: `LAUNCH_CONTINUES ${input.key} continues lane ${from}'s omo session ${closed.omoSession}` };
};

/** A `--task` value: a positive integer in decimal, else undefined. Toodo itself is not asked whether the task exists. */
export const parseLaneTask = (value: string): number | undefined => {
  if (!/^[1-9]\d*$/.test(value.trim())) return undefined;
  const id = Number(value.trim());
  return Number.isSafeInteger(id) ? id : undefined;
};

/** A lane launched with --share-thread: the keys of the other open lanes on its thread at launch time. */
export type SharedThreadLane = Lane & { readonly threadSharedWith?: readonly string[] };

export class LaunchError extends Error {}

type SandboxRefusalCode = "SANDBOX_MISSING" | "SANDBOX_BROKEN" | "SANDBOX_UNAVAILABLE";

/** A launch refused before anything started, so nothing of it is left to find. */
export class StartRefusal extends LaunchError {}

/** A launch refused because its lane would run without a working sandbox; the message starts `<code> <key>: `. */
export class SandboxRefusal extends StartRefusal {
  constructor(readonly code: SandboxRefusalCode, key: string, detail: string) { super(`${code} ${key}: ${detail}`); }
}

/** A launch its runner refused because its runner-config `agents` lack the profile; `fix` says what to add where. */
export class ProfileRefusal extends StartRefusal {
  constructor(key: string, readonly profile: string, detail: string, readonly fix: string) { super(`AGENT_PROFILE_MISSING ${key}: ${detail}; ${fix}`); }
}

export const validateLaunch = async (deps: FlowDeps, input: LaunchInput): Promise<void> => {
  if (!LANE_KEY.test(input.key)) throw new LaunchError(`key must match ${LANE_KEY}`);
  if (input.kind === "relaunch") throw new LaunchError(`lane ${input.key} is not registered: a relaunch restarts a registered lane; start a new one with dori launch ${input.key} --task <id>`);
  const owned = input.kind === "task" ? input.task : input.kind === "manual" ? input.task ?? input.workspace ?? 0 : undefined;
  if (owned !== undefined && !(Number.isSafeInteger(owned) && owned > 0)) throw new LaunchError(`--task must be a positive integer (a Toodo task id), got ${owned}`);
  if (input.kind === "internal" && !input.brief) throw new LaunchError(`internal lane ${input.key} needs the brief file its generator wrote`);
  if (await deps.registry.read(input.key)) throw new LaunchError(`lane ${input.key} is already registered`);
  const model = input.model?.trim();
  const modelRefused = model ? laneModelRefusal(model) : undefined;
  if (modelRefused) {
    const [code, reason] = modelRefused;
    const next = code === "LAUNCH_MODEL_PROVIDER"
      ? "use opengateway only for opengateway/deepseek/... models; launch GPT with chatgpt-subscription/<model> and Claude with anthropic-subscription/<model>"
      : "launch again with --model <provider>/<model>, such as anthropic-subscription/claude-opus-5-5";
    throw new LaunchError(`${code} ${input.key}: model ${model} ${reason}; ${next}`);
  }
  if (input.kind === "manual") {
    if (!input.manualRequest) throw new LaunchError(`web-manual lane ${input.key} needs its task or workspace and its manual request id`);
    if (input.session !== undefined || input.done.trim()) throw new LaunchError(`web-manual lane ${input.key} takes no session, review profile or Done line`);
  }
  // A web-manual lane has no Done line: its owner completes the task (done-flow.ts closeSequence).
  const errors = input.kind === "manual" ? [] : doneSyntaxErrors(input.done);
  if (errors.length) throw new LaunchError(`Done line is not checkable: ${errors.join("; ")}`);
  if (input.mode === "mass-ulw") {
    // omo binds mass-ulw only when the message starts with /mass-ulw and has no "?" after it.
    const keywords: unknown = deps.tunables.massLaunchKeywords;
    if (typeof keywords !== "string" || !keywords.startsWith("/mass-ulw") || keywords.includes("?") || launchBrief(deps.config.stateDir, input).includes("?")) throw new LaunchError("massLaunchKeywords must start with /mass-ulw and the prompt (keywords and brief path) must contain no '?'");
  }
  const refused = localCwdRefusal(deps, input);
  if (refused) throw new LaunchError(refused);
  const sharing = await threadSharers(deps, input);
  if (sharing.length && !input.shareThread) throw new LaunchError(`thread ${input.thread} already has open lane ${sharing.join(", ")}; one thread per lane, or pass --share-thread`);
};

/**
 * Why this host's runner would refuse a local launch's --cwd (policy.ts laneCwdRefusal, its final judgment of the
 * start), so the launch fails before the round trip; else undefined. Inside the Toodo root a lane works only in a
 * worktree or, started without --cwd, in its own runner directory. Lexical here: the runner judges the cwd with
 * symlinks resolved. A remote lane's directory is on its own machine, judged by that runner.
 */
const localCwdRefusal = (deps: FlowDeps, input: LaunchInput): string | undefined => {
  if (!input.cwd || input.machine) return undefined;
  const root = laneRoot(deps.home ?? homedir());
  const refused = laneCwdRefusal(root, resolve(input.cwd), input.key);
  if (!refused) return undefined;
  const where = refused.rule === "cwd-root-ancestor" ? "holds" : "is inside";
  return `--cwd ${input.cwd} ${where} the Toodo root ${root.root.root} (${refused.rule}); start a local lane in a worktree under ${root.root.worktree}, or without --cwd in its own runner directory`;
};

/** Open lanes on the input's thread. */
const threadSharers = async (deps: FlowDeps, input: LaunchInput): Promise<string[]> =>
  !input.thread || input.thread === "none" ? [] : (await deps.registry.open()).filter((l) => l.key !== input.key && l.thread === input.thread).map((l) => l.key);

/**
 * The lead's `--thread` for a launch or adoption: refused when it names a Toodo thread the owner closed, or the thread
 * of a done task, other than the lane's own task thread (thread-guard.ts threadRefusal).
 */
export const validateThreadBinding = async (
  deps: Pick<FlowDeps, "tunables">, input: { readonly key: string; readonly thread?: string; readonly task?: number },
  chat: Pick<ToodoChat, "threads" | "taskLinks"> = toodoChat(deps.tunables.toodoWriter),
): Promise<void> => {
  if (!input.thread || !isToodoRef(input.thread)) return;
  const refused = await threadRefusal(chat, parseToodoRef(input.thread), { answering: false, ...(input.task !== undefined ? { ownTask: input.task } : {}) });
  if (refused) throw new LaunchError(`LAUNCH_THREAD_CLOSED ${input.key}: ${refused}; or drop --thread, which keeps the lane on its own task's thread`);
};

/** owner/repo from a git remote URL (https, ssh or scp form), lowercased. */
export const remoteRepo = (url: string): string | undefined =>
  githubRepoFromRemote(url);

/** The git toplevel and origin URL of `dir` on the lane's host, read by its runner (`q.lane.inspect`); none outside git. */
const gitOf = async (deps: FlowDeps, key: string, dir: string): Promise<{ readonly top?: string; readonly origin?: string }> => {
  const git = (await deps.ops.inspect({ key, cwd: dir }, { git: true, cwd: dir })).git;
  return { ...(git?.toplevel ? { top: git.toplevel } : {}), ...(git?.origin ? { origin: git.origin } : {}) };
};

/**
 * A local lane's directory: refused when it is the git checkout (worktree) another open local lane works in, and when
 * its origin remote names none of the Done line's repos (unless allowRepoMismatch). A directory outside git is not
 * checked. Remote lanes are not checked: their directory is not on this host. The git facts come from the local runner.
 */
const validatePlacement = async (deps: FlowDeps, input: LaunchInput, cwd: string): Promise<void> => {
  if (input.machine) return;
  const { top, origin } = await gitOf(deps, input.key, cwd);
  if (!top) return;
  for (const other of await deps.registry.open()) {
    // A lane without a cwd works in its own runner directory, never another lane's checkout.
    if (other.key === input.key || other.machine || !other.cwd) continue;
    const dir = other.cwd;
    if (dir === cwd || (await gitOf(deps, other.key, dir)).top === top) throw new LaunchError(`${cwd} is the checkout open lane ${other.key} works in (${top}); give this lane its own worktree with --cwd`);
  }
  const want = doneRepos(input.done);
  if (!want.length || input.allowRepoMismatch) return;
  const have = origin ? remoteRepo(origin) : undefined;
  if (have && !want.includes(have)) throw new LaunchError(`${cwd} is a checkout of ${have}, but the Done line names ${want.join(", ")}; launch from that repo's worktree or pass --allow-repo-mismatch`);
};

/**
 * A lane's brief with the footer, its lane files and its policy. `rendered` is a task lane's brief (taskLaunch, in memory)
 * with the policy from its task's refs: its text is never parsed for policy. Otherwise the brief is read from
 * `lane.brief`: a relaunch (`existing`) keeps the policy its launch recorded, and an internal lane has no policy.
 */
export const prepareLeadLaneBrief = async (deps: FlowDeps, lane: Lane, runId?: string, existing = false, rendered?: { readonly text: string; readonly policy: LanePolicy }): Promise<{
  readonly briefText: string; readonly files: LaneBriefFiles; readonly notes: readonly string[];
  readonly autoClose?: Lane["autoClose"]; readonly ghIssue?: string; readonly sources: readonly string[];
  /** A conversation lane whose runner announces the feature now: its footer points at the skill that runner writes. */
  readonly skillOnRunner: boolean;
}> => {
  let body: string;
  if (rendered) body = rendered.text;
  else {
    const file = Bun.file(lane.brief);
    if (!(await file.exists())) throw new LaunchError(`brief not found: ${lane.brief}`);
    // Read only enough to recognize a footer after the largest permitted user body.
    const raw = await file.slice(0, 65536 + Buffer.byteLength(FILE_FOOTER_HEADING) + 2).text();
    const scannedBody = briefBody(raw);
    // The separator written before our footer is generated, rather than part of the raw user brief.
    body = raw === scannedBody ? scannedBody : scannedBody.replace(/\n$/, "");
  }
  if (Buffer.byteLength(body) > 65536) throw new LaunchError(`LANE_FILES_LIMIT ${lane.key}: briefBytes is ${Buffer.byteLength(body)}, above 65536; reduce the attachment tree or brief and launch again`);
  // An existing lane keeps the policy its launch recorded: the brief lives where the lane itself can rewrite it.
  const requiredReport = rendered ? rendered.policy.requiredReport : existing ? lane.fileRun?.requiredReport ?? false : false;
  const autoClose = rendered ? rendered.policy.autoClose : existing ? lane.autoClose : undefined;
  const ghIssue = rendered ? rendered.policy.ghIssue : existing ? lane.ghIssue : undefined;
  const forFooter = { ...lane, autoClose, fileRun: { id: runId ?? deps.newFileRunId?.() ?? randomUUID(), requiredReport } };
  const worktreeRoot = (deps.runnerWorktreeRoot ?? ((label) => runnerWorktreeRoot(deps.config.stateDir, label)))(machineRunner(lane.machine))
    || (lane.machine ? undefined : deps.config.worktreeRoot || undefined);
  const browser = {
    here: (deps.runnerBrowser ?? ((label) => runnerBrowser(deps.config.stateDir, label)))(machineRunner(lane.machine)),
    machines: (deps.browserMachines ?? (() => browserMachines(deps.config.stateDir)))(),
  };
  // A conversation lane on a runner without the feature (a relaunch onto an older runner) keeps its mode and gets the skill inline.
  const skillOnRunner = lane.conversation === "c" && await deps.ops.laneAnswerSupported(lane.machine);
  // A failed read leaves a repo out: the owner's rules then stand as configured.
  const repoFacts = (await Promise.all(doneRepos(lane.done).map((repo) => readRepoFacts(repo, deps.config.ciMergeBase, deps.github).catch(() => undefined)))).filter((f): f is RepoFacts => f !== undefined);
  const briefText = `${body.replace(/\s*$/, "")}\n${footer(forFooter, deps.config.ownerLanguage, deps.config.laneRules, worktreeRoot, repoFacts, browser, skillOnRunner)}`;
  const prepare = (allowed?: readonly string[]) => {
    const { files, notes, sources, skipped } = prepareLaneBrief({
      key: lane.key, stateDir: deps.config.stateDir, briefText, rawBriefText: body, requiredReport, runId: forFooter.fileRun.id, ...(allowed ? { allowed } : {}),
    });
    if (skipped.length === 0) return { briefText, files, notes, sources };
    // The lane learns which references stayed literal; the footer sits after every reference range, so none moves.
    const told = `${briefText.replace(/\s*$/, "")}\n- Not attached at launch because they exceed the lane file caps, so they stay literal: ${skipped.map((p) => JSON.stringify(p)).join(", ")}. Ask the lead to attach the parts you need (\`dori attach\`) instead of working without them.\n`;
    checkLaneFilesBody(lane.key, { briefText: told, files });
    return { briefText: told, files, notes, sources };
  };
  try {
    if (!existing) return { ...prepare(), autoClose, ghIssue, skillOnRunner };
    const pinned = readLaneAttachmentPin(deps.config.stateDir, lane.key);
    try {
      return { ...prepare(pinned), autoClose, ghIssue, skillOnRunner };
    } catch (e) {
      // Attachments that no longer pass the safety checks must not keep a running lane from coming back.
      if (!(e instanceof LaneFileError) || pinned.length === 0) throw e;
      const bare = prepare([]);
      return { ...bare, notes: [`LANE_FILES_SKIPPED ${lane.key}: relaunched without attachments (${e.message})`, ...bare.notes], autoClose, ghIssue, skillOnRunner };
    }
  } catch (e) {
    if (e instanceof LaneFileError) throw new LaunchError(e.message);
    throw e;
  }
};

/**
 * `dori attach`: adds lead files to a running lane's briefs/<key>.files through its runner and returns one
 * `LANE_FILES_ATTACHED` line per named path, with the path the lane reads it at. A relaunch rebuilds that directory from
 * the brief, so added files last until the lane is recovered.
 */
export const attachLaneFiles = async (deps: FlowDeps, lane: Lane, paths: readonly string[]): Promise<string[]> => {
  if (!lane.fileRun) throw new LaunchError(`LANE_ATTACH_UNMANAGED ${lane.key}: this lane was not launched with lane files (adopted or launched by an older dori); relaunch it to attach files`);
  let prepared: ReturnType<typeof prepareLaneAttachment>;
  try { prepared = prepareLaneAttachment({ key: lane.key, stateDir: deps.config.stateDir, paths }); }
  catch (e) { if (e instanceof LaneFileError) throw new LaunchError(e.message); throw e; }
  const { dir } = await deps.ops.attach(lane, prepared.tree);
  // The runner's own separator: a Windows runner answers a backslash path.
  const sep = /^[A-Za-z]:\\/.test(dir) ? "\\" : "/";
  return prepared.targets.map((t) => `LANE_FILES_ATTACHED ${lane.key}: ${JSON.stringify(t.source)} -> ${JSON.stringify([dir, ...t.target.split("/")].join(sep))}`);
};

export const recoveryFields = (lane: Partial<RecoveryLane>): Partial<RecoveryLane> => ({
  pendingFileRun: lane.pendingFileRun, recoveryPending: lane.recoveryPending, recoveryAfter: lane.recoveryAfter,
  recoveryPreviousPane: lane.recoveryPreviousPane, recoveryExhausted: lane.recoveryExhausted, fileProposal: lane.fileProposal,
});
export const restoreFileProposal = async (deps: FlowDeps, key: string, runId: string, prior: Lane): Promise<void> => {
  await deps.registry.update(key, (current) => current?.pendingFileRun?.id === runId ? { ...current, ...recoveryFields(prior) } : undefined);
};

/**
 * The one urgent notice of a recovery attempt whose new start of the lane failed. The recovery and the hub, which reads
 * the runner's answer from its journal, may both see it, so its id is the attempt's: the journal takes it once.
 */
export const startAgainFailedNotice = (lane: Lane, detail: string): { readonly id: string; readonly line: string } => ({
  id: `recovery-start:${JSON.stringify([lane.key, lane.openedAt, lane.lastRecoveryAt])}`,
  line: `LANE_RECOVERY_ERROR ${lane.key} start-failed: ${detail.replace(/\s+/g, " ").trim()}; the lane has no agent, and the supervisor tries again until LANE_RECOVERY_EXHAUSTED`,
});

/**
 * A `--grant` launch its runner refused for the grant: a name its table lacks or a path it may not name (`grant-unknown`,
 * `grant-path`, `grant-unsandboxed`), or a runner too old to know grants at all (`unknown-field ...grants`).
 */
const grantRefusal = (input: LaunchInput, error: unknown): string | undefined => {
  if (!input.grants?.length) return undefined;
  const text = error instanceof Error ? error.message : String(error);
  const where = input.machine ? `machine ${input.machine}` : "this host's runner";
  // The start's only field an older runner lacks is grants: its refusal names the rule, not the field.
  if (/RUNNER_CMD_REJECTED unknown-field/.test(text)) {
    return `LAUNCH_GRANT_UNSUPPORTED ${input.key}: ${where} predates --grant (${text.replace(/\s+/g, " ").trim()}); run dori runner update there, or launch without --grant`;
  }
  const rule = /RUNNER_CMD_REJECTED (grant-[a-z]+)[^\r\n]*/.exec(text);
  return rule ? `LAUNCH_GRANT_REFUSED ${input.key}: ${where} refused --grant ${input.grants.join(",")} (${rule[0]}); the owner edits its runner-config.json grants table` : undefined;
};

/**
 * Where a lane's directory lives: a remote path is kept apart from the local cwd that signals and git checks use. A lane
 * without --cwd has none until its runner reports the directory it made (launchLane).
 */
const laneDirs = (machine: string | undefined, dir: string | undefined): Pick<Lane, "cwd" | "cwdOrigin" | "remoteCwd"> =>
  !dir ? {} : machine ? { remoteCwd: dir } : { cwd: dir, cwdOrigin: "explicit" };

/** The lane fields a launch and an adoption both record; a relaunch (`existing`) keeps its other fields and its recorded times. */
const baseDraft = (deps: FlowDeps, input: LaunchInput, dir: string | undefined, existing?: Lane): Lane => ({
  ...(existing ?? {}), key: input.key, title: input.title, thread: input.thread ?? "none", ...(input.machine ? { machine: input.machine } : {}),
  runner: machineRunner(input.machine), runnerAdoptedAt: existing?.runnerAdoptedAt ?? deps.clock.now(),
  ...(input.kind === "task" && input.resultBrief ? { resultBrief: input.resultBrief } : {}),
  brief: launchBrief(deps.config.stateDir, input), done: input.done, ...laneDirs(input.machine, dir), openedAt: existing?.openedAt ?? iso(deps.clock),
});

/** The hint for a pane id this host's runner does not hold: lanes without --machine are local lanes. */
const REMOTE_PANE_HINT = "a pane on another machine needs --machine LABEL";

/** A runner failure that leaves nothing started (refused, failed, or a runner that was never reached): the reservation can go. */
const nothingStarted = (e: unknown): boolean =>
  e instanceof LaneOpsError && (e.code === "LANE_OP_FAILED" || e.code === "RUNNER_OUTDATED" || (e.code === "RUNNER_UNAVAILABLE" && e.detail.startsWith("disconnected")));

/**
 * Registers an existing pane as a lane: the lane's runner takes the pane over (`lane.adopt`, which checks the pane is on
 * its host and issues the lane token). Without --machine the lane is local, so the local runner must see the pane.
 * The lane records its task and the task's policy; its brief snapshot is written once the lane is registered, and the
 * caller starts the task (startLaneTask).
 */
export const adoptLane = async (deps: FlowDeps, input: TaskLaunch & { readonly pane: string }): Promise<Lane> => {
  const draft: Lane = {
    ...baseDraft(deps, input, input.cwd), pane: input.pane, task: input.task,
    ...(input.policy.autoClose ? { autoClose: input.policy.autoClose } : {}), ...(input.policy.ghIssue ? { ghIssue: input.policy.ghIssue } : {}),
  };
  const token = randomUUID();
  const reserved = await reserveLane(deps, input, draft, token);
  let adopted;
  try {
    adopted = await deps.ops.adopt({
      key: input.key, pane: input.pane, mode: input.mode ?? "ulw", model: laneModel(deps.config, input.model),
      ...(input.machine ? { machine: input.machine } : {}), ...(input.cwd ? { cwd: input.cwd } : {}),
    });
  } catch (error) {
    if (nothingStarted(error)) {
      await deps.registry.releaseReservation(input.key, token);
      const detail = error instanceof Error ? error.message : String(error);
      throw new LaunchError(`pane ${input.pane} cannot be adopted on ${input.machine ?? "this host"} (${detail})${input.machine ? "" : `; ${REMOTE_PANE_HINT}`}`);
    }
    throw error;
  }
  const lane: SharedThreadLane = { ...reserved, pane: adopted.pane, ...(adopted.tab ? { tab: adopted.tab } : {}) };
  await deps.registry.update(input.key, (current) => {
    if (current?.launchReservation !== token) throw new LaunchError(`lane ${input.key} lost its launch reservation`);
    return { ...current, ...lane, status: current.status === "paused" ? lane.status : current.status, launchReservation: undefined };
  });
  writeFileAtomic(lane.brief, input.briefText, 0o600);
  return lane;
};

/** Serialize admissions across keys: thread and checkout checks and the key reservation are one transaction. */
const reserveLane = async (deps: FlowDeps, input: LaunchInput, lane: Lane, token?: string): Promise<SharedThreadLane> => {
  const release = await acquireStateLock(join(deps.registry.dir, "launch.lock.sqlite"));
  try {
    await validateLaunch(deps, input);
    // A lane without --cwd gets a fresh directory from its runner: no other lane's checkout, no repo to match.
    if (input.cwd !== undefined) await validatePlacement(deps, input, input.cwd);
    const shared = await threadSharers(deps, input);
    const draft: SharedThreadLane = { ...lane, ...(shared.length ? { threadSharedWith: shared } : {}) };
    await deps.registry.update(input.key, (current) => {
      if (current) throw new LaunchError(`lane ${input.key} is already registered`);
      // A crash leaves a visible paused reservation, not an apparently working lane that recovery might spawn.
      return token ? { ...draft, status: "paused", launchReservation: token } : draft;
    });
    return draft;
  } finally { release(); }
};

/** The STARTUP_OK / STARTUP_ERROR / STARTUP_UNCONFIRMED line of a runner's startup verdict for `pane`. */
export const startupLine = (key: string, pane: string, startup: StartupVerdict): string =>
  startup.verdict === "ok" ? `STARTUP_OK ${key} ${pane}` : `STARTUP_${startup.verdict === "error" ? "ERROR" : "UNCONFIRMED"} ${key} ${pane}: ${startup.detail}`;

type PreparedBrief = Awaited<ReturnType<typeof prepareLeadLaneBrief>>;

/** How far a launch got, for its cleanup: whether the runner may have started the agent, and whether a relaunch's file proposal was written. */
type LaunchProgress = { started: boolean; proposalPersisted: boolean };

/** A relaunch records its pending file run and recovery proposal before the start, refusing a lane that changed meanwhile. */
const persistRecoveryProposal = async (deps: FlowDeps, input: LaunchInput, existing: Lane, draft: Lane, prepared: PreparedBrief, cmdId: string, progress: LaunchProgress): Promise<void> => {
  await deps.registry.update(input.key, (current) => {
    if (!current || current.closedAt || (current.runner !== undefined && current.runner !== draft.runner)
      || current.fileRun?.id !== existing.fileRun?.id || current.pendingFileRun?.id !== existing.pendingFileRun?.id)
      throw new LaunchError(`lane ${input.key} changed during launch preparation`);
    progress.proposalPersisted = true;
    return { ...current, runner: draft.runner, pendingFileRun: prepared.files.run, recoveryPending: true,
      fileProposal: { cmdId, runId: prepared.files.run.id, prior: recoveryFields(current) },
      recoveryAfter: runnerJournalHead(deps.config.stateDir), recoveryPreviousPane: current.pane };
  });
};

/**
 * Confirms this launch's reservation once the runner's lane.started has given it a pane (lanes-hub.ts onStarted) and
 * returns that pane: the lane works under the draft's status. A paneless reservation is marked launchUnconfirmed when
 * `unconfirmed` (a late lane.started then confirms it), else left alone; one no longer this launch's is untouched.
 */
const confirmStarted = async (deps: FlowDeps, key: string, token: string, draft: Lane, unconfirmed: boolean): Promise<string | undefined> => {
  let pane: string | undefined;
  await deps.registry.update(key, (current) => {
    if (!current || current.launchReservation !== token) return undefined;
    if (current.pane) {
      pane = current.pane;
      return { ...current, status: current.status === "paused" ? draft.status : current.status, launchReservation: undefined, launchUnconfirmed: undefined };
    }
    return unconfirmed ? { ...current, launchUnconfirmed: true } : undefined;
  });
  return pane;
};

/**
 * Maps a failed runner start to the error the launch throws; an ambiguous failure keeps the reservation, marked
 * unconfirmed. A failure whose lane.started already landed (a runner restarted mid-start may answer failed for a lane
 * it did start) keeps the lane too: its pane is the proof, so the reservation is confirmed rather than released.
 */
const startFailure = async (deps: FlowDeps, input: LaunchInput, error: unknown, token: string | undefined, draft: Lane, progress: LaunchProgress): Promise<never> => {
  const leaf = /(?:LANE_FILES_|LANE_REPORT_)[A-Z_]+ [^\r\n]*/.exec(error instanceof Error ? error.message : String(error))?.[0];
  if (leaf) throw new LaunchError(leaf);
  const grantHint = grantRefusal(input, error);
  if (grantHint) throw new LaunchError(grantHint);
  // A profile or sandbox refusal started nothing, whatever error shape carried it.
  const refusal = runnerProfileRefusal(draft, error) ?? runnerSandboxRefusal(input.key, input.machine, error);
  if (refusal) throw refusal;
  const message = error instanceof Error ? error.message : String(error);
  if (nothingStarted(error)) {
    const pane = token ? await confirmStarted(deps, input.key, token, draft, false) : undefined;
    if (!pane) throw new LaunchError(`${input.key}: ${message}`);
    progress.started = true;
    throw new LaunchError(`${input.key}: the runner reported a failure (${message}) but its lane.started already recorded pane ${pane}; the lane is kept and working`);
  }
  progress.started = true; // a timeout or an ambiguous answer: the runner may have started the agent, so the reservation stays visible
  // Marked unconfirmed, the runner's late lane.started confirms the reservation (lanes-hub.ts); one already in
  // confirms it now.
  if (token) await confirmStarted(deps, input.key, token, draft, true);
  throw new LaunchError(`${input.key}: the start may have happened (${error instanceof Error ? error.message : String(error)}); the lane stays reserved and paused: check dori status, or cancel it with dori close ${input.key} --cancelled --reason TEXT`);
};

/** Records the started lane in the registry and returns it as the registry now holds it. */
const commitLaunched = async (deps: FlowDeps, lane: Lane, existing: Lane | undefined, token: string | undefined, prepared: PreparedBrief): Promise<Lane> => {
  // A relaunch writes only what this launch changed, so a pause or objection that landed meanwhile survives.
  const launched = (current: Lane): Lane => existing
    ? { ...current, ...Object.fromEntries(Object.entries(lane).filter(([k, v]) => (existing as Record<string, unknown>)[k] !== v)), key: lane.key } as Lane
    : { ...current, ...lane, status: current.status === "paused" ? lane.status : current.status, launchReservation: undefined };
  await deps.registry.update(lane.key, (current) => {
    if (existing && current?.pendingFileRun?.id !== prepared.files.run.id && current?.fileRun?.id !== prepared.files.run.id) return undefined;
    // The run's lane.started landed first and confirmed it: only a model the runner reported in place of the stored one is left.
    if (existing && current?.fileRun?.id === prepared.files.run.id && !current.pendingFileRun) {
      return current.closedAt || lane.model === existing.model || current.model === lane.model ? undefined : { ...current, model: lane.model };
    }
    if (token && current?.launchReservation !== token) throw new LaunchError(`lane ${lane.key} lost its launch reservation`);
    const next = current ? launched(current) : lane;
    return { ...next, pendingFileRun: undefined, fileProposal: undefined, recoveryPending: undefined, recoveryAfter: undefined, recoveryPreviousPane: undefined };
  });
  return await deps.registry.read(lane.key) ?? lane;
};

/**
 * The conversation mode of a fresh lane (lane-conversation.ts): asked of the Toodo server and the lane's runner only for a
 * key config `laneConversation` names. A failed probe leaves the lane legacy.
 */
const firstConversation = async (deps: FlowDeps, input: LaunchInput): Promise<Lane["conversation"]> => {
  if (!laneKeyMatches(deps.config.laneConversation, input.key)) return undefined;
  const probe = deps.toodoCapabilities ?? (() => new ToodoMcp(deps.tunables.toodoWriter).capabilities());
  const capabilities = await probe().catch(() => undefined);
  return laneConversationMode(deps.config, input.key, capabilities, await deps.ops.laneAnswerSupported(input.machine));
};

/**
 * Starts a lane through its runner (`lane.start`): the lane is reserved (paused, with a token), its brief gets the
 * footer, and the runner opens the pane (a new tab, or the checked target pane), runs the agent from its own profile
 * (`sandboxed` for a sandboxed lane), and confirms the startup. The returned pane is recorded on the lane.
 * `existing` relaunches a registered lane (recovery) without a reservation, keeping its recorded sandbox choice.
 * A lane that cannot be sandboxed is refused with a SandboxRefusal (sandboxChoice, checkLocalSandbox, runnerSandboxRefusal).
 */
export const launchLane = async (deps: FlowDeps, input: LaunchInput, existing?: Lane): Promise<{ readonly lane: Lane; readonly startup: string; readonly notes: readonly string[] }> => {
  const model = laneModel(deps.config, input.model);
  const mode = input.mode ?? "ulw";
  if (!existing) await validateLaunch(deps, input);
  const os = input.machine ? (deps.runnerOs ?? ((label) => runnerOs(deps.config.stateDir, label)))(machineRunner(input.machine)) : undefined;
  const choice = sandboxChoice(deps.config, input, deps.which ?? Bun.which, existing, os);
  const sandbox = choice.on;
  // A web-manual lane runs only inside the lane sandbox: an unsandboxed profile is refused, never run.
  const webManual = launchWebManual(input);
  if (webManual && !sandbox) throw new LaunchError(`LAUNCH_MANUAL_UNSANDBOXED ${input.key}: a web-manual lane runs only sandboxed (${choice.skipped ?? "no sandbox"})`);
  if (webManual && input.session !== undefined) throw new LaunchError(`LAUNCH_MANUAL_SESSION ${input.key}: a web-manual lane never resumes a saved session`);
  // Checked again before the reservation: a new lane's session is a closed lane's (continuedSession), and a runner
  // that lost lane-session-fork-v1 since would put it on omo's confirm prompt in the new lane's directory.
  if (input.kind !== "relaunch" && input.session !== undefined && !(await deps.ops.sessionForkSupported(input.machine))) {
    throw new LaunchError(`LAUNCH_CONTINUE_RUNNER_OUTDATED ${input.key}: runner ${machineRunner(input.machine)} is not connected or does not announce lane-session-fork-v1; launch without --continue-from`);
  }
  if (input.grants?.length && !sandbox) throw new LaunchError(`LAUNCH_GRANT_REFUSED ${input.key}: --grant needs a sandboxed lane (${choice.skipped ?? "no sandbox"})`);
  // Decided once, at the lane's first launch; a relaunch keeps what its lane records, whatever its runner can do now.
  const conversation = existing ? existing.conversation : webManual ? undefined : await firstConversation(deps, input);
  // All attachment reads and declaration validation precede reservations and brief writes.
  const briefLane: Lane = {
    ...(existing ?? {}), key: input.key, title: input.title, thread: input.thread ?? "none",
    brief: launchBrief(deps.config.stateDir, input), done: input.done, openedAt: existing?.openedAt ?? iso(deps.clock), ...(input.machine ? { machine: input.machine } : {}),
    ...(sandbox ? { sandbox: true as const } : {}), ...(input.grants?.length ? { grants: input.grants } : {}),
    ...(conversation ? { conversation } : {}), mode, ...(webManual ? { webManual: true as const } : {}),
  };
  const rendered = input.kind === "task" ? { text: input.briefText, policy: input.policy } : undefined;
  let prepared = await prepareLeadLaneBrief(deps, briefLane, undefined, Boolean(existing), rendered);
  if (sandbox && !input.machine) await checkLocalSandbox(deps, input.key);
  const notes = [...prepared.notes, ...(choice.skipped ? [`SANDBOX_SKIPPED ${input.key}: ${choice.skipped}`] : [])];
  // Without --cwd the start names none, local or remote: the lane's runner starts it in its own directory
  // (<runner dir>/lanes/<key>) and reports that directory back in the result. The lead's own directory is never a lane's.
  const dir = input.cwd;
  const task = launchTask(input), parentTask = launchParentTask(input);
  let draft: SharedThreadLane = {
    ...baseDraft(deps, input, dir, existing), autoClose: prepared.autoClose, ghIssue: prepared.ghIssue,
    ...(task !== undefined ? { task } : {}), ...(parentTask !== undefined ? { parentTask } : {}),
    ...(launchReview(input) ? { review: true as const } : {}),
    ...(input.kind === "internal" && input.continues !== undefined ? { continues: input.continues } : {}),
    ...(input.kind === "internal" && input.records !== undefined ? { records: input.records } : {}),
    ...(input.kind === "manual" ? { webManual: true as const, manualRequest: input.manualRequest, ...(input.workspace !== undefined ? { workspace: input.workspace } : {}) } : {}),
    ...(!existing ? { fileRun: prepared.files.run } : {}),
    reportVia: "cli" as const, // every lane reports through its runner; an old-footer lane moves onto dori report when recovery relaunches it
    ...(sandbox ? { sandbox: true as const } : {}), ...(input.grants?.length ? { grants: input.grants } : {}), model, mode,
    ...(conversation ? { conversation } : {}),
  };
  const token = existing ? undefined : randomUUID();
  if (token) draft = await reserveLane(deps, input, draft, token);
  const progress: LaunchProgress = { started: false, proposalPersisted: false };
  const cmdId = `lane-start:${input.key}:${deps.clock.now()}`;
  try {
    // Checked again at dispatch: a runner that lost the feature since gets no field it does not know. A first launch is
    // then legacy for good; a relaunch stays a conversation lane with the skill inline. The file run stays the same.
    if (prepared.skillOnRunner && !(await deps.ops.laneAnswerSupported(input.machine))) {
      // Set, not omitted: the reservation already recorded the mode, and the commit spreads the draft over it.
      if (!existing) draft = { ...draft, conversation: undefined };
      prepared = await prepareLeadLaneBrief(deps, { ...briefLane, conversation: draft.conversation }, prepared.files.run.id, Boolean(existing), rendered);
    }
    const brief = prepared.briefText;
    if (existing) await persistRecoveryProposal(deps, input, existing, draft, prepared, cmdId, progress);
    // Only a fresh launch decides what recovery may ship again; it lives where no lane can write.
    if (!existing) writeLaneAttachmentPin(deps.config.stateDir, input.key, prepared.sources);
    // Written only now that the key is reserved (or the relaunch proposal recorded), so a refused launch never touches
    // an open lane's snapshot. The lead-side brief keeps the footer for reference; the runner writes its own copy on the
    // lane's host.
    writeFileAtomic(draft.brief, brief, 0o600);
    const start: StartInput = {
      key: input.key, cmdId, briefText: brief, files: prepared.files, done: input.done, thread: draft.thread, ...(dir !== undefined ? { cwd: dir } : {}), sandbox, mode, model,
      ...((launchReview(input) || existing?.review) ? { review: true as const } : {}),
      // A web-manual lane opens on no keywords: nothing is typed, the agent waits for its owner.
      keywords: webManual ? "" : draft.records !== undefined ? deps.tunables.recordKeywords : mode === "mass-ulw" ? deps.tunables.massLaunchKeywords : deps.tunables.launchKeywords,
      ...(webManual ? { webManual: true as const } : {}),
      ...(input.machine ? { machine: input.machine } : { heavySlots: deps.config.heavySlots, heavyMaxLoad: deps.config.heavyMaxLoad }),
      ...(input.session !== undefined ? { session: input.session } : {}),
      ...(input.grants?.length ? { grants: input.grants } : {}),
      ...(prepared.skillOnRunner ? { conversation: "c" as const } : {}),
    };
    let result;
    try {
      result = await deps.ops.start(start);
    } catch (error) {
      return await startFailure(deps, input, error, token, draft, progress);
    }
    progress.started = true;
    // A runner profile that pins its own model runs that one instead of `model`: recovery judges the lane against it.
    const lane: Lane = { ...draft, ...(result.model ? { model: result.model } : {}), ...(!dir && result.cwd ? (input.machine ? { remoteCwd: result.cwd } : { cwd: result.cwd, cwdOrigin: "runner" as const }) : {}), fileRun: prepared.files.run, pendingFileRun: undefined, pane: result.pane, ...(result.tab ? { tab: result.tab } : {}) };
    const committed = await commitLaunched(deps, lane, existing, token, prepared);
    // A fresh task lane starts its task; a relaunch keeps its link, an internal lane serves another lane's task, and a
    // web-manual lane is linked by the core once its idle start is confirmed (manual-start.ts), never here. A lane its
    // owner ended while it started has already stopped its task.
    const linked = existing || input.kind !== "task" || statusOf(committed) === "closed" ? undefined : await startLaneTask(deps, committed, input.task);
    return {
      lane: linked ? (await deps.registry.read(committed.key)) ?? committed : committed,
      notes: linked ? [...notes, linked] : notes, startup: startupLine(input.key, result.pane, result.startup),
    };
  } catch (error) {
    // A lane.started that lands after startFailure looked is kept by the release and confirmed here instead.
    if (token && !progress.started && await deps.registry.releaseReservation(input.key, token, { keepStarted: true })) {
      await confirmStarted(deps, input.key, token, draft, false);
    }
    if (existing && progress.proposalPersisted && !progress.started) await restoreFileProposal(deps, input.key, prepared.files.run.id, existing);
    throw error;
  }
};
