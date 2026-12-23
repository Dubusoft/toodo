import { expect, test } from "bun:test";
import type { ConnectPollReply, ConnectRequest, GitHubTokenReply } from "../../src/lib/remote-access.ts";
import { bindInstallation } from "./github.ts";
import { PERMISSION_PROFILES } from "./github-tokens.ts";
import { fixture } from "./test-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const installationId = 4242;
const repoInstallation = "https://api.github.com/repos/workshop/toodo/installation";

const appKey = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true, ["sign", "verify"]) as CryptoKeyPair;
const appPem = `-----BEGIN PRIVATE KEY-----\n${
  Buffer.from(await crypto.subtle.exportKey("pkcs8", appKey.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----\n`;

async function authorize(f: Fixture, cookie: Record<string, string>, start: Record<string, string> = {}) {
  const connect = await (await f.post("/connect", { machine: "Workshop", ...start })).json<ConnectRequest>();
  expect((await f.post("/connect/approve", { userCode: connect.userCode }, cookie)).status).toBe(200);
  const result = await (await f.post("/connect/token", { deviceCode: connect.deviceCode })).json<ConnectPollReply>();
  if (result.status !== "approved") throw new Error(`Expected approval, got ${result.status}`);
  return { Authorization: `Bearer ${result.machineToken}` };
}

/** An account with its server linked, the installation bound to it, and the App's credentials set. */
async function server(f: Fixture) {
  const cookie = await f.signUp("workshop");
  const auth = await authorize(f, cookie);
  const { user_id: userId } = f.db.query("SELECT user_id FROM handles").get() as { readonly user_id: number };
  expect(await bindInstallation(f.store, userId, installationId, "workshop")).toBe(true);
  f.env.GITHUB_APP_ID = "12345";
  f.env.GITHUB_APP_PRIVATE_KEY = appPem;
  return { cookie, auth, userId };
}

type Mint = { readonly body: unknown; readonly headers: Headers };

/**
 * A fake GitHub that reports `installed` as the repository's installation and mints tokens as `reply` builds them from
 * the request body, which it records with the headers it was sent.
 */
function github(f: Fixture, options: {
  readonly installed?: number | null; readonly reply?: (body: Record<string, unknown>) => Response;
} = {}) {
  const mints: Mint[] = [];
  const installed = options.installed === undefined ? installationId : options.installed;
  f.github.set(repoInstallation, init => {
    if (init.method !== "GET" || !new Headers(init.headers).get("Authorization")?.startsWith("Bearer ey")) {
      return new Response(null, { status: 401 });
    }
    return installed === null ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ id: installed });
  });
  f.github.set(`https://api.github.com/app/installations/${installed ?? installationId}/access_tokens`, init => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    mints.push({ body, headers: new Headers(init.headers) });
    return options.reply?.(body) ?? Response.json({
      token: "ghs_minted", expires_at: new Date((f.now() + 3600) * 1000).toISOString(), permissions: body["permissions"],
      repository_selection: "selected", repositories: [{ name: "toodo", full_name: "workshop/toodo" }],
    }, { status: 201 });
  });
  return mints;
}

function issue(f: Fixture, auth: Record<string, string>, input: unknown = { repo: "workshop/toodo", purpose: "observe" }) {
  return f.request("/github/installation-token", { method: "POST", input, headers: auth });
}

async function error(response: Response) {
  return (await response.json<{ readonly error: string }>()).error;
}

test("the account's server gets a single-repository token with the observe profile", async () => {
  using f = fixture();
  const { auth } = await server(f);
  const mints = github(f);
  const response = await issue(f, auth);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json<GitHubTokenReply>()).toEqual({
    token: "ghs_minted", expiresAt: (f.now() + 3600) * 1000, installationId, repo: "workshop/toodo", purpose: "observe",
    botLogin: "toodo-connector-for-github[bot]",
  });
  expect(mints).toHaveLength(1);
  expect(mints[0]?.body).toEqual({ repositories: ["toodo"], permissions: {
    metadata: "read", pull_requests: "read", issues: "read", checks: "read", statuses: "read", actions: "read",
  } });
  expect(mints[0]?.headers.get("Authorization")).toMatch(/^Bearer ey/);
  expect(mints[0]?.headers.get("Content-Type")).toBe("application/json");
});

