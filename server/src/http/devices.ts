// Per-device access tokens for `/api`, and the gate every `/api` request passes.
//
// Every request bears either the shared web token (`web-token` in the data directory) or
// the token of a device that is not revoked. A browser signs in by command (`sign-in.ts`):
// someone on the server's machine approves its code with the shared token, and the browser
// then keeps a token of its own, which can be revoked alone. Neither the shared token nor a
// device token registers a device directly, so a lost device's token cannot outlive its
// revocation through another one, and the shared token never has to leave the machine. A device token expires on its own once it
// goes unused for the lifetime it was registered with, and a read-only one may only read.
//
// - `GET /api/devices` lists every device, marking the one that asks.
// - `POST /api/devices/{id}/revoke` revokes a device for good.
// - `POST /api/sign-in` with `{ "label": string, "scope"?: "full" | "read",
//   "expiresInDays"?: number | null }`, which needs no token, starts a
//   sign-in: `{ "request": string, "code": string, "expiresAt": number, "platform": ...,
//   "commands": { "linux", "macos", "windows" } }`.
// - `POST /api/sign-in/approve/{code}` with the shared token approves the sign-in of `code`.
// - `POST /api/sign-in/wait` with `{ "request": string }`, which needs no token, answers `202`
//   while the sign-in waits, then once as a registration, and `410` once it expired or was used.
// - `POST /api/sign-in/account` with the fields of `POST /api/sign-in`, `"grant"`, and an optional
//   `"browserKey"` (up to 64 characters that tell the browser from others of its kind, which may
//   share its label), which needs no token, registers a browser signed in to the toodo.dev account this machine is linked to:
//   toodo.dev gave the browser the grant for this machine, and the host has the service use it up
//   before the browser gets its device token. Wrong grants count toward the lockout.
// - `GET /api/sign-in/account`, which needs no token, answers `{ "host": string | null }`: the relay host id of this
//   machine's toodo.dev link while it is online, which a browser that opened the server directly uses to offer
//   the toodo.dev account sign-in, and `null` otherwise.
// - `GET /api/sign-in/password`, which needs no token, answers `{ "enabled": boolean, "available": boolean }`:
//   whether a server password is set (`password.ts`), and whether this request's connection may send it.
// - `POST /api/sign-in/password` with the fields of `POST /api/sign-in` and `"password"`, which needs no
//   token, registers a browser that knows the server password. It is refused unless the request came from
//   this machine, over HTTPS through a proxy on it, or over plain HTTP from a private network (unless
//   `TOODO_PASSWORD_OVER_HTTP` is `off`), and every attempt counts toward its limits before the password is
//   checked, so neither guessing in parallel nor a right password gets past them.
// - `GET /api/setup`, `POST /api/setup/password`, and `POST /api/setup/link`, which need no token, let a
//   browser claim a fresh server by setting the server password or linking it to a toodo.dev account (`setup.ts`).
// - `/api/pairing` and `/api/pairing/redeem`, the pairing codes sign-in by command replaced,
//   answer `410`.

import { CommandError, commandError, invalidInput, rejected } from "../commands/errors.ts";
import {
  DEFAULT_LIFETIME_DAYS,
  type Device,
  DeviceLabel,
  DeviceLabelError,
  type DeviceId,
  deviceScopeAsStr,
  MAX_LIFETIME_DAYS,
} from "../domain/device.ts";
import { authenticateDevice, createDevice, listDevices, markDeviceSeen, revokeDevice } from "../storage/devices.ts";
import {
  type Caller,
  expired,
  failed,
  readOnlyAllows,
  readOnlyRefused,
} from "./auth.ts";
import {
  bearer,
  type FailedAttempts,
  json,
  sameSecret,
  tokenHash,
  text,
  tooMany,
  unauthorized,
} from "../surface/auth.ts";
import { MAX_PASSWORD_LENGTH, readPasswordHash, verifyPassword } from "./password.ts";
import { type DeviceRequest, type SignInCommands, type SignInPlatform, type SignIns } from "./sign-in.ts";
import type { RemoteBridge } from "./remote.ts";
import { badArguments, READ_COMMANDS } from "./rpc.ts";
import type { Services } from "./services.ts";
import { randomToken } from "../surface/tokens.ts";

