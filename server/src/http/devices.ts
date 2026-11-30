// Per-device access tokens for `/api`, and the gate every `/api` request passes.
//
// Every request bears either the shared web token (`web-token` in the data directory) or
// the token of a device that is not revoked. A browser signs in by command (`sign-in.ts`):
// someone on the server's machine approves its code with the shared token, and the browser
// then keeps a token of its own, which can be revoked alone. Neither the shared token nor a
// device token registers a device directly, so a lost device's token cannot outlive its
// revocation through another one, and the shared token never has to leave the machine. A device token expires on its own once it
// goes unused for the lifetime it was registered with, and a read-only one may only read. With Cloudflare Access
// configured, a request with a valid Access JWT needs no token: it counts as the device
// whose token it bears, else as the `access` caller. A token that works decides alone, so
// Access does not lift a read-only device's limits.
//
// - `GET /api/devices` lists every device, marking the one that asks.
// - `POST /api/devices` with `{ "label": string, "scope"?: "full" | "read",
//   "expiresInDays"?: number | null }` registers a device for a browser that Cloudflare Access
//   signs in and returns `{ "device": ..., "token": string }`; the token is shown only this once.
// - `POST /api/devices/{id}/revoke` revokes a device for good.
// - `GET /api/session` tells how the request signed in: `{ "via": "token" | "access" }`.
// - `POST /api/sign-in` with the body of a registration, which needs no token, starts a
//   sign-in: `{ "request": string, "code": string, "expiresAt": number, "platform": ...,
//   "commands": { "linux", "macos", "windows" } }`.
// - `POST /api/sign-in/approve/{code}` with the shared token approves the sign-in of `code`.
// - `POST /api/sign-in/wait` with `{ "request": string }`, which needs no token, answers `202`
//   while the sign-in waits, then once as a registration, and `410` once it expired or was used.
// - `/api/pairing` and `/api/pairing/redeem`, the pairing codes sign-in by command replaced,
//   answer `410`.

import { commandError, invalidInput, rejected } from "../commands/errors.ts";
import {
  DEFAULT_LIFETIME_DAYS,
  type Device,
  DeviceLabel,
  DeviceLabelError,
  type DeviceId,
  type DeviceScope,
  deviceScopeAsStr,
  MAX_LIFETIME_DAYS,
} from "../domain/device.ts";
import { authenticateDevice, createDevice, listDevices, markDeviceSeen, revokeDevice } from "../storage/devices.ts";
import type { AccessVerifier } from "./access.ts";
import {
  bearer,
  type Caller,
  expired,
  failed,
  type FailedAttempts,
  json,
  readOnlyAllows,
  readOnlyRefused,
  sameSecret,
  tokenHash,
  text,
  tooMany,
  unauthorized,
} from "./auth.ts";
import { type DeviceRequest, type SignInCommands, type SignInPlatform, type SignIns } from "./sign-in.ts";
import { badArguments, READ_COMMANDS } from "./rpc.ts";
import type { Services } from "./services.ts";
import { randomToken } from "./tokens.ts";

/** What `/api` requests are checked against. */
export type Gate = {
  readonly services: Services;
  readonly sharedToken: string;
  /** The MCP token, which `/api` rejects with a reason of its own. */
  readonly mcpToken: string;
  readonly attempts: FailedAttempts;
  /** Checks Cloudflare Access JWTs, when the server is configured for them. */
  readonly access: AccessVerifier | null;
};

/** Why `byToken` refused a request: `unauthenticated` when Access may still sign it in,
 * `final` when an active device may not make it or its token could not be checked. */
type Refused = { readonly kind: "unauthenticated" | "final"; readonly response: Response };

/**
 * The caller of a request that bears the shared token or an active device's token that may
 * make it, or a valid Cloudflare Access JWT; otherwise the response refusing it. A device's
 * last-seen time moves with it.
 */
export async function requireAccess(gate: Gate, request: Request, path: string, peer: string): Promise<Caller | Response> {
  const throughAccess = gate.access === null ? false : await gate.access.admits(request.headers);
  const found = byToken(gate, request, path, peer, throughAccess);
  if ("response" in found) {
    return found.kind === "unauthenticated" && throughAccess ? { kind: "access" } : found.response;
  }
  return found;
}

/** The caller the request's token stands for. Wrong tokens count towards the lockout unless
 * Access signed the request in. */
