import { resolveLaneContext } from "./runner/lane-identity.ts";

/** The lane this process runs inside (`DORI_LANE_KEY`, lane-identity.ts), or undefined for the lead. */
export const callerLane = (env: Readonly<Record<string, string | undefined>> = process.env): string | undefined => resolveLaneContext(env);

/** Why a lane may not run `command` on lane `target`, or undefined when it may (the lead always may). */
export const laneActRefusal = (caller: string | undefined, command: string, target: string): string | undefined =>
  caller === undefined || caller === target ? undefined : `LANE_PERMISSION_DENIED lane ${caller} may not ${command} lane ${target}; only its own key (the lead can act on any lane)`;

/**
 * Why `caller` may not run `dori send`, or undefined for the lead. Only the lead talks to the owner: a lane, even in its
 * own work thread, asks the owner with omo's question tool ask_user_question (or the lead with a blocked report).
 */
export const laneSendRefusal = (caller: string | undefined): string | undefined =>
  caller === undefined
    ? undefined
    : `LANE_PERMISSION_DENIED lane ${caller} may not run send; it is lead-only. Ask the lead instead: dori report ${caller} blocked --text "<what you need from the lead>"; ask the owner a decision with omo's question tool ask_user_question (waitForAnswer true, 2-9 options)`;

/**
 * Why `caller` may not run `dori decision`, or undefined for the lead. Only the lead opens, closes and lists owner
 * decisions: a lane asks with omo's question tool, which the runner reports and the supervisor opens as a decision.
 */
export const laneDecisionRefusal = (caller: string | undefined): string | undefined =>
  caller === undefined
    ? undefined
    : `LANE_PERMISSION_DENIED lane ${caller} may not run decision; it is lead-only. Ask the owner with omo's question tool ask_user_question (waitForAnswer true, 2-9 options, one decision per question, one question call open at a time); without that tool ask the lead: dori report ${caller} blocked --text "<what you need decided>"`;
