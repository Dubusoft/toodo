import { isRecord } from "../guards.ts";
import { failureCause, type FailureCause } from "../lead-model-failure.ts";

/**
 * Whether a failed model call stopped a lane, read from what its omo session says (runner/omo-watch.ts) and never from
 * the words on its screen: omo ends a failed call as an assistant message with `stopReason: "error"`, and the session's
 * lifecycle says whether omo goes on by itself.
 */

/** Why a lane's model calls stopped it, with omo's id of the provider and the accounts omo names as refused. */
export type ModelStop = { readonly cause: FailureCause; readonly provider?: string; readonly accounts?: readonly string[] };

const listOf = (value: unknown): readonly Record<string, unknown>[] => (Array.isArray(value) ? value : []).filter(isRecord);

/** The diagnostic categories of a call only a new sign-in can make work. */
const SIGN_IN_CATEGORIES: ReadonlySet<unknown> = new Set(["auth", "sign_in_required"]);

/** How the model call that ended as `message` went; undefined for another message and for a call someone aborted. */
export const callOutcome = (message: unknown): ModelStop | "ok" | undefined => {
  if (!isRecord(message) || message.role !== "assistant" || message.stopReason === "aborted") return undefined;
  if (message.stopReason !== "error") return "ok";
  const diagnostic = isRecord(message.providerDiagnostic) ? message.providerDiagnostic : {};
  const pool = isRecord(diagnostic.accountPool) ? diagnostic.accountPool : {};
  const accounts = listOf(pool.accounts).flatMap(({ name }) => typeof name === "string" && name ? [name] : []);
  return {
    cause: SIGN_IN_CATEGORIES.has(diagnostic.category) ? "login" : failureCause(String(message.errorMessage ?? "")),
    ...(typeof message.provider === "string" && message.provider ? { provider: message.provider } : {}),
    ...(accounts.length ? { accounts } : {}),
  };
};

/**
 * What the session's `lifecycle` says of a failed last call: `running` while it works or omo retries the call at once,
 * `waiting` while a job of its own will wake it, such as an active goal that tries the call again, else `stopped`.
 */
export const callStanding = (lifecycle: unknown): "running" | "waiting" | "stopped" => {
  const state = isRecord(lifecycle) ? lifecycle.state : undefined;
  if (state === "running" || state === "waiting_children") return "running";
  return state === "waiting_background" ? "waiting" : "stopped";
};

/** Whether the last call may have failed under `lifecycle`: not when the session is done or only asks a question. */
export const mayHaveFailed = (lifecycle: unknown): boolean => {
  if (!isRecord(lifecycle)) return false;
  const waiting = isRecord(lifecycle.waitingOn) ? lifecycle.waitingOn : {};
  if (lifecycle.state === "waiting_human") return listOf(waiting.human).some(({ kind }) => kind === "goal_blocked" || kind === "goal_paused");
  return ["failed", "paused", "held", "waiting_background"].includes(String(lifecycle.state));
};
