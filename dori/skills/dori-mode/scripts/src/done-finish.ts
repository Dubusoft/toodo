/** Finishing a closed lane (done-flow.ts): its close handoff, follow-up suggestions, merges, and task follow-up. */
import { existsSync } from "node:fs";

import { type Claim, claimVersion, type Lane, ownerWithdrew, statusOf } from "./registry.ts";
import { type Operation, settleOperation } from "./operations.ts";
import { tryStateLock } from "./state-lock.ts";
import { doneRepos } from "./signals.ts";
import { readBindings, readBranchBindings } from "./branch-cleanup.ts";
import { MERGE_VERIFY } from "./ci-follow.ts";
import { finishedOutcome, type LaneMerge, type LaneMergeRead, notCompletedLine, resultNotPostedId, resultNotPostedLine, taskCompleted, type TaskFinish } from "./task-finish.ts";
import { laneReportFile } from "./lane-files.ts";
import { readLane, withOperations } from "./flow-io.ts";
import { isLaneOutcomeLine, laneAttempt, markLaneToodo, settledDoneOutcome, toodoMarkOf } from "./autopilot.ts";
import { laneFollowUps } from "./lane-toodo.ts";
import { errLine } from "./line-text.ts";
import { postsInConversation } from "./conversation-posts.ts";
import type { FlowDeps, Emit } from "./done-flow.ts";
import type { EventMeta } from "./supervise-journal.ts";
import { machineClose } from "./done-claim.ts";
import { cwdWorktree, closeId, closePlan, pendingTaskFinish, closeLockPath, taskLane, receiptPath, autopilotOutcome, pushOutcomes, laneMeta } from "./done-close.ts";
import { viewPull } from "./done-watch.ts";
import { endContinuation } from "./continuation-end.ts";

/**
 * Shows the owner a verified claim whose PR does not merge soon (stalled-claim.ts); a conversation that did not take
 * the post is told to the lead once per claim. Shown on every pass that finds it so: showing it again adds nothing.
 */
export const showStalledClaim = async (deps: FlowDeps, push: Emit, lane: Lane, claim: Claim): Promise<void> => {
  if (!claim.verified) return;
  try { await deps.stalledClaim?.(lane, claim); } catch (e) {
    await push(resultNotPostedLine(lane, errLine(e)), `stalled-claim-not-posted:${lane.key}:${claimVersion(claim)}`, laneMeta(lane));
  }
};

/**
 * Hands the lead the follow-up work closed lane `lane` suggested (lane-toodo.ts laneFollowUps), once per claim: the
 * owner decides whether each becomes a task, and only the lead can ask. A lane whose claim was withdrawn suggests it
 * again.
 */
export const pushFollowUps = async (
  deps: Pick<FlowDeps, "config">, push: (line: string, id: string, meta: EventMeta) => Promise<unknown>, lane: Lane, finish: TaskFinish | undefined,
): Promise<void> => {
  if (finish?.held) return;
  const { stateDir, ownerLanguage, ownerBannedTerms } = deps.config;
  const followUps = laneFollowUps(stateDir, lane.key, ownerLanguage, { shas: (lane.claim?.pulls ?? []).map((p) => p.sha), bannedTerms: ownerBannedTerms });
  if (!followUps.length) return;
  const works = followUps.map((f, i) => `${i + 1}. ${f.what} (${f.why})`).join(" ");
  await push(`LANE_FOLLOW_UPS ${lane.key}${lane.task !== undefined ? ` #${lane.task}` : ""} ${works}: ask the owner in a plain chat message with dori send whether to create each one, and create nothing before the owner says so`,
    `follow-ups:${lane.key}:${claimVersion(lane.claim) ?? lane.openedAt}`, laneMeta(lane));
};

