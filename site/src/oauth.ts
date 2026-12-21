import { SIGN_IN_PROVIDERS } from "../../src/lib/remote-access.ts";
import type { SignInProvider } from "../../src/lib/remote-access.ts";
import { signInNext } from "./account-links.ts";
import { session, startSession } from "./accounts.ts";
import { hash, secret, userCodePattern } from "./crypto.ts";
import { assign } from "./handles.ts";
import type { Handles } from "./handles.ts";
import { ApiError, form, isObject } from "./http.ts";
import type { Store } from "./store.ts";

export type OAuthConfig = {
  readonly SERVICE_ORIGIN: string;
  readonly GOOGLE_CLIENT_ID?: string;
  readonly GOOGLE_CLIENT_SECRET?: string;
  /** The Services ID that Sign in with Apple knows the site by. */
  readonly APPLE_CLIENT_ID?: string;
  readonly APPLE_TEAM_ID?: string;
  readonly APPLE_KEY_ID?: string;
  /** The Sign in with Apple key, PKCS #8 PEM as Apple downloads it. */
  readonly APPLE_PRIVATE_KEY?: string;
};
export type Send = (url: string, init: RequestInit) => Promise<Response>;

const stateCookie = "__Host-toodo_oauth";
const stateAge = 600;
const encode = new TextEncoder();
/** Where a failed sign-in sends the browser; the account page explains each reason. */
type Refusal = "cancelled" | "expired" | "taken" | "connected" | "failed";

class Refused extends Error {
  constructor(readonly reason: Refusal) {
    super(reason);
  }
}

type StateRow = {
  readonly provider: SignInProvider;
  readonly nonce: string;
  readonly verifier: string;
  readonly user_id: number | null;
  readonly code: string | null;
  readonly next: string | null;
};
type Claims = {
  readonly subject: string;
  readonly email: string | null;
  readonly name: string | null;
  /** Apple's refresh token, kept so that deleting the account can revoke it; null for Google. */
  readonly refreshToken: string | null;
};

const google = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  issuers: ["https://accounts.google.com", "accounts.google.com"],
};
const apple = {
  authorize: "https://appleid.apple.com/auth/authorize",
  token: "https://appleid.apple.com/auth/token",
  issuers: ["https://appleid.apple.com"],
  revoke: "https://appleid.apple.com/auth/revoke",
};

function base64url(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? encode.encode(bytes) : bytes;
  return btoa(String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unbase64url(text: string): Uint8Array {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), character => character.charCodeAt(0));
}

/** The providers whose settings are all present; the others are not offered. */
export function providers(config: OAuthConfig): SignInProvider[] {
  return SIGN_IN_PROVIDERS.filter(provider => provider === "google"
    ? Boolean(config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET)
    : Boolean(config.APPLE_CLIENT_ID && config.APPLE_TEAM_ID && config.APPLE_KEY_ID && config.APPLE_PRIVATE_KEY));
}

function callback(config: OAuthConfig, provider: SignInProvider): string {
  return `${config.SERVICE_ORIGIN}/api/v1/auth/${provider}/callback`;
}

function redirect(location: string, cookies: readonly string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers });
}

function clearState(): string {
  return `${stateCookie}=; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=0`;
}

function refusal(config: OAuthConfig, reason: Refusal): Response {
  return redirect(`${config.SERVICE_ORIGIN}/account/?error=${reason}`, [clearState()]);
}

/**
 * `POST /api/v1/auth/<provider>` from a button on the account page: sends the browser to the provider. With
 * `intent=link` the signed-in account connects the provider instead of signing in with it; `code` carries a device
 * approval through, and `next` the desktop app's open link (`signInNext`; anything else is ignored). The state is
 * bound to this browser by a cookie, because the provider's answer comes back as a cross-site request (Apple posts it),
 * which only a `SameSite=None` cookie accompanies.
 */