/** What `/api` requests are checked against. */
export type Gate = {
  readonly services: Services;
  readonly sharedToken: string;
  /** The MCP token, which `/api` rejects with a reason of its own. */
  readonly mcpToken: string;
  readonly attempts: FailedAttempts;
};

/**
 * The caller of a request that bears the shared token or an active device's token that may
 * make it; otherwise the response refusing it. A device's
 * last-seen time moves with it.
 */
export function requireAccess(gate: Gate, request: Request, path: string, peer: string): Caller | Response {
  const wait = gate.attempts.lockedOut(peer);
  if (wait !== null) return tooMany("API", wait);
  const presented = bearer(request.headers);
  if (presented === "no_header" || presented === "not_bearer") return unauthorized("api", presented, null);
  if (sameSecret(presented, gate.sharedToken)) return { kind: "shared" };
  if (sameSecret(presented, gate.mcpToken)) return unauthorized("api", "other_surface_token", null);
  const { services } = gate;
  let auth;
  try {
    // The lookup runs on the reader, so a request waits for the writer only when the
    // device's last-seen time is stale.
    auth = authenticateDevice(services.reader.db, tokenHash(presented), services.reader.now());
    if (auth.kind === "active" && auth.seenIsStale) {
      markDeviceSeen(services.storage.db, auth.device.id, services.storage.now());
    }
  } catch (error) {
    return failed(commandError(error));
  }
  switch (auth.kind) {
    case "active":
      if (auth.device.scope === "read_only" && !readOnlyAllows(request.method, path, auth.device.id, READ_COMMANDS)) {
        return readOnlyRefused();
      }
      return { kind: "device", id: auth.device.id };
    case "expired":
      return expired();
    case "unknown":
      gate.attempts.record(peer);
      return unauthorized("api", "wrong_token", null);
  }
}

function deviceView(device: Device, caller: Caller) {
  return {
    id: device.id,
    label: device.label.value,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    revokedAt: device.revokedAt,
    expiresAt: device.expiresAt,
    scope: deviceScopeAsStr(device.scope),
    current: caller.kind === "device" && caller.id === device.id,
  };
}

/** Runs `run`, answering with a failure as the command error it is. */
function answer(run: () => Response): Response {
  try {
    return run();
  } catch (error) {
    return failed(commandError(error));
  }
}

export function list(services: Services, caller: Caller): Response {
  return answer(() => json(200, listDevices(services.storage.db).map((device) => deviceView(device, caller))));
}

type NewDevice = { label: string; scope: "full" | "read"; expiresInDays: number | null; browserKey?: string };

/** A JSON object body, or the message of its rejection. */
export function objectBody(body: string, name: string): Record<string, unknown> | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `invalid type, expected struct ${name}`;
  return value as Record<string, unknown>;
}

/** The device fields of `POST /api/sign-in`, or the message of their rejection. */
function newDevice(body: string): NewDevice | string {
  const value = objectBody(body, "NewDevice");
  if (typeof value === "string") return value;
  const { label, scope = "full", expiresInDays = DEFAULT_LIFETIME_DAYS, browserKey } = value;
  if (label === undefined) return "missing field `label`";
  if (typeof label !== "string") return "invalid type, expected a string";
  if (scope !== "full" && scope !== "read") {
    return typeof scope === "string" ? `unknown variant \`${scope}\`, expected \`full\` or \`read\`` : "invalid type, expected enum ScopeInput";
  }
  if (expiresInDays !== null && !(Number.isInteger(expiresInDays) && (expiresInDays as number) >= 0 && (expiresInDays as number) <= 0xffff_ffff)) {
    return `invalid value: ${JSON.stringify(expiresInDays)}, expected u32`;
  }
  if (browserKey === undefined) return { label, scope, expiresInDays: expiresInDays as number | null };
  if (typeof browserKey !== "string" || browserKey.length < 1 || browserKey.length > 64) {
    return "invalid value for `browserKey`, expected a string of 1 to 64 characters";
  }
  return { label, scope, expiresInDays: expiresInDays as number | null, browserKey };
}

