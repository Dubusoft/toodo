// The server's own update from the app (Settings > General > Version): `GET /api/server-update` reads it and
// `POST /api/server-update` starts it. The core runs nothing: the host hands both to the supervisor Worker, whose
// automatic update (dori auto-update.ts AutoUpdate) runs `dori update` outside the service and keeps its progress and
// outcome on disk, so the restarted server answers the same. A server without the supervisor cannot update itself and
// says so (`supported: false`); one whose supervisor does not answer (not started yet, mid-restart) answers 503. Both
// sit behind the device gate like `/api/machines`: a read-only device may read but not start, the MCP token neither.

import type { ServerUpdateStatus } from "../../../src/lib/api.ts";
import { json } from "../surface/auth.ts";

/** What the host hands the core: the update's status, and a start that reports whether it started one. */
export type ServerUpdateBridge = {
  readonly status: () => Promise<ServerUpdateStatus>;
  readonly start: () => Promise<{ readonly started: boolean; readonly update: ServerUpdateStatus }>;
};

/** The largest start body, in bytes: it is `{}`. */
export const START_BODY_LIMIT = 1024;

/** The status of a server without the supervisor. */
export const UNSUPPORTED: ServerUpdateStatus = {
  supported: false, state: "idle", trigger: null, startedAt: null, endedAt: null, exitCode: null, log: "",
};

const unavailable = (): Response => json(503, { ok: false, code: "unavailable" });

export async function status(bridge: ServerUpdateBridge | null): Promise<Response> {
  if (bridge === null) return json(200, { ok: true, update: UNSUPPORTED });
  try {
    return json(200, { ok: true, update: await bridge.status() });
  } catch {
    return unavailable();
  }
}

/** Starts the update; `body` is the request's text, `null` when it ran past START_BODY_LIMIT. */
export async function start(bridge: ServerUpdateBridge | null, body: string | null): Promise<Response> {
  if (body === null || !emptyObject(body)) return json(400, { ok: false, code: "bad-request" });
  if (bridge === null) return json(409, { ok: false, code: "unsupported", update: UNSUPPORTED });
  try {
    const { started, update } = await bridge.start();
    return started ? json(202, { ok: true, update }) : json(409, { ok: false, code: "update-running", update });
  } catch {
    return unavailable();
  }
}

/** Whether a start body is `{}` (or empty): the start takes no options. */
function emptyObject(body: string): boolean {
  if (body.trim() === "") return true;
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
  } catch {
    return false;
  }
}
