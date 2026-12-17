// A lane's conversation on the core: `GET /api/supervisor/lanes/<key>/conversation` answers the newest window of the
// lane's omo session (`src/lib/lane-conversation.ts`). The core reads nothing itself: the host hands the request to the
// supervisor Worker (`LaneBridge.conversation`), which asks the lane's runner. Whoever may watch a lane's screen may
// read it (`LaneRoutes.refuseWatch`), so the route checks no caller of its own. A server without the supervisor
// (`toodo-server`, or the host in safe mode) answers 503. Nothing here logs the conversation.
// `?after=<version>` passes on the version the app holds, so the runner may hold the answer until the session changes
// (`LANE_CONVERSATION_WAIT_MS`); such a request is kept open past the server's idle timeout.
//
// `POST /api/supervisor/lanes/<key>/messages` sends the owner's text to the lane (`LaneBridge.send`, delivered as
// `dori lane send` does). Only a caller that may control a lane's terminal may send (`LaneRoutes.refuseControl`): a
// read-only device is refused. Nothing here logs the text.

import { LANE_SEND_TEXT_MAX, type LaneConversationReply, type LaneSendReply } from "../../../src/lib/lane-conversation.ts";
import { json } from "../surface/auth.ts";
import type { LaneBridge } from "./lane-terminal.ts";

/** What a lane key may hold: the letters, digits, dots, underscores and hyphens the supervisor names its lanes with. */
const LANE_KEY = /^[A-Za-z0-9._-]{1,100}$/;

const NO_STORE = { "cache-control": "no-store" } as const;

const failure = (status: 400 | 404 | 503, code: Extract<LaneConversationReply, { ok: false }>["code"], error: string): Response =>
  json(status, { ok: false, code, error } satisfies LaneConversationReply, NO_STORE);

const STATUS = { "not-found": 404, unsupported: 503, unavailable: 503 } as const;

/**
 * The `after` query parameter: absent, or a non-negative safe integer written in decimal digits; `null` when neither.
 */
function afterOf(url: URL): number | undefined | null {
  const raw = url.searchParams.get("after");
  if (raw === null) return undefined;
  const after = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(after) ? after : null;
}

/** `GET /api/supervisor/lanes/<key>/conversation`, for a caller already admitted as a lane watcher. */
export async function conversation(
  bridge: LaneBridge | null,
  key: string,
  request: Request,
  keepOpen: () => void,
): Promise<Response> {
  if (!LANE_KEY.test(key)) return failure(400, "not-found", "the lane key is not a lane key");
  const after = afterOf(new URL(request.url));
  if (after === null) return failure(400, "unavailable", "after is not a conversation version");
  if (bridge === null) return failure(503, "unavailable", "the Dori supervisor does not run in this server");
  if (after !== undefined) keepOpen();
  let reply: LaneConversationReply;
  try {
    reply = await bridge.conversation(after === undefined ? { laneKey: key } : { laneKey: key, after });
  } catch (error) {
    return failure(503, "unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(STATUS[reply.code], reply, NO_STORE);
}

/** The largest body of a message to a lane: `LANE_SEND_TEXT_MAX` characters, each escaped in JSON at worst. */
export const LANE_SEND_BODY_LIMIT = 64 * 1024;

const SEND_STATUS = { asking: 409, takeover: 409, "not-found": 404, invalid: 400, unavailable: 503 } as const;

const sendFailure = (code: Extract<LaneSendReply, { ok: false }>["code"], error: string, status: number = SEND_STATUS[code]): Response =>
  json(status, { ok: false, code, error } satisfies LaneSendReply, NO_STORE);

/** The text of a message body `{ text }`, or `null` when the body is no such object. */
function textOf(body: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const text = (value as { text?: unknown }).text;
  return typeof text === "string" ? text : null;
}

/**
 * `POST /api/supervisor/lanes/<key>/messages`, for a caller already admitted as a lane's controller. `body` is `null`
 * once it ran past `LANE_SEND_BODY_LIMIT`, which is refused with 413.
 */
export async function send(bridge: LaneBridge | null, key: string, body: string | null): Promise<Response> {
  if (!LANE_KEY.test(key)) return sendFailure("not-found", "the lane key is not a lane key", 400);
  if (body === null) return sendFailure("invalid", "the message body is too large", 413);
  const text = textOf(body);
  if (text === null) return sendFailure("invalid", "the body is not a JSON object with a text");
  const length = text.trim().length;
  if (length === 0) return sendFailure("invalid", "the text is empty");
  if (length > LANE_SEND_TEXT_MAX) return sendFailure("invalid", `the text is longer than ${LANE_SEND_TEXT_MAX} characters`);
  if (bridge === null) return sendFailure("unavailable", "the Dori supervisor does not run in this server");
  let reply: LaneSendReply;
  try {
    reply = await bridge.send({ laneKey: key, text });
  } catch (error) {
    return sendFailure("unavailable", error instanceof Error ? error.message : String(error));
  }
  return reply.ok ? json(200, reply, NO_STORE) : json(SEND_STATUS[reply.code], reply, NO_STORE);
}