/** The device a registration body asks for, or the answer refusing it. */
function deviceRequest(body: string): DeviceRequest | Response {
  const asked = newDevice(body);
  if (typeof asked === "string") return badArguments(asked);
  const label = deviceLabel(asked.label);
  if (label instanceof Response) return label;
  const lifetime = asked.expiresInDays;
  if (lifetime !== null && !(lifetime >= 1 && lifetime <= MAX_LIFETIME_DAYS)) {
    return failed(
      invalidInput(`expiresInDays must be from 1 to ${MAX_LIFETIME_DAYS}; send null for a token that does not expire`),
    );
  }
  return {
    label,
    scope: asked.scope === "read" ? "read_only" : "full",
    lifetimeDays: lifetime,
    ...(asked.browserKey === undefined ? {} : { browserKey: asked.browserKey }),
  };
}

function deviceLabel(label: string): DeviceLabel | Response {
  try {
    return DeviceLabel.parse(label);
  } catch (error) {
    if (error instanceof DeviceLabelError) return failed(invalidInput(error.message));
    throw error;
  }
}

/** `429` for an address that started too many sign-ins within `ATTEMPT_WINDOW_MS`. */
function tooManySignIns(waitMs: number): Response {
  const seconds = Math.ceil(waitMs / 1000);
  return text(429, `Toodo API: too many sign-ins were started from this address. Wait ${seconds} seconds, then show a new command on the sign-in screen.\n`, {
    "retry-after": String(seconds),
  });
}

/** Starts the sign-in of a browser without a token: its code and the commands that approve it.
 * `peer` is refused while locked out for wrong tokens or after `starts` counted too many starts. */
export function startSignIn(
  attempts: FailedAttempts,
  starts: FailedAttempts,
  signIns: SignIns,
  body: string,
  platform: SignInPlatform,
  commands: (code: string) => SignInCommands,
  peer: string,
): Response {
  const locked = attempts.lockedOut(peer);
  if (locked !== null) return tooMany("API", locked);
  const crowded = starts.lockedOut(peer);
  if (crowded !== null) return tooManySignIns(crowded);
  starts.record(peer);
  const asked = deviceRequest(body);
  if (asked instanceof Response) return asked;
  const issued = signIns.issue(asked, peer);
  // Full because of other addresses' waiting sign-ins, not this caller's doing, so `503`: they
  // free up as they expire, and the screen may ask again then.
  if (issued === null) {
    return text(503, "Toodo API: too many sign-ins are waiting for approval. Try again in a minute.\n", { "retry-after": "60" });
  }
  return json(201, { ...issued, platform, commands: commands(issued.code) });
}

const NO_SIGN_IN =
  "Toodo API: no sign-in waits for this code; it is wrong, already used, or expired. Codes work once, for 5 minutes: copy the command again from the browser's sign-in screen.\n";

/** Approves the sign-in of `code`. Only the shared token approves: the command that sends it
 * reads `web-token` on the server's machine, so running it proves what pasting it did. */
export function approveSignIn(signIns: SignIns, caller: Caller, code: string | null): Response {
  if (caller.kind !== "shared") {
    return json(
      403,
      rejected("only the server's web token approves a sign-in; run the command the sign-in screen shows on the server's machine"),
    );
  }
  const device = code === null ? null : signIns.approve(code);
  if (device === null) return text(404, NO_SIGN_IN);
  const access = device.scope === "read_only" ? "read-only" : "full access";
  const lifetime = device.lifetimeDays === null ? "a token that does not expire" : `a token that expires after ${device.lifetimeDays} days unused`;
  return text(
    200,
    `Toodo: signed in "${device.label.value}" with ${access} and ${lifetime}. The browser opens Toodo within a few seconds; revoke it under Settings > Devices.\n`,
  );
}

const SIGN_IN_OVER =
  "Toodo API: this sign-in expired or was already used; show a new command on the sign-in screen.\n";

/** What became of a browser's sign-in: `202` while it waits, then once its new device. */
export function collectSignIn(services: Services, signIns: SignIns, body: string): Response {
  const value = objectBody(body, "SignInWait");
  if (typeof value === "string") return badArguments(value);
  const { request } = value;
  if (typeof request !== "string") {
    return badArguments(request === undefined ? "missing field `request`" : "invalid type, expected a string");
  }
  const collected = signIns.collect(request);
  switch (collected.kind) {
    case "pending":
      return json(202, { expiresAt: collected.expiresAt });
    case "unknown":
      return text(410, SIGN_IN_OVER);
    case "approved":
      return register(services, collected.device);
  }
}