function byToken(gate: Gate, request: Request, path: string, peer: string, throughAccess: boolean): Caller | Refused {
  const refuse = (response: Response): Refused => ({ kind: "unauthenticated", response });
  if (!throughAccess) {
    const wait = gate.attempts.lockedOut(peer);
    if (wait !== null) return refuse(tooMany("API", wait));
  }
  const presented = bearer(request.headers);
  if (presented === "no_header" || presented === "not_bearer") return refuse(unauthorized("api", presented, null));
  if (sameSecret(presented, gate.sharedToken)) return { kind: "shared" };
  if (sameSecret(presented, gate.mcpToken)) return refuse(unauthorized("api", "other_surface_token", null));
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
    return { kind: "final", response: failed(commandError(error)) };
  }
  switch (auth.kind) {
    case "active":
      if (auth.device.scope === "read_only" && !readOnlyAllows(request.method, path, auth.device.id, READ_COMMANDS)) {
        return { kind: "final", response: readOnlyRefused() };
      }
      return { kind: "device", id: auth.device.id };
    case "expired":
      return refuse(expired());
    case "unknown":
      if (!throughAccess) gate.attempts.record(peer);
      return refuse(unauthorized("api", "wrong_token", null));
  }
}

export function session(caller: Caller): Response {
  return json(200, { via: caller.kind === "access" ? "access" : "token" });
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

type NewDevice = { label: string; scope: "full" | "read"; expiresInDays: number | null };

/** A JSON object body, or the message of its rejection. */
function objectBody(body: string, name: string): Record<string, unknown> | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `invalid type, expected struct ${name}`;
  return value as Record<string, unknown>;
}

/** The body of `POST /api/devices` as serde reads it, or the message of its rejection. */
function newDevice(body: string): NewDevice | string {
  const value = objectBody(body, "NewDevice");
  if (typeof value === "string") return value;
  const { label, scope = "full", expiresInDays = DEFAULT_LIFETIME_DAYS } = value;
  if (label === undefined) return "missing field `label`";
  if (typeof label !== "string") return "invalid type, expected a string";
  if (scope !== "full" && scope !== "read") {
    return typeof scope === "string" ? `unknown variant \`${scope}\`, expected \`full\` or \`read\`` : "invalid type, expected enum ScopeInput";
  }
  if (expiresInDays !== null && !(Number.isInteger(expiresInDays) && (expiresInDays as number) >= 0 && (expiresInDays as number) <= 0xffff_ffff)) {
    return `invalid value: ${JSON.stringify(expiresInDays)}, expected u32`;
  }
  return { label, scope, expiresInDays: expiresInDays as number | null };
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
  return { label, scope: asked.scope === "read" ? "read_only" : "full", lifetimeDays: lifetime };
}

export function register(services: Services, caller: Caller, body: string): Response {
  const asked = deviceRequest(body);
  if (asked instanceof Response) return asked;
  if (caller.kind !== "access") {
    return json(
      403,
      rejected(
        "only Cloudflare Access can register a device; open Toodo on the new device and run the command its sign-in screen shows on the server's machine",
      ),
    );
  }
  return issueDevice(services, asked.label, asked.scope, asked.lifetimeDays, () => caller);
}

function deviceLabel(label: string): DeviceLabel | Response {
  try {
    return DeviceLabel.parse(label);
  } catch (error) {
    if (error instanceof DeviceLabelError) return failed(invalidInput(error.message));
    throw error;
  }
}

/** Registers a device and answers with it and its token, the only time the token is shown;
 * `viewer` is who the device is shown to. */
function issueDevice(
  services: Services,
  label: DeviceLabel,
  scope: DeviceScope,
  lifetimeDays: number | null,
  viewer: (device: Device) => Caller,
): Response {
  return answer(() => {
    const token = randomToken();
    const device = createDevice(
      services.storage.db,
      { label, tokenHash: tokenHash(token), scope, lifetimeDays },
      services.storage.now(),
    );
    return json(201, { device: deviceView(device, viewer(device)), token });
  });
}

/** Starts the sign-in of a browser without a token: its code and the commands that approve it. */
export function startSignIn(
  signIns: SignIns,
  body: string,
  platform: SignInPlatform,
  commands: (code: string) => SignInCommands,
): Response {
  const asked = deviceRequest(body);
  if (asked instanceof Response) return asked;
  const issued = signIns.issue(asked);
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
    case "approved": {
      const { label, scope, lifetimeDays } = collected.device;
      return issueDevice(services, label, scope, lifetimeDays, (device) => ({ kind: "device", id: device.id }));
    }
  }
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

