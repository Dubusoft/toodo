/**
 * How this browser signs in to `toodo-server`: with the access token kept in local storage for
 * each server (this browser's device token, or the shared web token when this browser signed in
 * before devices existed). Authenticated API requests bear that token. A token the server
 * itself rejects is forgotten, so the app asks for it
 * again; a 401 from a proxy in front of the server leaves it alone.
 *
 * iOS and iPadOS give an app added to the Home Screen site data of its own: of Safari's, it
 * gets only the cookies, copied once when it is added. So while Safari there is signed in, the
 * token is also kept in a host-only cookie, and the installed app, started without a token,
 * takes it from that cookie. The `__Host-` prefix keeps a sibling subdomain from setting the
 * cookie for this host; the server never reads it.
 */
import type { CommandError } from "@/lib/bindings";
import { LocalizedError } from "@/lib/error-messages";
import { serverFetch } from "@/web/connection";
import { isAppleMobile, runsInstalled } from "@/web/install";
import { activeServer } from "@/web/server";

const STORAGE_KEY = activeServer.key("toodo-server-token");

/**
 * Marks, for this tab's session, that the server rejected the token this browser held, so the sign-in screen can say why
 * it shows. A new token clears it.
 */
const REJECTED_KEY = activeServer.key("toodo-token-rejected");

/** The cookie that carries Safari's token into the app added to the Home Screen. */
const HANDOFF_COOKIE = "__Host-toodo-token";

/** How long the cookie waits for Toodo to be added to the Home Screen: 30 days. */
const HANDOFF_SECONDS = 30 * 24 * 60 * 60;

function writeHandoff(value: string, maxAge: number): void {
  document.cookie = `${HANDOFF_COOKIE}=${encodeURIComponent(value)}; Path=/; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function readHandoff(): string | null {
  const prefix = `${HANDOFF_COOKIE}=`;
  const cookie = document.cookie.split("; ").find((entry) => entry.startsWith(prefix));
  return cookie === undefined ? null : decodeURIComponent(cookie.slice(prefix.length)) || null;
}

/** The installed app that has no token yet takes the one Safari left in the cookie. */
function takeHandoff(): void {
  if (localStorage.getItem(STORAGE_KEY) !== null) return;
  const token = readHandoff();
  if (token === null || !runsInstalled()) return;
  localStorage.setItem(STORAGE_KEY, token);
  writeHandoff("", 0);
}

takeHandoff();

/** What `toodo-server`'s own 401 answers for `/api` start with. */
const SERVER_REJECTION = "Toodo API:";

const listeners = new Set<() => void>();

function changed() {
  listeners.forEach((listener) => listener());
}

export function getToken(): string | null {
  return localStorage.getItem(STORAGE_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(STORAGE_KEY, token);
  sessionStorage.removeItem(REJECTED_KEY);
  if (isAppleMobile() && !runsInstalled()) writeHandoff(token, HANDOFF_SECONDS);
  changed();
}

/** Signs this browser out by forgetting its token. */
export function forgetToken(): void {
  localStorage.removeItem(STORAGE_KEY);
  if (readHandoff() !== null) writeHandoff("", 0);
  changed();
}

/**
 * Forgets the token `signedIn` bore, which the server rejected. A token stored since, by a sign-in in this tab or another,
 * stays: a request that went out before it, such as another tab's event stream, says nothing about it.
 */
export function forgetRejected(signedIn: Record<string, string>): void {
  const token = getToken();
  if (token === null || authorization(token).Authorization !== signedIn.Authorization) return;
  sessionStorage.setItem(REJECTED_KEY, "1");
  forgetToken();
}

/** Whether this browser was signed out because the server rejected its token, and has not signed in since. */
export function tokenWasRejected(): boolean {
  return sessionStorage.getItem(REJECTED_KEY) !== null;
}

/** Whether this browser has a token. */
export function isSignedIn(): boolean {
  return getToken() !== null;
}

/**
 * Calls `listener` whenever the token changes, here or in another tab of this app, which keeps it in the same storage: a
 * tab another one signed out shows the sign-in screen, and one another tab signed in uses the new token.
 */
export function subscribeToken(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) listener();
  };
  listeners.add(listener);
  addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    removeEventListener("storage", onStorage);
  };
}

export function authorization(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** The headers that sign a request in, or `null` while signed out. */
export function credentials(): Record<string, string> | null {
  const token = getToken();
  return token === null ? null : authorization(token);
}

/**
 * Whether `response` is `toodo-server` refusing the request's token. A proxy in front of the
 * server can answer 401 as well; that says nothing about the token.
 */
export async function rejectedByServer(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  return (await response.clone().text()).startsWith(SERVER_REJECTION);
}

/** The error for a 401 that did not come from `toodo-server`. */
export function proxyRefused(): Error {
  return new LocalizedError((m) => m.app.connection.proxyRefused);
}

/**
 * Requests `path` on the server, signed in. A token the server rejects is forgotten;
 * other failures throw with the server's message.
 */
export async function apiRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const signedIn = credentials();
  if (signedIn === null) {
    throw new LocalizedError((m) => m.app.connection.noToken);
  }
  const response = await serverFetch(path, { ...init, headers: { ...signedIn, ...init.headers } });
  if (response.status === 401) {
    if (!(await rejectedByServer(response))) throw proxyRefused();
    forgetRejected(signedIn);
    throw new LocalizedError((m) => m.app.connection.tokenRejected);
  }
  if (!response.ok) {
    const { message, code } = await failure(response);
    throw new ApiFailure(response.status, message, code);
  }
  return response;
}

/** A request the server refused: its status, its message, and the `code` its JSON body names, if any. */
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** The message of a failed response: the `CommandError` message, or the body as text. */
export async function failureMessage(response: Response): Promise<string> {
  return (await failure(response)).message;
}

/**
 * Reads a view only the host serves at `path`, signed in: `null` while signed out or on a server without the host, which
 * answers 404; other failures throw with the server's message.
 */
export async function readHostView<T>(path: string): Promise<T | null> {
  const signedIn = credentials();
  if (signedIn === null) return null;
  const response = await serverFetch(path, { headers: signedIn });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(await failureMessage(response));
  return (await response.json()) as T;
}

async function failure(response: Response): Promise<{ message: string; code: string | null }> {
  const text = await response.text();
  let message = text || `${response.status} ${response.statusText}`;
  let code: string | null = null;
  try {
    const body = JSON.parse(text) as Partial<CommandError>;
    message = body.message ?? message;
    code = typeof body.code === "string" ? body.code : null;
  } catch {
    // Not JSON: the server's own message, e.g. an upload over the size limit.
  }
  return { message, code };
}
