import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { isLaneCommandText, type LaneCommandRun } from "../../../../../src/lib/lane-conversation.ts";
import { latestChecks, type RollupCheck } from "./check-rollup.ts";
import type { FlowDeps } from "./done-flow.ts";
import { githubTargets, MERGEABILITY_PAUSE_MS, MERGEABILITY_READS, type OpenPull, sameRepoHead } from "./github-events.ts";
import { GitHubAuthError } from "./github-types.ts";
import { diskGuardPath, sampleHost } from "./host-guard.ts";
import { launchLane, SandboxRefusal, StartRefusal } from "./launch.ts";
export { queueSteering } from "./lane-steering.ts";
import { machineRunner } from "./lane-ops.ts";
import { COMMAND_RETENTION_MS } from "./runner/durability.ts";
import { runnerWorktreeRoot } from "./runner/hub.ts";
import { OUTCOME_KEEP_MS } from "./lane-outcomes.ts";
import {
  type LaneMessage, type LaneMessageStore, OPEN_MESSAGE_STATES, openLaneMessages, queueLaneMessage, updateLaneMessage,
} from "./lane-messages.ts";
import {
  FINAL_STATES, type Observed, type Operation, operationId, type OperationSpec, type OperationStore, openOperations, perform, plan, type ReadBack, reconcile, settleOperation,
} from "./operations.ts";
import { decisionDeliveryRefusal, decisionQuestionAnswer } from "./decision-delivery.ts";
import { OwnerQuestions, questionServer, steeringQuestionId } from "./owner-questions.ts";
import { afterDelivery, claimHold, ownerTextSubject } from "./owner-withdrawal.ts";
import { agentRefusal } from "./pane-state.ts";
import type { Pane } from "./panes.ts";
import { mergePausedText, readMergePause } from "./merge-pause.ts";
import { claimVersion, LANE_KEY, type Lane, statusOf, takesOwnerInput } from "./registry.ts";
import { type ReviewGate, reviewEnabledFor } from "./review-gate.ts";
import { readRepoHasCi } from "./repo-facts.ts";
import { canLaunch } from "./routing.ts";
import { postSandboxNotice, postSkippedNotices } from "./sandbox-notice.ts";
import { parseSignal, splitDone } from "./signals.ts";

/**
 * CI follow-up for lane PRs (design 4.5, item 1.4). From the latest snapshot, for every open PR that
 * belongs to an open lane (its Done signal names the PR, or a lane worktree has the PR's branch):
 * - checks failing at the head SHA: a lane message with an ID, delivered safely (deliverLaneMessages);
 * - checks green and mergeable into `ciMergeBase`, claimed at its head: the supervisor merges it. A repo outside config
 *   `review.repos` (review-gate.ts reviewEnabledFor) merges directly; a listed one merges only with a reviewer `pass`
 *   receipt for the exact current snapshot (review-gate.ts; without one it starts the review job and waits), and
 *   only while the base it re-reads right before merging keeps the approved merge base (`--match-head-commit`, never
 *   `--admin`, never into main); it reads the merge SHA back and reports a merge whose base lost the approved merge base
 *   (REVIEW_BASE_RACE);
 *   while `dori merge pause` is in force (merge-pause.ts) it runs that whole gate but makes no merge (MERGE_PAUSED);
 * - no checks, in a repo with no active Actions workflow: merged like a green one, once the claim is LATE_CHECKS_MS old
 *   and no outside service is expected to check it (uncheckedHold). In any other repo it waits for a check;
 * - conflicting: while the PR's own lane is live (laneDown) it gets one lane message asking it to rebase, and no merge
 *   lane starts; once that lane is closed, paused or dead, a new merge lane (its own detached worktree) resolves, pushes
 *   and claims done at the pushed head; the supervisor reviews and merges it like any lane PR (the merge lane's claim
 *   stands in for the owner's). When none can be launched, the lead hears CI_CONFLICT.
 * - a lane bound to a GitHub issue (Lane.ghIssue): once its PR is confirmed merged into `ciMergeBase`, the issue is
 *   closed with a comment (a `close-issue` operation planned while the PR is open, so a closed lane still settles it).
 * - a merged PR of an open lane that the supervisor did not merge itself: its merge is read back once (a `merge-verify`
 *   operation) as engine-only MERGE_VERIFIED with the merge SHA, or urgent MERGE_UNVERIFIED when it cannot be confirmed.
 *   The watcher then closes a done-claimed lane at once (done-flow.ts mergeConfirmed), with its worktree and branch.
 * - a merge the supervisor was killed in (its `merge` row still attempted) that GitHub did make: settled from the row
 *   and reported as any merge of its own, CI_MERGED, even when its lane closed meanwhile; settled without a word when
 *   the lead already heard of it (`merge-verify`) or its lane is closed and the attempt is as old as reports are kept.
 * - an open lane PR the supervisor cannot merge for a reason only a person fixes (claimed at its head but no checks, a
 *   required review, a draft; or green and clean while its lane never claimed at that head) for `mergeStallMin`: urgent
 *   MERGE_STALLED once per head. Pending CI is no stall: the claim's own merge wait (done-flow.ts mergeWait) bounds it.
 * - an open lane PR whose follow-up throws (GitHub access failed, a non-JSON answer, an unreadable store)
 *   repeatedly or stays unresolved for two issue intervals: urgent CI_FOLLOW_STUCK once per head.
 * Each merge and launch is an operation (operations.ts), keyed by PR and head SHA, so a restart never repeats it. No
 * lane waits on its CI: it claims done once its PR is open, and a failed check or a conflict wakes it.
 */

type CiEmit = (id: string, line: string) => void;

/** The review gate's part in a merge (design D3, D9, D10). Required: nothing approves a merge by default. */
export type CiReview = Pick<ReviewGate, "observeSnapshot" | "approval" | "ensureJob" | "recordBaseRace">
  & Partial<Pick<ReviewGate, "recordMerge" | "decisionVersion">>;

export type MergeLaneRequest = {
  readonly key: string;
  readonly source: Lane;
  readonly pull: OpenPull;
  readonly base: string;
};

export type CiIo = {
  /** Starts a merge lane for `request`; `ok` false with the reason when it cannot (HOLD, no worktree, launch error). */
  readonly launch: (deps: FlowDeps, request: MergeLaneRequest) => Promise<{ readonly ok: boolean; readonly detail: string }>;
  /** Called after each CI_MERGED (a merge the supervisor made and read back), with the base it merged into. */
  readonly merged?: (pull: OpenPull, base: string) => Promise<void>;
  /** Waits between reads of a PR whose mergeability GitHub is still computing; absent re-reads at once. */
  readonly pause?: (ms: number) => Promise<void>;
};

/** A merge GitHub refused this many times stops retrying and goes to the lead as OPERATION_FAILED. */
export const MERGE_ATTEMPTS = 3;

export { MERGEABILITY_PAUSE_MS, MERGEABILITY_READS };

/**
 * How long after its claim a PR with no checks, in a repo with no CI workflow, waits for the first check of an outside
 * service. Such services (secret scanners, preview deploys) usually add theirs within seconds of the push.
 */
export const LATE_CHECKS_MS = 5 * 60_000;

const NO_CHECKS = "no checks";
const NO_CHECKS_HINT = "the supervisor merges only after a green check: add or run its checks, or merge it by hand";

/** Consecutive attempts at one PR head that threw before the lead hears CI_FOLLOW_STUCK. */
export const CI_FOLLOW_STUCK_POLLS = 3;

const short = (sha: string): string => sha.slice(0, 7);
const repoName = (repo: string): string => (repo.split("/")[1] ?? repo).toLowerCase().replace(/[^a-z0-9.-]/g, "-");
const subjectOf = (pull: OpenPull): string => `${pull.repo}#${pull.number}@${pull.sha}`;
/** Queues the message; one superseded earlier whose reason is back at the same head is queued again, with a fresh deadline. */
const requeueLaneMessage = (store: LaneMessageStore, now: number, message: Pick<LaneMessage, "id" | "lane" | "subject" | "text">): LaneMessage => {
  const stored = queueLaneMessage(store, now, message);
  return stored.state === "superseded" ? updateLaneMessage(store, stored, { state: "queued", at: now, blocked: undefined, escalatedAt: undefined }, now) : stored;
};

export const ciMessageId = (pull: OpenPull): string => `ci-${repoName(pull.repo)}-${pull.number}-${short(pull.sha)}`;

/** The merge lane's key: `merge-<repo>-<n>`, shortened to fit LANE_KEY. */
export const mergeLaneKey = (pull: Pick<OpenPull, "repo" | "number">): string => {
  const tail = `-${pull.number}`;
  return `merge-${repoName(pull.repo).slice(0, 60 - 6 - tail.length)}${tail}`;
};

export const rebaseMessageId = (pull: OpenPull): string => `rebase-${repoName(pull.repo)}-${pull.number}-${short(pull.sha)}`;

