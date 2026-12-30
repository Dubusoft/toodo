/**
 * Watching claimed lanes (done-flow.ts): the claim's preverify and auto report, its settlement, and the watcher
 * tick.
 */
import { type Claim, claimVersion, type Lane, ownerDriven, statusOf, withStatus } from "./registry.ts";
import { GitHubAuthError, type GitHubResult } from "./github-types.ts";
import { iso } from "./run.ts";
import { plan, settleOperation } from "./operations.ts";
import { type Check, parseSignal } from "./signals.ts";
import { readLane, withOperations } from "./flow-io.ts";
import { cleanupPending, closedWorktreeSweep, type PendingCleanup } from "./closed-cleanup.ts";
import { laneAttempt } from "./autopilot.ts";
import { FINAL_REPORT_MARK, OUTCOME_LINE_MAX, reportRule } from "./lane-outcomes.ts";
import { openAsks } from "./auto-report.ts";
import { latestChecks, type RollupCheck } from "./check-rollup.ts";
import type { FlowDeps, Emit } from "./done-flow.ts";
import { EVENT_TEXT_MAX, eventText, machineClose, claimWaitsForLead, claimEventId, blockingWait, objectDone, unpushedIn } from "./done-claim.ts";
import { closedEvent, CLOSE_ACTION, closeId, closeLane, noPrClose, resumeOperations, laneMeta, settleSkipped } from "./done-close.ts";
import { releaseFinalReport, pushClaimClose, finishClosedTask, finishSupervisorClose, laneMerges, mergeConfirmed } from "./done-finish.ts";
import { heldUntil } from "./continuation-end.ts";
import { postsInConversation } from "./conversation-posts.ts";
import { precheckSlots } from "./launch-admission.ts";
import { agentPane, claimHold, watchOwnerWithdrawal } from "./owner-withdrawal.ts";
import { checkMachine, LOCAL_MACHINE } from "./placement.ts";

/**
 * The objection window of a claim that waits for the lead's judgment (claimWaitsForLead); other claims settle at once,
 * and so does a waiting claim once its PR merged (mergeConfirmed) or, with no PR bound, its close is confirmed
 * (noPrConfirmed).
 */
const windowMs = (deps: FlowDeps): number => deps.tunables.closeAfterMin * 60_000;

const CHECK_FAILED = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
type WaitView = {
  readonly state?: string; readonly headRefOid?: string; readonly isDraft?: boolean; readonly mergeable?: string; readonly mergeStateStatus?: string;
  readonly statusCheckRollup?: readonly RollupCheck[];
};

/** The PR's failed checks, judged by each check's newest run (check-rollup.ts): a run a newer one replaced never counts. */
const failedChecks = (view: WaitView) =>
  latestChecks(view.statusCheckRollup ?? []).filter((c) => c.__typename === "StatusContext" ? c.state === "FAILURE" || c.state === "ERROR" : c.status === "COMPLETED" && CHECK_FAILED.has(c.conclusion ?? ""));
type PullView = WaitView & {
  readonly baseRefName?: string; readonly headRefName?: string; readonly url?: string; readonly mergeCommit?: { readonly oid?: string } | null;
};

export const viewPull = async (github: FlowDeps["github"], repo: string, n: number, checks: boolean): Promise<GitHubResult<PullView>> =>
  github.pull(repo, n, checks ? { checks: true } : {});

const conflicting = (view: WaitView): boolean => view.mergeable === "CONFLICTING" || view.mergeStateStatus === "DIRTY";

/** The PR's checks in one word: a failed one wins, then one still running; a PR with no checks reads none, never green. */
const checksWord = (view: WaitView): string => {
  const rollup = latestChecks(view.statusCheckRollup ?? []);
  if (failedChecks(view).length) return "failed";
  if (rollup.some((c) => c.__typename === "StatusContext" ? c.state === "PENDING" || c.state === "EXPECTED" : c.status !== "COMPLETED")) return "pending";
  return rollup.length ? "green" : "none";
};

/** A claimed PR as GitHub reads it now: its state, head, and checks in one word (checksWord); undefined when unread. */
export type ClaimedPullRead = { readonly repo: string; readonly number: number; readonly state: string; readonly head: string; readonly checks: string };

/** Each PR lane `lane`'s claim bound, read live (the read preverifyClaim makes); undefined for a PR that could not be read. */
export const readClaimedPulls = async (deps: Pick<FlowDeps, "run" | "github">, lane: Lane): Promise<(ClaimedPullRead | undefined)[]> => {
  const out: (ClaimedPullRead | undefined)[] = [];
  for (const bound of lane.claim?.pulls ?? []) {
    const r = await viewPull(deps.github, bound.repo, bound.number, true);
    out.push(r.ok ? { repo: bound.repo, number: bound.number, state: r.value.state ?? "UNREAD", head: r.value.headRefOid ?? bound.sha, checks: checksWord(r.value) } : undefined);
  }
  return out;
};

