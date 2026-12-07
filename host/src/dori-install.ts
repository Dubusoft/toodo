// Dori on a release install, which `toodo init` sets up with Toodo. The release bundle carries Dori's source as dori-src/
// (scripts/stage-dori.ts); this installs what that source runs with and connects it to the server:
// - bun of the version the toodo binary embeds, from bun's GitHub release checked against its SHASUMS256.txt, into
//   ~/.local/lib/toodo-bun: Dori's CLI and its dependencies need a bun, and the toodo binary is none
// - hc and omo with their own installers, at least the versions below; neither is shipped with Toodo
// - Dori's dependencies in dori-src, the `dori` command in ~/.local/bin and the dori-mode skill in ~/.agents/skills
// - this server's MCP endpoint in omo's mcp.json, so the lead and the lanes reach Toodo with no setup of their own
// On Windows the home is %USERPROFILE%, hc and omo come from their install.ps1, `dori` is a dori.cmd (an unsigned
// .ps1 is refused under an AllSigned policy), and the local runner's host sampler goes to <runner dir>\bin\runner-sample.ps1.
// No link is made there: a junction a standard user creates can be refused as an untrusted mount point, and a symlink
// needs a privilege. Dori's dependencies are moved to dori-src\node_modules instead, which every file in dori-src
// resolves from, and the skill is not linked (the lead reads it from the release, LEAD_SKILL in its prompt).
// `toodo uninstall` takes these out again with removeDori and unregisterMcp, except hc and omo, which other programs use too.
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveToodoHome } from "../../server/src/home/root.ts";
import type { Deps } from "./install/lifecycle.ts";
import { homeOf } from "./install/paths.ts";
import { protectWindowsDir } from "./install/task-windows.ts";

/** The directory of a release bundle that holds Dori's source, laid out as in the repository. */
export const DORI_SRC = "dori-src";
/** The hc and omo versions a Dori install brings: an older or missing one is installed at this version. */
export const HC_VERSION = "0.1.22";
export const OMO_VERSION = "5.1.84";
const HC_INSTALL_URL = "https://releases.herdr.dev/core/install.sh";
const OMO_INSTALL_URL = "https://get.omo.dev/install.sh";
const HC_WINDOWS_INSTALL_URL = "https://releases.herdr.dev/core/install.ps1";
const OMO_WINDOWS_INSTALL_URL = "https://get.omo.dev/install.ps1";
const BUN_RELEASES = "https://github.com/oven-sh/bun/releases/download";
const MARKER = "# Written by toodo init; run toodo init again to change it.";

/** What the service of an install with Dori runs with: the bun for Dori's CLI and the PATH its tools are found on. */
export type DoriSetup = { readonly bun: string; readonly path: string };

const skillDir = (lib: string): string => join(lib, DORI_SRC, "dori", "skills", "dori-mode");
const windowsOf = (d: Deps): boolean => d.platform === "win32";
/** Dori's CLI in the release in `lib`, run with the install's bun. */
export const doriCli = (lib: string): string => join(skillDir(lib), "scripts", "src", "cli.ts");
/** Where Dori's bun is installed: Toodo's own, so it never replaces a bun the user installed. */
const bunDir = (home: string): string => join(home, ".local", "lib", "toodo-bun");
const doriCommand = (home: string, windows = false): string => join(home, ".local", "bin", windows ? "dori.cmd" : "dori");
const hcDir = (d: Deps, home: string): string => join(d.env.LOCALAPPDATA || join(home, "AppData", "Local"), "Programs", "herdr-core");
/**
 * Where a tool's installer puts it: ~/.local/bin, except hc on Windows, whose installer writes herdr-core.exe to hcDir
 * with an hc.exe beside it only when no hc was on the PATH.
 */
const toolPath = (d: Deps, home: string, name: string): string => {
  if (!windowsOf(d)) return join(home, ".local", "bin", name);
  if (name !== "hc") return join(home, ".local", "bin", `${name}.exe`);
  return ["hc.exe", "herdr-core.exe"].map((exe) => join(hcDir(d, home), exe)).find(existsSync) ?? join(hcDir(d, home), "hc.exe");
};

