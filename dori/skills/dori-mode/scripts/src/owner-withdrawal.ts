/**
 * The owner's words against a lane's done claim. A message of the owner that reaches a lane after its claim withdraws
 * the claim (done-claim.ts withdrawClaim), whichever way it came: the lane panel, the task thread or a decision's
 * answer. The delivery does it at once (ci-follow.ts deliver); the watcher, the close and the merge ask again right
 * before they act, so a message that lands while they run, or whose withdrawal a crash cut short, still counts. What
 * the lead or the supervisor writes to a lane never withdraws a claim.
 */
import { isDecisionAnswer } from "./decision-delivery.ts";
import { withdrawClaim } from "./done-claim.ts";
import type { FlowDeps } from "./done-flow.ts";
import { type LaneMessage, openLaneMessages } from "./lane-messages.ts";
import { LaneOpsError } from "./lane-ops.ts";
import { errLine } from "./line-text.ts";
import { steeringQuestionId } from "./owner-questions.ts";
import { type Claim, claimVersion, type Lane, ownerWithdrew, statusOf } from "./registry.ts";

/** The subject of the owner's lane panel text sent as message `id` (lane-send.ts). */
export const ownerTextSubject = (id: string): string => `owner:${id}`;

/** Whether a lane message carries the owner's words: a lane panel text, a thread message, or a decision's answer. */
const fromOwner = (m: Pick<LaneMessage, "id" | "subject">): boolean =>
  m.subject === ownerTextSubject(m.id) || steeringQuestionId(m.id) !== undefined || isDecisionAnswer(m.id);

type ClaimedLane = Lane & { readonly claim: Claim };

/** Whether `lane` stands on a done claim the supervisor may still merge or close on. */
const standsClaimed = (lane: Lane | null): lane is ClaimedLane =>
  lane?.claim !== undefined && (statusOf(lane) === "done-claimed" || statusOf(lane) === "verified-done");

/**
 * What the owner's messages say about the claim: `replied` when one reached the lane after it reported done, `waiting`
 * when one is still on its way to the lane.
 */
const ownerWord = (deps: Pick<FlowDeps, "config">, lane: ClaimedLane): "replied" | "waiting" | undefined => {
  const messages = openLaneMessages(deps.config);
  try {
    const owners = messages.list({ lane: lane.key, states: ["queued", "delivered", "acked"] }).filter(fromOwner);
    const since = Date.parse(lane.claim.reportedAt ?? lane.claim.at);
    if (owners.some((m) => m.state !== "queued" && (m.deliveredAt ?? m.ackedAt ?? m.at) >= since)) return "replied";
    return owners.some((m) => m.state === "queued") ? "waiting" : undefined;
  } finally { messages.close(); }
};

const withdraw = async (deps: FlowDeps, key: string, why: string): Promise<void> => {
  const lane = await deps.registry.read(key);
  if (standsClaimed(lane)) await withdrawClaim(deps, lane, lane.claim, why, "owner");
};

const REPLIED = "the user replied after it";

/**
 * Withdraws lane `key`'s claim, if it stands on one, because of an owner's word that no lane message records (`why`: an
 * answered prompt, files in the task thread). A failure is logged: the owner's word itself went through.
 */
export const withdrawForOwner = async (deps: FlowDeps, key: string, why: string): Promise<void> => {
  try { await withdraw(deps, key, why); } catch (e) { console.error(`LANE_CLAIM_WITHDRAW_ERROR ${key} ${errLine(e)}`); }
};

/** Withdraws the claim an owner message reached the lane after. A failure is logged; the next watcher pass retries. */
export const withdrawIfReplied = async (deps: FlowDeps, key: string): Promise<void> => {
  try {
    const lane = await deps.registry.read(key);
    if (standsClaimed(lane) && ownerWord(deps, lane) === "replied") await withdraw(deps, key, REPLIED);
  } catch (e) {
    console.error(`LANE_CLAIM_WITHDRAW_ERROR ${key} ${errLine(e)}; retried on the next watcher pass`);
  }
};

/** `withdrawIfReplied` after a delivery of `message`, when it carries the owner's words and reached the lane. */
export const afterDelivery = async (deps: FlowDeps, message: LaneMessage): Promise<void> => {
  if (fromOwner(message) && (message.state === "delivered" || message.state === "acked")) await withdrawIfReplied(deps, message.lane);
};

