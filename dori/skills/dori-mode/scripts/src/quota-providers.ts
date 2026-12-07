import type { DoriConfig } from "./config.ts";

/** The quota provider id of each omo provider id. */
export const QUOTA_PROVIDER_OF: Readonly<Record<string, string>> = {
  "anthropic-subscription": "claude-sdk-oauth", "claude-sdk-oauth": "claude-sdk-oauth", anthropic: "anthropic",
  "chatgpt-subscription": "openai-codex", "openai-codex": "openai-codex",
};

/** Every quota provider id quotas are read under (`autopilot.quotaProvider` takes one of these). */
export const QUOTA_PROVIDER_IDS: readonly string[] = [...new Set(Object.values(QUOTA_PROVIDER_OF))];

/** The quota provider that serves `model`: one id, or none when it names no known provider. */
export const quotaProvidersFor = (model: string): ReadonlySet<string> => {
  const provider = model.includes("/") ? QUOTA_PROVIDER_OF[model.slice(0, model.indexOf("/"))] : undefined;
  return new Set(provider ? [provider] : []);
};

/** The providers whose accounts autopilot judges, and which config key chose them. */
export type AutopilotQuotaProviders = { readonly providers: ReadonlySet<string>; readonly source: "autopilot.quotaProvider" | "defaultModel" };

/** Pinning the provider keeps a model change from silently switching which accounts autopilot judges. */
export const autopilotQuotaProviders = (config: Pick<DoriConfig, "defaultModel" | "autopilot">): AutopilotQuotaProviders =>
  config.autopilot.quotaProvider
    ? { providers: new Set([config.autopilot.quotaProvider]), source: "autopilot.quotaProvider" }
    : { providers: quotaProvidersFor(config.defaultModel), source: "defaultModel" };

/** A readable description of the providers autopilot judges and why. */
export const autopilotQuotaProviderText = (judged: AutopilotQuotaProviders, defaultModel: string): string =>
  `${[...judged.providers].join(", ") || "none"} (${judged.source === "defaultModel" ? `from defaultModel ${defaultModel}` : judged.source})`;
