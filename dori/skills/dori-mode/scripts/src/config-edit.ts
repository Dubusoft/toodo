// config.json as the Toodo Settings page shows and edits it (src/lib/dori-config.ts): the keys `dori setup` manages,
// in the forms it parses, saved only after the checks the supervisor's reload makes, with the backup `dori setup`
// keeps. The host loads this module by URL and serves it on `/api/dori/config`; the supervisor's config watch applies
// a saved change itself. `models` lists the models omo on the host can run now, for the Settings page's model pickers.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DoriConfigAccess, DoriConfigEntry, DoriConfigStore, DoriConfigView, DoriModelList } from "../../../../../src/lib/dori-config.ts";
import { configPath, defaultConfig, loadConfig } from "./config.ts";
import { ConfigKeyError, DORI_CONFIG_KEYS, DORI_FIXED_KEYS, formatValue, type Json, type KeySpec, parseValue } from "./config-keys.ts";
import { configReloadError, RESTART_CONFIG_KEYS } from "./config-watch.ts";
import { redactSecrets } from "./redact.ts";
import { readConfigObject, saveConfig } from "./setup.ts";

/**
 * Keys only the host changes: commands the host runs (a web session must not become a way to run one), where dori
 * keeps its state, and the machines it reaches over ssh.
 */
export const HOST_ONLY_KEYS: ReadonlySet<string> = new Set([
  "stateDir", "agentCommand", "leadArgs", "laneSandbox", "guardMachines", "runners", "hooks", "secretCommands",
]);

/** Keys shown by their entry names alone: each secret operation names the secrets it gets. */
export const MASKED_KEYS: ReadonlySet<string> = new Set(["secretCommands"]);

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const entry = (spec: KeySpec, raw: Json): DoriConfigEntry => {
  const current = raw[spec.key];
  let access: DoriConfigAccess = MASKED_KEYS.has(spec.key) ? "masked" : HOST_ONLY_KEYS.has(spec.key) ? "readOnly" : "edit";
  let value = access === "masked" ? (isRecord(current) ? Object.keys(current).join(", ") : "") : formatValue(spec, current);
  // A value that looks like a credential is never shown, whatever key holds it.
  const redacted = redactSecrets(value);
  if (redacted !== value) {
    value = redacted;
    access = "masked";
  }
  return {
    key: spec.key, kind: spec.kind, describe: spec.describe, values: spec.values ?? null, required: spec.required,
    value, access, restart: RESTART_CONFIG_KEYS.includes(spec.key),
  };
};

/** Why the supervisor would refuse `next` as config.json (what its reload checks), or undefined when it takes it. */
const refusal = async (next: Json): Promise<string | undefined> => {
  const dir = mkdtempSync(join(tmpdir(), "dori-config-edit-"));
  try {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify(next), { mode: 0o600 });
    return configReloadError(await loadConfig(path));
  } catch (e) {
    return errorText(e);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** A finished command: its exit code (null when it did not exit on its own) and output, or why it could not run. */
export type CommandResult = { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly error?: string };
export type CommandRunner = (argv: readonly string[]) => Promise<CommandResult>;

export type ModelDeps = { readonly run?: CommandRunner; readonly now?: () => number };

export const MODEL_CACHE_MS = 10 * 60_000;
const AUTH_CHECKS_AT_ONCE = 8;
const COMMAND_TIMEOUT_MS = 15_000;

/**
 * The production runner. Variables binding a process to the omo session it runs in are dropped: an omo started with a
 * parent session's (the lead's, when it runs dori) tries that session's RPC host and fails.
 */
export const runCommand: CommandRunner = async (argv) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("SENPI_RPC_")));
  try {
    const proc = Bun.spawn([...argv], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: COMMAND_TIMEOUT_MS });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (proc.signalCode) return { code: null, stdout, stderr, error: `killed by ${proc.signalCode} (timeout ${COMMAND_TIMEOUT_MS / 1000}s)` };
    return { code, stdout, stderr };
  } catch (e) {
    return { code: null, stdout: "", stderr: "", error: errorText(e) };
  }
};

const failure = (r: CommandResult): string =>
  r.error ?? (r.stderr.trim().split("\n").at(-1) || `exit ${r.code}`);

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

export const doriConfigStore = (path = configPath(), deps: ModelDeps = {}): DoriConfigStore => {
  const run = deps.run ?? runCommand;
  const now = deps.now ?? Date.now;
  const view = (): DoriConfigView => {
    let raw: Json = {};
    let error: string | null = null;
    try { raw = readConfigObject(path); } catch (e) { error = errorText(e); }
    // A fixed key without a value takes its built-in default, so it is not shown.
    const entries = DORI_CONFIG_KEYS.map((spec) => entry(spec, raw)).filter((e) => e.value !== "" || !DORI_FIXED_KEYS.includes(e.key));
    return { path, present: existsSync(path), error, entries };
  };
  // One listing serves every caller for MODEL_CACHE_MS; a listing with an error is not kept, so the next call retries.
  let cached: { readonly at: number; readonly list: Promise<DoriModelList> } | undefined;
  const models = (): Promise<DoriModelList> => {
    const at = now();
    if (cached && at - cached.at < MODEL_CACHE_MS) return cached.list;
    const list = (async () => {
      const config = await loadConfig(path).catch(() => defaultConfig());
      return listModels(config.agentCommand[0] ?? "omo", run);
    })();
    const listing = { at, list };
    cached = listing;
    void list.then((r) => { if (r.error !== null && cached === listing) cached = undefined; });
    return list;
  };
  return {
    view,
    models,
    save: async (edit) => {
      const spec = DORI_CONFIG_KEYS.find((s) => s.key === edit.key);
      if (!spec) return { status: 400, message: `${edit.key} is not a dori config key` };
      if (HOST_ONLY_KEYS.has(spec.key)) return { status: 403, message: `${spec.key} is changed only on the host, in ${path}` };
      if (!existsSync(path)) return { status: 409, message: `${path} does not exist; run dori setup on the host first` };
      let raw: Json;
      try { raw = readConfigObject(path); } catch (e) { return { status: 409, message: errorText(e) }; }
      const next: Json = { ...raw };
      if (edit.value.trim() === "") {
        if (spec.required) return { status: 400, message: `${spec.key} is required` };
        delete next[spec.key];
      } else {
        try { next[spec.key] = parseValue(spec, edit.value); } catch (e) {
          if (!(e instanceof ConfigKeyError)) throw e;
          return { status: 400, message: e.message };
        }
      }
      const refused = await refusal(next);
      if (refused !== undefined) return { status: 400, message: refused };
      saveConfig(path, raw, next);
      return { view: view(), restart: RESTART_CONFIG_KEYS.includes(spec.key) };
    },
  };
};
