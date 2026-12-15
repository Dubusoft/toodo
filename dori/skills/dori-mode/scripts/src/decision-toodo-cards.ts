import { decisionNoticeText } from "./decision-delivery.ts";
import { answeredEventId, recordOwnerAnswer, routeDecisionClick, routeFormSubmission, routeOwnerMessage } from "./decision-inbound.ts";
import { answersIn, directAnswer, type OwnerDecision, patchOne, readDecisions } from "./decision-store.ts";
import { TOODO_CHOICE_KEY, toodoCardActions, toodoWaitLine } from "./decision-toodo.ts";
import { type LaneThreadRouting, routeLaneThreadMessage } from "./lane-thread-inbound.ts";
import {
  parseToodoRef, type ToodoChat, type ToodoChatMessage, type ToodoThreadState, toodoErrorText, toodoRef,
} from "./messenger/toodo-chat.ts";
import { answeredLine } from "./owner-decisions.ts";
import { OwnerQuestions } from "./owner-questions.ts";

/** Whether `d` waits on the owner: open (the lead holds no answer) with no direct answer on its way to the lane. */
const waitsOnOwner = (d: OwnerDecision): boolean => d.state === "open" && directAnswer(d) === undefined;

export type ToodoDecisionDeps = {
  readonly stateDir: string;
  readonly chat: () => ToodoChat;
  readonly home: string;
  readonly log: (line: string) => void;
};

/** Whether `d`'s card buttons are settled: the lane acked the newest direct answer, or the decision closed (or was cancelled). */
const settled = (d: OwnerDecision): boolean => d.state === "closed" || d.revisions?.at(-1)?.delivery.state === "acked";

/**
 * Locks the buttons of each settled card once (close_chat_actions), so the owner can no longer change the choice and
 * the app shows it as applied; a failure is retried next round.
 */
const lockSettledCards = async (deps: ToodoDecisionDeps, chat: ToodoChat): Promise<void> => {
  for (const d of readDecisions(deps.stateDir).decisions) {
    if (!d.toodo || d.toodo.actionsClosed || !settled(d) || (!d.form && !toodoCardActions(d).length)) continue;
    try {
      await chat.closeActions(d.toodo.message);
      patchOne(deps.stateDir, d.id, (x) => (x.toodo ? { ...x, toodo: { ...x.toodo, actionsClosed: true } } : x));
      deps.log(`TOODO_DECISION_LOCKED ${d.id} ${d.toodo.place} ${d.toodo.message}`);
    } catch (e) { deps.log(`TOODO_DECISION_LOCK_FAILED ${d.id} ${d.toodo.place} ${d.toodo.message}: ${toodoErrorText(e)}; retried next round`); }
  }
};

/**
 * Locks each settled card's buttons (lockSettledCards), and keeps each card thread's waiting mark in sync with its decisions, judged on the thread's real state from the server
 * (one read per round): a mark wiped there, or a waiting thread closed there, is set again (the server reopens it). On a server that keeps
 * what a thread waits on, the mark carries the question of its newest decision waiting on the owner, so Needs attention names it.
 */
export const toodoDecisionTick = async (deps: ToodoDecisionDeps): Promise<void> => {
  const chat = deps.chat();
  await lockSettledCards(deps, chat);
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

/** The owner "message" a card button press is recorded under: one per choice message, using its chat message id. */
const clickOf = (m: Pick<ToodoChatMessage, "id">): string => `toodo-${m.id}`;

/** Whether the owner message `message` of `place` is already recorded on a decision (a revision or an answer). */
const recorded = (stateDir: string, place: string, message: string): boolean =>
  readDecisions(stateDir).decisions.some((d) => d.revisions?.some((r) => r.channel === place && r.message === message)
    || d.answers?.some((a) => a.channel === place && a.message === message));

/** The owner's status line for the direct answer message `message` gave in `place`, when there is one. */
const directNotice = (stateDir: string, place: string, message: string): string | undefined => {
  for (const d of readDecisions(stateDir).decisions) {
    const r = d.revisions?.findLast((x) => x.channel === place && x.message === message);
    if (r) return decisionNoticeText(d, r);
  }
  return undefined;
};

/** Routes decisions first, then unclaimed task-thread messages, before unmatched messages are journaled for the lead. */
export const routeToodoOwnerMessage = async (routing: LaneThreadRouting, chat: () => ToodoChat, m: ToodoChatMessage): Promise<"direct" | "lead"> => {
  const place = toodoRef(m.place);
  const id = String(m.id);
  if (m.formOf) {
    const seen = recorded(routing.stateDir, place, id);
    const result = await routeFormSubmission(routing, place, { id, content: m.body, attachments: m.attachments }, m.formOf);
    const notice = result.notice ?? (!seen && result.side === "direct" ? directNotice(routing.stateDir, place, id) : undefined);
    if (notice) await chat().reply(m.place, notice, [m.id]);
    return result.side;
  }
  if (m.choiceOf) {
    const pick = TOODO_CHOICE_KEY.exec(m.choiceOf.key);
    if (!pick) return "lead";
    const interaction = clickOf(m);
    if (recorded(routing.stateDir, place, `click:${interaction}`)) return "direct";
    const reply = await routeDecisionClick(routing, { decision: pick[1] ?? "", choice: Number(pick[2]), channel: place, interaction });
    const line = reply ?? directNotice(routing.stateDir, place, `click:${interaction}`);
    if (line) await chat().reply(m.place, line, [m.id]);
    return "direct";
  }
  // A durable assignment wins over a decision opened after the original inbox pass.
  if (routing.questions && m.place.kind === "thread" && new OwnerQuestions(routing.store()).get(routing.questions.server, m.id))
    return routeLaneThreadMessage(routing, chat, m);
  const seen = recorded(routing.stateDir, place, id);
  if (await routeOwnerMessage(routing, place, { id, content: m.body, attachments: m.attachments }) === "direct") {
    const line = seen ? undefined : directNotice(routing.stateDir, place, id);
    if (line) await chat().reply(m.place, line, [m.id]);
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
