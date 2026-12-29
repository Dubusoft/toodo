// A lane's conversation on the core: `GET /api/supervisor/lanes/<key>/conversation` answers the newest window of the
// lane's omo session (`src/lib/lane-conversation.ts`). The core reads nothing itself: the host hands the request to the
// supervisor Worker (`LaneBridge.conversation`), which asks the lane's runner. Whoever may watch a lane's screen may
// read it (`LaneRoutes.refuseWatch`), so the route checks no caller of its own. A server without the supervisor
// (`toodo-server`, or the host in safe mode) answers 503. Nothing here logs the conversation.
// `?after=<version>` passes on the version the app holds, so the runner may hold the answer until the session changes
// (`LANE_CONVERSATION_WAIT_MS`); such a request is kept open past the server's idle timeout. `?before=<offset>` asks
// instead for the page of entries before that byte offset of the session's file (`LaneConversation.older`), which is
// answered at once; a request never takes both. `?outputs=ask` asks for entries without what finished tool calls put
// out; an app that does not send it gets the outputs in them. `?sessions=all` asks for pages that lead on through every
// session the lane had open, and `visit=<n>` (`LaneConversation.olderVisit`) goes with their `before`.
//
// `GET /api/supervisor/lanes/<key>/tool-output?entry=<id>&line=<offset>` answers what the tool call of one entry put
// out (`LaneBridge.toolOutput`, read on the lane's runner), as its row is unfolded; `session=<id>` names the session of
// an entry of an earlier one. The same watcher rule applies, and nothing here logs the output.
//
// `GET /api/supervisor/lanes/<key>/dir?path=<folder>` lists one folder of the lane's working folder for the composer's
// "@" picker (`LaneBridge.dir`, read on the lane's runner). The same watcher rule applies; a path that is no folder
// path (`isLaneDirPath`) is refused here, before it reaches a runner, and nothing here logs the path.
//
// `GET /api/supervisor/lanes/<key>/commands` lists the commands the lane's agent takes, for the composer's "/" menu
// (`LaneBridge.commands`, read on the lane's runner). The same watcher rule applies.
//
// `POST /api/supervisor/lanes/<key>/messages` sends the owner's text to the lane (`LaneBridge.send`, delivered as
// `dori lane send` does). Only a caller that may control a lane's terminal may send (`LaneRoutes.refuseControl`): a
// read-only device is refused. Nothing here logs the text. `clientId`, the app's id of the text, becomes part of the
// lane message's id, so its length and characters are checked here; an older app sends none.
//
// `POST /api/supervisor/lanes/<key>/files?name=<file name>` puts a file the owner attached on the lane's machine
// (`LaneBridge.file`) and answers its path there. The same caller rule applies, and nothing here logs the file or name.
//
// `POST /api/supervisor/lanes/<key>/answer` answers the prompt a lane shows on screen with one of its options or with
// the owner's own text (`LaneBridge.answer`): the body names the question it answers, so the runner refuses a prompt
// that has changed meanwhile (409). The same caller rule as the message route applies, and nothing here logs the text.

import {
  type LaneAnswerReply, type LaneAnswerRequest, isLaneDirPath, isLaneEntryId, isLaneSessionId, LANE_SEND_TEXT_MAX, type LaneCommandsReply, type LaneConversationReply,
  LANE_FILE_MAX_BYTES, type LaneDirReply, type LaneFileReply, type LaneSendReply, type LaneSendRequest, type LaneToolOutputReply,
} from "../../../src/lib/lane-conversation.ts";
import { json } from "../surface/auth.ts";
import type { LaneBridge } from "./lane-terminal.ts";

/** What a lane key may hold: the letters, digits, dots, underscores and hyphens the supervisor names its lanes with. */
const LANE_KEY = /^[A-Za-z0-9._-]{1,100}$/;

const NO_STORE = { "cache-control": "no-store" } as const;

const failure = (status: 400 | 404 | 503, code: Extract<LaneConversationReply, { ok: false }>["code"], error: string): Response =>
  json(status, { ok: false, code, error } satisfies LaneConversationReply, NO_STORE);