export const pushClaimClose = async (
  deps: FlowDeps, push: Emit, lane: Lane, line: string, finish: TaskFinish | undefined, outcomes: readonly string[],
): Promise<void> => {
  // A close whose claim announcement already reached the lead, or whose claim the supervisor verified, is marked
  // seen-claim. It wakes the lead unless the supervisor finished the lane's task itself or it has none (`seen-claim
  // toodo=done` / `toodo=no-task`, digest).
  const event = lane.claim?.event;
  const seen = lane.claim?.verified || (event !== undefined && (!deps.leadDelivered || deps.leadDelivered(event)));
  const marked = seen ? line.replace(/^(LANE_CLOSED \S+ closed)(?= |$)/, "$1 seen-claim") : line;
  const closed = finish ? marked.replace(/^(LANE_CLOSED \S+ closed(?: seen-claim)?)(?= |$)/, `$1 toodo=${finish.tag}`) : marked;
  if (!(await endContinuation(deps, lane, push))) {
    await push(machineClose(lane) ? `LANE_AUTO_CLOSED ${closed.slice("LANE_CLOSED ".length)}` : closed, finish ? `lane-closed:${lane.key}` : undefined, laneMeta(lane));
  }
  for (const extra of finish?.lines ?? []) await push(extra, resultNotPostedId(lane, extra), laneMeta(lane));
  await pushFollowUps(deps, push, lane, finish);
  await pushOutcomes(push, lane, outcomes);
};

/**
 * Handoff shared by claim settlement, close replay and dead-pane recovery. The per-lane close lock serializes this
 * with another closer, but neither the task RPCs nor event delivery run inside the operation store. Verify the close
 * row only after delivery so a crash can still replay it by lane key after the lane enters the archive.
 */
export const finishSupervisorClose = async (
  deps: FlowDeps, lane: Lane, lines: readonly string[],
  handoff: (closed: Lane, finish: TaskFinish | undefined, outcomes: readonly string[]) => Promise<void>,
): Promise<void> => {
  const release = tryStateLock(closeLockPath(deps, lane.key));
  if (!release) return;
  try {
    const closed = await deps.registry.read(lane.key);
    if (!closed || statusOf(closed) !== "closed") return;
    const id = closeId(lane.key);
    const op = await withOperations(deps, async (store) => store.get(id));
    if (!pendingTaskFinish(op)) {
      if (!closePlan(op).finishTask) await handoff(closed, undefined, lines.filter(isLaneOutcomeLine));
      return;
    }
    // A standalone watcher can replay the mechanical close, but it cannot consume the supervisor's task intent.
    if (!deps.finishTask) return;
    const outcomes = await withOperations(deps, async (store) => {
      const ready = autopilotOutcome(deps, store, closed);
      const settled = ready.length ? undefined : settledDoneOutcome(store, lane.key);
      return settled ? [settled] : ready;
    });
    const finish = await finishClosedTask(deps, closed);
    await handoff(closed, finish, outcomes.map((line) => finishedOutcome(line, finish)));
    await withOperations(deps, async (store) => settleOperation(store, deps.clock.now(), id, "verified", "lane recorded closed; task follow-up handed over"));
  } finally { release(); }
};

const PR_SUBJECT = /^([\w.-]+\/[\w.-]+)#(\d+)(?:@\S+)?$/;

/**
 * The PRs of a closed lane, each read back merged with its merge SHA: the PRs its claim bound and those the supervisor
 * merged or verified merged for it (`merge` / `merge-verify` operations, CI_MERGED / MERGE_VERIFIED). A lane with none,
 * or with one GitHub does not read MERGED with a merge commit, has `why` instead.
 */