const rebaseText = (pull: OpenPull, base: string, id: string): string =>
  `[system] ${pull.repo}#${pull.number} conflicts with ${base} at ${short(pull.sha)} (${pull.url}). Your lane is live, so no merge lane is started: rebase your branch onto origin/${base} yourself, resolve every conflict keeping the intent of both sides, run the tests, push with git push --force-with-lease (your own branch only) and claim done again at the new head right away, without waiting for CI. Confirm you got this message: dori report ack ${id}`;

/** A merged PR from the last pass (GitHubEvents.mergedPulls), for closing the issue its lane was bound to. */
type MergedPull = Pick<OpenPull, "repo" | "number" | "url" | "headRepo"> & { readonly branch?: string };

export const MERGE_VERIFY = "merge-verify";

/** `owner/repo#N` (a lane's ghIssue, a close-issue target): repo and number, or undefined when it is not one. */
const parseIssueRef = (ref: string): { readonly repo: string; readonly number: number } | undefined => {
  const m = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(ref.trim());
  return m?.[1] && m[2] ? { repo: m[1], number: Number(m[2]) } : undefined;
};

const ciFailingText = (pull: OpenPull, id: string): string =>
  `[system] CI is failing on ${pull.repo}#${pull.number} at ${short(pull.sha)} (${pull.url}). Read the failing check, fix it, run the repo's own checks locally, push and claim done again at the new head right away; do not wait for CI, the supervisor follows it. Confirm you got this message: dori report ack ${id}`;

/** Why a pane may not receive an autonomous message now; undefined when it may (exists, runs an agent, idle). */
const paneRefusal = (lane: Lane, panes: readonly Pane[] | Error): string | undefined => {
  if (statusOf(lane) === "paused") return "lane paused";
  if (!lane.pane) return "lane has no pane";
  if (panes instanceof Error) return `pane list unreadable: ${panes.message.slice(0, 120)}`;
  const pane = panes.find((p) => p.pane_id === lane.pane);
  const noAgent = agentRefusal(panes, lane.pane);
  if (noAgent || !pane) return noAgent;
  if (pane.agent_status !== "idle" && pane.agent_status !== "done") return `pane ${lane.pane} busy (${pane.agent_status ?? "unknown"})`;
  return undefined;
};

/**
 * Why the lane cannot rebase its own PR now (closed, paused, no pane, pane missing, no agent in it); undefined while it
 * is live, busy or idle. An unreadable pane list counts as live: the rebase message waits, and reaches the lead as
 * LANE_MESSAGE_UNCONFIRMED if it is never confirmed, rather than a second agent being started on the same PR.
 */
export const laneDown = (lane: Lane, panes: readonly Pane[] | Error): string | undefined => {
  const status = statusOf(lane);
  if (status === "closed" || status === "paused") return `lane ${status}`;
  if (!lane.pane) return "lane has no pane";
  if (panes instanceof Error) return undefined;
  const pane = panes.find((p) => p.pane_id === lane.pane);
  if (!pane) return `pane ${lane.pane} missing`;
  if (!pane.agent) return `pane ${lane.pane} runs no agent`;
  return undefined;
};

/**
 * A delivery attempt of the same message this recent, still `attempted`, is taken to be running in another process (the
 * CLI's first attempt, the supervisor's pass): left alone. One older than this was interrupted, and is sent again under
 * its own cmdId (deliver).
 */
export const ATTEMPT_IN_FLIGHT_MS = 2 * 60_000;

/**
 * A failed send's detail (lane-ops.ts LaneOpsError) when no runner answered it: it says nothing about an earlier
 * attempt under the same cmdId, unlike the runner's own refusal.
 */
const SEND_UNANSWERED = /^(?:RUNNER_UNAVAILABLE|RUNNER_OUTDATED|LANE_OP_FAILED) runner=/;

const panesReader = (deps: FlowDeps): ((lane: Lane) => Promise<Pane[] | Error>) => {
  const panes = new Map<string, Promise<Pane[] | Error>>();
  return (lane) => {
    const machine = lane.machine ?? "";
    let hit = panes.get(machine);
    if (!hit) {
      hit = deps.ops.panes(lane.machine).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
      panes.set(machine, hit);
    }
    return hit;
  };
};

/** One delivery attempt of a queued message now (its sender's first try); a refusal leaves it queued for deliverLaneMessages. */
export const deliverLaneMessage = async (deps: FlowDeps, ops: OperationStore, messages: LaneMessageStore, lane: Lane, message: LaneMessage): Promise<LaneMessage> =>
  message.state === "queued" ? deliver(deps, ops, messages, lane, message, panesReader(deps)) : message;

/**
 * The first attempt of a just-queued direct owner message: the same guards as deliverLaneMessages (an open lane, and,
 * for a decision answer, decisionDeliveryRefusal: only the asking session, only the newest live revision). A refusal or failure
 * leaves the message queued; the regular pass decides it (supersedes a refused one, retries or escalates the rest).
 */
export const deliverDecisionAnswerNow = async (deps: FlowDeps, ops: OperationStore, messages: LaneMessageStore, message: LaneMessage): Promise<void> => {
  const lane = await deps.registry.read(message.lane);
  const current = messages.get(message.id);
  if (!lane || statusOf(lane) === "closed" || current?.state !== "queued" || decisionDeliveryRefusal(deps.config.stateDir, current, lane)) return;
  await deliverLaneMessage(deps, ops, messages, lane, current);
};

/**
 * Why a lead steering message waits without being sent: the lane is paused or has no pane. Anything about the pane
 * itself (no live agent, other text in its input line, no prompt) is the runner's to decide when it is sent.
 */
export const OWNER_TAKEOVER_REFUSAL = "owner took over the lane in the web terminal; delivered after the owner releases it";

const steeringRefusal = (lane: Lane): string | undefined =>
  statusOf(lane) === "paused" ? "lane paused" : lane.pane ? undefined : "lane has no pane";

/**
 * Delivers queued lane messages and tells the lead about unconfirmed ones. A message is typed (send-text, then one
 * Enter) only when paneRefusal allows it, as its own operation: an interrupted delivery is sent again under the same
 * cmdId, which its runner never types twice. Anything still queued, or delivered without an ack, `ciConfirmMin` after
 * it was queued is one LANE_MESSAGE_UNCONFIRMED, naming the message and why it was not delivered (the pane's state and
 * the runner's refusal); the message stays queued.
 */
export const deliverLaneMessages = async (deps: FlowDeps, ops: OperationStore, messages: LaneMessageStore, emit: CiEmit): Promise<void> => {
  const panesOf = panesReader(deps);
  for (let message of messages.list({ states: OPEN_MESSAGE_STATES })) {
    const lane = await deps.registry.read(message.lane);
    if (steeringQuestionId(message.id) !== undefined) {
      if (lane && message.state === "queued") await deliver(deps, ops, messages, lane, message, panesOf);
      // Question deadlines and handovers (including missing lanes) replace CI's unconfirmed-message escalation.
      continue;
    }
    if (!lane || statusOf(lane) === "closed") {
      if (message.id.startsWith("owner-msg-")) {
        const reason = lane ? "lane closed" : "lane record gone";
        const text = message.text.replace(/\s+/g, " ").trim();
        // Journal before superseding, like LANE_MESSAGE_UNCONFIRMED below: the journal drops a replay of this id.
        emit(`owner-msg-undelivered:${message.id}`, `OWNER_MESSAGE_UNDELIVERED ${message.lane} ${message.id}: ${reason}; owner text follows: ${text}`);
      }
      updateLaneMessage(messages, message, { state: "superseded", blocked: "lane closed" }, deps.clock.now());
      continue;
    }
    // A direct decision answer is typed only into the session that asked, while it is still the answer to send.
    const refused = message.state === "queued" ? decisionDeliveryRefusal(deps.config.stateDir, message, lane) : undefined;
    if (refused) {
      updateLaneMessage(messages, message, { state: "superseded", blocked: refused }, deps.clock.now());
      continue;
    }
    if (message.state === "queued") message = await deliver(deps, ops, messages, lane, message, panesOf);
    if (message.state === "acked" || message.escalatedAt !== undefined) continue;
    if (deps.clock.now() - message.at < deps.tunables.ciConfirmMin * 60_000) continue;
    const why = message.state === "delivered" ? "delivered but not confirmed" : `not delivered: ${message.blocked ?? "waiting"}`;
    // Journaled before escalatedAt is saved: a crash in between re-emits the same id, which the journal dedupes.
    emit(`lane-message-unconfirmed:${message.id}`, `LANE_MESSAGE_UNCONFIRMED ${message.lane} ${message.id} ${why} after ${deps.tunables.ciConfirmMin} min; about ${message.subject}`);
    updateLaneMessage(messages, message, { escalatedAt: deps.clock.now() }, deps.clock.now());
  }
};

/** One delivery attempt; the owner's words, once they reached the lane, withdraw its claim (owner-withdrawal.ts). */
const deliver = async (...args: Parameters<typeof attemptDelivery>): Promise<LaneMessage> => {
  const message = await attemptDelivery(...args);
  await afterDelivery(args[0], message);
  return message;
};

