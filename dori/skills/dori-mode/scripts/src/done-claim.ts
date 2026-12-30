/** The done flow's claim side: recording a lane's done claim, objecting to it, and withdrawing it (done-flow.ts). */
import { randomUUID } from "node:crypto";

import { GitHubAuthError, type GitHubApi, type GitHubPull, type GitHubResult } from "./github-types.ts";
import { githubTargets } from "./github-events.ts";
import {
  type Claim, type ClaimedPull, claimVersion, type Lane, ownerWithdrew, statusOf, staysForOwner, withStatus, type Objection,
} from "./registry.ts";
import { parseSignal, splitDone } from "./signals.ts";
import { iso } from "./run.ts";
import { openOperations } from "./operations.ts";
import type { WorktreeFact } from "./branch-cleanup.ts";
import { eventClass } from "./event-policy.ts";
import { RUNNER_LANE_CLI } from "./launch-footer.ts";
import type { LaneOps } from "./lane-ops.ts";
import { deliverLaneMessage, queueSteering } from "./ci-follow.ts";
import { openLaneMessages } from "./lane-messages.ts";
import { checkLaneReportText, installLaneReports, validateLaneOutput, verifyLaneFileReceipt } from "./lane-files.ts";
import { installedResult, resultRefusal, snapshotRefusal } from "./lane-result.ts";
import { LaneFileError } from "./lane-file-contract.ts";
import type { LaneFileReceipt } from "./runner/protocol.ts";
import { readLane } from "./flow-io.ts";
import { recordLaneTransition, setPublicStatus } from "./lane-toodo.ts";
import { toodoErrorText } from "./messenger/toodo-chat.ts";
import { kindStatusText } from "./owner-post.ts";
import { pendingBlockingDecisions, readDecisions } from "./decision-store.ts";
import type { FlowDeps } from "./done-flow.ts";

/** Free text in an event line (evidence, reasons) is capped; the registry keeps it whole. */
export const EVENT_TEXT_MAX = 300;
export const eventText = (text: string, max = EVENT_TEXT_MAX): string => text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** A lane that claims and closes with no lead wake: its task's `autoClose:machine` ref. */
export const machineClose = (lane: Lane): boolean => lane.autoClose === "machine";

/**
 * Whether the claim waits for the lead's judgment: when the policy makes LANE_DONE_CLAIMED wake the lead (the default),
 * its closeAfterMin window starts once the lead receives it, so the later close finds the claim delivered and is marked
 * seen-claim; it closes sooner once its PR merged, or, with no PR, once every Done
 * signal reads back live (none a `pr` signal) or its not-adopted.md or report.md is confirmed (done-watch.ts
 * noPrConfirmed). Every other claim is the supervisor's alone and has no window: a machine-closed lane, a policy that makes
 * the claim digest, and a claim the supervisor verified (`claim.verified`; its close counts as seen) are settled on the
 * pass that hands them over (live re-check, then close, LANE_NOT_DONE, or a wait for the merge).
 */
export const claimWaitsForLead = (deps: FlowDeps, lane: Lane, claim?: Claim): boolean =>
  !machineClose(lane) && !claim?.verified && eventClass(`LANE_DONE_CLAIMED ${lane.key}`, deps.tunables.eventPolicy) === "lead-urgent";

/** The journal id of a claim's announcement: stable, so a repeated announcement after a crash is the same event. */
export const claimEventId = (key: string, claim: Pick<Claim, "at" | "id">): string => `done-claim:${key}:${claimVersion(claim)}`;

/**
 * The lane's open same-repo PRs and their head SHA right now, read live from GitHub: the PRs its Done signals name and
 * those whose head is one of its branches. The claim records them, and the supervisor merges a PR only at exactly that
 * head (ci-follow.ts claimGate). A missing sign-in blocks the claim, even for an issue-only lane. Other failed
 * reads and fork PRs leave that target unbound, so it cannot be auto-merged on this claim.
 */
