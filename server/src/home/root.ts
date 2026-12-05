// The Toodo root: the one directory (default ~/.toodo, or TOODO_HOME) that holds Dori's config and state, the runner,
// the lead's working directory, the clones and worktrees, and the server's data. It lives in server/ so the server,
// the host, and Dori (which already import server/src) share one resolver.
//
// Resolution order: TOODO_HOME, then DORI_HOME, then ~/.toodo when it holds the layout marker, then ~/.dori when it
// is a directory (an install from before the move), then ~/.toodo. A root without the marker keeps the old names
// under it (lead/, worktrees/) and has no repos/ or data/ yet; a root with the marker uses the new ones.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ABSOLUTE_RW_PATHS, HOME_RW_PATHS } from "./sandbox-rw.ts";

export const LAYOUT_MARKER = ".layout";

export type RootSource = "TOODO_HOME" | "DORI_HOME" | "marker" | "legacy" | "default";

export interface ToodoRoot {
  /** The root as resolved (absolute, normalized, symlinks kept). */
  root: string;
  /** The root with symlinks resolved, which lane paths are judged against. */
  real: string;
  /** Which step of the resolution order chose the root. */
  source: RootSource;
  /** The root holds the layout marker, so the paths under it use the new names. */
  unified: boolean;
  config: string;
  state: string;
  runner: string;
  lead: string;
  worktree: string;
  repos: string | null;
  data: string | null;
}

export type Variable = (name: string) => string | undefined;

export class ToodoHomeRefused extends Error {
  constructor(
    readonly root: string,
    readonly reason: string,
  ) {
    super(`TOODO_HOME_REFUSED ${root} ${reason}`);
    this.name = "ToodoHomeRefused";
  }
}

const processVariable: Variable = (name) => process.env[name];

function set(variable: Variable, name: string): string | undefined {
  const value = variable(name);
  return value === undefined || value === "" ? undefined : value;
}

