// First-run setup: a freshly installed server is claimed from a browser, which either sets the server password
// (and signs in with it) or starts the toodo.dev remote access connect. A server is fresh while no server password
// is set, no device was ever registered (revoked ones included), and remote access is off or absent; a request the
// toodo.dev relay forwards never sees setup. Each route needs no token and is open only on a connection that may
// send the server password (`passwordAllowed`), and every attempt counts toward the password attempt limits.
//
// - `GET /api/setup` answers `{ "needed": boolean, "password": boolean, "hosted": boolean }`: whether the server
//   is fresh, whether this connection may set the password, and whether it may start the toodo.dev connect.
// - `POST /api/setup/password` with the fields of `POST /api/sign-in/password` sets the server password and
//   registers the browser as a right password does (`201` with its device and token); `409` once set up.
// - `POST /api/setup/hosted` with an empty body or `{}` starts the toodo.dev connect and answers
//   `{ "signInUrl": string }`, the toodo.dev page that signs the owner in and approves this machine.

import { CommandError, commandError, invalidInput, rejected } from "../commands/errors.ts";
import { anyDeviceRegistered } from "../storage/devices.ts";
import { failed, json } from "./auth.ts";
import {
  type Gate,
  objectBody,
  passwordAllowed,
  passwordLockout,
  passwordRequest,
  type PasswordConnection,
  type PasswordSignIn,
  recordPasswordAttempt,
  register,
} from "./devices.ts";
import { hashPassword, passwordProblem, readPasswordHash, writePasswordHash } from "./password.ts";
import type { RemoteBridge } from "./remote.ts";
import { badArguments } from "./rpc.ts";

/** How a request reached the server, as far as setup cares (`Connection`). */
type SetupConnection = PasswordConnection & { readonly peer: string; readonly relayed: boolean };

/** Whether the server is still waiting to be claimed; storage or file failures throw. */
function fresh(gate: Gate, password: PasswordSignIn, bridge: RemoteBridge | null): boolean {
  return (
    readPasswordHash(password.file) === null &&
    !anyDeviceRegistered(gate.services.storage.db) &&
    (bridge === null || bridge.view().state === "off")
  );
}

const SET_UP = (): Response => failed(rejected("this server is already set up; sign in instead"));

const NOT_ALLOWED = (): Response =>
  json(
    403,
    rejected(
      "setting up this server needs HTTPS or a private network: this request reached it over plain HTTP from the internet. Open Toodo on the server's machine, over a LAN or VPN address, or through an HTTPS reverse proxy on it",
    ),
  );

export function state(gate: Gate, password: PasswordSignIn, bridge: RemoteBridge | null, connection: SetupConnection): Response {
  if (connection.relayed) return json(200, { needed: false, password: false, hosted: false });
  try {
    const allowed = passwordAllowed(password, connection);
    return json(200, { needed: fresh(gate, password, bridge), password: allowed, hosted: bridge !== null && allowed });
  } catch (error) {
    return failed(commandError(error));
  }
}

/** The refusal of a setup attempt that counts toward the password limits, else `null` with the attempt counted. */
function admit(gate: Gate, password: PasswordSignIn, bridge: RemoteBridge | null, connection: SetupConnection): Response | null {
  const lockout = passwordLockout(gate, password, connection.peer);
  if (lockout !== null) return lockout;
  recordPasswordAttempt(password, connection.peer);
  if (connection.relayed || !fresh(gate, password, bridge)) return SET_UP();
  if (!passwordAllowed(password, connection)) return NOT_ALLOWED();
  return null;
}

/** Sets the server password of a fresh server and registers the browser that sent it. */
export async function setPassword(
  gate: Gate,
  password: PasswordSignIn,
  bridge: RemoteBridge | null,
  body: string,
  connection: SetupConnection,
): Promise<Response> {
  let hash: string;
  try {
    const refused = admit(gate, password, bridge, connection);
    if (refused !== null) return refused;
    const parsed = passwordRequest(body);
    if (parsed instanceof Response) return parsed;
    const problem = passwordProblem(parsed.presented);
    if (problem !== null) return json(400, invalidInput(problem));
    hash = await hashPassword(parsed.presented);
    // Another setup may have won while this one hashed: checked again with nothing awaited before the write,
    // so only one of them sets the password and registers its browser.
    if (!fresh(gate, password, bridge)) return SET_UP();
    writePasswordHash(password.file, hash);
    return register(gate.services, parsed.asked);
  } catch (error) {
    return failed(commandError(error));
  }
}

/** Starts the toodo.dev connect of a fresh server: the page that signs the owner in and approves this machine. */
export async function startHosted(
  gate: Gate,
  password: PasswordSignIn,
  bridge: RemoteBridge | null,
  body: string,
  connection: SetupConnection,
): Promise<Response> {
  let refused: Response | null;
  try {
    refused = admit(gate, password, bridge, connection);
  } catch (error) {
    return failed(commandError(error));
  }
  if (refused !== null) return refused;
  if (bridge === null) return json(404, new CommandError("notFound", "this server runs without remote access; set a password instead"));
  if (body.trim() !== "") {
    const value = objectBody(body, "HostedSetup");
    if (typeof value === "string") return badArguments(value);
  }
  try {
    const view = await bridge.change("connect");
    if (view.state !== "connecting") {
      throw new Error(`remote access did not start a toodo.dev sign-in for this machine (it is ${view.state})`);
    }
    const signIn = new URL("/account/", new URL(view.verificationUrl).origin);
    signIn.searchParams.set("mode", "signin");
    signIn.searchParams.set("code", view.userCode);
    return json(200, { signInUrl: signIn.href });
  } catch (error) {
    return failed(new CommandError("external", error instanceof Error ? error.message : String(error)));
  }
}
