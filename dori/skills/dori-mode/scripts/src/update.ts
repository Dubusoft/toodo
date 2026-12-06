import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { compareVersions, PACKAGE } from "../../../../../server/src/commands/updates.ts";
import { toodoConfigDir } from "../../../../../server/src/home/install-record.ts";
import { replaceFileAtomic } from "./durable-write.ts";
import { HOST_UNIT } from "./host-runtimes.ts";
import type { Runner } from "./run.ts";
import { errText } from "./line-text.ts";
import { releaseBinary, toodoVersion } from "./runner/version.ts";

export const SUPERVISOR_UNIT = "dori-supervisor.service";
/** What toodo.service runs besides dori/: a change here restarts it, a change in dori/ alone reloads only the Worker. */
const CORE_PATHS = ["server", "host", "package.json", "package-lock.json"];
/** What the web app toodo.service serves from dist-web is built from. */
const WEB_PATHS = ["src", "public", "index.html", "vite.config.ts", "package.json", "package-lock.json"];
const ACTIVE_POLLS = 10;
const ACTIVE_POLL_MS = 1_000;

export type UpdateDeps = {
  readonly run: Runner;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  /** The platform the update runs on (process.platform when unset): Windows installs a release with its install.ps1. */
  readonly platform?: string;
  /**
   * Migrates the workers once the restarted supervisor is active: removes the old standalone guard agent files from every
   * worker machine, then upgrades the runners one at a time (runner/upgrade.ts). It also runs when the checkout was
   * already up to date so a rollout an earlier update left unfinished is retried (runners on the current version are
   * skipped). It must run in a fresh process from the updated checkout: this one still holds the modules it loaded
   * before the pull, which may refer to files the pull removed. Returns its exit code and the stdout it printed: each
   * runner a `RUNNER_UPGRADE_FAILED` or `RUNNER_POLICY_MISSING`/`RUNNER_POLICY_CHECK_FAILED` line names is listed as
   * failed in the summary (the exit code when no line names one), and a nonzero code makes the update exit 2.
   */
  readonly upgradeRunners?: () => Promise<{ readonly code: number; readonly output: string }>;
  /**
   * Migrates config.json (`dori setup --migrate`): removes keys it no longer reads and asks only keys never shown before.
   * Runs on UP_TO_DATE and, before the supervisor restart, on UPDATED. Like `upgradeRunners` it must run in a fresh process
   * from the updated checkout. Returns its exit code and the stdout it printed: the `SETUP_KEY_*` lines become the summary's
   * key changes and missing keys, and a nonzero code (2: required keys missing) makes the update exit 2.
   */
  readonly migrateConfig?: () => Promise<{ readonly code: number; readonly output: string }>;
  /** Installs the template over an outdated lane sandbox (lane-sandbox-install.ts); returns the line to log, if any. */
  readonly refreshLaneSandbox?: () => string | undefined;
  /** Installs the template over an outdated supervisor boot-prep script (boot-prep-install.ts); returns the line to log, if any. */
  readonly refreshBootPrep?: () => string | undefined;
};
export type UpdateOptions = {
  readonly packageDir: string;
  readonly branch: "main" | "dev";
  readonly force: boolean;
  /** The directory whose changes need the supervisor restarted (dori/ in the repo that holds it); the whole checkout when unset. */
  readonly codeDir?: string;
  /**
   * The unit that runs the supervisor (host-runtimes.ts supervisorUnit), dori-supervisor.service when unset. With
   * toodo.service the update also refreshes the core from the same checkout: `npm ci` when the root manifests changed,
   * a web build when the web app's sources did, a restart when the core changed, and otherwise a reload, which replaces
   * only the supervisor Worker.
   */
  readonly unit?: string;
  /**
   * Set when dori runs from the dori-src/ of a Toodo release (set up by `toodo init`), which has no git checkout:
   * the update installs the newest release (`branch` main) or prerelease (dev) of `releases` with its install script
   * (install.sh, install.ps1 on Windows), which replaces the bundle at `bundle`, Dori's source included, and restarts
   * Toodo's service.
   */
  readonly release?: { readonly bundle: string; readonly releases: string; readonly noService?: boolean };
};

