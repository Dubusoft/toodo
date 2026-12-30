import { createHash } from "node:crypto";

import {
  type AnswerDelivery, type AnswerRevision, answerUndelivered, DECISION_RELAY_ATTEMPTS, DECISION_TEXT_MAX, type DecisionAnswerValue, type DecisionTarget,
  type DecisionsFile, decisionQuestions, decisionTargetOf, type DeliveryState, hasAnswer, type OwnerDecision,
  OwnerDecisionError, patchOne, readDecisions, sameTarget, type TargetLane, updateDecisions, updateDecisionsIn,
} from "./decision-store.ts";
import { type LaneMessage, type LaneMessageStore, queueLaneMessage, updateLaneMessage } from "./lane-messages.ts";
import { RUNNER_LANE_CLI } from "./launch-footer.ts";
import { choiceLabel, closeOwnerDecision, handOverHint, ownWordsLabel, relaysToLane, short, type TickDeps } from "./owner-decisions.ts";
import { LANE_QUESTION_TOOL_DOC } from "./runner/decision-text.ts";
import { asksOneTime, formAnswerLines, formNoteLine } from "./runner/interview-form.ts";
import { LOCAL_RUNNER } from "./runner/serve.ts";
import { errLine } from "./line-text.ts";

/*
 * Decision answers straight to the lane (references/messaging.md): the store side. Each direct answer is an answer
 * revision pinned to the target the decision recorded when it opened, carrying its delivery intent; the lane message
 * `decision-d<ID>-r<n>` is queued in the same transaction that records the intent as queued (queueDecisionAnswer). The
 * intent itself is recorded before the message exists: reconcileDecisionDeliveries compares intent, queue, ack and close after a restart and repairs the gap
 * without typing anything twice. A queued answer whose every send keeps failing (DECISION_DELIVERY_HANDOVER_MS) is
 * handed over to the lead as undelivered, once per revision, its decision closed, and a queued revision carries its
 * message's blocked reason.
 * Classifying an inbound owner message and calling recordAnswerRevision, typing the message into the pane, and closing
 * the decision on the lane's ack belong to their callers.
 */

/**
 * The structured answer to a lane's open question tool call (runner/omo-watch.ts OmoAnswer less its comment): the
 * call's question texts in order, as the decision holds them, and the chosen option label per question id `q1`, `q2`...
 * With `cancelled`, the owner closed the question without answering: the call is dismissed instead.
 */
export type DecisionQuestionAnswer = {
  readonly questions: readonly string[];
  readonly answers: Readonly<Record<string, { readonly selected: readonly string[] }>>;
  readonly cancelled?: true;
};

/** The lane message id of revision `rev` of decision `id`: `decision-d17-r1`. */
const decisionMessageId = (id: string, rev: number): string => `decision-${id}-r${rev}`;

/** The hash an answer revision keeps of the owner's text (whitespace-trimmed), so the same text seen twice is one revision. */
export const answerContentHash = (content: string): string => createHash("sha256").update(content.trim()).digest("hex").slice(0, 16);

type AnswerInput = DecisionAnswerValue & {
  readonly channel: string;
  readonly message: string;
  /** The owner message's edit revision: 0 as first posted, then one more per edit (a delete is its last revision). */
  readonly edit: number;
  /** The message text as seen (empty for a delete). */
  readonly content: string;
  /** The target the caller checked the lane against when the message came in. */
  readonly target: DecisionTarget;
};

type RevisionResult =
  | { readonly kind: "recorded"; readonly decision: OwnerDecision; readonly revision: AnswerRevision; readonly replaced?: AnswerRevision }
  | { readonly kind: "duplicate"; readonly decision: OwnerDecision; readonly revision: AnswerRevision }
  | { readonly kind: "refused"; readonly reason: string };

