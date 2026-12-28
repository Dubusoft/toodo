import { answeredEventId, recordOwnerAnswer, routeFormSubmission, routeOwnerMessage } from "./decision-inbound.ts";
import { answersIn, type OwnerDecision, patchOne, readDecisions, waitsOnOwner } from "./decision-store.ts";
import {
  cut, leadDecided, relaysToLane, toodoWaitLine,
} from "./decision-toodo.ts";
import { wallHour } from "./display-time.ts";
import { type LaneThreadRouting, routeLaneThreadMessage } from "./lane-thread-inbound.ts";
import {
  parseToodoRef, type ToodoChat, type ToodoChatMessage, type ToodoThreadState, toodoErrorText, toodoRef,
} from "./messenger/toodo-chat.ts";
import { answeredLine } from "./owner-decisions.ts";
import { factLanguage } from "./owner-post.ts";
import { OwnerQuestions } from "./owner-questions.ts";

type ToodoDecisionDeps = {
  readonly stateDir: string;
  readonly chat: () => ToodoChat;
  readonly home: string;
  /** Config ownerLanguage. */
  readonly language?: string;
  readonly log: (line: string) => void;
};

/** A form or legacy card settles on lane ack or close. */
const settled = (d: OwnerDecision): boolean => d.state === "closed" || d.revisions?.at(-1)?.delivery.state === "acked";

/** The longest answer toodo-server records as a card's decided note (close_chat_actions `decided_note`). */
const DECIDED_NOTE_MAX = 4000;

/**
 * What the lead settled on a lane's own question it closed before any owner answer: the option it chose and the answer
 * it sent the lane, for the card's lock to record. Undefined for anything else (an owner's answer, a cancel, a close on
 * the recommendation, a request, a form, a lead decision), whose card is locked as before.
 */
const leadDecidedOnCard = (d: OwnerDecision): { readonly key?: string; readonly note?: string } | undefined => {
  if (d.state !== "closed" || d.source !== "lane" || !relaysToLane(d) || d.kind === "request" || d.form) return undefined;
  if (!leadDecided(d, { cancel: d.cancelled, proceeded: d.proceeded })) return undefined;
  const note = d.closeText?.trim().slice(0, DECIDED_NOTE_MAX);
  const decided = { ...(d.choice !== undefined ? { key: `${d.id}:${d.choice}` } : {}), ...(note ? { note } : {}) };
  return Object.keys(decided).length ? decided : undefined;
};

/**
 * Locks the buttons of each settled card once (close_chat_actions), so the owner can no longer change the choice and
 * the app shows it as applied; a failure is retried next round. A lane's own question the lead settled itself also
 * records the lead's choice and answer on the card (leadDecidedOnCard), on a server that takes them.
 */
const lockSettledCards = async (deps: ToodoDecisionDeps, chat: ToodoChat): Promise<void> => {
  for (const d of readDecisions(deps.stateDir).decisions) {
    if (!d.toodo || d.toodo.actionsClosed || !settled(d) || (!d.form && !d.options.length)) continue;
    try {
      const decided = leadDecidedOnCard(d);
      await chat.closeActions(d.toodo.message, decided && (await chat.capabilities()).decided ? decided : undefined);
      patchOne(deps.stateDir, d.id, (x) => (x.toodo ? { ...x, toodo: { ...x.toodo, actionsClosed: true } } : x));
      deps.log(`TOODO_DECISION_LOCKED ${d.id} ${d.toodo.place} ${d.toodo.message}`);
    } catch (e) { deps.log(`TOODO_DECISION_LOCK_FAILED ${d.id} ${d.toodo.place} ${d.toodo.message}: ${toodoErrorText(e)}; retried next round`); }
  }
};

/** What the form of a question that timed out in its lane tells the owner (Korean, else English), or undefined. */
const formNotice = (d: OwnerDecision, language: string | undefined): string | undefined => {
  if (d.timedOutInLane === undefined) return undefined;
  const ko = factLanguage(language) === "ko";
  if (d.wentAheadAt === undefined) {
    return ko ? "레인이 답을 기다리는 시간이 지났습니다. 지금 답해도 레인에 전달됩니다."
      : "The lane's wait for this answer timed out. An answer now still reaches the lane.";
  }
  return ko ? "레인이 답을 기다리는 시간이 지나, 답 없이 작업을 이어가고 있습니다. 지금 답하면 레인에 전달되어 그 답을 따릅니다."
    : "The lane's wait timed out and it is working on without this answer. An answer now still reaches the lane, "
      + "which then follows it.";
};

