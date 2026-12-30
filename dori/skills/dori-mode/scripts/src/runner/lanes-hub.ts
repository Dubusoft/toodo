import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { askingLine, REPORTED_QUESTION } from "../ask-user.ts";
import { markClosedInLane, markTimedOutInLane } from "../decision-store.ts";
import { ackLaneMessage, LaneMessageError, type LaneMessageStore, openLaneMessages } from "../lane-messages.ts";
import { queueSteering } from "../lane-steering.ts";
import { LANE_QUESTION_TOOL_DOC } from "./decision-text.ts";
import type { ModelStop } from "./model-stop.ts";
import { laneGeneration, type LaneReportStore } from "../lane-report-store.ts";
import type { RecoveryLane } from "../recover.ts";
import { type Observation, settleAttempted, type SupervisorReadback } from "./durability.ts";
import { type AttemptRow, HUB_FILE } from "./hub.ts";
import { LOCAL_RUNNER } from "./serve.ts";
import { LANE_KEY, statusOf, takesOwnerInput, type Lane, type Registry } from "../registry.ts";
import { laneLineText } from "../lead-activity.ts";
import type { SupervisorLaneActivity } from "../../../../../../src/lib/supervisor-status.ts";
import { journalId, type AnyRunnerEvent, type CommandStatusState, type InventoryLane } from "./protocol.ts";
import type { LaneBriefFiles, LaneFileReceipt } from "./protocol.ts";
import { installLaneReports, validateLaneOutput, checkLaneReportText } from "../lane-files.ts";
import { snapshotRefusal } from "../lane-result.ts";
import { invalidFiles, LaneFileError, checkLaneFilesBody } from "../lane-file-contract.ts";
import { RunnerUnavailable } from "./call.ts";
import { recoveryFields, startAgainFailedNotice, type ProfileRefusal } from "../launch.ts";
import { profileRecoveryNotice, runnerProfileRefusal } from "../launch-profile.ts";
import { isAutopilotLane } from "../autopilot.ts";

/**
 * The supervisor side of runner-owned lanes (design 4.4, 4.5, 5.7).
 *
 * Ownership: `Lane.runner` names the runner that owns a lane. An event about a lane is taken only from the runner whose
 * authenticated connection carried it and that `Lane.runner` names; anything else - another runner's lane - is
 * dropped as `RUNNER_FORGED_EVENT runner=<label> key=<key>` (urgent). An event for a key the registry has no lane for at all is
 * not a forgery: the authenticated runner reports a live lane the registry lost (a launch released while the runner
 * kept the lane), so it is dropped as `LANE_ORPHAN <key> runner=<label>` under the id the hello inventory uses, raised
 * once per runner and key. The hub still
 * acks it, so the runner does not resend it forever. The line's id is the forged identity (runner, key, event type, the
 * lane's owner and generation), not the frame: the same forgery repeated is journaled once, a new one is a new alert. One exception: an observation (`lane.state`, `lane.progress`)
 * from a runner about an open lane on its own machine that no runner owns yet (a legacy lane no runner has
 * adopted yet) is dropped here without a line: a runner observes every lane on its host. That runner's `lane.started`, `lane.report` or `lane.asking` about such a lane
 * is still forged: it controls no lane it does not own.
 *
 * Reports: a `lane.report` becomes a row of the lane report store, its `source` the event's journal id, so the same
 * event imported again (`dori runner evacuate`) is the same row. The store's routing then does the rest exactly as for
 * a local `dori report`: a done report goes through `claimDone` (registry first, then the journal; the same evidence
 * again is `LANE_DONE_ALREADY_CLAIMED`), the rest is journaled or posted to the thread.
 *
 * Acks: the owner's `lane.ack` (the lane ran `dori report ack <id>`) applies `ackLaneMessage` to the message store; a
 * `LaneMessageError` is the digest line `LANE_ACK_FAILED <key> <id> <reason>`.
 *
 * Signals: the owner's `lane.state` dead is urgent `RUNNER_LANE_DEAD` (with the runner's `reason=` when it gave one;
 * dropped for a closed lane, one with a launch reservation or a pending recovery, and one about another pane; raised once
 * per lane and pane: `Lane.deadAlertPane` holds it back until a working or idle `lane.state` for that pane or a
 * `lane.started` clears it), its `lane.asking` is urgent `LANE_ASKING` (the line
 * ask-user.ts raises for a local lane's on-screen question), and a failed `lane.start` or `lane.recover` result is urgent
 * `RUNNER_LAUNCH_FAILED` or `RUNNER_RECOVER_FAILED`; each under a stable id from the runner label and the event's seq.
 * A `lane.recover` for a lane its runner does not know says nothing while recovery starts that lane again (recover.ts).
 *
 * Inventory (the hello): a lane the runner owns that its inventory lacks is marked `recoveryPending` and sent
 * `lane.recover` (a lane with no pane yet is skipped: it still waits for its queued `lane.start`); the owner's next
 * `lane.started` for it clears `recoveryPending` with its new pane (a `lane.started` is applied only for a lane with no pane yet, a `recoveryPending` lane, or the lane's current pane; any other is a stale replay and is ignored). The hello also
 * records the journal head as `recoveryAfter`: a start journaled at or before it predates the recovery and is ignored too;
 * a lane without `recoveryAfter` (an older registry entry) takes any start of its owner. A `lane.started` for a closed lane
 * is never applied: one closed with no pane (a launch cancelled before its start landed) gets `lane.close` and one
 * `LANE_STARTED_AFTER_CLOSE` line; one closed with its pane is a replay. A start for a reservation its launch stopped
 * waiting for (`launchUnconfirmed`) releases it: `LAUNCH_CONFIRMED_LATE`. A key in the inventory with no open lane in the registry is `LANE_ORPHAN <key>` and gets no registry
 * entry, unless the archive holds that key closed, owned by the same runner, in the same pane (an open lane that no runner owns is left alone);
 * a lane in both whose pane, tab or session differs takes the runner's values for those three only.
 *
 * Lane events are read back from the hub's own journal (`runner_events`), not taken from the connection: the hub
 * acks an event once it is in that journal, so a supervisor that stops before storing a report finds the event there
 * on its next pass and stores it then. Everything done with an event is idempotent (a report's `source`, stable ids).
 */

