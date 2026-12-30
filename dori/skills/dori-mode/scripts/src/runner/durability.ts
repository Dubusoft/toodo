import type {
  CommandOutcome, CommandResults, CommandStatusState, RunnerEventBodies, SupervisorCommand,
} from "./protocol.ts";
import { pidAlive } from "../heavy-slot.ts";
import type { RunnerState } from "./state.ts";

/**
 * Command durability (design 5.6). The runner commits a command's intent before its effect and its result after
 * (serve.ts `commandDispatcher`). This module covers the two crash windows:
 *
 * - Runner side, after reconciling unfinished launch lines: a present start is verified and its recorded
 *   `lane.started` announced again. Only a proven absence with no record permits a start retry. Recovery can
 *   resume directly because it leaves live and starting agents alone. Both need a recent, stored command frame;
 *   a retry keeps the original intent pending until the normal dispatcher answers it. A `job.run` is never retried
 *   here: it is ambiguous once its process is gone, and the supervisor decides whether to send another.
 * - Supervisor side, after its own restart: an `attempted` command is read back with `cmd.status`. A runner that holds
 *   no record of it (`unknown`) is never sent the same command again: the supervisor asks `lane.observe` and decides
 *   from that observation with the same three outcomes. `ambiguous` becomes `OPERATION_AMBIGUOUS` for the lead.
 */

export type Observation = "present" | "absent" | "unknown";

/** What the host shows of one lane: its pane and tab when present. */
export type LaneSighting = { readonly seen: "present"; readonly pane: string; readonly tab: string } | { readonly seen: "absent" | "unknown" };

/**
 * How long a final command record is kept (design 5.6): longer than the supervisor's longest outage plus its recovery
 * window, so a supervisor back from a restart still gets an answer to `cmd.status`. A record still at `intent` is
 * never pruned, nor a final one above the ack cursor (`cmdAck` still has to pass it).
 */
export const COMMAND_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** Bound retries from the first intent so a command that crashes the runner cannot loop forever. */
const COMMAND_RETRY_MS = 10 * 60_000;

/**
 * How long a sampled session may show no open call for an interrupted answer before the call counts as closed: a new
 * watch connects to omo and reads its open calls only after the activity pass first samples the session.
 */
const QUESTION_READ_MS = 30_000;

/** What `RunnerLanes.sendReady` says of an interrupted `lane.send`. */
export type SendReadiness = "unsafe" | "waiting" | "unasked" | "ready";

/** Deletes final command records older than `COMMAND_RETENTION_MS`; returns how many went. */
export const pruneCommandRecords = (state: Pick<RunnerState, "pruneCommands">, now: number): number =>
  state.pruneCommands(now - COMMAND_RETENTION_MS);

const fromObservation = (seen: Observation): CommandOutcome => (seen === "present" ? "verified" : seen === "absent" ? "failed" : "ambiguous");

type ResolveDeps = {
  /** `questions`: those the interrupted send answers, when it carries an answer. */
  readonly sendReady: (key: string, questions?: readonly string[]) => SendReadiness;
  /** Boot cannot block the activity pass that discovers the session. Remove a check once it returns true. */
  readonly waiting: Set<() => boolean>;
  readonly state: Pick<RunnerState, "pendingIntents" | "recordResult">;
  readonly now: () => number;
  readonly retry: (frame: unknown) => void;
  readonly started: (key: string) => void;
  /** Whether lane `key`'s agent runs on this host now (hc panes and `DORI_LANE_KEY`), and where; `unknown` when hc fails. */
  readonly observeLane: (key: string) => Promise<LaneSighting>;
  /** The pane and tab of lane `key`'s record in this runner's `lanes.json`, or undefined when it holds none. */
  readonly recorded: (key: string) => { readonly pane: string; readonly tab: string } | undefined;
  readonly publish: (body: RunnerEventBodies["cmd.result"]) => void;
  /** Whether a command an earlier boot started still runs. */
  readonly alive?: (pid: number) => boolean;
};

