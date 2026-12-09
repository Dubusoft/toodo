// The models omo on a machine can run: `omo --list-models`, kept to the providers `omo auth check` says can run.
// Settings > Dori's model pickers read them for the host (config-edit.ts) and for omo's category models on any machine
// (machine-admin.ts, and a runner on its own host through runner/omo-config.ts), so this module stays inside what the
// runner bundle may hold.

import { isRecord } from "./guards.ts";
import type { DoriModelList } from "../../../../../src/lib/dori-config.ts";
import type { Runner } from "./run.ts";

/** A finished command: its exit code (null when it did not exit on its own) and output, or why it could not run. */
export type CommandResult = { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly error?: string };
export type CommandRunner = (argv: readonly string[]) => Promise<CommandResult>;

/** How long one listing serves every caller. */
export const MODEL_CACHE_MS = 10 * 60_000;
const AUTH_CHECKS_AT_ONCE = 8;
/** How long one `omo` call of a listing may take through `omoCommandRunner`. */
const OMO_COMMAND_TIMEOUT_MS = 15_000;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const failure = (r: CommandResult): string =>
  r.error ?? (r.stderr.trim().split("\n").at(-1) || `exit ${r.code}`);

/** A CommandRunner over `run` (each call limited to OMO_COMMAND_TIMEOUT_MS) that reports a spawn failure instead of throwing. */
export const omoCommandRunner = (run: Runner): CommandRunner => async (argv) => {
  try {
    const r = await run(argv, { timeoutMs: OMO_COMMAND_TIMEOUT_MS });
    return { code: r.code, stdout: r.out, stderr: r.err };
  } catch (e) {
    return { code: null, stdout: "", stderr: "", error: errorText(e) };
  }
};

/** The `provider model ...` rows of `omo --list-models`; undefined without its header. */
export const parseModelTable = (text: string): { readonly provider: string; readonly model: string }[] | undefined => {
  const lines = text.split("\n").map((l) => l.trim().split(/\s+/));
  const header = lines.findIndex(([a, b]) => a === "provider" && b === "model");
  if (header < 0) return undefined;
  return lines.slice(header + 1).filter((f) => f.length >= 2).map(([provider, model]) => ({ provider: provider!, model: model! }));
};

/**
 * Whether `omo auth check --json` output says the provider can run: ready, or holding an account (one only rate limited
 * for now still counts). Undefined when the output is not its JSON answer.
 */
export const providerUsable = (stdout: string): boolean | undefined => {
  const line = stdout.split("\n").map((l) => l.trim()).findLast((l) => l.startsWith("{"));
  if (line === undefined) return undefined;
  try {
    const answer: unknown = JSON.parse(line);
    if (!isRecord(answer) || typeof answer.status !== "string") return undefined;
    return answer.status === "ready" || (Array.isArray(answer.accounts) && answer.accounts.length > 0);
  } catch {
    return undefined;
  }
};

/** The `provider/model` ids `omo` lists for the providers it can run, sorted; never throws. */
export const listModels = async (omo: string, run: CommandRunner): Promise<DoriModelList> => {
  const listed = await run([omo, "--list-models"]);
  if (listed.code !== 0) return { models: [], error: `${omo} --list-models failed: ${failure(listed)}` };
  const rows = parseModelTable(listed.stdout);
  if (rows === undefined) return { models: [], error: `${omo} --list-models printed no model table` };
  const pending = [...new Set(rows.map((r) => r.provider))];
  const usable = new Set<string>();
  const failed: string[] = [];
  const worker = async (): Promise<void> => {
    for (let provider = pending.shift(); provider !== undefined; provider = pending.shift()) {
      const checked = await run([omo, "auth", "check", "--provider", provider, "--no-refresh", "--json"]);
      // A provider that is not ready exits non-zero with its JSON answer, so the answer decides, not the exit code.
      const verdict = providerUsable(checked.stdout);
      if (verdict === undefined) failed.push(`${provider} (${failure(checked)})`);
      else if (verdict) usable.add(provider);
    }
  };
  await Promise.all(Array.from({ length: AUTH_CHECKS_AT_ONCE }, worker));
  const models = [...new Set(rows.filter((r) => usable.has(r.provider)).map((r) => `${r.provider}/${r.model}`))].sort();
  return { models, error: failed.length ? `${omo} auth check failed for ${failed.sort().join(", ")}` : null };
};

/**
 * `list` behind a cache: one listing serves every caller for MODEL_CACHE_MS, and a listing with an error is not kept,
 * so the next call retries.
 */
export const cachedModels = (list: () => Promise<DoriModelList>, now: () => number): (() => Promise<DoriModelList>) => {
  let cached: { readonly at: number; readonly list: Promise<DoriModelList> } | undefined;
  return () => {
    const at = now();
    if (cached && at - cached.at < MODEL_CACHE_MS) return cached.list;
    const listing = { at, list: list() };
    cached = listing;
    void listing.list.then((r) => { if (r.error !== null && cached === listing) cached = undefined; });
    return listing.list;
  };
};
