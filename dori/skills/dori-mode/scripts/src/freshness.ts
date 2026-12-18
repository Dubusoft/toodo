import { languageInstruction } from "./config.ts";
import { redactSecrets } from "./redact.ts";
import { laneOwnerWait, type LaneOwnerWait, readDecisions } from "./decision-store.ts";
import type { FlowDeps, LaneReads } from "./done-flow.ts";
import type { LaneReportStore } from "./lane-report-store.ts";
import { checkPausedLane } from "./pause.ts";
import { type Lane, ownerDriven, statusOf } from "./registry.ts";
import { RUNNER_LANE_CLI } from "./launch-footer.ts";
import type { SweepView } from "./sweep-view.ts";
import type { Tunables } from "./tunables.ts";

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

/**
 * A thread post the supervisor makes for a lane (a `dori report progress` row):
 * marked as relayed from the lane, so the owner never reads it as the lane, or the lead, speaking.
 */
export const relayedText = (key: string, text: string): string => `레인 ${key} 전달: ${text}`;

export type SweepAct = { readonly kind: "nudged" | "no-progress" | "idle-escalate" | "working-while-paused" | "warn"; readonly lane: string; readonly detail: string };

/** An act's event line: a lane whose reads or nudge threw is a digest SWEEP_WARN, like a sweep that throws (runSweeps). */
export const sweepActLine = (act: SweepAct): string =>
  act.kind === "warn" ? `SWEEP_WARN freshness ${act.lane} ${act.detail}` : `${act.kind.toUpperCase()} ${act.lane} ${act.detail}`;

/**
 * The nudge an idle silent lane gets: three ways out, each through `dori report` (the lane's runner carries it): claim
 * done, report a blocker outside the lane, or post a progress line and keep working. One line, since it is typed into
 * the pane. A remote lane runs the runner's own `dori` (`~/.toodo/runner/bin/dori`).
 */
export const nudgeText = (lane: Lane, silentMin: number, ownerLanguage?: string): string => {
  const dori = lane.machine ? RUNNER_LANE_CLI : "dori";
  const done = `claim it: ${dori} report ${lane.key} done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version>"`;
  const blocked = `report it: ${dori} report ${lane.key} blocked --text "<what blocks you>"`;
  const language = languageInstruction(ownerLanguage);
  return `[LEAD] your work thread has had no update for ${silentMin} min. If the deliverable is done and every Done signal is live, ${done}. If you are blocked on something outside this lane, ${blocked}. Otherwise post a 1-2 sentence progress line (done since last, next), keep its status true, and continue the work now.${language ? ` ${language}` : ""}`;
};

/**
 * The silence minute an idle lane's next nudge is due at. `nudgedSilenceMin` is the silence at this silence's last nudge
 * (undefined before any): the first nudge is at nudgeAfterMin, each later one at the smallest multiple of nudgeEveryMin
 * past both the last nudge and nudgeAfterMin. With the defaults: 10, 20, 40, 60, 80, ... minutes.
 */
export const nextNudgeMin = (nudgedSilenceMin: number | undefined, t: Pick<Tunables, "nudgeAfterMin" | "nudgeEveryMin">): number => {
  if (nudgedSilenceMin === undefined) return t.nudgeAfterMin;
  return (Math.floor(Math.max(nudgedSilenceMin, t.nudgeAfterMin) / t.nudgeEveryMin) + 1) * t.nudgeEveryMin;
};

const lastHeard = (lane: Lane): number => lane.lastReplyAt ?? Date.parse(lane.openedAt);

/** The time of each lane's newest report row (any kind), read once per tick. */
const lastRowAt = (reports: LaneReportStore): Map<string, number> => {
  const at = new Map<string, number>();
  for (const row of reports.list()) at.set(row.lane, Math.max(at.get(row.lane) ?? row.at, row.at));
  return at;
};

