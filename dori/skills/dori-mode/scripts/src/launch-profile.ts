import { agentProfileOf, LaneOpsError, machineRunner } from "./lane-ops.ts";
import { ProfileRefusal } from "./launch.ts";
import type { Lane } from "./registry.ts";
import { LOCAL_RUNNER } from "./runner/serve.ts";

/**
 * How a runner says its runner-config `agents` lack the profile a lane asked for: its policy refuses a `lane.start`
 * without naming the profile, and a `lane.recover` (or a profile with an empty argv) fails naming it.
 */
const PROFILE_RULE = /\bRUNNER_CMD_REJECTED agent-profile\b|\bRUNNER_LANE_PROFILE_UNKNOWN (\S+)/;

/** The refusal in a runner's failure (an error or a `cmd.result` detail) when it lacks the lane's agent profile. */
export const runnerProfileRefusal = (lane: Pick<Lane, "key" | "machine" | "review" | "sandbox">, error: unknown): ProfileRefusal | undefined => {
  const detail = error instanceof LaneOpsError ? error.detail : error instanceof Error ? error.message : String(error);
  const match = PROFILE_RULE.exec(detail);
  if (!match) return undefined;
  const profile = match[1] ?? agentProfileOf(lane);
  const label = machineRunner(lane.machine);
  const setup = `dori runner setup${label === LOCAL_RUNNER ? "" : ` --machine ${label}`}`;
  const fix = `add agents.${profile} to runner-config.json on runner ${label} (${profile === "review" ? `${setup} copies it from agents.sandboxed, or ` : ""}${setup} --set 'agents={...}' replaces the whole map, so keep the other profiles)`;
  return new ProfileRefusal(lane.key, profile, `runner ${label} has no agent profile ${JSON.stringify(profile)} (${detail.replace(/\s+/g, " ").trim()})`, fix);
};

/**
 * The one notice of a recovery stopped by a missing profile. The recovery and the hub, which reads the runner's answer
 * from its journal, both send it, so its id is the recovery attempt's: the journal takes it once.
 */
export const profileRecoveryNotice = (lane: Lane, refusal: ProfileRefusal): { readonly id: string; readonly line: string } => ({
  id: `recovery-profile:${JSON.stringify([lane.key, lane.openedAt, lane.lastRecoveryAt])}`,
  line: `LANE_RECOVERY_ERROR ${lane.key} agent-profile-missing: ${refusal.message}; the lane is not relaunched until dori recover ${lane.key}`,
});