test("each purpose mints exactly its permission profile", async () => {
  using f = fixture();
  const { auth } = await server(f);
  const mints = github(f);
  const expected = {
    "pr-create": { metadata: "read", contents: "read", pull_requests: "write" },
    merge: { metadata: "read", contents: "write", pull_requests: "write" },
    "issue-close": { metadata: "read", issues: "write" },
    push: { metadata: "read", contents: "write", workflows: "write" },
  };
  for (const [purpose, permissions] of Object.entries(expected)) {
    const response = await issue(f, auth, { repo: "workshop/toodo", purpose });
    expect(response.status).toBe(200);
    expect((await response.json<GitHubTokenReply>()).purpose).toBe(purpose as GitHubTokenReply["purpose"]);
    expect(mints.at(-1)?.body).toEqual({ repositories: ["toodo"], permissions });
  }
  expect(Object.keys(PERMISSION_PROFILES).sort()).toEqual(["issue-close", "merge", "observe", "pr-create", "push"]);
});

test("a request without a machine token, from a runner, or for a suspended handle gets no token", async () => {
  using f = fixture();
  const { cookie, auth } = await server(f);
  const mints = github(f);
  const runner = await authorize(f, cookie, { machine: "Builder", role: "runner" });

  const none = await issue(f, {});
  expect([none.status, await error(none)]).toEqual([401, "sign-in"]);
  const wrong = await issue(f, { Authorization: `Bearer ${"0".repeat(64)}` });
  expect([wrong.status, await error(wrong)]).toEqual([401, "sign-in"]);
  const fromRunner = await issue(f, runner);
  expect([fromRunner.status, await error(fromRunner)]).toEqual([403, "not-primary"]);
  expect(fromRunner.headers.get("Cache-Control")).toBe("no-store");
  f.db.run("UPDATE handles SET status = 'suspended', reason = 'abuse'");
  const suspended = await issue(f, auth);
  expect([suspended.status, await error(suspended)]).toEqual([403, "suspended"]);
  expect(mints).toEqual([]);
});

test("a malformed body is refused before GitHub is asked", async () => {
  using f = fixture();
  const { auth } = await server(f);
  const mints = github(f);
  for (const input of [
    { repo: "workshop/toodo", purpose: "admin" },
    { repo: "workshop/toodo" },
    { repo: "workshop", purpose: "observe" },
    { repo: "workshop/toodo/extra", purpose: "observe" },
    { repo: "workshop/..", purpose: "observe" },
    { repo: "https://github.com/workshop/toodo", purpose: "observe" },
    { repo: "workshop/toodo", purpose: "observe", installationId: 1 },
    { repo: "workshop/toodo", purpose: "observe", permissions: { contents: "write" } },
  ]) {
    const response = await issue(f, auth, input);
    expect([response.status, await error(response)]).toEqual([400, "invalid"]);
  }
  expect(mints).toEqual([]);
});

test("a repository the App is not installed on, or installed for another account, is not-installed", async () => {
  using f = fixture();
  const { auth } = await server(f);
  const absent = github(f, { installed: null });
  const missing = await issue(f, auth);
  expect([missing.status, await error(missing)]).toEqual([404, "not-installed"]);
  expect(absent).toEqual([]);

  await f.signUp("other");
  const { id: otherId } = f.db.query("SELECT id FROM users WHERE id != (SELECT user_id FROM handles)").get() as
    { readonly id: number };
  expect(await bindInstallation(f.store, otherId, 77, "acme")).toBe(true);
  const foreign = github(f, { installed: 77 });
  const elsewhere = await issue(f, auth);
  expect([elsewhere.status, await error(elsewhere)]).toEqual([404, "not-installed"]);
  expect(foreign).toEqual([]);
});

test("an account without a bound installation is not-installed without asking GitHub", async () => {
  using f = fixture();
  const { auth } = await server(f);
  f.db.run("DELETE FROM github_installations");
  const response = await issue(f, auth);
  expect([response.status, await error(response)]).toEqual([404, "not-installed"]);
});