/**
 * Sets or clears the notice of each open form whose wanted one (formNotice) changed, on a server that takes them; a
 * failure is retried next round.
 */
const syncFormNotices = async (deps: ToodoDecisionDeps, chat: ToodoChat): Promise<void> => {
  for (const d of readDecisions(deps.stateDir).decisions) {
    if (!d.toodo || !d.form || d.toodo.actionsClosed || settled(d)) continue;
    const notice = formNotice(d, deps.language);
    if (notice === d.toodo.notice) continue;
    const card = `${d.id} ${d.toodo.place} ${d.toodo.message}`;
    try {
      if (!(await chat.capabilities()).formNotice) return;
      await chat.formNotice(d.toodo.message, notice ?? null);
      patchOne(deps.stateDir, d.id, (x) => {
        if (!x.toodo) return x;
        const { notice: _last, ...posted } = x.toodo;
        return { ...x, toodo: { ...posted, ...(notice !== undefined ? { notice } : {}) } };
      });
      deps.log(`TOODO_DECISION_NOTICE ${card} ${notice === undefined ? "cleared" : "set"}`);
    } catch (e) { deps.log(`TOODO_DECISION_NOTICE_FAILED ${card}: ${toodoErrorText(e)}; retried next round`); }
  }
};

/**
 * Locks each settled card's buttons (lockSettledCards), syncs the open forms' notices (syncFormNotices), and keeps
 * each card thread's waiting mark in sync with its decisions, judged on the thread's real state from the server
 * (one read per round): a mark wiped there, or a waiting thread closed there, is set again (the server reopens it). On a server that keeps
 * what a thread waits on, the mark carries the question of its newest decision waiting on the owner, so Needs attention names it.
 */
export const toodoDecisionTick = async (deps: ToodoDecisionDeps): Promise<void> => {
  const chat = deps.chat();
  await lockSettledCards(deps, chat);
  await syncFormNotices(deps, chat);
  const threads = new Map<string, OwnerDecision[]>();
  for (const d of readDecisions(deps.stateDir).decisions) {
    if (d.toodo?.place.startsWith("toodo:thread/")) threads.set(d.toodo.place, [...(threads.get(d.toodo.place) ?? []), d]);
  }
  if (!threads.size) return;
  let real: Map<number, ToodoThreadState>;
  try { real = new Map((await chat.threads()).map((t) => [t.id, t])); }
  catch (e) { deps.log(`TOODO_DECISION_AWAITING_FAILED cannot read the threads: ${toodoErrorText(e)}; retried next round`); return; }
  for (const [place, decisions] of threads) {
    const newest = decisions.findLast(waitsOnOwner);
    const want = newest !== undefined;
    const state = real.get(parseToodoRef(place).id);
    // An older server lists no question and refuses one, so the question is synced only where the server keeps it.
    const question = newest !== undefined && state?.question !== undefined ? toodoWaitLine(newest, deps.home) : undefined;
    const differs = state
      ? want ? !state.awaiting || state.status !== "open" || (question !== undefined && state.question !== question) : state.awaiting
      : want !== decisions.some((d) => d.toodo?.awaiting === true);
    if (!differs) continue;
    try {
      await chat.awaiting(parseToodoRef(place).id, want, question);
      for (const d of decisions) patchOne(deps.stateDir, d.id, (x) => (x.toodo ? { ...x, toodo: { ...x.toodo, awaiting: want } } : x));
      deps.log(`TOODO_DECISION_AWAITING ${place} ${want ? "on" : "off"}`);
    } catch (e) { deps.log(`TOODO_DECISION_AWAITING_FAILED ${place}: ${toodoErrorText(e)}; retried next round`); }
  }
};