export async function begin(store: Store, request: Request, config: OAuthConfig, provider: SignInProvider, ip: string) {
  if (!providers(config).includes(provider)) throw new ApiError("not_found", "That sign-in method is not available.");
  const input = await form(request);
  const userId = input.get("intent") === "link" ? (await session(store, request)).id : null;
  const code = input.get("code")?.trim().toUpperCase() ?? "";
  await store.limit(`oauth:${ip}`, 20, 900);
  const state = secret();
  const nonce = secret();
  const verifier = secret();
  const now = store.now();
  await store.db.batch([
    store.sql("DELETE FROM oauth_states WHERE expires_at <= ?", now),
    store.sql(`INSERT INTO oauth_states (state_hash, provider, nonce, verifier, user_id, code, expires_at, next)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, await hash(state), provider, nonce, verifier,
    userId, userCodePattern.test(code) ? code : null, now + stateAge, signInNext(input.get("next"), config.SERVICE_ORIGIN)),
  ]);
  const url = new URL(provider === "google" ? google.authorize : apple.authorize);
  const query = url.searchParams;
  query.set("response_type", "code");
  query.set("redirect_uri", callback(config, provider));
  query.set("state", state);
  query.set("nonce", nonce);
  if (provider === "google") {
    query.set("client_id", config.GOOGLE_CLIENT_ID ?? "");
    query.set("scope", "openid email profile");
    query.set("prompt", "select_account");
    query.set("code_challenge", base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encode.encode(verifier)))));
    query.set("code_challenge_method", "S256");
  } else {
    query.set("client_id", config.APPLE_CLIENT_ID ?? "");
    query.set("scope", "name email");
    query.set("response_mode", "form_post");
  }
  return redirect(url.href, [`${stateCookie}=${state}; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=${stateAge}`]);
}

/** The client secret Apple takes: a short-lived ES256 JWT signed with the Sign in with Apple key. */
async function appleSecret(config: OAuthConfig, now: number): Promise<string> {
  const pem = (config.APPLE_PRIVATE_KEY ?? "").replace(/-----[A-Z ]+-----|\s+/g, "");
  const key = await crypto.subtle.importKey("pkcs8", unbase64url(pem), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signed = `${base64url(JSON.stringify({ alg: "ES256", kid: config.APPLE_KEY_ID }))}.${base64url(JSON.stringify({
    iss: config.APPLE_TEAM_ID, iat: now, exp: now + 300, aud: "https://appleid.apple.com", sub: config.APPLE_CLIENT_ID,
  }))}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encode.encode(signed));
  return `${signed}.${base64url(new Uint8Array(signature))}`;
}

/**
 * Revokes a Sign in with Apple refresh token, which ends the app's authorization at Apple, as deleting an account must.
 * A token Apple no longer knows (`invalid_grant`: the person already stopped using Sign in with Apple here) counts as
 * revoked; any other failure throws, so the caller keeps the account and the person can try again.
 */
export async function revokeApple(config: OAuthConfig, token: string, send: Send, now: number): Promise<void> {
  const params = new URLSearchParams({
    client_id: config.APPLE_CLIENT_ID ?? "", client_secret: await appleSecret(config, now), token,
    token_type_hint: "refresh_token",
  });
  let response: Response;
  try {
    response = await send(apple.revoke, {
      method: "POST", body: params, redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    });
  } catch (error) { // no-excuse-ok: catch (an unreachable Apple is reported as an upstream failure)
    console.error(`oauth: apple revocation failed: ${error instanceof Error ? error.name : "error"}`);
    throw new ApiError("upstream", "Could not reach Apple to revoke Sign in with Apple. Try again.");
  }
  if (response.ok) return;
  const reply: unknown = await response.json().catch(() => null);
  if (response.status === 400 && isObject(reply) && reply["error"] === "invalid_grant") return;
  console.error(`oauth: apple revocation failed with ${response.status}`);
  throw new ApiError("upstream", "Apple did not revoke Sign in with Apple. Try again.");
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
    ? value.trim()
    : null;
}

/**
 * Trades the code for an ID token at the provider's token endpoint and checks its claims. The token comes straight
 * from the provider over TLS, so its issuer, audience, expiry and nonce are checked instead of its signature
 * (OpenID Connect Core 3.1.3.7).
 */
async function exchange(config: OAuthConfig, state: StateRow, code: string, send: Send, now: number): Promise<Claims> {
  const provider = state.provider === "google" ? google : apple;
  const clientId = (state.provider === "google" ? config.GOOGLE_CLIENT_ID : config.APPLE_CLIENT_ID) ?? "";
  const params = new URLSearchParams({
    grant_type: "authorization_code", code, redirect_uri: callback(config, state.provider), client_id: clientId,
    client_secret: state.provider === "google" ? config.GOOGLE_CLIENT_SECRET ?? "" : await appleSecret(config, now),
  });
  if (state.provider === "google") params.set("code_verifier", state.verifier);
  const response = await send(provider.token, {
    method: "POST", body: params, redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
  });
  if (!response.ok) {
    console.error(`oauth: ${state.provider} token exchange failed with ${response.status}`);
    throw new Refused("failed");
  }
  const reply: unknown = await response.json();
  const token = isObject(reply) && typeof reply["id_token"] === "string" ? reply["id_token"] : "";
  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(unbase64url(token.split(".")[1] ?? "")));
  } catch (error) { // no-excuse-ok: catch (a malformed ID token refuses the sign-in)
    console.error(`oauth: ${state.provider} sent an unreadable ID token: ${error instanceof Error ? error.name : "error"}`);
    throw new Refused("failed");
  }
  const audience = isObject(claims) ? claims["aud"] : undefined;
  if (!isObject(claims) || !provider.issuers.includes(String(claims["iss"]))
    || !(audience === clientId || (Array.isArray(audience) && audience.includes(clientId)))
    || typeof claims["exp"] !== "number" || claims["exp"] <= now || claims["nonce"] !== state.nonce) {
    console.error(`oauth: ${state.provider} ID token failed its checks`);
    throw new Refused("failed");
  }
  const subject = text(claims["sub"], 255);
  if (!subject) throw new Refused("failed");
  const verified = claims["email_verified"] === true || claims["email_verified"] === "true";
  const email = verified ? text(claims["email"], 254)?.toLowerCase() ?? null : null;
  const refreshToken = state.provider === "apple" && isObject(reply) ? text(reply["refresh_token"], 2048) : null;
  return { subject, email, name: text(claims["name"], 200), refreshToken };
}