function exists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** `path` with symlinks resolved; a missing tail is resolved through its nearest existing ancestor. */
export function canonicalPath(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(current), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function isWithin(ancestor: string, path: string): boolean {
  if (path === ancestor) return true;
  return path.startsWith(ancestor.endsWith(sep) ? ancestor : ancestor + sep);
}

/**
 * Why `root` cannot be the Toodo root, or null when it can. The root may not be the home directory or contain it
 * (which takes in `/`), and may not be, sit under, or contain a path every lane sandbox opens read-write
 * (sandbox-rw.ts, `/tmp`, `$TMPDIR`). A read-write path that itself contains the home directory (a test's HOME under
 * the temp dir) refuses only roots outside the home directory. Paths are compared with symlinks resolved.
 */
export function rootRefusal(root: string, home: string, tmpdir?: string): string | null {
  const real = canonicalPath(root);
  const realHome = canonicalPath(home);
  if (isWithin(real, realHome)) return `overlaps ${home}`;
  const targets = [...HOME_RW_PATHS.map((path) => join(home, path)), ...ABSOLUTE_RW_PATHS];
  if (tmpdir !== undefined && isAbsolute(tmpdir)) targets.push(tmpdir);
  for (const target of targets) {
    const realTarget = canonicalPath(target);
    if (isWithin(real, realTarget)) return `overlaps ${target}`;
    if (!isWithin(realTarget, real)) continue;
    if (isWithin(realTarget, realHome) && isWithin(realHome, real)) continue;
    return `overlaps ${target}`;
  }
  return null;
}

function choose(home: string, variable: Variable): { root: string; source: RootSource } {
  const explicit = set(variable, "TOODO_HOME");
  if (explicit !== undefined) return { root: explicit, source: "TOODO_HOME" };
  const old = set(variable, "DORI_HOME");
  if (old !== undefined) return { root: old, source: "DORI_HOME" };
  const fresh = join(home, ".toodo");
  if (exists(join(fresh, LAYOUT_MARKER))) return { root: fresh, source: "marker" };
  const legacy = join(home, ".dori");
  if (isDirectory(legacy)) return { root: legacy, source: "legacy" };
  return { root: fresh, source: "default" };
}

/**
 * Resolves the Toodo root for the user whose home directory is `home`, reading TOODO_HOME, DORI_HOME, and TMPDIR
 * through `variable`. Throws `ToodoHomeRefused` for a relative root or one `rootRefusal` refuses.
 */
export function resolveToodoHome(home: string, variable: Variable = processVariable): ToodoRoot {
  const chosen = choose(home, variable);
  if (!isAbsolute(chosen.root)) throw new ToodoHomeRefused(chosen.root, "is not an absolute path");
  const root = resolve(chosen.root);
  const refusal = rootRefusal(root, home, set(variable, "TMPDIR"));
  if (refusal !== null) throw new ToodoHomeRefused(root, refusal);
  const unified = exists(join(root, LAYOUT_MARKER));
  return {
    root,
    real: canonicalPath(root),
    source: chosen.source,
    unified,
    config: join(root, "config.json"),
    state: join(root, "state"),
    runner: join(root, "runner"),
    lead: join(root, unified ? "dori" : "lead"),
    worktree: join(root, unified ? "worktree" : "worktrees"),
    repos: unified ? join(root, "repos") : null,
    data: unified ? join(root, "data") : null,
  };
}

/**
 * What ~/.dori of `home` is beside `root`: `root` when it is the root as resolved, `link` when it is another name
 * leading into the root (a link kept after the move to ~/.toodo), `own` when it is a directory of its own (not a link)
 * whose real path is elsewhere (a root left from before the move). Null when it is missing, a file, or a link that
 * leads anywhere but the root.
 */
export function legacyHome(home: string, root: ToodoRoot): { path: string; kind: "root" | "link" | "own" } | null {
  const path = join(home, ".dori");
  if (path === root.root) return { path, kind: "root" };
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (canonicalPath(path) === root.real) return { path, kind: "link" };
  return stat.isDirectory() ? { path, kind: "own" } : null;
}

/**
 * The server's data directory: TOODO_DATA_DIR, then the root's data/ when the root holds the layout marker, then
 * $XDG_DATA_HOME/toodo-server, then ~/.local/share/toodo-server (where an install without the marker keeps it).
 */
export function toodoDataDir(home: string, variable: Variable = processVariable): string {
  const explicit = variable("TOODO_DATA_DIR");
  if (explicit !== undefined) return explicit;
  const data = resolveToodoHome(home, variable).data;
  if (data !== null) return data;
  const xdg = set(variable, "XDG_DATA_HOME");
  return xdg !== undefined ? join(xdg, "toodo-server") : join(home, ".local/share/toodo-server");
}

/** Names under the lead's directory a runner grant may never open. */
export const GRANT_DENY_UNDER_LEAD: readonly string[] = ["private", "business", ".omo", ".git"];

export type SubtreeVerdict = { verdict: "outside" } | { verdict: "allow" } | { verdict: "refuse"; reason: string };

/**
 * The rules for lane paths inside the root. Paths must have their symlinks resolved (`canonicalPath`): they are
 * compared with `root.real`. A path outside the root is `outside`, left to the runner's own allowed roots.
 * - cwd: a worktree (`<worktree>/<name>/…`) or the lane's own runner dir (`runner/lanes/<key>/…`); nothing else.
 * - grant: a directory under the lead's (`<lead>/<name>/…`) other than those in `GRANT_DENY_UNDER_LEAD`; nothing else.
 */
export function laneSubtrees(root: ToodoRoot) {
  const worktree = basename(root.worktree);
  const lead = basename(root.lead);
  const parts = (path: string): string[] | null =>
    isWithin(root.real, path) ? relative(root.real, path).split(sep).filter((part) => part !== "") : null;
  return {
    cwd(path: string, key: string): SubtreeVerdict {
      const inside = parts(path);
      if (inside === null) return { verdict: "outside" };
      const [first, second, third] = inside;
      if (first === worktree && second !== undefined) return { verdict: "allow" };
      if (first === "runner" && second === "lanes" && third === key) return { verdict: "allow" };
      return { verdict: "refuse", reason: `cwd-root-subtree ${path}` };
    },
    grant(path: string): SubtreeVerdict {
      const inside = parts(path);
      if (inside === null) return { verdict: "outside" };
      const [first, second] = inside;
      if (first === lead && second !== undefined && !GRANT_DENY_UNDER_LEAD.includes(second)) return { verdict: "allow" };
      return { verdict: "refuse", reason: `grant-root-subtree ${path}` };
    },
  };
}

/**
 * The resolution order as a POSIX shell line for scripts that run on runner machines: sets T to the root and R to its
 * runner dir. It follows `resolveToodoHome` without the refusals, which the runner applies when it starts.
 */
export const RUNNER_DIR_SH =
  'T=${TOODO_HOME:-${DORI_HOME:-}}; [ -n "$T" ] || { [ -e "$HOME/.toodo/.layout" ] && T=$HOME/.toodo; }; ' +
  '[ -n "$T" ] || { if [ -d "$HOME/.dori" ]; then T=$HOME/.dori; else T=$HOME/.toodo; fi; }; R="$T/runner"';

/** The same in PowerShell for Windows runners: sets $T and $R. */
export const RUNNER_DIR_PS1 =
  "$T = $env:TOODO_HOME; if (-not $T) { $T = $env:DORI_HOME }; if (-not $T) { " +
  "if (Test-Path \"$env:USERPROFILE\\.toodo\\.layout\") { $T = \"$env:USERPROFILE\\.toodo\" } " +
  "elseif (Test-Path \"$env:USERPROFILE\\.dori\" -PathType Container) { $T = \"$env:USERPROFILE\\.dori\" } " +
  "else { $T = \"$env:USERPROFILE\\.toodo\" } }; $R = Join-Path $T 'runner'";
// ci trigger probe a