/**
 * Records one direct answer revision and its delivery intent (`intended`, lane message `decision-d<ID>-r<n>`) under
 * one decisions transaction. The same owner message at an edit already recorded, or unchanged text, is a duplicate (gateway and
 * REST catch-up both see it). Refused, recording nothing: an unknown, closed or lead decision, a decision opened before
 * targets were recorded, a choice out of range, an own-words text that is blank or longer than DECISION_TEXT_MAX, a
 * target that is no longer the decision's, a withdrawal with no live
 * answer from that message. A new revision supersedes the intents of older ones not yet acked; the queue side follows
 * in queueDecisionAnswer.
 */
export const recordAnswerRevision = (stateDir: string, id: string, input: AnswerInput, now: number): RevisionResult =>
  updateDecisions(stateDir, (file): { file?: DecisionsFile; result: RevisionResult } => {
    const d = file.decisions.find((x) => x.id === id);
    const refuse = (reason: string) => ({ result: { kind: "refused" as const, reason } });
    if (!d) return refuse("unknown decision");
    if (d.state === "closed" || d.state === "posting") return refuse(`decision is ${d.state}`);
    if (d.source !== "lane") return refuse("not a lane decision");
    if (!d.target) return refuse("decision has no recorded target");
    if (!sameTarget(d.target, input.target)) return refuse("target changed since the question was asked");
    if (input.choice !== undefined && (!Number.isInteger(input.choice) || input.choice < 1 || input.choice > d.options.length)) return refuse(`choice must be 1-${d.options.length}`);
    if (input.text !== undefined && (!input.text.trim() || input.text.length > DECISION_TEXT_MAX)) return refuse(`text must be 1-${DECISION_TEXT_MAX} characters`);
    const revisions = d.revisions ?? [];
    const hash = answerContentHash(input.content);
    const ofMessage = revisions.filter((r) => r.channel === input.channel && r.message === input.message);
    const seen = ofMessage.find((r) => r.edit === input.edit) ?? (ofMessage.at(-1)?.hash === hash ? ofMessage.at(-1) : undefined);
    if (seen) return { result: { kind: "duplicate" as const, decision: d, revision: seen } };
    const last = revisions.at(-1);
    if (!hasAnswer(input) && (!last || !hasAnswer(last) || last.channel !== input.channel || last.message !== input.message)) return refuse("no live answer from this message to withdraw");
    const rev = (last?.rev ?? 0) + 1;
    const revision: AnswerRevision = {
      rev, channel: input.channel, message: input.message, edit: input.edit, hash, ...(input.choice !== undefined ? { choice: input.choice } : {}),
      ...(input.form !== undefined ? { form: input.form } : {}), ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.submitted ? { submitted: true } : {}), ...(input.note ? { note: input.note } : {}),
      target: d.target, at: now, delivery: { id: decisionMessageId(d.id, rev), state: "intended", updatedAt: now },
    };
    const older = revisions.map((r): AnswerRevision => (r.delivery.state === "intended" || r.delivery.state === "queued"
      ? { ...r, delivery: { ...r.delivery, state: "superseded", updatedAt: now, reason: `replaced by r${rev}` } } : r));
    const next: OwnerDecision = { ...d, revisions: [...older, revision] };
    return { file: { ...file, decisions: file.decisions.map((x) => (x.id === id ? next : x)) }, result: { kind: "recorded" as const, decision: next, revision, ...(last ? { replaced: last } : {}) } };
  });

/** States in which a lane message may have reached the lane. */
export const reachedLane = (m: LaneMessage | undefined): boolean => m?.state === "delivered" || m?.state === "acked";

/**
 * The lane message of revision `r`: the answer; a correction naming the revision it replaces when `replaces` (a revision
 * that may have reached the lane) is given; a withdrawal when `r` has no answer. An answer in the owner's own words is
 * quoted in full (it is at most DECISION_TEXT_MAX characters); a one-time value stands as the owner wrote it, and the
 * lane is told to use it for that question only and to repeat it nowhere. The ack command is the `dori` the lane runs:
 * a lane on a worker has only the runner's own CLI, never a `dori` on PATH (launch-footer.ts laneCli). An answer to a
 * question that timed out in the lane says so before that command, since the lane may have gone ahead.
 */