export type PreparedLaneRecovery = {
  readonly cmdId: string;
  // Hello recovery has no runner record and sends no attachments (addendum 9).
  readonly briefText?: string;
  readonly files?: LaneBriefFiles;
  readonly notes: readonly string[];
};
export type LaneHubDeps = {
  readonly stateDir: string;
  readonly newFileRunId?: () => string;
  readonly fileStep?: (name: string) => void;
  readonly prepareRecovery: (label: string, key: string, runId: string) => Promise<PreparedLaneRecovery>;
  readonly registry: Pick<Registry, "read" | "open" | "update">;
  readonly reports: () => LaneReportStore | undefined;
  /** Journals a line under a stable id. */
  readonly emit: (id: string, line: string) => void;
  readonly now: () => number;
  /** Sends a command to the runner; undefined when it is not connected. */
  readonly recover: (label: string, key: string, prepared: PreparedLaneRecovery) => number | undefined;
  /** Sends `lane.close` for `key` to the runner under `cmdId`; undefined when it is not connected. */
  readonly close?: (label: string, key: string, cmdId: string) => number | undefined;
  /** The runner journal's newest position (0 when empty); a recovery records it so older journaled starts stay stale. */
  readonly journalHead?: () => number;
  /** The lane message store a `lane.ack` is applied to; without it an ack is a failed event (retried from the journal). */
  readonly messages?: () => LaneMessageStore | undefined;
  /** Pushes the lane's current notice (status, objection, claim) to its runner; called for every lane the runner owns at its hello. */
  readonly notify?: (label: string, lane: Lane) => Promise<void> | void;
};

/** Live lines are not journal events. Check the authenticated owner before taking one, and retire it on the
 * next panel pass if the lane stopped working, changed hands or was relaunched. */
export class LaneActivities {
  private readonly items = new Map<string, { owner: string; generation: number; item: SupervisorLaneActivity }>();

  async accept(registry: Pick<Registry, "read">, label: string, body: SupervisorLaneActivity & { key: string }) {
    const { key, doing, at } = body;
    if (!LANE_KEY.test(key) || !/^[a-z][a-z0-9-]{0,63}$/.test(doing)) return;
    const lane = await registry.read(key);
    if (!lane || lane.runner !== label || statusOf(lane) !== "working") return;
    const text = doing !== "thinking" && body.text && laneLineText(body.text);
    const step = body.step && laneLineText(body.step);
    this.items.set(key, {
      owner: label, generation: laneGeneration(lane),
      item: { doing, at, ...(text ? { text } : {}), ...(step ? { step } : {}) },
    });
  }

  snapshot(open: readonly Lane[]): ReadonlyMap<string, SupervisorLaneActivity> {
    const working = new Map(open.filter((lane) => statusOf(lane) === "working").map((lane) => [lane.key, lane]));
    const lines = new Map<string, SupervisorLaneActivity>();
    for (const [key, { owner, generation, item }] of this.items) {
      const lane = working.get(key);
      if (lane?.runner === owner && laneGeneration(lane) === generation) lines.set(key, item);
      else this.items.delete(key);
    }
    return lines;
  }
}

const patch = async (deps: LaneHubDeps, key: string, fields: Partial<RecoveryLane>): Promise<void> => {
  await deps.registry.update(key, (current) => (current ? { ...current, ...fields } : undefined));
};

const LANE_EVENTS = new Set(["lane.started", "lane.state", "lane.report", "lane.asking", "lane.progress", "lane.ack"]);

/** Lane events that only describe what a runner sees. */
const OBSERVATION_EVENTS = new Set(["lane.state", "lane.progress"]);

/** A runner's observation of an open lane on its own machine that no runner owns yet: it observes every lane on its host (observe.ts). */
const ownMachineObservation = (label: string, frame: AnyRunnerEvent, lane: Lane): boolean =>
  OBSERVATION_EVENTS.has(frame.type) && !lane.runner && !lane.closedAt
  && (label === LOCAL_RUNNER ? !lane.machine : lane.machine === label);

type JournaledLaneEvent = { readonly rowid: number; readonly label: string; readonly frame: AnyRunnerEvent };