const skillLink = (home: string): string => join(home, ".agents", "skills", "dori-mode");
const mcpFile = (home: string): string => join(home, ".omo", "agent", "mcp.json");

/** The version `<name> --version` printed first (`hc 0.1.22`, `omo 5.1.84 (engine ...)`), or undefined. */
export const reportedVersion = (out: string, name: string): string | undefined =>
  new RegExp(`^${name} (\\d+\\.\\d+\\.\\d+)`).exec(out.trim())?.[1];

export const atLeast = (version: string, min: string): boolean => {
  const have = version.split(".").map(Number);
  const want = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (have[i] !== want[i]) return (have[i] ?? 0) > (want[i] ?? 0);
  return true;
};

/** bun's release asset for a machine; x64 takes the baseline build, as the toodo binary does (scripts/build-binary.sh). */
export const bunAsset = (platform: string, arch: string, musl: boolean): string => {
  if (platform === "win32") {
    if (arch !== "x64") throw new Error(`Dori runs on Windows on x64 only (hc has no other build), not ${arch}`);
    return "bun-windows-x64-baseline";
  }
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x64" : undefined;
  if ((platform !== "linux" && platform !== "darwin") || cpu === undefined) throw new Error(`Dori runs on Linux, macOS and Windows on x64 (and arm64 outside Windows), not ${platform} ${arch}`);
  return `bun-${platform}-${cpu}${platform === "linux" && musl ? "-musl" : ""}${cpu === "x64" ? "-baseline" : ""}`;
};

const isMusl = (): boolean => existsSync("/lib") && readdirSync("/lib").some((name) => name.startsWith("ld-musl-"));

const must = async (d: Deps, argv: readonly string[], what: string): Promise<string> => {
  const ran = await d.run(argv);
  if (ran.code !== 0) throw new Error(`${what} failed (exit ${ran.code}): ${ran.out.trim().split("\n").slice(-5).join("\n")}`);
  return ran.out;
};

const shellWord = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Installs bun `version` into ~/.local/lib/toodo-bun unless it is there; returns its path. On Windows a running bun.exe
 * cannot be replaced but can be renamed, and `dori update` runs on this bun when it runs the new release's `toodo init`,
 * so the old one is moved aside to bun.exe.old-<time> first and the path stays bin\bun.exe.
 */
export const installBun = async (d: Deps, home: string, version: string, asset: string): Promise<string> => {
  const dir = bunDir(home);
  const exe = windowsOf(d) ? "bun.exe" : "bun";
  const bun = join(dir, "bin", exe);
  if (windowsOf(d) && existsSync(dirname(bun))) {
    for (const name of readdirSync(dirname(bun))) {
      if (!name.startsWith(`${exe}.old-`)) continue;
      try {
        rmSync(join(dirname(bun), name));
      } catch {
        // Expected: a bun moved aside by an earlier install can still be running, and Windows refuses to delete a running image; a later install removes it.
      }
    }
  }
  if ((await d.run([bun, "--version"])).out.trim() === version) return bun;
  d.log(`Installing bun ${version} (${asset}) for Dori to ${dir}`);
  const work = `${dir}.download`;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    const zip = `${asset}.zip`;
    for (const file of [zip, "SHASUMS256.txt"]) {
      await must(d, ["curl", "-fsSL", "--retry", "3", "-o", join(work, file), `${BUN_RELEASES}/bun-v${version}/${file}`], `downloading ${file} of bun ${version}`);
    }
    const expected = readFileSync(join(work, "SHASUMS256.txt"), "utf8").split("\n")
      .map((line) => line.trim().split(/\s+/)).find(([, name]) => name === zip)?.[0];
    if (expected === undefined) throw new Error(`the SHASUMS256.txt of bun ${version} lists no ${zip}`);
    const actual = new Bun.CryptoHasher("sha256").update(readFileSync(join(work, zip))).digest("hex");
    if (actual !== expected) throw new Error(`SHA-256 mismatch for ${zip} of bun ${version}; nothing was installed`);
    // Windows has no unzip; its tar (bsdtar, in System32 since Windows 10 1803) reads a zip.
    await must(d, windowsOf(d) ? ["tar", "-xf", join(work, zip), "-C", work] : ["unzip", "-q", "-o", join(work, zip), "-d", work], `unpacking ${zip}${windowsOf(d) ? "" : " (needs unzip)"}`);
    mkdirSync(dirname(bun), { recursive: true });
    const aside = `${bun}.old-${Date.now()}`;
    const moved = windowsOf(d) && existsSync(bun);
    if (moved) renameSync(bun, aside);
    try {
      renameSync(join(work, asset, exe), bun);
    } catch (error) {
      if (moved) renameSync(aside, bun);
      throw error;
    }
    if (!windowsOf(d)) chmodSync(bun, 0o755);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const reported = (await d.run([bun, "--version"])).out.trim();
  if (reported !== version) throw new Error(`${bun} --version printed ${JSON.stringify(reported)}, expected ${version}`);
  return bun;
};

