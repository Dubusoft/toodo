import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claudeSignInEnds } from "../src/claude-sign-in-end.ts";
import { accountToReuse, newAccountName, parseAuthCheck, parseAuthProviders, readProviderAccounts, routeChoice, signInBlock } from "../src/provider-login.ts";
import type { Runner } from "../src/run.ts";

test("takes the sign-in routes that work without a browser on the host, as omo 5.1 offers them, and leaves other choices to the owner", () => {
  // ChatGPT: the legacy sign-in (Continue with ChatGPT needs an OmO device), then the browser login with its paste field.
  expect(routeChoice("chatgpt-subscription", ["Continue with ChatGPT", "Legacy sign-in (existing users)"])).toBe("Legacy sign-in (existing users)");
  expect(routeChoice("chatgpt-subscription", ["Browser login (default)", "Device code login (headless)"])).toBe("Browser login (default)");
  expect(routeChoice("anthropic-subscription", ["Browser login (default)", "Copy code login (headless)"])).toBe("Copy code login (headless)");
  expect(routeChoice("anthropic-subscription", ["Something new"])).toBeUndefined();
  expect(routeChoice("kimi-coding", ["Mainland China (kimi.com)", "Outside mainland China (kimi.ai)"])).toBe("owner");
});

test("blocks only the OAuth sign-ins omo cannot finish without a browser on the host", () => {
  expect(signInBlock({ id: "github-copilot", authType: "oauth" })).toBe("device-code-hidden");
  expect(signInBlock({ id: "radius", authType: "oauth" })).toBe("browser-only");
  expect(signInBlock({ id: "xai", authType: "oauth" })).toBeNull();
  expect(signInBlock({ id: "github-copilot", authType: "api_key" })).toBeNull();
});

test("signs the first existing account in again, or lets omo name a first one", () => {
  expect(accountToReuse("Name for this account (existing: default, work; press Enter to add account-3, or type an existing name to refresh it)")).toBe("default");
  expect(accountToReuse("Name for this account (press Enter for default)")).toBe("");
});

test("names an added account with a free account-N, never the taken one Cursor would overwrite on Enter", () => {
  expect(newAccountName("Name for this account (press Enter for default)")).toBe("");
  expect(newAccountName("Name for this account (existing: default, work; press Enter to add account-3, or type an existing name to refresh it)")).toBe("account-3");
  expect(newAccountName("Name for this account (existing: account-3, work)")).toBe("account-4");
});

test("reads omo's provider list, keeping both kinds of one provider and dropping rows it cannot name", () => {
  const out = [
    '{"type":"model_changed"}',
    JSON.stringify({ id: "providers", type: "response", command: "get_auth_providers", success: true, data: { providers: [
      { id: "anthropic-subscription", name: "Anthropic Subscription (Claude Pro/Max)", authType: "oauth", status: { configured: true, source: "stored" } },
      { id: "anthropic-subscription", name: "Anthropic Subscription (Claude Pro/Max)", authType: "api_key", status: { configured: false } },
      { id: "openrouter", name: "OpenRouter", authType: "api_key", status: { configured: true, source: "environment", label: "OPENROUTER_API_KEY" } },
      { id: "radius", authType: "oauth", status: { configured: false } },
      { id: "../x", name: "x", authType: "oauth", status: {} },
      { id: "y", name: "y", authType: "password", status: {} },
    ] } }),
  ].join("\n");
  const none = { configured: false, source: null, envName: null, accounts: null, blocked: null };
  expect(parseAuthProviders(out)).toEqual([
    { id: "anthropic-subscription", name: "Anthropic Subscription (Claude Pro/Max)", authType: "oauth", ...none, configured: true, source: "stored" },
    { id: "anthropic-subscription", name: "Anthropic Subscription (Claude Pro/Max)", authType: "api_key", ...none },
    { id: "openrouter", name: "OpenRouter", authType: "api_key", ...none, configured: true, source: "environment", envName: "OPENROUTER_API_KEY" },
    { id: "radius", name: "radius", authType: "oauth", ...none, blocked: "browser-only" },
  ]);
  expect(parseAuthProviders('{"id":"providers","type":"response","success":false,"error":"no"}')).toBeUndefined();
  expect(parseAuthProviders("omo: command not found")).toBeUndefined();
});

test("reads each account from omo auth check, with nothing omo prints beside the fields shown", () => {
  const ready = { displayName: null, email: null, plan: null, state: "ready", environment: false } as const;
  expect(parseAuthCheck('noise\n{"status":"ready","provider":"chatgpt-subscription","authType":"oauth","accounts":[{"name":"default"},{"name":"login-2"}]}'))
    .toEqual({ authType: "oauth", signedIn: [{ ...ready, name: "default" }, { ...ready, name: "login-2" }] });
  // omo answers a signed-in Claude CLI account with not_ready: it is listed all the same.
  expect(parseAuthCheck(JSON.stringify({ status: "not_ready", provider: "anthropic-subscription", reason: "provider_not_found", accounts: [
    { name: "default", source: "login", email: "ana@example.com", orgName: "Ana", subscriptionType: "max", signIn: "signed_in", token: "secret" },
    { name: "env", source: "env" },
  ] }))).toEqual({ authType: null, signedIn: [
    { ...ready, name: "default", email: "ana@example.com", plan: "max" }, { ...ready, name: "env", environment: true },
  ] });
  expect(parseAuthCheck("error: unknown provider")).toBeUndefined();
});