const EVENT_LINE = /^RUNNER_EVENT runner=(\S+) seq=(\d+) type=(lane\.\S+|cmd\.result) (.*)$/s;

/** The cmdId prefix the supervisor gives a `lane.start`: `lane-start:<key>:<ms>`. */
const LANE_START_CMD = /^lane-start:([^:]+):\d+$/;
/** The cmdId prefix supervise-loop.ts gives a `lane.recover`: `recover:<key>:<ms>`. */
const RECOVER_CMD = /^recover:([^:]+):\d+$/;

/** Whether a runner's failure says it holds no lane of that key. */
export const laneUnknown = (detail: string): boolean => /\bRUNNER_LANE_UNKNOWN\b/.test(detail);

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, " ");
  return /\bLANE_[A-Z_]+\b/.test(flat) ? flat : flat.slice(0, 200);
};

/** The journal column laneEventsAfter orders by: `position`, or `rowid` in a journal from before that column. */
const positionColumn = (db: Database): string =>
  (db.query("PRAGMA table_info(runner_events)").all() as { name: string }[]).some((column) => column.name === "position") ? "position" : "rowid";

/** The newest position in the hub's journal, in laneEventsAfter's numbering; 0 when there is no journal or it is empty. */
export const runnerJournalHead = (stateDir: string): number => {
  const path = join(stateDir, HUB_FILE);
  if (!existsSync(path)) return 0;
  const db = new Database(path, { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runner_events'").get()) return 0;
    const row = db.query(`SELECT MAX(${positionColumn(db)}) AS head FROM runner_events`).get() as { head: number | null };
    return row.head ?? 0;
  } finally {
    db.close();
  }
};

/** The lane events in the hub's journal after `afterRowid`, oldest first; a line that does not parse is skipped. */
export const laneEventsAfter = (stateDir: string, afterRowid: number): JournaledLaneEvent[] => {
  const path = join(stateDir, HUB_FILE);
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runner_events'").get()) return [];
    const position = positionColumn(db);
    const rows = db.query(`SELECT ${position} AS rowid, line FROM runner_events WHERE ${position} > ? ORDER BY ${position}`).all(afterRowid) as { rowid: number; line: string }[];
    return rows.flatMap(({ rowid, line }) => {
      const m = EVENT_LINE.exec(line);
      if (!m) return [];
      try {
        const frame = { v: 1, runner: m[1], gen: 0, epoch: 0, seq: Number(m[2]), type: m[3], body: JSON.parse(m[4] as string) } as unknown as AnyRunnerEvent;
        return [{ rowid, label: m[1] as string, frame }];
      } catch {
        return [];
      }
    });
  } finally {
    db.close();
  }
};

type LaneEventFrame<T extends AnyRunnerEvent["type"]> = Extract<AnyRunnerEvent, { readonly type: T }>;

/** Ends the recovery of a lane whose runner lacks its agent profile, as recover.ts does when it sees the refusal first. */
const stopRecovery = async (deps: LaneHubDeps, lane: Lane, refusal: ProfileRefusal): Promise<void> => {
  const { id, line } = profileRecoveryNotice(lane, refusal);
  deps.emit(id, line);
  await patch(deps, lane.key, { recoveryPending: true, recoveryExhausted: true });
};

const onCmdResult = async (deps: LaneHubDeps, label: string, frame: LaneEventFrame<"cmd.result">): Promise<void> => {
  // A refused or failed lane.start leaves a registered lane with no agent: the lead has to hear of it.
  const b = frame.body;
  if (b.state !== "failed") return;
  const failedKey = RECOVER_CMD.exec(b.cmdId)?.[1] ?? LANE_START_CMD.exec(b.cmdId)?.[1];
  let retired = false;
  if (failedKey) await deps.registry.update(failedKey, (current) => {
    const lane = current as RecoveryLane | null;
    const proposal = lane?.fileProposal;
    if (!lane || lane.closedAt || lane.runner !== label || !proposal || proposal.cmdId !== b.cmdId
      || lane.pendingFileRun?.id !== proposal.runId) return undefined;
    // The final result proves this proposal did not start. Never retire a newer writer's pending run.
    retired = true;
    return { ...lane, ...recoveryFields(proposal.prior) };
  });
  const recoverKey = RECOVER_CMD.exec(b.cmdId)?.[1];
  if (recoverKey) {
    // A failed lane.recover leaves the lane recoveryPending with no agent the runner knows of.
    const lane = await deps.registry.read(recoverKey);
    if (!lane || lane.closedAt || lane.runner !== label) return;
    const refusal = runnerProfileRefusal(lane, b.detail);
    const ownAttempt = b.cmdId === `recover:${recoverKey}:${lane.lastRecoveryAt}`;
    // A replayed result of an earlier attempt must not stop a lane recovered since.
    if (refusal && ownAttempt) return stopRecovery(deps, lane, refusal);
    // Recovery starts the lane again: at once after its own attempt, at its next sweep after a hello's lane.recover.
    // The sweep takes only working lanes it has not given up. A start that fails too is reported on its own.
    if (laneUnknown(b.detail) && (ownAttempt || (statusOf(lane) === "working" && !(lane as RecoveryLane).recoveryExhausted))) return;
    deps.emit(`runner-recover-failed:${label}:${frame.seq}`, `RUNNER_RECOVER_FAILED ${recoverKey} runner=${label} ${oneLine(b.detail)}; the lane was not recovered: fix the runner and let it reconnect, or dori close ${recoverKey} --cancelled --reason TEXT and launch again`);
    return;
  }
  const key = LANE_START_CMD.exec(b.cmdId)?.[1];
  if (!key) return;
  const lane = await deps.registry.read(key);
  if (!lane || lane.closedAt || lane.runner !== label || (lane.pane && !retired)) return;
  const refusal = runnerProfileRefusal(lane, b.detail);
  if (retired && lane.lastRecoveryAt !== undefined) {
    if (refusal) return stopRecovery(deps, lane, refusal);
    const { id, line } = startAgainFailedNotice(lane, b.detail);
    deps.emit(id, line);
    return;
  }
  // The autopilot execution still waiting on this start reports the refusal itself, also after a crash.
  if (refusal && isAutopilotLane(lane) && lane.launchReservation && !lane.launchUnconfirmed) return;
  deps.emit(`runner-launch-failed:${label}:${frame.seq}`, `RUNNER_LAUNCH_FAILED ${key} runner=${label} ${oneLine(b.detail)}; the lane has no agent: ${refusal?.fix ?? "fix the runner"}, dori close ${key} --cancelled --reason TEXT and launch again`);
  return;
};