/** At most this many bound PRs are spelled out in a claim's snapshot; the rest are counted. */
const SNAPSHOT_PRS = 2;

/**
 * One read of a fresh claim before it wakes the lead: its worktrees and Done signals (through its runner) and each PR it
 * bound (live from GitHub). `snapshot` is the `verified: ...` text the announcement carries, so the lead need not re-read
 * the PR; `reasons` are the mechanical failures the supervisor objects to at once instead (work not pushed, a bound PR
 * that conflicts, has a failed check or moved past the bound head). Running checks are not a failure, and anything that
 * cannot be read is UNREAD, never green and never an objection: the settle at the window's end stays the judge.
 * `clean` is a snapshot with nothing left to look at: every bound PR read open with `checks=green conflict=no` (or none
 * bound, `pr=none`), every Done signal live (`sig=ok`) and nothing UNREAD.
 */
const preverifyClaim = async (deps: FlowDeps, lane: Lane): Promise<{ readonly snapshot: string; readonly reasons: string[]; readonly clean: boolean }> => {
  const reasons: string[] = [];
  const parts: string[] = [];
  const pulls = lane.claim?.pulls ?? [];
  let clean = pulls.length <= SNAPSHOT_PRS;
  for (const bound of pulls.slice(0, SNAPSHOT_PRS)) {
    const ref = `${bound.repo}#${bound.number}`;
    const r = await viewPull(deps.github, bound.repo, bound.number, true);
    GitHubAuthError.check(r);
    const view = r.ok ? r.value : undefined;
    if (!view) { parts.push(`pr=#${bound.number} head=${bound.sha.slice(0, 7)} checks=UNREAD conflict=UNREAD`); clean = false; continue; }
    const head = view.headRefOid ?? bound.sha;
    if (view.state !== "OPEN") { parts.push(`pr=#${bound.number} head=${head.slice(0, 7)} state=${view.state ?? "UNREAD"}`); clean = false; continue; }
    const checks = checksWord(view);
    const conflict = conflicting(view) ? "yes" : view.mergeable === "MERGEABLE" ? "no" : "unknown";
    if (checks !== "green" || conflict !== "no") clean = false;
    parts.push(`pr=#${bound.number} head=${head.slice(0, 7)} checks=${checks} conflict=${conflict}`);
    if (head !== bound.sha) reasons.push(`${ref} head moved to ${head.slice(0, 10)} after the claim at ${bound.sha.slice(0, 10)} (claim again)`);
    if (conflict === "yes") reasons.push(`${ref} conflicts with its base`);
    if (checks === "failed") reasons.push(`${ref} has ${failedChecks(view).length} failed check(s)`);
  }
  if (pulls.length > SNAPSHOT_PRS) parts.push(`+${pulls.length - SNAPSHOT_PRS} pr`);
  if (!pulls.length) parts.push("pr=none");
  let sig = "UNREAD";
  try {
    const read = await readLane(deps, lane, { done: true });
    // Only work read as unpushed is objected to here; a worktree whose git state is unreadable is left to the settle.
    const unread = read.worktrees.some((wt) => wt.exists && (wt.error !== undefined || wt.dirty === undefined || wt.ahead === undefined));
    reasons.unshift(...unpushedIn(read.worktrees.filter((wt) => wt.exists && wt.error === undefined && wt.dirty !== undefined && wt.ahead !== undefined)));
    if (unread) parts.push("git=UNREAD");
    const checks = read.checks;
    if (checks) {
      const noPr = checks.every((c) => c.ok) ? undefined : await noPrClose(deps, lane, checks);
      sig = !checks.length ? "none" : checks.every((c) => c.ok) ? "ok" : noPr?.notAdopted ? "not-adopted" : noPr?.reported ? "reported" : `${checks.filter((c) => c.ok).length}/${checks.length}`;
    }
  } catch (e) {
    if (e instanceof GitHubAuthError) throw e;
    console.error(`CLAIM_PREVERIFY_UNREAD ${lane.key}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { snapshot: `verified: ${parts.join(" ")} sig=${sig}`, reasons, clean: clean && (sig === "ok" || sig === "not-adopted" || sig === "reported") && !parts.includes("git=UNREAD") && !reasons.length };
};

/**
 * Whether the supervisor reports a claim to the owner itself (auto-report.ts) instead of waking the lead: config
 * `autoReport` covers the lane (`all` or `final`, or `autopilot` and an autopilot launch attempt names it; never a
 * review lane), the preverify snapshot is clean, the claim bound a PR (a claim without one is the lead's to report),
 * and the lane has no objection on record and nothing open for the lead (openAsks). Anything else stays an urgent
 * LANE_DONE_CLAIMED. The owner's next message to a lane that continues a closed one found nothing wrong with it, so it
 * is no objection here.
 */
const autoReportable = async (deps: FlowDeps, lane: Lane, claim: Claim, clean: boolean): Promise<boolean> => {
  const scope = deps.config.autoReport;
  const objected = lane.objection && !(lane.continues !== undefined && lane.objection.by === "owner");
  if (scope === "off" || lane.review || !clean || objected || !claim.pulls?.length) return false;
  if (scope === "autopilot" && !(await withOperations(deps, async (store) => laneAttempt(store, lane.key) !== undefined))) return false;
  return !openAsks(deps.config.stateDir, lane.key).length;
};

/**
 * The auto report of a fresh claim: its message id once posted (kept on the claim right away, so a pass repeated after
 * a crash never posts it twice), the urgent LANE_AUTO_REPORT_FAILED line when the post failed (the claim then wakes the
 * lead as before), or undefined when the claim is not one the supervisor reports or its post published nothing.
 * Under `final` nothing is posted now (`{ final: true }`): the supervisor's merged follow-up at the close (task-finish.ts) is the
 * claim's one result post, so it needs a task finisher and a place to post: a Toodo task, or the conversation of a lane
 * that continues a closed one. Without them the claim is posted as under `all`. A lane that continues a closed one is
 * reported only while its close waits for the merge (boundMergeWait); any other claim of it keeps the lead's window.
 */
const autoReportClaim = async (
  deps: FlowDeps, lane: Lane, claim: Claim, clean: boolean,
): Promise<{ readonly message: string } | { readonly failed: string } | { readonly final: true } | undefined> => {
  if (claim.autoReported) return { message: claim.autoReported };
  if (claim.finalReport === "owed") return { final: true };
  if (!deps.autoReport || !(await autoReportable(deps, lane, claim, clean))) return undefined;
  if (postsInConversation(lane) && !(await boundMergeWait(deps, lane, deps.clock.now())).waiting) return undefined;
  if (deps.config.autoReport === "final" && deps.finishTask && (lane.task !== undefined || postsInConversation(lane))) return { final: true };
  let message: string | undefined;
  try {
    message = await deps.autoReport(lane, claim);
  } catch (e) {
    return { failed: `LANE_AUTO_REPORT_FAILED ${lane.key} ${eventText((e instanceof Error ? e.message : String(e)).replace(/\s+/g, " "), 200)}: the claim was not reported to the owner; ${reportRule(lane.key)}` };
  }
  if (message === undefined) return undefined;
  const version = claimVersion(claim);
  await deps.registry.patch(lane.key, (current) => (claimVersion(current.claim) === version ? { claim: { ...current.claim!, autoReported: message } } : undefined));
  return { message };
};

/** A claim's announcement: its evidence shortened so the snapshot after it stays inside one outcome line. */
const claimLine = (kind: string, lane: Lane, evidence: string, snapshot?: string): string => {
  const head = `${kind} ${lane.key} ${lane.pane ?? "-"}`;
  if (!snapshot) return `${head} ${eventText(evidence)}`;
  const room = Math.max(40, Math.min(EVENT_TEXT_MAX, OUTCOME_LINE_MAX - head.length - snapshot.length - 5));
  return `${head} ${eventText(evidence, room)} | ${snapshot}`;
};

/**
 * Why the supervisor cannot merge the PR a claim bound at `sha` as it reads now, else undefined: it must be OPEN at
 * exactly that head, not a draft, not conflicting, with no failed check (running or missing checks are fine).
 */
const mergeBlocker = (ref: string, sha: string, view: WaitView): string | undefined => {
  if (view.state !== "OPEN") return `${ref} is ${view.state ?? "unknown"}`;
  if (view.headRefOid !== sha) return `${ref} head moved to ${(view.headRefOid ?? "unknown").slice(0, 10)} after the claim at ${sha.slice(0, 10)} (claim again)`;
  if (view.isDraft) return `${ref} is a draft, which the supervisor never merges`;
  if (conflicting(view)) return `${ref} conflicts with its base`;
  const failed = failedChecks(view);
  return failed.length ? `${ref} has ${failed.length} failed check(s)` : undefined;
};

/**
 * Whether a settling claim is still waiting for the supervisor's merge instead of failing: every failing Done signal is a
 * `merged` PR the claim bound, or a `pr` branch a bound PR comes from, each such PR is one the supervisor can still
 * merge (mergeBlocker), and less than `mergeWaitMaxMin` has passed since the window started. Otherwise `why` says what
 * stops the merge, for the objection; a `pr` signal with no bound PR adds nothing to its own detail. A PR that cannot
 * be read this pass keeps the wait; the bound still ends it.
 */
const mergeWait = async (deps: FlowDeps, lane: Lane, failing: readonly Check[], start: number): Promise<{ readonly waiting: boolean; readonly why: string[] }> => {
  const signals = failing.map((c) => { try { return parseSignal(c.signal); } catch { return undefined; } });
  if (!signals.length || signals.some((s) => s?.kind !== "merged" && s?.kind !== "pr")) return { waiting: false, why: [] };
  const maxMin = deps.tunables.mergeWaitMaxMin;
  const why: string[] = [];
  let unopened = false;
  for (const s of signals) {
    if (s?.kind !== "merged" && s?.kind !== "pr") continue;
    const candidates = (lane.claim?.pulls ?? []).filter((p) => p.repo.toLowerCase() === s.repo.toLowerCase() && (s.kind === "pr" || String(p.number) === s.n));
    // The claim records no branch, so a `pr` signal's PRs are told apart by their live head branch.
    let found = false;
    for (const bound of candidates) {
      const r = await viewPull(deps.github, bound.repo, bound.number, true);
      GitHubAuthError.check(r);
      if (r.ok && s.kind === "pr" && r.value.headRefName !== s.branch) continue;
      found = true;
      const blocker = r.ok ? mergeBlocker(`${s.repo}#${bound.number}`, bound.sha, r.value) : undefined;
      if (blocker) why.push(blocker);
    }
    if (found) continue;
    if (s.kind === "pr") unopened = true;
    else why.push(`${s.repo}#${s.n} was not open at a head the claim recorded, so it is not merged for this claim (push, then claim again)`);
  }
  if (why.length || unopened) return { waiting: false, why };
  if (deps.clock.now() - start < maxMin * 60_000) return { waiting: true, why: [] };
  return { waiting: false, why: [`not merged within ${maxMin} min of the claim (mergeWaitMaxMin): the supervisor could not merge it; check its checks, reviews and merge state`] };
};

