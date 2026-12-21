import type { GitHubInstallation } from "../../src/lib/remote-access.ts";
import { ApiError, isObject } from "./http.ts";

export type GitHubAppConfig = {
  /** The App's URL name, which its install page `https://github.com/apps/<slug>/installations/new` carries. */
  readonly GITHUB_APP_SLUG?: string;
  readonly GITHUB_APP_ID?: string;
  readonly GITHUB_APP_PRIVATE_KEY?: string;
  readonly GITHUB_CLIENT_ID?: string;
  readonly GITHUB_CLIENT_SECRET?: string;
};

/** The one way this module reaches GitHub, so tests and the Worker can swap `fetch`. */
export type Send = (url: string, init: RequestInit) => Promise<Response>;

const apiOrigin = "https://api.github.com";
const maxPages = 10;
const maxRedeliveries = 30;
const maxAttempts = 3;
const redeliveryWindowMs = 24 * 60 * 60 * 1000;

const apiHeaders = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "toodo.dev",
};

function base64url(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array): Uint8Array {
  const header = [tag, ...derLength(content.length)];
  const out = new Uint8Array(header.length + content.length);
  out.set(header);
  out.set(content, header.length);
  return out;
}

/** Wraps a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo, which is what WebCrypto imports. */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  // AlgorithmIdentifier: rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters.
  const algorithm = Uint8Array.of(0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00);
  const key = der(0x04, pkcs1);
  const body = new Uint8Array(version.length + algorithm.length + key.length);
  body.set(version);
  body.set(algorithm, version.length);
  body.set(key, version.length + algorithm.length);
  return der(0x30, body);
}

function pemKey(pem: string): Uint8Array {
  const match = /-----BEGIN (RSA )?PRIVATE KEY-----([^-]+)-----END (?:RSA )?PRIVATE KEY-----/.exec(pem);
  if (!match?.[2]) throw new ApiError("upstream", "The GitHub App private key is not a PEM private key.");
  const bytes = Uint8Array.from(atob(match[2].replace(/\s+/g, "")), (char) => char.charCodeAt(0));
  return match[1] ? pkcs1ToPkcs8(bytes) : bytes;
}

/** An RS256 JWT that authenticates as the GitHub App itself; valid for ten minutes, backdated for clock drift. */
export async function appJwt(config: GitHubAppConfig, now: number): Promise<string> {
  if (!config.GITHUB_APP_ID || !config.GITHUB_APP_PRIVATE_KEY) {
    throw new ApiError("upstream", "The GitHub App is not configured.");
  }
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemKey(config.GITHUB_APP_PRIVATE_KEY),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signingInput = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${
    base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: config.GITHUB_APP_ID }))
  }`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new ApiError("upstream", "GitHub answered with something other than JSON.");
}

async function objectOf(response: Response): Promise<Record<string, unknown>> {
  const value = await jsonOf(response);
  if (isObject(value)) return value;
  throw new ApiError("upstream", "GitHub answered with something other than a JSON object.");
}

function nextPage(response: Response): string | null {
  for (const part of (response.headers.get("Link") ?? "").split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="next"/.exec(part);
    // A token must never follow a link off GitHub's API.
    if (match?.[1]?.startsWith(`${apiOrigin}/`)) return match[1];
  }
  return null;
}

/** Fetches a list endpoint, following `rel="next"` for at most `maxPages` pages. */
async function pages(send: Send, url: string, init: RequestInit, stop?: (page: unknown) => boolean) {
  const found: unknown[] = [];
  let next: string | null = url;
  for (let page = 0; next && page < maxPages; page += 1) {
    const response: Response = await send(next, init);
    if (!response.ok) throw new ApiError("upstream", `GitHub answered ${response.status}.`);
    const body = await jsonOf(response);
    found.push(body);
    next = stop?.(body) ? null : nextPage(response);
  }
  return found;
}

/**
 * Exchanges the OAuth `code` of a GitHub App installation redirect for a user token and returns the login of the
 * account that owns `installationId` when that user can see it, so a browser cannot claim someone else's installation.
 */
export async function installationAccount(
  config: GitHubAppConfig,
  send: Send,
  code: string,
  installationId: number,
): Promise<string | null> {
  const exchange = await send("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "toodo.dev" },
    body: new URLSearchParams({
      client_id: config.GITHUB_CLIENT_ID ?? "",
      client_secret: config.GITHUB_CLIENT_SECRET ?? "",
      code,
    }),
  });
  if (!exchange.ok) throw new ApiError("upstream", `GitHub answered ${exchange.status}.`);
  const token = await objectOf(exchange);
  if (token["error"] === "bad_verification_code") return null;
  if (typeof token["access_token"] !== "string" || !token["access_token"]) {
    throw new ApiError("upstream", "GitHub did not return a user token.");
  }
  const listed = await pages(send, `${apiOrigin}/user/installations?per_page=100`, {
    method: "GET",
    headers: { ...apiHeaders, Authorization: `Bearer ${token["access_token"]}` },
  });
  for (const page of listed) {
    const installations = isObject(page) && Array.isArray(page["installations"]) ? page["installations"] : [];
    for (const installation of installations) {
      if (isObject(installation) && installation["id"] === installationId) {
        const account = installation["account"];
        const login = isObject(account) ? account["login"] : undefined;
        return typeof login === "string" && login ? login : null;
      }
    }
  }
  return null;
}

/** What GitHub reports about an installation; the account adds when it bound it. */
export type InstallationDetails = Omit<GitHubInstallation, "installationId" | "connectedAt">;

/** Where the installation's settings are on GitHub: an organization's own settings, or the user's. */
export function manageUrl(installationId: number, organization: string | null): string {
  return organization === null
    ? `https://github.com/settings/installations/${installationId}`
    : `https://github.com/organizations/${encodeURIComponent(organization)}/settings/installations/${installationId}`;
}