export const decisionAnswerText = (d: OwnerDecision, r: AnswerRevision, replaces?: number): string => {
  const q = short(d.question, 120);
  const late = d.timedOutInLane !== undefined && hasAnswer(r)
    ? "The question had timed out in the lane and this answer decides it now: follow it, and redo what the lane did "
      + "differently meanwhile. " : "";
  const cli = r.target.runner === LOCAL_RUNNER ? "dori" : RUNNER_LANE_CLI;
  const ack = `${late}Confirm with: ${cli} report ack ${r.delivery.id}`;
  // The owner's note on a form submission, on its own line after the answer; this text is also the comment of the
  // answer to the lane's question call, so the note reaches the lane either way.
  const noteLine = r.note ? formNoteLine(r.note) : undefined;
  const note = noteLine ? `\n${noteLine}\n` : " ";
  if (r.form) {
    const status = replaces === undefined ? `Revision r${r.rev}.` : `Revision r${r.rev} replaces r${replaces}; follow r${r.rev}.`;
    const care = asksOneTime(d.form)
      ? "Use the one-time value only for this question and keep it out of reports, task notes, the repo and other threads.\n" : "";
    return `[dori] Owner answered interview ${d.id} (${q}). ${status}\n${d.form ? formAnswerLines(d.form, r.form) : ""}${noteLine ? `\n${noteLine}` : ""}\n${care}${ack}`;
  }
  if (r.text) {
    return replaces === undefined
      ? `[dori] Owner answered ${d.id} (${q}) in their own words: "${r.text}".${note}Revision r${r.rev}. ${ack}`
      : `[dori] Owner changed the answer to ${d.id} (${q}) to their own words: "${r.text}".${note}Revision r${r.rev} replaces r${replaces}; follow r${r.rev}. ${ack}`;
  }
  if (r.choice === undefined) return `[dori] Owner withdrew the answer to ${d.id} (${q}). Revision r${r.rev} replaces r${replaces ?? r.rev - 1}: do not act on that answer; the question is open again. ${ack}`;
  const picked = `${r.choice}. ${short(d.options[r.choice - 1] ?? "", 120)}`;
  if (replaces !== undefined) return `[dori] Owner changed the answer to ${d.id} (${q}): ${picked}.${note}Revision r${r.rev} replaces r${replaces}; follow r${r.rev}. ${ack}`;
  return `[dori] Owner answered ${d.id} (${q}): ${picked}.${note}Revision r${r.rev}. ${ack}`;
};

export type QueueOutcome =
  | { readonly kind: "queued"; readonly message: LaneMessage; readonly replaces?: number }
  | { readonly kind: "cancelled" | "superseded"; readonly reason: string }
  | { readonly kind: "none" };

const withDelivery = (d: OwnerDecision, rev: number, patch: Omit<AnswerDelivery, "id">): OwnerDecision => ({
  ...d, revisions: (d.revisions ?? []).map((r) => (r.rev === rev ? { ...r, delivery: { id: r.delivery.id, ...patch } } : r)),
});

/**
 * Queues the newest revision's lane message when its intent is still `intended`, in one IMMEDIATE transaction with the
 * decision's change when the lane message store is a table of supervisor.sqlite (its connection). Older revisions' messages still queued
 * are superseded first; when one may have reached the lane, the new message is a correction (or a withdrawal) naming
 * it. A withdrawal nothing reached is cancelled with no message. A closed decision supersedes the intent. The lane
 * message id is fixed per revision, so a repeat after a crash finds the queued message instead of adding one. Like a
 * lead steering message it is sent while the lane works (a lane that asked and kept working gets it mid-turn, so it
 * never waits for an idle pane and acks it by hand), but never while the lane shows a question prompt. The exception is
 * a decision that came from the lane's own question tool (doc LANE_QUESTION_TOOL_DOC): the prompt it would wait behind
 * is that very question, and the answer is the text that settles it, so its message omits `refuseWhileAsking`. Once
 * that question timed out in the lane, a prompt it shows is another one, which the text would settle by mistake, so
 * the late answer waits behind it like any other. Its
 * delivery also carries the structured answer (decisionQuestionAnswer), which closes the lane's open question call in
 * omo; the steer of the text is only the fallback when omo refuses it or cannot be reached. The reconcile path queues
 * through this function, so a retry after a restart keeps the exception.
 */
