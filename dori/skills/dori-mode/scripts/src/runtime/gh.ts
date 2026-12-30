// The gh CLI on this host: where it is, how Dori calls it, and whether it is signed in. runtime/hc.ts spawnArgv applies
// ghExecutable to every `gh` command, and github-api.ts makes every GitHub request through runGh.
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { errText, oneLine } from "../line-text.ts";
import type { Ran, Runner, RunOptions } from "../run.ts";

type Env = Readonly<Record<string, string | undefined>>;

const AUTH_TIMEOUT_MS = 15_000;
/** gh's exit code for a command that needs a sign-in it does not have. */
const GH_AUTH_CODE = 4;
const SIGN_IN = "gh auth login --hostname github.com";

/** What every gh call gets on top of the environment: no prompt to wait on and no update notice in its output. */
export const GH_ENV = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } as const;

/** Where gh's installers put it on macOS and Linux, besides `~/.local/bin`. */
const POSIX_INSTALLS = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/home/linuxbrew/.linuxbrew/bin/gh", "/snap/bin/gh"];

/**
 * The program a `gh` command runs: the first gh on `env`'s PATH, else the first of the usual install places that has
 * it, else `gh`. The install places matter because systemd user services, launchd agents and Windows logon tasks start
 * with a short PATH. Relative PATH entries are skipped: they would name a gh in whatever directory the call runs in,
 * which may be a lane's checkout.
 */
export const ghExecutable = (
  platform: NodeJS.Platform = process.platform, env: Env = process.env, exists: (path: string) => boolean = existsSync,
): string => {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const onPath = (env.PATH ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, windows ? "gh.exe" : "gh"));
  const under = (base: string | undefined, ...parts: string[]): string[] => (base ? [path.join(base, ...parts)] : []);
  const installs = windows
    ? [
      ...under(env.ProgramFiles, "GitHub CLI", "gh.exe"),
      ...under(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "gh.exe"),
      ...under(env.USERPROFILE, "scoop", "shims", "gh.exe"),
    ]
    : [...POSIX_INSTALLS, ...under(env.HOME, ".local", "bin", "gh")];
  return [...onPath, ...installs].find((file) => exists(file)) ?? "gh";
};

/** Runs gh with GH_ENV; a runner that throws (gh could not be spawned) answers as a failed command. */
export const runGh = (run: Runner, args: readonly string[], opts: Omit<RunOptions, "env">): Promise<Ran> =>
  run(["gh", ...args], { ...opts, env: GH_ENV }).catch((e: unknown) => ({ code: 1, out: "", err: errText(e) }));

const accountSource = (env: Env): "env" | "stored" => (env.GH_TOKEN || env.GITHUB_TOKEN ? "env" : "stored");

/** How the owner repairs a refused sign-in. gh prefers a token in the environment to its stored sign-in. */
export const ghSignInFix = (env: Env = process.env): string =>
  accountSource(env) === "env"
    ? `the GH_TOKEN/GITHUB_TOKEN in the environment (the Toodo root's env file) is invalid: replace it, or remove it and run ${SIGN_IN}`
    : `run ${SIGN_IN}`;

/** Why gh gave no answer: not installed, not signed in, or GitHub out of reach, with gh's own words and the fix. */
export type GhProblem = {
  readonly ok: false; readonly reason: "missing" | "signed-out" | "unreachable"; readonly detail: string; readonly fix: string;
};

/** Reads a gh call that got no usable answer from GitHub. */
export const ghProblem = (ran: Ran, env: Env = process.env): GhProblem => {
  const detail = oneLine(ran.err, 160) || `gh exited ${ran.code}`;
  if (ran.code === 127 || ran.err.includes("ENOENT")) {
    return { ok: false, reason: "missing", detail, fix: "install gh from https://cli.github.com, then run gh auth login" };
  }
  if (ran.code === GH_AUTH_CODE || /HTTP 401|gh auth login/.test(ran.err)) {
    return { ok: false, reason: "signed-out", detail, fix: ghSignInFix(env) };
  }
  return { ok: false, reason: "unreachable", detail, fix: "check this machine's connection to api.github.com, then try again" };
};

/**
 * The github.com account Dori works as on this host, read from GitHub, or why there is none. It is the account gh
 * itself uses for github.com: GH_TOKEN or GITHUB_TOKEN when set (`source` is `env`), else gh's active account, which
 * `gh auth switch --user <login>` changes. Dori keeps no account setting of its own.
 */
export const ghAuth = async (
  run: Runner, env: Env = process.env,
): Promise<{ readonly ok: true; readonly login: string; readonly source: "env" | "stored" } | GhProblem> => {
  const ran = await runGh(run, ["api", "--hostname", "github.com", "user", "--jq", ".login"], { timeoutMs: AUTH_TIMEOUT_MS });
  const login = ran.out.trim();
  return ran.code === 0 && login ? { ok: true, login, source: accountSource(env) } : ghProblem(ran, env);
};
