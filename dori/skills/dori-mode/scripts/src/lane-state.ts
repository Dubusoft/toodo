import { cancelledReason, closedLaneRead, type FlowDeps, readClaimedPulls } from "./done-flow.ts";
import { withOperations } from "./flow-io.ts";
import { laneAttempt } from "./autopilot.ts";
import { isRecord } from "./guards.ts";
import type { Checks, PostState, TaskState } from "./owner-post.ts";
import { type Lane, statusOf } from "./registry.ts";
import { failedVerdict } from "./task-finish.ts";
import { digestOf, mergeAnchor } from "./owner-post-store.ts";
import { claimVersion } from "./registry.ts";
import { ToodoMcp, ToodoWriter, toAttachment } from "./toodo-client.ts";
import { laneFollowUps, laneOutputFiles, laneSummary, OwnerPostRefused, type Published, publishOwnerPost } from "./lane-toodo.ts";
import { type FollowUp, type NextBy, type OwnerPost, type PostSummary, renderOwnerPost } from "./owner-post.ts";

/** Where a lane stands, read from its records, with the links and commits a post about it may name. */
type LaneState = { readonly state: PostState; readonly links: readonly string[]; readonly shas: readonly string[]; readonly why?: string };

const pullUrl = (repo: string, number: number): string => `https://github.com/${repo}/pull/${number}`;

/** The task's state as toodo reads it now: done, open, or unknown when it cannot be read (a lane with no task is open). */
const readTaskState = async (deps: Pick<FlowDeps, "tunables">, lane: Lane, want?: "completed" | "not_adopted"): Promise<TaskState> => {
  if (lane.task === undefined) return "open";
  try {
    const record = await new ToodoWriter(deps.tunables.toodoWriter).read(lane.task);
    if (record.status !== "done") return "open";
    return want === undefined || record.resolution === want ? "done" : "open";
  } catch { return "unknown"; }
};

/** Whether the lane's task has its report (report.md) attached, read back from toodo. */
const reportAttached = async (deps: Pick<FlowDeps, "tunables">, lane: Lane): Promise<boolean> => {
  if (lane.task === undefined) return false;
  try {
    const read = await new ToodoMcp(deps.tunables.toodoWriter).call("get_task", { id: lane.task });
    const listed = isRecord(read) && Array.isArray(read.attachments) ? read.attachments : [];
    return listed.some((raw) => toAttachment(raw)?.name === "report.md");
  } catch { return false; }
};

const checksOf = (words: readonly string[]): Checks =>
  words.includes("failed") ? "failed" : words.every((w) => w === "green") ? "passed" : "pending";

/**
 * Where lane `lane` stands, from its records alone, never from what anyone wrote about it.
 * A closed lane: cancelled (its close receipt's cancel reason), merged (its PRs read back merged), not adopted (its
 * conclusion and its task concluded not adopted), review failed (its report beside a non-PASS VERDICT), report (its
 * report and its task completed), else unknown. An open lane: its claimed PRs open at the claimed head (with their
 * checks), claimed (a claim without one), paused, or working.
 */
export const deriveLaneState = async (deps: FlowDeps, lane: Lane): Promise<LaneState> => {
  const claimLinks = (lane.claim?.pulls ?? []).map((p) => pullUrl(p.repo, p.number));
  const claimShas = (lane.claim?.pulls ?? []).map((p) => p.sha);
  if (statusOf(lane) === "closed") {
    if (cancelledReason(lane) !== undefined) {
      const pulls = await readClaimedPulls(deps, lane);
      const task = await readTaskState(deps, lane);
      const openPr = pulls.some((p) => p?.state === "OPEN");
      if (!openPr && pulls.some((p) => p === undefined)) {
        return { state: { stage: "unknown", task }, links: claimLinks, shas: claimShas, why: "a claimed PR could not be read from GitHub" };
      }
      return { state: { stage: "cancelled", task, openPr }, links: claimLinks, shas: claimShas };
    }
    let attempt;
    try { attempt = await withOperations(deps, async (store) => laneAttempt(store, lane.key)); } catch (e) {
      return { state: { stage: "unknown", task: "unknown" }, links: [], shas: [], why: `the launch ledger could not be read: ${e instanceof Error ? e.message : String(e)}` };
    }
    const read = await closedLaneRead(deps, lane, attempt);
    if ("merges" in read) {
      return { state: { stage: "merged", task: await readTaskState(deps, lane, "completed") }, links: read.merges.map((m) => m.url), shas: read.merges.map((m) => m.sha) };
    }
    if ("notAdopted" in read) {
      const task = await readTaskState(deps, lane, "not_adopted");
      return task === "done"
        ? { state: { stage: "not-adopted", task }, links: [], shas: [] }
        : { state: { stage: "unknown", task }, links: [], shas: [], why: "the lane closed not adopted but its task is not concluded not adopted" };
    }
    if ("report" in read) {
      const attached = await reportAttached(deps, lane);
      if (failedVerdict(read.report)) return { state: { stage: "review-failed", task: await readTaskState(deps, lane), reportAttached: attached }, links: [], shas: [] };
      const task = await readTaskState(deps, lane, "completed");
      return task === "done"
        ? { state: { stage: "report", task, reportAttached: attached }, links: [], shas: [] }
        : { state: { stage: "unknown", task }, links: [], shas: [], why: "the lane closed on its report but its task is not completed" };
    }
    return { state: { stage: "unknown", task: await readTaskState(deps, lane) }, links: claimLinks, shas: claimShas, why: read.why };
  }
  if (lane.claim?.pulls?.length) {
    const pulls = await readClaimedPulls(deps, lane);
    if (pulls.some((p) => p === undefined)) {
      return { state: { stage: "unknown", task: "open" }, links: claimLinks, shas: claimShas, why: "a claimed PR could not be read from GitHub" };
    }
    const read = pulls.flatMap((p) => (p ? [p] : []));
    const bound = lane.claim.pulls;
    const atClaim = read.every((p, i) => p.state === "OPEN" && p.head === bound[i]?.sha);
    if (atClaim) return { state: { stage: "pr-open", checks: checksOf(read.map((p) => p.checks)), task: "open" }, links: claimLinks, shas: claimShas };
    return { state: { stage: "claimed", task: "open" }, links: claimLinks, shas: claimShas };
  }
  if (lane.claim) return { state: { stage: "claimed", task: "open" }, links: [], shas: [] };
  return { state: { stage: statusOf(lane) === "paused" ? "paused" : "working", task: "open" }, links: [], shas: [] };
};