/** Installs `name` with its own installer (`installer`) unless toolPath has `min` or newer; returns the version there. */
export const installTool = async (d: Deps, home: string, name: string, min: string, installer: readonly string[]): Promise<string> => {
  const installed = async () => reportedVersion((await d.run([toolPath(d, home, name), "--version"])).out, name);
  const found = await installed();
  if (found !== undefined && atLeast(found, min)) {
    d.log(`${name} ${found} is installed`);
    return found;
  }
  d.log(found === undefined ? `Installing ${name} ${min}` : `Updating ${name} ${found} to ${min}`);
  await must(d, installer, `the ${name} installer`);
  const reported = await installed();
  if (reported === undefined || !atLeast(reported, min)) {
    throw new Error(`${toolPath(d, home, name)} reports ${reported ?? "no version"} after its installer ran, expected ${min} or newer`);
  }
  return reported;
};

/** The argv that runs a PowerShell `script` (Windows PowerShell 5.1, whatever the execution policy). */
const powershell = (script: string): string[] => ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script];

/** The `dori` command: a POSIX script, or on Windows a dori.cmd; both run Dori's CLI with the install's bun. */
const doriCommandText = (windows: boolean, bun: string, cli: string): string => windows
  ? `@echo off\r\nrem ${MARKER}\r\n"${bun}" "${cli}" %*\r\n`
  : `#!/bin/sh\n${MARKER}\nexec ${shellWord(bun)} ${shellWord(cli)} "$@"\n`;

/** Writes `path` unless something toodo init did not write is there; returns whether it did. */
const writeOwned = (d: Deps, path: string, text: string, mode: number): boolean => {
  if (existsSync(path) && !readFileSync(path, "utf8").includes(MARKER)) {
    d.log(`${path} was not written by toodo init; left it as it is`);
    return false;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text, { mode });
  renameSync(`${path}.tmp`, path);
  return true;
};

/** The package name Dori's CLI has in a checkout (dori-mode, or dori/ of this repository), as `bun link` registers it. */
const CHECKOUT_PACKAGE = "dori-mode-scripts";

/**
 * Removes the `dori` that `bun link` put in bun's bin directory for a checkout (the standalone dori-mode installer, or
 * dori/install.sh), with its registration: that directory often comes before ~/.local/bin on PATH, so the shell would
 * keep running the checkout's dori instead of `command`. The checkout itself is left alone.
 */
