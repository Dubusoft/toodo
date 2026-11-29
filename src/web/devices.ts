/**
 * Devices of `toodo-server`: each browser signs in once with the shared web token and
 * then keeps a token of its own, which can be revoked without touching other devices.
 */
import { en, type Messages } from "@/locales/en";
import { activeServer } from "@/web/server";
import { apiRequest, authorization, failureMessage } from "@/web/session";

export interface Device {
  id: number;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  /** When the device's token stops working on its own; `null` if it never does. */
  expiresAt: number | null;
  /** A `read` device may only read; the server refuses its changes. */
  scope: DeviceScope;
  /** Whether this is the device that asked, i.e. this browser. */
  current: boolean;
}

export type DeviceScope = "full" | "read";

/** What a new device's token may do and how many days it lasts (`null`: it never expires). */
export interface DeviceAccess {
  scope: DeviceScope;
  expiresInDays: number | null;
}

export const DEFAULT_ACCESS: DeviceAccess = { scope: "full", expiresInDays: 90 };

/** The lifetimes the web app offers, the server's default first. */
export const LIFETIMES: { label: keyof Messages["settings"]["serverAccess"]["lifetimes"]; days: number | null }[] = [
  { label: "days90", days: 90 },
  { label: "days30", days: 30 },
  { label: "year", days: 365 },
  { label: "never", days: null },
];

function registration(label: string, access: DeviceAccess): string {
  return JSON.stringify({ label, scope: access.scope, expiresInDays: access.expiresInDays });
}

export class TokenRejected extends Error {
  constructor() {
    super(en.settings.serverAccess.tokenRejected);
  }
}

async function checked(response: Response): Promise<Response> {
  if (response.status === 401) throw new TokenRejected();
  if (!response.ok) throw new Error(await failureMessage(response));
  return response;
}

/**
 * Signs this browser in with `token` and resolves with the token to keep: a device token
 * is kept as it is, and the shared web token registers a new device named `label` with
 * `access`.
 */
export async function signIn(token: string, label: string, access: DeviceAccess = DEFAULT_ACCESS): Promise<string> {
  const listed = await checked(await activeServer.fetch("/api/devices", { headers: authorization(token) }));
  const devices = (await listed.json()) as Device[];
  if (devices.some((device) => device.current)) return token;
  const created = await checked(
    await activeServer.fetch("/api/devices", {
      method: "POST",
      headers: { ...authorization(token), "Content-Type": "application/json" },
      body: registration(label, access),
    }),
  );
  return ((await created.json()) as { token: string }).token;
}

export async function listDevices(): Promise<Device[]> {
  return (await (await apiRequest("/api/devices")).json()) as Device[];
}

/**
 * Registers this browser, signed in with the shared web token, as a device named `label`
 * and resolves with the device's own token. The server rejects it for a device token.
 */
export async function registerDevice(label: string, access: DeviceAccess = DEFAULT_ACCESS): Promise<string> {
  const response = await apiRequest("/api/devices", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: registration(label, access),
  });
  return ((await response.json()) as { token: string }).token;
}

/**
 * `label`, or `label (2)`, `label (3)`, ... when a device whose token still works has it: a
 * registration under its name would take that device over and drop its notifications.
 */
export function unusedLabel(label: string, devices: Device[], now: number = Date.now() / 1000): string {
  const taken = new Set(
    devices
      .filter((device) => device.revokedAt === null && (device.expiresAt === null || device.expiresAt > now))
      .map((device) => device.label),
  );
  let name = label;
  for (let n = 2; taken.has(name); n++) name = `${label} (${n})`;
  return name;
}

/** A one-time code a new device trades for a token of its own, within 5 minutes. */
export interface PairingCode {
  code: string;
  /** When it stops working, in Unix seconds. */
  expiresAt: number;
  /** Where a phone opens the app (`TOODO_PUBLIC_URL`), if the server knows it. */
  publicUrl: string | null;
}

export async function showPairingCode(): Promise<PairingCode> {
  return (await (await apiRequest("/api/pairing", { method: "POST" })).json()) as PairingCode;
}

const PAIR_PREFIX = "#pair=";

/**
 * The address a phone opens to pair with `code`: the public address if the server has one,
 * else this page's, unless that is this machine's loopback address, which no phone reaches.
 */
export function pairingLink(pairing: PairingCode, origin: string): string | null {
  const base = pairing.publicUrl ?? origin;
  const host = new URL(base).hostname;
  if (host === "localhost" || host === "[::1]" || /^127\./.test(host)) return null;
  return `${base}/${PAIR_PREFIX}${encodeURIComponent(pairing.code)}`;
}

/** The pairing code a link opened with `hash` carries, if any; a malformed one carries none. */
export function pairingCodeIn(hash: string): string | null {
  if (!hash.startsWith(PAIR_PREFIX)) return null;
  let code: string;
  try {
    code = decodeURIComponent(hash.slice(PAIR_PREFIX.length)).trim();
  } catch {
    return null;
  }
  return code === "" ? null : code;
}

export class PairingRejected extends Error {
  constructor() {
    super(en.settings.serverAccess.pairingRejected);
  }
}

/** Trades a pairing code for this browser's own device token, named `label`. */
export async function redeemPairingCode(code: string, label: string): Promise<string> {
  const response = await activeServer.fetch("/api/pairing/redeem", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, label }),
  });
  if (response.status === 401) throw new PairingRejected();
  if (!response.ok) throw new Error(await failureMessage(response));
  return ((await response.json()) as { token: string }).token;
}

export async function revokeDevice(id: number): Promise<Device> {
  const response = await apiRequest(`/api/devices/${id}/revoke`, { method: "POST" });
  return (await response.json()) as Device;
}

/** A name for this browser to start from, e.g. "Chrome on Android". */
export function guessDeviceLabel(userAgent: string, m: Messages = en): string {
  const t = m.settings.devicesPanel;
  const browser =
    [
      ["Edg/", "Edge"],
      ["Firefox/", "Firefox"],
      ["Chrome/", "Chrome"],
      ["Safari/", "Safari"],
    ].find(([marker]) => userAgent.includes(marker))?.[1] ?? t.browser;
  const system = [
    ["Android", "Android"],
    ["iPhone", "iOS"],
    ["iPad", "iPadOS"],
    ["Windows", "Windows"],
    ["Mac OS", "macOS"],
    ["Linux", "Linux"],
  ].find(([marker]) => userAgent.includes(marker))?.[1];
  return system ? t.browserOn(browser, system) : browser;
}