const onStarted = async (deps: LaneHubDeps, label: string, frame: LaneEventFrame<"lane.started">, lane: Lane, key: string, position: number | undefined): Promise<void> => {
  const b = frame.body;
  if (lane.closedAt) {
    // A lane closed with a pane was started and its close took that pane: this is a replay. A lane closed with no pane
    // was cancelled while its start was still out: that start landed late, and its agent is stopped, not recorded.
    if (lane.pane) return;
    const sent = deps.close?.(label, key, `late-start-close:${key}:${frame.seq}`);
    deps.emit(`lane-started-after-close:${label}:${frame.seq}`, `LANE_STARTED_AFTER_CLOSE ${key} runner=${label} pane=${b.pane} started after the lane was closed; ${sent === undefined ? "the runner is not connected, so lane.close was not sent: the agent may still run in that pane" : "lane.close sent to stop it"}`);
    return;
  }
  // A replayed journal can hold an old start: only a first launch, an outstanding recovery or the current pane applies.
  const lr = lane as RecoveryLane;
  if (lr.pane && !lr.recoveryPending && lr.pane !== b.pane) return;
  // A start journaled before the hello that asked for the recovery is not the recovery's.
  if (lr.recoveryPending && position !== undefined && lr.recoveryAfter !== undefined && position <= lr.recoveryAfter) return;
  if ((lane.fileRun || lane.pendingFileRun) && (!b.fileRun || ![lane.fileRun?.id, lane.pendingFileRun?.id].includes(b.fileRun.id))) return;
  // A lane registered with no file run whose runner starts it in the pane it already holds, carrying one, was
  // re-adopted (lanes.ts readopt: the runner kept a lane the supervisor lost): it takes the runner's run, so its done
  // report counts.
  const takesRun = (l: Lane): boolean => Boolean(b.fileRun && !l.fileRun && !l.pendingFileRun && l.pane === b.pane);
  if (b.fileRun && !takesRun(lane) && (b.fileRun.requiredReport !== (b.fileRun.id === lane.pendingFileRun?.id ? lane.pendingFileRun : lane.fileRun)?.requiredReport)) return;
  // A start or a recovery: either way the lane runs again, so a pending recovery (reconcileInventory) is over.
  // A launch that gave up waiting (launchUnconfirmed) left its reservation paused: this start confirms it.
  const late = Boolean(lane.launchReservation && lane.launchUnconfirmed);
  await deps.registry.update(key, (current) => {
    if (!current || current.closedAt || current.runner !== label
      || (b.fileRun && !takesRun(current) && ![current.fileRun?.id, current.pendingFileRun?.id].includes(b.fileRun.id))) return undefined;
    return { ...current,
    asking: undefined,
    pane: b.pane, tab: b.tab, ...(b.session ? { session: b.session } : {}),
    ...(b.fileRun ? { fileRun: b.fileRun, pendingFileRun: undefined } : {}),
    fileProposal: undefined, recoveryPending: undefined, recoveryAfter: undefined, recoveryPreviousPane: undefined, recoveryExhausted: undefined, deadAlertPane: undefined,
    ...(late ? { status: undefined, launchReservation: undefined, launchUnconfirmed: undefined } : {}),
  }; });
  if (late) deps.emit(`launch-confirmed-late:${label}:${frame.seq}`, `LAUNCH_CONFIRMED_LATE ${key} runner=${label} pane=${b.pane} the runner started the lane after its launch stopped waiting; the reservation is released and the lane is working`);
  return;
};