export const queueDecisionAnswer = (stateDir: string, store: LaneMessageStore, id: string, now: number): QueueOutcome => {
  const act = (file: DecisionsFile): { file?: DecisionsFile; result: QueueOutcome } => {
    const d = file.decisions.find((x) => x.id === id);
    const r = d?.revisions?.at(-1);
    if (!d || !r || r.delivery.state !== "intended") return { result: { kind: "none" } };
    const save = (next: OwnerDecision) => ({ ...file, decisions: file.decisions.map((x) => (x.id === id ? next : x)) });
    if (d.state === "closed") {
      const reason = "decision closed";
      return { file: save(withDelivery(d, r.rev, { state: "superseded", updatedAt: now, reason })), result: { kind: "superseded", reason } };
    }
    let replaces: number | undefined;
    for (const older of (d.revisions ?? []).slice(0, -1)) {
      const m = store.get(older.delivery.id);
      if (m?.state === "queued") updateLaneMessage(store, m, { state: "superseded", blocked: `replaced by r${r.rev}` }, now);
      else if (reachedLane(m)) replaces = older.rev;
    }
    if (!hasAnswer(r) && replaces === undefined) {
      const reason = "withdrawn before anything reached the lane";
      return { file: save(withDelivery(d, r.rev, { state: "cancelled", updatedAt: now, reason })), result: { kind: "cancelled", reason } };
    }
    const message = queueLaneMessage(store, now, {
      id: r.delivery.id, lane: r.target.lane, subject: `decision:${d.id}`, text: decisionAnswerText(d, r, replaces), whileWorking: true,
      ...(d.doc === LANE_QUESTION_TOOL_DOC && d.timedOutInLane === undefined ? {} : { refuseWhileAsking: true }),
    });
    return { file: save(withDelivery(d, r.rev, { state: "queued", updatedAt: now })), result: { kind: "queued", message, ...(replaces !== undefined ? { replaces } : {}) } };
  };
  return store.database ? updateDecisionsIn(store.database, act) : updateDecisions(stateDir, act);
};

/**
 * How long a queued answer's sends may keep failing before the lead takes the answer over: shorter than the lane
 * message escalation (ciConfirmMin), so the lead gets one decision-level DECISION_ANSWER_UNDELIVERED line instead.
 */
export const DECISION_DELIVERY_HANDOVER_MS = 10 * 60_000;

type ReconcileAction = {
  readonly decision: string;
  readonly rev: number;
  /** What was repaired: queued (an intent without its message), recorded (the message existed), acked, closed, undelivered, queue-superseded. */
  readonly action: "queued" | "recorded" | "acked" | "closed" | "undelivered" | "queue-superseded";
  readonly message: string;
  readonly lane: string;
  readonly reason?: string;
};

/** The log line of one reconcile action. */
const reconcileLine = (a: ReconcileAction): string =>
  `DECISION_DELIVERY_RECONCILED ${a.decision} r${a.rev} ${a.action} ${a.message} lane=${a.lane}${a.reason ? `: ${a.reason}` : ""}`;

/**
 * The lead's event for undelivered answer `r`: the lead hands it over (messaging.md, Failures). No INBOUND reached the
 * lead for it, so the line carries the choice or the form's answers; an answer in the owner's own words names the owner
 * message to read, never the words themselves.
 */