/** Apple sends the person's name once, on the first sign-in, as a `user` form field beside the code. */
function appleName(user: string | null): string | null {
  if (!user) return null;
  try {
    const value: unknown = JSON.parse(user);
    const name = isObject(value) && isObject(value["name"]) ? value["name"] : {};
    return text([name["firstName"], name["lastName"]].filter(part => typeof part === "string").join(" "), 200);
  } catch (error) { // no-excuse-ok: catch (the name is optional; a malformed one is ignored)
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

/** What Cloudflare reported about the request that created an account; a field it did not report is null. */
type Origin = { readonly country: string | null; readonly asn: number | null; readonly asOrg: string | null };

/**
 * Reads the request's Cloudflare origin, keeping only values of the expected shape; `request.cf` is absent outside
 * Workers.
 */
function originOf(request: Request): Origin {
  const cf: unknown = request.cf;
  const field = (name: string): unknown => isObject(cf) ? cf[name] : undefined;
  const country = field("country");
  const asn = field("asn");
  return {
    country: typeof country === "string" && /^[A-Z0-9]{2}$/.test(country) ? country : null,
    asn: typeof asn === "number" && Number.isSafeInteger(asn) && asn >= 0 ? asn : null,
    asOrg: text(field("asOrganization"), 200),
  };
}

/**
 * The account the provider account signs in. An identity is found only by its provider and subject, never by email,
 * so a provider account cannot take over an account another provider signs in to; a new identity makes a new
 * account unless a signed-in account asked to connect it.
 */
async function resolve(store: Store, state: StateRow, claims: Claims, origin: Origin): Promise<number> {
  const { subject, email, name, refreshToken } = claims;
  const known = await store.sql("SELECT user_id FROM identities WHERE provider = ? AND subject = ?", state.provider, subject)
    .first<{ readonly user_id: number }>();
  if (known) {
    if (state.user_id !== null && known.user_id !== state.user_id) throw new Refused("taken");
    await store.sql(`UPDATE identities SET email = COALESCE(?, email), name = COALESCE(name, ?),
      refresh_token = COALESCE(?, refresh_token) WHERE provider = ? AND subject = ?`,
    email, name, refreshToken, state.provider, subject).run();
    return known.user_id;
  }
  if (state.user_id !== null) {
    const added = await store.sql(`INSERT INTO identities (provider, subject, user_id, email, name, refresh_token)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING user_id`,
    state.provider, subject, state.user_id, email, name, refreshToken).first();
    if (!added) throw new Refused("connected");
    return state.user_id;
  }
  const [created] = await store.db.batch<{ readonly id: number }>([
    store.sql(`INSERT INTO users (created_at, signup_country, signup_asn, signup_as_org) VALUES (?, ?, ?, ?) RETURNING id`,
      store.now(), origin.country, origin.asn, origin.asOrg),
    store.sql(`INSERT INTO identities (provider, subject, user_id, email, name, refresh_token)
      SELECT ?, ?, last_insert_rowid(), ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM identities WHERE provider = ? AND subject = ?)`,
    state.provider, subject, email, name, refreshToken, state.provider, subject),
  ]);
  const id = created?.results[0]?.id;
  if (id === undefined) throw new Refused("failed");
  const owner = await store.sql("SELECT user_id FROM identities WHERE provider = ? AND subject = ?", state.provider, subject)
    .first<{ readonly user_id: number }>();
  if (owner && owner.user_id !== id) {
    // A second callback for the same new identity won the race: drop the empty account this one made.
    await store.sql("DELETE FROM users WHERE id = ?", id).run();
    return owner.user_id;
  }
  return id;
}

/** The link to the account's online Toodo; null when it is offline or cannot be checked, which must not undo the sign-in. */
async function online(handles: Handles, userId: number): Promise<string | null> {
  try {
    return await handles.home(userId);
  } catch (error) { // no-excuse-ok: catch (the new session stands; the account page shows the handle's state instead)
    console.error(`oauth: handle check: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    return null;
  }
}

function stateFrom(request: Request): string {
  return new RegExp(`(?:^|;\\s*)${stateCookie}=([0-9a-f]{64})(?:;|$)`).exec(request.headers.get("Cookie") ?? "")?.[1] ?? "";
}

/**
 * The provider's answer: `GET /api/v1/auth/google/callback` or Apple's `POST /api/v1/auth/apple/callback`. Every
 * outcome redirects the browser back to the site; a failure names its reason in `?error=`. A sign-in gives an account
 * without a handle one (`assign`), under `suffix`, so remote access needs no name chosen by hand. A sign-in that
 * carries no device approval goes on to its `next`, the desktop app's open link, when it carries one, else to the
 * account's own Toodo while its handle is online, else to the account page.
 */
export async function finish(handles: Handles, request: Request, config: OAuthConfig, provider: SignInProvider,
  send: Send, suffix: string) {
  const { store } = handles;
  try {
    const input = provider === "apple" ? await form(request, 16_384) : new URL(request.url).searchParams;
    const state = input.get("state") ?? "";
    if (!/^[0-9a-f]{64}$/.test(state) || stateFrom(request) !== state) throw new Refused("expired");
    const row = await store.sql(`DELETE FROM oauth_states WHERE state_hash = ? AND provider = ? AND expires_at > ?
      RETURNING provider, nonce, verifier, user_id, code, next`, await hash(state), provider, store.now()).first<StateRow>();
    if (!row) throw new Refused("expired");
    if (input.has("error")) throw new Refused("cancelled");
    const code = input.get("code") ?? "";
    if (!code || code.length > 2048) throw new Refused("failed");
    const claims = await exchange(config, row, code, send, store.now());
    const userId = await resolve(store, row, provider === "apple" && !claims.name
      ? { ...claims, name: appleName(input.get("user")) }
      : claims, originOf(request));
    const cookies = [clearState()];
    let next = `${config.SERVICE_ORIGIN}${row.code ? `/connect/?code=${row.code}` : "/account/"}`;
    if (row.user_id === null) {
      await assign(store, userId, suffix);
      cookies.push(await startSession(store, request, userId));
      if (!row.code) next = row.next === null ? await online(handles, userId) ?? next : `${config.SERVICE_ORIGIN}${row.next}`;
    }
    return redirect(next, cookies);
  } catch (error) { // no-excuse-ok: catch (every failure returns the browser to the account page with a reason)
    if (error instanceof Refused) return refusal(config, error.reason);
    console.error(`oauth: ${provider} callback: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    return refusal(config, "failed");
  }
}
