import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Readable, Writable } from "node:stream";
import { SECRET_NAME } from "../secret-name.ts";

export const SECRET_NAMES_ENV = "DORI_SECRET_NAMES";

/**
 * `1` in a runner's or a lane's environment when the supervisor has GitHub App access (App mode: its `deps.github` is
 * set). The supervisor sets it for its local runner child; a remote runner learns it from each sealed `secret.value`.
 * In App mode no lane gets a GitHub token from the secret store: git push over https asks `dori git-credential` for a
 * short-lived push token instead.
 */
export const GITHUB_APP_ENV = "DORI_GITHUB_APP";

/** The variables gh and git read a GitHub token from; App mode keeps every one of them out of a lane. */
export const GITHUB_TOKEN_NAMES = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

/** Whether `name` is one of GITHUB_TOKEN_NAMES, in any case. */
export const isGitHubTokenName = (name: string): boolean => (GITHUB_TOKEN_NAMES as readonly string[]).includes(name.toUpperCase());

/** Whether `env` says App mode (GITHUB_APP_ENV is `1`). */
export const githubAppMode = (env: Readonly<Record<string, string | undefined>>): boolean => env[GITHUB_APP_ENV] === "1";

/** `values` without the GitHub token names. */
export const withoutGitHubTokens = (values: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter(([name]) => !isGitHubTokenName(name)));

/**
 * The git configuration a lane gets in App mode, as `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>`
 * pairs: an empty helper resets every inherited helper for https://github.com (gh's, which read GH_TOKEN), then
 * `!<cli> git-credential` asks the supervisor for a push token on each use, with the repository path it needs. Scoped
 * to https://github.com, so other hosts' helpers and SSH remotes are unaffected. `cli` is the lane's `dori`, already
 * quoted for the shell git runs the helper with.
 */
export const laneGitConfigEnv = (cli: string): [string, string][] => {
  const config: readonly (readonly [string, string])[] = [
    ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", `!${cli} git-credential`],
    ["credential.https://github.com.useHttpPath", "true"],
  ];
  return [
    ["GIT_CONFIG_COUNT", String(config.length)],
    ...config.flatMap(([key, value], n): [string, string][] => [[`GIT_CONFIG_KEY_${n}`, key], [`GIT_CONFIG_VALUE_${n}`, value]]),
  ];
};

export type ExecGrant = {
  readonly values: Readonly<Record<string, string>>;
  readonly revoked: readonly string[];
};

const MASK = Buffer.from("***");

/** Keep only the suffix that might complete a match in the next chunk. */
const redact = async function* (source: Readable, patterns: readonly Buffer[]): AsyncGenerator<Buffer> {
  const keep = Math.max(0, (patterns[0]?.length ?? 1) - 1);
  let tail = Buffer.alloc(0);
  const scan = function* (bytes: Buffer, limit: number): Generator<Buffer, Buffer> {
    let cursor = 0;
    while (cursor < limit) {
      let start = limit;
      let length = 0;
      for (const pattern of patterns) {
        const at = bytes.indexOf(pattern, cursor);
        if (at >= 0 && at < start) { start = at; length = pattern.length; }
      }
      if (start > cursor) yield bytes.subarray(cursor, start);
      if (length) yield MASK;
      cursor = start + length;
    }
    return bytes.subarray(cursor);
  };
  for await (const chunk of source) {
    const bytes = Buffer.concat([tail, chunk]);
    tail = Buffer.from(yield* scan(bytes, bytes.length - keep));
  }
  yield* scan(tail, tail.length);
};

const forward = async (source: Readable, target: Writable, patterns: readonly Buffer[]): Promise<void> => {
  for await (const chunk of redact(source, patterns)) {
    await new Promise<void>((resolve, reject) => {
      target.write(chunk, (error) => { if (error) reject(error); else resolve(); });
    });
  }
};

/**
 * Runs directly in the lane's cwd, with the grant confined to the child's environment. In App mode (GITHUB_APP_ENV in
 * the lane's environment) the child gets no GitHub token: none from the grant, and none inherited.
 */
export const laneSecretExec = async (
  argv: readonly [string, ...string[]], inherited: Readonly<NodeJS.ProcessEnv>, given: ExecGrant,
): Promise<number> => {
  const env = { ...inherited };
  const app = githubAppMode(inherited);
  const grant: ExecGrant = app ? { ...given, values: withoutGitHubTokens(given.values) } : given;
  if (app) for (const name of Object.keys(env)) if (isGitHubTokenName(name)) delete env[name];
  const masks = new Set(Object.values(grant.values));
  const known = new Set([...(env[SECRET_NAMES_ENV] ?? "").split(",").filter((name) => SECRET_NAME.test(name)), ...grant.revoked, ...Object.keys(grant.values)]);
  for (const name of known) {
    const old = env[name];
    if (old !== undefined) masks.add(old);
    if (!Object.hasOwn(grant.values, name)) delete env[name];
  }
  const patterns = [...masks].filter((value) => value.length >= 4).map((value) => Buffer.from(value)).sort((a, b) => b.length - a.length);
  const [file, ...args] = argv;
  const child = spawn(file, args, { cwd: process.cwd(), env: { ...env, ...grant.values }, stdio: ["inherit", "pipe", "pipe"] });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { resolve({ code, signal }); });
  });
  try {
    const [{ code, signal }] = await Promise.all([
      ended, forward(child.stdout, process.stdout, patterns), forward(child.stderr, process.stderr, patterns),
    ]);
    if (signal) {
      process.kill(process.pid, signal);
      return 128 + constants.signals[signal];
    }
    return code ?? 1;
  } catch (error) {
    child.kill();
    throw error;
  }
};