const STATUS = { "not-found": 404, unsupported: 503, slow: 503, unavailable: 503 } as const;

/**
 * Query parameter `name` (`after`, `before`, `visit` or `line`): absent, or a non-negative safe integer written in
 * decimal digits; `null` when neither.
 */
function numberOf(url: URL, name: "after" | "before" | "visit" | "line"): number | undefined | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const value = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) ? value : null;
}

/** `GET /api/supervisor/lanes/<key>/conversation`, for a caller already admitted as a lane watcher. */
export async function conversation(
  bridge: LaneBridge | null,
  key: string,
  request: Request,
  keepOpen: () => void,
): Promise<Response> {
  if (!LANE_KEY.test(key)) return failure(400, "not-found", "the lane key is not a lane key");
  const url = new URL(request.url);
  const after = numberOf(url, "after");
  if (after === null) return failure(400, "unavailable", "after is not a conversation version");
  const before = numberOf(url, "before");
  if (before === null) return failure(400, "unavailable", "before is not a conversation offset");
  if (after !== undefined && before !== undefined) return failure(400, "unavailable", "a read takes after or before, not both");
  const visit = numberOf(url, "visit");
  if (visit === null) return failure(400, "unavailable", "visit is not a place on the lane's session list");
  const allSessions = url.searchParams.get("sessions") === "all";
  if (visit !== undefined && (before === undefined || !allSessions)) {
    return failure(400, "unavailable", "a visit goes with before, in a read of all sessions");
  }
  if (bridge === null) return failure(503, "unavailable", "the Dori supervisor does not run in this server");
  // Only a read after a version may be held; a page before an offset is answered at once.
  if (after !== undefined) keepOpen();
  let reply: LaneConversationReply;
  try {
    reply = await bridge.conversation({
      laneKey: key, ...(after !== undefined ? { after } : {}), ...(before !== undefined ? { before } : {}),
      ...(url.searchParams.get("outputs") === "ask" ? { outputOnDemand: true as const } : {}),
      ...(allSessions ? { allSessions: true as const } : {}), ...(visit !== undefined ? { visit } : {}),
    });
  } catch (error) {
    return failure(503, "unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(STATUS[reply.code], reply, NO_STORE);
}

const OUTPUT_STATUS = { "not-found": 404, unsupported: 503, unavailable: 503 } as const;

const outputFailure = (code: Extract<LaneToolOutputReply, { ok: false }>["code"], error: string, status: number = OUTPUT_STATUS[code]): Response =>
  json(status, { ok: false, code, error } satisfies LaneToolOutputReply, NO_STORE);

/** `GET /api/supervisor/lanes/<key>/tool-output`, for a caller already admitted as a lane watcher. */
export async function toolOutput(bridge: LaneBridge | null, key: string, request: Request): Promise<Response> {
  if (!LANE_KEY.test(key)) return outputFailure("not-found", "the lane key is not a lane key", 400);
  const url = new URL(request.url);
  const entry = url.searchParams.get("entry") ?? "";
  if (!isLaneEntryId(entry)) return outputFailure("not-found", "the entry is not an entry id", 400);
  const line = numberOf(url, "line");
  if (line === null) return outputFailure("not-found", "line is not a conversation offset", 400);
  const session = url.searchParams.get("session") ?? undefined;
  if (session !== undefined && !isLaneSessionId(session)) return outputFailure("not-found", "the session is not a session id", 400);
  if (bridge === null) return outputFailure("unavailable", "the Dori supervisor does not run in this server");
  let reply: LaneToolOutputReply;
  try {
    reply = await bridge.toolOutput({
      laneKey: key, entry, ...(line !== undefined ? { line } : {}), ...(session !== undefined ? { session } : {}),
    });
  } catch (error) {
    return outputFailure("unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(OUTPUT_STATUS[reply.code], reply, NO_STORE);
}

const DIR_STATUS = { "not-found": 404, unsupported: 503, unavailable: 503, invalid: 400 } as const;

const dirFailure = (code: Extract<LaneDirReply, { ok: false }>["code"], error: string, status: number = DIR_STATUS[code]): Response =>
  json(status, { ok: false, code, error } satisfies LaneDirReply, NO_STORE);

/** `GET /api/supervisor/lanes/<key>/dir`, for a caller already admitted as a lane watcher. */
export async function dir(bridge: LaneBridge | null, key: string, request: Request): Promise<Response> {
  if (!LANE_KEY.test(key)) return dirFailure("not-found", "the lane key is not a lane key", 400);
  const path = new URL(request.url).searchParams.get("path") ?? "";
  if (!isLaneDirPath(path)) return dirFailure("invalid", "the path is not a folder path");
  if (bridge === null) return dirFailure("unavailable", "the Dori supervisor does not run in this server");
  let reply: LaneDirReply;
  try {
    reply = await bridge.dir({ laneKey: key, path });
  } catch (error) {
    return dirFailure("unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(DIR_STATUS[reply.code], reply, NO_STORE);
}

const COMMANDS_STATUS = { "not-found": 404, unsupported: 503, "no-bridge": 503, unavailable: 503 } as const;

const commandsFailure = (code: Extract<LaneCommandsReply, { ok: false }>["code"], error: string, status: number = COMMANDS_STATUS[code]): Response =>
  json(status, { ok: false, code, error } satisfies LaneCommandsReply, NO_STORE);

/** `GET /api/supervisor/lanes/<key>/commands`, for a caller already admitted as a lane watcher. */
export async function commands(bridge: LaneBridge | null, key: string): Promise<Response> {
  if (!LANE_KEY.test(key)) return commandsFailure("not-found", "the lane key is not a lane key", 400);
  if (bridge === null) return commandsFailure("unavailable", "the Dori supervisor does not run in this server");
  let reply: LaneCommandsReply;
  try {
    reply = await bridge.commands({ laneKey: key });
  } catch (error) {
    return commandsFailure("unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(COMMANDS_STATUS[reply.code], reply, NO_STORE);
}

/** The largest body of a message to a lane: `LANE_SEND_TEXT_MAX` characters, each escaped in JSON at worst. */
export const LANE_SEND_BODY_LIMIT = 64 * 1024;

const SEND_STATUS = {
  asking: 409, takeover: 409, "not-found": 404, invalid: 400, unavailable: 503,
  "no-session": 409, manual: 409, "no-slot": 409, "runner-away": 503, "runner-outdated": 503, "start-failed": 503,
} as const;

const sendFailure = (code: Extract<LaneSendReply, { ok: false }>["code"], error: string, status: number = SEND_STATUS[code]): Response =>
  json(status, { ok: false, code, error } satisfies LaneSendReply, NO_STORE);

/** What a text's client id may be: the longest lane key and it still fit the 120 characters of a lane message id. */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,48}$/;

/** The message a body `{ text, clientId? }` carries, or why it is none. */
function messageOf(body: string, laneKey: string): LaneSendRequest | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return "the body is not a JSON object with a text";
  }
  if (typeof value !== "object" || value === null) return "the body is not a JSON object with a text";
  const { text, clientId } = value as { text?: unknown; clientId?: unknown };
  if (typeof text !== "string") return "the body is not a JSON object with a text";
  const length = text.trim().length;
  if (length === 0) return "the text is empty";
  if (length > LANE_SEND_TEXT_MAX) return `the text is longer than ${LANE_SEND_TEXT_MAX} characters`;
  if (clientId === undefined) return { laneKey, text };
  if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) return "the clientId is not a client id";
  return { laneKey, text, clientId };
}

/**
 * `POST /api/supervisor/lanes/<key>/messages`, for a caller already admitted as a lane's controller. `body` is `null`
 * once it ran past `LANE_SEND_BODY_LIMIT`, which is refused with 413.
 */
export async function send(bridge: LaneBridge | null, key: string, body: string | null): Promise<Response> {
  if (!LANE_KEY.test(key)) return sendFailure("not-found", "the lane key is not a lane key", 400);
  if (body === null) return sendFailure("invalid", "the message body is too large", 413);
  const message = messageOf(body, key);
  if (typeof message === "string") return sendFailure("invalid", message);
  if (bridge === null) return sendFailure("unavailable", "the Dori supervisor does not run in this server");
  let reply: LaneSendReply;
  try {
    reply = await bridge.send(message);
  } catch (error) {
    return sendFailure("unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(SEND_STATUS[reply.code], reply, NO_STORE);
}

const FILE_STATUS = { "not-found": 404, unsupported: 503, unavailable: 503, invalid: 400 } as const;

const fileFailure = (code: Extract<LaneFileReply, { ok: false }>["code"], error: string, status: number = FILE_STATUS[code]): Response =>
  json(status, { ok: false, code, error } satisfies LaneFileReply, NO_STORE);

/**
 * `POST /api/supervisor/lanes/<key>/files`, for a caller already admitted as a lane's controller. `data` is `null` once
 * it ran past `LANE_FILE_MAX_BYTES`, which is refused with 413.
 */
export async function file(bridge: LaneBridge | null, key: string, request: Request, data: Buffer | null): Promise<Response> {
  if (!LANE_KEY.test(key)) return fileFailure("not-found", "the lane key is not a lane key", 400);
  if (data === null) return fileFailure("invalid", `a file is at most ${LANE_FILE_MAX_BYTES} bytes`, 413);
  const name = new URL(request.url).searchParams.get("name")?.trim() ?? "";
  if (name === "") return fileFailure("invalid", "the file has no name");
  if (data.length === 0) return fileFailure("invalid", "the file is empty");
  if (bridge === null) return fileFailure("unavailable", "the Dori supervisor does not run in this server");
  let reply: LaneFileReply;
  try {
    reply = await bridge.file({ laneKey: key, name, base64: data.toString("base64") });
  } catch (error) {
    return fileFailure("unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(FILE_STATUS[reply.code], reply, NO_STORE);
}

const ANSWER_STATUS = { stale: 409, takeover: 409, "not-found": 404, unsupported: 503, unavailable: 503, invalid: 400 } as const;

/** The longest question key a prompt answer may name. */
const QUESTION_KEY_MAX = 64;

const answerFailure = (code: Extract<LaneAnswerReply, { ok: false }>["code"], error: string, status: number = ANSWER_STATUS[code]): Response =>
  json(status, { ok: false, code, error } satisfies LaneAnswerReply, NO_STORE);

/** The answer a body `{ question, option }` or `{ question, text }` carries, or why it is none. */
function answerOf(body: string, laneKey: string): LaneAnswerRequest | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return "the body is not a JSON object";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "the body is not a JSON object";
  const { question, option, text } = value as { question?: unknown; option?: unknown; text?: unknown };
  if (typeof question !== "string" || question.length === 0 || question.length > QUESTION_KEY_MAX) {
    return "the question is not a question key";
  }
  if ((option === undefined) === (text === undefined)) return "the body needs exactly one of option and text";
  if (option !== undefined) {
    return typeof option === "number" && Number.isSafeInteger(option) && option >= 0
      ? { laneKey, question, option }
      : "the option is not a non-negative integer";
  }
  if (typeof text !== "string" || text.trim().length === 0) return "the text is empty";
  if (text.trim().length > LANE_SEND_TEXT_MAX) return `the text is longer than ${LANE_SEND_TEXT_MAX} characters`;
  return { laneKey, question, text };
}

/**
 * `POST /api/supervisor/lanes/<key>/answer`, for a caller already admitted as a lane's controller. `body` is `null`
 * once it ran past `LANE_SEND_BODY_LIMIT`, which is refused with 413.
 */
export async function answer(bridge: LaneBridge | null, key: string, body: string | null): Promise<Response> {
  if (!LANE_KEY.test(key)) return answerFailure("not-found", "the lane key is not a lane key", 400);
  if (body === null) return answerFailure("invalid", "the answer body is too large", 413);
  const request = answerOf(body, key);
  if (typeof request === "string") return answerFailure("invalid", request);
  if (bridge === null) return answerFailure("unavailable", "the Dori supervisor does not run in this server");
  let reply: LaneAnswerReply;
  try {
    reply = await bridge.answer(request);
  } catch (error) {
    return answerFailure("unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(ANSWER_STATUS[reply.code], reply, NO_STORE);
}