/**
 * With `reports`, a lane's report rows are its progress: the router already posts them, so a working
 * lane with a row newer than nudgeAfterMin costs no pane read at all. Its pane status is read (for the nudge) only once
 * no row arrived within nudgeAfterMin, counted from its newest row or reply. A pane's text is never read for a report.
 * Working and not-done (objected to, working again) lanes are swept alike. A silent lane is nudged on the nextNudgeMin
 * schedule (10, 20, 40, 60, ... minutes of silence by default) until it reports or replies, which restarts the schedule.
 * A working one (omo reports working while its subagents, DAG runs or background cells live) is nudged only over omo's
 * thread RPC (`rpcOnly`, config `nudgeWorking`), never typed into its pane: a nudge its runner refuses (older than
 * NUDGE_RPC_PROTO, no omo session) is recorded as not sent, with the reason. The lead hears NO-PROGRESS once at the
 * silence's start, whatever the lane's thread, and once more idleEscalateMin later if it is still working and silent.
 * For an idle one the lead hears IDLE-ESCALATE idleEscalateMin after the silence's first nudge, then after twice the previous wait.
 * Every read and the nudge go through the lane's runner: `view` (the supervisor round's cached reads), else `deps.ops`.
 * A lane whose machine is not `admitted` (its runner has no admitted connection) is skipped, and so is a lane waiting on
 * its own blocking question or request (decision-store.ts laneOwnerWait): it parked its goal and ended its turn, and the
 * answer wakes it. Once that wait ends its silence counts from the close (or the direct answer), not from the question.
 * One lane's failure is a `warn` act and never stops the others.
 */
