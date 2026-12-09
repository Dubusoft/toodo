/**
 * Devices of `toodo-server`: each browser signs in once by command, run on the server's
 * machine, and then keeps a token of its own, which can be revoked without touching other
 * devices.
 */
import { LocalizedError } from "@/lib/error-messages";
import { ACCOUNT_LOGOUT_PATH, ACCOUNT_OPEN_PATH, DEFAULT_REMOTE_SERVICE } from "@/lib/remote-access";
import { en, type Messages } from "@/locales/en";
import { ko } from "@/locales/ko";
import { platform } from "@/platform";
import type { PlatformKind } from "@/platform/types";
import { activeServer, forgetRelayHost, relayHost } from "@/web/server";
import { apiRequest, failureMessage, forgetToken } from "@/web/session";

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
    body: JSON.stringify({ label, scope: access.scope, expiresInDays: access.expiresInDays }),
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

/** Whether the server has a password set (`enabled`), and whether it takes that password from this browser
 * (`available`): over HTTPS, from its own machine, or over plain HTTP from a private network it allows. */
export type PasswordSignInState = { readonly enabled: boolean; readonly available: boolean };

/** Whether the server takes its password as a sign-in; a server that cannot say, such as one from before password
 * sign-in, does not. One that does not say whether it takes it here takes it on a page the browser counts as
 * secure, as servers did before plain HTTP on a private network could send it. */
export async function passwordSignInState(): Promise<PasswordSignInState> {
  const response = await activeServer.fetch("/api/sign-in/password");
  if (!response.ok) return { enabled: false, available: false };
  const { enabled, available } = (await response.json()) as { enabled?: unknown; available?: unknown };
  return { enabled: enabled === true, available: typeof available === "boolean" ? available : globalThis.isSecureContext };
}

/** What the server says to a wrong password; its `rejected` code is shared with the answer that password sign-in needs HTTPS. */
const WRONG_PASSWORD = "the password is wrong";

/**
 * Signs this browser in with the server password as a device named `label` with `access`; returns its device token.
 * A wrong password and a lockout throw a `LocalizedError`; other failures throw the server's message.
 */
export async function signInWithPassword(password: string, label: string, access: DeviceAccess = DEFAULT_ACCESS): Promise<string> {
  const response = await activeServer.fetch("/api/sign-in/password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password, label, scope: access.scope, expiresInDays: access.expiresInDays }),
  });
  if (!response.ok) {
    // A proxy may drop or rewrite `Retry-After`; without a wait in seconds the server's own message says it.
    const wait = Number(response.headers.get("retry-after") ?? Number.NaN);
    if (response.status === 429 && wait > 0) {
      const minutes = Math.ceil(wait / 60);
      throw new LocalizedError((m) => m.settings.serverAccess.passwordLocked(minutes));
    }
    const message = await failureMessage(response);
    if (response.status === 403 && message === WRONG_PASSWORD) throw new LocalizedError((m) => m.settings.serverAccess.passwordWrong);
    throw new Error(message);
  }
  return ((await response.json()) as { token: string }).token;
}

/** The relay host id of this server when it is linked to a toodo.dev account and online there, so that a browser that
 * opened it directly can sign in with that account; `null` when it is not, or when the server does not say. */
export async function accountHost(): Promise<string | null> {
  try {
    const response = await activeServer.fetch("/api/sign-in/account");
    if (!response.ok) return null;
    const { host } = (await response.json()) as { host?: unknown };
    return typeof host === "string" && host !== "" ? host : null;
  } catch {
    return null;
  }
}

/**
 * The toodo.dev link that opens host `hostId` (without one, the account's primary machine) for the account signed in
 * there, with a grant that signs this browser in. With `native`, toodo.dev hands the grant back through the
 * `toodo://open#host=<hostId>&grant=<grant>` deep link instead of opening the app it serves. With `selectAccount`,
 * toodo.dev lets the person choose the account before signing in.
 */
export function accountSignInUrl(
  hostId: string | null,
  { native = false, selectAccount = false }: { native?: boolean; selectAccount?: boolean } = {},
): string {
  const query = new URLSearchParams();
  if (hostId !== null) query.set("host", hostId);
  if (native) query.set("native", "1");
  if (selectAccount) query.set("prompt", "select_account");
  const search = query.toString();
  return `${DEFAULT_REMOTE_SERVICE}${ACCOUNT_OPEN_PATH}${search === "" ? "" : `?${search}`}`;
}

/**
 * Whether the toodo.dev sign-in happens in the system browser rather than in this page: in every native shell (desktop
 * and mobile), whose webview never loads a remote page. The browser returns the grant through the `toodo:` deep link the
 * shell receives.
 */
export function accountSignInInBrowser(): boolean {
  return platform.kind !== "web";
}

/**
 * Opens the toodo.dev sign-in for host `hostId` (without one, the account's primary machine) in the system browser,
 * asking toodo.dev to let the person choose an account.
 */
export function openAccountSignIn(hostId: string | null): Promise<void> {
  return platform.openUrl(accountSignInUrl(hostId, { native: true, selectAccount: true }));
}

/** Signs this browser out of its toodo.dev account, so that toodo.dev no longer opens a host for it with a new grant. */
export async function signOutOfAccount(): Promise<void> {
  const response = await fetch(`${DEFAULT_REMOTE_SERVICE}${ACCOUNT_LOGOUT_PATH}`, { method: "POST", credentials: "include" });
  if (!response.ok) throw new Error(await failureMessage(response));
}

/** Signs this browser in with the grant its toodo.dev sign-in brought, as a device named `label` with `access`; returns its
 * device token. The server tells this browser from others of its kind, which share its name, by `browserKey()`. */