export const laneMerges = async (deps: FlowDeps, lane: Lane): Promise<LaneMergeRead> => {
  const pulls = new Map<string, { readonly repo: string; readonly number: number }>();
  for (const p of lane.claim?.pulls ?? []) pulls.set(`${p.repo.toLowerCase()}#${p.number}`, { repo: p.repo, number: p.number });
  const ops = await withOperations(deps, async (store) => store.list({ lane: lane.key }).filter((op) => (op.action === "merge" || op.action === MERGE_VERIFY) && op.state === "verified"));
  for (const op of ops) {
    const m = PR_SUBJECT.exec(op.target);
    if (m?.[1] && m[2]) pulls.set(`${m[1].toLowerCase()}#${m[2]}`, { repo: m[1], number: Number(m[2]) });
  }
  if (!pulls.size) return { why: "no PR of the lane is recorded (no claimed or supervisor-merged PR)" };
  const merges: LaneMerge[] = [];
  for (const { repo, number } of pulls.values()) {
    const r = await viewPull(deps.github, repo, number, false);
    if (!r.ok) return { why: `${repo}#${number} could not be read: ${r.error}` };
    const view = r.value;
    const sha = view.mergeCommit?.oid;
    if (view.state !== "MERGED" || !sha) return { why: `${repo}#${number} reads ${view.state ?? "unknown"}${sha ? "" : " with no merge commit"}` };
    merges.push({ repo, number, url: view.url ?? `https://github.com/${repo}/pull/${number}`, base: view.baseRefName ?? "its base", sha });
  }
  return { merges };
};

/**
 * The report of an autopilot lane with no PR (a repo-less lane, or one closed on its report): the `report.md` its claim
 * installed on the lead host, which completes its task in place of a merge, or why it is not there.
 */
const laneReport = (deps: FlowDeps, lane: Lane): LaneMergeRead => {
  const report = laneReportFile(deps.config.stateDir, lane.key);
  return existsSync(report) ? { report } : { why: `no report of the lane at ${report}` };
};

/**
 * What closed lane `lane` ended with, as its task's finisher reads it: a not-adopted conclusion, its report (a lane closed
 * on its report, or one with no repo to merge), else its merges. `attempt` is its autopilot launch attempt, if any. The
 * lane passed in may predate its close receipt, so the receipt is read again.
 */
export const closedLaneRead = async (deps: FlowDeps, lane: Lane, attempt: Operation | undefined): Promise<LaneMergeRead> => {
  const byReport = attempt !== undefined || taskLane(lane);
  const closed = byReport ? ((await deps.registry.read(lane.key)) ?? lane) : undefined;
  const notAdopted = byReport && closed ? receiptPath(closed, "notAdopted", "conclusion") : undefined;
  const reported = byReport && closed ? receiptPath(closed, "reported", "report") !== undefined : false;
  return notAdopted ? { notAdopted } : byReport && (reported || !doneRepos(lane.done).length) ? laneReport(deps, lane) : laneMerges(deps, lane);
};