const attemptDelivery = async (
  deps: FlowDeps, ops: OperationStore, messages: LaneMessageStore, lane: Lane, message: LaneMessage, panesOf: (lane: Lane) => Promise<Pane[] | Error>,
): Promise<LaneMessage> => {
  const now = deps.clock.now();
  const questions = steeringQuestionId(message.id) === undefined ? undefined : new OwnerQuestions(messages);
  const questionRefusal = () => questions?.deliveryRefusal(message.id, questionServer(deps.tunables.toodoWriter.url), lane);
  const noQuestion = questionRefusal();
  if (noQuestion) {
    const current = messages.get(message.id) ?? message;
    return current.state !== "queued" ? current : updateLaneMessage(messages, current, { state: "superseded", blocked: noQuestion }, now);
  }
  // A web-manual lane is human-driven: no queued message (steering, notice, CI or rebase) is ever typed into it, only
  // what its owner wrote in its conversation, when it takes that. A lane its owner took over keeps its messages queued,
  // and the first pass after the release delivers them.
  const owner = takesOwnerInput(lane) && message.subject === ownerTextSubject(message.id);
  const refusal = lane.webManual && !owner ? "web-manual lane, driven by its owner"
    : lane.ownerTakeover ? OWNER_TAKEOVER_REFUSAL
    : message.whileWorking ? steeringRefusal(lane) : paneRefusal(lane, await panesOf(lane));
  if (refusal) return refusal === message.blocked ? message : updateLaneMessage(messages, message, { blocked: refusal }, now);
  const spec: OperationSpec = { lane: lane.key, action: "lane-message", target: message.id };
  const inFlight = ops.get(operationId(spec));
  const interruptedMs = inFlight?.state === "attempted" ? now - inFlight.updatedAt : undefined;
  if (interruptedMs !== undefined && interruptedMs < ATTEMPT_IN_FLIGHT_MS) return message;
  // Unlike perform, a send can finish without a verdict. Keep the durable attempt open in that case: settling
  // even briefly and then restoring it would lose the message if the supervisor stopped between the writes.
  let op = inFlight ?? plan(ops, now, spec);
  let refused: string | undefined;
  let pending = false;
  let unconfirmed = false;
  let answeredOnScreen = false;
  let command: LaneCommandRun | undefined;
  const ownerText = message.subject === ownerTextSubject(message.id);
  const send = () => {
    refused = undefined;
    // An answer to the lane's own question tool closes its open call in omo; the text is steered only as a fallback.
    const answer = decisionQuestionAnswer(deps.config.stateDir, messages, message);
    return deps.ops.send(lane, message.text, {
      mode: "verified", inputCheck: true, cmdId: `op:${op.id}:${op.attempts}`,
      onFailed: (detail) => { refused = detail; },
      onPending: () => { pending = true; },
      onAnsweredOnScreen: () => { answeredOnScreen = true; },
      ...(ownerText && isLaneCommandText(message.text) ? { command: true, onCommand: (run) => { command = run; } } : {}),
      ...(owner ? { owner: true } : {}),
      // A late answer queued to wait behind another prompt carries one only once the lane asked its question again.
      ...(message.refuseWhileAsking && !answer ? { refuseWhileAsking: true } : {}), ...(answer ? { answer } : {}),
    });
  };
  const settle = (state: Operation["state"], detail: string) => {
    op = settleOperation(ops, deps.clock.now(), op.id, state, detail)!;
  };
  // A replay uses the original cmdId while the runner still keeps its records. Only a definite refusal permits
  // a new attempt. An ack that raced either call is stronger evidence than the runner's verdict.
  if (interruptedMs !== undefined) {
    const delivery = interruptedMs < COMMAND_RETENTION_MS ? await send() : "unconfirmed";
    if (messages.get(message.id)?.state === "acked") settle("verified", "lane acknowledged");
    else if (pending) return messages.get(message.id) ?? message;
    else if (delivery === "failed" && refused !== undefined && SEND_UNANSWERED.test(refused)) {
      const current = messages.get(message.id) ?? message;
      const blocked = `interrupted delivery not settled yet: ${refused.replace(/\s+/g, " ").slice(0, 240)}`;
      return current.blocked === blocked ? current : updateLaneMessage(messages, current, { blocked }, deps.clock.now());
    } else if (delivery === "failed") settle("failed", refused ?? "runner refused delivery");
    else if (delivery === "unconfirmed") settle("ambiguous", "interrupted delivery not confirmed");
    else settle("verified", "runner confirmed delivery");
  }
  if (op.state === "planned" || op.state === "failed") {
    const lostQuestion = questionRefusal();
    if (!lostQuestion && messages.get(message.id)?.state === "queued") {
      op = { ...op, state: "attempted", attempts: op.attempts + 1, updatedAt: deps.clock.now(), detail: "attempted" };
      ops.put(op);
      const delivery = await send();
      if (messages.get(message.id)?.state === "acked") settle("verified", "lane acknowledged");
      else if (pending) return messages.get(message.id) ?? message;
      else if (delivery === "failed") settle("failed", refused ?? "the runner could not deliver the text");
      else {
        unconfirmed = delivery === "unconfirmed";
        settle("verified", unconfirmed ? "typed, not confirmed in the pane" : "runner confirmed delivery");
      }
    }
  }
  const current = messages.get(message.id) ?? message;
  if (current.state === "acked" || (questions && current.state === "superseded")) return current;
  const lostQuestion = questionRefusal();
  if (lostQuestion) return updateLaneMessage(messages, current, { state: "superseded", blocked: lostQuestion }, deps.clock.now());
  if (op.state === "verified") {
    // Neither a choice keyed into the question tool nor the owner's own words carry an instruction to report ack.
    const confirmed = answeredOnScreen || ownerText;
    const at = deps.clock.now();
    return updateLaneMessage(messages, current, {
      state: confirmed ? "acked" : "delivered", deliveredAt: at, blocked: undefined, failingSince: undefined,
      ...(confirmed ? { ackedAt: at } : {}), ...(unconfirmed ? { unconfirmed } : {}), ...(command ? { command } : {}),
    }, at);
  }
  const panes = await panesOf(lane);
  const status = panes instanceof Error ? "status unreadable" : (panes.find((p) => p.pane_id === lane.pane)?.agent_status ?? "not listed");
  const where = `pane ${lane.pane ?? "-"} ${status}`;
  const ambiguous = op.state === "ambiguous";
  const blocked = ambiguous
    ? "an interrupted delivery may or may not have been typed; not retyped"
    : `send failed (${where}): ${(refused ?? op.detail).replace(/\s+/g, " ").slice(0, 240)}`;
  // A definite send failure starts (or continues) the message's run of failures, which decision answers hand over on. A
  // question prompt ends the run: the lane was reached and waits on someone, so the answer stays queued for it.
  const failing = (m: LaneMessage): Partial<LaneMessage> => {
    if (refused?.includes("RUNNER_LANE_ASKING")) return { blocked, failingSince: undefined };
    return ambiguous || m.failingSince !== undefined ? { blocked } : { blocked, failingSince: deps.clock.now() };
  };
  if (questions) {
    const latest = messages.get(message.id) ?? current;
    if (latest.state !== "queued") return latest;
    const lost = questionRefusal();
    if (lost) return updateLaneMessage(messages, latest, { state: "superseded", blocked: lost }, deps.clock.now());
  }
  return updateLaneMessage(messages, current, failing(current), deps.clock.now());
};

type PrView = {
  readonly state?: string;
  readonly baseRefName?: string;
  readonly headRefOid?: string;
  readonly isDraft?: boolean;
  readonly mergeable?: string;
  readonly mergeStateStatus?: string;
  readonly statusCheckRollup?: readonly RollupCheck[];
  readonly mergeCommit?: { readonly oid?: string } | null;
  readonly isCrossRepository?: boolean;
};

const viewPull = async (deps: FlowDeps, pull: Pick<OpenPull, "repo" | "number">, checks = true): Promise<PrView> => {
  const r = await deps.github.pull(pull.repo, pull.number, { checks });
  GitHubAuthError.check(r);
  if (!r.ok) throw new Error(`GitHub pull read ${pull.repo}#${pull.number}${githubFailure(r)}: ${r.error}`);
  return r.value;
};

/** The HTTP status of a failed GitHub API call, else its transport code, for an error line. */
const githubFailure = (r: { readonly code: number; readonly status?: number }): string =>
  r.status !== undefined ? ` HTTP ${r.status}` : r.code ? ` code ${r.code}` : "";

const CHECK_OK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** mergeGate `wait` reasons that no further CI run clears at the same head: a person has to act. */
const stuckWait = (why: string): boolean => why === NO_CHECKS || why === "draft" || why === "every check skipped or neutral" || why.startsWith("mergeable ");

/**
 * Whether a lane that has not claimed this PR at its head is stuck on its merge rather than still working: a lane told
 * not done, or claimed at another head, waits for a merge that will not come; a working lane only when its Done names
 * this PR as merged (it may be waiting for that merge instead of claiming). A paused lane is left alone.
 */
