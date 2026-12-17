/**
 * The lane panel's Conversation tab reads lane `key`'s conversation with `GET /api/supervisor/lanes/<key>/conversation`
 * (`src/lib/lane-conversation.ts`), signed in as the scheduled jobs panel's calls are.
 */
import { laneConversationPath, type LaneConversationReply } from "@/lib/lane-conversation";
import { LocalizedError } from "@/lib/error-messages";
import { serverFetch } from "@/web/connection";
import { ApiFailure, credentials, forgetRejected, rejectedByServer } from "@/web/session";

/** Whether `body` reads as the core's answer: a window of entries, or a refusal with its code and why. */
function isReply(body: unknown): body is LaneConversationReply {
  if (typeof body !== "object" || body === null || !("ok" in body)) return false;
  if (body.ok === true) {
    return (
      "conversation" in body &&
      typeof body.conversation === "object" &&
      body.conversation !== null &&
      "entries" in body.conversation &&
      Array.isArray(body.conversation.entries)
    );
  }
  return body.ok === false && "code" in body && typeof body.code === "string" && "error" in body && typeof body.error === "string";
}

/**
 * Reads lane `key`'s conversation. The core answers with a `LaneConversationReply` whatever its status (a lane it does
 * not know is a 404, a runner that cannot read it a 503), so such a refusal is the reply too. An answer that is not
 * one, such as a proxy's or an older server's, throws with its message, and a request that did not reach the server
 * says there is no connection. `after`, the version of the last window read, lets the runner hold the answer until
 * the conversation changes; `signal` aborts such a held read.
 */
export async function readLaneConversation(
  key: string,
  options: { readonly after?: number; readonly signal?: AbortSignal } = {},
): Promise<LaneConversationReply> {
  const signedIn = credentials();
  if (signedIn === null) throw new LocalizedError((m) => m.app.connection.noToken);
  let response: Response;
  try {
    response = await serverFetch(laneConversationPath(key, options.after), { headers: signedIn, signal: options.signal });
  } catch (error) {
    if (error instanceof TypeError) throw new LocalizedError((m) => m.app.connection.disconnected);
    throw error;
  }
  if (await rejectedByServer(response)) {
    forgetRejected(signedIn);
    throw new LocalizedError((m) => m.app.connection.tokenRejected);
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the text itself says why below.
  }
  if (isReply(body)) return body;
  const message =
    typeof body === "object" && body !== null && "message" in body && typeof body.message === "string"
      ? body.message
      : text.trim() || `${response.status} ${response.statusText}`;
  throw new ApiFailure(response.status, message, null);
}
