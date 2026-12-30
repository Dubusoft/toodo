import { existsSync, readFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

import { RUNNER_DIR_SH } from "../../../../../server/src/home/root.ts";
import { refreshInstalledScript } from "./boot-prep-install.ts";
import { compatLinkParents } from "./runner/policy.ts";

export const LANE_SANDBOX_TEMPLATE = fileURLToPath(new URL("../templates/lane-sandbox.sh", import.meta.url));
/** The macOS (Seatbelt) wrapper `dori runner install` puts on a Mac runner; same inputs as the Linux one. */
export const LANE_SANDBOX_MACOS_TEMPLATE = fileURLToPath(new URL("../templates/lane-sandbox-macos.sh", import.meta.url));

export const installedLaneSandbox = (home: string): string => join(home, ".local", "bin", "lane-sandbox");

/** Older server data under the home still holds keys that can authorize unsandboxed work. */
export const LEGACY_SERVER_DENY: readonly string[] = [".local/share/toodo-server"];

/**
 * What no lane may read in the Toodo root, relative to it: the host environment written at install, Dori's secrets,
 * its supervisor state (tokens in lane state; review-inputs aside, which each template re-opens), the server's data
 * (database, push and gateway keys) and the migration backups (copies of env and secrets). Both templates hide them
 * under the resolved root (ROOT_CREDENTIALS in their ROOT block) and `dori doctor` probes them there.
 */
export const ROOT_DENY: readonly string[] = ["env", "secrets", "state", "data", "backup"];

/**
 * What no lane may read in the root's runner dir, relative to it (including globs): the runner's keys,
 * its relay key, a secrets or browser store left there, its sockets (the lane socket, sock/lane.d, is re-opened by each
 * template), its state and outbox (command and event bodies) with the bodies moved out of them, and every lane's token
 * (a lane's own, DORI_LANE_TOKEN_FILE, is re-opened). The rest of the runner dir (other lanes' briefs and dirs, logs,
 * bin) is readable. Both templates hide these under the resolved runner dir (RUNNER_CREDENTIALS in their ROOT block).
 */
export const RUNNER_DENY: readonly string[] = ["keys", "relay", "secrets", "browser", "sock", "bodies", "state.sqlite*", "outbox.sqlite*", "briefs/*.token"];

const LEGACY_SERVER_BLOCK = /^# BEGIN LEGACY_SERVER\b.*\n[\s\S]*?^# END LEGACY_SERVER$/m;
const ROOT_BLOCK = /^# BEGIN ROOT\b.*\n[\s\S]*?^# END ROOT$/m;

/** `name="<list>"`: `list` as one space-separated shell string, wrapped under 120 columns. */
const shellList = (name: string, list: readonly string[]): string[] => {
  const lines: string[] = [];
  let line = `${name}="`;
  for (const p of list) {
    if (/[\s"'$`\\]/.test(p)) throw new Error(`${name} entry ${p} is not a plain path or glob`);
    if (line.length + p.length + 1 > 118) { lines.push(line.trimEnd()); line = "  "; }
    line += `${p} `;
  }
  lines.push(`${line.trimEnd()}"`);
  return lines;
};

const legacyServerBlock = (): string => [
  "# BEGIN LEGACY_SERVER (rendered from LEGACY_SERVER_DENY in src/lane-sandbox-install.ts; edit the list there)",
  ...shellList("LEGACY_SERVER", LEGACY_SERVER_DENY),
  "# END LEGACY_SERVER",
].join("\n");

/**
 * The ROOT block of a template: the Toodo root as the runner resolves it (T, RUNNER_DIR_SH), what no lane reads in it
 * (ROOT_DENY) and in its runner dir (RUNNER_DENY), and paths excluded from git common directory grants.
 */
const rootBlock = (): string => [
  "# BEGIN ROOT (rendered from ROOT_DENY, RUNNER_DENY and compatLinkParents in src/lane-sandbox-install.ts; edit them there)",
  RUNNER_DIR_SH,
  ...shellList("ROOT_CREDENTIALS", ROOT_DENY),
  ...shellList("RUNNER_CREDENTIALS", RUNNER_DENY),
  `LINK_PARENTS=(${compatLinkParents("$HOME", posix).map((p) => `"${p}"`).join(" ")})`,
  "# END ROOT",
].join("\n");

/** The lane sandbox script installed from `template`: the template with its LEGACY_SERVER and ROOT blocks rendered. */
export const laneSandboxScript = (template: string): string =>
  renderLaneSandbox(readFileSync(template, "utf8"), template);

/** Shares rendering with the standalone runner, where the template text is embedded in its bundle. */
const renderLaneSandbox = (text: string, name: string): string => {
  if (!LEGACY_SERVER_BLOCK.test(text)) throw new Error(`${name} has no "# BEGIN LEGACY_SERVER" ... "# END LEGACY_SERVER" block`);
  if (!ROOT_BLOCK.test(text)) throw new Error(`${name} has no "# BEGIN ROOT" ... "# END ROOT" block`);
  return text.replace(LEGACY_SERVER_BLOCK, legacyServerBlock()).replace(ROOT_BLOCK, rootBlock());
};

/**
 * Replaces an installed `~/.local/bin/lane-sandbox` that differs from the template with the template, keeping the old
 * copy as `lane-sandbox.bak`, so new lanes get the template's mounts (their own lane token and the runner socket). The new
 * file is renamed into place, so a lane whose shell is still reading the old script keeps its own inode. A missing install
 * is left missing: launch then refuses local lanes (SANDBOX_MISSING) and `dori doctor` reports it. Returns the line to log, if any.
 */
export const refreshLaneSandbox = (home: string, template?: string, platform: NodeJS.Platform = process.platform): string | undefined => {
  template ??= platform === "darwin" ? LANE_SANDBOX_MACOS_TEMPLATE : LANE_SANDBOX_TEMPLATE;
  const installed = installedLaneSandbox(home);
  if (!existsSync(installed)) return undefined;
  const want = Buffer.from(laneSandboxScript(template));
  if (!refreshInstalledScript(installed, want)) return undefined;
  return `LANE_SANDBOX_UPDATED ${installed} from templates/${basename(template)}; the previous copy is ${installed}.bak`;
};