/**
 * The watcher's part, before it settles `lane`: withdraws a claim the owner replied after, finishes a withdrawal a
 * crash cut short, and returns the LANE_NOT_DONE line the lead has not received yet (`heard` records its handover).
 */
export const watchOwnerWithdrawal = async (
  deps: FlowDeps, listed: Lane,
): Promise<{ readonly line: string; readonly id: string; readonly heard: () => Promise<unknown> } | undefined> => {
  await withdrawIfReplied(deps, listed.key);
  const lane = await deps.registry.read(listed.key);
  const objection = lane?.objection;
  if (!lane?.claim || !ownerWithdrew(lane) || !objection?.pending) return undefined;
  const line = await withdrawClaim(deps, lane, lane.claim, REPLIED, "owner");
  if (line === undefined) return undefined;
  const heard = () => deps.registry.patch(lane.key, (current) =>
    (current.objection?.at === objection.at ? { objection: { ...current.objection, pending: undefined } } : undefined));
  return { line, id: `claim-withdrawn:${lane.key}:${claimVersion(lane.claim)}`, heard };
};

const ending = new WeakMap<FlowDeps["registry"], Set<string>>();

/**
 * Holds every merge and close on lane `key`'s claim while its owner ends the lane (lane-end.ts), until the returned
 * function runs. Kept in memory: a supervisor that stops ends nothing any more.
 */
export const holdClaim = (registry: FlowDeps["registry"], key: string): (() => void) => {
  const keys = ending.get(registry) ?? new Set<string>();
  ending.set(registry, keys.add(key));
  return () => { keys.delete(key); };
};

const closing = new WeakMap<FlowDeps["registry"], Map<string, PromiseWithResolvers<void>>>();

/**
 * Marks lane `key` as closing, from right before a close looks for owner messages the last time (done-close.ts) until
 * the returned function runs. A text sent meanwhile waits for the close (closingNow) instead of reaching an agent that
 * is about to stop. Kept in memory: the supervisor both closes lanes and sends the owner's texts.
 */
export const beginClosing = (registry: FlowDeps["registry"], key: string): (() => void) => {
  const keys = closing.get(registry) ?? new Map<string, PromiseWithResolvers<void>>();
  const over = Promise.withResolvers<void>();
  closing.set(registry, keys.set(key, over));
  return () => { keys.delete(key); over.resolve(); };
};

/** Settles once lane `key`'s running close is over, closed or not; undefined while none runs. */
export const closingNow = (registry: FlowDeps["registry"], key: string): Promise<void> | undefined => closing.get(registry)?.get(key)?.promise;

/** The lane's agent as its machine's pane list has it; undefined when its runner cannot give the list. */
export const agentPane = async (deps: Pick<FlowDeps, "ops">, lane: Lane): Promise<"working" | "idle" | "gone" | undefined> => {
  try {
    const pane = (await deps.ops.panes(lane.machine)).find((p) => p.pane_id === lane.pane);
    return !pane ? "gone" : pane.agent_status === "working" ? "working" : "idle";
  } catch (e) {
    if (e instanceof LaneOpsError) return undefined;
    throw e;
  }
};

/**
 * Why the supervisor must not merge or close on `lane`'s claim at this moment, else undefined. `moved`: the claim no
 * longer stands (the owner replied, which withdraws it here, or it was withdrawn, objected to or replaced). Otherwise
 * the claim stands but waits: its owner is ending the lane, an owner message is still on its way to it, or its agent is
 * in a turn. The registry
 * and the messages are read last, with nothing awaited after them, so the caller acts on the newest state.
 */
export const claimHold = async (deps: FlowDeps, lane: Lane): Promise<"moved" | "owner ending the lane" | "owner message waiting" | "lane working" | undefined> => {
  const working = await agentPane(deps, lane) === "working";
  const fresh = await deps.registry.read(lane.key);
  if (!standsClaimed(fresh) || claimVersion(fresh.claim) !== claimVersion(lane.claim)) return "moved";
  if (ending.get(deps.registry)?.has(lane.key)) return "owner ending the lane";
  switch (ownerWord(deps, fresh)) {
    case "replied":
      await withdraw(deps, lane.key, REPLIED);
      return "moved";
    case "waiting": return "owner message waiting";
    case undefined: return working ? "lane working" : undefined;
  }
};