/**
 * Whether a claim whose Done signals all read back live still waits for the supervisor to merge a PR it bound: a lane
 * ends once its PR is open (a `pr` signal is live once that PR's checks are green; until then mergeWait keeps the
 * claim), and the supervisor merges only a lane that is still claimed (ci-follow.ts claimGate), so closing first would
 * leave that PR unmerged. It waits while a bound PR into `ciMergeBase` is OPEN at exactly the bound head, not a draft,
 * not conflicting, with no failed check, for less than `mergeWaitMaxMin` since the window started; a PR that cannot be
 * read this pass keeps the wait. A bound PR still open that conflicts with its base is `why` instead, whatever its base
 * or the wait: the lane must resolve it, so closing would leave it unmerged. Anything else the supervisor cannot merge
 * as it stands (MERGE_STALLED tells the lead) closes the lane as before.
 */
const boundMergeWait = async (deps: FlowDeps, lane: Lane, start: number): Promise<{ readonly waiting: boolean; readonly why: string[] }> => {
  const waitOver = deps.clock.now() - start >= deps.tunables.mergeWaitMaxMin * 60_000;
  const why: string[] = [];
  let waiting = false;
  for (const bound of lane.claim?.pulls ?? []) {
    const r = await viewPull(deps.github, bound.repo, bound.number, true);
    GitHubAuthError.check(r);
    if (!r.ok) { waiting ||= !waitOver; continue; }
    const view = r.value;
    if (view.state === "OPEN" && conflicting(view)) { why.push(`${bound.repo}#${bound.number} conflicts with its base`); continue; }
    if (waitOver || view.state !== "OPEN" || view.baseRefName !== deps.config.ciMergeBase || view.headRefOid !== bound.sha || view.isDraft) continue;
    if (!failedChecks(view).length) waiting = true;
  }
  return { waiting: waiting && !why.length, why };
};

