// First-run setup: a freshly installed server is claimed from a browser, which either sets the server password
// (and signs in with it) or starts the toodo.dev remote access connect. A server is fresh while no server password
// is set, no device was ever registered (revoked ones included), and remote access is off or absent; a request the
// toodo.dev relay forwards never sees setup. Each route needs no token and is open only on a connection that may
// send the server password (`passwordAllowed`), and every attempt counts toward the password attempt limits.
// A browser on another machine must also present the setup code, which the server keeps in its data directory
// (`setup-code`) and prints on its console and in `toodo init`'s output, so that a server listening on the network
// is claimed only by whoever can read its machine, not by the first one on the LAN or behind its proxy to find it.
//
// - `GET /api/setup` answers `{ "needed": boolean, "password": boolean, "link": boolean, "code": boolean }`:
//   whether the server is fresh, whether this connection may set the password, whether it may start the toodo.dev
//   connect, and whether it must send the setup code.
// - `POST /api/setup/password` with the fields of `POST /api/sign-in/password` and `setupCode` sets the server
//   password and registers the browser as a right password does (`201` with its device and token); `409` once set up.
// - `POST /api/setup/link` with an empty body or `{ "setupCode"?: string }` starts the toodo.dev connect and
//   answers `{ "signInUrl": string }`, the toodo.dev page that signs the owner in and approves this machine.

import { readFileSync, writeFileSync } from "node:fs";
import { CommandError, commandError, invalidInput, rejected } from "../commands/errors.ts";
import { anyDeviceRegistered } from "../storage/devices.ts";
import { failed } from "./auth.ts";
import { json, sameSecret } from "../surface/auth.ts";
import { type Gate, objectBody, register } from "./devices.ts";
import {
  hashPassword,
  passwordAllowed,
  passwordLockout,
  passwordProblem,
  passwordRequest,
  type PasswordConnection,
  type PasswordSignIn,
  readPasswordHash,
  recordPasswordAttempt,
  writePasswordHash,
} from "./password.ts";
import type { RemoteBridge } from "./remote.ts";
import { badArguments } from "./rpc.ts";
import { groupCode, normalizeSignInCode, randomCode } from "./sign-in.ts";

/** The file in the data directory that holds the setup code. */
export const SETUP_CODE_FILE = "setup-code";

/** The setup code in `path` as it is shown, created there on first use; only the owner may read the file. */
export function loadSetupCode(path: string): string {
  try {
    const code = normalizeSignInCode(readFileSync(path, "utf8"));
    if (code !== "") return groupCode(code);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const code = groupCode(randomCode());
  writeFileSync(path, `${code}\n`, { mode: 0o600 });
  return code;
}

/** How a request reached the server, as far as setup cares (`Connection`). */
type SetupConnection = PasswordConnection & { readonly peer: string; readonly local: boolean; readonly relayed: boolean };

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

const WRONG_CODE = (): Response =>
  json(
    403,
    rejected(
      "the setup code is wrong: setting up this server from another device takes the setup code that toodo init and the server's log print on its machine (also in the setup-code file of its data directory)",
    ),
  );

export function state(gate: Gate, password: PasswordSignIn, bridge: RemoteBridge | null, connection: SetupConnection): Response {
  if (connection.relayed) return json(200, { needed: false, password: false, link: false, code: false });
  try {
    const allowed = passwordAllowed(password, connection);
    return json(200, {
      needed: fresh(gate, password, bridge),
      password: allowed,
      link: bridge !== null && allowed,
      code: !connection.local,
    });
  } catch (error) {
    return failed(commandError(error));
  }
}

/** The setup code a body presents, `undefined` when it names none, or the answer refusing a malformed one. */
function presentedCode(body: Record<string, unknown>): string | undefined | Response {
  const code = body.setupCode;
  if (code === undefined || code === null || typeof code === "string") return code ?? undefined;
  return badArguments("invalid type for `setupCode`, expected a string");
}

/**
 * The refusal of a setup attempt that counts toward the password limits, else `null` with the attempt counted. A
 * request from another machine must present `setupCode`, the code in the data directory.
 */
function admit(
  gate: Gate,
  password: PasswordSignIn,
  bridge: RemoteBridge | null,
  connection: SetupConnection,
  setupCode: string,
  presented: string | undefined,
): Response | null {
  const lockout = passwordLockout(gate, password, connection.peer);
  if (lockout !== null) return lockout;
  recordPasswordAttempt(password, connection.peer);
  if (connection.relayed || !fresh(gate, password, bridge)) return SET_UP();
  if (!passwordAllowed(password, connection)) return NOT_ALLOWED();
  if (!connection.local && !sameSecret(normalizeSignInCode(presented ?? ""), normalizeSignInCode(setupCode))) return WRONG_CODE();
  return null;
}

/** Sets the server password of a fresh server and registers the browser that sent it. */
export async function setPassword(
  gate: Gate,
  password: PasswordSignIn,
  bridge: RemoteBridge | null,
  setupCode: string,
  body: string,
  connection: SetupConnection,
): Promise<Response> {
  let hash: string;
  try {
    const value = objectBody(body, "PasswordSignIn");
    if (typeof value === "string") return badArguments(value);
    const presented = presentedCode(value);
    if (presented instanceof Response) return presented;
    const fields = { ...value };
    delete fields.setupCode;
    const refused = admit(gate, password, bridge, connection, setupCode, presented);
    if (refused !== null) return refused;
    const parsed = passwordRequest(JSON.stringify(fields));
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
export async function startLink(
  gate: Gate,
  password: PasswordSignIn,
  bridge: RemoteBridge | null,
  setupCode: string,
  body: string,
  connection: SetupConnection,
): Promise<Response> {
  let presented: string | undefined;
  if (body.trim() !== "") {
    const value = objectBody(body, "LinkSetup");
    if (typeof value === "string") return badArguments(value);
    const code = presentedCode(value);
    if (code instanceof Response) return code;
    presented = code;
  }
  let refused: Response | null;
  try {
    refused = admit(gate, password, bridge, connection, setupCode, presented);
  } catch (error) {
    return failed(commandError(error));
  }
  if (refused !== null) return refused;
  if (bridge === null) return json(404, new CommandError("notFound", "this server runs without remote access; set a password instead"));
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