const undeliveredLine = (d: OwnerDecision, r: AnswerRevision): string =>
  `DECISION_ANSWER_UNDELIVERED ${r.target.lane} ${d.id} r${r.rev} ${r.delivery.id}: ${r.delivery.reason ?? "not delivered"}; the decision closes by itself, ${handOverHint(d)}`
  + (r.choice !== undefined ? `; the owner chose ${choiceLabel(d, r.choice)}` : "")
  + (r.note ? `; the owner added ${ownWordsLabel(r.note)}` : "")
  + (d.form && r.form ? `\n${formAnswerLines(d.form, r.form, true)}` : "")
  + (r.text ? `; the owner's reply is message ${r.channel}/${r.message}, read it with get_chat_message` : "");

/**
 * Repairs the gap between the recorded intents and the lane message store after a restart: for every revision whose intent
 * is not final, an acked lane message marks it acked; a closed decision supersedes it (and its queued message); a target
 * missing from `lanes` (the open lanes' current targets) or no longer equal marks it undelivered and supersedes a queued
 * message; an `intended` newest revision is queued (queueDecisionAnswer), or recorded as queued when its message already
 * exists; a `queued` intent whose message is gone is undelivered, never queued again. A `queued` newest intent whose
 * message is still queued and whose sends have failed for DECISION_DELIVERY_HANDOVER_MS (its failingSince) is
 * undelivered too, its message superseded, so the lead relays the answer; until then the revision's reason follows the
 * message's blocked text (written only on change). A final intent whose message is still queued has that message superseded.
 * Returns what it changed; a reason that only followed the message is not an action.
 */
export const reconcileDecisionDeliveries = (stateDir: string, store: LaneMessageStore, lanes: ReadonlyMap<string, DecisionTarget>, now: number): ReconcileAction[] => {
  const actions: ReconcileAction[] = [];
  for (const d of readDecisions(stateDir).decisions) {
    const revisions = d.revisions ?? [];
    for (const r of revisions) {
      const note = (action: ReconcileAction["action"], reason?: string): void => {
        actions.push({ decision: d.id, rev: r.rev, action, message: r.delivery.id, lane: r.target.lane, ...(reason ? { reason } : {}) });
      };
      const settle = (state: DeliveryState, reason?: string): void => {
        updateDecisions(stateDir, (file) => {
          const x = file.decisions.find((y) => y.id === d.id);
          const cur = x?.revisions?.find((y) => y.rev === r.rev);
          if (!x || !cur || cur.delivery.state !== r.delivery.state) return { result: undefined };
          return { file: { ...file, decisions: file.decisions.map((y) => (y.id === d.id ? withDelivery(x, r.rev, { state, updatedAt: now, ...(reason ? { reason } : {}) }) : y)) }, result: undefined };
        });
      };
      const m = store.get(r.delivery.id);
      const supersedeQueued = (why: string): void => { if (m?.state === "queued") updateLaneMessage(store, m, { state: "superseded", blocked: why }, now); };
      const state = r.delivery.state;
      if (state === "acked") continue;
      if (state !== "intended" && state !== "queued") {
        if (m?.state === "queued") { supersedeQueued(r.delivery.reason ?? state); note("queue-superseded", r.delivery.reason ?? state); }
        continue;
      }
      if (m?.state === "acked") { settle("acked"); note("acked"); continue; }
      if (d.state === "closed") { supersedeQueued("decision closed"); settle("superseded", "decision closed"); note("closed", "decision closed"); continue; }
      const current = lanes.get(r.target.lane);
      if (!current || !sameTarget(r.target, current) || m?.state === "superseded") {
        const reason = !current ? `lane ${r.target.lane} is closed`
          : !sameTarget(r.target, current) ? `lane ${r.target.lane} was relaunched, replaced or moved`
          : m?.blocked ?? `lane ${r.target.lane} is closed`;
        supersedeQueued(reason); settle("undelivered", reason); note("undelivered", reason); continue;
      }
      if (state === "queued") {
        if (!m) { const reason = "its lane message is missing from the queue"; settle("undelivered", reason); note("undelivered", reason); }
        else if (m.state === "queued" && r === revisions.at(-1)) {
          if (m.failingSince !== undefined && now - m.failingSince >= DECISION_DELIVERY_HANDOVER_MS) {
            const blocked = (m.blocked ?? "send failed").replace(/\s+/g, " ").trim().slice(0, 240);
            const reason = `delivery kept failing for ${Math.floor((now - m.failingSince) / 60_000)} min: ${blocked}`;
            supersedeQueued(reason); settle("undelivered", reason); note("undelivered", reason);
          } else if (m.blocked !== undefined && m.blocked !== r.delivery.reason) settle("queued", m.blocked);
        }
        continue;
      }
      if (m) { settle("queued"); note("recorded"); continue; }
      if (r !== revisions.at(-1)) { settle("superseded", "a newer revision exists"); continue; }
      const queued = queueDecisionAnswer(stateDir, store, d.id, now);
      if (queued.kind === "queued") note("queued");
    }
  }
  return actions;
};

