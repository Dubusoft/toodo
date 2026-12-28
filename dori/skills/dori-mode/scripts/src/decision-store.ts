import { existsSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { runnerOf } from "./lane-ops.ts";
import { type DecisionChoices } from "./runner/decision-text.ts";
import type { FormAnswer, QuestionForm } from "./runner/interview-form.ts";
import { immediate, openStateDb, openStoreReader, SQLITE_FILE } from "./store.ts";

/**
 * Owner decision cards and their answer deliveries are rows of supervisor.sqlite's `decisions` table (record = the
 * OwnerDecision's JSON), with the next id's number in kv `decisions.next_seq`. DECISIONS_FILE is the retired json file a
 * state dir is converted from once (store-import.ts).
 */
export const DECISIONS_FILE = "decisions.json";
const NEXT_SEQ = "decisions.next_seq";
/** Closed decisions are dropped this long after they closed; `dori decision list --all` shows the last DECISION_LIST_CLOSED_MS. */
export const DECISION_KEEP_CLOSED_MS = 30 * 24 * 60 * 60_000;
export const DECISION_LIST_CLOSED_MS = 7 * 24 * 60 * 60_000;
/** A close text its lane did not take is tried this many times in all (the close's own try first), this far apart, before DECISION_RELAY_FAILED. */
export const DECISION_RELAY_ATTEMPTS = 3;
export const DECISION_RELAY_RETRY_MS = 60_000;

export type OwnerDecisionState = "posting" | "open" | "answered" | "closed";

/**
 * A reply or a form answer. `submitted` distinguishes a normalized single submission from a typed reply for receipts;
 * `note` is what the owner added to a form submission as a whole (absent for none), delivered with the answer.
 */
export type DecisionAnswerValue = {
  readonly choice?: number; readonly form?: readonly FormAnswer[]; readonly text?: string; readonly submitted?: true; readonly note?: string;
};
export const hasAnswer = (answer: DecisionAnswerValue | undefined): boolean =>
  answer?.choice !== undefined || answer?.form !== undefined || !!answer?.text;

/** The longest answer in the owner's own words a lane takes directly; the web app's composer holds the same limit. */
export const DECISION_TEXT_MAX = 2000;

export type OwnerAnswer = DecisionAnswerValue & { readonly channel: string; readonly message: string; readonly at: number };

export type OwnerDecision = DecisionChoices & {
  readonly form?: QuestionForm;
  /** `d<n>`. */
  readonly id: string;
  /** Absent: a decision. `request`: owner input; `options` is empty and `question` names what is needed. */
  readonly kind?: "request";
  /** A request's non-secret file the owner puts there instead of replying in the thread. */
  readonly file?: string;
  /** A request's Dori secret name: the owner enters the value in Toodo Settings > Dori > Details > Work secret keys. */
  readonly secret?: string;
  readonly state: OwnerDecisionState;
  readonly task?: number;
  readonly lane?: string;
  /** The thread ref the question came from (a lane's `thread`, or `--thread`). */
  readonly origin?: string;
  readonly source: "lead" | "lane";
  /** The lane report row a lane decision came from (the first row of a bundle). */
  readonly sourceRef?: string;
  readonly channel: string;
  readonly thread?: string;
  /** The card's message id. */
  readonly message?: string;
  readonly openedAt: number;
  readonly answers?: readonly OwnerAnswer[];
  readonly answeredAt?: number;
  /** The OWNER_DECISION_ANSWERED event id; closing the decision resolves it. */
  readonly answerEvent?: string;
  readonly closedAt?: number;
  readonly choice?: number;
  readonly closeText?: string;
  readonly cancelled?: boolean;
  /** Closed by the supervisor on the recommendation the work already went ahead on (CloseOptions.proceeded). */
  readonly proceeded?: boolean;
  /** The answer messages (`<channel>/<message>`) the close covers with a handled --reply receipt, set when it closes. */
  readonly coveredAnswers?: readonly string[];
  /** The close's `--tasks` (the task count each covered message is recorded with). */
  readonly closeTasks?: number;
  /** The covered answers whose handled receipt is recorded; a close of a closed decision records the rest. */
  readonly handledAnswers?: readonly string[];
  /**
   * The target of a lane's question or request when it opened: a direct answer goes to this lane session only
   * (references/messaging.md). Absent on a lead decision and on a record opened before targets were recorded.
   */
  readonly target?: DecisionTarget;
  /** Direct answer revisions, oldest first (`rev` 1, 2, ...), each with its delivery intent. */
  readonly revisions?: readonly AnswerRevision[];
  /** The capped review job whose outcome is recorded when this decision closes. */
  readonly reviewCap?: ReviewCapDecision;
  /**
   * Set on a lead decision opened with `--relay-to` (always its `lane`): its close text goes to that lane like a lane's
   * own question's (relaysToLane), instead of being left for the lead to hand over.
   */
  readonly relayTo?: string;
  /** What `dori decision close` did with its text for the lane (decision-relay.ts); set when it closes, updated by retries. */
  readonly relay?: DecisionRelay;
  /**
   * Set once the supervisor dealt with the lane's goal after this blocking ask was answered (decision-resume.ts): `resumed`
   * (its parked goal is active again), `not parked (<hold>)` (nothing to resume), or `resume <outcome>` (not confirmed).
   */
  readonly goalResume?: { readonly at: number; readonly outcome: string };
  /** The decision's card in the Toodo chat (decision-toodo-cards.ts), set once it is posted there. */
  readonly toodo?: ToodoCard;
  /** A lead decision's `--remind-at`: the owner gets no reminder of the card before this time (decision-toodo-cards.ts remindOwnerDecisions). */
  readonly remindAt?: number;
  /** A follow-up suggestion card: closeStaleDecisions never closes it; it waits for the owner's answer or the lead's close. */
  readonly followUp?: true;
  /** When the owner was last reminded of the open card, and how many reminders it got so far. */
  readonly remindedAt?: number;
  readonly reminders?: number;
  /**
   * The owner closed the card's form without answering (the person's message `message` in `channel`): the supervisor
   * closes the decision as cancelled and relays the close to its lane (decision-relay.ts closeDismissedDecisions).
   */
  readonly dismissed?: { readonly channel: string; readonly message: string; readonly at: number };
  /**
   * When the lane's question tool call that opened this decision closed in omo (dismissed with Esc, or answered there)
   * while the decision still waited on the owner (markClosedInLane); closeStaleDecisions then closes it, unrelayed.
   */
  readonly closedInLane?: number;
  /**
   * When the lane's question tool call that opened this decision timed out in omo while the decision still waited on
   * the owner (markTimedOutInLane). Its form stays open: a late answer is still delivered to the lane. Unset again once
   * the lane asks the same question again (owner-decisions.ts openOwnerDecision).
   */
  readonly timedOutInLane?: number;
  /** When the lane was seen still working after `timedOutInLane`, so without the answer (markWentAhead). */
  readonly wentAheadAt?: number;
};

type AskedQuestions = Pick<OwnerDecision, "options" | "question" | "form">;

/** The questions `d` asks with their options, in order: its own for one with options, else each item of its form. */
const askedItems = (d: AskedQuestions): readonly { readonly question: string; readonly options: readonly string[] }[] =>
  d.options.length ? [d] : d.form?.items ?? [];

/** The question texts the lane's question tool call that opened `d` asked, in order, as the decision holds them. */
export const decisionQuestions = (d: AskedQuestions): string[] => askedItems(d).map((item) => item.question);

/** Whether `a` and `b` ask the same questions with the same options, in the same order. */
export const sameQuestions = (a: AskedQuestions, b: AskedQuestions): boolean => {
  const key = (d: AskedQuestions): string => JSON.stringify(askedItems(d).map((item) => [item.question, item.options]));
  return key(a) === key(b);
};

/**
 * Marks `field` on lane `lane`'s own questions that its question tool call asking `questions` (its question
 * texts, in order) opened, once that call ended in omo: each decision from the lane question tool (doc `toolDoc`)
 * that still waits on the owner (waitsOnOwner), was asked by the lane's current session and has neither `field` nor
 * `closedInLane` yet. A call reported question by question marks each one. Returns the ids it marked.
 */
const markCallEnded = (field: "closedInLane" | "timedOutInLane") => (
  stateDir: string, lane: TargetLane, questions: readonly string[], toolDoc: string, at: number,
): string[] => {
  const target = decisionTargetOf(lane);
  const asked = (d: OwnerDecision): boolean => {
    const own = decisionQuestions(d);
    return own.length === questions.length ? own.every((q, i) => q === questions[i])
      : own.length === 1 && questions.includes(own[0] ?? "");
  };
  const marks = (d: OwnerDecision): boolean => d.source === "lane" && d.lane === lane.key && d.doc === toolDoc
    && waitsOnOwner(d) && d.closedInLane === undefined && d[field] === undefined
    && d.target !== undefined && sameTarget(d.target, target) && asked(d);
  return updateDecisions(stateDir, (file) => {
    const ids = file.decisions.filter(marks).map((d) => d.id);
    if (!ids.length) return { result: ids };
    const decisions = file.decisions.map((d) => (ids.includes(d.id) ? { ...d, [field]: at } : d));
    return { file: { ...file, decisions }, result: ids };
  });
};

/** The call was dismissed or answered in the lane: nobody answers its form now, so closeStaleDecisions closes it. */
export const markClosedInLane = markCallEnded("closedInLane");
/** The call closed because nobody answered in time: its form stays open for a late answer. */
export const markTimedOutInLane = markCallEnded("timedOutInLane");

/**
 * How long after its question timed out a lane may still be active without having gone ahead: a lane that parks still
 * finishes its turn (as BLOCKED_ACTIVITY_GRACE_MS in lane-reports.ts, not imported: that module imports this one).
 */
const TIMED_OUT_ACTIVITY_GRACE_MS = 3 * 60_000;

/**
 * Records `wentAheadAt` on each decision still waiting on the owner after its question timed out, once its lane's live
 * activity is past TIMED_OUT_ACTIVITY_GRACE_MS. `activities` (the open lanes' last activity) is read only when such a
 * decision waits.
 */
export const markWentAhead = async (
  stateDir: string, activities: () => Promise<ReadonlyMap<string, { readonly at: number }>>,
): Promise<void> => {
  const parked = (d: OwnerDecision): d is OwnerDecision & { readonly timedOutInLane: number } =>
    waitsOnOwner(d) && d.timedOutInLane !== undefined && d.wentAheadAt === undefined;
  const waiting = readDecisions(stateDir).decisions.filter(parked);
  if (!waiting.length) return;
  const seen = await activities();
  for (const { id } of waiting) {
    // Judged on the row as it is now: an answer or a repeated question may have come during the read above.
    patchOne(stateDir, id, (d) => {
      const at = d.lane === undefined ? undefined : seen.get(d.lane)?.at;
      if (at === undefined || !parked(d) || at <= d.timedOutInLane + TIMED_OUT_ACTIVITY_GRACE_MS) return undefined;
      return { ...d, wentAheadAt: at };
    });
  }
};

/**
 * A decision card and the last waiting mark recorded for its chat place; `actionsClosed` once its buttons were locked
 * (decision-toodo-cards.ts).
 */
export type ToodoCard = {
  readonly place: string; readonly message: number; readonly awaiting?: boolean; readonly actionsClosed?: boolean;
  /** The notice last set on the card's form, unset for none. */
  readonly notice?: string;
};

/** Whether owner messages in this chat place may answer the decision. */
export const answersIn = (d: Pick<OwnerDecision, "thread" | "toodo">, channel: string): boolean =>
  (d.toodo?.place ?? d.thread) === channel;

/**
 * The close text's way to a lane decision's lane: `relayed` (typed into its pane, lane message `message`), `failed`
 * (not typed after `attempts` tries, `at` the last; the supervisor retries it up to DECISION_RELAY_ATTEMPTS, then raises
 * urgent DECISION_RELAY_FAILED once and sets `reportedAt`), or `skipped` (the owner's answer already reached the lane
 * directly, or the lane is closed).
 */
export type DecisionRelay = {
  readonly state: "relayed" | "failed" | "skipped";
  readonly lane: string;
  readonly at: number;
  readonly message?: string;
  readonly reason?: string;
  /** Delivery attempts so far; unset on records from before retries counts as 1. */
  readonly attempts?: number;
  readonly reportedAt?: number;
};

/** The capped review job answered by an owner decision. */
export type ReviewCapDecision = { readonly jobId: string; readonly repo: string; readonly prNumber: number };

/**
 * The lane session a lane decision belongs to: lane key, owning runner, session generation (lane-reports.ts
 * laneGeneration: the last recovery, 0 before any) and the registry's openedAt (a lane closed and opened again under the
 * same key is a new lane). Another value of any of them is another target.
 */
export type DecisionTarget = { readonly lane: string; readonly runner: string; readonly generation: number; readonly openedAt?: string };

/**
 * Where a revision's lane message stands, as the decision records it: `intended` (recorded, the lane message may not
 * be queued yet), `queued` (the lane message `decision-d<ID>-r<n>` exists), `acked` (the lane confirmed it), `superseded`
 * (a newer revision or a close replaced it), `cancelled` (a withdrawal before anything reached the lane: nothing to send),
 * `undelivered` (its lane session is gone or its queue entry was lost; the lead takes the answer over).
 */
export type DeliveryState = "intended" | "queued" | "acked" | "superseded" | "cancelled" | "undelivered";

export type AnswerDelivery = { readonly id: string; readonly state: DeliveryState; readonly updatedAt: number; readonly reason?: string };

export type AnswerRevision = DecisionAnswerValue & {
  readonly rev: number;
  /** The owner message (`channel`/`message`) and its edit revision (0 for the message as first posted). */
  readonly channel: string;
  readonly message: string;
  readonly edit: number;
  /** answerContentHash of the message text. */
  readonly hash: string;
  readonly target: DecisionTarget;
  readonly at: number;
  readonly delivery: AnswerDelivery;
};

export type DecisionsFile = {
  readonly nextSeq: number;
  readonly decisions: readonly OwnerDecision[];
};

export class OwnerDecisionError extends Error {
  /** Receipt lines printed before reporting that a decision was already closed. */
  constructor(readonly code: string, message: string, readonly lines: readonly string[] = []) { super(message); }
}

const EMPTY: DecisionsFile = { nextSeq: 1, decisions: [] };

const warned = new Set<string>();
const warnOnce = (line: string): void => {
  if (warned.has(line)) return;
  warned.add(line);
  console.error(line);
};

const record = (text: string): OwnerDecision | undefined => {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as OwnerDecision : undefined;
  } catch { return undefined; }
};