/** Registers the device a sign-in asked for: its view and its token, which is shown this once. */
export function register(services: Services, { label, scope, lifetimeDays, browserKey }: DeviceRequest): Response {
  return answer(() => {
    const token = randomToken();
    const device = createDevice(
      services.storage.db,
      { label, tokenHash: tokenHash(token), scope, lifetimeDays, ...(browserKey === undefined ? {} : { browserKey }) },
      services.storage.now(),
    );
    return json(201, { device: deviceView(device, { kind: "device", id: device.id }), token });
  });
}

/** The relay host id a browser can sign in through with its toodo.dev account, `null` while this server is not linked and online. */
export function accountState(bridge: RemoteBridge | null): Response {
  const view = bridge?.view();
  return json(200, { host: view?.state === "online" ? (view.relayHost ?? null) : null });
}

/** Registers a browser that brought a grant from its toodo.dev sign-in, once the service used it up for this machine. */
export async function accountSignIn(gate: Gate, bridge: RemoteBridge | null, body: string, peer: string): Promise<Response> {
  if (bridge === null) return text(404, "Toodo API: this server runs without remote access, so no toodo.dev account signs in here; run the sign-in command instead.\n");
  const wait = gate.attempts.lockedOut(peer);
  if (wait !== null) return tooMany("API", wait);
  const value = objectBody(body, "AccountSignIn");
  if (typeof value === "string") return badArguments(value);
  const { grant, ...fields } = value;
  if (typeof grant !== "string") return badArguments(grant === undefined ? "missing field `grant`" : "invalid type, expected a string");
  const asked = deviceRequest(JSON.stringify(fields));
  if (asked instanceof Response) return asked;
  let accepted: boolean;
  try {
    accepted = await bridge.redeemGrant(grant);
  } catch (error) {
    return failed(new CommandError("external", `could not check the sign-in with toodo.dev: ${error instanceof Error ? error.message : String(error)}`));
  }
  if (!accepted) {
    gate.attempts.record(peer);
    return json(403, rejected("toodo.dev did not confirm this sign-in for this machine; sign in on toodo.dev again, or run the sign-in command on the server's machine"));
  }
  return register(gate.services, asked);
}

/** Password attempts one address may make within `PASSWORD_PEER_WINDOW_MS`. */
export const PASSWORD_ATTEMPTS_PER_PEER = 5;
export const PASSWORD_PEER_WINDOW_MS = 15 * 60_000;

/** Password attempts every address together may make within `PASSWORD_ALL_WINDOW_MS`: guesses spread over
 * many addresses meet this one. Reaching it stops only password sign-in; the command still signs in. */
export const PASSWORD_ATTEMPTS_IN_ALL = 20;
export const PASSWORD_ALL_WINDOW_MS = 60 * 60_000;

/** The address the attempts of every address are counted under. */
const EVERY_ADDRESS = "*";

/** What password sign-in reads: the hash's file, whether plain HTTP from a private network may send the password,
 * and the attempts per address and in all. */
export type PasswordSignIn = {
  readonly file: string;
  readonly overPrivateHttp: boolean;
  readonly perPeer: FailedAttempts;
  readonly all: FailedAttempts;
};

/** How a request reached the server, as far as password sign-in cares (`Connection`). */
export type PasswordConnection = { readonly secure: boolean; readonly privateNetwork: boolean };

/**
 * Whether a request may send the server password: it did not cross the network in clear (`secure`), or it crossed
 * only a private network, such as a home LAN or a VPN, where the owner has not turned that off. Plain HTTP from the
 * internet never may.
 */
export function passwordAllowed(password: PasswordSignIn, { secure, privateNetwork }: PasswordConnection): boolean {
  return secure || (password.overPrivateHttp && privateNetwork);
}

const PASSWORD_OFF =
  "Toodo API: password sign-in is off on this server. Run `toodo password` on the server's machine to set a password, or sign in with the command the sign-in screen shows.\n";

/** Whether a server password is set and this request may send it, which the sign-in screen asks before it offers
 * the password field. */
export function passwordState(password: PasswordSignIn, connection: PasswordConnection): Response {
  return answer(() => json(200, { enabled: readPasswordHash(password.file) !== null, available: passwordAllowed(password, connection) }));
}