export const claimBindings = async (ops: Pick<LaneOps, "inspect">, lane: Lane, github: GitHubApi): Promise<ClaimedPull[]> => {
  for (const part of splitDone(lane.done)) {
    let signal;
    try { signal = parseSignal(part); } catch { continue; }
    if (signal.kind !== "closed") continue;
    GitHubAuthError.check(await github.issueState(signal.repo, Number(signal.n)));
  }
  const found = new Map<string, ClaimedPull>();
  const add = (repo: string, row: GitHubPull): void => {
    if (row.isCrossRepository !== false || row.state !== "OPEN" || typeof row.number !== "number" || typeof row.headRefOid !== "string" || !/^[0-9a-f]{40}$/.test(row.headRefOid)) return;
    found.set(`${repo}#${row.number}`, { repo, number: row.number, sha: row.headRefOid });
  };
  const read = async (repo: string, what: string, answer: Promise<GitHubResult<GitHubPull | readonly GitHubPull[]>>): Promise<void> => {
    const r = await answer;
    if (!r.ok) {
      GitHubAuthError.check(r);
      console.error(`CLAIM_PR_UNREAD ${lane.key} ${what} ${repo}: ${r.code ? `exit ${r.code}: ` : ""}${r.error}`);
      return;
    }
    for (const row of Array.isArray(r.value) ? r.value : [r.value]) if (row && typeof row === "object") add(repo, row);
  };
  for (const [repo, targets] of await githubTargets([lane], ops)) {
    for (const n of targets.numbers) await read(repo, `github pull ${n}`, github.pull(repo, n));
    for (const branch of targets.branches) await read(repo, `github pulls ${branch}`, github.pullsByHead(repo, branch, "open"));
  }
  return [...found.values()];
};

/**
 * `text` is the lane's own done text (`dori report <key> done --text`), kept on the claim for an auto report, and
 * `reportedAt` when the lane wrote that report.
 */
export const claimDone = async (
  deps: FlowDeps, lane: Lane, evidence: string, fileReceipt?: LaneFileReceipt, text?: string, reportedAt?: number, reportSeq?: number,
): Promise<string> => {
  const refuse = async (reason: string): Promise<string> => {
    await steerLane(deps, lane, "claim", `[system] done claim not recorded: ${reason}`,
      reportSeq === undefined ? randomUUID() : `report-${reportSeq}`);
    return reason;
  };
  const stale = (): LaneFileError => new LaneFileError("LANE_REPORT_STALE", lane.key, "the report belongs to an older lane run; claim done again from the current lane");
  const options = { now: deps.clock.now, checkCurrent: () => deps.registry.read(lane.key),
    emit: deps.fileNote ?? ((_id: string, line: string) => console.error(line)) };
  const active = await deps.registry.read(lane.key);
  // Its task is finished, so the claim records no result for it and none is asked for.
  if (active?.finished) lane = { ...lane, resultBrief: undefined };
  if ((lane.fileRun && !active?.fileRun) || (active?.fileRun && active.closedAt)) throw stale();
  if (active?.fileRun) {
    lane = active.finished ? { ...active, resultBrief: undefined } : active;
    checkLaneReportText(lane.key, "", evidence);
    if (!fileReceipt) {
      const snapshot = await deps.ops.files(active);
      if (lane.resultBrief && (!snapshot || (snapshot.run.id === active.fileRun.id && !snapshot.tree.files.length))) {
        return refuse(snapshotRefusal(active)!);
      }
      if (!snapshot) throw new LaneFileError("LANE_REPORT_FILES_MISSING", lane.key, "this managed lane's done report has no file snapshot; claim done again through its runner");
      validateLaneOutput(lane.key, snapshot, active.fileRun);
      const refused = snapshotRefusal(lane, snapshot);
      if (refused) return refuse(refused);
      fileReceipt = await installLaneReports(deps.config.stateDir, lane.key, snapshot, options);
    }
  } else if (fileReceipt) {
    throw stale();
  }
  const admit = async (): Promise<string> => {
  // A repeated claim with the same evidence is the claim already recorded: it keeps that claim (and its single
  // LANE_DONE_CLAIMED, its window and its PR bindings) instead of re-issuing it and waking the lead again. While it
  // is still pending, its side effects are repeated: a supervisor killed after saving it may have run none of them.
  const recorded = await deps.registry.read(lane.key);
  if (fileReceipt && (!recorded || recorded.closedAt || recorded.fileRun?.id !== fileReceipt.run.id))
    throw stale();
  const status = recorded ? statusOf(recorded) : undefined;
  // An adopted pane has no output channel. Admit the claim, but never infer a result from files on the lead.
  const result = fileReceipt && lane.resultBrief && installedResult(deps.config.stateDir, lane, lane.resultBrief);
  if (result?.problems.length) return refuse(resultRefusal(lane, result.problems));
  if (recorded?.claim && (status === "done-claimed" || status === "verified-done") && recorded.claim.evidence === evidence
    && (recorded.finished || recorded.claim.resultSha === result?.sha)) {
    if (status === "done-claimed") await announceClaim(deps, recorded, recorded.claim);
    return `LANE_DONE_ALREADY_CLAIMED ${lane.key} ${recorded.claim.at} ${eventText(evidence)}`;
  }
  const notClaimed = `LANE_DONE_NOT_CLAIMED ${lane.key} is closed`;
  if (recorded?.closedAt) return notClaimed;
  // Work an open blocking owner decision of this lane holds is not done: nothing is recorded, and the lane is told why
  // (a claim through `dori report` has no other way back to it). The decision is the lead's already: no new event.
  const waiting = blockingWait(deps, lane);
  if (waiting) {
    const refused = `LANE_DONE_NOT_CLAIMED ${lane.key}: blocking owner decision ${waiting} still waits on the owner; wait for its answer ([dori] Owner answered <id> ...), run the report ack it names, act on it, then claim done again`;
    if (lane.pane) await steerLane(deps, lane, "claim", `[system] done claim not recorded: ${refused}`);
    return refused;
  }
  let pulls: ClaimedPull[];
  try {
    pulls = await claimBindings(deps.ops, lane, deps.github);
  } catch (e) {
    if (!(e instanceof GitHubAuthError)) throw e;
    const refused = `LANE_DONE_NOT_CLAIMED ${lane.key}: GitHub access failed: ${e.message}; then have the lane report done again`;
    if (lane.pane) await steerLane(deps, lane, "claim", `[system] done claim not recorded: ${refused}`);
    return refused;
  }
  const at = iso(deps.clock);
  if (lane.resultBrief && result?.conclusionOnly && pulls.length) {
    const full = installedResult(deps.config.stateDir, lane, lane.resultBrief, false);
    if (full.problems.length) return refuse(resultRefusal(lane, full.problems));
  }
  let closed = false;
  const claimed = await deps.registry.update(lane.key, (current) => {
    if (fileReceipt && (!current || current.closedAt || current.fileRun?.id !== fileReceipt.run.id))
      throw stale();
    // Closed meanwhile: the archived record keeps the claim it closed on (or none), not this one.
    if (current?.closedAt) { closed = true; return undefined; }
    return withStatus(current ?? lane, "done-claimed", evidence, at, {
      claim: {
        at, id: randomUUID(), evidence, emitted: false, pulls, ...(text ? { text } : {}),
        ...(result?.sha ? { resultSha: result.sha } : {}),
        ...(reportedAt !== undefined ? { reportedAt: new Date(reportedAt).toISOString() } : {}),
      },
    });
  });
  if (closed) return notClaimed;
  await announceClaim(deps, claimed ?? lane, { at, evidence, pulls });
  return `LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${eventText(evidence)}`;
  };
  if (!fileReceipt) return admit();
  let result = "";
  await verifyLaneFileReceipt(deps.config.stateDir, lane.key, fileReceipt, {
    ...options,
  }, async () => { result = await admit(); });
  return result;
};

