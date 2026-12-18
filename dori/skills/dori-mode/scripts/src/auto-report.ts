import { publishedDecisions } from "./decision-obligations.ts";
import type { FlowDeps } from "./done-flow.ts";
import { attachLaneOutput, laneFollowUps, laneOutputFiles, laneSummary, OwnerPostRefused, publishOwnerPost } from "./lane-toodo.ts";
import { openOwnerDecisions } from "./owner-decisions.ts";
import { type Checks, fixedNext, type OwnerPost, taskSubject } from "./owner-post.ts";
import type { Claim, Lane } from "./registry.ts";

/**
 * The supervisor's own report of a clean done claim (config `autoReport`, done-flow.ts watchLane): instead of waking the
 * lead with LANE_DONE_CLAIMED, it publishes the claim's verified facts (owner-post.ts: the task as the subject, its PRs
 * open with their checks, nothing for the owner, the supervisor merging next) as the lane's report in its thread
 * (lane-toodo.ts publishOwnerPost, the path `dori reported` takes) and hands the lead a digest LANE_DONE_AUTO_REPORTED.
 * The lane's done text is never posted: it is the lane's claim, not a verified fact; the summary lines the lane wrote
 * (summary.md, lane-toodo.ts laneSummary) are shown once they pass the owner post checks. Only a claim with a PR is
 * auto-reported, and only on a server that dedupes posts by effect key; done-flow.ts adds the rest.
 * Under autoReport `final` (the default) this post is made only as a fallback (done-flow.ts releaseFinalReport): the
 * claim's one result post is the merged follow-up at the close (task-finish.ts mergePost).
 */

export { writtenIn } from "./owner-post.ts";

/** Posts lane `lane`'s auto report of `claim` and returns its message id, or undefined when it posted nothing (the claim goes to the lead). Throws when the post failed. */
export type AutoReportPost = (lane: Lane, claim: Claim) => Promise<string | undefined>;

/**
 * What is open on lane `lane` for the lead, as the supervisor last published it: a blocking owner decision (question or
 * request) not closed yet, and an unresolved decision event naming the lane (its question or blocker, an earlier
 * LANE_NOT_DONE, an answered decision). Each one is a reason the claim goes to the lead.
 */
export const openAsks = (stateDir: string, lane: string): string[] => [
  ...openOwnerDecisions(stateDir).filter((d) => d.lane === lane && d.blocking).map((d) => `blocking owner decision ${d.id} is ${d.state}`),
  ...publishedDecisions(stateDir).filter((item) => item.line?.split(" ")[1] === lane).map((item) => `unresolved event ${item.id}`),
];

/**
 * The auto report of `claim`: its PRs open with `checks`, in the owner's language, with the lane's summary lines and
 * follow-up suggestions when given.
 */
export const autoReportPost = (
  lane: Pick<Lane, "key" | "title" | "task">, claim: Pick<Claim, "pulls">, checks: Checks, language: string | undefined, summary?: OwnerPost["summary"],
  followUps?: OwnerPost["followUps"],
): OwnerPost => ({
  subject: taskSubject(lane, language), form: "title",
  state: { stage: "pr-open", checks, task: "open" },
  links: (claim.pulls ?? []).map((p) => `https://github.com/${p.repo}/pull/${p.number}`),
  owner: null, next: { by: "auto", what: fixedNext("autoMerge", language) },
  ...(summary ? { summary } : {}),
  ...(followUps?.length ? { followUps } : {}),
});

/**
 * The supervisor's AutoReportPost: a clean claim's checks passed (done-flow.ts preverifyClaim), so its post says so.
 * A post the contract refuses, or a server that cannot dedupe it, posts nothing; the claim then wakes the lead.
 */
export const autoReportPoster = (deps: Pick<FlowDeps, "config" | "tunables" | "registry" | "clock">): AutoReportPost => async (lane, claim) => {
  const language = deps.config.ownerLanguage;
  const shas = (claim.pulls ?? []).map((p) => p.sha);
  const summary = laneSummary(deps.config.stateDir, lane.key, language, { shas, bannedTerms: deps.config.ownerBannedTerms });
  const followUps = laneFollowUps(deps.config.stateDir, lane.key, language, { shas, bannedTerms: deps.config.ownerBannedTerms });
  let published;
  try {
    published = await publishOwnerPost(deps, lane, autoReportPost(lane, claim, "passed", language, summary, followUps), {
      anchor: claim.id ?? claim.at, keyed: "required", files: laneOutputFiles(deps.config.stateDir, lane.key),
      shas, note: "auto-reported by the supervisor",
    });
  } catch (e) {
    if (!(e instanceof OwnerPostRefused)) throw e;
    console.error(`LANE_AUTO_REPORT_SKIPPED ${lane.key}: ${e.message}`);
    return undefined;
  }
  if (published.kind === "unkeyed") return undefined;
  await attachLaneOutput(deps, lane);
  return published.kind === "posted" ? published.message : published.existing !== undefined ? `toodo:${published.existing}` : undefined;
};