export async function signInWithAccount(grant: string, label: string, access: DeviceAccess = DEFAULT_ACCESS): Promise<string> {
  const response = await activeServer.fetch("/api/sign-in/account", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant, label, browserKey: browserKey(), scope: access.scope, expiresInDays: access.expiresInDays }),
  });
  if (!response.ok) throw new Error(await failureMessage(response));
  return ((await response.json()) as { token: string }).token;
}

/** Where this browser keeps the tag that tells its account sign-ins from other browsers' of the same kind. */
const BROWSER_TAG_KEY = "toodo-browser-tag";

/**
 * The key of this browser's account sign-ins, made once and kept: signing in again with it replaces this browser's device
 * rather than another browser's of the same kind and name. It used to end the device's name, so it keeps that alphabet.
 */
function browserKey(): string {
  let tag = localStorage.getItem(BROWSER_TAG_KEY);
  if (tag === null) {
    tag = Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => "abcdefghijkmnpqrstuvwxyz23456789"[byte % 32]).join("");
    localStorage.setItem(BROWSER_TAG_KEY, tag);
  }
  return tag;
}

export async function listDevices(): Promise<Device[]> {
  return (await (await apiRequest("/api/devices")).json()) as Device[];
}

export async function revokeDevice(id: number): Promise<Device> {
  const response = await apiRequest(`/api/devices/${id}/revoke`, { method: "POST" });
  return (await response.json()) as Device;
}

/**
 * Signs this browser out of this device: ends the toodo.dev account session where the app has one, then revokes this
 * browser's device. The caller then forgets the token. A native shell that reaches its host through the relay forgets
 * the token and that host itself and reloads to its first screen, whose sign-in names no host: the host it kept would
 * be named by the next sign-in, which may be another account's or come after the server re-linked under another id.
 */
export async function signOutThisDevice(): Promise<void> {
  // Every network step is best effort, so this browser always forgets its token and returns to the sign-in screen;
  // a step that fails is logged. The web app built for the relay signs in through the toodo.dev account, which would
  // sign it straight back in, so that session ends first. A native shell's page is not at an origin the toodo.dev
  // Worker answers with CORS, so that request can only fail there; and its account session lives in the system
  // browser that sign-in opened, not in its WebView; the app's next sign-in asks toodo.dev to let the person choose
  // the account (`prompt=select_account`).
  if (relayHost !== null && !accountSignInInBrowser()) {
    try {
      await signOutOfAccount();
    } catch (error) {
      console.warn("toodo: ending the toodo.dev account session failed", error);
    }
  }
  try {
    // A browser signed in with the shared web token, from before devices, has no device to revoke.
    const current = (await listDevices()).find((device) => device.current);
    if (current) await revokeDevice(current.id);
  } catch (error) {
    console.warn("toodo: revoking this browser's device failed", error);
  }
  if (relayHost !== null && accountSignInInBrowser()) {
    forgetToken();
    forgetRelayHost();
    location.reload();
  }
}

/** The systems a user agent names, as [user agent marker, name], the first match winning. */
const SYSTEMS = [
  ["Android", "Android"],
  ["iPhone", "iOS"],
  ["iPad", "iPadOS"],
  ["Windows", "Windows"],
  ["Mac OS", "macOS"],
  ["Linux", "Linux"],
];

/** The browsers a user agent names, as [user agent marker, name], the first match winning. */
const BROWSERS = [
  ["Edg/", "Edge"],
  ["Firefox/", "Firefox"],
  ["Chrome/", "Chrome"],
  ["Safari/", "Safari"],
];

/**
 * A name for this device to start from: "Chrome on Android" for a browser, or "Toodo app on Windows" in the desktop or mobile
 * app (`kind` "tauri" or "capacitor"), whose WebView user agent says nothing reliable about the browser.
 */
export function guessDeviceLabel(userAgent: string, m: Messages = en, kind: PlatformKind = platform.kind): string {
  const t = m.settings.devicesPanel;
  const system = SYSTEMS.find(([marker]) => userAgent.includes(marker))?.[1];
  if (kind !== "web") return system ? t.appOn(system) : t.app;
  const browser = BROWSERS.find(([marker]) => userAgent.includes(marker))?.[1] ?? t.browser;
  return system ? t.browserOn(browser, system) : browser;
}

type DevicesPanelMessages = Messages["settings"]["devicesPanel"];

/** Every default label `guessDeviceLabel` can make in a shipped language, each with how to write it in another. */
const DEFAULT_LABELS = new Map<string, (t: DevicesPanelMessages) => string>();
for (const t of [en.settings.devicesPanel, { ...en.settings.devicesPanel, ...ko.settings?.devicesPanel }]) {
  DEFAULT_LABELS.set(t.app, (to) => to.app);
  DEFAULT_LABELS.set(t.browser, (to) => to.browser);
  for (const [, system] of SYSTEMS) {
    DEFAULT_LABELS.set(t.appOn(system), (to) => to.appOn(system));
    DEFAULT_LABELS.set(t.browserOn(t.browser, system), (to) => to.browserOn(to.browser, system));
    for (const [, browser] of BROWSERS) DEFAULT_LABELS.set(t.browserOn(browser, system), (to) => to.browserOn(browser, system));
  }
}

/**
 * The name a device is shown by: a default label `guessDeviceLabel` made in any shipped language is written in the language of
 * `m`; a name the person typed stays as it is.
 */
export function localizeDeviceLabel(label: string, m: Messages): string {
  return DEFAULT_LABELS.get(label)?.(m.settings.devicesPanel) ?? label;
}
