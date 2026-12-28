import type { AccountIdentity, AccountReply, LinkedMachine, SignInProvider } from "../../src/lib/remote-access.ts";
import { hash, secret, secretPattern } from "./crypto.ts";
import { owned } from "./handles.ts";
import type { Handles } from "./handles.ts";
import { ApiError, json, ok } from "./http.ts";
import { unlinkMachines } from "./relay.ts";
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

/**
 * How long the handle of a deleted account stays released before another account may take its name (30 days), so no
 * one takes over the name the deleted account's links and bookmarks still point at.
 */
const DELETED_HANDLE_QUARANTINE = 30 * 24 * 3600;

/**
 * How long toodo.dev keeps a deleted account's handle, named after the email's local part, and its audit entries (90
 * days): the quarantine of the name, plus 60 days to match a late abuse report against the audit log.
 */
const DELETED_ACCOUNT_RETENTION = 90 * 24 * 3600;

/** The audit reason of the release that deleting an account writes; {@link expireDeletedAccounts} finds it by this. */
const ACCOUNT_DELETED = "Account deleted";

/** Revokes a stored Sign in with Apple refresh token at Apple; throws when Apple does not confirm it. */
export type RevokeApple = (token: string) => Promise<void>;

/**
 * Deletes the account. Every stored Sign in with Apple refresh token is revoked
 * first; when Apple does not confirm one, the error goes up and nothing is deleted. The rest goes in one batch: its
 * handle, under the handle's lock, signs every linked machine out, denies the machine requests still waiting on it, and
 * is released into quarantine with an audit entry; deleting the user then takes its sessions, sign-ins, link codes,
 * grants, and sign-in states with it. The released handle and its audit entries stay for
 * `DELETED_ACCOUNT_RETENTION`, until {@link expireDeletedAccounts} deletes them.
 * Expires the browser's cookie. The caller ends the machines' uplinks with `endUplinks` afterwards.
 */
export async function deleteAccount(store: Store, user: User, revoke: RevokeApple): Promise<Response> {
  const tokens = await store.sql(`SELECT refresh_token FROM identities
    WHERE user_id = ? AND provider = 'apple' AND refresh_token IS NOT NULL`, user.id).all<{ readonly refresh_token: string }>();
  for (const { refresh_token } of tokens.results) await revoke(refresh_token);
  const remove = store.sql("DELETE FROM users WHERE id = ?", user.id);
  const held = await store.sql("SELECT handle FROM handles WHERE user_id = ?", user.id).first<{ readonly handle: string }>();
  if (held) {
    await store.lock(held.handle, async row => {
      owned(row, user.id);
      await store.db.batch([
        ...unlinkMachines(store, "handle", row.handle),
        store.sql("UPDATE connect_requests SET status = 'denied' WHERE handle = ? AND status IN ('pending', 'approved')", row.handle),
        store.sql(`UPDATE handles SET status = 'released', user_id = NULL, enabled = 0, reason = NULL, quarantine_until = ?
          WHERE handle = ?`, store.now() + DELETED_HANDLE_QUARANTINE, row.handle),
        store.audit(row.handle, "release", ACCOUNT_DELETED),
        remove,
      ]);
    });
  } else {
    await store.db.batch([remove]);
  }
  return json(ok, 200, new Headers({ "Set-Cookie": sessionCookie("", 0) }));
}

/**
 * Deletes what is left of accounts deleted `DELETED_ACCOUNT_RETENTION` ago or longer: the audit entries of their
 * handle up to the deletion, then the handle once no entry names it and its quarantine has ended. Entries written after
 * the deletion belong to the account that took the name next and stay, as does that account's handle. A release without
 * a reason was not an account deletion (accounts could once give up their handle), so its account may still exist: the
 * entries up to it stay, and so does the handle.
 */
