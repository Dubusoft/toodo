// A lane's conversation on the core: `GET /api/supervisor/lanes/<key>/conversation` answers the newest window of the
// lane's omo session (`src/lib/lane-conversation.ts`). The core reads nothing itself: the host hands the request to the
// supervisor Worker (`LaneBridge.conversation`), which asks the lane's runner. Whoever may watch a lane's screen may
// read it (`LaneRoutes.refuseWatch`), so the route checks no caller of its own. A server without the supervisor
// (`toodo-server`, or the host in safe mode) answers 503. Nothing here logs the conversation.
// `?after=<version>` passes on the version the app holds, so the runner may hold the answer until the session changes
// (`LANE_CONVERSATION_WAIT_MS`); such a request is kept open past the server's idle timeout.

import type { LaneConversationReply } from "../../../src/lib/lane-conversation.ts";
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