/** Owner reminders are sent only while the wall-clock hour in displayTimeZone is in [FROM, TO). */
const OWNER_REMIND_FROM_HOUR = 9;
const OWNER_REMIND_TO_HOUR = 21;
/** The longest wait between two reminders of one card. */
export const OWNER_REMIND_MAX_WAIT_MS = 7 * 24 * 60 * 60_000;
const REMIND_QUESTION_CHARS = 120;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * When `d`'s owner is next reminded of it, `afterMs` the ownerRemindAfterMin wait: the first reminder `afterMs` after it
 * opened and not before its remindAt; each later one twice the previous wait after the last, up to OWNER_REMIND_MAX_WAIT_MS.
 */
export const ownerRemindDueAt = (d: Pick<OwnerDecision, "openedAt" | "remindAt" | "remindedAt" | "reminders">, afterMs: number): number =>
  d.remindedAt === undefined
    ? Math.max(d.openedAt + afterMs, d.remindAt ?? 0)
    : d.remindedAt + Math.min(afterMs * 2 ** (d.reminders ?? 1), OWNER_REMIND_MAX_WAIT_MS);

/** The owner's reminder of the cards `due` in one chat place, in the owner's language (Korean, else English). */
const ownerReminderText = (due: readonly OwnerDecision[], now: number, language: string | undefined): string => {
  const ko = factLanguage(language) === "ko";
  const waited = (d: OwnerDecision): string => {
    const ms = now - d.openedAt;
    const days = Math.floor(ms / DAY_MS);
    const hours = Math.max(1, Math.floor(ms / HOUR_MS));
    if (ko) return days >= 1 ? `${days}일째` : `${hours}시간째`;
    return days >= 1 ? `${days} day${days === 1 ? "" : "s"}` : `${hours} hour${hours === 1 ? "" : "s"}`;
  };
  const item = (d: OwnerDecision): string =>
    `- ${d.kind === "request" ? (ko ? "요청: " : "request: ") : ""}${cut(d.question, REMIND_QUESTION_CHARS)} (${waited(d)})`;
  return [ko ? "아직 답을 기다리는 질문이 있어요." : "Still waiting for your answer:", ...due.map(item)].join("\n");
};

type OwnerRemindDeps = Pick<ToodoDecisionDeps, "stateDir" | "chat" | "log"> & {
  readonly now: number;
  /** Tunables ownerRemindAfterMin; 0 sends none. */
  readonly afterMin: number;
  /** Config displayTimeZone: the zone of the daytime window. */
  readonly timeZone?: string;
  /** Config ownerLanguage. */
  readonly language?: string;
};

/**
 * Reminds the owner of the cards still waiting on them (waitsOnOwner) once each is due (ownerRemindDueAt), only in the
 * daytime of displayTimeZone: one post per chat place lists every card due there, under an effect key a retry of the same
 * reminder reuses, and records the reminder on each. A failed post records nothing and is retried next round.
 */
export const remindOwnerDecisions = async (deps: OwnerRemindDeps): Promise<void> => {
  if (deps.afterMin <= 0) return;
  const hour = wallHour(deps.now, deps.timeZone);
  if (hour < OWNER_REMIND_FROM_HOUR || hour >= OWNER_REMIND_TO_HOUR) return;
  const places = new Map<string, OwnerDecision[]>();
  for (const d of readDecisions(deps.stateDir).decisions) {
    if (!d.toodo || !waitsOnOwner(d) || deps.now < ownerRemindDueAt(d, deps.afterMin * 60_000)) continue;
    places.set(d.toodo.place, [...(places.get(d.toodo.place) ?? []), d]);
  }
  for (const [place, due] of places) {
    const ids = due.map((d) => d.id);
    const effectKey = `decision-remind:${ids.join(",")}:${due.map((d) => d.reminders ?? 0).join(",")}`;
    try {
      await deps.chat().reply(parseToodoRef(place), ownerReminderText(due, deps.now, deps.language), [], [], [], false, undefined, effectKey);
    } catch (e) {
      deps.log(`TOODO_DECISION_REMIND_FAILED ${place}: ${toodoErrorText(e)}; retried next round`);
      continue;
    }
    for (const d of due) patchOne(deps.stateDir, d.id, (x) => ({ ...x, remindedAt: deps.now, reminders: (x.reminders ?? 0) + 1 }));
    deps.log(`TOODO_DECISION_REMINDED ${place} ${ids.join(",")}`);
  }
};

