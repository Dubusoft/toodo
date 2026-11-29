import type { AccountCredentials, AccountReply } from "../../src/lib/remote-access.ts";
import { equalDigest, hash, passwordHash, secret, secretPattern } from "./crypto.ts";
import { ApiError, body, json, ok } from "./http.ts";
import { status } from "./store.ts";
import type { HandleRow, Store } from "./store.ts";

const cookieName = "__Host-toodo_session";
const sessionAge = 30 * 24 * 3600;
const guestSalt = "00000000000000000000000000000000";
const guestDigest = "0".repeat(64);
export type User = { readonly id: number; readonly email: string };
type CredentialsRow = User & { readonly salt: string; readonly password_hash: string };

async function credentials(request: Request, signup: boolean): Promise<AccountCredentials> {
  const input = await body(request);
  const email = typeof input["email"] === "string" ? input["email"].trim().toLowerCase() : "";
  const password = input["password"];
  if (email.length > 254 || !/^[^\s@]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email) || /[\x00-\x1f\x7f]/.test(email)) {
    throw new ApiError("bad_request", "Enter a valid email address.");
  }
  if (typeof password !== "string" || password.length < (signup ? 10 : 1) || password.length > 512) {
    throw new ApiError("bad_request", "Use a password between 10 and 512 characters.");
  }
  return { email, password };
}

function cookie(request: Request): string {
  const match = /(?:^|;\s*)__Host-toodo_session=([^;]*)/.exec(request.headers.get("Cookie") ?? "");
  return match?.[1] ?? "";
}

function sessionCookie(token: string, age: number): string {
  return `${cookieName}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`;
}

function sessionReply(token: string, age: number, code = 200): Response {
  return json(ok, code, new Headers({ "Set-Cookie": sessionCookie(token, age) }));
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

export async function authenticate(store: Store, request: Request, channel: { readonly signup: boolean; readonly ip: string }) {
  const { signup, ip } = channel;
  if (signup) await store.limit(`signup:${ip}`, 5, 3600);
  const { email, password } = await credentials(request, signup);
  let id: number;
  if (signup) {
    const salt = secret(16);
    const user = await store.sql(`INSERT INTO users (email, salt, password_hash) VALUES (?, ?, ?)
      ON CONFLICT (email) DO NOTHING RETURNING id`, email, salt, await passwordHash(password, salt)).first<User>();
    if (!user) throw new ApiError("conflict", "An account already uses that email address.");
    id = user.id;
  } else {
    const refund = await store.limit(`login:${await hash(`${ip}\0${email}`)}`, 5, 900);
    const user = await store.sql("SELECT * FROM users WHERE email = ?", email).first<CredentialsRow>();
    const digest = await passwordHash(password, user?.salt ?? guestSalt);
    if (!equalDigest(digest, user?.password_hash ?? guestDigest) || !user) {
      throw new ApiError("unauthorized", "Email or password is incorrect.");
    }
    await refund();
    id = user.id;
  }

  const token = secret();
  const prior = cookie(request);
  const now = store.now();
  const changes = [
    store.sql("DELETE FROM sessions WHERE expires_at <= ?", now),
    store.sql("INSERT INTO sessions VALUES (?, ?, ?)", await hash(token), id, now + sessionAge),
  ];
  if (secretPattern.test(prior)) changes.push(store.sql("DELETE FROM sessions WHERE token_hash = ?", await hash(prior)));
  await store.db.batch(changes);
  return sessionReply(token, sessionAge, signup ? 201 : 200);
}

export async function session(store: Store, request: Request): Promise<User> {
  const token = cookie(request);
  const user = secretPattern.test(token) && await store.sql(`SELECT users.id, users.email
    FROM sessions JOIN users ON users.id = sessions.user_id WHERE token_hash = ? AND expires_at > ?`,
  await hash(token), store.now()).first<User>();
  if (!user) throw new ApiError("unauthorized", "Sign in to continue.");
  return user;
}

export async function logout(store: Store, request: Request): Promise<Response> {
  await store.sql("DELETE FROM sessions WHERE token_hash = ?", await hash(cookie(request))).run();
  return sessionReply("", 0);
}

export async function account(store: Store, user: User): Promise<AccountReply> {
  const { results } = await store.sql(`SELECT handles.*, machines.name AS machine
    FROM handles LEFT JOIN machines USING (handle) WHERE user_id = ?`, user.id)
    .all<HandleRow & { readonly status: "active" | "suspended"; readonly machine: string | null }>();
  return { email: user.email, handles: results.map(row => ({ ...status(row), machine: row.machine })) };
}