/**
 * The supervisor's start: reconcileDecisionDeliveries against the open lanes, each change logged, then one
 * DECISION_ANSWER_UNDELIVERED per open decision whose newest revision is undelivered, under a stable id (the journal
 * dedupes it, so a crash between the reconcile and the enqueue is repaired by the next start).
 */
export const reconcileDecisionsAtStart = async (
  stateDir: string, store: LaneMessageStore, openLanes: readonly TargetLane[], now: number,
  enqueue: (id: string, line: string) => unknown, log: (line: string) => void,
): Promise<void> => {
  const lanes = new Map(openLanes.map((l) => [l.key, decisionTargetOf(l)] as const));
  for (const a of reconcileDecisionDeliveries(stateDir, store, lanes, now)) log(reconcileLine(a));
  for (const d of readDecisions(stateDir).decisions) {
    const r = d.revisions?.at(-1);
    if (d.state === "closed" || r?.delivery.state !== "undelivered") continue;
    await enqueue(`decision-undelivered:${d.id}:r${r.rev}`, undeliveredLine(d, r));
  }
};

const DECISION_MESSAGE_ID = /^decision-(d\d+)-r(\d+)$/;
/** Whether lane message `id` is the owner's own answer to a decision, not the lead's close of one. */
export const isDecisionAnswer = (id: string): boolean => DECISION_MESSAGE_ID.test(id);
/** The lane message that relays a decision's close (decision-relay.ts relayMessageId). */
const DECISION_CLOSE_MESSAGE_ID = /^decision-close-(d\d+)$/;

/**
 * Why decision answer `message` must not be typed into `lane` now (the check right before each delivery attempt), or
 * undefined: its decision is closed or gone, its revision is no longer the newest live one, or `lane` is no longer the
 * session that asked (relaunched, replaced or moved). Any other lane message is never refused here.
 */
export const decisionDeliveryRefusal = (stateDir: string, message: Pick<LaneMessage, "id">, lane: TargetLane): string | undefined => {
  const m = DECISION_MESSAGE_ID.exec(message.id);
  if (!m) return undefined;
  const d = readDecisions(stateDir).decisions.find((x) => x.id === m[1]);
  const r = d?.revisions?.find((x) => x.rev === Number(m[2]));
  if (!d || !r) return "its decision is no longer recorded";
  if (d.state === "closed") return "decision closed";
  if (r !== d.revisions?.at(-1) || r.delivery.state !== "queued") return `revision r${r.rev} is no longer the one to deliver (${r.delivery.state})`;
  if (!sameTarget(r.target, decisionTargetOf(lane))) return `lane ${lane.key} was relaunched, replaced or moved`;
  return undefined;
};