/** The supervisor's task follow-up of a lane it closed (deps.finishTask), or undefined when it has none to run. */
export const finishClosedTask = async (deps: FlowDeps, lane: Lane): Promise<TaskFinish | undefined> => {
  // A web-manual lane's task is its owner's to complete: the supervisor never finishes it.
  if (!deps.finishTask || lane.webManual) return undefined;
  // The lane is already closed: a throw here would lose its close line, so any failure is the lead's to finish.
  let attempt: Operation | undefined;
  try {
    attempt = await withOperations(deps, async (store) => laneAttempt(store, lane.key));
  } catch (e) {
    return lane.task === undefined ? { tag: "no-task", lines: [] } : { tag: "failed", lines: [notCompletedLine(lane, lane.task, `the launch ledger could not be read: ${e instanceof Error ? e.message : String(e)}`)] };
  }
  // An autopilot lane's task is its launch attempt's, also when the lead launched it without --task.
  const task = lane.task ?? (attempt ? Number(attempt.lane.slice("toodo:".length)) : undefined);
  if (task !== undefined && !Number.isSafeInteger(task)) return { tag: "no-task", lines: [] };
  if (task === undefined) {
    // No task to finish: a merge is still told, and shown in the conversation of a lane that continues one
    // (task-finish.ts).
    try {
      return await deps.finishTask(lane, undefined, await laneMerges(deps, lane));
    } catch (e) {
      return { tag: "no-task", lines: [postsInConversation(lane) ? resultNotPostedLine(lane, errLine(e)) : `MERGE_FACT ${lane.key} unread: ${errLine(e)}`] };
    }
  }
  // Finished at an earlier close of the lane (a resumed close): nothing is written or told again.
  const mark = attempt ? toodoMarkOf(attempt) : undefined;
  if (mark !== undefined) return { tag: mark === "done" || mark === "not-adopted" ? mark : "failed", lines: [] };
  let finish: TaskFinish;
  let why: string | undefined;
  try {
    // A lane closed not adopted concludes its task with its conclusion, one closed on its report (or repo-less) finishes it
    // on that report, criterion by criterion (task-finish.ts reportFinish). With no merge (or no report) read back the
    // finisher completes nothing; it only reads whether the task is already done.
    finish = await deps.finishTask(lane, task, await closedLaneRead(deps, lane, attempt), deps.registry, deps.config.stateDir);
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
    finish = { tag: "failed", lines: [notCompletedLine(lane, task, why)] };
  }
  // A pause or withdrawal is not a failed launch. Leave the attempt available for the next claim.
  if (!attempt || finish.held) return finish;
  // An autopilot task left unfinished: its blocker is recorded and its one failure line (TOODO_TASK_NOT_COMPLETED) says so.
  const done = taskCompleted(finish);
  // The finisher says why in its TOODO_TASK_NOT_COMPLETED line; the note keeps only the reason.
  const reason = why ?? (finish.lines[0] ?? finish.tag).replace(/^TOODO_TASK_NOT_COMPLETED \S+ #\d+ /, "").replace(/; finish it yourself .*$/, "");
  const said = !done && deps.blockTask ? await deps.blockTask(lane, task, reason) : undefined;
  const marked = done ? (finish.tag === "not-adopted" ? "not-adopted" : "done") : said?.startsWith("blocker recorded") ? "blocked" : "failed";
  let unmarked: string | undefined;
  try { await withOperations(deps, async (store) => markLaneToodo(store, deps.clock.now(), lane.key, marked)); } catch (e) {
    unmarked = `launch attempt not marked ${marked}: ${e instanceof Error ? e.message : String(e)}`;
  }
  const extra = [said, unmarked].filter((s): s is string => s !== undefined);
  if (!extra.length) return finish;
  return { ...finish, lines: finish.lines.map((l, i) => (i === 0 ? `${l}; ${extra.join("; ")}` : l)) };
};

/**
 * Why a done-claimed lane's PR counts as merged, or undefined: the supervisor merged it (a verified
 * `merge` operation of the lane, its CI_MERGED), a `merged` Done signal's PR reads MERGED, or GitHub reports a PR merged
 * into `ciMergeBase` from a lane worktree's branch at exactly that worktree's HEAD. A remote lane has only the first
 * two: its worktrees are not read from here (D10), while the operation ledger and App are the lead host's own.
 */
export const mergeConfirmed = async (deps: FlowDeps, lane: Lane): Promise<string | undefined> => {
  const op = await withOperations(deps, async (store) => store.list({ lane: lane.key }).find((o) => o.action === "merge" && o.state === "verified"));
  if (op) return `CI_MERGED ${op.target}`;
  const signalled = (await readBindings(lane.done, deps.github)).find((b) => !("error" in b));
  if (signalled) return `${signalled.repo}#${signalled.n} merged`;
  if (lane.machine) return undefined;
  const read = await readLane(deps, lane);
  const cwd = await cwdWorktree(deps, lane, read, false);
  const { atHead } = await readBranchBindings([...(cwd ? [cwd] : []), ...read.worktrees], deps.config.ciMergeBase, deps.github);
  const pr = atHead[0];
  return pr ? `${pr.repo}#${pr.n} merged into ${pr.base} at ${pr.sha.slice(0, 10)}` : undefined;
};

/** Why a lane's work is already finished (every Done signal reads back live, or its PR is confirmed merged), or undefined. */
export const finishedReason = async (deps: FlowDeps, lane: Lane): Promise<string | undefined> => {
  // A web-manual lane is finished only when its owner closes it.
  if (lane.webManual) return undefined;
  // The owner's message withdrew its claim: it still has that message to answer, also when its PR is merged already.
  if (ownerWithdrew(lane)) return undefined;
  const checks = (await readLane(deps, lane, { done: true })).checks ?? [];
  if (checks.length > 0 && checks.every((c) => c.ok)) return "every Done signal holds";
  return mergeConfirmed(deps, lane);
};