/**
 * A claim with no PR that is already confirmed: the reason it closes now, else undefined. It is confirmed when every
 * Done signal (at least one, none a `pr` signal) reads back live, or on the not-adopted.md or report.md noPrClose
 * finds. Never when the claim bound a PR or a worktree holds unpushed work (the settle at the window's end objects to
 * it), nor on a live `pr` signal, which means a PR exists that the claim did not bind. A lane that continues a closed
 * one may answer again after that PR merged: a `pr` signal that reads MERGED then leaves nothing open. Like a merged
 * PR, nothing is left for the lead's window to wait for.
 */
const noPrConfirmed = async (deps: FlowDeps, lane: Lane): Promise<string | undefined> => {
  if (lane.claim?.pulls?.length) return undefined;
  const read = await readLane(deps, lane, { done: true });
  if (unpushedIn(read.worktrees).length) return undefined;
  const checks = read.checks ?? [];
  // A passing check's signal parsed to be checked, so parseSignal cannot throw here.
  const open = (c: Check) => parseSignal(c.signal).kind === "pr" && !(lane.continues !== undefined && c.detail.startsWith("MERGED "));
  if (checks.length && checks.every((c) => c.ok) && !checks.some(open)) return "every Done signal holds";
  const noPr = await noPrClose(deps, lane, checks);
  return noPr?.notAdopted ? "not adopted on its conclusion" : noPr?.reported ? "completed on its report" : undefined;
};

/**
 * What a claim's live re-read allows: the lane closes on it (`checks`, and `noPr` without a PR), waits for a merge, or
 * is objected to.
 */
type Judged = { readonly checks: readonly Check[]; readonly noPr: Awaited<ReturnType<typeof noPrClose>> } | { readonly waiting: true } | { readonly why: readonly string[] };

