import script from "../templates/worktree-install.cjs" with { type: "text" };
import { RUNNER_DIR_SH } from "../../../../../server/src/home/root.ts";
import { DEFAULT_LANE_SANDBOX } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { LaunchError } from "./launch.ts";
import type { LaneRef } from "./lane-ops.ts";

/** job.run kills the whole process tree; remoteRunner adds its transport margin outside this budget. */
const INSTALL_MS = 15 * 60_000;
const evalArgv = 'if command -v node >/dev/null; then set -- node --input-type=commonjs -e "$@"; else set -- bun -e "$@"; fi';
export class WorktreeInstallError extends LaunchError {}

// Remote runners own their sandbox argv; do not substitute the lead's wrapper, or guess one
// from PATH. Run this small launcher in the protected runner directory, never in the checkout.
const remoteSandbox = `
const {readFileSync} = require("node:fs");
const {spawnSync} = require("node:child_process");
const check = JSON.parse(readFileSync("runner-config.json", "utf8")).sandboxCheck;
if (!Array.isArray(check) || check.length < 2 || check.at(-1) !== "--check" || !check.every(v => typeof v === "string")) {
  throw new Error("runner-config.json needs a sandboxCheck wrapper ending in --check for worktree installs");
}
const [cwd, ...args] = process.argv.slice(1);
const child = spawnSync(check[0], [...check.slice(1, -1), ...args], {cwd, stdio: "inherit"});
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;`;

export const installWorktree = async (deps: FlowDeps, lane: LaneRef & { readonly installBy?: number }, cwd: string): Promise<string | undefined> => {
  const windows = /^[A-Z]:[\\/]|^\\\\/i.test(cwd);
  const sep = windows ? "\\" : "/";
  try {
    const present = await deps.ops.exists(lane.machine, ["package-lock.json", "bun.lock", "bun.lockb", ".dori-lane-install"].map((f) => cwd + sep + f));
    if (!present.some(Boolean)) return;
    // The runner, not the lane, owns the outer shell. Keep its sandbox location inputs, but
    // give the installer no runner environment or lane token. No checkout code runs before the wrapper.
    if (windows) return `WORKTREE_INSTALL_SKIPPED ${lane.key} ${cwd}: no lane sandbox on Windows; install dependencies by hand`;
    const wrapper = lane.machine ? [] : (deps.config.laneSandbox ?? DEFAULT_LANE_SANDBOX).command;
    const prelude = [
      'test ! -L "$1" && test -f .git || { echo "not a linked worktree: $1" >&2; exit 1; }',
      'worktree=$1; export DORI_LANE_KEY="$2"; export LANE_SANDBOX_INPUT=optional; shift 2',
      ...(lane.machine ? [RUNNER_DIR_SH, 'cd "$R" || exit 1', 'launcher=$1; shift; set -- "$launcher" "$worktree" "$@"', evalArgv] : []),
      'exec "$@"',
    ].join("\n");
    const argv = ["/bin/sh", "-c", prelude, "dori-worktree", cwd, lane.key, ...(lane.machine ? [remoteSandbox] : wrapper),
      "/bin/sh", "-c", `${evalArgv}; exec /usr/bin/env -i HOME="$HOME" PATH="$PATH" TMPDIR="$TMPDIR" CI=1 "$@"`, "dori-install", script];
    const timeoutMs = lane.installBy === undefined ? INSTALL_MS : Math.min(INSTALL_MS, lane.installBy - deps.clock.now());
    if (timeoutMs < 1000) throw new Error("no time remains to install dependencies within the manual start deadline");
    const ran = await deps.ops.worktreeJob(lane)(argv, { cwd, timeoutMs });
    if (ran.timedOut) throw new Error(`installation timed out after ${Math.ceil(timeoutMs / 1000)} seconds`);
    if (ran.code !== 0) throw new Error((ran.err || ran.out).trim() || `exit ${ran.code}`);
  } catch (e) {
    throw new WorktreeInstallError(`LAUNCH_WORKTREE_INSTALL_FAILED ${lane.key} on ${lane.machine ?? "local"} in ${cwd}: ${e instanceof Error ? e.message : String(e)}; agent not started, worktree kept for inspection`);
  }
};