/**
 * What follows saving a claim: the task moves to in review with its PR refs, the runner hears the claim and the lane is
 * told to stop. Each is safe to repeat; the notice's ID is the claim's time, so the lane gets it once.
 */
const announceClaim = async (
  deps: FlowDeps, lane: Lane, claim: Pick<Claim, "at" | "evidence" | "pulls">,
): Promise<void> => {
  const { at, evidence, pulls = [] } = claim;
  await recordLaneTransition(deps, lane, { kind: "done-claimed", pulls });
  // `dori lane status` inside the lane answers from what its runner was told (D16).
  await deps.ops.notify(lane, { status: "done-claimed", claim: { at, evidence } });
  if (!lane.pane) return;
  // Sent before the supervisor knows whether it settles the claim itself, so a lead-woken claim names both outcomes.
  const when = claimWaitsForLead(deps, lane)
    ? `as soon as its Done signals read back live when the supervisor settles this claim itself, or as soon as, with no PR, every Done signal reads back live and none is a pr signal, or its report.md or not-adopted.md is confirmed, else ${deps.tunables.closeAfterMin} minutes after the lead receives it,`
    : "as soon as its Done signals read back live";
  // The lane stays open for the owner's next message (continuation-end.ts heldUntil); its PR is merged all the same.
  const closes = !staysForOwner(lane)
    ? `this lane closes automatically ${when} unless the lead objects with reasons; a PR the claim recorded is merged by the supervisor first`
    : `this lane stays open for the owner's next message, up to ${deps.tunables.continueHoldMin} minutes after this claim, then closes automatically; a PR the claim recorded is merged by the supervisor meanwhile`;
  await steerLane(deps, lane, "claim", `[system] done claim recorded for ${lane.key}: ${closes}. Stop here and stay idle: do not watch or wait for the merge. An objection arrives here as [system] not done. If you go back to work instead (the scope changed, the claim was premature), send a progress or milestone report saying so: it withdraws this claim, so the lane is not closed on it; claim done again when finished. A message from the user withdraws it too.`, Date.parse(at));
};

