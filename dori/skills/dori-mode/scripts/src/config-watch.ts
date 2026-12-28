import { createHash } from "node:crypto";
import { statSync, watch } from "node:fs";
import { basename, dirname } from "node:path";

import { assignConfig, CONFIG_FILE_KEYS, type DoriConfig, leadLanguageInstruction, loadConfig } from "./config.ts";

/*
 * Config hot reload. `watchConfigFiles` notices edits to a set of files (a directory watch per file, debounced, plus a
 * periodic stat check for filesystems where watching misses events) and calls one reload at a time. `configReloader` is
 * the supervisor's reload of config.json: it validates the whole file first, applies the keys that can change live in
 * place, and reports the rest as needing a restart. An invalid file changes nothing.
 */

/** Edits closer together than this are one reload (an editor's write-and-rename, a burst of saves). */
const CONFIG_DEBOUNCE_MS = 500;
/** The fallback check: a changed mtime, size or inode is noticed within this long even when no watch event arrives. */
const CONFIG_POLL_MS = 30_000;

/** Calls `changed` with the name of each changed entry of `dir` until the returned function is called. */
type DirectoryWatch = (dir: string, changed: (name?: string | null) => void, failed: (e: unknown) => void) => () => void;

const watchDirectory: DirectoryWatch = (dir, changed, failed) => {
  const watcher = watch(dir, { persistent: false }, (_event, name) => { changed(name); });
  watcher.on("error", failed);
  return () => { watcher.close(); };
};

type ConfigWatchOptions = {
  readonly debounceMs?: number;
  readonly pollMs?: number;
  readonly log?: (line: string) => void;
  /** The directory watch (default: fs.watch, which on macOS can miss a change; the periodic check then finds it). */
  readonly subscribe?: DirectoryWatch;
};

/** `mtime:size:inode` of `path`, or `absent`. */
const signature = (path: string): string => {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return "absent";
  }
};

/**
 * Calls `reload` after any of `paths` changes, never two at once: a change during a reload runs one more reload after it.
 * A reload that throws is logged `CONFIG_WATCH_ERROR`. Returns the stop function.
 */
export const watchConfigFiles = (paths: readonly string[], reload: () => Promise<unknown>, options: ConfigWatchOptions = {}): (() => void) => {
  const log = options.log ?? ((line: string) => { console.error(line); });
  const debounceMs = options.debounceMs ?? CONFIG_DEBOUNCE_MS;
  const subscribe = options.subscribe ?? watchDirectory;
  let seen = paths.map(signature);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  let stopped = false;
  const runReload = async (): Promise<void> => {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        seen = paths.map(signature);
        try { await reload(); }
        catch (e) { log(`CONFIG_WATCH_ERROR ${e instanceof Error ? e.message : String(e)}`); }
      } while (again && !stopped);
    } finally { running = false; }
  };
  const schedule = (): void => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void runReload(); }, debounceMs);
    timer.unref?.();
  };
  // The directory is watched, not the file: editors and atomic writers replace the file, which ends a file watch.
  const stops: (() => void)[] = [];
  for (const dir of new Set(paths.map((path) => dirname(path)))) {
    const names = new Set(paths.filter((path) => dirname(path) === dir).map((path) => basename(path)));
    const fallback = (e: unknown): void => {
      log(`CONFIG_WATCH_FALLBACK ${dir}: ${e instanceof Error ? e.message : String(e)}; checking every ${Math.round((options.pollMs ?? CONFIG_POLL_MS) / 1_000)} s`);
    };
    try {
      stops.push(subscribe(dir, (name) => { if (!name || names.has(name)) schedule(); }, fallback));
    } catch (e) {
      fallback(e);
    }
  }
  const poll = setInterval(() => {
    if (paths.map(signature).some((s, i) => s !== seen[i])) schedule();
  }, options.pollMs ?? CONFIG_POLL_MS);
  poll.unref?.();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(poll);
    for (const stop of stops) stop();
  };
};

/** Makes `target` equal to `next` key by key (keys `next` lacks are deleted), so every holder of `target` sees `next`. */
export const replaceInPlace = <T extends object>(target: T, next: T): void => {
  const t = target as Record<string, unknown>;
  for (const key of Object.keys(t)) if (!(key in next)) delete t[key];
  Object.assign(t, next);
};

/**
 * config.json keys the running supervisor cannot take without a restart: where its state lives (`stateDir`). Every
 * other config.json key is read where it is used, so it applies live.
 */
export const RESTART_CONFIG_KEYS: readonly string[] = ["stateDir"];

const strings = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === "string");

