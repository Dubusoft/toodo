import { expect, test } from "bun:test";

import { accountToReuse, parseAuthCheck, parseAuthProviders, routeChoice, signInBlock } from "../src/provider-login.ts";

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

test("reads an account count from omo auth check without credentials", () => {
  expect(parseAuthCheck('noise\n{"status":"ready","provider":"chatgpt-subscription","authType":"oauth","accounts":[{"name":"default"},{"name":"login-2"}]}'))
    .toEqual({ authType: "oauth", accounts: 2, needsSignIn: [] });
  // omo 5.1.84 answers a signed-in Claude CLI account with not_ready: the count still counts it.
  expect(parseAuthCheck('{"status":"not_ready","provider":"anthropic-subscription","reason":"provider_not_found","accounts":[{"name":"default","source":"login"}]}'))
    .toEqual({ authType: null, accounts: 1, needsSignIn: [] });
  // An expired sign-in omo could not refresh, and a sign-in the provider rejected, must sign in again; a rate limit need not.
  expect(parseAuthCheck(JSON.stringify({ status: "not_ready", provider: "anthropic-subscription", accounts: [
    { name: "default", source: "login", signIn: "needs_sign_in", blocked: false },
    { name: "work", source: "login", signIn: "signed_in", blocked: true, blockedReason: "auth_error" },
    { name: "spare", source: "login", signIn: "signed_in", blocked: true, blockedReason: "rate_limit" },
  ] }))).toEqual({ authType: null, accounts: 3, needsSignIn: ["default", "work"] });
  expect(parseAuthCheck("error: unknown provider")).toBeUndefined();
});
