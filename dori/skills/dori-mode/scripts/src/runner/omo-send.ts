import { createHash } from "node:crypto";

import type { Runner } from "../run.ts";

/**
 * Delivering a lane message to the lane's running omo session over omo's thread RPC (`omo thread send`), instead of
 * typing it into the lane's pane. The text is one argv element, never a shell word, so backticks, quotes, `$(...)` and
 * newlines arrive as written. This is the path of Linux and macOS: omo refuses `omo thread` on win32, where lane.send
 * goes through the session's terminal endpoint instead (omo-watch.ts `OmoWatch.steer`).
 */

/** How long one `omo thread send` may take; omo answers a live session in well under a second. */
const OMO_SEND_TIMEOUT_MS = 10_000;
/**
 * Current omo reports `new_turn` for a started turn, `steer` for a steered running turn, and `follow_up` for a queued
 * follow-up. Older omo reports `started`, `steered`, and `queued` for those delivery kinds.
 */
const TAKEN = new Set(["started", "queued", "steered", "new_turn", "steer", "follow_up"]);

/**
 * - `delivered`: omo took the text (`delivery` is omo's delivery kind; `deduplicated` when the key was already applied).
 * - `unavailable`: omo did not take it, or did not say so in time (`reason` says why); never retry by typing. A text
 *   omo keeps for a session that nothing runs (`queued_offline`) is one too, also when a retry finds it still kept.
 */
export type OmoSendResult =
  | { readonly kind: "delivered"; readonly delivery: string; readonly deduplicated: boolean }
  | { readonly kind: "unavailable"; readonly reason: string };

type OmoSendInput = { readonly session: string; readonly cwd: string; readonly text: string; readonly key: string };

/**
 * The lane message a `lane.send` `cmdId` carries: the supervisor's `op:<operation>:<attempt>` (ci-follow.ts
 * deliverLaneMessage) less its attempt, so a retry keeps the message's key; any other `cmdId` is its own message.
 */
export const sendMessageId = (cmdId: string): string => /^(op:.+):\d+$/.exec(cmdId)?.[1] ?? cmdId;

/** The idempotency key of one lane message: stable across retries of `messageId`, else of the same text to the same lane. */
export const omoSendKey = (lane: string, text: string, messageId?: string): string =>
  `dori-${createHash("sha256").update(messageId !== undefined ? `${lane}\0id\0${messageId}` : `${lane}\0text\0${text}`).digest("hex").slice(0, 32)}`;

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const once = async (
  run: Runner, input: OmoSendInput, allScope: boolean,
): Promise<OmoSendResult & { readonly notFound?: true; readonly conflict?: true }> => {
  const argv = ["omo", "thread", "send", input.session, input.text, "--mode", "auto", "--idempotency-key", input.key, "--json", ...(allScope ? ["--all-scope"] : [])];
  let ran;
  try {
    ran = await run(argv, { cwd: input.cwd, timeoutMs: OMO_SEND_TIMEOUT_MS });
  } catch (e) {
    return { kind: "unavailable", reason: `omo not run: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (ran.timedOut) return { kind: "unavailable", reason: `omo thread send timed out after ${OMO_SEND_TIMEOUT_MS} ms` };
  let answer: Record<string, unknown> | undefined;
  try { answer = record(JSON.parse(ran.out)); } catch { answer = undefined; }
  const error = record(answer?.error);
  if (answer?.kind === "error" && error) {
    const code = typeof error.code === "string" ? error.code : "unknown";
    return { kind: "unavailable", reason: `omo ${code}`, ...(code === "not_found" || code === "scope_denied" ? { notFound: true as const } : {}),
      ...(code === "idempotency_conflict" ? { conflict: true as const } : {}) };
  }
  if (ran.code !== 0) return { kind: "unavailable", reason: `omo exit ${ran.code}${ran.err ? `: ${ran.err.slice(0, 160)}` : ""}` };
  if (answer?.kind !== "ok") return { kind: "unavailable", reason: "omo answered no ok JSON" };
  const delivery = record(answer.delivery)?.kind;
  const kept = typeof delivery === "string" && !TAKEN.has(delivery) && record(answer.outcome)?.kind !== "applied";
  if (answer.deduplicated === true && !kept) return { kind: "delivered", delivery: typeof delivery === "string" ? delivery : "applied", deduplicated: true };
  if (typeof delivery === "string" && TAKEN.has(delivery)) return { kind: "delivered", delivery, deduplicated: false };
  return { kind: "unavailable", reason: `omo delivery ${typeof delivery === "string" ? delivery : "missing"}` };
};

/**
 * Sends `text` to omo session `session` with `omo thread send --mode auto` in the lane's `cwd` (omo resolves threads in
 * the caller's workspace), retrying once with `--all-scope` when omo finds no such thread there (`not_found`) or finds
 * it outside that workspace (`scope_denied`). Anything short of a delivery omo reports reads `unavailable`: a missing binary, a non-zero exit, a timeout, unparsable output, an omo
 * error (`host_unavailable` when the host runs no omo session, `not_found`, `not_resumable`, ...), or a conflict or
 * hold. omo refuses a key it took for another session (`idempotency_conflict`): the lane switched sessions since the
 * message was first tried, so it goes to this one under a key of its own.
 */
export const omoThreadSend = async (run: Runner, input: OmoSendInput): Promise<OmoSendResult> => {
  const attempt = async (key: string) => {
    const first = await once(run, { ...input, key }, false);
    return first.kind === "unavailable" && first.notFound ? once(run, { ...input, key }, true) : first;
  };
  const sent = await attempt(input.key);
  const last = sent.kind === "unavailable" && sent.conflict
    ? await attempt(omoSendKey(input.session, input.text, input.key)) : sent;
  return last.kind === "unavailable" ? { kind: last.kind, reason: last.reason } : last;
};