/** The GitHub releases Toodo installs from (scripts/install.sh reads the same TOODO_RELEASE_URL). */
export const TOODO_RELEASES = "https://github.com/Dubusoft/toodo/releases";

/**
 * The release options of `dori update` when `root`, the directory that holds dori/, is a release bundle's dori-src/
 * rather than a checkout; else undefined.
 */
export const releaseInstallOf = (
  root: string, env: Readonly<Record<string, string | undefined>>, platform: string = process.platform,
): UpdateOptions["release"] => {
  const bundle = join(root, "..");
  if (existsSync(join(root, ".git")) || !existsSync(releaseBinary(bundle, platform))) return undefined;
  // toodo init picks a service unless told --no-service: an install that runs as a background process stays one.
  const installJson = join(toodoConfigDir(env.HOME || homedir(), (name) => env[name], platform), "install.json");
  const manager = existsSync(installJson) ? (JSON.parse(readFileSync(installJson, "utf8")) as { manager?: unknown }).manager : undefined;
  return { bundle, releases: env.TOODO_RELEASE_URL || TOODO_RELEASES, ...(manager === "process" ? { noService: true } : {}) };
};

class UpdateStop extends Error {}

const KEY_CHANGE = /^SETUP_KEY_(REMOVED|SET|UNSET) (\S+)/;
const KEY_PROBLEM = /^SETUP_KEY_(MISSING|INVALID) (\S+)/;
const RUNNER_UPGRADE_FAILED = /^RUNNER_UPGRADE_FAILED runner=(\S+)/gm;
const RUNNER_POLICY_FAILED = /^RUNNER_POLICY_(?:MISSING|CHECK_FAILED) runner=([^\s;]+)/gm;

/**
 * Updates the install checkout that holds `packageDir` to `origin/<branch>` (fast-forward only), keeping local changes
 * through a stash, runs `bun install` when the package manifest or lockfile changed, and restarts the supervisor when
 * `codeDir` changed (or `force`). Every outcome is
 * logged as one line; a finished run ends with `UPDATE_SUMMARY changed: ...; failed: ...`. Returns 1 when the update
 * stopped or the restarted supervisor is not active, 2 when it finished but a step failed (config migrate degraded, a
 * runner upgrade, a refresh or the restart command), else 0. A failed step never blocks the restart.
 */
