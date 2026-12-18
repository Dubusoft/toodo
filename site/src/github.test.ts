import { expect, test } from "bun:test";
import type { ConnectPollReply, ConnectRequest, GitHubEventsReply } from "../../src/lib/remote-access.ts";
import { bindInstallation, expireGitHubEvents } from "./github.ts";
import { fixture, origin } from "./test-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const secret = "test-webhook-secret";
const installationId = 4242;
const sha = "0123456789abcdef0123456789abcdef01234567";

async function device(f: Fixture, start: Record<string, string> = {}): Promise<ConnectRequest> {
  const response = await f.post("/connect", { machine: "Workshop", ...start });
  expect(response.status).toBe(200);
  return response.json<ConnectRequest>();
}

async function authorize(f: Fixture, cookie: Record<string, string>, start: Record<string, string> = {}) {
  const connect = await device(f, start);
  expect((await f.post("/connect/approve", { userCode: connect.userCode }, cookie)).status).toBe(200);
  const issued = await f.post("/connect/token", { deviceCode: connect.deviceCode });
  const result = await issued.json<ConnectPollReply>();
  if (result.status !== "approved") throw new Error(`Expected approval, got ${result.status}`);
  return { Authorization: `Bearer ${result.machineToken}` };
}

/** An account with its server linked and a GitHub installation bound to it. */
async function server(f: Fixture) {
  const cookie = await f.signUp("workshop");
  const auth = await authorize(f, cookie);
  const { user_id: userId } = f.db.query("SELECT user_id FROM handles").get() as { readonly user_id: number };
  await bindInstallation(f.store, userId, installationId, "workshop");
  return { cookie, auth, userId };
}

async function signature(body: string, key = secret): Promise<string> {
  const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(body)));
  return `sha256=${Buffer.from(digest).toString("hex")}`;
}

/** Posts a webhook as GitHub does: no Origin, the raw JSON body, and its signature unless `sign` overrides it. */
async function deliver(f: Fixture, event: string, payload: object, options: {
  readonly delivery?: string; readonly sign?: string | null; readonly sent?: string;
} = {}) {
  const body = JSON.stringify(payload);
  const sign = options.sign === undefined ? await signature(body) : options.sign;
  const headers: Record<string, string> = {
    "Content-Type": "application/json", "X-GitHub-Event": event,
    "X-GitHub-Delivery": options.delivery ?? crypto.randomUUID(), ...(sign !== null && { "X-Hub-Signature-256": sign }),
  };
  return await f.fetch(new Request(`${origin}/api/v1/github/webhook`, { method: "POST", headers, body: options.sent ?? body }));
}

const pullRequest = (number: number, extra: Record<string, unknown> = {}) => ({
  action: "opened", installation: { id: installationId }, repository: { full_name: "dubusoft/toodo" },
  sender: { login: "octocat" },
  pull_request: { number, state: "open", merged: false, head: { sha, ref: "feature/github" }, ...extra },
});

const rows = (f: Fixture) => f.db.query("SELECT * FROM github_events ORDER BY id").all() as Record<string, unknown>[];

async function pull(f: Fixture, auth: Record<string, string>, after?: number) {
  return await f.request(`/github/events${after === undefined ? "" : `?after=${after}`}`, { headers: auth });
}

