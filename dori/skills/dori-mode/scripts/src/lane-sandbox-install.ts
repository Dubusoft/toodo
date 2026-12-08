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

/**
 * Credential stores and secrets under $HOME no lane may read, files and directories alike: the one list both lane
 * sandbox templates hide (rendered into their CREDENTIALS block by laneSandboxScript) and `dori doctor` probes. A lane
 * reads everything else the host user can (writes are a separate, narrower set). A lane
 * gets GH_TOKEN and GITHUB_TOKEN through its environment at launch (dori secret env) and every other credential
 * only through dori secret exec. An entry may be a glob (* and ? within one path component, [...] a
 * class): Linux hides each existing match, macOS refuses every path it matches. Paths that need a subtree hidden with parts of it re-opened
 * (~/.ssh, the root's state) are handled by each template itself, not listed here. What the Toodo root holds is
 * in ROOT_DENY and what its runner dir holds in RUNNER_DENY: the root need not be under $HOME.
 */
export const CREDENTIAL_DENY: readonly string[] = [
  ".secrets",
  // cloud
  ".aws", ".azure", ".oci", ".kube", ".config/gcloud", ".config/doctl", ".config/hcloud", ".config/flyctl", ".config/helm",
  ".config/cloudflare", ".cloudflared",
  ".terraform.d/credentials.tfrc.json", ".vault-token",
  // docker and containers
  ".docker/config.json", ".config/containers/auth.json",
  // gpg, keyrings and password managers
  ".gnupg", ".password-store", ".local/share/keyrings", ".local/share/gnome-keyring", ".local/share/kwalletd", ".config/age", ".age",
  ".config/sops", ".config/Bitwarden", ".config/keepassxc", ".config/1Password",
  // git hosts and package registries
  ".git-credentials", ".netrc", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".m2/settings.xml",
  ".gradle/gradle.properties", ".config/composer/auth.json", ".yarnrc", ".yarnrc.yml", ".pnpmrc", ".npmrc", ".config/pnpm/auth.ini", ".config/glab-cli",
  ".nuget/NuGet", ".config/gh/hosts.yml",
  // toodo's server tokens
  ".local/share/toodo-server",
  // browser and chat app profiles
  ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge", ".config/discord", ".config/Slack",
  ".config/Signal", ".local/share/TelegramDesktop", ".config/Code/User/globalStorage", ".vscode", ".vscode-server",
  // shell and REPL history
  ".*_history", ".lesshst",
];

/**
 * What no lane may read in the Toodo root, relative to it: the host environment written at install, Dori's secrets,
 * its supervisor state (tokens in lane state; review-inputs aside, which each template re-opens), the server's data
 * (database, push and gateway keys) and the migration backups (copies of env and secrets). Both templates hide them
 * under the resolved root (ROOT_CREDENTIALS in their ROOT block) and `dori doctor` probes them there.
 */
export const ROOT_DENY: readonly string[] = ["env", "secrets", "state", "data", "backup"];

/**
 * What no lane may read in the root's runner dir, relative to it (globs as in CREDENTIAL_DENY): the runner's keys,
 * its relay key, a secrets or browser store left there, its sockets (the lane socket, sock/lane.d, is re-opened by each
 * template), its state and outbox (command and event bodies) with the bodies moved out of them, and every lane's token
 * (a lane's own, DORI_LANE_TOKEN_FILE, is re-opened). The rest of the runner dir (other lanes' briefs and dirs, logs,
 * bin) is readable. Both templates hide these under the resolved runner dir (RUNNER_CREDENTIALS in their ROOT block).
 */
export const RUNNER_DENY: readonly string[] = ["keys", "relay", "secrets", "browser", "sock", "bodies", "state.sqlite*", "outbox.sqlite*", "briefs/*.token"];

const CREDENTIALS_BLOCK = /^# BEGIN CREDENTIALS\b.*\n[\s\S]*?^# END CREDENTIALS$/m;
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

/** The CREDENTIALS block of a template: CREDENTIAL_DENY as one space-separated shell string. */
const credentialsBlock = (): string =>
  ["# BEGIN CREDENTIALS (rendered from CREDENTIAL_DENY in src/lane-sandbox-install.ts; edit the list there)", ...shellList("CREDENTIALS", CREDENTIAL_DENY), "# END CREDENTIALS"].join("\n");

/**
 * The ROOT block of a template: the Toodo root as the runner resolves it (T, RUNNER_DIR_SH), what no lane reads in it
 * (ROOT_DENY) and in its runner dir (RUNNER_DENY), and the directories that will hold the move's compatibility links (compatLinkParents), none of which a
 * lane may get writable.
 */
const rootBlock = (): string => [
  "# BEGIN ROOT (rendered from ROOT_DENY, RUNNER_DENY and compatLinkParents in src/lane-sandbox-install.ts; edit them there)",
  RUNNER_DIR_SH,
  ...shellList("ROOT_CREDENTIALS", ROOT_DENY),
  ...shellList("RUNNER_CREDENTIALS", RUNNER_DENY),
  `LINK_PARENTS=(${compatLinkParents("$HOME", posix).map((p) => `"${p}"`).join(" ")})`,
  "# END ROOT",
].join("\n");

/** The lane sandbox script installed from `template`: the template with its CREDENTIALS and ROOT blocks rendered. */
export const laneSandboxScript = (template: string): string =>
  renderLaneSandbox(readFileSync(template, "utf8"), template);

/** Shares rendering with the standalone runner, where the template text is embedded in its bundle. */
export const renderLaneSandbox = (text: string, name: string): string => {
  if (!CREDENTIALS_BLOCK.test(text)) throw new Error(`${name} has no "# BEGIN CREDENTIALS" ... "# END CREDENTIALS" block`);
  if (!ROOT_BLOCK.test(text)) throw new Error(`${name} has no "# BEGIN ROOT" ... "# END ROOT" block`);
  return text.replace(CREDENTIALS_BLOCK, credentialsBlock()).replace(ROOT_BLOCK, rootBlock());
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