export const updateInstall = async (d: UpdateDeps, o: UpdateOptions): Promise<number> => {
  const git = async (args: readonly string[], cwd = root): Promise<string> => {
    const r = await d.run(["git", ...args], { cwd, timeoutMs: 120_000 });
    if (r.code !== 0) throw new UpdateStop(`UPDATE_FAILED git ${args.join(" ")}: ${(r.err || r.out).split("\n")[0]}`);
    return r.out;
  };
  let root = o.packageDir;
  const changed: string[] = [];
  const failed: string[] = [];
  /** Logs the closing summary and returns the exit code for a finished run (`code` 1 when the supervisor is not active). */
  const finish = (code: number): number => {
    d.log(`UPDATE_SUMMARY changed: ${changed.join(", ") || "none"}; failed: ${failed.join(", ") || "none"}`);
    return code || (failed.length ? 2 : 0);
  };
  const refreshSandbox = (): void => {
    if (!d.refreshLaneSandbox) return;
    try { const line = d.refreshLaneSandbox(); if (line) { d.log(line); changed.push("lane sandbox"); } } catch (e) { d.log(`WARN lane sandbox: ${errText(e)}`); failed.push("lane sandbox"); }
  };
  const refreshBootPrep = (): void => {
    if (!d.refreshBootPrep) return;
    try { const line = d.refreshBootPrep(); if (line) { d.log(line); changed.push("boot prep"); } } catch (e) { d.log(`WARN boot prep: ${errText(e)}`); failed.push("boot prep"); }
  };
  const upgradeRunners = async (): Promise<void> => {
    if (!d.upgradeRunners) return;
    try {
      const r = await d.upgradeRunners();
      if (r.code === 0) return;
      const named = [
        ...[...r.output.matchAll(RUNNER_UPGRADE_FAILED)].map((m) => `runner ${m[1]} upgrade`),
        ...[...r.output.matchAll(RUNNER_POLICY_FAILED)].map((m) => `runner ${m[1]} config`),
      ];
      failed.push(...(named.length ? named : [`runners exit ${r.code}`]));
    } catch (e) { d.log(`WARN runners: ${errText(e)}`); failed.push("runners"); }
  };
  const migrateConfig = async (): Promise<void> => {
    if (!d.migrateConfig) return;
    try {
      const r = await d.migrateConfig();
      const problems: string[] = [];
      for (const line of r.output.split("\n")) {
        const c = KEY_CHANGE.exec(line);
        if (c) changed.push(`config ${c[2]} ${c[1]!.toLowerCase()}`);
        const p = KEY_PROBLEM.exec(line);
        if (p) problems.push(`${p[2]} ${p[1]!.toLowerCase()}`);
      }
      if (r.code !== 0) failed.push(`config migrate exit ${r.code}${problems.length ? ` (${problems.join(", ")})` : ""}`);
    } catch (e) { d.log(`WARN config migrate: ${errText(e)}`); failed.push("config migrate"); }
  };
  if (o.release) return updateRelease(d, o.branch, o.force, o.release, { finish, refreshSandbox, refreshBootPrep, migrateConfig, upgradeRunners, changed, failed });
  try {
    root = await git(["rev-parse", "--show-toplevel"], o.packageDir);
    await git(["fetch", "-q", "origin", o.branch]);
    const from = await git(["branch", "--show-current"]);
    const old = await git(["rev-parse", "HEAD"]);
    const stash = (await git(["status", "--porcelain", "--untracked-files=no"])) === "" ? undefined
      : (await git(["stash", "push", "-q", "-m", "dori-update"]), await git(["rev-parse", "stash@{0}"]));
    /** Puts the checkout back on the branch it was on with its local changes, then stops with `message`. */
    const abort = async (message: string): Promise<never> => {
      if ((await git(["rev-parse", "HEAD"])) !== old || (await git(["branch", "--show-current"])) !== from) await git(["checkout", "-q", from || old]);
      if (stash) await git(["stash", "pop", "-q"]);
      throw new UpdateStop(message);
    };
    if (from !== o.branch) {
      const r = await d.run(["git", "checkout", "-q", o.branch], { cwd: root });
      if (r.code !== 0) await abort(`UPDATE_FAILED cannot check out ${o.branch}: ${(r.err || r.out).split("\n")[0]}`);
      d.log(`BRANCH_SWITCH ${from || "(detached)"} -> ${o.branch}`);
    }
    const ff = await d.run(["git", "merge", "-q", "--ff-only", `origin/${o.branch}`], { cwd: root });
    if (ff.code !== 0) await abort(`UPDATE_NOT_FAST_FORWARD ${o.branch} has local commits not on origin/${o.branch}; nothing changed, reconcile it by hand in ${root}`);
    if (stash) {
      const pop = await d.run(["git", "stash", "pop", "-q"], { cwd: root });
      if (pop.code !== 0) {
        throw new UpdateStop(`UPDATE_STASH_CONFLICT local changes did not reapply on ${o.branch}; the stash is kept as ${stash.slice(0, 12)} (git stash list); resolve in ${root}; supervisor not restarted`);
      }
    }
    const now = await git(["rev-parse", "HEAD"]);
    const short = (sha: string) => sha.slice(0, 7);
    if (now !== old && (await git(["diff", "--name-only", old, now, "--", "package.json", "bun.lock"], o.packageDir)) !== "") {
      const install = await d.run(["bun", "install", "--frozen-lockfile"], { cwd: o.packageDir, timeoutMs: 600_000 });
      if (install.code !== 0) throw new UpdateStop(`UPDATE_FAILED bun install: ${(install.err || install.out).split("\n").at(-1)}; supervisor not restarted`);
      d.log(`DEPENDENCIES_INSTALLED ${o.packageDir}`);
      changed.push("dependencies");
    }
    if (now !== old) changed.unshift(`checkout ${short(old)}..${short(now)}`);
    const movedIn = async (paths: readonly string[]): Promise<boolean> => now !== old && (await git(["diff", "--name-only", old, now, "--", ...paths])) !== "";
    const unit = o.unit ?? SUPERVISOR_UNIT;
    const host = unit === HOST_UNIT;
    const codeMoved = await movedIn([o.codeDir ?? root]);
    const coreMoved = host && await movedIn(CORE_PATHS);
    const webMoved = host && await movedIn(WEB_PATHS);
    if (!codeMoved && !coreMoved && !webMoved && !o.force) {
      d.log(`UP_TO_DATE ${o.branch} ${short(now)}`);
      refreshSandbox();
      refreshBootPrep();
      await migrateConfig();
      await upgradeRunners();
      return finish(0);
    }
    if (host && (await movedIn(["package.json", "package-lock.json"]))) {
      const ci = await d.run(["npm", "ci", "--no-audit", "--no-fund"], { cwd: root, timeoutMs: 600_000 });
      if (ci.code !== 0) throw new UpdateStop(`UPDATE_FAILED npm ci: ${(ci.err || ci.out).split("\n").at(-1)}; ${unit} not restarted`);
      d.log(`DEPENDENCIES_INSTALLED ${root}`);
      changed.push("core dependencies");
    }
    if (webMoved) {
      const build = await d.run(["npx", "vite", "build"], { cwd: root, timeoutMs: 600_000 });
      if (build.code !== 0) throw new UpdateStop(`UPDATE_FAILED vite build: ${(build.err || build.out).split("\n").at(-1)}; ${unit} not restarted`);
      d.log(`WEB_BUILT ${join(root, "dist-web")}`);
      changed.push("web app");
    }
    refreshSandbox();
    refreshBootPrep();
    await migrateConfig();
    // toodo.service: a reload (SIGHUP) replaces only the supervisor Worker and leaves the core serving.
    const action = host && !coreMoved && !o.force ? "reload" : "restart";
    if (host && action === "reload" && !codeMoved) {
      d.log(`UPDATED ${o.branch} ${short(old)}..${short(now)} web app only; ${unit} left running`);
      await upgradeRunners();
      return finish(0);
    }
    const restart = await d.run(["systemctl", "--user", action, unit], { timeoutMs: 120_000 });
    if (restart.code !== 0) { d.log(`WARN systemctl ${action} ${unit}: ${(restart.err || restart.out).split("\n")[0]}`); failed.push(`supervisor ${action}`); }
    let state = "unknown";
    for (let i = 0; i < ACTIVE_POLLS; i++) {
      state = (await d.run(["systemctl", "--user", "is-active", unit], { timeoutMs: 10_000 })).out || "unknown";
      if (state !== "activating" && state !== "reloading") break;
      await d.sleep(ACTIVE_POLL_MS);
    }
    d.log(`UPDATED ${o.branch} ${short(old)}..${short(now)} supervisor=${state}${host ? ` (${unit} ${action === "reload" ? "reloaded the supervisor Worker" : "restarted"})` : ""}`);
    if (state !== "active") { failed.push(`supervisor=${state}`); return finish(1); }
    changed.push(action === "reload" ? "supervisor Worker reloaded" : host ? `${unit} restarted` : "supervisor restarted");
    await upgradeRunners();
    return finish(0);
  } catch (e) {
    if (!(e instanceof UpdateStop)) throw e;
    d.log(e.message);
    return 1;
  }
};

