/**
 * Devices of `toodo-server`: each browser signs in once by command, run on the server's
 * machine, and then keeps a token of its own, which can be revoked without touching other
 * devices.
 */
import { en, type Messages } from "@/locales/en";
import { activeServer } from "@/web/server";
import { apiRequest, failureMessage } from "@/web/session";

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

/** The systems the sign-in screen shows a command for. */
export type SignInPlatform = "linux" | "macos" | "windows";

export const SIGN_IN_PLATFORMS: SignInPlatform[] = ["linux", "macos", "windows"];

/** A sign-in waiting for its command to run on the server's machine. */
export interface PendingSignIn {
  /** The secret this browser waits with; it never leaves this browser. */
  request: string;
  /** The one-time code the commands approve. */
  code: string;
  /** When the code stops working, in Unix seconds. */
  expiresAt: number;
  /** The system the server runs on, whose command to show first. */
  platform: SignInPlatform;
  commands: Record<SignInPlatform, string>;
}

/** Asks the server for a sign-in of this browser as a device named `label` with `access`. */
export async function startSignIn(label: string, access: DeviceAccess = DEFAULT_ACCESS): Promise<PendingSignIn> {
  const response = await activeServer.fetch("/api/sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: registration(label, access),
  });
  if (!response.ok) throw new Error(await failureMessage(response));
  return (await response.json()) as PendingSignIn;
}

export type SignInState = { kind: "waiting" } | { kind: "signedIn"; token: string } | { kind: "over" };

/** Where the sign-in `request` stands: still waiting, signed in with this browser's own device
 * token (handed out once), or over because it expired or was used. */
export async function waitForSignIn(request: string): Promise<SignInState> {
  const response = await activeServer.fetch("/api/sign-in/wait", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request }),
  });
  if (response.status === 202) return { kind: "waiting" };
  if (response.status === 410) return { kind: "over" };
  if (!response.ok) throw new Error(await failureMessage(response));
  return { kind: "signedIn", token: ((await response.json()) as { token: string }).token };
}

export async function listDevices(): Promise<Device[]> {
  return (await (await apiRequest("/api/devices")).json()) as Device[];
}

/**
 * Registers this browser, signed in through Cloudflare Access, as a device named `label`
 * and resolves with the device's own token. The server rejects it for any token.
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
