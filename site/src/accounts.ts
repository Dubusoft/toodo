import type { AccountIdentity, AccountReply, LinkedMachine, SignInProvider } from "../../src/lib/remote-access.ts";
import { hash, secret, secretPattern } from "./crypto.ts";
import type { Handles } from "./handles.ts";
import { ApiError, json, ok } from "./http.ts";
import { status } from "./store.ts";
import type { HandleRow, Store } from "./store.ts";

const cookieName = "__Host-toodo_session";
const sessionAge = 30 * 24 * 3600;
export type User = { readonly id: number };

function cookie(request: Request): string {
  const match = /(?:^|;\s*)__Host-toodo_session=([^;]*)/.exec(request.headers.get("Cookie") ?? "");
  return match?.[1] ?? "";
}

function sessionCookie(token: string, age: number): string {
  return `${cookieName}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`;
}

/** Whether the request carries a session cookie, valid or not. */
export function signedIn(request: Request): boolean {
  return secretPattern.test(cookie(request));
}

/**
 * Extends a live session to 30 days from now when it was last extended a day or more ago, so that a browser in use
 * stays signed in. Returns the headers that refresh the cookie, empty when nothing changed.
 */
export async function renew(store: Store, request: Request): Promise<Headers> {
  const headers = new Headers();
  const token = cookie(request);
  if (!secretPattern.test(token)) return headers;
  const now = store.now();
  const renewed = await store.sql(`UPDATE sessions SET expires_at = ?
    WHERE token_hash = ? AND expires_at > ? AND expires_at <= ? RETURNING expires_at`,
  now + sessionAge, await hash(token), now, now + sessionAge - 24 * 3600).first();
  if (renewed) headers.set("Set-Cookie", sessionCookie(token, sessionAge));
  return headers;
}

/** Signs the browser in to the account, replacing the session it held. Returns the cookie to set. */
export async function startSession(store: Store, request: Request, userId: number): Promise<string> {
  const token = secret();
  const prior = cookie(request);
  const now = store.now();
  const changes = [
    store.sql("DELETE FROM sessions WHERE expires_at <= ?", now),
    store.sql("INSERT INTO sessions VALUES (?, ?, ?)", await hash(token), userId, now + sessionAge),
  ];
  if (secretPattern.test(prior)) changes.push(store.sql("DELETE FROM sessions WHERE token_hash = ?", await hash(prior)));
  await store.db.batch(changes);
  return sessionCookie(token, sessionAge);
}

export async function session(store: Store, request: Request): Promise<User> {
  const token = cookie(request);
  const user = secretPattern.test(token) && await store.sql(`SELECT users.id
    FROM sessions JOIN users ON users.id = sessions.user_id WHERE token_hash = ? AND expires_at > ?`,
  await hash(token), store.now()).first<User>();
  if (!user) throw new ApiError("unauthorized", "Sign in to continue.");
  return user;
}

export async function logout(store: Store, request: Request): Promise<Response> {
  await store.sql("DELETE FROM sessions WHERE token_hash = ?", await hash(cookie(request))).run();
  return json(ok, 200, new Headers({ "Set-Cookie": sessionCookie("", 0) }));
}

/** Whether the handle answers, read as offline when the transport cannot tell, so the account still shows. */
async function online(handles: Handles, row: HandleRow): Promise<boolean> {
  try {
    return await handles.online(row);
  } catch (error) { // no-excuse-ok: catch (the account page and its menu answer even when the connector cannot be checked)
    console.error(`account: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    return false;
  }
}

export async function account(store: Store, service: Handles, user: User): Promise<AccountReply> {
  const [handles, identities, linked] = await store.db.batch([
    store.sql("SELECT * FROM handles WHERE user_id = ?", user.id),
    store.sql("SELECT provider, email, name FROM identities WHERE user_id = ? ORDER BY provider DESC", user.id),
    store.sql(`SELECT machine_links.id, machine_links.handle, name, host_id, is_primary FROM machine_links
      JOIN handles USING (handle) WHERE user_id = ? AND token_hash IS NOT NULL ORDER BY machine_links.id`, user.id),
  ]);
  const rows = (handles?.results ?? []) as (HandleRow & { readonly status: "active" | "suspended" })[];
  const machineRows = (linked?.results ?? []) as {
    readonly id: number; readonly handle: string; readonly name: string; readonly host_id: string | null; readonly is_primary: number;
  }[];
  return {
    identities: (identities?.results ?? []) as AccountIdentity[],
    handles: await Promise.all(rows.map(async row => {
      const machines: LinkedMachine[] = machineRows.filter(machine => machine.handle === row.handle)
        .map(machine => ({ id: machine.id, name: machine.name, hostId: machine.host_id, primary: machine.is_primary === 1 }));
      const machine = machines.find(linkedMachine => linkedMachine.primary)?.name ?? null;
      return { ...status(row), machine, machines, online: await online(service, row) };
    })),
  };
}

/** Removes a provider from the account, as long as another provider still signs it in. */
export async function disconnect(store: Store, user: User, provider: SignInProvider): Promise<void> {
  const removed = await store.sql(`DELETE FROM identities WHERE user_id = ? AND provider = ?
    AND (SELECT COUNT(*) FROM identities WHERE user_id = ?) > 1 RETURNING provider`, user.id, provider, user.id).first();
  if (removed) return;
  if (await store.sql("SELECT 1 FROM identities WHERE user_id = ? AND provider = ?", user.id, provider).first()) {
    throw new ApiError("conflict", "Connect another sign-in method before you disconnect this one.");
  }
  throw new ApiError("not_found", "That sign-in method is not connected.");
}
