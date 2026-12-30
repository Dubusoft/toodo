/**
 * Finishing a lane (done-flow.ts): its close handoff, follow-up suggestions, merges, and task follow-up. A lane that
 * stays open for its owner has its task finished before it closes (finishOpenLane).
 */
import { existsSync } from "node:fs";

import { type Claim, claimVersion, handedOver, type Lane, ownerWithdrew, statusOf } from "./registry.ts";
import { type Operation, settleOperation } from "./operations.ts";
import { tryStateLock } from "./state-lock.ts";
import { doneRepos } from "./signals.ts";
import { readBindings, readBranchBindings } from "./branch-cleanup.ts";
import { MERGE_VERIFY, mergeGate } from "./ci-follow.ts";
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
import {
  cwdWorktree, closedEvent, closeId, closePlan, pendingTaskFinish, closeLockPath, taskLane, receiptPath, autopilotOutcome, type NoPrClose, pushOutcomes, laneMeta,
} from "./done-close.ts";
import type { OperationStore } from "./operations.ts";
import { iso } from "./run.ts";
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
 * again; one whose task's result was handed over suggested it then.
 */
export const pushFollowUps = async (
  deps: Pick<FlowDeps, "config">, push: (line: string, id: string, meta: EventMeta) => Promise<unknown>, lane: Lane, finish: TaskFinish | undefined,
): Promise<void> => {
  if (finish?.held || lane.finished) return;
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
  const closed = markedEnd(deps, lane, line, finish);
  if (!(await endContinuation(deps, lane, push))) {
    // The lead heard of a machine-closed lane whose task's result was handed over then.
    const auto = machineClose(lane) && !lane.finished;
    await push(auto ? `LANE_AUTO_CLOSED ${closed.slice("LANE_CLOSED ".length)}` : closed, finish ? `lane-closed:${lane.key}` : undefined, laneMeta(lane));
  }
  await pushResult(deps, push, lane, finish, outcomes);
};

/**
 * `line` (LANE_CLOSED or LANE_FINISHED) with whether the lead knows of the claim, and how the task's follow-up went.
 */
const markedEnd = (deps: FlowDeps, lane: Lane, line: string, finish: TaskFinish | undefined): string => {
  const event = lane.claim?.event;
  const seen = lane.finished !== undefined || lane.claim?.verified || (event !== undefined && (!deps.leadDelivered || deps.leadDelivered(event)));
  const marks = [...(seen ? ["seen-claim"] : []), ...(finish ? [`toodo=${finish.tag}`] : [])];
  return line.replace(/^LANE_\S+ \S+ (?:closed|finished)(?= |$)/, (head) => [head, ...marks].join(" "));
};

/**
 * What the end of `lane` tells beside its own line: its task's follow-up, the work it suggested, its attempt's outcome.
 */
const pushResult = async (deps: FlowDeps, push: Emit, lane: Lane, finish: TaskFinish | undefined, outcomes: readonly string[]): Promise<void> => {
  for (const extra of finish?.lines ?? []) await push(extra, resultNotPostedId(lane, extra), laneMeta(lane));
  await pushFollowUps(deps, push, lane, finish);
  await pushOutcomes(push, lane, outcomes);
};

/**
 * The outcome lines of `lane`'s launch attempt, settled done now or before; none once its task's result was handed
 * over.
 */
const doneOutcomes = (deps: FlowDeps, store: OperationStore, lane: Lane, cancelled?: null): string[] => {
  if (lane.finished) return [];
  const ready = autopilotOutcome(deps, store, lane, cancelled);
  const settled = ready.length ? undefined : settledDoneOutcome(store, lane.key);
  return settled ? [settled] : ready;
};

/**
 * Finishes the task of `lane`, whose claim is ready to close on (`noPr` when it has no PR), while the lane stays open
 * for its owner's next message: the task's completion, its follow-up suggestions and its attempt's outcome are handed
 * over as the close would, under LANE_FINISHED, and the lane is marked `finished` so that nothing it does later changes
 * the task. The close lock keeps a close, and its own follow-up, apart from this. `busy`: a close runs or the claim
 * moved, so the next pass looks again. `moved-back`: the task was moved back after the claim, and the lane closes on
 * that. A crash before the mark runs this again: the task and the attempt read done then, and each line keeps its
 * journal id.
 */
export const finishOpenLane = async (
  deps: FlowDeps, push: Emit, lane: Lane, evidence: string, noPr: NoPrClose | undefined,
): Promise<"finished" | "busy" | "moved-back"> => {
  const release = tryStateLock(closeLockPath(deps, lane.key));
  if (!release) return "busy";
  try {
    const open = await deps.registry.read(lane.key);
    if (!open || statusOf(open) !== "done-claimed" || claimVersion(open.claim) !== claimVersion(lane.claim)) return "busy";
    const finish = await finishClosedTask(deps, open, noPr);
    if (finish?.held) return "moved-back";
    const outcomes = await withOperations(deps, async (store) => doneOutcomes(deps, store, open, null));
    const line = closedEvent(open.key, `Done: ${evidence}`, []).replace(/^LANE_CLOSED (\S+) closed/, "LANE_FINISHED $1 finished");
    await push(markedEnd(deps, open, line, finish), `lane-finished:${open.key}`, laneMeta(open));
    await pushResult(deps, push, open, finish, outcomes.map((outcome) => finishedOutcome(outcome, finish)));
    await deps.registry.patch(open.key, { finished: { at: iso(deps.clock), claim: claimVersion(open.claim) } });
    return "finished";
  } finally { release(); }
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
    const outcomes = await withOperations(deps, async (store) => doneOutcomes(deps, store, closed));
    const finish = await finishClosedTask(deps, closed);
    await handoff(closed, finish, outcomes.map((line) => finishedOutcome(line, finish)));
    await withOperations(deps, async (store) => settleOperation(store, deps.clock.now(), id, "verified", "lane recorded closed; task follow-up handed over"));
  } finally { release(); }
};

