import { homedir } from "node:os";
import type { Ran, Runner } from "../run.ts";

/** Nobody can answer a prompt of the supervisor or a runner, so git fails at once where it would ask for a sign-in. */
const NON_INTERACTIVE = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -oBatchMode=yes" } as const;

/** Runs a git command that reaches a remote, with this machine's own git sign-in and no prompt. */
export const networkGit = (run: Runner, argv: readonly string[], timeoutMs: number): Promise<Ran> =>
  run(argv, { timeoutMs, env: NON_INTERACTIVE });

/**
 * Whether plain git on this machine has an https sign-in for github.com, which is what a lane's own git push and fetch
 * use. It runs in the home directory, so no checkout's config applies, and the empty token variables make a gh
 * credential helper answer with its stored sign-in: lanes do not get the env file's token that `dori doctor` holds.
 * git's output is never passed on: even a failed helper can print the password.
 */
export const gitAuth = async (run: Runner): Promise<
  { ok: true; username: string } | { ok: false; detail: string; fix: string }
> => {
  const r = await run(["git", "credential", "fill"], {
    cwd: homedir(), timeoutMs: 30_000, stdin: "protocol=https\nhost=github.com\n\n",
    env: { ...NON_INTERACTIVE, GH_TOKEN: "", GITHUB_TOKEN: "" },
  });
  const username = /^username=([^\r\n]+)$/m.exec(r.out)?.[1];
  return r.code === 0 && username ? { ok: true, username } : {
    ok: false, detail: "No GitHub Git credentials available",
    fix: "On this machine, run gh auth login --hostname github.com and gh auth setup-git, or load an SSH key GitHub knows for SSH origins.",
  };
};