const unlinkCheckoutDori = (d: Deps, home: string, command: string): void => {
  const bunHome = d.env.BUN_INSTALL || join(home, ".bun");
  const linked = join(bunHome, "bin", "dori");
  if (!lstatSync(linked, { throwIfNoEntry: false })?.isSymbolicLink() || !readlinkSync(linked).includes(`/node_modules/${CHECKOUT_PACKAGE}/`)) return;
  rmSync(linked);
  const registered = join(bunHome, "install", "global", "node_modules", CHECKOUT_PACKAGE);
  if (lstatSync(registered, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(registered);
  d.log(`Removed ${linked}, the dori a checkout linked with bun link; ${command} is Dori's command now`);
};

/**
 * Sets Dori up for the bundle copied to `lib`: bun, hc, omo, Dori's dependencies, the `dori` command and the skill.
 * Returns what the service runs Dori with.
 */
export const installDori = async (d: Deps, lib: string): Promise<DoriSetup> => {
  const home = homeOf(d.env);
  const windows = windowsOf(d);
  const scripts = join(skillDir(lib), "scripts");
  if (!existsSync(join(scripts, "package.json"))) throw new Error(`this release carries no Dori (${scripts} is missing)`);
  if ((await d.run(["git", "--version"])).code !== 0) throw new Error("Dori needs git on PATH; install it and run toodo init again");
  const bun = await installBun(d, home, Bun.version, bunAsset(d.platform, process.arch, isMusl()));
  await installTool(d, home, "hc", HC_VERSION, windows
    ? powershell(`irm ${HC_WINDOWS_INSTALL_URL} | iex`)
    : ["sh", "-c", `curl -fsSL ${HC_INSTALL_URL} | HC_VERSION=${HC_VERSION} sh`]);
  await installTool(d, home, "omo", OMO_VERSION, windows
    ? powershell(`irm ${OMO_WINDOWS_INSTALL_URL} | iex`)
    : ["sh", "-c", `curl -fsSL ${OMO_INSTALL_URL} | bash -s -- ${OMO_VERSION}`]);
  // The files from outside dori/ that Dori runs (the relay's src/lib/relay) import its dependencies too, from here.
  const modules = join(lib, DORI_SRC, "node_modules");
  const present = lstatSync(modules, { throwIfNoEntry: false });
  if (windows && present) rmSync(modules, { recursive: !present.isSymbolicLink(), force: true });
  d.log("Installing Dori's dependencies");
  await must(d, [bun, "install", "--cwd", scripts, "--frozen-lockfile", "--production"], "bun install of Dori's dependencies");
  if (windows) renameSync(join(scripts, "node_modules"), modules);
  else if (!present) symlinkSync(join(scripts, "node_modules"), modules);
  const cli = join(scripts, "src", "cli.ts");
  const command = doriCommand(home, windows);
  if (writeOwned(d, command, doriCommandText(windows, bun, cli), 0o755)) d.log(`Linked ${command}`);
  if (!windows) unlinkCheckoutDori(d, home, command);
  const skill = skillLink(home);
  if (!windows && existsSync(skill) && !lstatSync(skill).isSymbolicLink()) {
    d.log(`${skill} exists and is not a link; left it as it is`);
  } else if (!windows) {
    mkdirSync(dirname(skill), { recursive: true });
    rmSync(skill, { force: true });
    symlinkSync(skillDir(lib), skill);
  }
  // The supervisor runs the local runner, which refuses a runner directory others can reach (RUNNER_DIR_UNSAFE: on
  // Windows a DACL that is not protected and limited to the user, SYSTEM and Administrators), and whose host guard
  // samples this machine with the runner's sampler (dori-mode host-guard.ts); a runner install would do both.
  if (windows) {
    const runner = resolveToodoHome(home, (name) => d.env[name]).runner;
    mkdirSync(join(runner, "bin"), { recursive: true });
    await protectWindowsDir(d, runner);
    copyFileSync(join(scripts, "templates", "runner-sample.ps1"), join(runner, "bin", "runner-sample.ps1"));
  }
  const separator = windows ? ";" : ":";
  const inherited = d.env.PATH ?? (windows ? "" : "/usr/local/bin:/usr/bin:/bin");
  const path = [dirname(bun), join(home, ".local", "bin"), ...(windows ? [hcDir(d, home)] : []), ...inherited.split(separator)]
    .filter((dir, i, all) => dir !== "" && all.indexOf(dir) === i).join(separator);
  // `dori setup --yes` writes ~/.dori/config.json (kept stored values, defaults for the rest) and the lead's folder; the
  // web app shows Dori's settings once that file exists. It ends with `dori doctor`, whose summary line is passed on
  // with each failed check and its fix, so what fails shows without running dori doctor.
  const ran = await d.run([bun, cli, "setup", "--yes"], { PATH: path });
  if (ran.code !== 0) throw new Error(`dori setup --yes failed (exit ${ran.code}): ${ran.out.trim().split("\n").slice(-5).join("\n")}`);
  const setup = ran.out.split("\n");
  const doctor = setup.find((line) => line.startsWith("DOCTOR ok="));
  if (doctor) {
    d.log(`Dori's checks: ${doctor.slice("DOCTOR ".length)} (run dori doctor for each one and its fix)`);
    setup.forEach((line, i) => {
      if (!line.startsWith("FAIL ")) return;
      d.log(`  ${line.trimEnd()}`);
      const fix = setup[i + 1];
      if (fix?.startsWith("     fix: ")) d.log(`  ${fix.trimEnd()}`);
    });
  }
  return { bun, path };
};

/**
 * Adds this server's MCP endpoint to omo's mcp.json as `toodo`, with the MCP token of `dataDir`, keeping every other
 * server there. Returns the file, or undefined when the server has written no MCP token yet.
 */
export const registerMcp = (d: Deps, base: string, dataDir: string): string | undefined => {
  const home = homeOf(d.env);
  const tokenFile = join(dataDir, "mcp-token");
  if (!existsSync(tokenFile)) return undefined;
  const file = mcpFile(home);
  const config = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as { mcpServers?: Record<string, unknown> };
  const previous = config.mcpServers?.toodo as { url?: unknown } | undefined;
  const url = `${base}/mcp`;
  if (previous && previous.url !== url) d.log(`omo's MCP server toodo pointed at ${String(previous.url)}; it is ${url} now`);
  const next = { ...config, mcpServers: { ...config.mcpServers, toodo: { type: "http", url, headers: { Authorization: `Bearer ${readFileSync(tokenFile, "utf8").trim()}` } } } };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return file;
};

/**
 * Removes the MCP server `toodo` from omo's mcp.json when it points at `base`, keeping every other server there; a file
 * left with nothing else, as registerMcp creates it, goes too. Returns the file, or undefined when it held no such server.
 */
export const unregisterMcp = (home: string, base: string): string | undefined => {
  const file = mcpFile(home);
  if (!existsSync(file)) return undefined;
  const config = JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: Record<string, unknown> };
  const { toodo, ...others } = config.mcpServers ?? {};
  if ((toodo as { url?: unknown } | undefined)?.url !== `${base}/mcp`) return undefined;
  if (Object.keys(others).length === 0 && Object.keys(config).every((key) => key === "mcpServers")) {
    rmSync(file);
    return file;
  }
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ ...config, mcpServers: others }, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return file;
};

/**
 * Undoes installDori for the bundle in `lib`: removes Toodo's bun, the `dori` command toodo init wrote, and the link of
 * the dori-mode skill into the bundle. hc, omo, and their files stay, as other programs use them too; Dori's settings
 * and state in ~/.dori are data, which only `toodo uninstall --purge` deletes. Returns the paths it removed.
 */
export const removeDori = (home: string, lib: string): string[] => {
  const removed: string[] = [];
  if (existsSync(bunDir(home))) {
    rmSync(bunDir(home), { recursive: true, force: true });
    removed.push(bunDir(home));
  }
  for (const command of [doriCommand(home), doriCommand(home, true)]) {
    if (existsSync(command) && readFileSync(command, "utf8").includes(MARKER)) {
      rmSync(command);
      removed.push(command);
    }
  }
  const skill = skillLink(home);
  if (lstatSync(skill, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(skill) === skillDir(lib)) {
    rmSync(skill);
    removed.push(skill);
  }
  return removed;
};
