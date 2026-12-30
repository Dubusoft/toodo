import { eventClass, forLead } from "./event-policy.ts";
import type { Registry } from "./registry.ts";
import type { Event, Journal, JournalCore, LaneOutcome } from "./supervise-journal.ts";

/**
 * Lane finish records: one lane result wakes the lead once. A lane claimed done (LANE_DONE_CLAIMED <key>, or
 * LANE_DONE_VERIFIED <key> when the supervisor settles the claim itself) or finished (LANE_CLOSED <key>, LANE_FINISHED
 * <key> for one that stays open for its owner, or CI_MERGED ... lane=<key>) opens one record per lane key, which its
 * later finish events join; a rejected claim (LANE_NOT_DONE, or the lead's `dori object-done`) drops the record it
 * opened while no real outcome has joined it.
 *
 * A finish event that joins the record with nothing new for the lead is quiet and wakes no one (supervise-delivery.ts);
 * it rides along with the next delivery. That is a claimed lane's first CI_MERGED, or one at a PR head the record
 * already saw merged: the merge closes the lane at once (done-flow.ts mergeConfirmed). Once an event of the record has
 * woken the lead, a close whose Toodo task the supervisor finished (`toodo=done`, or `toodo=not-adopted` for a lane
 * closed not adopted; task-finish.ts), or that has none (`toodo=no-task`) or was told before (`toodo=handed-over`), and
 * the lane's AUTOPILOT_LANE_DONE are quiet too. A claim, a close the lead still has work on, and a merge at another PR
 * head always wake; so do the failure lines (LANE_NOT_DONE, TOODO_TASK_NOT_COMPLETED, AUTOPILOT_LANE_FAILED), which
 * never join a record.
 */

/** A record is kept this long after its last event, so a late outcome event of the same lane still joins it. */
export const OUTCOME_KEEP_MS = 7 * 24 * 60 * 60_000;

const LANE_KEY = /^[\w.-]+$/;

const isClaim = (line: string): boolean => line.startsWith("LANE_DONE_CLAIMED ") || line.startsWith("LANE_DONE_VERIFIED ");
const REJECTED = "LANE_NOT_DONE ";
const MERGED = "CI_MERGED ";
const AUTOPILOT_DONE = "AUTOPILOT_LANE_DONE ";
/** An end after which nothing is left for the lead: the supervisor finished the lane's Toodo task, or it has none. */
const FINISHED_CLOSE = /^LANE_(?:CLOSED|FINISHED) \S+ (?:closed|finished)\b.* toodo=(?:done|not-adopted|no-task|handed-over)(?= |$)/;

/** The PR head a `CI_MERGED ... head=<sha> ...` line names. */
const mergedHead = (line: string): string | undefined => (line.startsWith(MERGED) ? / head=(\S+)/.exec(line)?.[1] : undefined);

const keyOf = (lane: string | undefined): string | undefined => (lane && LANE_KEY.test(lane) ? lane : undefined);

/**
 * The lane a record-opening event names: a done claim `LANE_DONE_CLAIMED <key> ...` (or `LANE_DONE_VERIFIED <key>
 * ...`), or a finished lane `LANE_CLOSED <key> ...` / `LANE_FINISHED <key> ...` / `CI_MERGED ... lane=<key> ...`. A
 * machine lane's LANE_AUTO_CLAIMED names none.
 */
const outcomeLane = (line: string): string | undefined =>
  keyOf(line.startsWith("LANE_CLOSED ") || line.startsWith("LANE_FINISHED ") || isClaim(line) ? line.split(" ")[1] : line.startsWith(MERGED) ? / lane=(\S+)/.exec(line)?.[1] : undefined);

/**
 * The lane an autopilot lane's done outcome names (`AUTOPILOT_LANE_DONE #<task> lane=<key> ...`): it joins a record,
 * never opens one.
 */
const riderLane = (line: string): string | undefined => keyOf(line.startsWith(AUTOPILOT_DONE) ? / lane=(\S+)/.exec(line)?.[1] : undefined);

/** The lane whose done claim was rejected: `LANE_NOT_DONE <key> ...`. */
const rejectedLane = (line: string): string | undefined => keyOf(line.startsWith(REJECTED) ? line.split(" ")[1] : undefined);