export const resolveInterrupted = async (deps: ResolveDeps): Promise<string[]> => {
  const lines: string[] = [];
  for (const row of deps.state.pendingIntents()) {
    let outcome: CommandOutcome = "ambiguous";
    let detail = `interrupted ${row.type}; nothing to observe`;
    let result: CommandResults["lane.start"] | undefined;
    if (row.type === "job.run" && row.job) {
      const { pid, until } = row.job;
      // The command may outlive the runner (macOS keeps it): an answer while it runs would let a second run overlap it.
      const resume = (): boolean => {
        const running = (deps.alive ?? pidAlive)(pid);
        if (running && deps.now() < until) return false;
        const state = running ? "failed" : "ambiguous";
        const detail = running ? "interrupted job.run; its command still runs past its timeout" : "interrupted job.run; its command is gone";
        deps.state.recordResult(row.cmdId, state, detail);
        deps.publish({ cmdId: row.cmdId, cmdSeq: row.cmdSeq, state, detail });
        return true;
      };
      if (!resume()) deps.waiting.add(resume);
      continue;
    }
    if (row.type === "lane.start" && row.key) {
      const sighting = await deps.observeLane(row.key).catch((): LaneSighting => ({ seen: "unknown" }));
      outcome = fromObservation(sighting.seen);
      detail = `interrupted lane.start; observed ${sighting.seen}`;
      const record = deps.recorded(row.key);
      if (record && sighting.seen === "present") deps.started(row.key);
      else if (record) {
        outcome = "ambiguous";
        detail = `${detail}; lanes.json holds pane ${record.pane}`;
      }
      // A verified lane.start always carries its result: the supervisor's guard refuses one without it as malformed,
      // and its launch would then forget a lane whose agent runs. Whether that agent came up was never checked.
      if (sighting.seen === "present") result = { pane: sighting.pane, tab: sighting.tab, startup: { verdict: "unconfirmed", detail } };
    }
    if (row.type === "lane.send" && row.key && row.frame !== undefined) {
      const key = row.key;
      // Only a frame that passed checkCommand is stored.
      const { answer } = (row.frame as SupervisorCommand<"lane.send">).body;
      let unaskedAt: number | undefined;
      const resume = (): boolean => {
        const now = deps.now();
        const ready = deps.sendReady(key, answer?.questions);
        unaskedAt = ready === "unasked" ? unaskedAt ?? now : undefined;
        const closed = unaskedAt !== undefined && now - unaskedAt >= QUESTION_READ_MS;
        if (now - row.at < COMMAND_RETRY_MS) {
          // An open call proves the answer did not get in. A closed one may hold the answer as its comment, which a
          // retry would steer again as text; a dismissal's only text goes under omo's idempotency key.
          if (ready === "ready" || (closed && answer?.cancelled)) {
            deps.retry(row.frame);
            return true;
          }
          if (ready === "waiting" || (ready === "unasked" && !closed)) return false;
        }
        const detail = "interrupted lane.send; no safe RPC retry";
        deps.state.recordResult(row.cmdId, "ambiguous", detail);
        deps.publish({ cmdId: row.cmdId, cmdSeq: row.cmdSeq, state: "ambiguous", detail });
        return true;
      };
      if (!resume()) deps.waiting.add(resume);
      continue;
    }
    if ((row.type === "lane.recover" || (row.type === "lane.start" && outcome === "failed"))
      && row.frame !== undefined && deps.now() - row.at < COMMAND_RETRY_MS) {
      deps.retry(row.frame);
      lines.push(`RUNNER_CMD_RETRY cmdId=${row.cmdId} type=${row.type}`);
      continue;
    }
    deps.state.recordResult(row.cmdId, outcome, detail, result);
    deps.publish({ cmdId: row.cmdId, cmdSeq: row.cmdSeq, state: outcome, detail, ...(result ? { result } : {}) });
    lines.push(`RUNNER_CMD_RECOVERED cmdId=${row.cmdId} ${outcome} ${detail}`);
  }
  return lines;
};

export type SupervisorReadback = "verified" | "retry" | "ambiguous" | "pending";

type ReadbackDeps = {
  readonly status: (cmdId: string) => Promise<CommandStatusState>;
  readonly observe: (key: string) => Promise<Observation>;
};

/**
 * The supervisor's read-back of one `attempted` command. `pending` means the runner still runs it; `retry` means its
 * absence is proven, so the command may be sent again; `ambiguous` is never retried.
 */
const readBackCommand = async (deps: ReadbackDeps, command: { readonly cmdId: string; readonly key?: string }): Promise<SupervisorReadback> => {
  const status = await deps.status(command.cmdId).catch((): CommandStatusState => "unknown");
  if (status === "verified") return "verified";
  if (status === "failed") return "retry";
  if (status === "ambiguous") return "ambiguous";
  if (status === "intent" || status === "running") return "pending";
  if (!command.key) return "ambiguous";
  const seen = await deps.observe(command.key).catch((): Observation => "unknown");
  return seen === "present" ? "verified" : seen === "absent" ? "retry" : "ambiguous";
};

/** Acts on the read-back: sends the command again only when its absence is proven; `ambiguous` goes to the lead once. */
export const settleAttempted = async (
  deps: ReadbackDeps & { readonly resend: () => void; readonly emit: (line: string) => void },
  command: { readonly cmdId: string; readonly key?: string; readonly type: string },
): Promise<SupervisorReadback> => {
  const outcome = await readBackCommand(deps, command);
  if (outcome === "retry") deps.resend();
  if (outcome === "ambiguous") deps.emit(`OPERATION_AMBIGUOUS ${command.cmdId} ${command.type}${command.key ? ` ${command.key}` : ""}: the runner has no record and hc could not tell whether it happened; not sent again`);
  return outcome;
};