const waitsOnMerge = (lane: Lane, pull: Pick<OpenPull, "repo" | "number">): boolean => {
  const status = statusOf(lane);
  if (status === "paused") return false;
  if (status !== "working") return true;
  return splitDone(lane.done).some((part) => {
    try {
      const s = parseSignal(part);
      return s.kind === "merged" && s.repo.toLowerCase() === pull.repo.toLowerCase() && s.n === String(pull.number);
    } catch { return false; }
  });
};

/**
 * What a fresh read of the PR allows: `merge` only when it is open, into `base` (never main), still at `sha`, from a
 * branch of its own repo (never a fork), not a draft, every check finished green and GitHub calls it MERGEABLE and CLEAN; `conflict` when GitHub reports a
 * conflict; `wait` (with why) otherwise. Each check is judged by its newest run (check-rollup.ts). Green needs at least
 * one check that passed: a rollup of only SKIPPED or NEUTRAL checks is treated like no checks at all. `unchecked` lets a
 * PR with no checks at all pass (CiFollowUp.uncheckedHold decides when); every other rule still holds.
 */
export const mergeGate = (view: PrView, sha: string, base: string, unchecked = false): { readonly verdict: "merge" | "conflict" | "wait"; readonly why: string } => {
  if (view.state !== "OPEN") return { verdict: "wait", why: `state ${view.state ?? "unknown"}` };
  if (view.baseRefName === "main" || view.baseRefName !== base) return { verdict: "wait", why: `base ${view.baseRefName ?? "unknown"} is not ${base}` };
  if (view.headRefOid !== sha) return { verdict: "wait", why: `head moved to ${short(view.headRefOid ?? "unknown")}` };
  if (view.isCrossRepository !== false) return { verdict: "wait", why: "head is not a branch of this repo" };
  if (view.isDraft) return { verdict: "wait", why: "draft" };
  if (view.mergeable === "CONFLICTING" || view.mergeStateStatus === "DIRTY") return { verdict: "conflict", why: `mergeable ${view.mergeable} state ${view.mergeStateStatus}` };
  const checks = latestChecks(view.statusCheckRollup ?? []);
  if (!checks.length && !unchecked) return { verdict: "wait", why: NO_CHECKS };
  const red = checks.filter((c) => c.__typename === "StatusContext" ? c.state !== "SUCCESS" : c.status !== "COMPLETED" || !CHECK_OK.has(c.conclusion ?? ""));
  if (red.length) return { verdict: "wait", why: `${red.length} check(s) not green` };
  if (checks.length && !checks.some((c) => c.__typename === "StatusContext" || c.conclusion === "SUCCESS")) return { verdict: "wait", why: "every check skipped or neutral" };
  if (view.mergeable !== "MERGEABLE" || view.mergeStateStatus !== "CLEAN") return { verdict: "wait", why: `mergeable ${view.mergeable} state ${view.mergeStateStatus}` };
  return { verdict: "merge", why: checks.length ? "green and clean" : "no checks expected and clean" };
};

/**
 * Whether the lane has claimed done for exactly this PR at exactly this head: its done claim (`dori claim-done` or a
 * remote `done` report) recorded the PR's number and head SHA (done-flow.ts claimBindings). A lane that never claimed,
 * pushed after its claim, or claimed before this binding was recorded is not merged; commit dates are never trusted.
 */
export const claimGate = (lane: Lane, pull: Pick<OpenPull, "repo" | "number" | "sha">): { readonly ok: boolean; readonly why: string } => {
  const status = statusOf(lane);
  if (status !== "done-claimed" && status !== "verified-done") return { ok: false, why: `lane is ${status}, no done claim` };
  const bound = (lane.claim?.pulls ?? []).find((p) => p.repo.toLowerCase() === pull.repo.toLowerCase() && p.number === pull.number);
  if (!bound) return { ok: false, why: `the done claim recorded no head for ${pull.repo}#${pull.number}` };
  return bound.sha === pull.sha ? { ok: true, why: "claimed at this head" } : { ok: false, why: `head ${short(pull.sha)} is not the claimed ${short(bound.sha)}` };
};

const observedMerge = (view: PrView): Observed => (view.state === "MERGED" ? "done" : view.state === "OPEN" || view.state === "CLOSED" ? "not-done" : "unknown");

