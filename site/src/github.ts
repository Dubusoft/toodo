import type { AccountGitHubReply, GitHubAckRequest, GitHubEvent, GitHubEventsReply, GitHubInstallation } from "../../src/lib/remote-access.ts";
import { installationDetails, manageUrl } from "./github-app.ts";
import type { GitHubAppConfig, InstallationDetails, Send } from "./github-app.ts";
import { checkMachine, machineHandle } from "./handles.ts";
import { ApiError, bearer, body, isObject, json, ok } from "./http.ts";
import type { Input, Store } from "./store.ts";

export type GitHubWebhookConfig = { readonly GITHUB_WEBHOOK_SECRET?: string };

/** The largest webhook body read: GitHub allows up to 25 MB, but the summaries kept here never need that much. */
const webhookLimit = 4 * 1024 * 1024;
/** GitHub redelivers a webhook only up to 3 days back, so a queued event is not kept longer. */
const retention = 3 * 24 * 60 * 60;
const pageLimit = 100;

const eventPattern = /^[a-z_]{1,40}$/;
const deliveryPattern = /^[A-Za-z0-9-]{1,64}$/;
const repoPattern = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const wordPattern = /^[a-z_]{1,40}$/;
const actorPattern = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;

/**
 * The raw body of a webhook, which its signature covers byte for byte. A declared length over the limit is refused
 * before anything is read, and the chunks are kept only until the limit is passed.
 */