/**
 * Asks GitHub, as the App, about one installation: the account it is installed on, whether it reaches all or selected
 * repositories, and the first page of those repositories (read with an installation token) with their total. Null when
 * GitHub no longer knows the installation, because it was uninstalled. `now` is in Unix seconds.
 */
export async function installationDetails(config: GitHubAppConfig, send: Send, installationId: number, now: number):
  Promise<InstallationDetails | null> {
  const headers = { ...apiHeaders, Authorization: `Bearer ${await appJwt(config, now)}` };
  const found = await send(`${apiOrigin}/app/installations/${installationId}`, { method: "GET", headers });
  if (found.status === 404) return null;
  if (!found.ok) throw new ApiError("upstream", `GitHub answered ${found.status}.`);
  const installation = await objectOf(found);
  const account = installation["account"];
  const login = isObject(account) ? account["login"] : undefined;
  if (typeof login !== "string" || !login) throw new ApiError("upstream", "GitHub did not name the installation's account.");
  const selection = installation["repository_selection"];

  // Listing the installation's repositories needs no more than metadata, so the token gets nothing else.
  const issued = await send(`${apiOrigin}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ permissions: { metadata: "read" } }),
  });
  if (!issued.ok) throw new ApiError("upstream", `GitHub answered ${issued.status}.`);
  const token = (await objectOf(issued))["token"];
  if (typeof token !== "string" || !token) throw new ApiError("upstream", "GitHub did not return an installation token.");
  const [listed] = await pages(send, `${apiOrigin}/installation/repositories?per_page=100`, {
    method: "GET",
    headers: { ...apiHeaders, Authorization: `Bearer ${token}` },
  }, () => true);
  const repositories = isObject(listed) && Array.isArray(listed["repositories"]) ? listed["repositories"] : [];
  const total = isObject(listed) ? listed["total_count"] : undefined;
  const names = repositories.flatMap((repository) => {
    const name = isObject(repository) ? repository["full_name"] : undefined;
    return typeof name === "string" ? [name] : [];
  });
  return {
    account: login,
    repositorySelection: selection === "all" || selection === "selected" ? selection : null,
    repositories: names,
    repositoryCount: typeof total === "number" ? total : names.length,
    manageUrl: manageUrl(installationId, isObject(account) && account["type"] === "Organization" ? login : null),
  };
}

/** A permission an installation token is minted with, as GitHub names them (`pull_requests`, `contents`, ...). */
export type Permissions = Readonly<Record<string, "read" | "write">>;

/**
 * The installation of the App that reaches one repository (`owner`, `name`), asked as the App; null when the App is
 * not installed there. `now` is in Unix seconds.
 */
export async function repoInstallation(config: GitHubAppConfig, send: Send, owner: string, name: string, now: number):
  Promise<number | null> {
  const headers = { ...apiHeaders, Authorization: `Bearer ${await appJwt(config, now)}` };
  const found = await send(`${apiOrigin}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
    { method: "GET", headers, redirect: "manual" });
  if (found.status === 404) return null;
  if (!found.ok) throw new ApiError("upstream", `GitHub answered ${found.status}.`);
  const id = (await objectOf(found))["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new ApiError("upstream", "GitHub did not name the repository's installation.");
  }
  return id;
}

/** A minted installation token and when it expires, in Unix milliseconds as GitHub reported it. */
export type ScopedToken = { readonly token: string; readonly expiresAt: number };

const levels = { read: 1, write: 2 } as const;

