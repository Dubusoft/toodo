// Remote access in Settings > Machines & accounts (src/lib/remote-access.ts): `GET /api/remote`
// shows what the host's remote access is doing and `POST /api/remote` makes one change. The core
// runs nothing for either: the host signs the machine in to the service and runs the connector.
// A server without the host answers 404. A change turns the machine's public address on or off,
// so only the owner's own machine (or the shared token, or Access) may make one: a device token
// that comes in through the tunnel could otherwise take the address another device relies on.

import { REMOTE_OPS, type RemoteAccessView, type RemoteOp } from "../../../src/lib/remote-access.ts";
import { CommandError, invalidInput } from "../commands/errors.ts";
import { type Caller, failed, json } from "./auth.ts";

/** The host's remote access: its state now, and one change, resolved once the change is under way. */
export type RemoteBridge = {
  readonly view: () => RemoteAccessView;
  readonly change: (op: RemoteOp) => Promise<RemoteAccessView>;
};

/** Public mode's origin: `configured` (`TOODO_PUBLIC_URL`) when set, else the address remote
 * access gave this machine, `https://<handle>.<suffix>`, while it holds a handle, whether or not
 * the connector runs right now; `null` otherwise. Chat apps reach the server at that address, so
 * its OAuth server answers there. */
export function publicOrigin(configured: string | null, bridge: RemoteBridge | undefined): string | null {
  if (configured !== null) return configured;
  const view = bridge?.view();
  if (view === undefined || view.state === "off" || view.state === "connecting") return null;
  return view.url;
}

const REQUEST_LIMIT = 1024;

const NOT_FOUND = (): Response => new Response(null, { status: 404 });

export function state(bridge: RemoteBridge | null): Response {
  return bridge === null ? NOT_FOUND() : json(200, bridge.view());
}

export async function change(bridge: RemoteBridge | null, caller: Caller, local: boolean, request: Request): Promise<Response> {
  if (bridge === null) return NOT_FOUND();
  if (caller.kind === "device" && !local) {
    return json(403, new CommandError("notPermitted", "remote access is turned on and off on the server's own machine; change it there"));
  }
  const body = await request.text();
  if (new TextEncoder().encode(body).length > REQUEST_LIMIT) return json(413, invalidInput(`the request is larger than ${REQUEST_LIMIT} bytes`));
  let op: unknown;
  try {
    op = (JSON.parse(body) as { op?: unknown } | null)?.op;
  } catch {
    op = undefined;
  }
  if (!(REMOTE_OPS as readonly unknown[]).includes(op)) {
    return failed(invalidInput(`the request is not a remote access change; send {"op": ${REMOTE_OPS.map((name) => `"${name}"`).join(" | ")}}`));
  }
  try {
    return json(200, await bridge.change(op as RemoteOp));
  } catch (error) {
    return failed(new CommandError("external", error instanceof Error ? error.message : String(error)));
  }
}