export const freshnessTick = async (deps: FlowDeps, view?: SweepView, reports?: LaneReportStore, admitted: (machine?: string) => boolean = () => true): Promise<SweepAct[]> => {
  const acts: SweepAct[] = [];
  const now = deps.clock.now();
  const reads: LaneReads = view ?? deps.ops;
  let rows: Map<string, number> | undefined;
  let owner: LaneOwnerWait | undefined;
  const open = await deps.registry.open();
  for (const lane of open) {
    try {
      // A web-manual lane waits for its owner, and so does one the owner took over: never nudged, escalated or
      // interrupted. A released takeover's silence counts from the release (registry.ts takeoverReleased).
      if (!admitted(lane.machine) || ownerDriven(lane)) continue;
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
      if (rowAt !== undefined && now - rowAt < deps.tunables.nudgeAfterMin * 60_000) continue;
      const heard = Math.max(lastHeard(lane), rowAt ?? -Infinity, owner.resolvedAt.get(lane.key) ?? -Infinity);
      const silentMs = now - heard;
      const silentMin = Math.round(silentMs / 60_000);
      let current = lane;
      // Only this sweep's own fields are written, onto the fresh lane: a pause, objection or claim made meanwhile stands.
      const save = async (fields: Partial<Lane>): Promise<void> => {
        current = { ...current, ...fields };
        await deps.registry.patch(lane.key, fields);
      };
      if (silentMs >= deps.tunables.nudgeAfterMin * 60_000) {
        // The lane is nudged on the nextNudgeMin schedule for this silence; lastNudgeAt at or after `heard` is this
        // silence's last nudge (a NO-PROGRESS counts as one), and a report or reply restarts the schedule.
        const nudgedAt = current.lastNudgeAt !== undefined && current.lastNudgeAt >= heard ? current.lastNudgeAt : undefined;
        const dueMs = nextNudgeMin(nudgedAt === undefined ? undefined : (nudgedAt - heard) / 60_000, deps.tunables) * 60_000;
        // The pane's agent status (read by the lane's runner) decides.
        if ((await reads.status(lane)).status === "working") {
          // A working lane's turn is never interrupted and nothing is posted for it. The lead hears once at the silence's
          // start, which also anchors its one later reminder; an autopilot lane (thread none) included.
          if (nudgedAt === undefined) {
            await save({ lastNudgeAt: now, idleEscalations: 0, lastIdleEscalateAt: now });
            acts.push({ kind: "no-progress", lane: lane.key, detail: `${silentMin} min without a thread update while working` });
          }
          if (deps.config.nudgeWorking === "rpc" && silentMs >= dueMs) {
            // Over omo's thread RPC only: a runner that cannot (or is too old to promise it) sends nothing, and the
            // schedule moves on either way, so a refused nudge is tried again at the next due minute, not every tick.
            let refusal = "not delivered";
            const delivery = await deps.ops.send(lane, nudgeText(lane, silentMin, deps.config.ownerLanguage), {
              rpcOnly: true, refuseWhileAsking: true, onFailed: (why) => { refusal = why; },
            });
            await save({ lastNudgeAt: now });
            acts.push({ kind: "nudged", lane: lane.key, detail: delivery === "failed"
              ? `${silentMin} min silent while working, not sent: ${refusal.replace(/\s+/g, " ").slice(0, 200)}`
              : `${silentMin} min silent while working, delivery ${delivery} over rpc` });
          }
          const since = current.lastIdleEscalateAt;
          if (current.idleEscalations === 0 && since !== undefined && now - since >= deps.tunables.idleEscalateMin * 60_000) {
            await save({ idleEscalations: 1, lastIdleEscalateAt: now });
            const after = deps.config.nudgeWorking === "rpc" ? "its first NO-PROGRESS and nudge" : "its first NO-PROGRESS (nudgeWorking off)";
            acts.push({ kind: "no-progress", lane: lane.key, detail: `${silentMin} min without a thread update while working, still silent ${deps.tunables.idleEscalateMin} min after ${after}; read its pane, steer it, or dori close ${lane.key}` });
          }
        } else {
          let delivered = false;
          if (silentMs >= dueMs) {
            // A question prompt on the lane's screen is the owner's to answer: the runner refuses to type over it.
            const delivery = await deps.ops.send(lane, nudgeText(lane, silentMin, deps.config.ownerLanguage), { refuseWhileAsking: true });
            if (delivery !== "failed") {
              delivered = true;
              // The silence's first idle nudge anchors IDLE-ESCALATE; later re-nudges leave the escalation count alone.
              const first = nudgedAt === undefined || current.idleEscalations === undefined || current.lastIdleEscalateAt === undefined;
              await save(first ? { lastNudgeAt: now, idleEscalations: 0, lastIdleEscalateAt: now } : { lastNudgeAt: now });
              acts.push({ kind: "nudged", lane: lane.key, detail: `${silentMin} min silent, delivery ${delivery}` });
            } else if ((current.lastNudgeFailedAt ?? 0) < heard) {
              // Not typed (its input line holds other text, or the pane is not live) or not submitted: not counted as
              // nudged, so the next tick tries again; the lead hears it once per silence.
              await save({ lastNudgeFailedAt: now });
              acts.push({ kind: "nudged", lane: lane.key, detail: `${silentMin} min silent, delivery failed; retried each tick` });
            }
          }
          const count = current.idleEscalations;
          const since = current.lastIdleEscalateAt;
          if (!delivered && nudgedAt !== undefined && count !== undefined && since !== undefined
            && now - since >= deps.tunables.idleEscalateMin * 2 ** count * 60_000) {
            // Nudged this silence and still idle with no update: the lead hears too, idleEscalateMin after the first
            // nudge and then after twice the previous wait each time, while the lane keeps getting its nudges.
            await save({ idleEscalations: count + 1, lastIdleEscalateAt: now });
            acts.push({ kind: "idle-escalate", lane: lane.key, detail: `${silentMin} min silent and idle despite repeated nudges (escalation ${count + 1}); read its pane, steer it, or dori close ${lane.key}` });
          }
        }
      }
    } catch (e) {
      // As in watchTick: a lane whose runner dropped its connection mid-tick is the supervisor's RUNNER_UNAVAILABLE line.
      if ((e as { code?: unknown } | null)?.code === "RUNNER_UNAVAILABLE" && !admitted(lane.machine)) continue;
      acts.push({ kind: "warn", lane: lane.key, detail: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200) });
    }
  }
  return acts;
};
