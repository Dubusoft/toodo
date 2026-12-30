import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A Claude account omo signed in through the Claude CLI: omo's account name and its `CLAUDE_CONFIG_DIR`. */
export type ClaudeCliAccount = { readonly name: string; readonly configDir: string };

const DIR_ID = /^[0-9a-f]{32}$/;

/** The Claude CLI accounts in omo's `auth.json` under `agentDir` (only their names and dirs); none when unreadable. */
export const omoClaudeCliAccounts = (agentDir = join(homedir(), ".omo", "agent")): ClaudeCliAccount[] => {
  let stored: unknown;
  try {
    stored = (JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>)["anthropic-subscription"];
  } catch { return []; }
  const accounts = (stored as { accounts?: unknown } | undefined)?.accounts;
  return (Array.isArray(accounts) ? accounts : []).flatMap((a: { name?: unknown; store?: unknown; dirId?: unknown; signInRequired?: unknown }) =>
    typeof a.name === "string" && a.store === "claude-cli" && typeof a.dirId === "string" && DIR_ID.test(a.dirId) && a.signInRequired === undefined
      ? [{ name: a.name, configDir: join(agentDir, "anthropic-subscription-claude", a.dirId) }] : []);
};