/** The ids of the lane's blocking owner decisions still waiting on an answer (decision-store.ts), space-separated; undefined when none. */
export const blockingWait = (deps: FlowDeps, lane: Lane): string | undefined => {
  const pending = pendingBlockingDecisions(readDecisions(deps.config.stateDir).decisions, { lane: lane.key });
  return pending.length ? pending.map((d) => d.id).join(" ") : undefined;
};

/**
 * The lead's word on a done claim (its notice, an objection) as a lane message: queued durably with an ID the lane acks,
 * replacing the lane's earlier one still open, then typed once now. A pane that does not take it now (other text in
 * its input line, no prompt, runner away) keeps it queued for the supervisor's delivery pass and, unconfirmed after
 * ciConfirmMin, one LANE_MESSAGE_UNCONFIRMED. `stamp` is part of the ID: a message already queued under it is not
 * queued again and replaces nothing.
 */
const steerLane = async (
  deps: FlowDeps, lane: Lane, kind: "claim" | "not-done" | "withdrawn", text: string, stamp?: number | string,
): Promise<void> => {
  const messages = openLaneMessages(deps.config);
  const ops = deps.operations ?? openOperations(deps.config);
  try {
    const now = deps.clock.now();
    const id = `${kind}-${lane.key}-${stamp ?? now}`;
    const subject = `${lane.key} done status`;
    // The owner's message may make the lane ask something at once: the notice never answers that prompt.
    const asking = kind === "withdrawn" ? { refuseWhileAsking: true } : {};
    const message = messages.get(id) ?? queueSteering(messages, now, lane, { id, subject, text, ...asking });
    await deliverLaneMessage(deps, ops, messages, lane, message);
  } finally {
    if (!deps.operations) ops.close();
    messages.close();
  }
};

/**
 * Records an objection to the lane's claim: the lane reads not-done, its task moves back to in progress, and its runner
 * hears the reasons (`dori lane status`, D16). `holds` gates the write on the lane's current record; an objection that
 * reaches a closed lane, or one `holds` refuses, records nothing and returns undefined. One made by the owner's message
 * (`by`) leaves the lane working instead: nothing was found wrong with it.
 */
const recordObjection = async (
  deps: FlowDeps, lane: Lane, reasons: readonly string[], holds: (current: Lane) => boolean = () => true, by?: "owner",
): Promise<Lane | undefined> => {
  const at = iso(deps.clock);
  const objection: Objection = { at, reasons, ...(by ? { by, pending: "effects" as const } : {}) };
  let skipped = false;
  const objected = await deps.registry.update(lane.key, (current) => {
    // An objection that reaches a closed lane is not recorded: the archived record stays as the close left it.
    if (current?.closedAt || (current && !holds(current))) { skipped = true; return undefined; }
    return withStatus(current ?? lane, by ? "working" : "not-done", reasons.join("; "), at, { objection });
  });
  if (skipped) return undefined;
  await announceObjection(deps, objected ?? lane, objection);
  return objected ?? lane;
};

/**
 * What follows saving an objection, each safe to repeat: the task is back in progress and the runner hears why. After
 * an owner's message the lane's public status reads working again and the lane is told, once per claim, to claim again.
 */
const announceObjection = async (deps: FlowDeps, lane: Lane, objection: Objection): Promise<void> => {
  await recordLaneTransition(deps, lane, { kind: "not-done", reasons: objection.reasons });
  await deps.ops.notify(lane, { status: statusOf(lane), objection: { at: objection.at, reasons: objection.reasons } });
  if (objection.by !== "owner") return;
  try {
    await setPublicStatus(deps, lane, kindStatusText("progress", deps.config.ownerLanguage), { kind: "progress" });
  } catch (e) {
    console.error(`TOODO_STATUS_LINE_FAILED ${lane.key} withdrawn: ${toodoErrorText(e)}`);
  }
  if (lane.pane) {
    await steerLane(deps, lane, "withdrawn", `[system] ${objection.reasons.join("; ")}. The lane is not closed and nothing is merged for it until you claim done again: answer the user, finish any work they ask for, then claim done again even when nothing had to change.`, claimVersion(lane.claim)?.replace(/[^\w.-]/g, "-"));
  }
  await deps.registry.patch(lane.key, (current) =>
    current.objection?.at === objection.at && current.objection.pending === "effects"
      ? { objection: { ...current.objection, pending: "lead" } } : undefined);
};