function tooManyPasswords(waitMs: number, everyAddress: boolean): Response {
  const seconds = Math.ceil(waitMs / 1000);
  const who = everyAddress ? "this server" : "this address";
  return text(
    429,
    `Toodo API: too many password attempts reached ${who}. Wait ${seconds} seconds, or sign in with the command the sign-in screen shows, which these attempts do not hold up.\n`,
    { "retry-after": String(seconds) },
  );
}

/** The answer refusing `peer` while it, or every address, is over the password attempt limits, else `null`. */
export function passwordLockout(gate: Gate, password: PasswordSignIn, peer: string): Response | null {
  const locked = gate.attempts.lockedOut(peer);
  if (locked !== null) return tooMany("API", locked);
  const own = password.perPeer.lockedOut(peer);
  if (own !== null) return tooManyPasswords(own, false);
  const every = password.all.lockedOut(EVERY_ADDRESS);
  if (every !== null) return tooManyPasswords(every, true);
  return null;
}

/** Counts one password attempt of `peer` toward its limit and toward that of every address. */
export function recordPasswordAttempt(password: PasswordSignIn, peer: string): void {
  password.perPeer.record(peer);
  password.all.record(EVERY_ADDRESS);
}

/** The password and the device a password body asks for, or the answer refusing it. */
export function passwordRequest(body: string): { presented: string; asked: DeviceRequest } | Response {
  const value = objectBody(body, "PasswordSignIn");
  if (typeof value === "string") return badArguments(value);
  const { password: presented, ...fields } = value;
  if (typeof presented !== "string") {
    return badArguments(presented === undefined ? "missing field `password`" : "invalid type, expected a string");
  }
  const asked = deviceRequest(JSON.stringify(fields));
  if (asked instanceof Response) return asked;
  return { presented, asked };
}

/**
 * Registers a browser that sent the server password. Refused while no password is set, unless the connection may
 * send it (`passwordAllowed`), and while `peer` or every address is over the attempt limits. An attempt counts
 * before its password is checked.
 */
export async function passwordSignIn(
  gate: Gate,
  password: PasswordSignIn,
  body: string,
  connection: PasswordConnection & { readonly peer: string },
): Promise<Response> {
  const { peer } = connection;
  let hash: string | null;
  try {
    hash = readPasswordHash(password.file);
  } catch (error) {
    return failed(commandError(error));
  }
  if (hash === null) return text(404, PASSWORD_OFF);
  if (!passwordAllowed(password, connection)) {
    return json(
      403,
      rejected(
        password.overPrivateHttp
          ? "password sign-in needs HTTPS: this request reached the server over plain HTTP from outside a private network, where the password would cross the internet in clear. Open Toodo through an HTTPS reverse proxy on the server's machine, over a LAN or VPN address, or an SSH tunnel to its loopback address, or sign in with the command the sign-in screen shows"
          : "password sign-in needs HTTPS: this request reached the server over plain HTTP from another machine, and TOODO_PASSWORD_OVER_HTTP set to off keeps the password off plain HTTP. Open Toodo through an HTTPS reverse proxy on the server's machine, or an SSH tunnel to its loopback address, or sign in with the command the sign-in screen shows",
      ),
    );
  }
  const lockout = passwordLockout(gate, password, peer);
  if (lockout !== null) return lockout;
  const parsed = passwordRequest(body);
  if (parsed instanceof Response) return parsed;
  const { presented, asked } = parsed;
  recordPasswordAttempt(password, peer);
  let matches: boolean;
  try {
    matches = [...presented].length <= MAX_PASSWORD_LENGTH && (await verifyPassword(presented, hash));
  } catch (error) {
    return failed(
      new CommandError(
        "internal",
        `the server password file is not a password hash (${error instanceof Error ? error.message : String(error)}); run \`toodo password\` on the server's machine to set the password again`,
      ),
    );
  }
  if (!matches) return json(403, rejected("the password is wrong"));
  return register(gate.services, asked);
}

const PAIRING_GONE =
  "Toodo API: pairing codes no longer sign devices in. Open Toodo on the new device and run the command its sign-in screen shows on the server's machine.\n";

/** The answer of the pairing routes sign-in by command replaced. */
export function pairingGone(): Response {
  return text(410, PAIRING_GONE);
}

export function revoke(services: Services, caller: Caller, id: DeviceId): Response {
  return answer(() => json(200, deviceView(revokeDevice(services.storage.db, id, services.storage.now()), caller)));
}