/** Whether the owner message `message` of `place` is already recorded on a decision (a revision or an answer). */
const recorded = (stateDir: string, place: string, message: string): boolean =>
  readDecisions(stateDir).decisions.some((d) => d.revisions?.some((r) => r.channel === place && r.message === message)
    || d.answers?.some((a) => a.channel === place && a.message === message));

/**
 * The card message of the decision the direct answer message `message` gave in `place` was recorded on, when it has
 * a card. A newly recorded direct answer is marked handled against it instead of getting a reply: an agent post would
 * make the server notify the owner of their own answer.
 */
const directCard = (stateDir: string, place: string, message: string) =>
  readDecisions(stateDir).decisions.find((d) => d.revisions?.some((r) => r.channel === place && r.message === message))
    ?.toodo?.message;

/** Routes decisions first, then unclaimed task-thread messages, before unmatched messages are journaled for the lead. */
export const routeToodoOwnerMessage = async (routing: LaneThreadRouting, chat: () => ToodoChat, m: ToodoChatMessage): Promise<"direct" | "lead"> => {
  const place = toodoRef(m.place);
  const id = String(m.id);
  if (m.formOf) {
    const seen = recorded(routing.stateDir, place, id);
    const result = await routeFormSubmission(routing, place, { id, content: m.body, attachments: m.attachments }, m.formOf);
    if (result.notice) await chat().reply(m.place, result.notice, [m.id]);
    else if (!seen && result.side === "direct") {
      const card = directCard(routing.stateDir, place, id);
      if (card !== undefined) await chat().markHandled(m.id, { replyId: card });
    }
    return result.side;
  }
  // Never interpret an unrelated action's label as a typed answer.
  if (m.choiceOf) return "lead";
  // A durable assignment wins over a decision opened after the original inbox pass.
  if (routing.questions && m.place.kind === "thread" && new OwnerQuestions(routing.store()).get(routing.questions.server, m.id))
    return routeLaneThreadMessage(routing, chat, m);
  const seen = recorded(routing.stateDir, place, id);
  if (await routeOwnerMessage(routing, place, { id, content: m.body, attachments: m.attachments }) === "direct") {
    const card = seen ? undefined : directCard(routing.stateDir, place, id);
    if (card !== undefined) await chat().markHandled(m.id, { replyId: card });
    return "direct";
  }
  if (!seen) {
    try {
      const answer = recordOwnerAnswer(routing.stateDir, place, id, routing.now(), { content: m.body });
      // A thread with a waiting decision keeps its free text with the lead, also a message that names none of several.
      if (!answer && !readDecisions(routing.stateDir).decisions.some((d) => answersIn(d, place) && (d.state === "open" || d.state === "answered"))) {
        return routeLaneThreadMessage(routing, chat, m);
      }
      if (answer?.first) await routing.emit(answeredEventId(answer.decision.id), answeredLine(answer.decision));
    } catch (e) {
      routing.log(`DECISION_ERROR cannot record the owner's answer in ${place} (${toodoErrorText(e)})`);
    }
  }
  return "lead";
};

/** Toodo receipts for owner answers; the handled receipt links back to the decision card. */
export const toodoAnswerReceipts = (stateDir: string, chat: () => ToodoChat) => ({
  ack: async (message: string): Promise<void> => { await chat().ack([Number(message)]); },
  handled: async (channel: string, message: string): Promise<void> => {
    // The answer the decision recorded, or a reply its close covers with --from (which no decision recorded).
    const d = readDecisions(stateDir).decisions.find((x) => x.toodo !== undefined
      && (x.answers?.some((a) => a.channel === channel && a.message === message) || x.coveredAnswers?.includes(`${channel}/${message}`)));
    if (!d?.toodo) throw new Error(`no decision card in ${channel} holds answer ${message}`);
    await chat().markHandled(Number(message), { replyId: d.toodo.message });
  },
});
