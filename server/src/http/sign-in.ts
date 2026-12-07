// Sign-in by command: a browser without a token asks for a sign-in and gets a one-time code
// with the commands that approve it, one per system. Whoever can read `web-token` on the
// server's machine runs one there; it approves the code with that token over loopback, and the
// waiting browser then trades its sign-in for a device token of its own. Running the command
// proves what reading the token proves, so nothing is pasted into the browser and the shared
// token never leaves the machine. Sign-ins live in memory only: a restart drops the ones still
// waiting, which only means showing a new command.
//
// - `POST /api/sign-in/account` with the fields of `POST /api/sign-in`, `"grant"`, and an optional
//   `"browserKey"` (up to 64 characters that tell the browser from others of its kind, which may
//   share its label), which needs no token, registers a browser signed in to the toodo.dev account this machine is linked to:
//   toodo.dev gave the browser the grant for this machine, and the host has the service use it up
//   before the browser gets its device token. Wrong grants count toward the lockout.
// - `GET /api/sign-in/account`, which needs no token, answers `{ "host": string | null }`: the relay host id of this
//   machine's toodo.dev link while it is online, which a browser that opened the server directly uses to offer
//   the toodo.dev account sign-in, and `null` otherwise.

import { randomInt } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { CommandError, rejected } from "../commands/errors.ts";
import type { DeviceLabel, DeviceScope } from "../domain/device.ts";
import { json, text, tokenHash, tooMany } from "../surface/auth.ts";
import { failed } from "./auth.ts";
import type { Listen } from "./config.ts";
import { deviceRequest, type Gate, objectBody, register } from "./devices.ts";
import type { RemoteBridge } from "./remote.ts";
import { badArguments } from "./rpc.ts";
import { randomToken } from "../surface/tokens.ts";

/** How long a code may be approved after it is shown. */
export const SIGN_IN_LIFETIME_MS = 5 * 60_000;

/** How long an approved sign-in waits for its browser when the code was approved late. */
const COLLECT_GRACE_MS = 60_000;

/** The most sign-ins waiting at once. */
const MAX_PENDING = 16;

/** The most sign-ins one address keeps waiting; a new one beyond it drops that address's oldest,
 * so a client flooding starts only evicts its own. */
const MAX_PENDING_PER_PEER = 4;

/** Crockford's base32: no I, L, O, or U, so a code read off a screen is typed back right. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Characters in a code: 60 random bits. */
const LENGTH = 12;

/** A code as the server compares it: upper case, without the dashes and spaces it is shown
 * or typed with, and with the letters Crockford's base32 reads as digits. */
export function normalizeSignInCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