/**
 * Withdraws the done claim `claim`, by the lane itself or by the owner's message to it (`by`).
 *
 * By the lane: it reported again after the claim (lane-reports.ts routeReports). A lane told
 * to stay idle after its claim that reports progress is back at work (the scope changed, the claim was premature), so
 * the claim must not close the lane when its window ends. The claim is recorded as objected to, as objectDone does, so
 * the watcher never settles it, its finish record is dropped (lane-outcomes.ts) and its task is back in progress;
 * the lane is not steered, as it withdrew the claim itself. Returns the urgent LANE_NOT_DONE line for the lead, or
 * undefined when `claim` is no longer the lane's pending claim (settled, closed, objected to or claimed again).
 * A `lane` already not done for this very reason is a withdrawal saved by a supervisor killed before finishing it:
 * its side effects are repeated and the line is returned again.
 *
 * By the owner (owner-withdrawal.ts): the lane reads working again, also when the watcher had verified the claim and
 * was about to close on it, and it is told why and to claim again. A withdrawal that still owes its side effects
 * (`objection.pending`) repeats them.
 */
export const withdrawClaim = async (
  deps: FlowDeps, lane: Lane, claim: Claim, why: string, by: "lane" | "owner" = "lane",
): Promise<string | undefined> => {
  if (by === "owner") {
    if (ownerWithdrew(lane) && lane.objection) {
      if (lane.objection.pending === "effects") await announceObjection(deps, lane, lane.objection);
      return `LANE_NOT_DONE ${lane.key} ${eventText(lane.objection.reasons.join("; "))}`;
    }
    const withdrawn = `the done claim of ${claim.at} was withdrawn because ${why}`;
    const claimed = (current: Lane): boolean => {
      const status = statusOf(current);
      return (status === "done-claimed" || status === "verified-done") && claimVersion(current.claim) === claimVersion(claim);
    };
    return await recordObjection(deps, lane, [withdrawn], claimed, "owner") ? `LANE_NOT_DONE ${lane.key} ${eventText(withdrawn)}` : undefined;
  }
  const reason = `the lane withdrew its done claim of ${claim.at}: ${why}; it claims done again when finished`;
  const version = claimVersion(claim);
  const saved = statusOf(lane) === "not-done" && lane.objection?.reasons.join() === reason ? lane.objection : undefined;
  if (saved) await announceObjection(deps, lane, saved);
  else if (!(await recordObjection(deps, lane, [reason],
    (current) => statusOf(current) === "done-claimed" && claimVersion(current.claim) === version))) return undefined;
  return `LANE_NOT_DONE ${lane.key} ${eventText(reason)}`;
};

export const objectDone = async (deps: FlowDeps, lane: Lane, reasons: readonly string[]): Promise<string> => {
  if (!(await recordObjection(deps, lane, reasons))) return `LANE_NOT_DONE_SKIPPED ${lane.key} is closed; the objection was not recorded`;
  // The reasons are never typed: they carry command output and paths, and a pane is a shell line. The lane reads them.
  const text = lane.machine
      ? `[system] not done: the Done check of ${lane.key} did not pass; the lead has the reasons. Read them with ${RUNNER_LANE_CLI} lane status ${lane.key}, keep working on the PR you already opened, and claim again when fixed; never open a second PR for the same work: if your PR is from a branch other than the one a \`pr\` Done signal names, report blocked with its link instead`
      : `[system] not done: the Done check of ${lane.key} did not pass. Read the reasons with dori lane status ${lane.key}, keep working on the PR you already opened, and claim again when fixed; never open a second PR for the same work: if your PR is from a branch other than the one a \`pr\` Done signal names, report blocked with its link instead`;
  if (lane.pane) await steerLane(deps, lane, "not-done", text);
  return `LANE_NOT_DONE ${lane.key} ${eventText(reasons.join("; "))}`;
};

/** Why the lane's worktrees hold work a close would lose: uncommitted, untracked or unpushed, or unreadable by the runner. */
export const unpushedIn = (worktrees: readonly WorktreeFact[]): string[] => worktrees.flatMap((wt) => {
  if (!wt.exists) return [];
  if (wt.error !== undefined || wt.dirty === undefined || wt.ahead === undefined) return [`unpushed work in ${wt.path} (git state unreadable)`];
  return wt.dirty || wt.ahead > 0 ? [`unpushed work in ${wt.path}`] : [];
});

/** Unpushed work in the lane's worktrees, as its runner reads them; none for a remote lane. */
export const unpushedWork = async (deps: FlowDeps, lane: Lane): Promise<string[]> => unpushedIn((await readLane(deps, lane)).worktrees);
