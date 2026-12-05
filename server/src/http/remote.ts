// Remote access in Settings > Machines & accounts (src/lib/remote-access.ts): `GET /api/remote`
// shows what the host's remote access is doing and `POST /api/remote` makes one change. The core
// runs nothing for either: the host signs the machine in to the service and runs the relay
// uplink. A server without the host answers 404. A remote device may not make changes that
// could disconnect other devices; changes need a local request or the shared token.

import type { RunnerRelayLink } from "../../../src/lib/machines.ts";
import { REMOTE_OPS, type RemoteAccessView, type RemoteOp } from "../../../src/lib/remote-access.ts";
import { CommandError, invalidInput } from "../commands/errors.ts";
import { type Caller, failed } from "./auth.ts";
import { json } from "../surface/auth.ts";

/** The host's remote access: its state now, and one change, resolved once the change is under way. */
export type RemoteBridge = {
  readonly view: () => RemoteAccessView;
  /** A `connect` with `linkCode` signs the machine in to the account of that code with no approval to wait for. */
  readonly change: (op: RemoteOp, linkCode?: string) => Promise<RemoteAccessView>;
  /** Whether toodo.dev used up `grant`, which a browser brought, for this machine: false when the service refused it or
   * remote access is off; a service or network failure throws. */
  readonly redeemGrant: (grant: string) => Promise<boolean>;
  /** A toodo.dev link code for a Dori runner a pasted command adds, or null while this machine is not signed in there or
   * keeps no relay uplink; a refusal of the service or a network failure throws. */
  readonly relayLink: () => Promise<RunnerRelayLink | null>;
};

const LINK_CODE = /^[0-9a-f]{64}$/;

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
  let linkCode: unknown;
  try {
    ({ op, linkCode } = (JSON.parse(body) as { op?: unknown; linkCode?: unknown } | null) ?? {});
  } catch {
    op = undefined;
  }
  if (!(REMOTE_OPS as readonly unknown[]).includes(op)) {
    return failed(invalidInput(`the request is not a remote access change; send {"op": ${REMOTE_OPS.map((name) => `"${name}"`).join(" | ")}}`));
  }
  if (linkCode !== undefined && !(op === "connect" && typeof linkCode === "string" && LINK_CODE.test(linkCode))) {
    return failed(invalidInput("linkCode goes with connect only and is the 64 hex characters of the install command on toodo.dev"));
  }
  try {
    return json(200, await bridge.change(op as RemoteOp, linkCode));
  } catch (error) {
    return failed(new CommandError("external", error instanceof Error ? error.message : String(error)));
  }
}