/** Keeps local actions and deadlines moving even when the PR snapshot is unchanged. */
export class CiFollowUp {
  readonly ops: OperationStore;
  readonly messages: LaneMessageStore;
  /** Targets a fresh read refused for a reason no later pass changes at the same SHA (wrong base): not re-read. */
  private readonly settled = new Set<string>();
  /** Subjects of this pass's conflicting PRs whose live lane was asked to rebase; any other rebase message is stale. */
  private rebasing = new Set<string>();
  /** Subjects (PR at a head) this process saw stalled, with when it first saw it; dropped once a pass sees it move. */
  private readonly stalls = new Map<string, { readonly since: number; alerted: boolean; why: string; hint: string }>();
  private stalledNow = new Set<string>();
  /** Failed attempts and the age of the first failure, so a quiet PR can still reach the lead. */
  private readonly failures = new Map<string, { count: number; alerted: boolean; since: number; why: string }>();
  private readonly decisions = new Map<string, { readonly version: string; readonly paused: boolean }>();
  private readonly waitingForTurn = new Set<string>();
  private readonly reportedMerges = new Set<string>();
  /** The delivery pass in progress: a GitHub pass and the supervisor's own pass never run at once. */
  private delivering: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: FlowDeps, private readonly review: CiReview, private readonly io: CiIo = defaultCiIo,
    stores?: { readonly ops: OperationStore; readonly messages: LaneMessageStore },
  ) {
    this.ops = stores?.ops ?? deps.operations ?? openOperations(deps.config);
    this.messages = stores?.messages ?? openLaneMessages(deps.config);
  }

  close(): void {
    if (!this.deps.operations) this.ops.close();
    this.messages.close();
  }

  async tick(pulls: readonly OpenPull[], emit: CiEmit, merged: readonly MergedPull[] = [],
    refreshed?: ReadonlySet<string>): Promise<void> {
    await this.follow(pulls, emit, refreshed);
    await this.closeIssues(merged, emit);
    await this.settleMerges(merged, emit);
    await this.verifyMerges(merged, emit);
    await this.deliver(emit);
  }

  /** Delivers the queued lane messages (CI, rebase and lead steering) once, after any pass still running. */
  deliver(emit: CiEmit): Promise<void> {
    const pass = this.delivering.then(() => deliverLaneMessages(this.deps, this.ops, this.messages, emit));
    this.delivering = pass.catch(() => {});
    return pass;
  }

  /** One immediate attempt at a direct owner message (deliverDecisionAnswerNow), after any delivery pass still running. */
  deliverDecisionAnswer(message: LaneMessage): Promise<void> {
    const attempt = this.delivering.then(() => deliverDecisionAnswerNow(this.deps, this.ops, this.messages, message));
    this.delivering = attempt.catch(() => {});
    return attempt;
  }

  /**
   * The open lane of each same-repo PR (`repo#n`, repo lowercased): its Done signal names it, or a lane worktree has its
   * branch. A fork PR (sameRepoHead false) has no lane, so it gets no CI message, merge, merge lane or issue close.
   */
  private async owners(pulls: readonly (Pick<OpenPull, "repo" | "number" | "headRepo"> & { readonly branch?: string })[], unresolved?: Set<string>): Promise<Map<string, Lane>> {
    const owner = new Map<string, Lane>();
    if (!pulls.length) return owner;
    // Oldest lane first: the lane that opened the PR keeps its operations even after a merge lane joins it.
    // A web-manual lane owns no PR: the supervisor never CI-follows, merges or messages for it.
    const lanes = (await this.deps.registry.open()).filter((l) => statusOf(l) !== "closed" && !l.webManual).sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.key.localeCompare(b.key));
    for (const lane of lanes) {
      for (const [repo, targets] of await githubTargets([lane], this.deps.ops, unresolved)) {
        for (const pull of pulls) {
          if (pull.repo.toLowerCase() !== repo || !sameRepoHead(pull) || !(targets.numbers.has(pull.number) || (pull.branch !== undefined && targets.branches.has(pull.branch)))) continue;
          const key = `${repo}#${pull.number}`;
          if (!owner.has(key)) owner.set(key, lane);
        }
      }
    }
    return owner;
  }

  private async follow(pulls: readonly OpenPull[], emit: CiEmit, refreshed?: ReadonlySet<string>): Promise<void> {
    const deps = this.deps;
    // Lanes whose runner could not answer this pass may have PRs missing from `owner`, so their messages stay open.
    const unresolved = new Set<string>();
    const owner = await this.owners(pulls, unresolved);
    const failing = new Set<string>();
    this.rebasing = new Set();
    this.stalledNow = new Set();
    // Lowest number first (D4): a claim's PRs into one base are reviewed and merged one at a time, in order.
    const ordered = [...pulls].sort((a, b) => a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) || a.number - b.number);
    const failedNow = new Set<string>();
    const mergeable = new Set<string>();
    for (const pull of ordered) {
      const lane = owner.get(`${pull.repo.toLowerCase()}#${pull.number}`);
      if (!lane) continue;
      // A lane its owner took over is left as it is (no CI message, rebase, merge lane or merge) until the owner releases
      // it; its open messages stay as they are, like those of a lane this pass could not resolve.
      if (lane.ownerTakeover) {
        unresolved.add(lane.key);
        continue;
      }
      try {
        // Planned while the PR is open, so the issue is still closed when the lane closes before the merge.
        const issue = lane.ghIssue ? parseIssueRef(lane.ghIssue) : undefined;
        if (issue) plan(this.ops, deps.clock.now(), { lane: lane.key, action: "close-issue", target: `${issue.repo}#${issue.number}@${pull.repo}#${pull.number}` });
        if (pull.checks === "failing") {
          failing.add(subjectOf(pull));
          requeueLaneMessage(this.messages, deps.clock.now(), { id: ciMessageId(pull), lane: lane.key, subject: subjectOf(pull), text: ciFailingText(pull, ciMessageId(pull)) });
        }
        if (pull.conflicting) await this.conflict(lane, pull, emit);
        else if (pull.checks === "green" || pull.checks === "none") {
          const subject = subjectOf(pull);
          if (pull.checks === "none") {
            const fresh = (await deps.registry.read(lane.key)) ?? lane;
            const { lane: claimed, claim } = await this.claimant(fresh, pull);
            if (!claim.ok) continue;
            if (deps.clock.now() - Date.parse(claimed.claim?.at ?? "") < LATE_CHECKS_MS) {
              this.stall(fresh, pull, NO_CHECKS, NO_CHECKS_HINT, emit);
              continue;
            }
          }
          mergeable.add(subject);
          if (refreshed && !await this.needsGate(lane, pull, refreshed)) {
            const stall = this.stalls.get(subject);
            if (stall) this.stall(lane, pull, stall.why, stall.hint, emit);
            const failure = this.failures.get(subject);
            if (failure) {
              failedNow.add(subject);
              this.failed(lane, pull, failure.why, emit, false);
            }
            continue;
          }
          await this.merge(lane, pull, emit);
        }
      } catch (e) {
        if (e instanceof GitHubAuthError) {
          // Nothing on GitHub announces a repaired sign-in, so the next pass decides this PR again.
          this.decisions.delete(subjectOf(pull));
          emit(`ci-auth:${subjectOf(pull)}`, `HOST_GITHUB ${pull.repo}#${pull.number} ${e.message}`);
        }
        const why = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);
        console.error(`CI_FOLLOW_ERROR ${pull.repo}#${pull.number} ${why}`);
        failedNow.add(subjectOf(pull));
        this.failed(lane, pull, why, emit);
      }
    }
    for (const subject of this.failures.keys()) if (!failedNow.has(subject)) this.failures.delete(subject);
    for (const subject of this.decisions.keys()) if (!mergeable.has(subject)) {
      this.decisions.delete(subject);
      this.waitingForTurn.delete(subject);
    }
    for (const subject of this.stalls.keys()) if (!this.stalledNow.has(subject)) this.stalls.delete(subject);
    // A failing message whose PR moved on (new head, checks no longer failing, merged or closed) is no longer true.
    for (const message of this.messages.list({ states: OPEN_MESSAGE_STATES })) {
      // Supersede only on a positive observation: a lane the pass could not resolve proves nothing about its PR.
      if (unresolved.has(message.lane)) continue;
      if (message.id.startsWith("ci-") && !failing.has(message.subject)) updateLaneMessage(this.messages, message, { state: "superseded", blocked: "CI no longer failing at this head" }, deps.clock.now());
      // A rebase request whose PR moved on, stopped conflicting, or went to a merge lane (its lane went down) is stale.
      if (message.id.startsWith("rebase-") && !this.rebasing.has(message.subject)) updateLaneMessage(this.messages, message, { state: "superseded", blocked: "no longer a conflict for this live lane at this head" }, deps.clock.now());
    }
  }

  /** A claim, a review decision or a resume can make a merge possible without another GitHub event. */
  private async needsGate(lane: Lane, pull: OpenPull, refreshed: ReadonlySet<string>): Promise<boolean> {
    const subject = subjectOf(pull);
    const ref = `${pull.repo.toLowerCase()}#${pull.number}`;
    const { lane: claimant, claim } = await this.claimant(lane, pull);
    const paused = readMergePause(this.deps.config.stateDir) !== undefined;
    const version = JSON.stringify([
      claimant.key, claimVersion(claimant.claim), statusOf(claimant), claimant.ownerTakeover,
      this.deps.config.ciMergeBase, this.review.decisionVersion?.(pull.repo, pull.number),
    ]);
    const previous = this.decisions.get(subject);
    this.decisions.set(subject, { version, paused });
    if (refreshed.has(ref)) {
      this.settled.delete(subject);
      return true;
    }
    if (!claim.ok) return false;
    if (previous?.version !== version || (previous.paused && !paused)) return true;
    return this.waitingForTurn.has(subject) && Boolean(claimant.claim?.pulls?.some((p) =>
      p.number < pull.number && p.repo.toLowerCase() === pull.repo.toLowerCase()
        && refreshed.has(`${p.repo.toLowerCase()}#${p.number}`)));
  }

  /**
   * Closes the GitHub issue of every planned `close-issue` operation whose PR the last pass saw merged, once a fresh
   * read of the PR confirms it MERGED into `ciMergeBase`. Read back the issue state after commenting and closing.
   * An issue already closed is verified without a comment; a PR merged elsewhere leaves the row planned.
   */
  private async closeIssues(merged: readonly MergedPull[], emit: CiEmit): Promise<void> {
    const deps = this.deps;
    const { github } = deps;
    const base = deps.config.ciMergeBase;
    const mergedBy = new Map(merged.map((p) => [`${p.repo.toLowerCase()}#${p.number}`, p]));
    const rows = this.ops.list({ states: ["planned", "attempted", "failed"] }).filter((op) => op.action === "close-issue");
    for (const row of rows) {
      const [issueRef = "", pullRef = ""] = row.target.split("@");
      const issue = parseIssueRef(issueRef);
      const pull = mergedBy.get(pullRef.toLowerCase());
      if (!issue || !pull || this.settled.has(row.id)) continue;
      try {
        let auth: GitHubAuthError | undefined;
        const readBack: ReadBack = async () => {
          const r = await github.issueState(issue.repo, issue.number);
          if (!r.ok) {
            auth = GitHubAuthError.from(r);
            if (auth) emit(`ci-auth:${row.id}`, `HOST_GITHUB ${issueRef} ${auth.message}`);
            return "unknown";
          }
          const state = r.value.state;
          return state === "CLOSED" ? "done" : state === "OPEN" ? "not-done" : "unknown";
        };
        const spec: OperationSpec = { lane: row.lane, action: row.action, target: row.target };
        const op = await this.settle(spec, readBack);
        if (op?.state !== "planned" && op?.state !== "failed") continue;
        if (op.state === "failed" && op.attempts >= MERGE_ATTEMPTS) {
          emit(`ci-issue-failed:${op.id}`, `OPERATION_FAILED ${op.id} issue close refused ${op.attempts} times: ${op.detail}; close ${issueRef} by hand`);
          continue;
        }
        const view = await viewPull(deps, pull, false);
        if (view.state !== "MERGED") continue;
        if (view.baseRefName !== base) {
          this.settled.add(row.id);
          continue;
        }
        const sha = view.mergeCommit?.oid ?? "unknown";
        const comment = `Closed by dori: ${pull.repo}#${pull.number} (lane ${row.lane}) is merged into ${base} as ${sha}. ${pull.url}`;
        const done = await perform(this.ops, deps.clock.now, spec, async () => {
          if (auth) return { ok: false, detail: auth.message };
          const closed = await github.closeIssue(issue.repo, issue.number, comment);
          if (!closed.ok) {
            const failure = GitHubAuthError.from(closed);
            if (failure) emit(`ci-auth:${row.id}`, `HOST_GITHUB ${issueRef} ${failure.message}`);
          }
          return { ok: closed.ok, detail: closed.ok ? "" : `${githubFailure(closed).trim()} ${closed.error}`.trim() };
        }, readBack);
        // An issue someone already closed is verified quietly; only a close this pass made is reported.
        if (done.op.state === "verified" && done.ran) emit(`ci-issue-closed:${done.op.id}`, `CI_ISSUE_CLOSED ${issueRef} lane=${row.lane} after ${pull.repo}#${pull.number} merged into ${base} merge=${sha} ${pull.url}`);
      } catch (e) {
        if (e instanceof GitHubAuthError) emit(`ci-auth:${row.id}`, `HOST_GITHUB ${pullRef} ${e.message}`);
        console.error(`CI_FOLLOW_ERROR ${row.id} ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /**
   * Settles every `merge` row a killed supervisor left attempted whose PR the last pass saw merged: follow() sees only
   * open PRs. Merged at the row's own head is the supervisor's merge and the row is verified; at another head someone
   * else merged it, and the row goes back to planned. A failed read is tried again on the next pass. The supervisor's
   * merge is reported as one (reportMerge) unless verifyMerges already told the lead of it, or its lane is closed and
   * the merge was attempted OUTCOME_KEEP_MS or longer ago: within that time a late CI_MERGED joins the lane's finish
   * record; past it, it would open a new one and wake the lead for a lane that ended long ago.
   */
  private async settleMerges(merged: readonly MergedPull[], emit: CiEmit): Promise<void> {
    const deps = this.deps;
    for (const row of this.ops.list({ states: ["attempted"] }).filter((op) => op.action === "merge")) {
      const [ref = "", head = ""] = row.target.split("@");
      const found = merged.find((p) => `${p.repo}#${p.number}`.toLowerCase() === ref.toLowerCase());
      if (!found) continue;
      const verify = { lane: row.lane, action: MERGE_VERIFY, target: `${found.repo}#${found.number}` };
      const told = this.ops.get(operationId(verify));
      const lane = await deps.registry.read(row.lane);
      if (!lane) continue;
      const pull: OpenPull = { ...found, sha: head, branch: found.branch ?? "", conflicting: false, checks: "green" };
      try {
        const view = await viewPull(deps, pull, false);
        const own = view.state === "MERGED" && view.headRefOid === head;
        await reconcile(this.ops, deps.clock.now, row, async () => (own ? "done" : "not-done"));
        const stale = statusOf(lane) === "closed" && deps.clock.now() - row.updatedAt >= OUTCOME_KEEP_MS;
        if (!own || stale || (told && FINAL_STATES.has(told.state))) continue;
        const { lane: claimant } = await this.claimant(lane, pull);
        await this.reportMerge(lane, claimant, pull, view.mergeCommit?.oid ?? "unknown", emit);
      } catch (e) {
        if (e instanceof GitHubAuthError) emit(`ci-auth:${row.target}`, `HOST_GITHUB ${ref} ${e.message}`);
        console.error(`CI_FOLLOW_ERROR ${row.id} ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /**
   * Reads back, once, the merge of every merged PR that belongs to an open lane and was not merged by the supervisor (its
   * own merges are read back as CI_MERGED): MERGE_VERIFIED (engine-only) with the base and merge SHA, or MERGE_UNVERIFIED
   * (urgent) when GitHub does not call it merged or the PR read fails MERGE_ATTEMPTS passes in a row. The line is
   * journaled before the row settles: a crash in between re-emits the same id, which the journal dedupes. A PR whose
   * `merge` row settleMerges could not read back yet waits for it.
   */
  private async verifyMerges(merged: readonly MergedPull[], emit: CiEmit): Promise<void> {
    const deps = this.deps;
    const owners = await this.owners(merged);
    for (const pull of merged) {
      const ref = `${pull.repo}#${pull.number}`;
      const lane = owners.get(ref.toLowerCase());
      if (!lane) continue;
      const spec: OperationSpec = { lane: lane.key, action: MERGE_VERIFY, target: ref };
      const existing = this.ops.get(operationId(spec));
      if (existing && FINAL_STATES.has(existing.state)) continue;
      const prefix = `${ref.toLowerCase()}@`;
      if (this.ops.list({ lane: lane.key }).some((op) => op.action === "merge" && (op.state === "verified" || op.state === "attempted") && op.target.toLowerCase().startsWith(prefix))) continue;
      const op = plan(this.ops, deps.clock.now(), spec);
      let view: PrView;
      try { view = await viewPull(deps, pull, false); } catch (e) {
        if (e instanceof GitHubAuthError) emit(`ci-auth:${ref}`, `HOST_GITHUB ${ref} ${e.message}`);
        const why = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);
        const attempts = op.attempts + 1;
        if (attempts < MERGE_ATTEMPTS) {
          this.ops.put({ ...op, attempts, detail: why, updatedAt: deps.clock.now() });
          continue;
        }
        emit(`merge-unverified:${ref}`, `MERGE_UNVERIFIED ${ref} lane=${lane.key} merge could not be read back after ${attempts} tries: ${why} ${pull.url}`);
        settleOperation(this.ops, deps.clock.now(), op.id, "failed", why);
        continue;
      }
      const sha = view.mergeCommit?.oid;
      if (view.state === "MERGED" && sha) {
        emit(`merge-verified:${ref}`, `MERGE_VERIFIED ${ref} into ${view.baseRefName ?? "unknown"} lane=${lane.key} merge=${sha} ${pull.url}`);
        settleOperation(this.ops, deps.clock.now(), op.id, "verified", `merge ${sha}`);
      } else {
        const why = `GitHub reads it ${view.state ?? "unknown"}${sha ? "" : " with no merge commit"}`;
        emit(`merge-unverified:${ref}`, `MERGE_UNVERIFIED ${ref} lane=${lane.key} ${why} ${pull.url}`);
        settleOperation(this.ops, deps.clock.now(), op.id, "failed", why);
      }
    }
  }

  /** Reconciles a row a crash left attempted; returns the row as it now stands (undefined when there is none). */
  private async settle(spec: OperationSpec, readBack: ReadBack): Promise<Operation | undefined> {
    const existing = this.ops.get(operationId(spec));
    return existing?.state === "attempted" ? reconcile(this.ops, this.deps.clock.now, existing, readBack) : existing;
  }

  private async merge(lane: Lane, pull: OpenPull, emit: CiEmit): Promise<void> {
    const deps = this.deps;
    const { github } = deps;
    const base = deps.config.ciMergeBase;
    const target = subjectOf(pull);
    if (this.settled.has(target)) return;
    this.waitingForTurn.delete(target);
    const spec: OperationSpec = { lane: lane.key, action: "merge", target };
    let merged: PrView | undefined;
    const readBack: ReadBack = async () => {
      const view = await viewPull(deps, pull, false);
      if (view.state === "MERGED") merged = view;
      return observedMerge(view);
    };
    let op = await this.settle(spec, readBack);
    if (op?.state === "verified" && this.reportedMerges.has(target)) return;
    // The lane whose claim (and review) the merge rests on: the owner, or the merge lane standing in for it (D12).
    let claimant = lane;
    // A repo outside config `review.repos` merges a claimed green mergeable PR directly: no review job, receipt or record.
    const reviewed = reviewEnabledFor(deps.config, pull.repo);
    if (op?.state === "ambiguous") return;
    if (op?.state === "failed" && op.attempts >= MERGE_ATTEMPTS) {
      emit(`ci-merge-failed:${op.id}`, `OPERATION_FAILED ${op.id} merge refused ${op.attempts} times: ${op.detail}; merge ${pull.url} by hand or fix it`);
      return;
    }
    if (op?.state !== "verified") {
      let view = await viewPull(deps, pull);
      // Merged only once the lane says it is done with this head; read fresh so a claim made since the pass counts.
      const fresh = (await deps.registry.read(lane.key)) ?? lane;
      const { lane: claimed, claim } = await this.claimant(fresh, pull);
      // Nothing merges while the owner has taken over the lane the merge rests on; a later pass merges after release.
      if (fresh.ownerTakeover || claimed.ownerTakeover) return;
      if (claim.ok) view = await this.computedView(pull, view);
      let gate = mergeGate(view, pull.sha, base);
      if (gate.why === NO_CHECKS && claim.ok && pull.checks === "none") {
        const hold = await this.uncheckedHold(pull, base);
        if (hold) {
          this.stall(fresh, pull, hold.why, hold.hint, emit);
          return;
        }
        // Read again after the lookups above: a check that appeared meanwhile decides the merge.
        view = await this.computedView(pull, await viewPull(deps, pull));
        gate = mergeGate(view, pull.sha, base, true);
      }
      if (gate.verdict === "conflict") return this.conflict(lane, pull, emit);
      if (gate.verdict === "wait") {
        // A check that came after the snapshot may finish with no GitHub event, so the next pass reads it again.
        if (pull.checks === "none" && claim.ok && view.statusCheckRollup?.length) this.decisions.delete(target);
        if (gate.why.startsWith("base ")) {
          if (pull.checks === "none" && claim.ok) this.stall(fresh, pull, NO_CHECKS, NO_CHECKS_HINT, emit);
          else this.settled.add(target);
        } else if (claim.ok && stuckWait(gate.why)) this.stall(fresh, pull, gate.why, "claimed at this head, but the supervisor cannot merge it as it stands: fix its checks, review or draft state, or merge it by hand", emit);
        return;
      }
      if (!claim.ok) {
        if (waitsOnMerge(fresh, pull)) this.stall(fresh, pull, claim.why, "green and clean, but the supervisor merges only a lane that claimed done at this head: have the lane claim again, or merge it by hand", emit);
        return;
      }
      // D9: a reviewer pass for exactly this snapshot, else the review job is (re)started and the merge waits. The
      // claimed lane is the job's author; the criteria (G1) come from the owner lane's brief even when a merge lane stands
      // in for it (D2), and the job's intake reuses the criteria it was started with.
      if (reviewed) {
        const observed = await this.review.observeSnapshot(pull, fresh);
        const approval = await this.review.approval(claimed, pull, observed);
        if (!approval.approved) {
          const result = await this.review.ensureJob(claimed, pull, observed, emit);
          if (result.kind === "waiting") this.waitingForTurn.add(target);
          return;
        }
        // Final base re-read: a base tip that only moved on keeps the approval (the reviewed diff is the same; GitHub's
        // clean state above covers conflicts). A merge base that changed since the approval makes it stale; a later
        // pass reviews the new snapshot and classifies an exemption again instead of starting a review now (T6).
        const now = await this.review.observeSnapshot(pull, fresh);
        if (now.snapshot.mergeBaseSha !== ("exempt" in approval ? approval.exempt.mergeBaseSha : approval.receipt.mergeBaseSha)) {
          if (!("exempt" in approval)) await this.review.ensureJob(claimed, pull, now, emit);
          return;
        }
      }
      // The rollback switch (merge-pause.ts), read fresh each pass: the gate above ran (review jobs and receipts go on),
      // but nothing merges while it is on. After resume a later pass merges only through this whole gate again.
      const paused = readMergePause(deps.config.stateDir);
      if (paused) {
        emit(`merge-paused:${paused.since}:${target}`, `MERGE_PAUSED ${pull.repo}#${pull.number} lane=${claimed.key} head=${short(pull.sha)} ${mergePausedText(paused)}; ${reviewed ? "approved" : "mergeable"} but not merged until dori merge resume ${pull.url}`);
        return;
      }
      // The reads above can outlast the claim: right before the merge it must still stand, with no owner message on its
      // way to the lane and the lane not back at work. Nothing on GitHub announces the end of a hold, so the next pass
      // asks again.
      const hold = await claimHold(deps, claimed);
      if (hold) {
        this.decisions.delete(target);
        if (hold !== "moved") this.stall(fresh, pull, hold, "claimed at this head, but the supervisor merges only once the lane is idle and has every message of the owner: read its pane", emit);
        return;
      }
      claimant = claimed;
      // pull.sha is the head the claim recorded (claimGate) and the fresh read saw (mergeGate): GitHub merges no other.
      let headMoved = false;
      ({ op } = await perform(this.ops, deps.clock.now, spec, async () => {
        const r = await github.mergePull(pull.repo, pull.number, pull.sha);
        if (r.ok) return { ok: r.value.merged, detail: r.value.merged ? "" : r.value.message };
        const auth = GitHubAuthError.from(r);
        if (auth) emit(`ci-auth:${target}`, `HOST_GITHUB ${pull.repo}#${pull.number} ${auth.message}`);
        headMoved = r.status === 409;
        return { ok: false, detail: `${githubFailure(r).trim()} ${r.error}`.trim() };
      }, readBack));
      if (headMoved && op.state === "failed") {
        // Never retried at this head: the row counts as exhausted, so later passes and a restart only repeat this
        // line's id.
        op = { ...op, attempts: Math.max(op.attempts, MERGE_ATTEMPTS) };
        this.ops.put(op);
        emit(`ci-merge-failed:${op.id}`, `OPERATION_FAILED ${op.id} merge refused: the head moved past the claimed ${short(pull.sha)}; not retried: ${op.detail}; the lane claims again at its new head ${pull.url}`);
      }
      if (op.state !== "verified") {
        if (op.state === "failed") this.decisions.delete(target);
        return;
      }
    }
    const sha = merged?.mergeCommit?.oid ?? (await viewPull(deps, pull, false).catch(() => undefined))?.mergeCommit?.oid ?? "unknown";
    await this.reportMerge(lane, claimant, pull, sha, emit);
  }

  /** What follows a merge the supervisor made, once read back: CI_MERGED, the merged hook and the review's records. */
  private async reportMerge(lane: Lane, claimant: Lane, pull: OpenPull, sha: string, emit: CiEmit): Promise<void> {
    const base = this.deps.config.ciMergeBase;
    const target = subjectOf(pull);
    emit(`ci-merged:${target}`, `CI_MERGED ${pull.repo}#${pull.number} into ${base} lane=${lane.key} head=${short(pull.sha)} merge=${sha} ${pull.url}`);
    await this.io.merged?.(pull, base);
    this.reportedMerges.add(target);
    if (sha === "unknown" || !reviewEnabledFor(this.deps.config, pull.repo)) return;
    // The owner lane's review status shows the merge (review-status.ts); a failed record only costs that line.
    try { this.review.recordMerge?.(lane, pull, sha); } catch (e) {
      console.error(`CI_FOLLOW_ERROR ${pull.repo}#${pull.number} merge record: ${e instanceof Error ? e.message : String(e)}`);
    }
    // D10: a merge whose base no longer has the approved merge base with the head is reported once; never reverted.
    try { await this.review.recordBaseRace(claimant, pull, sha, emit); } catch (e) {
      console.error(`CI_FOLLOW_ERROR ${pull.repo}#${pull.number} base race check: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Why a claimed PR with no checks must wait for one, or undefined when none is expected: its repo has no active
   * Actions workflow, and no recent PR into `base` got a check from an outside service, which may still be on its way.
   * A fact that cannot be read holds the merge, and the next pass reads it again.
   */
  private async uncheckedHold(pull: OpenPull, base: string): Promise<{ readonly why: string; readonly hint: string } | undefined> {
    const unread = (what: string) => {
      this.decisions.delete(subjectOf(pull));
      return { why: `${NO_CHECKS} and ${what} could not be read`, hint: "the supervisor merges a PR without checks only when it knows none is expected: fix its GitHub access, or merge it by hand" };
    };
    const hasCi = await readRepoHasCi(pull.repo, this.deps.github);
    if (hasCi === undefined) return unread("whether the repo has CI");
    if (hasCi) return { why: NO_CHECKS, hint: NO_CHECKS_HINT };
    const outside = await this.deps.github.hasOutsideChecks(pull.repo, base, pull.number);
    if (!outside.ok) return unread("the checks of its recent PRs");
    return outside.value
      ? { why: NO_CHECKS, hint: "the repo has no CI workflow, but an outside service checked its recent PRs: see why it has not checked this one, or merge it by hand" }
      : undefined;
  }

  /** `view` once GitHub has computed its mergeability, re-reading up to MERGEABILITY_READS times; the last read otherwise. */
  private async computedView(pull: OpenPull, view: PrView): Promise<PrView> {
    for (let read = 1; read < MERGEABILITY_READS && view.state === "OPEN" && (view.mergeable === "UNKNOWN" || view.mergeStateStatus === "UNKNOWN"); read++) {
      await this.io.pause?.(MERGEABILITY_PAUSE_MS);
      view = await viewPull(this.deps, pull);
    }
    return view;
  }

  /**
   * The lane whose done claim binds `pull` at its head: the owner when its claim does, else the open merge lane of the PR
   * when its claim does (D12); otherwise the owner with its refusal.
   */
  private async claimant(owner: Lane, pull: OpenPull): Promise<{ readonly lane: Lane; readonly claim: { readonly ok: boolean; readonly why: string } }> {
    const claim = claimGate(owner, pull);
    const key = mergeLaneKey(pull);
    if (claim.ok || owner.key === key) return { lane: owner, claim };
    const merging = await this.deps.registry.read(key);
    const stands = merging ? claimGate(merging, pull) : undefined;
    return merging && stands?.ok ? { lane: merging, claim: stands } : { lane: owner, claim };
  }

  /**
   * Records this pass's stall of `pull`; once it has lasted `mergeStallMin` the lead hears MERGE_STALLED, once per PR
   * head in this process (the journal dedupes the same id after a restart).
   */
  private stall(lane: Lane, pull: OpenPull, why: string, hint: string, emit: CiEmit): void {
    const subject = subjectOf(pull);
    this.stalledNow.add(subject);
    const now = this.deps.clock.now();
    const seen = this.stalls.get(subject) ?? { since: now, alerted: false, why, hint };
    seen.why = why;
    seen.hint = hint;
    this.stalls.set(subject, seen);
    const min = this.deps.tunables.mergeStallMin;
    if (seen.alerted || now - seen.since < min * 60_000) return;
    seen.alerted = true;
    emit(`merge-stalled:${subject}`, `MERGE_STALLED ${pull.repo}#${pull.number} lane=${lane.key} head=${short(pull.sha)} ${why} for ${min}+ min: ${hint} ${pull.url}`);
  }

  /**
   * Count actual failures only. A pass without a read checks the elapsed deadline instead.
   */
  private failed(lane: Lane, pull: OpenPull, why: string, emit: CiEmit, attempted = true): void {
    const subject = subjectOf(pull);
    const now = this.deps.clock.now();
    const seen = this.failures.get(subject) ?? { count: 0, alerted: false, since: now, why };
    this.failures.set(subject, seen);
    if (attempted) seen.count++;
    seen.why = why;
    const seconds = (CI_FOLLOW_STUCK_POLLS - 1) * this.deps.tunables.githubPollSeconds;
    if (seen.alerted || (seen.count < CI_FOLLOW_STUCK_POLLS && now - seen.since < seconds * 1_000)) return;
    seen.alerted = true;
    const duration = seen.count >= CI_FOLLOW_STUCK_POLLS ? `${seen.count} polls in a row` : `for ${seconds}+ seconds`;
    emit(`ci-follow-stuck:${subject}`, `CI_FOLLOW_STUCK ${pull.repo}#${pull.number} lane=${lane.key} head=${short(pull.sha)} follow-up failed ${duration}: ${why}; the supervisor cannot message, merge or unstick this PR until that is fixed (GitHub access failed, the state store) ${pull.url}`);
  }

  private async conflict(lane: Lane, pull: OpenPull, emit: CiEmit): Promise<void> {
    const deps = this.deps;
    const key = mergeLaneKey(pull);
    // The merge lane itself owns its PR's conflicts; the original lane hands off once.
    if (lane.key === key) return;
    const target = subjectOf(pull);
    const spec: OperationSpec = { lane: lane.key, action: "merge-lane", target };
    const readBack: ReadBack = async () => {
      const found = await deps.registry.read(key);
      return found && statusOf(found) !== "closed" ? "done" : "not-done";
    };
    let op = await this.settle(spec, readBack);
    // A failed hand-off was already told to the lead as CI_CONFLICT; it is not retried at this head.
    if (op?.state === "ambiguous" || op?.state === "failed") return;
    let detail = "";
    let down: string | undefined;
    if (op === undefined || op.state === "planned") {
      // The PR's own lane rebases while it is live; a merge lane beside it would resolve the same conflict twice.
      const merging = await deps.registry.read(key);
      if (merging && statusOf(merging) !== "closed") down = "merge lane already open";
      else {
        const fresh = (await deps.registry.read(lane.key)) ?? lane;
        const panes = fresh.pane ? await deps.ops.panes(fresh.machine).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))) : [];
        down = laneDown(fresh, panes);
        if (down === undefined) {
          const id = rebaseMessageId(pull);
          this.rebasing.add(target);
          requeueLaneMessage(this.messages, deps.clock.now(), { id, lane: lane.key, subject: target, text: rebaseText(pull, deps.config.ciMergeBase, id) });
          return;
        }
      }
      ({ op } = await perform(this.ops, deps.clock.now, spec, async () => {
        const r = await this.io.launch(deps, { key, source: lane, pull, base: deps.config.ciMergeBase });
        detail = r.detail;
        return r;
      }, readBack));
    }
    if (op.state === "verified") {
      emit(`ci-merge-lane:${target}`, `CI_MERGE_LANE ${key} resolves the conflict of ${pull.repo}#${pull.number} (lane ${lane.key}${down ? `: ${down}` : ""}, head ${short(pull.sha)}) ${pull.url}`);
      return;
    }
    emit(`ci-conflict:${target}`, `CI_CONFLICT ${pull.repo}#${pull.number} lane=${lane.key} head=${short(pull.sha)} conflicts with ${deps.config.ciMergeBase} and no merge lane could start: ${(detail || op.detail).replace(/\s+/g, " ").slice(0, 200)}; resolve it or launch one ${pull.url}`);
  }
}

/**
 * The merge lane's brief: resolve, push to the PR branch and claim done right away; the supervisor follows the CI,
 * reviews and merges, and wakes the lane on a failed check.
 */
export const mergeLaneBrief = (request: MergeLaneRequest, worktree: string): string => {
  const { pull, base, source } = request;
  return [
    `Repo ${pull.repo}, PR #${pull.number} (${pull.url}), branch ${pull.branch}, base ${base}.`,
    "",
    "## Task",
    `The supervisor started this merge lane because the PR conflicts with ${base}. Lane ${source.key} owns the change; you only make it mergeable.`,
    `1. Your worktree ${worktree} is a detached checkout of origin/${pull.branch}. Run git fetch origin, merge origin/${base} into it and resolve every conflict, keeping the intent of both sides. Run the repo's tests.`,
    `2. Push to the PR branch: git push origin HEAD:${pull.branch}. Never force-push, never push to ${base} or main.`,
    "3. Right after the push, claim done at the head you pushed: dori claim-done with that head SHA. Do not wait for CI: the supervisor follows it.",
    "4. If a check fails later, the supervisor wakes you: fix it, push and claim done again at the new head. Never merge the PR yourself: the supervisor has it reviewed at the claimed head and merges it once its checks are green. Push nothing after your claim without claiming again.",
    "5. If a conflict needs a product decision, ask the owner with omo's question tool ask_user_question (without that tool, report blocked to the lead) instead of guessing.",
    "",
    "## Done",
    `PR #${pull.number} pushed for merging into ${base}, and dori claim-done made at that head. The supervisor reviews and merges it once its checks are green.`,
    "",
  ].join("\n");
};

/** Launches a merge lane on this host: host guard, a detached worktree of the PR branch, then dori launch. */
export const launchMergeLane = async (deps: FlowDeps, request: MergeLaneRequest): Promise<{ readonly ok: boolean; readonly detail: string }> => {
  const { key, source, pull } = request;
  if (!LANE_KEY.test(key)) return { ok: false, detail: `merge lane key ${key} is not a valid lane key` };
  // The branch name is the PR author's text and reaches git argv: never a fork's, never option-shaped, always a valid ref.
  if (!sameRepoHead(pull)) return { ok: false, detail: `${pull.repo}#${pull.number} has its head in ${pull.headRepo ?? "an unknown repo"}; merge lanes only take same-repo branches` };
  const branch = pull.branch;
  const valid = !branch.startsWith("-") && (await deps.run(["git", "check-ref-format", "--branch", branch])).code === 0;
  if (!valid) return { ok: false, detail: `branch name ${JSON.stringify(branch.slice(0, 80))} of ${pull.repo}#${pull.number} is not a valid branch` };
  if (source.machine) return { ok: false, detail: `lane ${source.key} runs on machine ${source.machine}; merge lanes start on this host only` };
  if (!source.cwd) return { ok: false, detail: `lane ${source.key} has no local checkout to branch from` };
  // The local runner's reported worktree root (it reports config.worktreeRoot unless its runner-config sets one); the
  // config's only while that runner has reported none. The closed-lane sweep (closed-cleanup.ts) uses the same root.
  const root = (deps.runnerWorktreeRoot ?? ((label) => runnerWorktreeRoot(deps.config.stateDir, label)))(machineRunner(undefined)) || deps.config.worktreeRoot;
  if (!root) return { ok: false, detail: "worktreeRoot is not set" };
  const paneCount = async (): Promise<number> => deps.ops.panes().then((panes) => panes.length, () => -1); // the local runner's panes; -1 when unreadable
  const host = canLaunch(await sampleHost(deps.run, diskGuardPath(deps.config), paneCount), deps.config.guard);
  if (!host.ok) return { ok: false, detail: `HOLD ${host.reasons.join(" | ")}` };
  const worktree = join(root, repoName(pull.repo), key);
  if ((await deps.ops.exists(undefined, [worktree]))[0]) return { ok: false, detail: `worktree ${worktree} already exists` };
  const fetched = await deps.ops.git(source, { op: "fetch-branch", root: source.cwd, remote: "origin", branch });
  if (fetched.code !== 0) return { ok: false, detail: `git fetch failed: ${(fetched.err || fetched.out).trim()}` };
  const added = await deps.ops.git(source, { op: "worktree-add", root: source.cwd, path: worktree, ref: `refs/remotes/origin/${branch}` });
  if (added.code !== 0) return { ok: false, detail: `git worktree add failed: ${(added.err || added.out).trim()}` };
  const briefs = join(deps.config.stateDir, "briefs");
  mkdirSync(briefs, { recursive: true });
  const brief = join(briefs, `${key}.md`);
  await Bun.write(brief, mergeLaneBrief(request, worktree));
  // A refused sandbox (or an allowed unsandboxed run) reaches the owner in the source lane's task thread; a notice that
  // could not be posted is logged, since this path returns only a detail line.
  const notice = { key, thread: source.thread, ...(source.task !== undefined ? { task: source.task } : {}), title: source.title };
  const logged = (lines: readonly string[]): void => { for (const line of lines) console.error(line); };
  try {
    // The merge lane serves the source lane's task (or, a merge lane itself, the task it served) without owning it: the
    // source lane completes the task, so a second completion never happens.
    const parentTask = source.task ?? source.parentTask;
    const { startup, notes } = await launchLane(deps, {
      kind: "internal", internal: "merge", key, title: `merge ${pull.repo}#${pull.number} into ${request.base}`, brief, done: `pr ${pull.repo} ${JSON.stringify(branch)}`,
      thread: source.thread, cwd: worktree, shareThread: true, ...(parentTask !== undefined ? { parentTask } : {}),
    });
    logged(await postSkippedNotices(deps, notice, notes));
    return { ok: true, detail: startup };
  } catch (error) {
    if (!(error instanceof StartRefusal)) throw error;
    if (error instanceof SandboxRefusal) logged(await postSandboxNotice(deps, notice, error.message));
    return { ok: false, detail: error.message };
  }
};

export const defaultCiIo: CiIo = { launch: launchMergeLane, pause: (ms) => Bun.sleep(ms) };