type UpdateSteps = {
  readonly finish: (code: number) => number;
  readonly refreshSandbox: () => void;
  readonly refreshBootPrep: () => void;
  readonly migrateConfig: () => Promise<void>;
  readonly upgradeRunners: () => Promise<void>;
  readonly changed: string[];
  readonly failed: string[];
};

/** The install script of a release that installs it on `platform`. */
const installerOf = (platform: string): string => (platform === "win32" ? "install.ps1" : "install.sh");

/**
 * The newest release tag (`main`) or prerelease tag too (`dev`, skipping one whose install script for this platform is
 * not uploaded yet: it is still being published) of `releases`, or undefined when none is found.
 */
const releaseTag = async (d: UpdateDeps, releases: string, branch: "main" | "dev", platform: string): Promise<string | undefined> => {
  const tag = /^v\d+\.\d+\.\d+(-dev\.\d+)?$/;
  if (branch === "main") {
    // GitHub redirects releases/latest to releases/tag/<tag> of the newest stable release.
    const r = await d.run(["curl", "-fsSL", "--retry", "3", "-o", platform === "win32" ? "NUL" : "/dev/null", "-w", "%{url_effective}", `${releases}/latest`], { timeoutMs: 60_000 });
    const found = r.code === 0 ? r.out.trim().split("/").at(-1) : undefined;
    return found && tag.test(found) ? found : undefined;
  }
  const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/?$/.exec(releases)?.[1];
  if (!repo) return undefined;
  const r = await d.run(["curl", "-fsSL", "--retry", "3", `https://api.github.com/repos/${repo}/releases?per_page=30`], { timeoutMs: 60_000 });
  if (r.code !== 0) return undefined;
  const list = JSON.parse(r.out) as readonly {
    readonly tag_name?: string;
    readonly draft?: boolean;
    readonly assets?: readonly { readonly name?: string; readonly state?: string }[];
  }[];
  return list.find((release) => !release.draft && release.tag_name !== undefined && tag.test(release.tag_name)
    && release.assets?.some((asset) => asset.name === installerOf(platform) && asset.state === "uploaded"))?.tag_name;
};

