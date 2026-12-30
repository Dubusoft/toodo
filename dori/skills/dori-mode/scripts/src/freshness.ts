import { redactSecrets } from "./redact.ts";
import { laneOwnerWait, type LaneOwnerWait, readDecisions } from "./decision-store.ts";
import type { FlowDeps, LaneReads } from "./done-flow.ts";
import type { LaneReportStore } from "./lane-report-store.ts";
import { checkPausedLane } from "./pause.ts";
import { type Lane, ownerDriven, statusOf } from "./registry.ts";
import type { SweepView } from "./sweep-view.ts";

/**
 * A line as the owner's thread shows it: secrets masked, this host's home shortened to `~` and pane ids hidden. Other
 * paths stay as written, since a card or report often names the file it is about (one the owner is asked to write).
 */
export const scrubForThread = (line: string, home: string): string =>
  redactSecrets(line)
    .split(home).join("~")
    .replace(/\bw\w+:p\w+\b/g, "(pane)")
    .replace(/`/g, "'")
    .trim();

export type SweepAct = { readonly kind: "idle-escalate" | "working-while-paused" | "warn"; readonly lane: string; readonly detail: string };

/** An act's event line: a lane whose reads threw is a digest SWEEP_WARN, like a sweep that throws (runSweeps). */
export const sweepActLine = (act: SweepAct): string =>
  act.kind === "warn" ? `SWEEP_WARN freshness ${act.lane} ${act.detail}` : `${act.kind.toUpperCase()} ${act.lane} ${act.detail}`;

const lastHeard = (lane: Lane): number => lane.lastReplyAt ?? Date.parse(lane.openedAt);

/** The time of each lane's newest report row (any kind), read once per tick. */
const lastRowAt = (reports: LaneReportStore): Map<string, number> => {
  const at = new Map<string, number>();
  for (const row of reports.list()) at.set(row.lane, Math.max(at.get(row.lane) ?? row.at, row.at));
  return at;
};

/**
 * The sweep never types into a lane: the lead talks to a lane only through its lane chat and messages. With `reports`,
 * a lane's report rows are its progress: the router already posts them, so a lane with a row newer than idleEscalateMin
 * costs no pane read at all. Its pane status is read only once no row arrived within idleEscalateMin, counted from its
 * newest row or reply. A pane's text is never read for a report. Working and not-done (objected to, working again)
 * lanes are swept alike. A lane whose agent is working (omo reports working while its subagents, DAG runs or background
 * cells live) gets nothing however long it is silent: the owner watches its conversation live, so the lead is not told.
 * An idle one, which stopped its turn without claiming done, raises IDLE-ESCALATE for the lead once it has been silent
 * idleEscalateMin, then again after twice the previous wait each time, until it reports or replies, which starts over.
 * Every read goes through the lane's runner: `view` (the supervisor round's cached reads), else `deps.ops`.
 * A lane whose machine is not `admitted` (its runner has no admitted connection) is skipped, and so is a lane waiting on
 * its own blocking question (decision-store.ts laneOwnerWait): it parked its goal and ended its turn, and the
 * answer wakes it. Once that wait ends its silence counts from the close (or the direct answer), not from the question.
 * One lane's failure is a `warn` act and never stops the others.
 */
export const freshnessTick = async (deps: FlowDeps, view?: SweepView, reports?: LaneReportStore, admitted: (machine?: string) => Promise<boolean> = async () => true): Promise<SweepAct[]> => {
  const acts: SweepAct[] = [];
  const now = deps.clock.now();
  const reads: LaneReads = view ?? deps.ops;
  let rows: Map<string, number> | undefined;
  let owner: LaneOwnerWait | undefined;
  const open = await deps.registry.open();
  for (const lane of open) {
    try {
      // A web-manual lane waits for its owner, and so does one the owner took over: never escalated or interrupted. A released takeover's silence counts from the release (registry.ts takeoverReleased).
      // Its pause is still finished while the turn it was to stop runs on (`stillWorking`).
      if (!(await admitted(lane.machine)) || (ownerDriven(lane) && !lane.stillWorking)) continue;
      if (statusOf(lane) === "paused") {
        const checked = view ? await checkPausedLane(deps, lane, view) : await checkPausedLane(deps, lane);
        if (checked && checked.lane.lastFreshnessNote !== "working-while-paused") {
          // Reported once per working stretch (the note clears when the lane goes idle), so the lead can ask; it stays paused.
          await deps.registry.patch(lane.key, (fresh) => (statusOf(fresh) === "paused" ? { lastFreshnessNote: "working-while-paused" } : undefined));
          const interrupt = checked.stopped ? "re-interrupted, its turn stopped" : "PAUSE_UNVERIFIED: Escape did not stop its turn";
          acts.push({ kind: "working-while-paused", lane: lane.key, detail: `paused lane was woken and is working; ${interrupt}; left paused (resume is dori resume only)` });
        }
        continue;
      }
      const status = statusOf(lane);
      if ((status !== "working" && status !== "not-done") || !lane.pane || lane.recoveryPending) continue;
      owner ??= laneOwnerWait(readDecisions(deps.config.stateDir).decisions, open);
      if (owner.waiting.has(lane.key)) continue;
      if (reports) rows ??= lastRowAt(reports);
      const rowAt = rows?.get(lane.key);
      const escalateMs = deps.tunables.idleEscalateMin * 60_000;
      if (rowAt !== undefined && now - rowAt < escalateMs) continue;
      const heard = Math.max(lastHeard(lane), rowAt ?? -Infinity, owner.resolvedAt.get(lane.key) ?? -Infinity);
      // A lastIdleEscalateAt at or after `heard` belongs to this silence; a report or reply starts the count over.
      const ours = lane.lastIdleEscalateAt !== undefined && lane.lastIdleEscalateAt >= heard;
      const count = ours ? lane.idleEscalations ?? 0 : 0;
      const since = ours ? lane.lastIdleEscalateAt ?? heard : heard;
      if (now - since < escalateMs * 2 ** count) continue;
      // The pane's agent status (read by the lane's runner) decides: a working lane's turn is left alone entirely.
      if ((await reads.status(lane)).status === "working") continue;
      // Only this sweep's own fields are written, onto the fresh lane: a pause, objection or claim made meanwhile stands.
      await deps.registry.patch(lane.key, { idleEscalations: count + 1, lastIdleEscalateAt: now });
      const silentMin = Math.round((now - heard) / 60_000);
      acts.push({ kind: "idle-escalate", lane: lane.key, detail: `${silentMin} min silent and idle (escalation ${count + 1}); read its pane, message it, or dori close ${lane.key} --cancelled --reason TEXT` });
    } catch (e) {
      // As in watchTick: a lane whose runner dropped its connection mid-tick is the supervisor's RUNNER_UNAVAILABLE line.
      if ((e as { code?: unknown } | null)?.code === "RUNNER_UNAVAILABLE" && !(await admitted(lane.machine))) continue;
      acts.push({ kind: "warn", lane: lane.key, detail: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200) });
    }
  }
  return acts;
};