/**
 * Every decision row by seq (the order they were opened) and the next seq. A row whose record is not a JSON object is
 * dropped, named in one DECISIONS_ROW_DROPPED line, instead of failing the whole table; it is left in place.
 */
export const readDecisionRows = (db: Database): DecisionsFile => {
  const rows = db.query("SELECT id, record FROM decisions ORDER BY seq").all() as { id: string; record: string }[];
  const decisions = rows.flatMap((row) => {
    const d = record(row.record);
    if (!d) warnOnce(`DECISIONS_ROW_DROPPED ${db.filename}: decision ${row.id} is not a JSON object and is ignored`);
    return d ? [d] : [];
  });
  const next = db.query("SELECT value FROM kv WHERE key = ?").get(NEXT_SEQ) as { value: string } | null;
  return { nextSeq: next ? Number(next.value) : EMPTY.nextSeq, decisions };
};

/** Retired credential requests must not resume or block ordinary owner decisions. */
const current = (file: DecisionsFile): DecisionsFile =>
  ({ ...file, decisions: file.decisions.filter((d) => !("secretRequest" in d) && !d.sourceRef?.startsWith("secret:")) });

const putRow = (db: Database, d: OwnerDecision): void => {
  db.query("INSERT OR REPLACE INTO decisions (id, seq, state, lane, record) VALUES (?, ?, ?, ?, ?)")
    .run(d.id, Number(d.id.slice(1)), d.state, d.lane ?? null, JSON.stringify(d));
};