const judge = async (deps: FlowDeps, lane: Lane, start: number): Promise<Judged> => {
  // A blocking owner decision the lane opened after its claim (a question during the merge wait) withdraws the claim:
  // nothing is merged or closed while it waits on the owner.
  const waiting = blockingWait(deps, lane);
  if (waiting) return { why: [`blocking owner decision ${waiting} still waits on the owner; once its answer reaches you ([dori] Owner answered <id> ...) and you acted on it, claim done again`] };
  const read = await readLane(deps, lane, { done: true });
  const blocked = unpushedIn(read.worktrees);
  if (blocked.length) return { why: blocked };
  const checks = read.checks ?? [];
  const failing = checks.filter((c) => !c.ok);
  // An autopilot lane with no PR closes on its conclusion (not adopted) or its report (completed) instead of its PR.
  const noPr = failing.length ? await noPrClose(deps, lane, checks) : undefined;
  if (failing.length && !noPr) {
    const wait = await mergeWait(deps, lane, failing, start);
    if (wait.waiting) return { waiting: true };
    return { why: [...failing.map((c) => `${c.signal} -> ${c.detail}`), ...wait.why] };
  }
  if (!noPr) {
    const wait = await boundMergeWait(deps, lane, start);
    if (wait.why.length) return { why: wait.why };
    if (wait.waiting) return { waiting: true };
  }
  return { checks, noPr };
};

type Settled = { readonly line: string; readonly outcomes?: readonly string[] } | "held";

/**
 * Settles a claim whose window ended, or that closes at once inside it: closes the lane, or objects. A claim only
 * waiting for the supervisor's merge of its bound PR (mergeWait, boundMergeWait) is kept: undefined, nothing to report,
 * and the next pass settles it again. `held` is a claim that would close now, but its lane is back at work or owed an
 * owner message: it is kept too, and so is one with nothing left to do whose lane waits for the owner's next message
 * (`holding`), which is `holding`. Returns the line to report and, after a close, the autopilot outcome lines it
 * produced.
 */
const settle = async (deps: FlowDeps, lane: Lane, evidence: string, start: number, holding: boolean): Promise<Settled | "holding" | undefined> => {
  const judged = await judge(deps, lane, start);
  if ("waiting" in judged) return undefined;
  if ("why" in judged) return { line: await objectDone(deps, lane, judged.why) };
  // A claim that moved is left to the verification in closeJudged, which reports it as superseded.
  const hold = await claimHold(deps, lane);
  if (hold && hold !== "moved") return "held";
  if (holding && !hold) return "holding";
  return closeJudged(deps, lane, evidence, judged);
};

/**
 * Closes lane `lane`, which waits for its owner's next message (heldUntil), before that wait ends: its owner ended it,
 * or its terminal is gone. It closes as the end of the wait would, and the next sweep hands its result over
 * (resumeOperations). False when it did not close: its claim is not ready to close on, or a PR it bound is not merged,
 * and nothing is objected to.
 */
export const endWait = async (deps: FlowDeps, lane: Lane): Promise<boolean> => {
  if (heldUntil(deps, lane) === undefined || !lane.claim) return false;
  const judged = await judge(deps, lane, Date.parse(lane.claim.at));
  if (!("checks" in judged) || (lane.claim.pulls?.length && "why" in (await laneMerges(deps, lane)))) return false;
  await closeJudged(deps, lane, lane.claim.evidence, judged);
  const after = await deps.registry.read(lane.key);
  return after !== null && statusOf(after) === "closed";
};

