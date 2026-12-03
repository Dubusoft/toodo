// The versions of the tools a Dori host needs (hc, omo) and of git and gh (with gh's sign-in state), as Settings >
// Machines & accounts shows them: read on the supervisor host by the supervisor and on a worker by its runner
// (`q.machine.observe` with `tools`).
import type { Runner } from "./run.ts";
import { hcVersion } from "./runtime/hc.ts";

export type ToolVersions = { readonly hc: string | null; readonly omo: string | null };

/** git and gh on a machine (src/lib/machines.ts MachineGit; not imported, to keep the web app's types out of the runner bundle). */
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

/** The version `<tool> --version` prints (`git version 2.39.5 (Apple Git-154)` -> 2.39.5), or null when it is missing or fails. */
const versionOf = async (run: Runner, tool: "git" | "gh"): Promise<string | null> => {
  const r = await run([tool, "--version"]).catch(() => undefined);
  return r?.code === 0 ? /^(?:git|gh) version (\S+)/.exec(r.out.trim())?.[1] ?? null : null;
};

/** git's and gh's versions and whether gh is signed in to GitHub (`gh auth status` exits 0; null when gh is not installed). */
export const gitTools = async (run: Runner): Promise<GitTools> => {
  const [git, gh] = await Promise.all([versionOf(run, "git"), versionOf(run, "gh")]);
  if (gh === null) return { git, gh, ghAuth: null };
  const auth = await run(["gh", "auth", "status"]).catch(() => undefined);
  return { git, gh, ghAuth: auth?.code === 0 };
};
