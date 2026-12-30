import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";

import { omoClaudeCliAccounts } from "./claude-cli-accounts.ts";
import { isRecord } from "./guards.ts";
import type { Runner } from "./run.ts";

/**
 * When each Claude subscription sign-in on this host ends. The end is fixed at the sign-in and no refresh moves it, and
 * omo's account answers leave it out, so it is read where the Claude CLI keeps the account's credentials: the login
 * keychain on macOS, `.credentials.json` in the account's config dir elsewhere or when the keychain has no item. Only
 * the end time leaves this module; no token is kept, returned or logged.
 */

const KEYCHAIN_TIMEOUT_MS = 5_000;

const endOf = (credentials: string): number | undefined => {
  let parsed: unknown;
  try { parsed = JSON.parse(credentials); } catch { return undefined; }
  const oauth = isRecord(parsed) ? parsed.claudeAiOauth : undefined;
  const end = isRecord(oauth) ? oauth.refreshTokenExpiresAt : undefined;
  return typeof end === "number" && Number.isFinite(end) ? end : undefined;
};

/** The keychain service the Claude CLI names an account's credentials by when CLAUDE_CONFIG_DIR is `configDir`. */
const keychainService = (configDir: string): string =>
  `Claude Code-credentials-${createHash("sha256").update(configDir).digest("hex").slice(0, 8)}`;

const fromKeychain = async (run: Runner, configDir: string): Promise<number | undefined> => {
  const item = await run(["security", "find-generic-password", "-a", userInfo().username, "-s", keychainService(configDir), "-w"], {
    timeoutMs: KEYCHAIN_TIMEOUT_MS,
  }).catch(() => undefined);
  return item?.code === 0 ? endOf(item.out) : undefined;
};

/** The end of each Claude sign-in (epoch ms) by omo's account name; an account whose end cannot be read is left out. */
export const claudeSignInEnds = async (
  run: Runner, agentDir: string, platform: string = process.platform,
): Promise<ReadonlyMap<string, number>> => {
  const ends = await Promise.all(omoClaudeCliAccounts(agentDir).map(async ({ name, configDir }): Promise<[string, number][]> => {
    const end = (platform === "darwin" ? await fromKeychain(run, configDir) : undefined)
      ?? endOf(await readFile(join(configDir, ".credentials.json"), "utf8").catch(() => ""));
    return end === undefined ? [] : [[name, end]];
  }));
  return new Map(ends.flat());
};
