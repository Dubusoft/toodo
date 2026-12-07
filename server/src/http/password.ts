// The server password: another way to approve a new device than the sign-in command, for a browser that
// reaches this server directly from elsewhere. It is set only on the server's machine (`toodo password`
// writes `web-password` in the data directory), so a device token can no more mint access through it than
// through the command; a right password registers a device as an approved command does, with its own token.
// Only an argon2id hash is kept. The server reads the file on every attempt, so setting, changing, or
// removing the password takes effect without a restart.
//
// - `GET /api/sign-in/password`, which needs no token, answers `{ "enabled": boolean, "available": boolean }`:
//   whether a server password is set (`password.ts`), and whether this request's connection may send it.
// - `POST /api/sign-in/password` with the fields of `POST /api/sign-in` and `"password"`, which needs no
//   token, registers a browser that knows the server password. It is refused unless the request came from
//   this machine, over HTTPS through a proxy on it, or over plain HTTP from a private network (unless
//   `TOODO_PASSWORD_OVER_HTTP` is `off`), and every attempt counts toward its limits before the password is
//   checked, so neither guessing in parallel nor a right password gets past them.

import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { CommandError, commandError, rejected } from "../commands/errors.ts";
import { type FailedAttempts, json, text, tooMany } from "../surface/auth.ts";
import { failed } from "./auth.ts";
import { answer, deviceRequest, type Gate, objectBody, register } from "./devices.ts";
import { badArguments } from "./rpc.ts";
import type { DeviceRequest } from "./sign-in.ts";

/** The file in the data directory that holds the hash of the server password. */
export const WEB_PASSWORD_FILE = "web-password";

/** The shortest password accepted, in characters: it is guessed online only, behind the attempt limits, so
 * length rather than character classes is what keeps it out of reach. */
export const MIN_PASSWORD_LENGTH = 12;

/** The longest password accepted, in characters, which bounds the work of hashing what a stranger sends. */
export const MAX_PASSWORD_LENGTH = 256;

/** argon2id at OWASP's baseline (19 MiB, 2 passes): the global attempt limit keeps few hashes running at once. */
const HASH = { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 } as const;

/** Why `password` cannot be the server password, or `null` when it can. */
export function passwordProblem(password: string): string | null {
  const length = [...password].length;
  if (length < MIN_PASSWORD_LENGTH) return `the password must be at least ${MIN_PASSWORD_LENGTH} characters long`;
  if (length > MAX_PASSWORD_LENGTH) return `the password must be at most ${MAX_PASSWORD_LENGTH} characters long`;
  return null;
}

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, HASH);
}

/** Whether `password` matches `hash`; a hash that is not one throws, as the file was written by hand. */
export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

/** The hash in `path`, or `null` while no password is set. */
export function readPasswordHash(path: string): string | null {
  let hash: string;
  try {
    hash = readFileSync(path, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return hash === "" ? null : hash;
}

/** Sets the password whose hash is `hash`: written beside `path` readable by the owner only, then moved over
 * it, so the server never reads half a hash. */
export function writePasswordHash(path: string, hash: string): void {
  const staged = `${path}.new`;
  rmSync(staged, { force: true });
  writeFileSync(staged, `${hash}\n`, { flag: "wx", mode: 0o600 });
  chmodSync(staged, 0o600);
  renameSync(staged, path);
}

/** Turns password sign-in off; whether a password was set. */
export function removePassword(path: string): boolean {
  try {
    rmSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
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
