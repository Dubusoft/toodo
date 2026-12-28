/**
 * What a lead that writes nothing more to its omo session is doing, read from the session's newest messages and the
 * status its terminal reports. omo records a model call only once it ends, so a session that ends in a user message or a
 * tool result is waiting for the model, and one that ends in an unanswered tool call is inside that tool.
 */

/** The newest turn of a session: what it waits for, and when its newest message and newest model answer were written. */
export type Turn = { readonly at: number; readonly answeredAt?: number; readonly waits: "model" | "tool" | "nothing" };

type Entry = {
  readonly type?: unknown; readonly timestamp?: unknown;
  readonly message?: { readonly role?: unknown; readonly stopReason?: unknown; readonly toolCallId?: unknown; readonly content?: unknown };
};

/** The newest turn in `tail` (the end of a session file); undefined when it holds no message. */
export const newestTurn = (tail: string): Turn | undefined => {
  let at: number | undefined;
  const answered = new Set<unknown>();
  for (const line of tail.trimEnd().split("\n").reverse()) {
    if (!line.includes('"message"')) continue;
    let entry: Entry | null;
    try { entry = JSON.parse(line); }
    catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    const message = entry?.message;
    const written = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (entry?.type !== "message" || !message || !Number.isFinite(written)) continue;
    const newest = at === undefined;
    at ??= written;
    if (message.role === "toolResult") answered.add(message.toolCallId);
    if (message.role !== "assistant") continue;
    // omo retries a failed call inside the same turn.
    if (message.stopReason === "error") return { at, answeredAt: written, waits: "model" };
    const calls = (Array.isArray(message.content) ? message.content as { type?: unknown; id?: unknown }[] : []).filter((part) => part?.type === "toolCall");
    const waits = calls.some((call) => !answered.has(call.id)) && message.stopReason !== "aborted" ? "tool" : newest ? "nothing" : "model";
    return { at, answeredAt: written, waits };
  }
  return at === undefined ? undefined : { at, waits: "model" };
};

/**
 * Why a lead may be stuck: a question, a permission prompt or another dialog waits on its screen (`dialog`), a model
 * call has not come back (`model`), one tool call is still running (`tool`), or a push started no turn (`deaf`).
 */
export type Stall = "dialog" | "model" | "tool" | "deaf";

/** `unheard`: an owner message waits and the last push wrote nothing to the session. */
export const stallOf = (status: string | undefined, turn: Turn | undefined, unheard: boolean): Stall | undefined => {
  if (status === "blocked") return "dialog";
  if (status === "working" && turn && turn.waits !== "nothing") return turn.waits;
  return unheard ? "deaf" : undefined;
};