const onState = async (deps: LaneHubDeps, label: string, frame: LaneEventFrame<"lane.state">, lane: Lane, key: string): Promise<void> => {
  const pane = frame.body.pane ?? "";
  if (frame.body.status === "working" || frame.body.status === "idle") {
    // Alive again on the pane its last dead named: a later dead there is news again.
    if (lane.deadAlertPane !== undefined && lane.deadAlertPane === pane) {
      await deps.registry.update(key, (current) => current?.deadAlertPane === pane ? { ...current, deadAlertPane: undefined } : undefined);
    }
    return;
  }
  if (frame.body.status !== "dead") return;
  // A dead replayed from the journal can predate what the lane is now: a closed lane, a launch still being
  // reserved, a recovery already under way, or another pane than the lane's own say nothing about its agent.
  const lr = lane as RecoveryLane;
  if (lr.closedAt || lr.launchReservation || lr.recoveryPending) return;
  if (frame.body.pane && lr.pane && frame.body.pane !== lr.pane) return;
  // One alert per lane and pane: a dead the lead already heard of for this pane is not raised again.
  if (lane.deadAlertPane === pane) return;
  deps.emit(`runner-lane-dead:${label}:${frame.seq}`, `RUNNER_LANE_DEAD ${key} runner=${label}${frame.body.pane ? ` pane=${frame.body.pane}` : ""}${frame.body.reason ? ` reason=${frame.body.reason}` : ""} the lane's agent stopped on its runner: read its last report, then dori close ${key} --cancelled --reason TEXT or launch it again`);
  await deps.registry.update(key, (current) => current && !current.closedAt ? { ...current, deadAlertPane: pane } : undefined);
  return;
};

const setAsking = async (deps: LaneHubDeps, label: string, key: string, asking: true | undefined): Promise<void> => {
  await deps.registry.update(key, (lane) =>
    lane && !lane.closedAt && lane.runner === label && lane.asking !== asking ? { ...lane, asking } : undefined);
};

/** Records the omo session the owning runner saw an open lane's agent run; a closed lane keeps the one it had. */
const setOmoSession = async (deps: LaneHubDeps, label: string, key: string, omoSession: string): Promise<void> => {
  await deps.registry.update(key, (lane) =>
    lane && !lane.closedAt && lane.runner === label && lane.omoSession !== omoSession ? { ...lane, omoSession } : undefined);
};

/** What the lead reads of a lane whose model calls stopped it, by cause. */
const MODEL_STOP_TEXT = {
  login: "its AI sign-in ended or was refused: the supervisor tells the owner which account must sign in again and tells the lane to go on once one works; do not relaunch it",
  limit: "it hit a usage limit and nothing continues it: send it a message to go on once the limit resets",
  other: "its last model call failed and omo does not retry it: read its conversation, then send it a message to go on",
} as const satisfies Record<ModelStop["cause"], string>;

/** Records the failed model call a lane stopped on, or that its calls work again; the lead hears once of a stop. */
const setModelStop = async (deps: LaneHubDeps, label: string, frame: LaneEventFrame<"lane.progress">, key: string): Promise<void> => {
  if (!frame.body.modelStop) return;
  const { cause, ...rest } = frame.body.modelStop;
  let stopped: Lane | undefined;
  await deps.registry.update(key, (lane) => {
    if (!lane || lane.closedAt || lane.runner !== label) return undefined;
    if (cause === "none") return lane.modelStop ? { ...lane, modelStop: undefined } : undefined;
    if (lane.modelStop?.cause === cause && lane.modelStop.provider === rest.provider) return undefined;
    stopped = lane;
    return { ...lane, modelStop: { cause, ...rest, at: deps.now() } };
  });
  // The owner drives a web-manual lane and sees its state there.
  if (!stopped || stopped.webManual || cause === "none") return;
  deps.emit(`lane-model-stopped:${label}:${frame.seq}`,
    `LANE_MODEL_STOPPED ${key} runner=${label} cause=${cause}${rest.provider ? ` provider=${rest.provider}` : ""} ${MODEL_STOP_TEXT[cause]}`);
};

/** How the lead answers a LANE_ASKING prompt without typing into the lane's pane. */
const answerHint = (key: string): string => `answer: dori lane answer ${key} --option N (from 1) or --text TEXT`;

const onAsking = async (deps: LaneHubDeps, label: string, frame: LaneEventFrame<"lane.asking">, lane: Lane, key: string): Promise<void> => {
  if ("tracked" in frame.body && frame.body.tracked === true) await setAsking(deps, label, key, true);
  // A lane its owner works in without a task asks its owner alone, in its conversation.
  if (takesOwnerInput(lane)) return;
  // The question report owns delivery. Keep the wait, but never create a second LANE_ASKING obligation.
  if (frame.body.text === REPORTED_QUESTION) {
    deps.emit(`runner-lane-asking:${label}:${frame.seq}`, `LANE_QUESTION_REPORTED ${key} sent through question reports for owner decision routing`);
    return;
  }
  // The runner sends its own askingLine (lanes.ts); the line is rebuilt here around the owner-checked key. Its options
  // stay in the text the runner wrote, in order, so the lead picks one by its number with `dori lane answer`.
  // A runner on an older dori still sends the old prefix (", not dori report"), so both forms are stripped.
  const question = frame.body.text.replace(
    /^LANE_ASKING \S+ waits on an on-screen question(?: \(the owner sees it in the lane panel; do not dismiss or re-ask it\)|, not dori report): /,
    "",
  );
  deps.emit(`runner-lane-asking:${label}:${frame.seq}`, `${askingLine(key, { question, options: [], pending: 1 })} | ${answerHint(key)}`);
};

