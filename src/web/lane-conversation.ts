/**
 * The lane panel's Conversation tab reads lane `key`'s conversation with `GET /api/supervisor/lanes/<key>/conversation`
 * and sends the owner's messages to the lane with `POST /api/supervisor/lanes/<key>/messages`
 * (`src/lib/lane-conversation.ts`), signed in as the scheduled jobs panel's calls are.
 */
import {
  laneConversationPath,
  laneMessagesPath,
  type LaneConversationReply,
  type LaneSendReply,
} from "@/lib/lane-conversation";
import { LocalizedError } from "@/lib/error-messages";
import { serverFetch } from "@/web/connection";
import { ApiFailure, credentials, forgetRejected, rejectedByServer } from "@/web/session";

/** Whether `body` reads as a core answer: an `ok` one as `isOk` reads it, or a refusal with its code and why. */
function readsAs(body: unknown, isOk: (answer: object) => boolean): boolean {
  if (typeof body !== "object" || body === null || !("ok" in body)) return false;
  if (body.ok === true) return isOk(body);
  return body.ok === false && "code" in body && typeof body.code === "string" && "error" in body && typeof body.error === "string";
}

/** Whether `body` reads as the core's answer to a read: a window of entries, or a refusal. */
const isConversationReply = (body: unknown): body is LaneConversationReply =>
  readsAs(
    body,
    (answer) =>
      "conversation" in answer &&
      typeof answer.conversation === "object" &&
      answer.conversation !== null &&
      "entries" in answer.conversation &&
      Array.isArray(answer.conversation.entries),
  );

/** Whether `body` reads as the core's answer to a send: how far the text got, or a refusal. */
const isSendReply = (body: unknown): body is LaneSendReply =>
  readsAs(
    body,
    (answer) => "delivery" in answer && (answer.delivery === "delivered" || answer.delivery === "unconfirmed"),
  );

/**
 * Requests lane route `path` of the core, signed in, and returns the core's answer as `isReply` reads it, whatever its
 * status: the core answers a refusal with its code and why too. An answer that is not one, such as a proxy's or an
 * older server's, throws with its message, and a request that did not reach the server says there is no connection.
 */
async function laneRequest<Reply>(
  path: string,
  init: RequestInit,
  isReply: (body: unknown) => body is Reply,
): Promise<Reply> {
  const signedIn = credentials();
  if (signedIn === null) throw new LocalizedError((m) => m.app.connection.noToken);
  let response: Response;
  try {
    response = await serverFetch(path, { ...init, headers: { ...signedIn, ...init.headers } });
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

/**
 * Reads lane `key`'s conversation. The core answers with a `LaneConversationReply` whatever its status (a lane it does
 * not know is a 404, a runner that cannot read it a 503), so such a refusal is the reply too. `after`, the version of
 * the last window read, lets the runner hold the answer until the conversation changes; `signal` aborts such a held
 * read.
 */
export function readLaneConversation(
  key: string,
  options: { readonly after?: number; readonly signal?: AbortSignal } = {},
): Promise<LaneConversationReply> {
  return laneRequest(laneConversationPath(key, options.after), { signal: options.signal }, isConversationReply);
}

/**
 * Sends `text` to lane `key` as the owner's message. The core answers with a `LaneSendReply` whatever its status (a
 * question prompt the lane shows is a 409, a runner away a 503), so such a refusal is the reply too.
 */
export function sendLaneMessage(key: string, text: string): Promise<LaneSendReply> {
  return laneRequest(
    laneMessagesPath(key),
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) },
    isSendReply,
  );
}
