import { taskkillArgv, type Clock, type Runner } from "../run.ts";
import { infoOf, sessionRuntime } from "../runtime/index.ts";
import { descendants, procTable, type Proc } from "../session-id.ts";

/**
 * Stops the processes a closed lane leaves behind.
 *
 * An omo lane's TUI starts its RPC host supervisor as a child, but that child runs in its own process group, with a
 * child supervisor and the `omo --mode rpc` host below it. Closing the pane ends only the terminal's own process
 * group, so the supervisor tree is reparented to pid 1 and can linger for days when the host hangs. Those processes
 * scrub their environment (no `DORI_LANE_KEY`, no `PI_SESSION_ID`), so the only reliable way to tell them from
 * another lane's or the lead's is the parent chain while the lane's TUI is still alive: `laneTree` reads it before the
 * pane closes, and `reapLaneTree` signals only what is left of exactly that tree afterwards. On Windows, which has no
 * `ps` or `kill`, the tree comes from Win32_Process (session-id.ts procTable) and `taskkill` signals it.
 */

const POLL_MS = 500;

/** How long the leftover tree gets after TERM before KILL; omo's own graceful stop takes about 5 s plus ticks. */
export const REAP_GRACE_MS = 10_000;

/**
 * Every process below the pane's shell, from one process table read; empty when the pane reports no shell pid.
 * Never includes this process, so a runner that happens to sit below the shell cannot signal itself.
 */
export const laneTree = async (run: Runner, pane: string, platform: string = process.platform): Promise<Proc[]> => {
  const shellPid = infoOf(await sessionRuntime(run).processInfo(pane))?.shell_pid ?? 0;
  if (!shellPid) return [];
  return descendants(await procTable(run, platform), shellPid).filter((p) => p.pid > 1 && p.pid !== process.pid);
};

/** The entries of `tree` still running: the same pid with the same command line, so a reused pid is never taken. */
const survivorsOf = (tree: readonly Proc[], table: readonly Proc[]): Proc[] => {
  const cmdByPid = new Map(table.map((p) => [p.pid, p.cmd]));
  return tree.filter((p) => p.pid > 1 && p.pid !== process.pid && cmdByPid.get(p.pid) === p.cmd);
};

const signal = async (run: Runner, sig: "TERM" | "KILL", procs: readonly Proc[], platform: string): Promise<void> => {
  // One kill per pid: a process that exits in between fails only its own call. On Windows TERM is taskkill without /F,
  // a polite close that console processes refuse, so the grace runs out and KILL (taskkill /F) stops them.
  for (const p of procs) await run(platform === "win32" ? taskkillArgv(p.pid, sig === "KILL") : ["kill", `-${sig}`, String(p.pid)]);
};

/**
 * Sends TERM to every process of `tree` (taken by `laneTree` before the pane closed) that still runs, waits up to
 * `graceMs` for them to exit, re-reading the process table every 500 ms, and sends KILL to the rest. Processes
 * outside `tree` are never signalled. Answers how many survivors were signalled; 0 means nothing was left.
 */
export const reapLaneTree = async (
  run: Runner, clock: Clock, tree: readonly Proc[], graceMs = REAP_GRACE_MS, platform: string = process.platform,
): Promise<number> => {
  if (tree.length === 0) return 0;
  const survivors = survivorsOf(tree, await procTable(run, platform));
  if (survivors.length === 0) return 0;
  await signal(run, "TERM", survivors, platform);
  const deadline = clock.now() + graceMs;
  // The poll count bounds the wait too, so a clock that does not advance cannot make it spin forever.
  let left = survivors;
  for (let polls = Math.ceil(graceMs / POLL_MS); left.length > 0 && polls > 0 && clock.now() < deadline; polls--) {
    await clock.sleep(POLL_MS);
    left = survivorsOf(left, await procTable(run, platform));
  }
  if (left.length > 0) await signal(run, "KILL", left, platform);
  return survivors.length;
};