export async function expireDeletedAccounts(store: Store): Promise<void> {
  const now = store.now();
  const unused = `SELECT handle FROM handles WHERE status = 'released' AND quarantine_until <= ?
    AND NOT EXISTS (SELECT 1 FROM audit_log WHERE audit_log.handle = handles.handle)`;
  await store.db.batch([
    store.sql(`DELETE FROM audit_log WHERE id IN (SELECT entry.id FROM audit_log AS entry
      JOIN audit_log AS deletion ON deletion.handle = entry.handle AND deletion.id >= entry.id
      WHERE deletion.action = 'release' AND deletion.reason = ? AND deletion.created_at <= ?
        AND NOT EXISTS (SELECT 1 FROM audit_log AS given_up WHERE given_up.handle = entry.handle
          AND given_up.action = 'release' AND given_up.reason IS NULL AND given_up.id >= entry.id))`,
    ACCOUNT_DELETED, now - DELETED_ACCOUNT_RETENTION),
    store.sql(`DELETE FROM machine_links WHERE handle IN (${unused})`, now),
    store.sql(`DELETE FROM connect_requests WHERE handle IN (${unused})`, now),
    store.sql(`DELETE FROM handles WHERE handle IN (${unused})`, now),
  ]);
}

/** A row of `machine_links` as the replies that list machines read it. */
export type MachineRow = {
  readonly id: number; readonly name: string; readonly host_id: string | null; readonly is_primary: number; readonly runner: number;
};

export function linkedMachine(row: MachineRow): LinkedMachine {
  return { id: row.id, name: row.name, hostId: row.host_id, primary: row.is_primary === 1, runner: row.runner === 1 };
}

/**
 * The account as its own page shows it: the sign-ins and the remote access of its machines. The handle row keyed in
 * the database stays internal, so the reply carries no name of it.
 */
export async function account(store: Store, service: Handles, user: User): Promise<AccountReply> {
  const [handles, identities, linked] = await store.db.batch([
    store.sql("SELECT * FROM handles WHERE user_id = ?", user.id),
    store.sql("SELECT provider, email, name FROM identities WHERE user_id = ? ORDER BY provider DESC", user.id),
    store.sql(`SELECT machine_links.id, name, host_id, is_primary, runner FROM machine_links
      JOIN handles USING (handle) WHERE user_id = ? AND token_hash IS NOT NULL ORDER BY machine_links.id`, user.id),
  ]);
  const [row] = (handles?.results ?? []) as (HandleRow & { readonly status: "active" | "suspended" })[];
  const machines = ((linked?.results ?? []) as MachineRow[]).map(linkedMachine);
  return {
    identities: (identities?.results ?? []) as AccountIdentity[],
    remote: row ? {
      status: row.status,
      enabled: row.enabled === 1,
      machine: machines.find(machine => machine.primary)?.name ?? null,
      machines,
      online: await service.online(row),
    } : null,
  };
}

/**
 * Removes a provider from the account, as long as another provider still signs it in. The Apple refresh token it held
 * is revoked afterwards, best effort: the identity is gone either way.
 */
export async function disconnect(store: Store, user: User, provider: SignInProvider, revoke: RevokeApple): Promise<void> {
  const removed = await store.sql(`DELETE FROM identities WHERE user_id = ? AND provider = ?
    AND (SELECT COUNT(*) FROM identities WHERE user_id = ?) > 1 RETURNING refresh_token`, user.id, provider, user.id)
    .first<{ readonly refresh_token: string | null }>();
  if (removed) {
    if (provider === "apple" && removed.refresh_token) {
      try {
        await revoke(removed.refresh_token);
      } catch (error) { // no-excuse-ok: catch (the identity is already disconnected; a failed revocation is only logged)
        console.error(`accounts: apple revocation on disconnect: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return;
  }
  if (await store.sql("SELECT 1 FROM identities WHERE user_id = ? AND provider = ?", user.id, provider).first()) {
    throw new ApiError("conflict", "Connect another sign-in method before you disconnect this one.");
  }
  throw new ApiError("not_found", "That sign-in method is not connected.");
}
