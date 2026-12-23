// The versions of the tools a Dori host needs (hc, omo) and of git, as Settings > Dori shows them: read on the
// supervisor host by the supervisor and on a worker by its runner (`q.machine.observe` with `tools`).
import type { Runner } from "./run.ts";
import { hcVersion } from "./runtime/hc.ts";

export type ToolVersions = { readonly hc: string | null; readonly omo: string | null };

/**
 * git on a machine (src/lib/machines.ts MachineGit; not imported, to keep the web app's types out of the runner
 * bundle). `gh` and `ghAuth` are always null: Dori reaches GitHub through its GitHub App alone, and the two stay in the
 * shape for the supervisors and web apps that still read it.
 */
export type GitTools = { readonly git: string | null; readonly gh: string | null; readonly ghAuth: boolean | null };

/** omo's version (`omo 5.1.84 (engine: ...)` -> 5.1.84), or undefined when omo is not on the PATH or fails. */
export const omoVersion = async (run: Runner): Promise<string | undefined> => {
  const r = await run(["omo", "--version"]).catch(() => undefined);
  return r?.code === 0 ? /^omo (\S+)/.exec(r.out.trim())?.[1] : undefined;
};

export const toolVersions = async (run: Runner): Promise<ToolVersions> => {
  const [hc, omo] = await Promise.all([hcVersion(run), omoVersion(run)]);
  return { hc: hc ?? null, omo: omo ?? null };
};

/**
 * git's version, as `git --version` prints it (`git version 2.39.5 (Apple Git-154)` -> 2.39.5), or null when git is
 * missing or fails. gh is not run.
 */
export const gitTools = async (run: Runner): Promise<GitTools> => {
  const r = await run(["git", "--version"]).catch(() => undefined);
  const git = r?.code === 0 ? (/^git version (\S+)/.exec(r.out.trim())?.[1] ?? null) : null;
  return { git, gh: null, ghAuth: null };
};