/** A new random code in its normalized form, shown in groups of four (`groupCode`). */
export function randomCode(): string {
  let code = "";
  for (let i = 0; i < LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** A normalized code as it is shown, in groups of four, e.g. `7K2M-9QXD-4TRB`. */
export const groupCode = (code: string): string => code.match(/.{1,4}/g)!.join("-");

/** The device a sign-in registers once it is approved. */
export type DeviceRequest = {
  readonly label: DeviceLabel;
  readonly scope: DeviceScope;
  /** Days the device's token lasts; `null` when it never expires. */
  readonly lifetimeDays: number | null;
  /** The key that tells the browser from others of its kind; see `NewDevice`. */
  readonly browserKey?: string;
};

export type IssuedSignIn = {
  /** The secret the browser waits with; only the browser that asked holds it. */
  readonly request: string;
  /** The code the commands approve, in groups of four, e.g. `7K2M-9QXD-4TRB`. */
  readonly code: string;
  /** When the code stops working, in Unix seconds. */
  readonly expiresAt: number;
};

export type Collected =
  | { readonly kind: "approved"; readonly device: DeviceRequest }
  | { readonly kind: "pending"; readonly expiresAt: number }
  | { readonly kind: "unknown" };

type Pending = { readonly peer: string; readonly device: DeviceRequest; readonly code: string; expires: number; approved: boolean };

/** The sign-ins shown and not yet collected. */
export class SignIns {
  /** Waiting sign-ins by the hash of their request secret, in the order they were shown. */
  readonly #pending = new Map<string, Pending>();
  /** The request of each code not yet approved, by the hash of the code's normalized form. */
  readonly #byCode = new Map<string, string>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  /** Shows a sign-in for `peer`, the address that asked, or `null` when the table is full of
   * other addresses' sign-ins: the oldest is dropped only if its address holds more than one,
   * so one waiting sign-in is never evicted by a newcomer. */
  issue(device: DeviceRequest, peer: string): IssuedSignIn | null {
    const now = this.#now();
    this.#dropExpired(now);
    const own = [...this.#pending].filter(([, pending]) => pending.peer === peer);
    if (own.length >= MAX_PENDING_PER_PEER) this.#forget(own[0]![0]);
    if (this.#pending.size >= MAX_PENDING) {
      const [oldest, { peer: owner }] = this.#pending.entries().next().value!;
      let held = 0;
      for (const pending of this.#pending.values()) if (pending.peer === owner) held += 1;
      if (held < 2) return null;
      this.#forget(oldest);
    }
    const code = randomCode();
    const request = randomToken();
    const expires = now + SIGN_IN_LIFETIME_MS;
    const requestHash = tokenHash(request);
    const codeHash = tokenHash(code);
    this.#pending.set(requestHash, { peer, device, code: codeHash, expires, approved: false });
    this.#byCode.set(codeHash, requestHash);
    return { request, code: groupCode(code), expiresAt: Math.floor(expires / 1000) };
  }

  /** Approves the sign-in that `code` belongs to and returns the device it registers, or `null`
   * when no sign-in waits for the code: it is wrong, already approved, or expired. */
  approve(code: string): DeviceRequest | null {
    const now = this.#now();
    this.#dropExpired(now);
    const codeHash = tokenHash(normalizeSignInCode(code));
    const requestHash = this.#byCode.get(codeHash);
    if (requestHash === undefined) return null;
    this.#byCode.delete(codeHash);
    const pending = this.#pending.get(requestHash)!;
    pending.approved = true;
    pending.expires = Math.max(pending.expires, now + COLLECT_GRACE_MS);
    return pending.device;
  }

  /** What became of the sign-in `request` stands for; an approved one is handed out once. */
  collect(request: string): Collected {
    const now = this.#now();
    this.#dropExpired(now);
    const requestHash = tokenHash(request);
    const pending = this.#pending.get(requestHash);
    if (pending === undefined) return { kind: "unknown" };
    if (!pending.approved) return { kind: "pending", expiresAt: Math.floor(pending.expires / 1000) };
    this.#pending.delete(requestHash);
    return { kind: "approved", device: pending.device };
  }

  #forget(requestHash: string): void {
    const pending = this.#pending.get(requestHash);
    if (pending !== undefined) this.#byCode.delete(pending.code);
    this.#pending.delete(requestHash);
  }

  #dropExpired(now: number): void {
    for (const [hash, pending] of this.#pending) if (now >= pending.expires) this.#forget(hash);
  }
}

/** The systems the sign-in screen shows a command for. */
export type SignInPlatform = "linux" | "macos" | "windows";

export type SignInCommands = Readonly<Record<SignInPlatform, string>>;

/** The system this server runs on, the one whose command the sign-in screen shows first. */
export function serverPlatform(platform: string = process.platform): SignInPlatform {
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
}

/** The address this machine reaches the server's main port at: a wildcard listen address is
 * reached over loopback. */
export function loopbackOrigin(listen: Listen, port: number = listen.port): string {
  const { hostname } = listen;
  const host = hostname === "0.0.0.0" ? "127.0.0.1" : hostname === "::" ? "[::1]" : hostname.includes(":") ? `[${hostname}]` : hostname;
  return `http://${host}:${port}`;
}

/** `path` below `home` with `/` separators, when a shell can take it after `$HOME/` inside
 * double quotes; else `null`. */
function belowHome(path: string, home: string): string | null {
  const rest = relative(home, path);
  if (rest === "" || rest.startsWith("..") || isAbsolute(rest) || /["'$`\\]/.test(rest)) return null;
  return rest.split(sep).join("/");
}

/**
 * The commands that approve `code` on the server's machine: each reads `tokenFile` and posts
 * the code to `origin`, the main port on loopback. The token file is named from `$HOME` when it
 * lies below `home`, so the screen of a browser not yet signed in shows no user name.
 */
export function signInCommands(code: string, origin: string, tokenFile: string, home: string = homedir()): SignInCommands {
  const url = `${origin}/api/sign-in/approve/${code}`;
  const rest = belowHome(tokenFile, home);
  const posixFile = rest === null ? `'${tokenFile.replaceAll("'", `'\\''`)}'` : `"$HOME/${rest}"`;
  const powershellFile = rest === null ? `'${tokenFile.replaceAll("'", "''")}'` : `"$HOME/${rest}"`;
  const posix = `curl -sS -X POST -H "Authorization: Bearer $(cat ${posixFile})" '${url}'`;
  return {
    linux: posix,
    macos: posix,
    windows: `Invoke-RestMethod -Method Post -Uri '${url}' -Headers @{ Authorization = "Bearer $((Get-Content -Raw ${powershellFile}).Trim())" }`,
  };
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