/**
 * What loadConfig accepts but a running supervisor must not take: a wrong type for a key it reads live. Startup
 * defaults these by spreading the file, so a reload checks them itself. Undefined when the config is usable.
 */
export const configReloadError = (c: DoriConfig): string | undefined => {
  for (const key of ["githubIssueAuthors", "ignorePanes", "leadArgs"] as const) {
    if (!strings(c[key])) return `${key} must be an array of strings`;
  }
  if (!strings(c.agentCommand) || c.agentCommand.length === 0) return "agentCommand must be a non-empty array of strings";
  for (const key of ["defaultModel", "leadCwd", "worktreeRoot", "ciMergeBase"] as const) {
    if (typeof c[key] !== "string") return `${key} must be a string`;
  }
  if (!c.defaultModel.trim()) return "defaultModel must not be empty";
  if (!c.ciMergeBase.trim()) return "ciMergeBase must not be empty";
  for (const [name, argv] of Object.entries(c.hooks ?? {})) if (argv !== undefined && !strings(argv)) return `hooks.${name} must be an array of strings`;
  return undefined;
};

export type ConfigReload =
  | { readonly state: "invalid"; readonly detail: string }
  | { readonly state: "applied"; readonly live: readonly string[]; readonly restart: readonly string[] };

type ConfigReloaderDeps = {
  readonly path: string;
  /** The config in use now (one of the objects `apply` updates). */
  readonly current: () => DoriConfig;
  /** Applies the changed live keys in place to every config object the supervisor holds. */
  readonly apply: (patch: Partial<DoriConfig>) => void;
  /** Journals one lead event (digest by default: these kinds are not urgent). */
  readonly enqueue: (id: string, line: string) => void;
  readonly log: (line: string) => void;
  readonly load?: (path: string) => Promise<DoriConfig>;
};

/**
 * One reload of config.json: read and validate the whole file; on failure keep everything and report
 * `CONFIG_RELOAD_INVALID`. Otherwise apply the changed live keys in place (`CONFIG_RELOADED <keys>`) and report changed
 * restart-only keys as `CONFIG_RELOAD_RESTART_NEEDED <keys>` (their running values stay). Each line is logged and
 * journaled for the lead under an id derived from the file content, so the same content is reported once.
 */
export const configReloader = (deps: ConfigReloaderDeps) => async (): Promise<ConfigReload> => {
  let text: string;
  try { text = await Bun.file(deps.path).text(); }
  catch { text = ""; }
  const tag = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const invalid = (detail: string): ConfigReload => {
    const line = `CONFIG_RELOAD_INVALID ${deps.path}: ${detail}; the supervisor keeps the last good config`;
    deps.log(line);
    deps.enqueue(`config-reload-invalid:${tag}`, line);
    return { state: "invalid", detail };
  };
  // A missing file would load as the defaults: treat it as a broken edit, not a reset.
  if (!text.trim()) return invalid("the file is missing or empty");
  let next: DoriConfig;
  try { next = await (deps.load ?? loadConfig)(deps.path); }
  catch (e) { return invalid(e instanceof Error ? e.message : String(e)); }
  const problem = configReloadError(next);
  if (problem) return invalid(problem);
  const current = deps.current();
  const changed = CONFIG_FILE_KEYS.filter((key) => !Bun.deepEquals(current[key], next[key]));
  const live = changed.filter((key) => !RESTART_CONFIG_KEYS.includes(key));
  const restart = changed.filter((key) => RESTART_CONFIG_KEYS.includes(key));
  if (live.length) {
    deps.apply(Object.fromEntries(live.map((key) => [key, next[key]])) as Partial<DoriConfig>);
    // The lead keeps the language its startup prompt named until this line names the new one.
    const language = !live.includes("ownerLanguage") ? ""
      : `; ${leadLanguageInstruction(next.ownerLanguage) || "ownerLanguage is unset now: reply in the language the owner wrote in"}`;
    const line = `CONFIG_RELOADED ${live.join(", ")} from ${deps.path}${language}`;
    deps.log(line);
    deps.enqueue(`config-reloaded:${tag}`, line);
  }
  if (restart.length) {
    const line = `CONFIG_RELOAD_RESTART_NEEDED ${restart.join(", ")} changed in ${deps.path}; the running supervisor keeps the old values until it restarts (toodo restart)`;
    deps.log(line);
    deps.enqueue(`config-reload-restart:${tag}`, line);
  }
  return { state: "applied", live, restart };
};

/** Applies `patch` to each distinct config object in `targets`. */
export const applyConfigPatch = (targets: readonly DoriConfig[], patch: Partial<DoriConfig>): void => {
  for (const target of new Set(targets)) assignConfig(target, patch);
};