/** Closes the lane on its judged claim, unless the claim moved meanwhile. */
const closeJudged = async (deps: FlowDeps, lane: Lane, evidence: string, { checks, noPr }: Extract<Judged, { readonly checks: unknown }>): Promise<Settled> => {
  // The close's intent is durable before the lane reads verified-done: a crash from here on resumes it.
  await withOperations(deps, async (store) => {
    const prior = store.get(closeId(lane.key));
    const data = JSON.stringify({ note: `Done: ${evidence}`, force: false, verifiedClaim: claimVersion(lane.claim), ...noPr, ...(deps.finishTask ? { finishTask: true } : {}) });
    if (!prior) plan(store, deps.clock.now(), { lane: lane.key, action: CLOSE_ACTION, target: lane.key, data });
    else if (prior.state !== "planned") store.put({ ...prior, state: "planned", detail: "close planned", data, updatedAt: deps.clock.now() });
  });
  // Only the claim being settled is verified: an objection, pause or newer claim written meanwhile stands.
  const superseded = { status: "" };
  let verified: Lane = lane;
  await deps.registry.update(lane.key, (current) => {
    const fresh = current ?? lane;
    if (statusOf(fresh) !== "done-claimed" || claimVersion(fresh.claim) !== claimVersion(lane.claim)) { superseded.status = statusOf(fresh); return undefined; }
    const detail = noPr?.notAdopted ? `not adopted, no PR needed: ${noPr.notAdopted.conclusion}` : noPr?.reported ? `completed with no PR, on its report: ${noPr.reported.report}` : "Done signals read back live";
    return (verified = withStatus(fresh, "verified-done", detail, iso(deps.clock)));
  });
  if (superseded.status) {
    await withOperations(deps, async (store) => settleOperation(store, deps.clock.now(), closeId(lane.key), "failed", `superseded: lane is ${superseded.status}`));
    return { line: settleSkipped(lane.key, superseded.status) };
  }
  const result = await closeLane(deps, verified, `Done: ${evidence}`, { pre: { checks }, ...noPr, finishTask: Boolean(deps.finishTask) });
  if (!result.closed) {
    if (result.githubAuth) throw new GitHubAuthError(result.githubAuth);
    if (result.held) return "held";
    if (result.superseded) return { line: settleSkipped(lane.key, result.superseded) };
    const current = (await deps.registry.read(lane.key)) ?? verified;
    if (statusOf(current) !== "verified-done" || claimVersion(current.claim) !== claimVersion(verified.claim)) {
      return { line: settleSkipped(lane.key, statusOf(current)) };
    }
    const signals = result.lines.filter((l) => l.startsWith("SIGNAL NOT"));
    return { line: await objectDone(deps, current, signals.length ? signals : result.lines.filter((l) => l.startsWith("REFUSED"))) };
  }
  return { line: closedEvent(lane.key, `Done: ${evidence}`, result.lines), outcomes: result.lines };
};

/**
 * One lane's pass: announces a new claim, then settles it. A claim the lead is asked to judge closes closeAfterMin after
 * the lead receives it (sooner once its PR is merged, or once a claim with no PR is confirmed, noPrConfirmed);
 * any other claim is settled on the pass that announced it. A lane that continues a closed one then stays open for its
 * owner's next message until heldUntil, unless its terminal is gone or it is to give up its slot (`yielding`).
 */
