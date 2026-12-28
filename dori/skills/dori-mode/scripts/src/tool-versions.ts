// The versions of the tools a Dori host needs (hc, omo), and git and gh with their GitHub sign-ins, as Settings > Dori
// shows them: read on the supervisor host by the supervisor and on a worker by its runner (`q.machine.observe` with
// `tools`).
import type { Runner } from "./run.ts";
import { gitAuth } from "./runner/git-transport.ts";
import { ghAuth } from "./runtime/gh.ts";
import { hcVersion } from "./runtime/hc.ts";

export type ToolVersions = { readonly hc: string | null; readonly omo: string | null };

/**
 * git on a machine (src/lib/machines.ts MachineGit; not imported, to keep the web app's types out of the runner
 * bundle). `ghAuth`: whether gh is signed in to github.com, null when gh is missing or GitHub could not be asked.
 * `pushAuth`: whether git has an https sign-in for github.com there, which the runner pushes lanes' work with; null
 * when git is missing or could not be asked.
 */
type GitTools = {
  readonly git: string | null; readonly gh: string | null; readonly ghAuth: boolean | null; readonly pushAuth: boolean | null;
};

/** omo's version (`omo 5.1.84 (engine: ...)` -> 5.1.84), or undefined when omo is not on the PATH or fails. */
const omoVersion = async (run: Runner): Promise<string | undefined> => {
  const r = await run(["omo", "--version"]).catch(() => undefined);
  return r?.code === 0 ? /^omo (\S+)/.exec(r.out.trim())?.[1] : undefined;
};

export const toolVersions = async (run: Runner): Promise<ToolVersions> => {
  const [hc, omo] = await Promise.all([hcVersion(run), omoVersion(run)]);
  return { hc: hc ?? null, omo: omo ?? null };
};

/**
 * git's version, as `git --version` prints it (`git version 2.39.5 (Apple Git-154)` -> 2.39.5), or null when git is
 * missing or fails.
 */
const gitVersion = async (run: Runner): Promise<string | null> => {
  const r = await run(["git", "--version"]).catch(() => undefined);
  return r?.code === 0 ? (/^git version (\S+)/.exec(r.out.trim())?.[1] ?? null) : null;
};

/** gh's version (`gh version 2.63.0 (2024-11-27)` -> 2.63.0), or null when gh is missing or fails. */
export const ghVersion = async (run: Runner): Promise<string | null> => {
  const r = await run(["gh", "--version"]).catch(() => undefined);
  return r?.code === 0 ? (/^gh version (\S+)/.exec(r.out.trim())?.[1] ?? null) : null;
};

const ghSignedIn = async (run: Runner): Promise<boolean | null> => {
  const auth = await ghAuth(run);
  if (auth.ok) return true;
  return auth.reason === "signed-out" ? false : null;
};

/** git and gh with their sign-ins. `gitDir` is the runner's git directory (RUNNER_PATHS.git). */
export const gitTools = async (run: Runner, gitDir: string): Promise<GitTools> => {
  const [git, gh] = await Promise.all([gitVersion(run), ghVersion(run)]);
  const [signedIn, pushAuth] = await Promise.all([
    gh === null ? null : ghSignedIn(run),
    // gitAuth throws where the runner's directory is missing or unsafe: that says nothing about the sign-in.
    git === null ? null : gitAuth(run, gitDir).then((auth) => auth.ok, () => null),
  ]);
  return { git, gh, ghAuth: signedIn, pushAuth };
};