const onAck = async (deps: LaneHubDeps, label: string, frame: LaneEventFrame<"lane.ack">, key: string): Promise<void> => {
  const messages = deps.messages?.();
  if (!messages) throw new Error(`RUNNER_ACK_UNSTORED no lane message store for ${key}`);
  try {
    ackLaneMessage(messages, key, frame.body.id, deps.now());
  } catch (e) {
    if (!(e instanceof LaneMessageError)) throw e;
    deps.emit(`lane-ack-failed:${label}:${frame.seq}`, `LANE_ACK_FAILED ${key} ${frame.body.id} ${oneLine(e.message)}`);
  }
};

const onReport = async (deps: LaneHubDeps, label: string, frame: LaneEventFrame<"lane.report">, lane: Lane, key: string): Promise<void> => {
  const store = deps.reports();
  if (!store) throw new Error(`RUNNER_REPORT_UNSTORED no lane report store for ${key}`);
  const b = frame.body;
  const answering = b.replyTo !== undefined || b.token !== undefined;
  const refuse = (reason: string): void => {
    const id = `claim-refused-${label}-${frame.seq}`;
    const shared = deps.messages?.();
    const messages = shared ?? openLaneMessages(deps);
    try {
      if (!messages.get(id)) queueSteering(messages, deps.now(), lane, {
        id, subject: id, text: `[system] done claim not recorded: ${reason}`,
      });
    } finally { if (!shared) messages.close(); }
    deps.emit(`lane-report-refused:${label}:${frame.seq}`, reason);
  };
  if ((b.kind === "reply" || answering) && (!b.replyTo || !b.token || (b.kind !== "reply" && b.kind !== "blocked"))) {
    deps.emit(`lane-report-refused:${label}:${frame.seq}`, `LANE_REPORT_REFUSED ${key} ${b.kind}: replyTo and token go together, on reply (required) or blocked only`);
    return;
  }
  let fileReceipt: LaneFileReceipt | undefined;
  try {
    if (b.files && b.kind !== "done") throw invalidFiles(key, "report-kind");
    if (b.kind === "done") {
      if (lane.closedAt || (b.files && b.files.run.id !== lane.fileRun?.id)) {
        deps.emit(`lane-report-late:${label}:${frame.seq}`, `LANE_REPORT_LATE ${key} done ${oneLine(b.text)} (from a replaced session)`);
        return;
      }
      if (lane.fileRun && lane.resultBrief && (!b.files || b.files.tree?.files?.length === 0)) return refuse(snapshotRefusal(lane)!);
      if (lane.fileRun && !b.files) throw new LaneFileError("LANE_REPORT_FILES_MISSING", key, "this managed lane's done report has no file snapshot; claim done again through its runner");
      if (b.files && lane.fileRun) {
        validateLaneOutput(key, b.files, lane.fileRun);
        checkLaneReportText(key, b.text, b.evidence);
        checkLaneFilesBody(key, b);
        const refusal = snapshotRefusal(lane, b.files);
        if (refusal) return refuse(refusal);
        fileReceipt = await installLaneReports(deps.stateDir, key, b.files, {
          now: deps.now, emit: deps.emit, checkCurrent: () => deps.registry.read(key), step: deps.fileStep,
        });
      }
    }
  } catch (e) {
    if (!(e instanceof LaneFileError)) throw e;
    if (lane.resultBrief && b.kind === "done" && !e.transient && e.code !== "LANE_REPORT_STALE") return refuse(e.message);
    deps.emit(`lane-report-refused:${label}:${frame.seq}`, e.message);
    if (e.transient) throw e;
    return;
  }
  store.append({
    lane: key, generation: laneGeneration(lane), kind: b.kind, text: b.text, ...(b.evidence ? { evidence: b.evidence } : {}),
    ...(answering ? { replyTo: b.replyTo, token: b.token } : {}),
    at: deps.now(), source: journalId(label, frame.seq), ...(fileReceipt ? { fileReceipt } : {}),
  });
  await patch(deps, key, { lastRunnerReportAt: deps.now() });
};