const watchLane = async (deps: FlowDeps, listed: Lane, push: Emit, yielding = false): Promise<void> => {
  const status = statusOf(listed);
  if (status === "closed") {
    for (const line of await closedWorktreeSweep(deps, listed)) await push(line, undefined, laneMeta(listed));
    return;
  }
  // A lane is heard only through its reports (`dori report` or its runner's `lane.report`); its screen is never read for one.
  const withdrawn = await watchOwnerWithdrawal(deps, listed);
  if (withdrawn) {
    // The owner goes on talking with a lane that continues a closed one: there is nothing in it for the lead.
    if (listed.continues === undefined) await push(withdrawn.line, withdrawn.id, laneMeta(listed));
    await withdrawn.heard();
    return;
  }
  let lane = listed;
  let claim = lane.claim;
  if (statusOf(lane) !== "done-claimed" || !claim) return;
  // A review lane's claim is the review gate's to take in and close (D7), a recording lane's is session-record.ts's:
  // the done watcher never settles them. Nor a
  // web-manual lane's: its owner drives it and completes its task. A lane the owner took over keeps its claim as it is
  // (not announced, objected to, settled or closed) until the owner releases it; the next pass after that goes on.
  if (lane.review || lane.records !== undefined || ownerDriven(lane)) return;
  const machine = machineClose(lane);
  if (!claim.emitted) {
    // Enqueued before the emitted mark is saved: a crash in between repeats the announcement instead of losing it
    // (under the same id, so the supervisor journals it once).
    // A claim that wakes the lead is read once first: a mechanical failure is objected to without waking the lead for it.
    const pre = machine ? undefined : await preverifyClaim(deps, lane);
    if (pre?.reasons.length) {
      await push(await objectDone(deps, lane, pre.reasons), undefined, laneMeta(lane));
      return;
    }
    // A lane that continues a closed one and needs no pull request answered the owner itself: its claim is not
    // announced, and its close tells the lead only of a missing answer (continuation-end.ts).
    const silent = lane.continues !== undefined && (await noPrConfirmed(deps, lane)) !== undefined;
    const event = machine || silent ? undefined : claimEventId(lane.key, claim);
    // A clean claim the supervisor reported to the owner itself reaches the lead as digest; a failed post is said first,
    // and the claim then wakes the lead as before.
    const auto = pre ? await autoReportClaim(deps, lane, claim, pre.clean) : undefined;
    if (auto && "failed" in auto) await push(auto.failed, `auto-report-failed:${lane.key}:${claim.at}`, laneMeta(lane));
    const reported = auto && "message" in auto ? auto.message : undefined;
    // Under autoReport `final` the claim is the supervisor's too, posted once its PR merges: `report=final` says so.
    const final = auto !== undefined && "final" in auto;
    const kind = machine ? "LANE_AUTO_CLAIMED" : reported || final ? "LANE_DONE_AUTO_REPORTED" : "LANE_DONE_CLAIMED";
    const marker = reported ? ` report=${reported}` : final ? ` report=${FINAL_REPORT_MARK}` : "";
    if (!silent) await push(claimLine(kind, lane, claim.evidence, pre && `${pre.snapshot}${marker}`), event, laneMeta(lane));
    const announced = { emitted: true, ...(event ? { event } : {}), ...(reported ? { autoReported: reported } : {}), ...(final ? { finalReport: "owed" as const } : {}) };
    claim = { ...claim, ...announced };
    lane = { ...lane, claim };
    const version = claimVersion(claim);
    await deps.registry.patch(lane.key, (current) => (claimVersion(current.claim) === version ? { claim: { ...current.claim!, ...announced } } : undefined));
  }
  const start = await windowStart(deps, lane, claim);
  const now = deps.clock.now();
  const inWindow = claimWaitsForLead(deps, lane, claim) && (start === undefined || now - start < windowMs(deps));
  const until = yielding ? undefined : heldUntil(deps, lane);
  const holding = until !== undefined && now < until && lane.pane !== undefined && (await agentPane(deps, lane)) !== "gone";
  // The sweep still notices the objection and merge deadlines. Between them only a new observation can settle
  // a waiting claim. A failed action is not remembered, so a runner coming back can finish it.
  const checks = deps.claimChecks;
  const version = checks && deps.claimRevision ? JSON.stringify([
    claimVersion(claim), deps.claimRevision(lane), inWindow, holding,
    start !== undefined && now - start >= deps.tunables.mergeWaitMaxMin * 60_000,
    claim.finalReport === "owed" && now - Date.parse(claim.at) >= deps.tunables.mergeStallMin * 60_000,
    blockingWait(deps, lane),
  ]) : undefined;
  if (version && checks?.get(lane.key) === version) return;
  const remember = () => { if (version) checks?.set(lane.key, version); };
  let evidence = claim.evidence;
  // Only a claim the lead is asked to judge waits out its window; any other is settled on the pass that announced it.
  if (inWindow) {
    // A merged PR, or a confirmed claim with no PR (noPrConfirmed), settles the claim: nothing is left to object to, so
    // the lane closes now (its signals still re-read).
    const confirmed = (await mergeConfirmed(deps, lane)) ?? (await noPrConfirmed(deps, lane));
    if (!confirmed) return remember();
    evidence = `${claim.evidence} (closed at once: ${confirmed})`;
  }
  // D11: a pending review holds the lane open (no close, objection or worktree cleanup) until every bound PR is merged.
  if (deps.reviewHold && (await deps.reviewHold(lane)) && "why" in (await laneMerges(deps, lane))) {
    await releaseFinalReport(deps, push, lane, claim, "a pending review holds its merge");
    return remember();
  }
  const settled = await settle(deps, lane, evidence, start ?? deps.clock.now(), holding);
  // Never remembered in claimChecks: nothing it is keyed by changes when the lane goes idle or takes the message.
  if (settled === "held") return;
  if (settled === "holding") {
    // The owner reads the merge in the conversation now, not at the close; the close finds it posted.
    if (claim.pulls?.length) await finishClosedTask(deps, lane);
    return remember();
  }
  if (settled === undefined) {
    const stallMin = deps.tunables.mergeStallMin;
    if (claim.finalReport === "owed" && deps.clock.now() - Date.parse(claim.at) >= stallMin * 60_000) {
      await releaseFinalReport(deps, push, lane, claim, `its PR has not merged within ${stallMin} min of the claim (mergeStallMin)`);
    }
    return remember();
  }
  checks?.delete(lane.key);
  if (!settled.outcomes) {
    await push(settled.line, undefined, laneMeta(lane));
    return;
  }
  await finishSupervisorClose(deps, lane, settled.outcomes, (closed, finish, outcomes) =>
    pushClaimClose(deps, push, closed, settled.line, finish, outcomes));
};

/**
 * When a claim's objection window starts, or undefined while the lead has not received it yet. For a machine-closed
 * lane, or a claim announced by an older dori (no event id), it is the claim itself. Otherwise it
 * is the first watcher pass that reads the announcement delivered, recorded on the claim so a restart keeps it. A
 * claim that does not wait for the lead (claimWaitsForLead) has no window; its start still bounds the merge wait.
 */
const windowStart = async (deps: FlowDeps, lane: Lane, claim: NonNullable<Lane["claim"]>): Promise<number | undefined> => {
  if (!claim.event) return Date.parse(claim.at);
  if (claim.deliveredAt) return Date.parse(claim.deliveredAt);
  // Only a claim that wakes the lead (the default) waits for its delivery; a digest one or one the policy keeps from
  // the lead is settled by the supervisor, so handing it over counts.
  if (claimWaitsForLead(deps, lane, claim) && deps.leadDelivered && !deps.leadDelivered(claim.event)) return undefined;
  const at = iso(deps.clock);
  await deps.registry.patch(lane.key, (current) => (claimVersion(current.claim) === claimVersion(claim) ? { claim: { ...current.claim!, deliveredAt: at } } : undefined));
  return Date.parse(at);
};

