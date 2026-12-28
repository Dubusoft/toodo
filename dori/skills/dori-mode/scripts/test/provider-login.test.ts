import { expect, test } from "bun:test";

import { accountToReuse, newAccountName, parseAuthCheck, parseAuthProviders, routeChoice, signInBlock } from "../src/provider-login.ts";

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
