import { join } from "node:path";
import { CREDENTIAL_DENY, ROOT_DENY, RUNNER_DENY } from "../lane-sandbox-install.ts";
import { resumeArgv, type ResumeFlag } from "./lane-control.ts";
import type { RunnerPolicy } from "./policy.ts";

export const quote = (arg: string): string => (/^[\w./:@=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);

const psQuote = (value: string): string => `'${value.replace(/'/g, "''")}'`;

const LAUNCH_BEFORE_BRIEF = "Read and execute the lane brief at ";
const LAUNCH_BEFORE_KEY = " in full. You are the ";
const LAUNCH_AFTER_KEY = " lane; report as the brief's footer says.";

/** The prompt a lane's agent is launched with: the keywords, then the sentence that sends it to its brief. */
export const laneLaunchPrompt = (keywords: string, brief: string, key: string): string =>
  `${keywords}. ${LAUNCH_BEFORE_BRIEF}${brief}${LAUNCH_BEFORE_KEY}${key}${LAUNCH_AFTER_KEY}`;

const escapedPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const LAUNCH_SENTENCE = new RegExp(
  `${escapedPattern(LAUNCH_BEFORE_BRIEF)}[\\s\\S]+?${escapedPattern(LAUNCH_BEFORE_KEY)}[\\s\\S]+?${escapedPattern(LAUNCH_AFTER_KEY)}`,
);

/**
 * Whether a text holds the sentence of `laneLaunchPrompt`, whatever omo put around it: it expands the keywords into a
 * long instruction block, so the launch prompt is stored in the session as the text that ends with that sentence.
 */
export const isLaneLaunchPrompt = (text: string): boolean => LAUNCH_SENTENCE.test(text);

/**
 * The line typed into a Windows lane's hc terminal (Windows PowerShell 5.1): a nested `powershell -NoLogo
 * -EncodedCommand <base64(utf16le(script))>`, so the variables live only in the nested process and the typed text is
 * plain base64. PowerShell 5.1 mangles native arguments containing a double quote, so such an argv is refused
 * (`RUNNER_LANE_ARGV_UNSAFE`). The nested shell enters `cwd` before the agent starts: it loads the user's profile, and a
 * profile that changes directory would otherwise start the agent outside the lane's directory.
 */
export const powershellLaunchLine = (
  env: readonly (readonly [string, string])[], argv: readonly string[], cwd: string, unset: readonly string[] = [],
): string => {
  if (argv.some((arg) => arg.includes('"'))) {
    throw new Error("RUNNER_LANE_ARGV_UNSAFE Windows PowerShell 5.1 cannot pass an argument containing a double quote");
  }
  const script = [
    // Inherited variables the lane must not have (the GitHub tokens), removed before anything runs.
    ...unset.map((name) => `Remove-Item -LiteralPath Env:${name} -ErrorAction SilentlyContinue`),
    ...env.map(([name, value]) => `$env:${name}=${psQuote(value)}`),
    "$env:PSExecutionPolicyPreference='Bypass'",
    `Set-Location -LiteralPath ${psQuote(cwd)}`,
    `& ${argv.map(psQuote).join(" ")}`,
    "exit $LASTEXITCODE",
  ].join("; ");
  return `powershell -NoLogo -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
};

/** The old lane `.omo/mcp.json` (figma disabled) that launch.ts used to write; the same bytes as `LEGACY_LANE_MCP` there. */
const LEGACY_LANE_MCP = `${JSON.stringify({ mcpServers: { figma: { enabled: false, url: "https://mcp.figma.com/mcp" } } }, null, 2)}\n`;

/**
 * Removes a `.omo/mcp.json` in `cwd` that is byte-for-byte the old lane file, so an old worktree stops keeping figma
 * off; a user's own file is never touched. Runs on the lane's host before the agent starts (moved from launch.ts).
 */
export const removeLegacyLaneMcp = async (cwd: string): Promise<boolean> => {
  const file = Bun.file(join(cwd, ".omo", "mcp.json"));
  try {
    if (!(await file.exists()) || (await file.text()) !== LEGACY_LANE_MCP) return false;
    await file.delete();
    return true;
  } catch { return false; } // unremovable: the lane still launches as before
};

/**
 * omo's permission preset for every lane. A lane's pane has no one to answer omo's interactive permission prompt, and a
 * host whose omo settings pick a stricter preset (`workspace`, `ask`) would stop the lane on it. Under `full-access` omo
 * does not prompt: a configured `deny` rule still refuses, and the lane sandbox, not omo, bounds what the lane can
 * reach (an unsandboxed lane also gets `unsandboxedRules`, which deny what the sandbox would hide).
 * The one prompt left is `external_directory` for a path the sandbox hides from metadata reads, which no preset or rule
 * changes; the runner answers it (lanes.ts `askTick`).
 */
export const LANE_PERMISSION_FLAGS: readonly string[] = ["--permission-preset", "full-access"];

/**
 * Runs omo in fullscreen mode, which keeps the input editor fixed at the bottom while output streams. Its history lives
 * in omo's transcript scroll view, which a web watcher scrolls through the watch lease's scroll action; dori's
 * `web-terminal.ts` writes mouse wheel reports into the pane. `--tui-mode` overrides the setting at startup.
 */
const LANE_TUI_MODE_FLAGS: readonly string[] = ["--tui-mode", "fullscreen"];

/** Whether `template` already names omo's `--tui-mode`, which its owner then keeps. */
const namesTuiMode = (template: readonly string[]): boolean => template.some((part) => /^--tui-mode(?:=|$)/.test(part));

/** A path module's `join` (the host's: `path.win32` on Windows), so rules are spelled with the host's separator. */
type JoinPath = (...parts: string[]) => string;

/** Where an unsandboxed lane's secrets live: the user's home, every name of the Toodo root, and the runner dir. */
type LaneSecretDirs = { readonly home: string; readonly roots: readonly string[]; readonly runnerDir: string };

/**
 * The absolute paths the lane sandbox templates hide, joined with `join`: CREDENTIAL_DENY and the ~/.ssh private keys
 * (`id_*`) under the home, ROOT_DENY under each root name and RUNNER_DENY under the runner dir. The lists' `/`
 * separators become the host's, and their globs are kept as omo wildcards.
 */
export const laneSecretPaths = (dirs: LaneSecretDirs, join: JoinPath): string[] => {
  const under = (dir: string, entry: string): string => join(dir, ...entry.split("/"));
  return [
    ...[...CREDENTIAL_DENY, ".ssh/id_*"].map((entry) => under(dirs.home, entry)),
    ...dirs.roots.flatMap((root) => ROOT_DENY.map((entry) => under(root, entry))),
    ...RUNNER_DENY.map((entry) => under(dirs.runnerDir, entry)),
  ];
};

/**
 * The omo `--permission` value for a lane whose machine opted in to run unsandboxed, where full-access alone would
 * leave nothing in place. It gives the lane the sandbox's read scope: every path outside the lane's cwd is allowed
 * without a prompt except each of `secrets` (absolute, globs as omo wildcards) and everything under it; omo's last
 * matching rule wins, so the denials follow the allow. A secret whose path holds `,` or `=` cannot be written as an omo
 * rule, so allowing everything would expose it: the value then fails closed to refusing every outside path except each
 * of `fallback`'s directories and everything under them (a directory holding `,` or `=` stays refused).
 */
export const unsandboxedRules = (secrets: readonly string[], fallback: readonly string[], join: JoinPath): string => {
  const writable = (path: string): boolean => path !== "" && !/[,=]/.test(path);
  const rules = (decision: "allow" | "deny", paths: readonly string[]): string[] => [...new Set(paths)].filter(writable)
    .flatMap((path) => [`external_directory:${path}=${decision}`, `external_directory:${join(path, "*")}=${decision}`]);
  const parts = secrets.every((path) => !/[,=]/.test(path))
    ? ["external_directory=allow", ...rules("deny", secrets)]
    : ["external_directory=deny", ...rules("allow", fallback)];
  return parts.join(",");
};

/**
 * `template` with LANE_PERMISSION_FLAGS (and `--permission <outsideRules>` when given) and LANE_TUI_MODE_FLAGS before
 * its `{prompt}` slot. The permission flags are left out when it already names a preset, the tui-mode flags when it
 * already names `--tui-mode`; a template without a slot is unchanged. omo's question tool stays on, so a lane may open
 * one; a template that names `--no-ask-user` itself keeps it, as its owner's choice.
 */
const lanePermissionArgv = (template: readonly string[], outsideRules?: string): readonly string[] => {
  const at = template.findIndex((part) => part.includes("{prompt}"));
  if (at < 1) return template;
  const preset = template.some((part) => /^--permission-preset(?:=|$)/.test(part));
  const flags = [
    ...(preset ? [] : [...LANE_PERMISSION_FLAGS, ...(outsideRules ? ["--permission", outsideRules] : [])]),
    ...(namesTuiMode(template) ? [] : LANE_TUI_MODE_FLAGS),
  ];
  return [...template.slice(0, at), ...flags, ...template.slice(at)];
};

/** The model an agent argv names (`--model X` or `--model=X`), or undefined when it names none. */
export const argvModel = (argv: readonly string[]): string | undefined => {
  const at = argv.indexOf("--model");
  return (at >= 0 ? argv[at + 1] : argv.find((arg) => arg.startsWith("--model="))?.slice(8)) || undefined;
};

/**
 * The agent argv of `profile`, each `{prompt}`, `{model}` and `{brief}` filled in, with the lane permission flags
 * (`lanePermissionArgv`, `outsideRules` for an unsandboxed lane: `unsandboxedRules`); `session` resumes it with
 * `resumeFlag` (default `--session`, or `--fork` for a session of another cwd) when the profile allows (`resumeArgv`).
 */
export const agentArgv = (
  policy: RunnerPolicy, profile: string, values: { readonly prompt: string; readonly model: string; readonly brief: string }, session?: string,
  outsideRules?: string, resumeFlag?: ResumeFlag,
): string[] => {
  const configured = policy.agents[profile];
  if (!configured?.length) throw new Error(`RUNNER_LANE_PROFILE_UNKNOWN ${profile}`);
  const template = lanePermissionArgv(configured, outsideRules);
  const parts = resumeArgv(template, session, resumeFlag) ?? template;
  return parts.map((part) => part.replaceAll("{prompt}", values.prompt).replaceAll("{model}", values.model).replaceAll("{brief}", values.brief));
};

/** Index of omo in `argv`'s leading command chain (the parts before its first flag, e.g. `lane-sandbox omo`); -1 when it runs no omo. */
export const omoCommandIndex = (argv: readonly string[]): number => {
  const flag = argv.findIndex((part) => part.startsWith("-"));
  return (flag < 0 ? argv : argv.slice(0, flag)).findIndex((part) => part.split(/[\\/]/).pop()?.replace(/\.(?:exe|cmd)$/i, "") === "omo");
};

/**
 * `argv` with omo's `--extension <bridge>` (the DAG bridge, omo-dag-bridge.ts) right after omo when its leading command
 * chain (the parts before its first flag, e.g. `lane-sandbox omo`) runs omo (by basename, without `.exe` or `.cmd`); any
 * other argv unchanged.
 */
export const omoBridgeArgv = (argv: readonly string[], bridge: string): string[] => {
  const at = omoCommandIndex(argv);
  return at < 0 ? [...argv] : [...argv.slice(0, at + 1), "--extension", bridge, ...argv.slice(at + 1)];
};

/**
 * Template parts a web-manual lane refuses: an unattended permission preset, the no-ask flag (the owner's own pane
 * keeps its question tool), or a session resume.
 */
const UNATTENDED_PART = /^--(?:permission-preset|permission|no-ask-user|session|session-id|resume|continue|fork)(?:=|$)|^-[rc]$/;

/**
 * The agent argv of a web-manual lane (`lane.start` `webManual`): `profile`'s template with its one standalone `{prompt}`
 * part replaced by LANE_TUI_MODE_FLAGS (unless the template names `--tui-mode`) and otherwise left out (not filled with
 * ""), `{model}` and `{brief}` filled in, and none of the lane permission flags `lanePermissionArgv` adds, so the
 * agent opens idle and waits for the owner at its keyboard. Throws
 * `RUNNER_LANE_MANUAL_TEMPLATE` for a template that cannot keep that contract: no standalone `{prompt}` part, `{prompt}`
 * inside another part or more than once, or a preset, no-ask or session flag of its own.
 */
export const manualAgentArgv = (policy: RunnerPolicy, profile: string, values: { readonly model: string; readonly brief: string }): string[] => {
  const configured = policy.agents[profile];
  if (!configured?.length) throw new Error(`RUNNER_LANE_PROFILE_UNKNOWN ${profile}`);
  const slots = configured.filter((part) => part.includes("{prompt}"));
  if (slots.length !== 1 || slots[0] !== "{prompt}") {
    throw new Error(`RUNNER_LANE_MANUAL_TEMPLATE ${profile}: a web-manual lane needs exactly one standalone {prompt} part to leave out`);
  }
  const unattended = configured.find((part) => UNATTENDED_PART.test(part));
  if (unattended) throw new Error(`RUNNER_LANE_MANUAL_TEMPLATE ${profile}: ${unattended} does not fit a lane its owner drives`);
  const tuiMode = namesTuiMode(configured) ? [] : LANE_TUI_MODE_FLAGS;
  return configured.flatMap((part) => (part === "{prompt}" ? tuiMode : [part])).map((part) => part.replaceAll("{model}", values.model).replaceAll("{brief}", values.brief));
};
