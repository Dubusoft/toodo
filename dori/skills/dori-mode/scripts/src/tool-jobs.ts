// The jobs that install or update the tools a Dori host needs (hc, omo), as Settings > Agent starts
// them: the command each one runs, and the process that runs it with its output masked and kept as it arrives (the
// sign-in of omo's agent accounts is provider-login.ts). The supervisor runs them on its own host (machine-admin.ts) and a runner on its host (runner/tool-jobs.ts,
// `tool.job`), so both run the same commands the same way, on Windows too (each tool's install.ps1 under Windows
// PowerShell). omo is updated only by its own `omo update`.
import { join, win32 } from "node:path";

import type { ProviderJobKind } from "./provider-login.ts";
import { redactSecrets } from "./redact.ts";
import type { Ran, Runner } from "./run.ts";
import { hcInstallCommand, powershellInstall, spawnArgv } from "./runtime/hc.ts";

export type Tool = "hc" | "omo";
/**
 * `install` installs a missing tool or updates an installed one; the others sign in or remove an account inside omo
 * (provider-login.ts).
 */
export type ToolJobKind = "install" | ProviderJobKind;
export type ToolJobState = "running" | "succeeded" | "failed" | "cancelled";

/** omo's one-line installer (into ~/.local/bin, checked against the release SHA256SUMS). */
export const OMO_INSTALL_URL = "https://get.omo.dev/install.sh";
/** omo's Windows installer (into %USERPROFILE%\.local\bin, which it adds to the user's PATH). */
export const OMO_WINDOWS_INSTALL_URL = "https://get.omo.dev/install.ps1";

const TOOL_INSTALL_TIMEOUT_MS = 10 * 60_000;
const VERSION_TIMEOUT_MS = 10_000;

/**
 * `env` with ~/.local/bin, where hc and omo install, on its PATH and HOME set to `home`. On Windows (`platform`) the
 * directory is `home`\.local\bin, which omo's installer uses, and it goes on the PATH variable the environment already
 * has under its own spelling (usually `Path`; names are case-insensitive there), joined with ';' and compared without
 * regard to case, so no second `PATH` variable appears.
 */
export const withLocalBin = (
  env: Readonly<Record<string, string | undefined>>, home: string, platform: NodeJS.Platform = process.platform,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  if (platform === "win32") {
    const bin = win32.join(home, ".local", "bin");
    const key = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "Path";
    const path = out[key] ?? "";
    if (!path.split(";").some((entry) => entry.toLowerCase() === bin.toLowerCase())) out[key] = path ? `${bin};${path}` : bin;
    out.HOME = home;
    return out;
  }
  const bin = join(home, ".local", "bin");
  const path = out.PATH ?? "";
  if (!path.split(":").includes(bin)) out.PATH = path ? `${bin}:${path}` : bin;
  out.HOME = home;
  return out;
};

/**
 * `argv` as a tool job spawns it in `env`: an `hc` command runs hc by its path (spawnArgv), and on Windows (`platform`)
 * an `omo` one runs the omo found on `env`'s PATH variable. Bun.spawn looks a bare name up on the PATH the process
 * started with, which misses a tool installed after it started.
 */
export const toolArgv = (
  argv: readonly string[], env: Record<string, string>, platform: NodeJS.Platform = process.platform,
): string[] => {
  if (argv[0] !== "omo" || platform !== "win32") return spawnArgv(argv);
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  return [Bun.which("omo", { PATH: pathKey ? env[pathKey] : "" }) ?? "omo", ...argv.slice(1)];
};

/** A Runner over Bun.spawn in `env` (the shared run.ts Runner takes the process's own environment), with toolArgv. */
export const envRunner = (
  env: Record<string, string>, platform: NodeJS.Platform = process.platform,
): Runner => async (argv, opts = {}): Promise<Ran> => {
  const proc = Bun.spawn(toolArgv(argv, env, platform), {
    env, stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]), stdout: "pipe", stderr: "pipe", ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  const timer = setTimeout(() => { proc.kill(); }, opts.timeoutMs ?? VERSION_TIMEOUT_MS);
  try {
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err };
  } finally {
    clearTimeout(timer);
  }
};

/** What an install job runs: its argv, the command line its log opens with, and how long it may take. */
type ToolCommand = { readonly argv: readonly string[]; readonly command: string; readonly timeoutMs: number };

/**
 * The command of an install job on `platform`: hc's installer or `hc update`, omo's installer or `omo update`. An
 * installer is install.sh piped to the shell, or on Windows install.ps1 under Windows PowerShell; its log shows the
 * script line (`curl ... | sh`, `irm ... | iex`).
 */
export const installCommand = (tool: Tool, installed: boolean, platform: NodeJS.Platform = process.platform): ToolCommand => {
  const argv = tool === "hc" ? hcInstallCommand(installed, platform)
    : installed ? ["omo", "update"]
    : platform === "win32" ? powershellInstall(OMO_WINDOWS_INSTALL_URL)
    : ["sh", "-c", `curl -fsSL ${OMO_INSTALL_URL} | bash`];
  const script = argv[0] === "sh" || argv[0] === "powershell.exe";
  return { argv, command: script ? argv.at(-1)! : argv.join(" "), timeoutMs: TOOL_INSTALL_TIMEOUT_MS };
};

/** A job's log so far: its command line and its output, credentials masked, cut to its last `limit` characters. */
export const jobLog = (command: string, output: string, limit: number): string => {
  const log = redactSecrets(`$ ${command}\n${output}`);
  return log.length > limit ? log.slice(-limit) : log;
};

type StreamedJobEnd = { readonly exitCode: number; readonly output: string; readonly cancelled: boolean };

/**
 * Starts `argv` (through toolArgv on `platform`) in `cwd` and `env`, killed after `timeoutMs` or by the returned `kill`
 * (then it ends `cancelled`). Each chunk of its stdout or stderr calls `onOutput` with all the output so far; `onEnd`
 * runs once when it exits, after both streams are read. A stream that fails to read still lets the job end, with the
 * failure in its output.
 */
export const runStreamedJob = (opts: {
  readonly argv: readonly string[]; readonly env: Record<string, string>; readonly cwd: string; readonly timeoutMs: number;
  readonly onOutput: (output: string) => void; readonly onEnd: (end: StreamedJobEnd) => void; readonly platform?: NodeJS.Platform;
}): { readonly kill: () => void } => {
  const proc = Bun.spawn(toolArgv(opts.argv, opts.env, opts.platform), { env: opts.env, cwd: opts.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let cancelled = false;
  let output = "";
  const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      output += decoder.decode(chunk, { stream: true });
      opts.onOutput(output);
    }
  };
  const timer = setTimeout(() => { proc.kill(); }, opts.timeoutMs);
  void (async () => {
    const reads = await Promise.allSettled([read(proc.stdout), read(proc.stderr)]);
    const exitCode = await proc.exited;
    clearTimeout(timer);
    for (const r of reads) if (r.status === "rejected") output += `\n${r.reason instanceof Error ? r.reason.message : String(r.reason)}\n`;
    opts.onEnd({ exitCode, output, cancelled });
  })();
  return { kill: () => { cancelled = true; proc.kill(); } };
};