test("GitHub refusing the permissions is permissions; an installation gone meanwhile is not-installed", async () => {
  using f = fixture();
  const { auth } = await server(f);
  const mints = github(f, { reply: () => Response.json({ message: "The permissions requested are not granted" }, { status: 422 }) });
  const refused = await issue(f, auth, { repo: "workshop/toodo", purpose: "merge" });
  expect([refused.status, await error(refused)]).toEqual([403, "permissions"]);
  expect(mints).toHaveLength(1);
  github(f, { reply: () => Response.json({ message: "Not Found" }, { status: 404 }) });
  const gone = await issue(f, auth);
  expect([gone.status, await error(gone)]).toEqual([404, "not-installed"]);
});

test("a push token falls back to contents only when the installation has not granted workflows", async () => {
  using f = fixture();
  const { auth } = await server(f);
  const mints = github(f, {
    reply: body => {
      const permissions = body["permissions"] as Record<string, string>;
      return "workflows" in permissions
        ? Response.json({ message: "The permissions requested are not granted" }, { status: 422 }) : Response.json({
          token: "ghs_narrow", expires_at: new Date((f.now() + 3600) * 1000).toISOString(), permissions,
          repository_selection: "selected", repositories: [{ name: "toodo", full_name: "workshop/toodo" }],
        }, { status: 201 });
    },
  });
  const response = await issue(f, auth, { repo: "workshop/toodo", purpose: "push" });
  expect(response.status).toBe(200);
  expect((await response.json<GitHubTokenReply>()).token).toBe("ghs_narrow");
  expect(mints.map(mint => mint.body)).toEqual([
    { repositories: ["toodo"], permissions: { metadata: "read", contents: "write", workflows: "write" } },
    { repositories: ["toodo"], permissions: { metadata: "read", contents: "write" } },
  ]);
});

test("a token GitHub mints without a token, a future expiry, or within the profile is not handed on", async () => {
  using f = fixture();
  const { auth } = await server(f);
  const future = () => new Date((f.now() + 3600) * 1000).toISOString();
  const replies: ((body: Record<string, unknown>) => object)[] = [
    body => ({ expires_at: future(), permissions: body["permissions"] }),
    body => ({ token: "", expires_at: future(), permissions: body["permissions"] }),
    body => ({ token: "ghs_x", permissions: body["permissions"] }),
    body => ({ token: "ghs_x", expires_at: new Date(f.now() * 1000).toISOString(), permissions: body["permissions"] }),
    () => ({ token: "ghs_x", expires_at: future() }),
    () => ({ token: "ghs_x", expires_at: future(),
      permissions: { metadata: "read", contents: "read", pull_requests: "write", issues: "write" } }),
    () => ({ token: "ghs_x", expires_at: future(), permissions: { metadata: "write", pull_requests: "write" } }),
    () => ({ token: "ghs_x", expires_at: future(), permissions: { metadata: "read", administration: "read" } }),
    body => ({ token: "ghs_x", expires_at: future(), permissions: body["permissions"],
      repositories: [{ name: "toodo" }, { name: "secret" }] }),
  ];
  for (const reply of replies) {
    github(f, { reply: body => Response.json(reply(body), { status: 201 }) });
    const response = await issue(f, auth, { repo: "workshop/toodo", purpose: "pr-create" });
    const text = await response.text();
    expect([response.status, (JSON.parse(text) as { readonly error: string }).error]).toEqual([502, "upstream"]);
    expect(text).not.toContain("ghs_x");
  }
});

test("minting is limited per account and repository", async () => {
  using f = fixture();
  const { auth } = await server(f);
  github(f);
  for (let index = 0; index < 120; index += 1) expect((await issue(f, auth)).status).toBe(200);
  const limited = await issue(f, auth);
  expect([limited.status, await error(limited)]).toEqual([429, "throttled"]);
  f.advance(600);
  expect((await issue(f, auth)).status).toBe(200);
});

test("an installation bound to another account is not moved by a second setup", async () => {
  using f = fixture();
  const { userId } = await server(f);
  await f.signUp("other");
  const { id: otherId } = f.db.query("SELECT id FROM users WHERE id != ?").get(userId) as { readonly id: number };
  expect(await bindInstallation(f.store, otherId, installationId, "workshop")).toBe(false);
  expect(f.db.query("SELECT user_id FROM github_installations").all()).toEqual([{ user_id: userId }]);
  expect(await bindInstallation(f.store, userId, installationId, "renamed")).toBe(true);
  expect(f.db.query("SELECT account_login FROM github_installations").all()).toEqual([{ account_login: "renamed" }]);
});