/**
 * On each machine without a free slot, closes the one lane that has waited longest for its owner's next message
 * (heldUntil), so a new lane finds room at its next try. A lane at work, owed a message, or with a PR still to merge is
 * passed over, as its claim does not settle.
 */
const yieldSlots = async (
  deps: FlowDeps, lanes: readonly Lane[], admitted: (machine?: string) => Promise<boolean>, visit: (lane: Lane, yielding: true) => Promise<void>,
): Promise<void> => {
  const waiting = lanes.filter((lane) => heldUntil(deps, lane) !== undefined)
    .sort((a, b) => heldUntil(deps, a)! - heldUntil(deps, b)!);
  for (const [machine, held] of Map.groupBy(waiting, (lane) => lane.machine)) {
    if (!(await admitted(machine))) continue;
    const check = await checkMachine(deps.ops, deps.config, machine ?? LOCAL_MACHINE);
    // A machine that could not be observed has no pane cap to count against.
    if (check.paneCap === undefined || precheckSlots(deps.config.stateDir, check, deps.clock.now()).free > 0) continue;
    for (const { key } of held) {
      const lane = await deps.registry.read(key);
      if (!lane || heldUntil(deps, lane) === undefined) continue;
      await visit(lane, true);
      if (statusOf((await deps.registry.read(key)) ?? lane) === "closed") break;
    }
  }
};

/**
 * One pass over every lane. With `emit`, each line is handed over the moment it exists (the supervisor enqueues it
 * durably); the lines are also returned. One lane's failure is a LANE_WATCH_WARN line and never stops the others.
 * `archived: false` skips the closed lanes in the archive (their worktree cleanup), so a pass reads open lanes only,
 * plus, with `pending`, the closed lanes whose queued cleanup is still to do (PendingCleanup), each read by key.
 * A lane whose machine is not `admitted` (its runner has no admitted connection) is skipped without a line, and so is a
 * lane whose runner dropped its connection during the pass: the supervisor's RUNNER_UNAVAILABLE line reports that outage.
 */
export const watchTick = async (
  deps: FlowDeps, emit?: Emit, archived = true, admitted: (machine?: string) => Promise<boolean> = async () => true, pending?: PendingCleanup,
): Promise<string[]> => {
  const out: string[] = [];
  const push: Emit = async (line, id, meta) => {
    if (emit) await (meta ? emit(line, id, meta) : emit(line, id));
    out.push(line);
  };
  try {
    await resumeOperations(deps, push);
  } catch (e) {
    await push(`LANE_WATCH_WARN operations ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200)}`);
  }
  let lanes = archived ? await deps.registry.list() : await deps.registry.open();
  if (pending) {
    const openKeys = new Set(lanes.filter((l) => statusOf(l) !== "closed").map((l) => l.key));
    if (!archived) {
      const closedSince = [...(pending.open ?? [])].filter((k) => !openKeys.has(k));
      const keys = [...new Set([...pending.keys, ...closedSince])].filter((k) => !openKeys.has(k));
      const read = await Promise.all(keys.map((k) => deps.registry.read(k)));
      lanes = [...lanes, ...read.filter((l): l is Lane => l !== null && cleanupPending(deps, l))];
      for (const k of keys) if (!lanes.some((l) => l.key === k)) pending.keys.delete(k);
    }
    pending.open = openKeys;
  }
  const visit = async (listed: Lane, yielding = false): Promise<void> => {
    const queued = pending !== undefined && cleanupPending(deps, listed);
    if (queued) pending.keys.add(listed.key);
    if (!(await admitted(listed.machine))) return;
    let authVersion: string | undefined;
    try {
      if (statusOf(listed) === "done-claimed" && listed.claim?.pulls?.length && deps.claimChecks && deps.claimRevision) {
        authVersion = JSON.stringify(["github-auth", claimVersion(listed.claim), deps.claimRevision(listed)]);
        if (deps.claimChecks.get(listed.key) === authVersion) return;
      }
      await watchLane(deps, listed, push, yielding);
      // Only a lane that had queued cleanup can settle it; the pass's copy is stale, so the registry is read again.
      if (queued) {
        const after = await deps.registry.read(listed.key);
        if (!after || !cleanupPending(deps, after)) pending.keys.delete(listed.key);
      }
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === "RUNNER_UNAVAILABLE" && !(await admitted(listed.machine))) return;
      if (e instanceof GitHubAuthError) {
        await push(`LANE_WATCH_WARN ${listed.key} ${e.message}`,
          `watch-github:${listed.key}:${claimVersion(listed.claim)}`, laneMeta(listed));
        if (authVersion) deps.claimChecks?.set(listed.key, authVersion);
        return;
      }
      await push(`LANE_WATCH_WARN ${listed.key} ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200)}`);
    }
  };
  for (const listed of lanes) await visit(listed);
  await yieldSlots(deps, lanes, admitted, visit);
  return out;
};