/**
 * The fact a post about `lane` in `state` is, as its effect key anchor: the claim (its PRs open), the claim and text
 * (claimed), the merge commits, the lane's ending, or the text itself. The supervisor's posts use the same
 * anchors, so the lead reporting a fact the supervisor already posted is a duplicate, never a second post.
 */
const anchorOf = (lane: Lane, state: LaneState, body: string): string => {
  switch (state.state.stage) {
    case "pr-open": return claimVersion(lane.claim) ?? "-";
    case "claimed": return `${claimVersion(lane.claim)}-text-${digestOf(body).slice(0, 16)}`;
    case "merged": return mergeAnchor(state.shas);
    case "report": case "not-adopted": case "review-failed": case "cancelled": return state.state.stage;
    default: return `text-${digestOf(body).slice(0, 16)}`;
  }
};

/** What a person writes about a lane's outcome (`dori reported`, a work thread's `dori send`): every public slot but the state. */
export type PersonPost = {
  readonly subject: string; readonly title: boolean; readonly reason?: string; readonly links: readonly string[];
  readonly owner: string | null; readonly next: { readonly by: NextBy; readonly what: string } | null;
  /** What was done, how, and the conclusion; without it the lane's own summary.md is used when it passes. */
  readonly summary?: PostSummary;
  /** Suggested follow-up work; without it the lane's own summary.md suggestions are used, and an empty list means none. */
  readonly followUps?: readonly FollowUp[];
  /** The post adds to a result: once that is posted, it goes out as a fact of its own (publishPersonPost). */
  readonly append?: boolean;
};

/**
 * Publishes a person's post about lane `lane` with the state its records show (deriveLaneState), never one the writer
 * names; links default to the ones the records name, and the summary and follow-up suggestions to the ones the lane
 * wrote (lane-toodo.ts laneSummary, laneFollowUps). A state the records cannot show refuses the post (STATE_UNKNOWN).
 * Another text for a result already posted is a duplicate, unless the writer appends to it: then the text is a second
 * post, a fact of its own that the same text again only replays, without the summary, suggestions, links and files the
 * result carried. An append with no result posted yet is the result.
 * A post that offers follow-up work, or whose writer declined it, settles the lane's suggestions for the supervisor's
 * later posts. The writer's own default stays the lane's list, so the same command renders the same post and replays.
 * Returns how it was published and how many follow-up suggestions the post carried.
 */
export const publishPersonPost = async (deps: FlowDeps, lane: Lane, input: PersonPost, note?: string): Promise<Published & { readonly followUps: number }> => {
  const derived = await deriveLaneState(deps, lane);
  if (derived.state.stage === "unknown") {
    const detail = derived.why ?? "the lane's records do not show where it stands";
    throw new OwnerPostRefused([{ slot: "state", code: "STATE_UNKNOWN", detail }], `state STATE_UNKNOWN: ${detail}`);
  }
  const summary = input.summary ?? laneSummary(deps.config.stateDir, lane.key, deps.config.ownerLanguage, { shas: derived.shas, bannedTerms: deps.config.ownerBannedTerms });
  const followUps = input.followUps ?? laneFollowUps(deps.config.stateDir, { key: lane.key }, deps.config.ownerLanguage, { shas: derived.shas, bannedTerms: deps.config.ownerBannedTerms });
  const settled = async (published: Published, offered: number): Promise<Published & { readonly followUps: number }> => {
    if (published.kind === "posted" && (input.followUps || offered)) await deps.registry.patch(lane.key, { followUpsSettled: true });
    return { ...published, followUps: offered };
  };
  const post: OwnerPost = {
    subject: input.subject, form: input.title ? "title" : "sentence", state: derived.state,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(summary ? { summary } : {}),
    ...(followUps.length ? { followUps } : {}),
    links: input.links.length ? input.links : derived.links, owner: input.owner, next: input.next,
  };
  const anchor = anchorOf(lane, derived, renderOwnerPost(post, deps.config.ownerLanguage));
  const options = { keyed: "preferred", shas: derived.shas, ...(note ? { note } : {}) } as const;
  const published = await publishOwnerPost(deps, lane, post, { ...options, anchor, files: laneOutputFiles(deps.config.stateDir, lane.key) });
  if (published.kind !== "duplicate" || !input.append) return settled(published, followUps.length);
  const { summary: _summary, followUps: _followUps, ...rest } = post;
  const added: OwnerPost = {
    ...rest, links: input.links,
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.followUps?.length ? { followUps: input.followUps } : {}),
  };
  const text = digestOf(renderOwnerPost(added, deps.config.ownerLanguage)).slice(0, 16);
  return settled(await publishOwnerPost(deps, lane, added, { ...options, anchor: `${anchor}-text-${text}` }), input.followUps?.length ?? 0);
};
