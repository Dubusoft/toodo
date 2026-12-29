/**
 * The lane panel's Conversation tab reads lane `key`'s conversation with `GET /api/supervisor/lanes/<key>/conversation`
 * and sends the owner's messages to the lane with `POST /api/supervisor/lanes/<key>/messages`
 * (`src/lib/lane-conversation.ts`), signed in as the scheduled jobs panel's calls are. It answers the question prompt
 * the lane shows with `POST /api/supervisor/lanes/<key>/answer` the same way, reads what one tool call put out, as its
 * row is unfolded, with `GET /api/supervisor/lanes/<key>/tool-output`, and lists a folder of the lane's working
 * folder for the composer's `@` menu with `GET /api/supervisor/lanes/<key>/dir?path=<path>` and the commands the
 * lane's agent takes for its `/` menu with `GET /api/supervisor/lanes/<key>/commands`.
 */
import {
  laneAnswerPath,
  laneCommandsPath,
  laneConversationPath,
  laneDirPath,
  laneFilesPath,
  laneMessagesPath,
  laneToolOutputPath,
  type LaneAnswerReply,
  type LaneAnswerRequest,
  type LaneCommandsReply,
  type LaneConversationReply,
  type LaneDirReply,
  type LaneFileReply,
  type LaneSendReply,
  type LaneToolOutput,
  type LaneToolOutputReply,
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
    (answer) =>
      "delivery" in answer &&
      (answer.delivery === "delivered" || answer.delivery === "unconfirmed" || answer.delivery === "starting"),
  );

/** Whether `body` reads as the core's answer to an answer: taken, which carries nothing more, or a refusal. */
const isAnswerReply = (body: unknown): body is LaneAnswerReply => readsAs(body, () => true);

/** Whether `body` reads as the core's answer to a listing: a folder's entries, or a refusal. */
const isDirReply = (body: unknown): body is LaneDirReply =>
  readsAs(
    body,
    (answer) =>
      "dir" in answer &&
      typeof answer.dir === "object" &&
      answer.dir !== null &&
      "entries" in answer.dir &&
      Array.isArray(answer.dir.entries),
  );

/** Whether `body` reads as the core's answer to a read of the lane's commands: the list, or a refusal. */
const isCommandsReply = (body: unknown): body is LaneCommandsReply =>
  readsAs(body, (answer) => "commands" in answer && Array.isArray(answer.commands));

/** Whether `body` reads as the core's answer to a file: the path it has on the lane's machine, or a refusal. */
const isFileReply = (body: unknown): body is LaneFileReply =>
  readsAs(body, (answer) => "path" in answer && typeof answer.path === "string");

/** Whether `body` reads as the core's answer to a read of one tool call's output: the output, or a refusal. */
const isToolOutputReply = (body: unknown): body is LaneToolOutputReply =>
  readsAs(body, (answer) => "output" in answer && (answer.output === null || typeof answer.output === "string"));

/** `Request` without its `laneKey`, one member of a union at a time: the body of a lane route, which names the lane. */
type RouteBody<Request> = Request extends unknown ? Omit<Request, "laneKey"> : never;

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
 * read. `before`, the `older` offset of the oldest entries shown, reads the page of entries before them instead, in the
 * lane's stretch `visit` (`olderVisit`) when the offset came with one.
 */
export function readLaneConversation(
  key: string,
  options: {
    readonly after?: number; readonly before?: number; readonly visit?: number; readonly signal?: AbortSignal;
  } = {},
): Promise<LaneConversationReply> {
  return laneRequest(
    laneConversationPath(key, options.after, options.before, options.visit),
    { signal: options.signal },
    isConversationReply,
  );
}

/**
 * Reads what the tool call of entry `entry` of lane `key`'s conversation put out, whose message starts at `line` of the
 * session's file as the entry said; `session` is that of an entry of one of the lane's earlier sessions. A refusal
 * throws with why.
 */
export async function readLaneToolOutput(
  key: string,
  entry: string,
  line: number | undefined,
  options: { readonly session?: string; readonly signal?: AbortSignal } = {},
): Promise<LaneToolOutput> {
  const reply = await laneRequest(
    laneToolOutputPath(key, entry, line, options.session),
    { signal: options.signal },
    isToolOutputReply,
  );
  if (!reply.ok) throw new Error(reply.error);
  return reply;
}

/**
 * Sends `text` to lane `key` as the owner's message, under `clientId`, which a retry of the text repeats so that the
 * lane gets it once. The core answers with a `LaneSendReply` whatever its status (a question prompt the lane shows is a
 * 409, a runner away a 503), so such a refusal is the reply too.
 */
export function sendLaneMessage(key: string, text: string, clientId: string): Promise<LaneSendReply> {
  return laneRequest(
    laneMessagesPath(key),
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, clientId }) },
    isSendReply,
  );
}

/**
 * Puts `file` on the machine of lane `key`, one without a task, and gives its path there. A refusal throws with why.
 */
export async function sendLaneFile(key: string, file: File): Promise<string> {
  const reply = await laneRequest(
    laneFilesPath(key, file.name),
    { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file },
    isFileReply,
  );
  if (!reply.ok) throw new Error(reply.error);
  return reply.path;
}

/**
 * Answers the question or approval prompt lane `key` shows with `answer`: one of its options, or the owner's own words,
 * for the prompt `answer.question` names. The core answers with a `LaneAnswerReply` whatever its status (a prompt the
 * lane no longer shows is `stale`, a runner away a 503), so such a refusal is the reply too.
 */
export function answerLaneQuestion(key: string, answer: RouteBody<LaneAnswerRequest>): Promise<LaneAnswerReply> {
  return laneRequest(
    laneAnswerPath(key),
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(answer) },
    isAnswerReply,
  );
}

/**
 * Lists folder `path` of lane `key`'s working folder ("" for the working folder itself), as the lane's runner reads it.
 * The core answers with a `LaneDirReply` whatever its status (a folder it does not find is a 404, a runner that cannot
 * list one a 503), so such a refusal is the reply too. `signal` aborts the read.
 */
export function readLaneDir(
  key: string,
  path: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<LaneDirReply> {
  return laneRequest(laneDirPath(key, path), { signal: options.signal }, isDirReply);
}

/** Lists the commands lane `key`'s agent takes now. A refusal is the reply too, as for `readLaneDir`. */
export function readLaneCommands(key: string): Promise<LaneCommandsReply> {
  return laneRequest(laneCommandsPath(key), {}, isCommandsReply);
}