/** What a release update does from the new source once the bundle is current: the refreshes, config.json, the runners. */
const settle = async (s: UpdateSteps): Promise<number> => {
  s.refreshSandbox();
  s.refreshBootPrep();
  await s.migrateConfig();
  await s.upgradeRunners();
  return s.finish(0);
};

/**
 * Where npm's global prefix keeps packages and the package's bin on `platform`: POSIX has `<prefix>/lib/node_modules`
 * and `<prefix>/bin/toodo`, Windows has `<prefix>\node_modules` and the `<prefix>\toodo.cmd` shim.
 */
const npmLayoutOf = (prefix: string, platform: string): { readonly modules: string; readonly bin: string } =>
  platform === "win32"
    ? { modules: join(prefix, "node_modules"), bin: join(prefix, "toodo.cmd") }
    : { modules: join(prefix, "lib", "node_modules"), bin: join(prefix, "bin", "toodo") };

/**
 * The global npm prefix whose `@dubusoft/toodo` is `version`, i.e. the npm install `toodo init` copied this bundle from;
 * undefined when npm is missing or its global package is absent or another version (an install.sh install). The package
 * is looked up in the global node_modules of the platform's layout (npmLayoutOf): `<prefix>/lib/node_modules` on POSIX,
 * `<prefix>\node_modules` on Windows.
 */
export const npmPrefixOf = async (d: UpdateDeps, version: string): Promise<string | undefined> => {
  const r = await d.run(["npm", "prefix", "-g"], { timeoutMs: 30_000 });
  const prefix = r.code === 0 ? r.out.trim().split("\n")[0] : undefined;
  if (!prefix) return undefined;
  const manifest = join(npmLayoutOf(prefix, d.platform ?? process.platform).modules, ...PACKAGE.split("/"), "package.json");
  if (!existsSync(manifest)) return undefined;
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown }).version === version ? prefix : undefined;
};

/**
 * The release update of an npm install: installs the newest version of the npm dist-tag (`dev` for `branch` dev, else
 * `latest`) globally and runs its `toodo init`, as `toodo update` does, so the npm package and the bundle stay one
 * version. A dist-tag that is not newer than `current` installs nothing unless `force`.
 */