/** `position`: the event's journal position, when it was read from the journal (laneEventsAfter). */
export const acceptLaneEvent = async (deps: LaneHubDeps, label: string, frame: AnyRunnerEvent, position?: number): Promise<void> => {
  if (frame.type === "cmd.result") return onCmdResult(deps, label, frame);
  if (!LANE_EVENTS.has(frame.type)) return;
  const key = (frame.body as { readonly key: string }).key;
  const lane = await deps.registry.read(key);
  if (lane && ownMachineObservation(label, frame, lane)) return;
  if (!lane) {
    const pane = (frame.body as { readonly pane?: string }).pane;
    deps.emit(`lane-orphan:${label}:${key}`, `LANE_ORPHAN ${key} runner=${label} sent ${frame.type} for it but the registry has no lane ${key}; adopt it${pane ? ` (dori adopt ${key} --machine ${label} --pane ${pane})` : ""} or stop it`);
    return;
  }
  if (lane.runner !== label) {
    deps.emit(`runner-forged:${JSON.stringify([label, key, frame.type, lane.runner ?? null, laneGeneration(lane)])}`, `RUNNER_FORGED_EVENT runner=${label} key=${key} type=${frame.type}${lane.runner ? ` owner=${lane.runner}` : " (no such runner lane)"}`);
    return;
  }
  switch (frame.type) {
    case "lane.started": return onStarted(deps, label, frame, lane, key, position);
    case "lane.state": return onState(deps, label, frame, lane, key);
    case "lane.asking": return onAsking(deps, label, frame, lane, key);
    case "lane.progress":
      if (frame.body.askingCleared && "tracked" in frame.body && frame.body.tracked === true) {
        await setAsking(deps, label, key, undefined);
      }
      // The lane's question tool call closed in omo: its forms still waiting on the owner close in the next decision
      // round (owner-decisions.ts closeStaleDecisions), which also clears the thread's waiting mark.
      if (frame.body.questionClosed?.length) markClosedInLane(deps.stateDir, lane, frame.body.questionClosed, LANE_QUESTION_TOOL_DOC, deps.now());
      // One that only timed out there keeps its forms open for a late answer.
      if (frame.body.questionTimedOut?.length) {
        markTimedOutInLane(deps.stateDir, lane, frame.body.questionTimedOut, LANE_QUESTION_TOOL_DOC, deps.now());
      }
      if (frame.body.omoSession) await setOmoSession(deps, label, key, frame.body.omoSession);
      await setModelStop(deps, label, frame, key);
      return;
    case "lane.ack": return onAck(deps, label, frame, key);
    case "lane.report": return onReport(deps, label, frame, lane, key);
    default: return;
  }
};

export const reconcileInventory = async (
  deps: LaneHubDeps, label: string, inventory: readonly InventoryLane[], trackAsking = false,
): Promise<void> => {
  const open = (await deps.registry.open()).filter((l) => !l.closedAt);
  const openKeys = new Set(open.map((l) => l.key));
  const owned = open.filter((l) => l.runner === label);
  const seen = new Map(inventory.map((l) => [l.key, l]));
  for (const lane of owned) {
    const runId = deps.newFileRunId?.() ?? randomUUID();
    const refusal = (e: unknown): void => deps.emit(`lane-recover-refused:${label}:${lane.key}:${runId}`, e instanceof Error ? e.message : String(e));
    try {
    if (lane.asking && !trackAsking) await setAsking(deps, label, lane.key, undefined);
    await deps.notify?.(label, lane);
    const there = seen.get(lane.key);
    if (!there) {
      // No pane yet: never started, its lane.start is still queued for this runner; there is nothing to recover.
      if (!lane.pane) continue;
      if (lane.pendingFileRun) continue;
      const prepared = await deps.prepareRecovery(label, lane.key, runId);
      prepared.notes.forEach((line, i) => deps.emit(`lane-recover-note:${label}:${lane.key}:${runId}:${i}`, line));
      const head = deps.journalHead?.();
      let saved: Lane | undefined;
      await deps.registry.update(lane.key, (current) => {
        if (!current || current.closedAt || current.runner !== label || current.fileRun?.id !== lane.fileRun?.id || current.pendingFileRun) return undefined;
        saved = current;
        return { ...current, ...(prepared.files ? { pendingFileRun: prepared.files.run } : {}), recoveryPending: true,
          fileProposal: { cmdId: prepared.cmdId, runId: prepared.files?.run.id, prior: recoveryFields(current) },
          recoveryPreviousPane: current.pane, ...(head !== undefined ? { recoveryAfter: head } : {}) };
      });
      if (!saved) continue;
      try {
        if (deps.recover(label, lane.key, prepared) === undefined) throw new RunnerUnavailable(label, "disconnected", "lane.recover was not sent");
      } catch (e) {
        if (e instanceof RunnerUnavailable) await deps.registry.update(lane.key, (current) => {
          const own = prepared.files ? current?.pendingFileRun?.id === prepared.files.run.id : current?.pendingFileRun === undefined && current?.recoveryAfter === head;
          if (!current || !own) return undefined;
          return { ...current, ...recoveryFields(saved!) };
        });
        throw e;
      }
      continue;
    }
    if (there.pane !== lane.pane || there.tab !== lane.tab || (there.session !== undefined && there.session !== lane.session)) {
      await patch(deps, lane.key, { pane: there.pane, tab: there.tab, ...(there.session !== undefined ? { session: there.session } : {}) });
    }
    } catch (e) { refusal(e); }
  }
  for (const [key, there] of seen) {
    if (openKeys.has(key)) continue;
    // A closed lane of this runner still listed in its pane is the archived lane, not an unknown agent.
    const known = await deps.registry.read(key);
    if (known?.closedAt && (known.runner ?? known.machine ?? LOCAL_RUNNER) === label && known.pane === there.pane) continue;
    deps.emit(`lane-orphan:${label}:${key}`, `LANE_ORPHAN ${key} runner=${label} runs on that runner but the registry has no open lane ${key}; adopt it or stop it`);
  }
};

/** A `lane.start` an earlier supervisor run sent to runner `label` and never saw answered (hub.ts `staleAttempts`). */
type OrphanedStart = { readonly label: string; readonly key: string; readonly cmdId: string };