/**
 * The structured answer lane message `message` carries to the lane's open question call, or undefined: only for a
 * decision from the lane's own question tool whose newest revision is the message's, has an answer, and replaces no
 * earlier revision that may have reached the lane (a correction or a withdrawal is steered as text). An answer in the
 * owner's own words selects nothing; the message text, sent as the comment, carries the words. A choice is 1-based into
 * the decision's options, or into each form item's options for a call with several questions. The relayed close of a
 * decision the owner dismissed (`dismissed`, closed as cancelled) carries the dismissal of the call. A question that
 * timed out in the lane has no open call: one asking the same there now has other options, or its report is on its way.
 */
export const decisionQuestionAnswer = (
  stateDir: string, store: Pick<LaneMessageStore, "get">, message: Pick<LaneMessage, "id">,
): DecisionQuestionAnswer | undefined => {
  const closing = DECISION_CLOSE_MESSAGE_ID.exec(message.id);
  if (closing) {
    const d = readDecisions(stateDir).decisions.find((x) => x.id === closing[1]);
    return d && d.doc === LANE_QUESTION_TOOL_DOC && d.timedOutInLane === undefined
      && d.state === "closed" && d.cancelled && d.dismissed
      ? { questions: decisionQuestions(d), answers: {}, cancelled: true } : undefined;
  }
  const m = DECISION_MESSAGE_ID.exec(message.id);
  if (!m) return undefined;
  const d = readDecisions(stateDir).decisions.find((x) => x.id === m[1]);
  const revisions = d?.revisions ?? [];
  const r = revisions.at(-1);
  if (!d || d.doc !== LANE_QUESTION_TOOL_DOC || d.timedOutInLane !== undefined) return undefined;
  if (!r || r.rev !== Number(m[2]) || !hasAnswer(r)) return undefined;
  if (revisions.slice(0, -1).some((older) => reachedLane(store.get(older.delivery.id)))) return undefined;
  if (r.form) {
    const items = d.form?.items;
    if (!items?.length) return undefined;
    const answers: Record<string, { selected: string[] }> = {};
    items.forEach((item, i) => {
      const choice = r.form?.find((a) => a.item === item.id)?.choice;
      const label = choice === undefined ? undefined : item.options[choice - 1];
      if (label !== undefined) answers[`q${i + 1}`] = { selected: [label] };
    });
    return { questions: decisionQuestions(d), answers };
  }
  const label = r.choice === undefined ? undefined : d.options[r.choice - 1];
  return { questions: decisionQuestions(d), answers: label !== undefined ? { q1: { selected: [label] } } : {} };
};

/** The lead's digest line once the lane acked a direct answer and its decision closes. */
const ackedLine = (d: OwnerDecision, r: AnswerRevision): string =>
  `DECISION_ANSWER_ACKED ${r.target.lane} ${d.id} r${r.rev} ${r.form ? "form" : r.text ? ownWordsLabel(r.text) : r.choice === undefined ? "choice=-" : choiceLabel(d, r.choice)} ${r.delivery.id}${r.submitted ? " via form" : ""}: the lane confirmed it received the answer; the decision closes, nothing to do`;

/** A decision with an answer that may settle: a direct one, or one the lead holds. */
const live = (d: OwnerDecision): boolean => d.state === "answered" || (d.state === "open" && !!d.revisions?.length);

const ONE_TIME_ERASED = "[dori] The owner's one-time value was here; it was erased when its question closed.";

/** Erases the one-time values the lane messages of closed decisions carried, once each. */
const eraseOneTimeMessages = (stateDir: string, store: LaneMessageStore, now: number): void => {
  for (const d of readDecisions(stateDir).decisions) {
    if (d.state !== "closed" || !asksOneTime(d.form)) continue;
    for (const r of d.revisions ?? []) {
      const m = store.get(r.delivery.id);
      if (m && m.text !== ONE_TIME_ERASED) {
        updateLaneMessage(store, m, { text: ONE_TIME_ERASED, ...(m.state === "queued" ? { state: "superseded", blocked: "decision closed" } : {}) }, now);
      }
    }
  }
};