/** Whether GitHub granted no permission beyond `wanted`: no other permission, and none at a higher level. */
function within(granted: unknown, wanted: Permissions): boolean {
  if (!isObject(granted)) return false;
  return Object.entries(granted).every(([permission, level]) => {
    const allowed = wanted[permission];
    return allowed !== undefined && (level === "read" || level === "write") && levels[level] <= levels[allowed];
  });
}

/**
 * Mints an installation token for one repository (`name`, without its owner) with exactly `permissions`. GitHub's
 * reply is checked before the token is handed on: a token, an expiry in the future, permissions no broader than asked,
 * and, when it lists them, that one repository only. `not-installed` when GitHub no longer knows the installation,
 * `permissions` when it refuses the permissions or the repository (the installation was not granted them). `now` is
 * in Unix seconds.
 */
export async function scopedToken(config: GitHubAppConfig, send: Send, installationId: number, name: string,
  permissions: Permissions, now: number): Promise<ScopedToken | "not-installed" | "permissions"> {
  const issued = await send(`${apiOrigin}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: { ...apiHeaders, Authorization: `Bearer ${await appJwt(config, now)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ repositories: [name], permissions }),
    redirect: "manual",
  });
  if (issued.status === 404) return "not-installed";
  if (issued.status === 422) return "permissions";
  if (!issued.ok) throw new ApiError("upstream", `GitHub answered ${issued.status}.`);
  const reply = await objectOf(issued);
  const token = reply["token"];
  if (typeof token !== "string" || !token) throw new ApiError("upstream", "GitHub did not return an installation token.");
  const expires = reply["expires_at"];
  const expiresAt = typeof expires === "string" ? Date.parse(expires) : Number.NaN;
  if (Number.isNaN(expiresAt) || expiresAt <= now * 1000) {
    throw new ApiError("upstream", "GitHub returned an installation token without a future expiry.");
  }
  if (!within(reply["permissions"], permissions)) {
    throw new ApiError("upstream", "GitHub returned an installation token with permissions beyond those requested.");
  }
  const repositories = reply["repositories"];
  if (repositories !== undefined && !(Array.isArray(repositories) && repositories.length === 1
    && isObject(repositories[0]) && typeof repositories[0]["name"] === "string"
    && repositories[0]["name"].toLowerCase() === name.toLowerCase())) {
    throw new ApiError("upstream", "GitHub returned an installation token for other repositories.");
  }
  return { token, expiresAt };
}

type Delivery = { readonly id: number; readonly guid: string; readonly at: number; readonly status: number };

function delivery(value: unknown): Delivery | null {
  if (!isObject(value)) return null;
  const { id, guid, delivered_at: deliveredAt, status_code: status } = value;
  const at = typeof deliveredAt === "string" ? Date.parse(deliveredAt) : Number.NaN;
  if (typeof id !== "number" || typeof guid !== "string" || typeof status !== "number" || Number.isNaN(at)) return null;
  return { id, guid, at, status };
}

/**
 * Asks GitHub to redeliver the App's recent webhooks that never got a 2xx answer, once each: a delivery GitHub has
 * attempted three times is left alone. Returns how many redeliveries it requested.
 */
export async function redeliverFailed(config: GitHubAppConfig, send: Send, now: number): Promise<number> {
  if (!config.GITHUB_APP_ID || !config.GITHUB_APP_PRIVATE_KEY) return 0;
  const headers = { ...apiHeaders, Authorization: `Bearer ${await appJwt(config, Math.floor(now / 1000))}` };
  const oldest = now - redeliveryWindowMs;
  const listed = await pages(send, `${apiOrigin}/app/hook/deliveries?per_page=100`, { method: "GET", headers }, (page) =>
    Array.isArray(page) && page.some((item) => (delivery(item)?.at ?? Number.POSITIVE_INFINITY) < oldest));
  const attempts = new Map<string, Delivery[]>();
  for (const page of listed) {
    for (const item of Array.isArray(page) ? page : []) {
      const found = delivery(item);
      if (!found || found.at < oldest) continue;
      attempts.set(found.guid, [...(attempts.get(found.guid) ?? []), found]);
    }
  }
  let requested = 0;
  for (const group of attempts.values()) {
    if (requested >= maxRedeliveries) break;
    if (group.length >= maxAttempts || group.some((attempt) => attempt.status >= 200 && attempt.status < 300)) continue;
    const newest = group.reduce((best, attempt) => (attempt.at > best.at || (attempt.at === best.at && attempt.id > best.id) ? attempt : best));
    const response = await send(`${apiOrigin}/app/hook/deliveries/${newest.id}/attempts`, { method: "POST", headers });
    if (!response.ok) throw new ApiError("upstream", `GitHub answered ${response.status}.`);
    requested += 1;
  }
  return requested;
}
