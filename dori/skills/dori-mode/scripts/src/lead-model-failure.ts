/**
 * The lead's failed model calls, read from its omo session: omo records a failed call as an assistant
 * message with `stopReason: "error"` and the provider's text in `errorMessage`.
 */

/** The model calls that failed in a row at a session's end: when the first and the last failed, and the last error. */
export type FailedCalls = { readonly since: number; readonly last: number; readonly error: string };

/** Failures a new lead process meets again: only time (a usage limit) or a person (a sign-in) ends them. */
const LIMIT = /usage limit|rate limit|quota|too many requests|\b429\b|credit balance/i;
const LOGIN = /No API key|token (?:has )?expired|sign-in expired|401 Unauthorized|authentication_(?:error|failed)|not logged in|please (?:run \/)?log ?in/i;

/** What stops the calls: `limit` and `login` outlast a restart, `other` may be the process itself. */
export type FailureCause = "limit" | "login" | "other";

export const failureCause = (error: string): FailureCause => LOGIN.test(error) ? "login" : LIMIT.test(error) ? "limit" : "other";

/**
 * How the newest model calls in `tail` (the end of a session file) went: the failed ones when the newest failed, "ok"
 * when it did not, undefined when the tail holds no finished call.
 */
export const newestCalls = (tail: string): FailedCalls | "ok" | undefined => {
  let failed: FailedCalls | undefined;
  for (const line of tail.trimEnd().split("\n").reverse()) {
    if (!line.includes('"assistant"')) continue;
    let entry: { type?: unknown; timestamp?: unknown; message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown } } | null;
    try { entry = JSON.parse(line); }
    catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    if (entry.message.stopReason !== "error") return failed ?? "ok";
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isFinite(at)) continue;
    failed = failed ? { ...failed, since: at } : { since: at, last: at, error: String(entry.message.errorMessage ?? "") };
  }
  return failed;
};