const putNextSeq = (db: Database, nextSeq: number): void => {
  db.query("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(NEXT_SEQ, String(nextSeq));
};

/** Writes every decision of `file` and its next seq (the one-time conversion, inside its transaction). */
export const importDecisions = (db: Database, file: DecisionsFile): void => {
  for (const d of file.decisions) putRow(db, d);
  putNextSeq(db, file.nextSeq);
};

/**
 * The decisions as they are now, for readers (status, inbox, list). No database or table reads as no decisions; a database
 * that cannot be read also reads as none, but is named in one DECISIONS_UNREADABLE line per path and error.
 */
export const readDecisions = (stateDir: string): DecisionsFile => {
  const path = join(stateDir, SQLITE_FILE);
  if (!existsSync(path)) return EMPTY;
  try {
    const db = openStoreReader(stateDir);
    try {
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decisions'").get()) return EMPTY;
      return current(readDecisionRows(db));
    } finally { db.close(); }
  } catch (e) {
    warnOnce(`DECISIONS_UNREADABLE ${path}: ${e instanceof Error ? e.message : String(e)}; reading as no decisions until it is fixed`);
    return EMPTY;
  }
};

type DecisionsUpdate<T> = (file: DecisionsFile) => { readonly file?: DecisionsFile; readonly result: T };

/**
 * Reads the decisions in one IMMEDIATE transaction on `db`, lets `act` change them, and writes back only the rows that
 * changed (and the next seq when it changed). Other stores on the same connection may write inside `act`: they commit
 * or roll back with the decisions.
 */
export const updateDecisionsIn = <T>(db: Database, act: DecisionsUpdate<T>): T =>
  immediate(db, () => {
    const file = current(readDecisionRows(db));
    const { file: next, result } = act(file);
    if (!next || next === file) return result;
    const before = new Map(file.decisions.map((d) => [d.id, JSON.stringify(d)]));
    const kept = new Set(next.decisions.map((d) => d.id));
    for (const d of next.decisions) if (before.get(d.id) !== JSON.stringify(d)) putRow(db, d);
    for (const id of before.keys()) if (!kept.has(id)) db.query("DELETE FROM decisions WHERE id = ?").run(id);
    if (next.nextSeq !== file.nextSeq) putNextSeq(db, next.nextSeq);
    return result;
  });

/** updateDecisionsIn on a connection of its own to `stateDir`'s store. */
export const updateDecisions = <T>(stateDir: string, act: DecisionsUpdate<T>): T => {
  const db = openStateDb(stateDir);
  try { return updateDecisionsIn(db, act); } finally { db.close(); }
};

export const patchOne = (stateDir: string, id: string, patch: (d: OwnerDecision) => OwnerDecision | undefined): OwnerDecision | undefined =>
  updateDecisions(stateDir, (file) => {
    const found = file.decisions.find((d) => d.id === id);
    const next = found ? patch(found) : undefined;
    if (!found || !next) return { result: found };
    return { file: { ...file, decisions: file.decisions.map((d) => (d.id === id ? next : d)) }, result: next };
  });

export const removeOne = (stateDir: string, id: string): void => {
  updateDecisions(stateDir, (file) => ({ file: { ...file, decisions: file.decisions.filter((d) => d.id !== id) }, result: undefined }));
};

/** The lane fields a decision target is read from (a registry Lane fits). */
export type TargetLane = {
  readonly key: string;
  /** The Toodo task the lane was launched for (registry Lane.task). */
  readonly task?: number;
  readonly runner?: string;
  readonly machine?: string;
  readonly lastRecoveryAt?: number;
  readonly openedAt?: string;
};

/** The lane's target as it is now; generation is lane-reports.ts laneGeneration (not imported: that module imports this one). */
export const decisionTargetOf = (lane: TargetLane): DecisionTarget => ({
  lane: lane.key, runner: runnerOf(lane), generation: lane.lastRecoveryAt ?? 0, ...(lane.openedAt ? { openedAt: lane.openedAt } : {}),
});

export const sameTarget = (a: DecisionTarget, b: DecisionTarget): boolean =>
  a.lane === b.lane && a.runner === b.runner && a.generation === b.generation && (a.openedAt === undefined || b.openedAt === undefined || a.openedAt === b.openedAt);

/**
 * Which lanes wait on the owner, for the sweeps that would otherwise wake or report them (freshness, milestone drift).
 * A lane waits while one of its own blocking questions or requests, asked in its current session, is not closed and no
 * direct answer to it is queued or acked. Only the newest revision counts: a withdrawal (a revision without a choice)
 * opens the question again, so the lane waits again even once the withdrawal reached it. `resolvedAt` is when the lane's
 * last wait ended (a close, or a direct answer queued for it): its silence and milestone clocks count from there, not
 * from before it asked. A question that timed out in the lane still waits, since the lane may have parked on it, until
 * the lane is seen working on without the answer: `wentAheadAt` then ends the wait.
 */
export type LaneOwnerWait = { readonly waiting: ReadonlySet<string>; readonly resolvedAt: ReadonlyMap<string, number> };

export const directAnswer = (d: OwnerDecision): AnswerDelivery | undefined => {
  const r = d.revisions?.at(-1);
  return r && hasAnswer(r) && (r.delivery.state === "queued" || r.delivery.state === "acked") ? r.delivery : undefined;
};

/** Whether `d`'s newest direct answer could not be delivered to the session that asked: the lead holds that answer. */
export const answerUndelivered = (d: OwnerDecision): boolean => {
  const r = d.revisions?.at(-1);
  return hasAnswer(r) && r?.delivery.state === "undelivered";
};

/**
 * Whether `d` waits on the owner: open, with no direct answer on its way to the lane and none the lead holds because it
 * could not be delivered (answerUndelivered). The lead closes that one, so nothing reminds the owner of it or closes it
 * as stale; the lane itself still waits (laneOwnerWait, pendingBlockingDecisions).
 */
export const waitsOnOwner = (d: OwnerDecision): boolean =>
  d.state === "open" && directAnswer(d) === undefined && !answerUndelivered(d);

/**
 * The blocking decisions (questions or requests) among `decisions` that still wait on an answer: not closed, and no direct
 * answer to them queued or acked. Work they block neither starts nor closes: a lane's done claim and its close are
 * refused while its own wait (`d.lane`), and an autopilot or `dori launch --task` start while its task's (`d.task`).
 * One that timed out in its lane blocks nothing: the lane got no answer and may finish without it, and closing the lane
 * then closes the form.
 */
export const pendingBlockingDecisions = (decisions: readonly OwnerDecision[], match: { readonly lane?: string; readonly task?: number }): OwnerDecision[] =>
  decisions.filter((d) => d.blocking && d.state !== "closed" && directAnswer(d) === undefined
    && d.timedOutInLane === undefined && (match.lane === undefined || d.lane === match.lane)
    && (match.task === undefined || d.task === match.task));

/**
 * Whether lane decision `d` was asked by `lane`'s current session: by its target, or, for a record opened before
 * targets were recorded, by whether it opened after the lane's last recovery.
 */
export const askedThisSession = (d: OwnerDecision, lane: TargetLane): boolean =>
  d.target ? sameTarget(d.target, decisionTargetOf(lane)) : (lane.lastRecoveryAt ?? 0) <= d.openedAt;

export const laneOwnerWait = (decisions: readonly OwnerDecision[], lanes: readonly TargetLane[]): LaneOwnerWait => {
  const byKey = new Map(lanes.map((l) => [l.key, l]));
  const waiting = new Set<string>();
  const resolvedAt = new Map<string, number>();
  const resolved = (key: string, at: number | undefined): void => {
    if (at !== undefined) resolvedAt.set(key, Math.max(resolvedAt.get(key) ?? at, at));
  };
  for (const d of decisions) {
    const lane = d.source === "lane" && d.blocking && d.lane !== undefined ? byKey.get(d.lane) : undefined;
    if (!lane) continue;
    const direct = directAnswer(d);
    if (d.state === "closed") { resolved(lane.key, d.closedAt); continue; }
    if (direct) { resolved(lane.key, direct.updatedAt); continue; }
    if (d.wentAheadAt !== undefined) { resolved(lane.key, d.wentAheadAt); continue; }
    if (askedThisSession(d, lane)) waiting.add(lane.key);
  }
  return { waiting, resolvedAt };
};