/**
 * After a supervisor restart, before any runner event is taken: the launch behind each orphaned start died with the
 * earlier run, so nothing will commit the paused reservation it left. Each such reservation is handed to the runner's
 * answer, as for a launch that stopped waiting (launch.ts startFailure): one whose lane.started already landed (it has
 * a pane) is released now (`LAUNCH_CONFIRMED_LATE`), a paneless one is marked launchUnconfirmed so the late lane.started
 * releases it (onStarted). A lane without a reservation, closed, or owned by another runner is left alone.
 */
export const releaseOrphanedReservations = async (deps: Pick<LaneHubDeps, "registry" | "emit">, starts: readonly OrphanedStart[]): Promise<void> => {
  for (const { label, key, cmdId } of starts) {
    let released: string | undefined;
    await deps.registry.update(key, (current) => {
      if (!current || current.closedAt || current.runner !== label || !current.launchReservation) return undefined;
      if (current.pane) {
        released = current.pane;
        return { ...current, status: undefined, launchReservation: undefined, launchUnconfirmed: undefined };
      }
      return current.launchUnconfirmed ? undefined : { ...current, launchUnconfirmed: true };
    });
    if (released) deps.emit(`launch-confirmed-late:${label}:${cmdId}`, `LAUNCH_CONFIRMED_LATE ${key} runner=${label} pane=${released} the runner started the lane while the supervisor restarted; the reservation is released and the lane is working`);
  }
};

export type LaneStartReadbackDeps = {
  readonly registry: Pick<Registry, "read">;
  /** The `lane.start` commands an earlier supervisor run sent to `label` and never saw answered (hub.ts `staleAttempts`). */
  readonly attempts: (label: string) => readonly AttemptRow[];
  /** Forgets an attempt the read-back settled. */
  readonly settle: (label: string, cmdId: string) => void;
  /** `cmd.status` on the runner's connection. */
  readonly status: (label: string, cmdId: string) => Promise<CommandStatusState>;
  /** `lane.observe` on the runner: its state and detail. */
  readonly observe: (label: string, key: string) => Promise<{ readonly state: "verified" | "failed" | "ambiguous"; readonly detail: string }>;
  /** Sends the recorded command again under its own cmdId; its answer comes back as any lane.start's does. */
  readonly resend: (label: string, attempt: AttemptRow) => void;
  readonly emit: (id: string, line: string) => void;
};

/**
 * What a `lane.observe` answer says of a lane whose start nobody knows the fate of: a lane the runner reports in any
 * state is `present`; `RUNNER_LANE_UNKNOWN` (the runner holds no lane of that key) is `absent`, so the start never
 * happened there; anything else, a known lane whose pane is gone among them, is `unknown`.
 */
const observationOf = (answer: { readonly state: string; readonly detail: string }): Observation =>
  answer.state === "verified" ? "present" : answer.state === "failed" && laneUnknown(answer.detail) ? "absent" : "unknown";

/**
 * After a supervisor restart, at a runner's hello: reads back each `lane.start` an earlier run sent to it and never saw
 * answered (design 5.6, durability.ts `settleAttempted`). Only a lane still open, owned by that runner and without a
 * pane is read back; any other attempt is settled without asking. The runner's own answer (`cmd.status`) decides first;
 * a runner with no record of it is asked `lane.observe`, and a lane in its hello inventory counts as present. A proven
 * absence sends the same `lane.start` again under its cmdId, `ambiguous` is `OPERATION_AMBIGUOUS` once, and a command
 * the runner still runs stays recorded for the next hello. Returns each attempt's outcome by cmdId.
 */
export const readBackLaneStarts = async (
  deps: LaneStartReadbackDeps, label: string, inventory: readonly InventoryLane[],
): Promise<Map<string, SupervisorReadback | "settled">> => {
  const outcomes = new Map<string, SupervisorReadback | "settled">();
  const there = new Set(inventory.map((l) => l.key));
  for (const attempt of deps.attempts(label)) {
    const key = attempt.key;
    const lane = attempt.type === "lane.start" && key ? await deps.registry.read(key) : undefined;
    if (!key || !lane || lane.closedAt || lane.runner !== label || lane.pane) {
      deps.settle(label, attempt.cmdId);
      outcomes.set(attempt.cmdId, "settled");
      continue;
    }
    const outcome = await settleAttempted({
      status: (cmdId) => deps.status(label, cmdId),
      observe: async (k) => (there.has(k) ? "present" : observationOf(await deps.observe(label, k))),
      resend: () => { deps.resend(label, attempt); },
      emit: (line) => { deps.emit(`operation-ambiguous:${label}:${attempt.cmdId}`, `${line}; the lane has no pane: check the runner's host, then dori close ${key} --cancelled --reason TEXT and launch again`); },
    }, { cmdId: attempt.cmdId, key, type: attempt.type });
    // A resend records the attempt again under this run's epoch; a pending command is read back at the next hello.
    if (outcome === "verified" || outcome === "ambiguous") deps.settle(label, attempt.cmdId);
    outcomes.set(attempt.cmdId, outcome);
  }
  return outcomes;
};