const PR_SUBJECT = /^([\w.-]+\/[\w.-]+)#(\d+)(?:@\S+)?$/;

/**
 * The PRs of a lane, each read back merged with its merge SHA: the PRs its claim bound and those the supervisor merged
 * or verified merged for it (`merge` / `merge-verify` operations, CI_MERGED / MERGE_VERIFIED). Of a lane whose task's
 * result was handed over, only its claim's: the earlier ones were told with that result. A lane with none, or with one
 * GitHub does not read MERGED with a merge commit, has `why` instead.
 */
export const laneMerges = async (deps: FlowDeps, lane: Lane): Promise<LaneMergeRead> => {
  const pulls = new Map<string, { readonly repo: string; readonly number: number }>();
  for (const p of lane.claim?.pulls ?? []) pulls.set(`${p.repo.toLowerCase()}#${p.number}`, { repo: p.repo, number: p.number });
  const ops = lane.finished ? [] : await withOperations(deps, async (store) => store.list({ lane: lane.key }).filter((op) => (op.action === "merge" || op.action === MERGE_VERIFY) && op.state === "verified"));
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
 * What to add about a PR `lane` claimed that is still open into `ciMergeBase` once the claim's merge wait is over:
 * that the wait ended, and what the supervisor's merge gate says of the PR now. Empty when there is none.
 */
const waitEnded = async (deps: FlowDeps, lane: Lane): Promise<string> => {
  const { claim } = lane;
  const maxMin = deps.tunables.mergeWaitMaxMin;
  if (!claim || deps.clock.now() - Date.parse(claim.deliveredAt ?? claim.at) < maxMin * 60_000) return "";
  const base = deps.config.ciMergeBase;
  for (const { repo, number, sha } of claim.pulls ?? []) {
    const r = await viewPull(deps.github, repo, number, true);
    if (r.ok && r.value.state === "OPEN" && r.value.baseRefName === base) {
      // Without checks a draft or a required review may be what stops the merge, so that is named first.
      const gate = mergeGate(r.value, sha, base, true);
      return `, not merged within ${maxMin} min of the claim (${gate.verdict === "merge" ? mergeGate(r.value, sha, base).why : gate.why})`;
    }
  }
  return "";
};

/**
 * What lane `lane` ended with, as its task's finisher reads it: a not-adopted conclusion, its report (a lane closed on
 * its report, or one with no repo to merge), else its merges. `attempt` is its autopilot launch attempt, if any. A lane
 * still open passes how its claim closes with no PR (`noPr`). The lane passed in may predate its close receipt, so the
 * receipt is read again.
 */
export const closedLaneRead = async (deps: FlowDeps, lane: Lane, attempt: Operation | undefined, noPr?: NoPrClose): Promise<LaneMergeRead> => {
  const byReport = attempt !== undefined || taskLane(lane);
  const closed = byReport ? ((await deps.registry.read(lane.key)) ?? lane) : undefined;
  const notAdopted = byReport && closed ? noPr?.notAdopted?.conclusion ?? receiptPath(closed, "notAdopted", "conclusion") : undefined;
  const reported = byReport && closed ? (noPr?.reported?.report ?? receiptPath(closed, "reported", "report")) !== undefined : false;
  if (notAdopted) return { notAdopted };
  if (byReport && (reported || !doneRepos(lane.done).length)) return laneReport(deps, lane);
  const merges = await laneMerges(deps, lane);
  return "why" in merges ? { why: `${merges.why}${await waitEnded(deps, lane)}` } : merges;
};

/**
 * The supervisor's task follow-up (deps.finishTask) of a lane it closed, or of one that stays open for its owner, or
 * undefined when it has none to run.
 */
export const finishClosedTask = async (deps: FlowDeps, lane: Lane, noPr?: NoPrClose): Promise<TaskFinish | undefined> => {
  // A web-manual lane's task is its owner's to complete: the supervisor never finishes it.
  if (!deps.finishTask || lane.webManual) return undefined;
  if (lane.finished) {
    // Its task is not written again. A pull request it merged for its owner since is told in its conversation.
    if (handedOver(lane) || !lane.claim?.pulls?.length) return { tag: "handed-over", lines: [] };
    try {
      return { ...await deps.finishTask(lane, undefined, await laneMerges(deps, lane)), tag: "handed-over" };
    } catch (e) {
      return { tag: "handed-over", lines: [resultNotPostedLine(lane, errLine(e))] };
    }
  }
  // The lane may be closed already: a throw here would lose its close line, so any failure is the lead's to finish.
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
    finish = await deps.finishTask(lane, task, await closedLaneRead(deps, lane, attempt, noPr), deps.registry, deps.config.stateDir);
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