const updateNpm = async (
  d: UpdateDeps, branch: "main" | "dev", force: boolean, current: string, prefix: string, noService: boolean, s: UpdateSteps,
): Promise<number> => {
  const tag = branch === "dev" ? "dev" : "latest";
  const viewed = await d.run(["npm", "view", `${PACKAGE}@${tag}`, "version"], { timeoutMs: 60_000 });
  const target = viewed.code === 0 ? viewed.out.trim() : "";
  if (compareVersions(target, current) === null) {
    d.log(`UPDATE_FAILED npm view ${PACKAGE}@${tag} version: ${(viewed.err || viewed.out).trim().split("\n")[0] || "no version"}`);
    return 1;
  }
  if (!force && (compareVersions(target, current) ?? 0) <= 0) {
    d.log(`UP_TO_DATE npm ${PACKAGE}@${current}${target === current ? "" : ` (${tag} is ${target})`}`);
    return settle(s);
  }
  const spec = `${PACKAGE}@${target}`;
  const installed = await d.run(["npm", "install", "-g", spec], { timeoutMs: 600_000 });
  if (installed.code !== 0) {
    d.log(`UPDATE_FAILED npm install -g ${spec} exited ${installed.code}: ${(installed.err || installed.out).trim().split("\n").at(-1)}`);
    return 1;
  }
  const init = await d.run([npmLayoutOf(prefix, d.platform ?? process.platform).bin, "init", ...(noService ? ["--no-service"] : [])], { timeoutMs: 1_800_000 });
  for (const line of `${init.out}${init.err}`.trim().split("\n").slice(-12)) d.log(`  ${line}`);
  if (init.code !== 0) { d.log(`UPDATE_FAILED toodo init of ${spec} exited ${init.code}`); return 1; }
  d.log(`UPDATED release v${current} -> v${target}`);
  s.changed.push(`release v${current}..v${target}`);
  return settle(s);
};

/**
 * `dori update` of a release install. An npm install (npmPrefixOf) updates through npm (updateNpm). Otherwise, when
 * `releases` has a newer tag than the bundle's `toodo --version` (or `force`), it runs that release's install script
 * (install.sh, or install.ps1 in Windows PowerShell on Windows), which installs (Dori included) the bundle over the old
 * one and restarts the service with the new supervisor; then migrates config.json and upgrades the runners from the new
 * source, as a checkout does. On Windows the script's `toodo init` runs from the release it unpacked in the temp
 * directory, outside the bundle it replaces: it ends the logon task and the processes of the old toodo.exe, replaces
 * the bundle, and starts the task again, keeping the address and data directory install.json records.
 */
const updateRelease = async (
  d: UpdateDeps, branch: "main" | "dev", force: boolean, release: NonNullable<UpdateOptions["release"]>, s: UpdateSteps,
): Promise<number> => {
  const platform = d.platform ?? process.platform;
  const current = await toodoVersion(d.run, release.bundle, platform);
  if (current === undefined) { d.log(`UPDATE_FAILED ${releaseBinary(release.bundle, platform)} --version printed no version`); return 1; }
  const prefix = await npmPrefixOf(d, current);
  if (prefix !== undefined) return updateNpm(d, branch, force, current, prefix, release.noService === true, s);
  const tag = await releaseTag(d, release.releases, branch, platform);
  if (tag === undefined) { d.log(`UPDATE_FAILED found no ${branch === "dev" ? "release or prerelease" : "release"} at ${release.releases}`); return 1; }
  if (tag === `v${current}` && !force) {
    d.log(`UP_TO_DATE release ${tag}`);
    return settle(s);
  }
  const work = mkdtempSync(join(tmpdir(), "dori-update-"));
  try {
    const installer = installerOf(platform);
    const script = join(work, installer);
    const got = await d.run(["curl", "-fsSL", "--retry", "3", "-o", script, `${release.releases}/download/${tag}/${installer}`], { timeoutMs: 120_000 });
    if (got.code !== 0) { d.log(`UPDATE_FAILED downloading ${installer} of ${tag}: ${(got.err || got.out).split("\n")[0]}`); return 1; }
    const argv = platform === "win32"
      // A script file Windows PowerShell runs only past the execution policy; it never calls exit, so a failure is a
      // terminating error, which -File turns into exit 1.
      ? ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Version", tag, ...(release.noService ? ["-NoService"] : [])]
      : ["bash", script, "--version", tag, ...(release.noService ? ["--no-service"] : [])];
    const installed = await d.run(argv, { cwd: work, timeoutMs: 1_800_000 });
    for (const line of `${installed.out}${installed.err}`.trim().split("\n").slice(-12)) d.log(`  ${line}`);
    if (installed.code !== 0) { d.log(`UPDATE_FAILED ${installer} of ${tag} exited ${installed.code}`); return 1; }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  d.log(`UPDATED release v${current} -> ${tag}`);
  s.changed.push(`release v${current}..${tag}`);
  return settle(s);
};