/**
 * Closes decision `d`, whose answer the lead holds or could not be delivered, so it blocks nothing any more: quietly,
 * with the owner's choice recorded, a review limit's outcome among them. The lead's event carries the answer; the relay
 * is recorded as handed to the lead, so the lane's parked goal resumes once it acks the lead's `dori lane send`. A
 * review limit with no recorded choice goes back to waiting for one, since its pull request is held until then.
 */
const closeHandedOver = async (deps: TickDeps, d: OwnerDecision): Promise<void> => {
  const { stateDir } = deps.config;
  const choice = d.answers?.at(-1)?.choice ?? d.revisions?.at(-1)?.choice;
  if (d.reviewCap && choice === undefined) {
    patchOne(stateDir, d.id, (x) => ({ ...x, state: "open" }));
    return;
  }
  await closeOwnerDecision(deps, d.id, { text: "리드가 이 답을 이어받습니다.", quiet: true, ...(choice === undefined ? {} : { choice }) });
  if (!d.lane || !relaysToLane(d)) return;
  const relay = { state: "failed", lane: d.lane, at: deps.now(), attempts: DECISION_RELAY_ATTEMPTS, reportedAt: deps.now(), reason: "handed to the lead" } as const;
  patchOne(stateDir, d.id, (x) => (x.relay ? undefined : { ...x, relay }));
};

/**
 * Reconciles direct answer deliveries, closes a decision when the lane acknowledges its answer or when the answer is
 * the lead's to hand over, and erases the one-time values of closed ones.
 */
export const decisionDeliveryTick = async (deps: TickDeps, store: LaneMessageStore, lanes: () => Promise<readonly TargetLane[]>): Promise<void> => {
  const { stateDir } = deps.config;
  const log = deps.log ?? console.error;
  const now = deps.now();
  eraseOneTimeMessages(stateDir, store, now);
  if (!readDecisions(stateDir).decisions.some(live)) return;
  const targets = new Map((await lanes()).map((l) => [l.key, decisionTargetOf(l)] as const));
  for (const a of reconcileDecisionDeliveries(stateDir, store, targets, now)) {
    log(reconcileLine(a));
  }
  for (const d of readDecisions(stateDir).decisions.filter(live)) {
    const r = d.revisions?.at(-1);
    const undelivered = answerUndelivered(d);
    if (d.state === "answered" || undelivered) {
      try {
        // The event first, under a stable id: a decision closed without it would leave the lead unaware of the answer.
        if (r && undelivered) await deps.enqueue(`decision-undelivered:${d.id}:r${r.rev}`, undeliveredLine(d, r));
        await closeHandedOver(deps, d);
        log(`DECISION_CLOSED_HANDED_OVER ${d.id} lane=${d.lane ?? "-"}`);
      } catch (e) { log(`DECISION_HAND_OVER_CLOSE_FAILED ${d.id}: ${errLine(e)}; retried next round`); }
      continue;
    }
    if (!r || r.delivery.state !== "acked" || !hasAnswer(r)) continue;
    await deps.enqueue(`decision-acked:${d.id}:r${r.rev}`, ackedLine(d, r));
    try {
      const received = `레인 ${r.target.lane}이 ${r.form ? "인터뷰 답변을" : r.text ? "직접 쓴 답을" : `${r.choice}번을`} 받았습니다`;
      // Quiet: the owner gave this answer themselves, so the close tells them nothing.
      await closeOwnerDecision(deps, d.id, { text: received, quiet: true, ...(r.choice === undefined ? {} : { choice: r.choice }) });
      log(`DECISION_CLOSED_ON_ACK ${d.id} r${r.rev} ${r.delivery.id}`);
    } catch (e) {
      if (!(e instanceof OwnerDecisionError && e.code === "DECISION_ALREADY_CLOSED")) log(`DECISION_CLOSE_ON_ACK_FAILED ${d.id} r${r.rev}: ${errLine(e)}; retried next round`);
    }
  }
  eraseOneTimeMessages(stateDir, store, now);
};
