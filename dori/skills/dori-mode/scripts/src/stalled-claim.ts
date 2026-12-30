import { postsInConversation } from "./conversation-posts.ts";
import type { FlowDeps } from "./done-flow.ts";
import { attachLaneOutput, laneFollowUps, laneSummary, postInConversation } from "./lane-toodo.ts";
import { type OwnerPost, taskSubject } from "./owner-post.ts";
import type { Claim, Lane } from "./registry.ts";

/**
 * What the owner sees of a verified done claim (registry Claim.verified) whose PR does not merge soon: the merge
 * stalled, or a review holds it. The lane's close shows its result, so nothing is shown before that otherwise. A lane
 * with a task puts its report and review media on the task now. A lane that continues a closed one has no task: its
 * conversation says that its PR is open and passed its checks. The lane's done text is never shown: it is the lane's
 * claim, not a verified fact.
 */

/**
 * Shows lane `lane`'s verified claim `claim`; showing it again adds nothing. Throws when its conversation takes no
 * post.
 */
export type StalledClaim = (lane: Lane, claim: Claim) => Promise<void>;

/**
 * The conversation post of `claim`: its PRs open with their checks passed, in the owner's language, with what the lane
 * wrote for the owner.
 */
export const stalledClaimPost = (
  lane: Pick<Lane, "key" | "title" | "task">, claim: Pick<Claim, "pulls">, language: string | undefined, summary?: OwnerPost["summary"],
  followUps?: OwnerPost["followUps"],
): OwnerPost => ({
  subject: taskSubject(lane, language), stage: "pr-open",
  links: (claim.pulls ?? []).map((p) => `https://github.com/${p.repo}/pull/${p.number}`),
  ...(summary ? { summary } : {}),
  ...(followUps?.length ? { followUps } : {}),
});

export const stalledClaim = (deps: Pick<FlowDeps, "config" | "tunables" | "clock">): StalledClaim => async (lane, claim) => {
  if (!postsInConversation(lane)) {
    await attachLaneOutput(deps, lane);
    return;
  }
  const { stateDir, ownerLanguage: language, ownerBannedTerms: bannedTerms } = deps.config;
  const shas = (claim.pulls ?? []).map((p) => p.sha);
  const summary = laneSummary(stateDir, lane.key, language, { shas, bannedTerms });
  const followUps = laneFollowUps(stateDir, lane.key, language, { shas, bannedTerms });
  postInConversation(deps, lane, stalledClaimPost(lane, claim, language, summary, followUps), claim.id ?? claim.at, shas);
};
