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
// - `POST`/`GET /api/sign-in/account` and `GET`/`POST /api/sign-in/password` (`sign-in.ts`, `password.ts`) sign a browser in with a toodo.dev account or the server password.
// - `GET /api/setup`, `POST /api/setup/password`, and `POST /api/setup/link`, which need no token, let a
//   browser claim a fresh server by setting the server password or linking it to a toodo.dev account (`setup.ts`).
// - `/api/pairing` and `/api/pairing/redeem`, the pairing codes sign-in by command replaced,
//   answer `410`.

import { commandError, invalidInput, rejected } from "../commands/errors.ts";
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
import { type DeviceRequest, type SignInCommands, type SignInPlatform, type SignIns } from "./sign-in.ts";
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
export function answer(run: () => Response): Response {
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
export function deviceRequest(body: string): DeviceRequest | Response {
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
    `Toodo: signed in "${device.label.value}" with ${access} and ${lifetime}. The browser opens Toodo within a few seconds; revoke it under Settings > Account & devices.\n`,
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
    services.nativeRegistrations.flush();
    return json(201, { device: deviceView(device, { kind: "device", id: device.id }), token });
  });
}

const PAIRING_GONE =
  "Toodo API: pairing codes no longer sign devices in. Open Toodo on the new device and run the command its sign-in screen shows on the server's machine.\n";

/** The answer of the pairing routes sign-in by command replaced. */
export function pairingGone(): Response {
  return text(410, PAIRING_GONE);
}

export function revoke(services: Services, caller: Caller, id: DeviceId): Response {
  return answer(() => {
    const revoked = revokeDevice(services.storage.db, id, services.storage.now());
    services.nativeRegistrations.flush();
    return json(200, deviceView(revoked, caller));
  });
}