/** What `readProviderAccounts` finds when omo names `accounts` without emails and keeps `auth` as its `auth.json`. */
const listedWith = async (provider: string, accounts: readonly object[], auth: string) => {
  const agentDir = mkdtempSync(join(tmpdir(), "provider-login-"));
  try {
    writeFileSync(join(agentDir, "auth.json"), auth);
    const run: Runner = async (argv) => ({
      code: 0, err: "", out: JSON.stringify(argv[1] === "auth"
        ? { status: "ready", provider, authType: "oauth", accounts }
        : { id: "providers", type: "response", success: true, data: { providers: [{ id: provider, authType: "oauth", status: { configured: true } }] } }),
    });
    return await readProviderAccounts(run, agentDir);
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
};
const token = (claims: object) => `head.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const tokenOf = (email: unknown) => token({ "https://api.openai.com/profile": { email } });
const emailsOf = (rows: Awaited<ReturnType<typeof listedWith>>) => rows?.[0]?.signedIn?.map((a) => [a.name, a.email]);

test("fills in each ChatGPT account's email from its own stored token, and nothing else of the token", async () => {
  const [ana, ben] = [tokenOf("ana@example.com"), tokenOf("ben@example.com")];
  const rows = await listedWith("chatgpt-subscription", [{ name: "default" }, { name: "login-2" }, { name: "env", source: "env" }], JSON.stringify({
    "chatgpt-subscription": { access: ana, accounts: [{ name: "login-2", access: ben, refresh: "r-2" }, { name: "default", access: ana }, { name: "env", access: ana }] },
  }));
  expect(emailsOf(rows)).toEqual([["default", "ana@example.com"], ["login-2", "ben@example.com"], ["env", null]]);
  for (const secret of [ana, ben, "r-2", "signature"]) expect(JSON.stringify(rows)).not.toContain(secret);
  // omo keeps a lone account without a list of accounts.
  expect(emailsOf(await listedWith("chatgpt-subscription", [{ name: "default" }], JSON.stringify({ "chatgpt-subscription": { access: ana } }))))
    .toEqual([["default", "ana@example.com"]]);
});

test("keeps a ChatGPT account whose email cannot be read by name, and leaves other providers to omo", async () => {
  const names = ["none", "opaque", "garbled", "odd", "gone"];
  const stored = [{ name: "none", access: token({}) }, { name: "opaque", access: "opaque" }, { name: "garbled", access: "a.%%.b" }, { name: "odd", access: tokenOf("not an email") }];
  const unread = names.map((name) => [name, null]);
  const accounts = names.map((name) => ({ name }));
  for (const auth of [JSON.stringify({ "chatgpt-subscription": { accounts: stored } }), "{", "null"]) {
    expect(emailsOf(await listedWith("chatgpt-subscription", accounts, auth))).toEqual(unread);
  }
  const claude = JSON.stringify({ "anthropic-subscription": { accounts: [{ name: "default", access: tokenOf("ana@example.com") }] } });
  expect(emailsOf(await listedWith("anthropic-subscription", [{ name: "default" }], claude))).toEqual([["default", null]]);
});

test("tells an account that must sign in again from one omo passes over for a while", () => {
  const state = (account: Record<string, unknown>) =>
    parseAuthCheck(JSON.stringify({ status: "ready", accounts: [{ name: "a", ...account }] }))?.signedIn[0]?.state;
  expect(state({ signIn: "needs_sign_in", blocked: false })).toBe("needs-sign-in");
  expect(state({ signIn: "signed_in", blocked: true, blockedReason: "auth_error" })).toBe("needs-sign-in");
  expect(state({ blocked: true, blockedReason: "disabled" })).toBe("needs-sign-in");
  expect(state({ signedOut: true })).toBe("needs-sign-in");
  expect(state({ blocked: true, blockedReason: "rate_limit" })).toBe("limited");
  expect(state({ paused: true })).toBe("limited");
  expect(state({ blocked: false })).toBe("ready");
});

test("tells when a Claude sign-in ends, from its own stored credentials and nothing else of them", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "provider-login-"));
  try {
    const dirs = { one: "a".repeat(32), two: "b".repeat(32), three: "c".repeat(32) };
    const configDir = (name: keyof typeof dirs) => join(agentDir, "anthropic-subscription-claude", dirs[name]);
    const stored = (end: unknown) => JSON.stringify({ claudeAiOauth: { accessToken: "secret-a", refreshToken: "secret-r", refreshTokenExpiresAt: end } });
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "anthropic-subscription": {
      accounts: Object.entries(dirs).map(([name, dirId]) => ({ name, store: "claude-cli", dirId })),
    } }));
    for (const [name, text] of [["one", stored(1)], ["two", stored(2)], ["three", "not json"]] as const) {
      mkdirSync(configDir(name), { recursive: true });
      writeFileSync(join(configDir(name), ".credentials.json"), text);
    }
    const asked: string[] = [];
    // The keychain holds only the first account's item, and wins over its file.
    const run: Runner = async (argv) => {
      asked.push(argv[0] ?? "");
      return asked.length === 1 ? { code: 0, err: "", out: stored(5) } : { code: 44, err: "not found", out: "" };
    };
    expect([...await claudeSignInEnds(run, agentDir, "darwin")]).toEqual([["one", 5], ["two", 2]]);
    expect(asked).toEqual(["security", "security", "security"]);
    expect([...await claudeSignInEnds(run, agentDir, "linux")]).toEqual([["one", 1], ["two", 2]]);
    expect(asked).toHaveLength(3);
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
});