test("a signed pull_request webhook for a bound installation is queued as a summary", async () => {
  using f = fixture();
  const { userId } = await server(f);
  const response = await deliver(f, "pull_request", pullRequest(7), { delivery: "delivery-1" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(rows(f)).toEqual([{
    id: 1, delivery_id: "delivery-1", user_id: userId, installation_id: installationId, event: "pull_request",
    action: "opened", repo: "dubusoft/toodo", number: 7, head_sha: sha, ref: "feature/github", state: "open", merged: 0,
    actor: "octocat", received_at: f.now(),
  }]);
});

test("a wrong, missing, or tampered signature is refused and stores nothing", async () => {
  using f = fixture();
  await server(f);
  const payload = pullRequest(7);
  expect((await deliver(f, "pull_request", payload, { sign: await signature(JSON.stringify(payload), "wrong") })).status)
    .toBe(401);
  expect((await deliver(f, "pull_request", payload, { sign: null })).status).toBe(401);
  expect((await deliver(f, "pull_request", payload, { sent: JSON.stringify(pullRequest(8)) })).status).toBe(401);
  expect(rows(f)).toEqual([]);
});

test("the same delivery twice is queued once", async () => {
  using f = fixture();
  await server(f);
  expect((await deliver(f, "pull_request", pullRequest(7), { delivery: "again" })).status).toBe(200);
  expect((await deliver(f, "pull_request", pullRequest(7), { delivery: "again" })).status).toBe(200);
  expect(rows(f)).toHaveLength(1);
});

test("a webhook for an unknown installation is answered and dropped", async () => {
  using f = fixture();
  await server(f);
  const response = await deliver(f, "pull_request", { ...pullRequest(7), installation: { id: 999 } });
  expect(response.status).toBe(200);
  expect(rows(f)).toEqual([]);
});

test("no repository content is stored: titles, bodies, and comments are dropped", async () => {
  using f = fixture();
  await server(f);
  const marker = "SECRET-MARKER-5f1c";
  const payload = { ...pullRequest(7, { title: `Title ${marker}`, body: `Body ${marker}` }),
    comment: { body: `Comment ${marker}` } };
  expect((await deliver(f, "pull_request", payload)).status).toBe(200);
  expect((await deliver(f, "pull_request_review_comment", payload)).status).toBe(200);
  const stored = rows(f);
  expect(stored).toHaveLength(2);
  for (const row of stored) {
    for (const value of Object.values(row)) expect(String(value)).not.toContain(marker);
  }
});

test("the server pulls events after its cursor and acks them, while remote access is off", async () => {
  using f = fixture();
  const { auth } = await server(f);
  expect(f.db.query("SELECT enabled FROM handles").get()).toEqual({ enabled: 0 });
  await deliver(f, "pull_request", pullRequest(1));
  await deliver(f, "pull_request", pullRequest(2));
  const first = await (await pull(f, auth, 0)).json<GitHubEventsReply>();
  expect(first.events.map(event => event.number)).toEqual([1, 2]);
  expect(first.events[0]).toMatchObject({ event: "pull_request", repo: "dubusoft/toodo", headSha: sha, merged: false,
    installationId });
  expect(first.cursor).toBe(first.events[1]?.id ?? -1);

  await deliver(f, "pull_request", pullRequest(3));
  const next = await (await pull(f, auth, first.cursor)).json<GitHubEventsReply>();
  expect(next.events.map(event => event.number)).toEqual([3]);

  const ack = await f.request("/github/events/ack", { method: "POST", input: { cursor: first.cursor }, headers: auth });
  expect(ack.status).toBe(200);
  const left = await (await pull(f, auth)).json<GitHubEventsReply>();
  expect(left.events.map(event => event.number)).toEqual([3]);
  expect((await (await pull(f, auth, next.cursor)).json<GitHubEventsReply>())).toEqual({ events: [], cursor: next.cursor });
});

test("a runner may not pull, and a bad token is refused", async () => {
  using f = fixture();
  const { cookie } = await server(f);
  const runner = await authorize(f, cookie, { machine: "Builder", role: "runner" });
  expect((await pull(f, runner)).status).toBe(403);
  expect((await f.request("/github/events/ack", { method: "POST", input: { cursor: 0 }, headers: runner })).status)
    .toBe(403);
  expect((await pull(f, { Authorization: `Bearer ${"0".repeat(64)}` })).status).toBe(401);
  expect((await pull(f, { Authorization: "Bearer nope" })).status).toBe(401);
});

test("expiry drops events older than three days", async () => {
  using f = fixture();
  await server(f);
  await deliver(f, "pull_request", pullRequest(1));
  f.advance(2 * 24 * 60 * 60);
  await deliver(f, "pull_request", pullRequest(2));
  f.advance(24 * 60 * 60 + 1);
  await expireGitHubEvents(f.store);
  expect(rows(f).map(row => row["number"])).toEqual([2]);
});

/** Registers GitHub's answers: the user token exchange and the installations that user can see. */
function visible(f: Fixture, ids: readonly number[]) {
  f.github.set("https://github.com/login/oauth/access_token", () => Response.json({ access_token: "ghu_test" }));
  f.github.set("https://api.github.com/user/installations?per_page=100", init =>
    new Headers(init.headers).get("Authorization") === "Bearer ghu_test"
      ? Response.json({ installations: ids.map(id => ({ id, account: { login: "workshop-org" } })) })
      : new Response(null, { status: 401 }));
}

const setup = (f: Fixture, query: string, headers: Record<string, string> = {}) =>
  f.request(`/github/setup?${query}`, { headers });

const installations = (f: Fixture) => f.db.query("SELECT * FROM github_installations").all() as Record<string, unknown>[];

test("setup binds a visible installation to the signed-in account, so its webhooks are stored for it", async () => {
  using f = fixture();
  visible(f, [installationId]);
  const cookie = await f.signUp("workshop");
  const response = await setup(f, `code=abc&installation_id=${installationId}&setup_action=install`, cookie);
  expect(response.status).toBe(303);
  expect(response.headers.get("Location")).toBe(`${origin}/account/?github=connected`);
  const { id: userId } = f.db.query("SELECT id FROM users").get() as { readonly id: number };
  expect(installations(f)).toEqual([{ installation_id: installationId, user_id: userId, account_login: "workshop-org",
    created_at: f.now() }]);
  expect((await deliver(f, "pull_request", pullRequest(7))).status).toBe(200);
  expect(rows(f).map(row => row["user_id"])).toEqual([userId]);
});

test("setup refuses an installation the signed-in user cannot see on GitHub", async () => {
  using f = fixture();
  visible(f, [999]);
  const cookie = await f.signUp("workshop");
  const response = await setup(f, `code=abc&installation_id=${installationId}&setup_action=install`, cookie);
  expect(response.headers.get("Location")).toBe(`${origin}/account/?github=error`);
  expect(installations(f)).toEqual([]);
  const malformed = await setup(f, "code=abc&installation_id=0", cookie);
  expect(malformed.headers.get("Location")).toBe(`${origin}/account/?github=error`);
  expect(installations(f)).toEqual([]);
});

test("setup without a session goes to sign-in and binds nothing", async () => {
  using f = fixture();
  visible(f, [installationId]);
  const response = await setup(f, `code=abc&installation_id=${installationId}`);
  expect(response.status).toBe(303);
  expect(response.headers.get("Location")).toBe(`${origin}/account/?mode=signin`);
  expect(installations(f)).toEqual([]);
});

test("setup waiting for an organization's approval redirects as requested and binds nothing", async () => {
  using f = fixture();
  const cookie = await f.signUp("workshop");
  const response = await setup(f, `installation_id=${installationId}&setup_action=request`, cookie);
  expect(response.headers.get("Location")).toBe(`${origin}/account/?github=requested`);
  expect(installations(f)).toEqual([]);
});

test("the Cron trigger expires events older than three days", async () => {
  using f = fixture();
  await server(f);
  await deliver(f, "pull_request", pullRequest(1));
  f.advance(3 * 24 * 60 * 60 + 1);
  await f.scheduled();
  expect(rows(f)).toEqual([]);
});