async function rawBody(request: Request): Promise<Uint8Array> {
  if (Number(request.headers.get("Content-Length")) > webhookLimit || !request.body) {
    throw new ApiError("bad_request", "Missing or oversized body.");
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > webhookLimit) {
        await reader.cancel();
        throw new ApiError("bad_request", "The body is too large.");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Checks `X-Hub-Signature-256` against the HMAC-SHA256 of the raw body; `crypto.subtle.verify` compares in constant
 * time.
 */
async function signed(secret: string, header: string | null, bytes: Uint8Array): Promise<boolean> {
  const hex = /^sha256=([0-9a-f]{64})$/.exec(header ?? "")?.[1];
  if (hex === undefined) return false;
  const signature = new Uint8Array(hex.match(/../g)?.map(pair => parseInt(pair, 16)) ?? []);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" },
    false, ["verify"]);
  return await crypto.subtle.verify("HMAC", key, signature, bytes);
}

/** The value at a path of object keys and array indexes, or undefined where the payload has no such shape. */
function at(value: unknown, ...path: readonly (string | number)[]): unknown {
  let current = value;
  for (const step of path) {
    if (typeof step === "number") current = Array.isArray(current) ? current[step] : undefined;
    else current = isObject(current) ? current[step] : undefined;
  }
  return current;
}

function matching(value: unknown, pattern: RegExp): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function branch(value: unknown): string | null {
  return typeof value === "string" && value.length >= 1 && value.length <= 255 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value : null;
}

type Summary = {
  number: number | null; headSha: string | null; ref: string | null; state: string | null; merged: number | null;
};

/**
 * The fields of an event's summary that depend on its kind. Only these few typed and bounded values are read: titles,
 * bodies, comments, commit messages, labels, and every other piece of repository content are never kept.
 */
function summarize(event: string, payload: Record<string, unknown>): Summary {
  const summary: Summary = { number: null, headSha: null, ref: null, state: null, merged: null };
  const run = (name: string) => {
    summary.headSha = matching(at(payload, name, "head_sha"), shaPattern);
    summary.number = positive(at(payload, name, "pull_requests", 0, "number"));
    summary.state = matching(at(payload, name, "conclusion"), wordPattern) ?? matching(at(payload, name, "status"), wordPattern);
  };
  switch (event) {
    case "pull_request":
    case "pull_request_review":
    case "pull_request_review_comment": {
      summary.number = positive(at(payload, "pull_request", "number"));
      summary.headSha = matching(at(payload, "pull_request", "head", "sha"), shaPattern);
      summary.ref = branch(at(payload, "pull_request", "head", "ref"));
      if (event === "pull_request") {
        const merged = at(payload, "pull_request", "merged");
        summary.merged = typeof merged === "boolean" ? Number(merged) : null;
        summary.state = matching(at(payload, "pull_request", "state"), wordPattern);
      } else if (event === "pull_request_review") {
        summary.state = matching(at(payload, "review", "state"), wordPattern);
      }
      break;
    }
    case "issues":
    case "issue_comment":
      summary.number = positive(at(payload, "issue", "number"));
      summary.state = matching(at(payload, "issue", "state"), wordPattern);
      break;
    case "check_run":
      run("check_run");
      summary.ref = branch(at(payload, "check_run", "check_suite", "head_branch"));
      break;
    case "check_suite":
    case "workflow_run":
      run(event);
      summary.ref = branch(at(payload, event, "head_branch"));
      break;
    case "status":
      summary.headSha = matching(at(payload, "sha"), shaPattern);
      summary.state = matching(at(payload, "state"), wordPattern);
      break;
    case "push": {
      summary.headSha = matching(at(payload, "after"), shaPattern);
      const ref = at(payload, "ref");
      summary.ref = branch(typeof ref === "string" ? ref.replace(/^refs\/heads\//, "") : null);
      break;
    }
  }
  return summary;
}

/**
 * `POST /api/v1/github/webhook`: a GitHub App webhook. A signed delivery for an installation an account bound is queued
 * once per `X-GitHub-Delivery` as a summary for that account's server; deliveries without an installation (`ping`) or
 * for an unknown one are answered and dropped. An `installation` event that deletes the App drops its binding.
 */
export async function receiveWebhook(store: Store, request: Request, config: GitHubWebhookConfig): Promise<Response> {
  const secret = config.GITHUB_WEBHOOK_SECRET;
  if (!secret) throw new ApiError("not_found", "GitHub is not configured.");
  const bytes = await rawBody(request);
  if (!await signed(secret, request.headers.get("X-Hub-Signature-256"), bytes)) {
    throw new ApiError("unauthorized", "A valid webhook signature is required.");
  }
  const event = matching(request.headers.get("X-GitHub-Event"), eventPattern);
  if (event === null) throw new ApiError("bad_request", "Invalid X-GitHub-Event.");
  const delivery = matching(request.headers.get("X-GitHub-Delivery"), deliveryPattern);
  if (delivery === null) throw new ApiError("bad_request", "Invalid X-GitHub-Delivery.");
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
  }
  if (!isObject(payload)) throw new ApiError("bad_request", "Send a valid JSON object.");

  const installation = positive(at(payload, "installation", "id"));
  if (installation === null) return json(ok);
  const action = matching(payload["action"], wordPattern);
  if (event === "installation" && action === "deleted") {
    await store.sql("DELETE FROM github_installations WHERE installation_id = ?", installation).run();
    return json(ok);
  }
  const bound = await store.sql("SELECT user_id FROM github_installations WHERE installation_id = ?", installation)
    .first<{ readonly user_id: number }>();
  if (!bound) return json(ok);

  const summary = summarize(event, payload);
  const values: readonly Input[] = [delivery, bound.user_id, installation, event, action,
    matching(at(payload, "repository", "full_name"), repoPattern), summary.number, summary.headSha, summary.ref,
    summary.state, summary.merged, matching(at(payload, "sender", "login"), actorPattern), store.now()];
  await store.sql(`INSERT INTO github_events (delivery_id, user_id, installation_id, event, action, repo, number, head_sha,
    ref, state, merged, actor, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (delivery_id) DO NOTHING`, ...values).run();
  return json(ok);
}

/**
 * The account whose server sent the request: only the primary machine of an active handle, which runs the account's
 * Toodo, reads its GitHub events and gets its GitHub tokens, whether remote access is on or not. A runner is refused.
 */
export async function accountServer(store: Store, request: Request): Promise<number> {
  const { row, digest } = await machineHandle(store, bearer(request));
  if (row.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
  if (row.user_id === null) throw new ApiError("unauthorized", "This machine's handle has no account.");
  const machine = await checkMachine(store, row.handle, digest);
  if (!machine.primary) throw new ApiError("forbidden", "Only the account's server uses its GitHub access.");
  return row.user_id;
}

function cursorValue(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ApiError("bad_request", `Invalid ${name}.`);
  }
  return value;
}

type EventRow = {
  readonly id: number; readonly delivery_id: string; readonly installation_id: number; readonly event: string;
  readonly action: string | null; readonly repo: string | null; readonly number: number | null;
  readonly head_sha: string | null; readonly ref: string | null; readonly state: string | null;
  readonly merged: number | null; readonly actor: string | null; readonly received_at: number;
};

/**
 * `GET /api/v1/github/events?after=<cursor>&limit=<n>`: the account's queued events after the cursor, oldest first,
 * and the cursor to read the next page from (the last id returned, or `after` when there is none).
 */
export async function pullEvents(store: Store, request: Request): Promise<Response> {
  const userId = await accountServer(store, request);
  const query = new URL(request.url).searchParams;
  const after = query.get("after") ?? "0";
  const limit = query.get("limit") ?? String(pageLimit);
  if (!/^\d{1,15}$/.test(after)) throw new ApiError("bad_request", "Invalid after.");
  if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > pageLimit) {
    throw new ApiError("bad_request", "Invalid limit.");
  }
  const rows = await store.sql(`SELECT id, delivery_id, installation_id, event, action, repo, number, head_sha, ref, state,
    merged, actor, received_at FROM github_events WHERE user_id = ? AND id > ? ORDER BY id LIMIT ?`,
  userId, Number(after), Number(limit)).all<EventRow>();
  const events = rows.results.map((row): GitHubEvent => ({
    id: row.id, deliveryId: row.delivery_id, event: row.event, action: row.action, repo: row.repo, number: row.number,
    headSha: row.head_sha, ref: row.ref, state: row.state, merged: row.merged === null ? null : row.merged === 1,
    actor: row.actor, installationId: row.installation_id, receivedAt: row.received_at,
  }));
  const reply: GitHubEventsReply = { events, cursor: events.at(-1)?.id ?? Number(after) };
  return json(reply);
}

/** `POST /api/v1/github/events/ack` `{ cursor }`: the server handled every event up to the cursor; they are dropped. */
export async function ackEvents(store: Store, request: Request): Promise<Response> {
  const userId = await accountServer(store, request);
  const ack: GitHubAckRequest = { cursor: cursorValue((await body(request))["cursor"], "cursor") };
  await store.sql("DELETE FROM github_events WHERE user_id = ? AND id <= ?", userId, ack.cursor).run();
  return json(ok);
}

/**
 * Binds an installation to the account that proved it can see it, and returns whether it is that account's now. An
 * installation another account bound stays with that account: its server mints tokens for the installation's
 * repositories, so a second user who can see the installation on GitHub must not take it over silently. That account
 * disconnects it first.
 */
export async function bindInstallation(store: Store, userId: number, installationId: number, accountLogin: string):
  Promise<boolean> {
  const bound = await store.sql(`INSERT INTO github_installations (installation_id, user_id, account_login, created_at)
    VALUES (?, ?, ?, ?) ON CONFLICT (installation_id) DO UPDATE SET account_login = excluded.account_login,
    created_at = excluded.created_at WHERE github_installations.user_id = excluded.user_id RETURNING installation_id`,
  installationId, userId, accountLogin, store.now()).first();
  return bound !== null;
}

type InstallationRow = { readonly installation_id: number; readonly account_login: string; readonly created_at: number };

/**
 * `GET /api/v1/account/github`: where the browser installs the App, and the installations the account bound, oldest
 * first, as GitHub reports them now. An installation GitHub no longer knows was uninstalled there, so its binding is
 * dropped. When GitHub cannot be asked, or the App's credentials are unset, an installation is still listed with what
 * toodo.dev keeps of it. `now` is in Unix seconds.
 */
export async function accountGitHub(store: Store, userId: number, config: GitHubAppConfig, send: Send, now: number):
  Promise<AccountGitHubReply> {
  const slug = config.GITHUB_APP_SLUG;
  const installUrl = slug && config.GITHUB_CLIENT_ID && config.GITHUB_CLIENT_SECRET
    ? `https://github.com/apps/${encodeURIComponent(slug)}/installations/new` : null;
  const rows = await store.sql(`SELECT installation_id, account_login, created_at FROM github_installations
    WHERE user_id = ? ORDER BY created_at, installation_id`, userId).all<InstallationRow>();
  const installations: GitHubInstallation[] = [];
  for (const row of rows.results) {
    let details: InstallationDetails | null | undefined;
    try {
      details = await installationDetails(config, send, row.installation_id, now);
    } catch (error) { // no-excuse-ok: catch (GitHub failing still lists the binding toodo.dev keeps)
      if (!(error instanceof ApiError && error.code === "upstream")) throw error;
    }
    if (details === null) {
      await store.sql("DELETE FROM github_installations WHERE installation_id = ? AND user_id = ?", row.installation_id,
        userId).run();
      continue;
    }
    installations.push({
      installationId: row.installation_id,
      ...details ?? { account: row.account_login, repositorySelection: null, repositories: null, repositoryCount: null,
        manageUrl: manageUrl(row.installation_id, null) },
      connectedAt: row.created_at,
    });
  }
  return { installUrl, installations };
}

/**
 * `GET /api/v1/github/installations`: the account's installations as `GET /api/v1/account/github` lists them, for the
 * account's server, which has no browser session. It asks the same question of GitHub, so the Toodo app shows the
 * installations without sending the owner to toodo.dev.
 */
export async function serverGitHub(store: Store, request: Request, config: GitHubAppConfig, send: Send, now: number):
  Promise<Response> {
  const userId = await accountServer(store, request);
  return json(await accountGitHub(store, userId, config, send, now));
}

/**
 * `DELETE /api/v1/account/github/installations/<id>`: unbinds an installation from the account and drops its queued
 * events. The App stays installed on GitHub; its webhooks are dropped until an account binds it again.
 */
export async function unbindInstallation(store: Store, userId: number, installationId: number): Promise<void> {
  const bound = await store.sql("SELECT 1 AS found FROM github_installations WHERE installation_id = ? AND user_id = ?",
    installationId, userId).first();
  if (!bound) throw new ApiError("not_found", "GitHub installation not found.");
  await store.db.batch([
    store.sql("DELETE FROM github_installations WHERE installation_id = ? AND user_id = ?", installationId, userId),
    store.sql("DELETE FROM github_events WHERE installation_id = ? AND user_id = ?", installationId, userId),
  ]);
}

/** Drops queued events older than GitHub's redelivery window, which the server can no longer miss and recover. */
export async function expireGitHubEvents(store: Store): Promise<void> {
  await store.sql("DELETE FROM github_events WHERE received_at < ?", store.now() - retention).run();
}
