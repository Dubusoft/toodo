import { GITHUB_TOKEN_PURPOSES } from "../../src/lib/remote-access.ts";
import type { GitHubTokenError, GitHubTokenPurpose, GitHubTokenReply, ServiceError } from "../../src/lib/remote-access.ts";
import { repoInstallation, scopedToken } from "./github-app.ts";
import type { GitHubAppConfig, Permissions, Send } from "./github-app.ts";
import { accountServer } from "./github.ts";
import { ApiError, body, json } from "./http.ts";
import type { Store } from "./store.ts";

/**
 * The permissions each purpose mints, and nothing more: a caller names a purpose, never permissions. Metadata read is
 * part of every installation token GitHub issues.
 */
export const PERMISSION_PROFILES = {
  observe: {
    metadata: "read", pull_requests: "read", issues: "read", checks: "read", statuses: "read", actions: "read",
  },
  "pr-create": { metadata: "read", contents: "read", pull_requests: "write" },
  merge: { metadata: "read", contents: "write", pull_requests: "write" },
  "issue-close": { metadata: "read", issues: "write" },
  push: { metadata: "read", contents: "write", workflows: "write" },
} as const satisfies Record<GitHubTokenPurpose, Permissions>;

/**
 * The push profile without workflows, for installations that have not accepted that permission yet: GitHub mints a
 * token with exactly the permissions asked, so asking for one the installation lacks is refused, and such an
 * installation keeps pushing branches that change no workflow file.
 */
const PUSH_WITHOUT_WORKFLOWS = { metadata: "read", contents: "write" } as const satisfies Permissions;

/** How many tokens an account's server may mint for one repository per window, so a loop cannot run up GitHub. */
const mintLimit = 120;
const mintWindow = 600;

const ownerPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const namePattern = /^[A-Za-z0-9._-]{1,100}$/;

const statusByError = {
  invalid: 400, "sign-in": 401, "not-primary": 403, suspended: 403, "not-installed": 404, permissions: 403,
  throttled: 429, upstream: 502,
} satisfies Record<GitHubTokenError, number>;

/** The token endpoint's own failures, which carry its fixed codes rather than the service's. */
class TokenFailure extends Error {
  constructor(readonly code: GitHubTokenError, message: string) {
    super(message);
  }
}

const errorByService = {
  bad_request: "invalid", unauthorized: "sign-in", forbidden: "not-primary", suspended: "suspended",
  not_found: "sign-in", conflict: "upstream", rate_limited: "throttled", upstream: "upstream",
} satisfies Record<ServiceError["error"], GitHubTokenError>;

function failure(code: GitHubTokenError, message: string): Response {
  return json({ error: code, message }, statusByError[code]);
}

/** The request body: exactly `{ repo: "owner/name", purpose }`, with no other field. */
async function tokenRequest(request: Request): Promise<{ owner: string; name: string; purpose: GitHubTokenPurpose }> {
  const input = await body(request);
  if (Object.keys(input).some(key => key !== "repo" && key !== "purpose")) {
    throw new TokenFailure("invalid", "Send only repo and purpose.");
  }
  const { repo, purpose } = input;
  const [owner = "", name = "", ...rest] = typeof repo === "string" ? repo.split("/") : [];
  if (rest.length > 0 || !ownerPattern.test(owner) || !namePattern.test(name) || name === "." || name === "..") {
    throw new TokenFailure("invalid", "repo must be owner/name.");
  }
  const known = GITHUB_TOKEN_PURPOSES.find(candidate => candidate === purpose);
  if (known === undefined) throw new TokenFailure("invalid", `purpose must be one of ${GITHUB_TOKEN_PURPOSES.join(", ")}.`);
  return { owner, name, purpose: known };
}

/**
 * `POST /api/v1/github/installation-token` `{ repo, purpose }`: a short-lived installation token of the GitHub App for
 * that one repository, with the purpose's permission profile, for the account's server (the primary machine's bearer,
 * as the event feed takes it). The repository's installation must be one the account bound; otherwise, or when GitHub
 * knows no installation there, the answer is `not-installed`. Every answer is `no-store`, and a failure carries only a
 * fixed code from `GITHUB_TOKEN_ERRORS` and a sentence, never what GitHub answered. `now` is in Unix seconds.
 */
export async function issueInstallationToken(store: Store, request: Request, config: GitHubAppConfig, send: Send,
  now: number): Promise<Response> {
  try {
    const userId = await accountServer(store, request);
    const { owner, name, purpose } = await tokenRequest(request);
    const repo = `${owner}/${name}`;
    const slug = config.GITHUB_APP_SLUG;
    if (!slug || !config.GITHUB_APP_ID || !config.GITHUB_APP_PRIVATE_KEY) {
      throw new TokenFailure("upstream", "The GitHub App is not configured.");
    }
    const bound = await store.sql("SELECT installation_id FROM github_installations WHERE user_id = ?", userId)
      .all<{ readonly installation_id: number }>();
    const notInstalled = new TokenFailure("not-installed", "The Toodo GitHub App is not installed for this repository on your account.");
    if (bound.results.length === 0) throw notInstalled;
    await store.limit(`github-token:${userId}:${repo.toLowerCase()}`, mintLimit, mintWindow);

    const installationId = await repoInstallation(config, send, owner, name, now);
    if (installationId === null || !bound.results.some(row => row.installation_id === installationId)) throw notInstalled;
    let minted = await scopedToken(config, send, installationId, name, PERMISSION_PROFILES[purpose], now);
    if (minted === "permissions" && purpose === "push") {
      minted = await scopedToken(config, send, installationId, name, PUSH_WITHOUT_WORKFLOWS, now);
    }
    if (minted === "not-installed") throw notInstalled;
    if (minted === "permissions") {
      throw new TokenFailure("permissions", "The GitHub App installation has not granted the permissions this needs.");
    }
    const reply: GitHubTokenReply = {
      token: minted.token, expiresAt: minted.expiresAt, installationId, repo, purpose, botLogin: `${slug}[bot]`,
    };
    return json(reply);
  } catch (error) { // no-excuse-ok: catch (every known failure answers with the endpoint's fixed codes)
    if (error instanceof TokenFailure) return failure(error.code, error.message);
    if (error instanceof ApiError) return failure(errorByService[error.code], error.message);
    throw error;
  }
}