export class OutcomeTracking {
  constructor(private readonly core: JournalCore) {}

  private get journal(): Journal { return this.core.journal; }
  private set journal(journal: Journal) { this.core.journal = journal; }

  /**
   * A live done claim or finished-lane event opens its lane's record; a later one of the same lane (the claim, then its
   * seen-claim close; CI_MERGED, then LANE_CLOSED) joins it. Only an event that reaches the lead counts. A record
   * opened by a claim stays marked `claim` until a real outcome joins it; LANE_NOT_DONE drops such a record. The caller
   * persists.
   */
  track(event: Event): void {
    const rejected = rejectedLane(event.line);
    if (rejected) { this.drop((outcome) => outcome.lane === rejected && outcome.claim === true); return; }
    const rider = riderLane(event.line);
    const lane = outcomeLane(event.line) ?? rider;
    const cls = eventClass(event.line, this.core.deps.tunables.eventPolicy);
    if (!lane || !forLead(cls)) return;
    const outcomes = this.journal.outcomes ?? [];
    const at = outcomes.findIndex((outcome) => outcome.lane === lane);
    const found = at < 0 ? undefined : outcomes[at];
    if (found?.events?.includes(event.id) || (rider && !found)) return;
    // Claim-only while every event in the record is a claim.
    const claim = isClaim(event.line) && (!found || found.claim === true);
    const head = mergedHead(event.line);
    const heads = found?.heads ?? [];
    // A merge after the claim (of the claimed head, or one already merged) adds nothing the lead must do now.
    const merge = event.line.startsWith(MERGED) && found?.claimed === true && (!heads.length || (head !== undefined && heads.includes(head)));
    // A record from before `woke` was kept counts its claim as the wake.
    const woke = found?.woke === true || found?.claimed === true;
    // The lead already woke for this lane's result: a finished close or the autopilot outcome adds nothing it must do now.
    const quiet = merge || (woke && (rider !== undefined || FINISHED_CLOSE.test(event.line)));
    const now = event.at ?? this.core.deps.clock.now();
    const { claim: _was, ...kept } = found ?? { lane, since: now };
    const next: LaneOutcome = {
      ...kept, last: now, events: [...(kept.events ?? []), event.id], ...(claim ? { claim } : {}),
      ...(isClaim(event.line) ? { claimed: true as const } : {}),
      ...(head && !heads.includes(head) ? { heads: [...heads, head] } : {}),
      ...(quiet ? { quiet: [...(kept.quiet ?? []), event.id] } : {}),
      ...(woke || (cls === "lead-urgent" && !quiet) ? { woke: true as const } : {}),
    };
    this.journal = { ...this.journal, outcomes: at < 0 ? [...outcomes, next] : outcomes.map((outcome, i) => (i === at ? next : outcome)) };
  }

  /** Drops the records `gone` names; whether there was one. */
  private drop(gone: (outcome: LaneOutcome) => boolean): boolean {
    const outcomes = this.journal.outcomes ?? [];
    const kept = outcomes.filter((outcome) => !gone(outcome));
    if (kept.length === outcomes.length) return false;
    this.journal = { ...this.journal, outcomes: kept };
    return true;
  }

  /** Event `id` joined its lane's finish record with nothing new for the lead: it must not wake it (supervise-delivery.ts). */
  quiet(id: string): boolean {
    return (this.journal.outcomes ?? []).some((outcome) => outcome.quiet?.includes(id));
  }

  /**
   * Drops the records past OUTCOME_KEEP_MS, and a claim-only one once the registry holds an objection made at or after
   * it opened: `dori object-done` writes only the registry and is never an event. An event may join a record while the
   * registry is read, so the drop compares the records themselves.
   */
  async prune(registry: Pick<Registry, "read">): Promise<void> {
    const rejected = new Set<LaneOutcome>();
    for (const outcome of this.journal.outcomes ?? []) {
      const objection = outcome.claim ? (await registry.read(outcome.lane))?.objection : undefined;
      if (objection && Date.parse(objection.at) >= outcome.since) rejected.add(outcome);
    }
    const now = this.core.deps.clock.now();
    if (this.drop((outcome) => rejected.has(outcome) || now - (outcome.last ?? outcome.since) >= OUTCOME_KEEP_MS)) this.core.persist("normal");
  }
}
