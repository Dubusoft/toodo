// What ties a machine and a browser to an account without a code typed by hand. A link code rides in the install
// command the account page shows and approves the machine that starts its sign-in with it. A host grant is the account
// session's proof, handed to the app for one of the account's machines: that machine trades it here, with its own
// machine token, before it gives the browser a device token. Both are random secrets stored as hashes, and work once.
import { HOST_ID_PATTERN } from "../../src/lib/relay/wire.ts";
import { relayLink } from "../../src/lib/remote-access.ts";
import type { LinkCodeReply } from "../../src/lib/remote-access.ts";
import { hash, secret, secretPattern } from "./crypto.ts";
import { ApiError } from "./http.ts";
import type { HandleRow, Store } from "./store.ts";

const linkAge = 3600;
const grantAge = 120;
/** The scheme and authority the desktop app's deep links open it at; the hash is the relay link's. */
const nativeApp = "toodo://open";
/** The deep link that brings the app back from a native open when the account has no such machine online. */
export const nativeNoMachine = `${nativeApp}#error=machine`;
/** The same when the account has a server that is not online: the app then asks to bring that server back instead of
 * offering to install one. An app from before `server` was added reads it as {@link nativeNoMachine}. */
export const nativeServerOffline = `${nativeNoMachine}&server=offline`;
/** `GET /api/v1/account/open`, the only path a sign-in's `next` may name. */
const openPath = "/api/v1/account/open";

export async function issueLinkCode(store: Store, userId: number): Promise<LinkCodeReply> {
  await store.limit(`link:${userId}`, 30, 3600);
  const linkCode = secret();
  const now = store.now();
  await store.db.batch([
    store.sql("DELETE FROM link_codes WHERE expires_at <= ?", now),
    store.sql("INSERT INTO link_codes VALUES (?, ?, ?)", await hash(linkCode), userId, now + linkAge),
  ]);
  return { linkCode, expiresAt: now + linkAge };
}

/** The account a link code links machines to; the code is used up. */
export async function takeLinkCode(store: Store, linkCode: string): Promise<number> {
  const row = secretPattern.test(linkCode) && await store.sql("DELETE FROM link_codes WHERE code_hash = ? AND expires_at > ? RETURNING user_id",
    await hash(linkCode), store.now()).first<{ readonly user_id: number }>();
  if (!row) {
    throw new ApiError("unauthorized", "This link code is unknown, expired, or already used. Copy the install command again from your account page on toodo.dev.");
  }
  return row.user_id;
}

/**
 * The open link the desktop app asks for, which answers with a `toodo://` deep link: `host` or, without it, the
 * account's primary machine. Null for a host that is no host id.
 */
export function nativeOpenPath(host: string | null): string | null {
  if (host !== null && !HOST_ID_PATTERN.test(host)) return null;
  return `${openPath}?${host === null ? "" : `host=${host}&`}native=1`;
}

/**
 * The path a sign-in goes on to when the page that started it passed `next`: only a native open link on `origin`,
 * exactly as {@link nativeOpenPath} makes it, so a sign-in never redirects anywhere else. Null for anything else.
 */
export function signInNext(next: string | null, origin: string): string | null {
  const url = next === null || next.length > 200 ? null : URL.parse(next, origin);
  const path = url?.origin === origin ? nativeOpenPath(url.searchParams.get("host")) : null;
  return path !== null && `${url?.pathname}${url?.search}${url?.hash}` === path ? path : null;
}

/**
 * The link to the account's machine `hostId`, at the app the machine named, with a new grant for it, or null when no
 * machine of the account's active handle has uplinked under that host id. With `native` it is the desktop app's deep
 * link instead, `toodo://open#host=<hostId>&grant=<grant>`, the same hash under the app's scheme.
 */
export async function grantLink(store: Store, userId: number, hostId: string, native = false): Promise<string | null> {
  if (!HOST_ID_PATTERN.test(hostId)) return null;
  const linked = await store.sql(`SELECT app FROM machine_links JOIN handles USING (handle)
    WHERE user_id = ? AND status = 'active' AND host_id = ? AND token_hash IS NOT NULL`, userId, hostId)
    .first<{ readonly app: string | null }>();
  if (!linked) return null;
  const grant = secret();
  const now = store.now();
  await store.db.batch([
    store.sql("DELETE FROM host_grants WHERE expires_at <= ?", now),
    store.sql("INSERT INTO host_grants VALUES (?, ?, ?, ?)", await hash(grant), userId, hostId, now + grantAge),
  ]);
  return `${native ? `${nativeApp}#host=${hostId}` : relayLink(hostId, linked.app ?? undefined)}&grant=${grant}`;
}

/**
 * Uses up `grant` for the machine whose token has `digest`: it must have been issued to the account that holds the
 * machine's handle, for the machine's own host id. A grant for another machine or account stays usable there.
 */
export async function redeemGrant(store: Store, row: HandleRow, digest: string, grant: string): Promise<void> {
  const redeemed = secretPattern.test(grant) && row.user_id !== null && await store.sql(`DELETE FROM host_grants
    WHERE grant_hash = ? AND expires_at > ? AND user_id = ?
    AND host_id = (SELECT host_id FROM machine_links WHERE token_hash = ?) RETURNING user_id`,
  await hash(grant), store.now(), row.user_id, digest).first();
  if (!redeemed) throw new ApiError("forbidden", "This sign-in is unknown, expired, already used, or for another machine. Sign in on toodo.dev again.");
}
