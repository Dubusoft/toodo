import type { DoriConfig } from "./config.ts";
import {
  answerOutcomeLines, type AnswerOutcome, type AnswerRef, answerTargets, type CloseOptions, decisionCloseText, type DecisionReceipts,
  cut, inTaskThread, postToodoCard, recordAnswersHandled, refOf, relaysToLane, TOODO_DECISION_CHANNEL, toodoDecisionPlace, toodoPointerText,
  toodoWaitLine,
} from "./decision-toodo.ts";
import type { ToodoTask } from "./autopilot.ts";
import {
  type AnswerRevision, askedThisSession, DECISION_KEEP_CLOSED_MS, DECISION_RELAY_ATTEMPTS, type DecisionTarget,
  type OwnerDecision, OwnerDecisionError, patchOne, readDecisions, removeOne, type ReviewCapDecision, sameQuestions,
  sameTarget, type TargetLane, decisionTargetOf, updateDecisions, waitsOnOwner,
} from "./decision-store.ts";
import type { ToodoWriter } from "./toodo-client.ts";
import { recordResolved } from "./decision-obligations.ts";
import { conflictingPost, type LaneCaptures } from "./lane-toodo.ts";
import { type Lane, statusOf } from "./registry.ts";
import { errLine } from "./line-text.ts";
import { parseToodoRef, TOODO_DEFAULT_ROOM, TOODO_THREAD_REF, type ToodoChat, toodoRef } from "./messenger/toodo-chat.ts";
import {
  type DecisionChoices, LANE_QUESTION_TOOL_DOC, parseDecisionText, parseInterviewText, parseQuestionsText, parseRequestText,
  questionFormItem, type ToolQuestions,
} from "./runner/decision-text.ts";
import { encodeFormValue, formAnswerLines, type FormAnswer } from "./runner/interview-form.ts";
import { shellQuote } from "./line-text.ts";
import { recordReviewDecision, REVIEW_DECISION_OUTCOMES, type ReviewDecisionOutcome, ReviewJobs } from "./review-jobs.ts";

export { answerOutcomeLines, type DecisionReceipts, isAnswerRef, relaysToLane } from "./decision-toodo.ts";

export type DecisionConfig = Pick<DoriConfig, "stateDir" | "displayTimeZone">;

export type DecisionContext = {
  readonly config: DecisionConfig;
  readonly now: () => number;
  readonly home: string;
  readonly receipts?: DecisionReceipts;
  /** Where a closed decision is recorded on its task; absent, nothing is recorded. */
  readonly taskNotes?: Pick<ToodoWriter, "addProgressNote">;
  /**
   * A task's title and status, read once per card: the title heads its decision card and titles a thread opened for it
   * (without it the card names the task `Toodo #N` and a new thread is titled `#N`); the status refuses a lead decision
   * on a task that has not started. Absent, neither is read and nothing is refused.
   */
  readonly taskInfo?: (task: number) => Promise<Pick<ToodoTask, "title" | "status"> | undefined>;
  /**
   * Uploads the captures a lane's form names (lane-toodo.ts laneQuestionCaptures), called as its card is posted; it
   * never throws. Absent, a form is posted without captures.
   */
  readonly captures?: (d: OwnerDecision) => Promise<LaneCaptures>;
  readonly toodo: () => Pick<ToodoChat, "taskThread" | "ensureOpen" | "awaiting" | "reply">;
};

/** A task as read through DecisionContext.taskInfo: its info (undefined when Toodo has no such task), or why the read failed. */
type TaskRead = { readonly info?: Pick<ToodoTask, "title" | "status">; readonly error?: string };

/** Reads `task` once; undefined when there is no task or no lookup. */
export const readTask = async (ctx: Pick<DecisionContext, "taskInfo">, task: number | undefined): Promise<TaskRead | undefined> =>
  task === undefined || !ctx.taskInfo ? undefined : ctx.taskInfo(task).then((info) => ({ info }), (e: unknown) => ({ error: errLine(e) }));

/**
 * Why the lead cannot attach work to `task` as read: it could not be read, does not exist, or has not started. `instead`
 * is the way that needs no task, `started` the next step for a task that has not started.
 */
export const unstartedTaskProblem = (
  task: number, read: TaskRead, next: { readonly instead: string; readonly started: string },
): string | undefined => {
  if (read.error !== undefined) return `could not read task #${task} (${read.error}): retry once Toodo answers, or ${next.instead}`;
  if (!read.info) return `task #${task} was not found in Toodo: pass the id of an existing task with --task, or ${next.instead}`;
  if (read.info.status !== "planned") return undefined;
  return `task #${task} has not started (status planned): a decision cannot be attached to a task before its work starts. ${next.started}`;
};

/** The thread id of a Toodo chat thread ref. */
export const refIds = (ref: string | undefined): { readonly thread: string } | undefined =>
  ref !== undefined && TOODO_THREAD_REF.test(ref) ? { thread: String(parseToodoRef(ref).id) } : undefined;

export type OpenResult = {
  readonly decision: OwnerDecision;
  readonly duplicateOf?: string;
  /** Why the pointer to a blocking lead card in a task's thread was not posted where the lead was asked; the card stays open. */
  readonly pointerError?: string;
};

export type DecisionSpec = DecisionChoices & {
  readonly form?: OwnerDecision["form"];
  readonly kind?: "request";
  readonly file?: string;
  readonly secret?: string;
  readonly task?: number;
  readonly lane?: string;
  readonly origin?: string;
  /** A lead tool question goes straight to its own thread, without a pointer in the default room. */
  readonly thread?: string;
  readonly source: "lead" | "lane";
  readonly sourceRef?: string;
  readonly target?: DecisionTarget;
  /** A lead decision's `--relay-to`: the same key as `lane`. */
  readonly relayTo?: string;
  readonly reviewCap?: ReviewCapDecision;
  /** A lead decision's `--remind-at` (epoch ms). */
  readonly remindAt?: number;
  /** A lead decision's `--follow-up`: a follow-up suggestion card the supervisor never closes as stale. */
  readonly followUp?: true;
};

/** Reserves a decision id, posts the card in its chat place, and records the post. */
export const openOwnerDecision = async (ctx: DecisionContext, spec: DecisionSpec): Promise<OpenResult> => {
  const { stateDir } = ctx.config;
  // A lead decision reads its task before reserving anything: a task that has not started takes no decision.
  const leadRead = spec.source === "lead" ? await readTask(ctx, spec.task) : undefined;
  const problem = leadRead && spec.task !== undefined ? unstartedTaskProblem(spec.task, leadRead, {
    instead: "drop --task and pass --thread <ref>",
    started: "To ask the owner in the chat you are answering, drop --task and pass --thread <the INBOUND thread ref> "
      + `(or --no-origin for the default room); to decide for this task, start it first (dori launch <key> --task ${spec.task}) and open the decision again`,
  }) : undefined;
  if (problem) throw new OwnerDecisionError("DECISION_REFUSED", `DECISION_REFUSED ${problem}`);
  const reserved = updateDecisions<OpenResult>(stateDir, (file) => {
    const known = spec.sourceRef ? file.decisions.find((d) => d.source === spec.source && d.sourceRef === spec.sourceRef) : undefined;
    if (known) {
      // An interrupted post from a previous version may still need its form. Already posted messages stay intact.
      if (known.state !== "posting" || known.form || !known.options.length) return { result: { decision: known } };
      const decision = { ...known, form: { items: [questionItem(known, "D1")] } };
      return { file: { ...file, decisions: file.decisions.map((d) => d === known ? decision : d) }, result: { decision } };
    }
    // The lane asks again what timed out there, options included: its form is still open, so it takes this call's
    // answer too. The report row moves along, so a replay of it finds the decision above.
    const target = spec.source === "lane" ? spec.target : undefined;
    const again = target && file.decisions.find((d) => d.state === "open" && d.timedOutInLane !== undefined
      && d.closedInLane === undefined && !d.dismissed && d.doc === spec.doc
      && d.target !== undefined && sameTarget(d.target, target) && sameQuestions(d, spec));
    if (again) {
      const { timedOutInLane: _timedOut, wentAheadAt: _wentAhead, ...rest } = again;
      const decision: OwnerDecision = { ...rest, ...(spec.sourceRef ? { sourceRef: spec.sourceRef } : {}) };
      const decisions = file.decisions.map((d) => d === again ? decision : d);
      return { file: { ...file, decisions }, result: { decision, duplicateOf: again.id } };
    }
    // A multi-question form has a generic heading: only a replay of its report identifies it. A timed-out question
    // asked again with other options is a new one.
    if (spec.source === "lane" && spec.lane && (!spec.form || spec.form.path)) {
      const same = file.decisions.find((d) => d.state !== "closed" && d.lane === spec.lane
        && d.question === spec.question && d.timedOutInLane === undefined);
      if (same) return { result: { decision: same, duplicateOf: same.id } };
    }
    const decision: OwnerDecision = {
      ...spec, ...(!spec.form && spec.options.length ? { form: { items: [questionItem(spec, "D1")] } } : {}),
      id: `d${file.nextSeq}`, state: "posting", channel: TOODO_DECISION_CHANNEL, openedAt: ctx.now(),
    };
    return { file: { ...file, nextSeq: file.nextSeq + 1, decisions: [...file.decisions, decision] }, result: { decision } };
  });
  const d = reserved.decision;
  if (reserved.duplicateOf || d.state !== "posting" || d.channel !== TOODO_DECISION_CHANNEL) return reserved;
  try {
    const chat = ctx.toodo();
    // The title only names the task: a failed lookup falls back to its number rather than holding the card back.
    const title = (leadRead ?? await readTask(ctx, d.task))?.info?.title;
    const place = d.thread ? parseToodoRef(d.thread) : await toodoDecisionPlace(chat, d, title);
    if (d.thread && place.kind === "thread") await chat.ensureOpen(place.id);
    const captures = d.source === "lane" && d.kind !== "request" && d.form ? await ctx.captures?.(d) : undefined;
    const card = await postToodoCard(chat, place, d, ctx.home, title, captures).catch((e: unknown) => {
      // The effect key is this decision's alone: a card posted before a crash, whose captures were uploaded under other
      // ids then, is this decision's card.
      const id = conflictingPost(e);
      if (id === undefined) throw e;
      return { id };
    });
    const thread = toodoRef(place);
    // A card in a thread marks it waiting on its question at once; a failed mark (an older server refuses the question)
    // leaves awaiting unset and the tick retries it as that server takes it.
    const awaiting = place.kind === "thread"
      ? await chat.awaiting(place.id, true, toodoWaitLine(d, ctx.home)).then(() => true, () => false)
      : false;
    const posted = { state: "open", thread, message: String(card.id), toodo: { place: thread, message: card.id, ...(awaiting ? { awaiting } : {}) } } as const;
    const decision = patchOne(stateDir, d.id, (x) => ({ ...x, ...posted })) ?? { ...d, ...posted };
    // The owner's chat list shows no task thread: a blocking lead card there gets one line where the lead was asked.
    // A card in the thread it was asked from needs none.
    const asked = d.origin !== undefined && TOODO_THREAD_REF.test(d.origin) ? d.origin : undefined;
    if (d.source !== "lead" || !d.blocking || d.followUp || d.thread || !inTaskThread(d) || asked === thread) return { decision };
    try {
      const origin = asked === undefined ? undefined : parseToodoRef(asked);
      if (origin) await chat.ensureOpen(origin.id);
      await chat.reply(origin ?? TOODO_DEFAULT_ROOM, toodoPointerText(d, ctx.home, title));
      return { decision };
    } catch (e) {
      return { decision, pointerError: errLine(e) };
    }
  } catch (e) {
    removeOne(stateDir, d.id);
    throw new OwnerDecisionError("DECISION_NOT_POSTED", `DECISION_NOT_POSTED ${errLine(e)}`);
  }
};

type CloseResult = {
  readonly decision: OwnerDecision;
  readonly resolved?: string;
  readonly answers?: AnswerOutcome;
  readonly review?: { readonly jobId: string; readonly outcome: ReviewDecisionOutcome };
};

/** Posts the close confirmation in the card's place (none for a quiet close), then settles the decision and its
 * receipts. */
export const closeOwnerDecision = async (ctx: DecisionContext, id: string, options: CloseOptions): Promise<CloseResult> => {
  const { stateDir } = ctx.config;
  const { receipts } = ctx;
  const d = readDecisions(stateDir).decisions.find((x) => x.id === id);
  if (!d) throw new OwnerDecisionError("DECISION_UNKNOWN", `DECISION_UNKNOWN ${id}`);
  if (d.state === "closed") {
    const again = receipts ? await recordAnswersHandled(stateDir, receipts, d) : { handled: [], handledFailed: [] };
    const lines = answerOutcomeLines({ tasks: d.closeTasks ?? 1, acked: [], ackFailed: [], left: [], ...again });
    throw new OwnerDecisionError("DECISION_ALREADY_CLOSED", `DECISION_ALREADY_CLOSED ${id}`, lines);
  }
  if (options.choice !== undefined && d.kind === "request") throw new OwnerDecisionError("DECISION_BAD_CHOICE", `DECISION_BAD_CHOICE ${id}: a request takes no --choice`);
  if (options.choice !== undefined && (!Number.isInteger(options.choice) || options.choice < 1 || options.choice > d.options.length)) {
    throw new OwnerDecisionError("DECISION_BAD_CHOICE", `DECISION_BAD_CHOICE ${id}: --choice must be 1-${d.options.length}`);
  }
  if (d.reviewCap && options.choice === undefined && !options.cancel) {
    throw new OwnerDecisionError("DECISION_BAD_CHOICE", `DECISION_BAD_CHOICE ${id}: a review limit decision closes with --choice 1-${d.options.length} (or --cancel)`);
  }
  const place = decisionChatRef(d);
  const tasks = options.tasks ?? 1;
  const targets = answerTargets(d, options.from);
  const acked: AnswerRef[] = [];
  const ackFailed: (AnswerRef & { readonly error: string })[] = [];
  if (receipts) {
    for (const key of [...targets.covered, ...targets.left]) {
      const ref = refOf(key);
      try { await receipts.ack(ref.channel, ref.message); acked.push(ref); }
      catch (e) { ackFailed.push({ ...ref, error: errLine(e) }); }
    }
  }
  // A review limit decision's outcome is recorded on its job first too: the review gate reads it from there.
  let review: CloseResult["review"];
  const outcome = d.reviewCap && options.choice !== undefined ? REVIEW_DECISION_OUTCOMES[options.choice - 1] : undefined;
  if (d.reviewCap && outcome) {
    try {
      recordReviewDecision(new ReviewJobs(stateDir), ctx.now(), d.reviewCap.jobId, d.id, outcome);
      review = { jobId: d.reviewCap.jobId, outcome };
    } catch (e) { throw new OwnerDecisionError("DECISION_REVIEW_FAILED", `DECISION_REVIEW_FAILED ${id}: ${errLine(e)}; nothing closed`); }
  }
  if (place && !options.quiet) {
    try { await ctx.toodo().reply(parseToodoRef(place), decisionCloseText(d, options, ctx.home)); }
    catch (e) { throw new OwnerDecisionError("DECISION_NOT_CLOSED", `DECISION_NOT_CLOSED ${id} ${errLine(e)}`); }
  }
  const at = ctx.now();
  const closed = patchOne(stateDir, id, (x) => x.state === "closed" ? undefined : ({
    ...x, state: "closed", closedAt: at, closeText: options.text,
    ...(options.choice !== undefined ? { choice: options.choice } : {}), ...(options.cancel ? { cancelled: true } : {}),
    ...(options.proceeded ? { proceeded: true } : {}),
    ...(receipts && targets.covered.length ? { coveredAnswers: targets.covered, closeTasks: tasks } : {}),
  })) ?? d;
  await recordDecisionNote(ctx, closed, options);
  let resolved: string | undefined;
  if (closed.answerEvent) {
    recordResolved(stateDir, closed.answerEvent, at, `decision ${id}`);
    resolved = closed.answerEvent;
  }
  const answers = receipts
    ? { tasks: closed.closeTasks ?? tasks, acked, ackFailed, left: targets.left.map(refOf), ...await recordAnswersHandled(stateDir, receipts, closed) }
    : undefined;
  return { decision: closed, ...(resolved ? { resolved } : {}), ...(answers ? { answers } : {}), ...(review ? { review } : {}) };
};

/**
 * Who settled a lane question, from the closed record: the owner's last direct answer, else an answer the lead held, else
 * an owner message the close covered; none of them means the lead decided it before the owner answered.
 */
const answeredBy = (d: OwnerDecision, options: CloseOptions): string => {
  if (options.proceeded) return "no one: the work went ahead on the recommendation";
  const owner = d.answers?.findLast((a) => a.submitted || a.form) ?? d.revisions?.at(-1) ?? d.answers?.[0];
  if (owner) return `the owner via ${owner.form || owner.submitted ? "form" : owner.message.startsWith("click:") ? "button" : "reply"}`;
  return options.from !== undefined || d.coveredAnswers?.length ? "the owner via reply" : "the lead";
};

/**
 * The decision note: its origin (a lane's own question and who answered it, or an owner decision the lead opened), the
 * question, the document and item it decides, options, and the chosen option with the close text: an interview's rest
 * option is noted as the recommendation it took. Deterministic, so a repeated close dedupes.
 */
const decisionNote = (d: OwnerDecision, options: CloseOptions): string => {
  const rest = options.choice !== undefined && options.choice === d.interview?.rest;
  const picked = rest ? d.recommend : options.choice;
  // A close without a choice after a direct answer in the owner's own words notes those words instead.
  const own = picked === undefined ? (d.answers?.findLast((a) => a.submitted) ?? d.revisions?.at(-1))?.text : undefined;
  const chosen = picked === undefined ? own ? `Owner's own answer: ${own}\n\n` : ""
    : `Chosen: ${picked}. ${d.options[picked - 1] ?? ""}${rest ? " (the owner took the recommendation for this and every remaining item)" : ""}\n\n`;
  const head = d.source === "lane" ? `Lane ${d.lane ?? "-"} question ${d.id} (answered by ${answeredBy(d, options)})` : `Owner decision ${d.id}`;
  const source = d.doc ? `Source: ${d.doc}${d.interview ? ` (interview ${d.interview.step}/${d.interview.total})` : ""}\n\n` : "";
  if (d.form && !d.options.length) {
    const answer = d.answers?.findLast((a) => a.form)?.form ?? d.revisions?.at(-1)?.form;
    return `${head}: ${d.question}\n\n${source}${answer ? `${formAnswerLines(d.form, answer)}\n\n` : ""}${options.text}`;
  }
  return `${head}: ${d.question}\n\n${source}Options:\n${d.options.map((o, i) => `${i + 1}. ${o}`).join("\n")}\n\n${chosen}${options.text}`;
};

/** Records a closed decision on its task as a decision note; a request, a cancel, or a decision without a task records none, and a failure only logs. */
const recordDecisionNote = async (ctx: DecisionContext, d: OwnerDecision, options: CloseOptions): Promise<void> => {
  if (!ctx.taskNotes || d.task === undefined || d.kind === "request" || options.cancel) return;
  try { await ctx.taskNotes.addProgressNote(d.task, decisionNote(d, options), "decision"); }
  catch (e) { console.error(`TOODO_TASK_NOTE_FAILED ${d.id} decision: ${errLine(e)}`); }
};

export const short = (text: string, max = 80): string => cut(text.replace(/\s+/g, " ").trim(), max);
/** An answer revision's delivery state, with a short reason when its delivery is blocked: ` delivery=queued blocked="..."`. */
const deliveryPart = (r: AnswerRevision): string => {
  const reason = r.delivery.reason;
  return ` delivery=${r.delivery.state}${reason ? ` blocked="${short(reason, 160).replace(/"/g, "'")}"` : ""}`;
};
/** How the lead's lines name a choice: its number and option text, `choice=2 "Replace"`. */
export const choiceLabel = (d: Pick<OwnerDecision, "options">, choice: number): string => `choice=${choice} "${short(d.options[choice - 1] ?? "", 80)}"`;
/** How the lead's lines name an answer in the owner's own words: `text "Use the existing store"`, shortened. */
export const ownWordsLabel = (text: string): string => `text "${short(text, 80)}"`;
/** ownWordsLabel for direct answer `text` to `d`; a request's value, often a one-time code, reads just `text`. */
export const textAnswerLabel = (d: Pick<OwnerDecision, "kind">, text: string): string =>
  d.kind === "request" ? "text" : ownWordsLabel(text);
/** The question as the lead's lines show it: a request marked `[request]`. */
const subject = (d: OwnerDecision, max = 80): string => (d.kind === "request" ? `[request] ${short(d.question, max - 10)}` : short(d.question, max));
/** The card's place, or no chat place for a record predating Toodo. */
type DecisionPlaceRecord = Pick<OwnerDecision, "channel" | "thread" | "toodo">;
const decisionChatRef = (d: DecisionPlaceRecord): string | undefined =>
  d.toodo?.place ?? (d.channel === TOODO_DECISION_CHANNEL ? d.thread : undefined);

const decisionRef = (d: DecisionPlaceRecord): string => decisionChatRef(d) ?? "-";

/** A question tool's form has no document. Only an explicit interview needs a recording command. */
export const interviewRecordingText = (
  d: OwnerDecision, answers: readonly FormAnswer[], recipient: "lane" | "lead",
): string => {
  if (!d.form) return "";
  if (!d.form.path) return formAnswerLines(d.form, answers);
  const cli = recipient === "lane" ? `dori report ${d.lane} interview` : "dori decision interview";
  const scope = recipient === "lane" ? "" : d.task !== undefined ? ` --task ${d.task}` : ` --lane ${d.lane}`;
  return `${formAnswerLines(d.form, answers)}\nRecord: ${cli} --doc ${shellQuote(d.form.path)}${scope} --answer ${d.id}=@${encodeFormValue(answers)}`;
};

/**
 * How the lead's hints pass a close text: on stdin through a quoted heredoc, never inside shell quotes, where an owner's
 * backticks or `$` would run as command substitution.
 */
export const CLOSE_TEXT_STDIN = "--text - <<'EOF' (the text on the lines below, then EOF alone on a line; backticks, quotes, $ and line breaks arrive as written)";

/** The event raised by the owner's first answer; its second word is the lane (`-` for none), as decision obligations read it. */
export const answeredLine = (d: OwnerDecision): string => {
  const form = d.answers?.findLast((a) => a.form !== undefined)?.form;
  if (form) return `OWNER_DECISION_ANSWERED ${d.lane ?? "-"} ${d.id} ${d.blocking ? "blocking" : "nonblocking"} ${decisionRef(d)}: ${subject(d)}\n${interviewRecordingText(d, form, "lead")}`;
  const answer = d.answers?.findLast((a) => a.submitted) ?? d.answers?.[0];
  const choice = answer?.choice;
  // The d.secret branch serves secret requests opened before secret requests were removed.
  const value = d.kind === "request"
    ? `; ${d.secret ? `the owner says the value is stored as Dori secret ${d.secret}, used only through dori secret exec` : d.file ? `the owner says the value is in ${d.file}` : `the owner's reply is message ${answer?.channel ?? "?"}/${answer?.message ?? "?"}`} (never into a report, the repo or another thread)`
    : "";
  const close = `dori decision close ${d.id}${choice !== undefined ? ` --choice ${choice}` : ""} ${CLOSE_TEXT_STDIN}`;
  const head = `OWNER_DECISION_ANSWERED ${d.lane ?? "-"} ${d.id} ${d.blocking ? "blocking" : "nonblocking"} ${decisionRef(d)}: ${subject(d)}`
    + (choice !== undefined ? ` ${choiceLabel(d, choice)}` : answer?.text ? ` ${ownWordsLabel(answer.text)}` : "")
    + (answer?.submitted ? " via form" : "");
  // One wording for decisions and requests: the close is the first call, and for a decision that relays to its lane it
  // also types --text into that lane (decision-relay.ts), so --text is what the lane needs to go on.
  const relay = relaysToLane(d)
    ? ` and types --text into lane ${d.lane}, so write it for the lane; hand it over yourself only on DECISION_RELAY_FAILED`
    : d.lane ? `; it does not reach lane ${d.lane}, relay it yourself` : "";
  return `${head}${value}; run ${close} first (it acks the answer, posts the reply, records it handled${relay}; --tasks N when the answer asks for more work), then act on it`;
};

/** The lead's urgent line for a close whose text could not be typed into its lane after every attempt (decision-relay.ts). */
export const relayFailedLine = (d: Pick<OwnerDecision, "id" | "relay">): string =>
  `DECISION_RELAY_FAILED ${d.relay?.lane ?? "-"} ${d.id}: ${d.relay?.reason ?? "not delivered"}; the close text did not reach the lane after ${d.relay?.attempts ?? 1} attempts and is not retried again, hand it to the lane yourself with dori lane send naming ${d.id} (its parked goal resumes once the lane acks it)`;

/**
 * The event of an opened decision, always digest (event-policy.ts). The owner answers a lane's own question (marked
 * `lane-question` in place of `lane`) or request in the lane's thread and the answer goes straight to the lane, so the
 * lead neither relays nor re-posts it. An answer to a request that is not `d<ID>: <text>`, such as one with a file,
 * still reaches the lead as OWNER_DECISION_ANSWERED.
 */
export const openedLine = (d: OwnerDecision, duplicateOf?: string): string => {
  const laneQuestion = d.source === "lane" && d.kind !== "request";
  const head = `OWNER_DECISION_OPENED ${d.id} ${laneQuestion ? "lane-question" : "lane"} ${d.lane ?? "-"} ${d.blocking ? "blocking" : "nonblocking"} ${decisionRef(d)} ${subject(d)}${duplicateOf ? ` (duplicate of ${duplicateOf})` : ""}`;
  if (d.source !== "lane") return head;
  const how = laneQuestion
    ? "the form is in the lane's thread and the owner answers it there, the answer goes straight to the lane: do not answer, relay or re-post it"
    : "the owner answers it in the lane's thread, a written answer goes straight to the lane: do not relay or re-post it";
  return `${head}; ${how}, act only on a later OWNER_DECISION_ANSWERED, DECISION_ANSWER_UNDELIVERED or DECISION_RELAY_FAILED`;
};

const age = (ms: number): string => {
  const min = Math.max(0, Math.floor(ms / 60_000));
  return min >= 2880 ? `${Math.floor(min / 1440)}d` : min >= 60 ? `${Math.floor(min / 60)}h` : `${min}m`;
};

/** `dori decision list`'s line for one decision, including the newest answer's delivery state and blocked reason. */
export const decisionListLine = (d: OwnerDecision, now: number): string => {
  const last = d.revisions?.at(-1);
  const answer = last ? ` answer=r${last.rev}:${last.form ? "form" : last.text ? "text" : last.choice ?? "withdrawn"}${deliveryPart(last)}` : "";
  const remind = `${d.remindAt !== undefined ? ` remind-at=${new Date(d.remindAt).toISOString()}` : ""}${d.remindedAt !== undefined ? ` reminded=${d.reminders ?? 1}x last=${age(now - d.remindedAt)}` : ""}`;
  return `${d.id} ${d.state} ${d.blocking ? "blocking" : "nonblocking"}${d.task !== undefined ? ` task=#${d.task}` : ""}${d.lane ? ` lane=${d.lane}` : ""}${answer} age=${age(now - d.openedAt)}${remind} thread=${decisionRef(d)} ${subject(d)}`;
};

/** Decisions not closed, oldest first. */
export const openOwnerDecisions = (stateDir: string): OwnerDecision[] =>
  readDecisions(stateDir).decisions.filter((d) => d.state !== "closed").sort((a, b) => a.openedAt - b.openedAt);

/**
 * `dori inbox take`'s informational lines (not checklist items: the owner has not answered yet, or the answer is already
 * an UNRESOLVED reminder): one per decision not closed, including its newest answer's delivery state when present.
 */
export const takeOwnerDecisionLines = (stateDir: string, now: number): string[] =>
  openOwnerDecisions(stateDir).map((d) =>
    `decision:${d.id}\tDECISION_${d.state === "answered" ? "ANSWERED" : "WAITING"} ${d.id} ${d.blocking ? "blocking" : "nonblocking"}${d.task !== undefined ? ` task=#${d.task}` : ""}${d.lane ? ` lane=${d.lane}` : ""}${answerOf(d)} open ${age(now - d.openedAt)}: ${subject(d)}`);

/** The take line's part for the newest answer revision, ` answer=r<n> delivery=<state> [blocked="..."]`, or none. */
const answerOf = (d: OwnerDecision): string => {
  const last = d.revisions?.at(-1);
  return last ? ` answer=r${last.rev}${deliveryPart(last)}` : "";
};

export type TickDeps = DecisionContext & {
  /** Journals one event under a stable id (the supervisor dedupes ids). */
  readonly enqueue: (id: string, line: string) => unknown;
  readonly log?: (line: string) => void;
};

/** Reports exhausted lane relays and prunes expired closed decisions. */
export const ownerDecisionTick = async (deps: TickDeps): Promise<void> => {
  const { stateDir } = deps.config;
  const now = deps.now();
  for (const d of readDecisions(stateDir).decisions) {
    if (d.state === "closed" && d.relay?.state === "failed" && d.relay.reportedAt === undefined && (d.relay.attempts ?? 1) >= DECISION_RELAY_ATTEMPTS) {
      await deps.enqueue(`decision-relay-failed:${d.id}`, relayFailedLine(d));
      patchOne(stateDir, d.id, (x) => (x.relay ? { ...x, relay: { ...x.relay, reportedAt: now } } : x));
    }
  }
  if (readDecisions(stateDir).decisions.some((d) => d.state === "closed" && now - (d.closedAt ?? now) >= DECISION_KEEP_CLOSED_MS)) {
    updateDecisions(stateDir, (f) => ({ file: { ...f, decisions: f.decisions.filter((d) => !(d.state === "closed" && now - (d.closedAt ?? now) >= DECISION_KEEP_CLOSED_MS)) }, result: undefined }));
  }
};

type StaleCloseDeps = DecisionContext & {
  /**
   * Every registry lane, open and archived (registry.list): a closed one ends the wait of its decisions, and so does a
   * relaunch of an open one for the questions its earlier session asked.
   */
  readonly lanes: () => Promise<readonly (Pick<Lane, "key" | "closedAt" | "status"> & TargetLane)[]>;
  /** The Toodo tasks with these ids that still exist, in one batched read (ToodoClient.tasksByIds). */
  readonly tasks: (ids: readonly number[]) => Promise<readonly Pick<ToodoTask, "id" | "status">[]>;
  readonly log: (line: string) => void;
};

/** Why a waiting decision will get no answer any more, with the Korean note its close posts in the card's thread. */
type Stale = { readonly why: string; readonly note: string; readonly skipRelay?: { readonly lane: string; readonly reason: string } };

/**
 * Closes the decisions nobody will answer any more: open and waiting on the owner (waitsOnOwner), and either their
 * lane is closed (closed or archived), or a lane's own question (source "lane") whose open lane was relaunched since it
 * was asked (askedThisSession: nobody answers it any more, and an answer would not be delivered), or whose question
 * tool call closed in omo (`closedInLane`: dismissed with Esc or answered there, so the lane moved on), or, for one
 * without a lane, its task is done. A question that only timed out in its lane (`timedOutInLane`) stays open for a late
 * answer until one of these holds; a lead-opened decision on a relaunched lane stays open, and a follow-up card
 * (followUp) is never closed here: it waits for the owner's answer or the lead's close. A decision whose direct answer
 * could not be delivered is not one of them either: the lead holds that answer and closes it. Left open, a nonblocking
 * one stays "waiting" forever, keeping its thread marked waiting and its buttons live. Each closes through
 * closeOwnerDecision, so its card's thread gets the confirmation and toodoDecisionTick then locks the buttons and clears
 * the waiting mark: a nonblocking decision closes on its recommendation (the work already went ahead on it), a blocking
 * one or a request is cancelled. A decision that relays to its closed or relaunched lane gets a skipped relay, so nothing
 * tries to type into that lane and decision-resume.ts counts it as settled. The task statuses are one batched read, made only when a laneless decision
 * with a task waits; a failed read, like a failed close, is logged and retried next round.
 */
export const closeStaleDecisions = async (deps: StaleCloseDeps): Promise<void> => {
  const { stateDir } = deps.config;
  const waiting = readDecisions(stateDir).decisions.filter((d) => waitsOnOwner(d) && d.followUp !== true);
  if (!waiting.length) return;
  const stale = new Map<string, Stale>();
  if (waiting.some((d) => d.lane !== undefined)) {
    try {
      const lanes = new Map((await deps.lanes()).map((l) => [l.key, l]));
      for (const d of waiting) {
        const lane = d.lane === undefined ? undefined : lanes.get(d.lane);
        if (d.lane === undefined || !lane) continue;
        if (d.closedInLane !== undefined && statusOf(lane) !== "closed") {
          stale.set(d.id, { why: `question closed in lane ${d.lane}`, note: "레인에서 질문이 닫혀 이 폼도 닫습니다.", skipRelay: { lane: d.lane, reason: "the lane's question closed in omo" } });
        } else if (statusOf(lane) === "closed") {
          stale.set(d.id, { why: `lane ${d.lane} closed`, note: `레인 ${d.lane}이 끝나 닫습니다.`, skipRelay: { lane: d.lane, reason: `lane ${d.lane} is closed` } });
        } else if (d.source === "lane" && !askedThisSession(d, lane)) {
          stale.set(d.id, { why: `lane ${d.lane} relaunched`, note: `레인 ${d.lane}이 다시 시작되어 이 질문은 닫습니다.`, skipRelay: { lane: d.lane, reason: `lane ${d.lane} was relaunched` } });
        }
      }
    } catch (e) { deps.log(`DECISION_AUTO_CLOSE_FAILED cannot read the lanes: ${errLine(e)}; retried next round`); }
  }
  const laneless = waiting.filter((d) => d.lane === undefined && d.task !== undefined);
  if (laneless.length) {
    try {
      const done = new Set((await deps.tasks(laneless.map((d) => d.task ?? 0))).filter((t) => t.status === "done").map((t) => t.id));
      for (const d of laneless) {
        if (d.task !== undefined && done.has(d.task)) {
          stale.set(d.id, { why: `task #${d.task} done`, note: `Toodo #${d.task}가 완료되어 닫습니다.` });
        }
      }
    } catch (e) { deps.log(`DECISION_AUTO_CLOSE_FAILED cannot read the tasks: ${errLine(e)}; retried next round`); }
  }
  for (const d of readDecisions(stateDir).decisions) {
    const s = stale.get(d.id);
    // Read again after the reads above: an answer that came meanwhile keeps the decision for the lead.
    if (!s || !waitsOnOwner(d)) continue;
    const proceed = !d.blocking && d.kind !== "request" && !d.reviewCap
      && Number.isInteger(d.recommend) && d.recommend >= 1 && d.recommend <= d.options.length;
    try {
      await closeOwnerDecision(deps, d.id, { text: s.note, ownerText: s.note, ...(proceed ? { choice: d.recommend, proceeded: true } : { cancel: true }) });
      const skip = s.skipRelay;
      if (skip !== undefined && relaysToLane(d)) {
        patchOne(stateDir, d.id, (x) => (x.relay ? undefined : { ...x, relay: { state: "skipped", lane: skip.lane, at: deps.now(), reason: skip.reason } }));
      }
      deps.log(`DECISION_AUTO_CLOSED ${d.id} ${s.why} ${proceed ? "proceeded" : "cancelled"}`);
    } catch (e) { deps.log(`DECISION_AUTO_CLOSE_FAILED ${d.id} (${s.why}): ${errLine(e)}; retried next round`); }
  }
};

/** A request as a decision spec: what is needed as its question, no options. */
export const requestSpec = (request: {
  readonly need: string; readonly reason: string; readonly file?: string; readonly waiting: string; readonly blocking: boolean;
}): DecisionChoices & Pick<DecisionSpec, "kind" | "file"> => ({
  kind: "request", question: request.need, options: [], recommend: 0, reason: request.reason, waiting: request.waiting, blocking: request.blocking,
  ...(request.file ? { file: request.file } : {}),
});

/**
 * The form item of a single-question decision. A question from the lane question tool marks no option as
 * recommended: the lane gave none, and its decision's `recommend` of 1 only satisfies the DECISION text form.
 */
const questionItem = (choices: DecisionChoices, id: string) => questionFormItem(choices, id,
  choices.doc === LANE_QUESTION_TOOL_DOC ? null : choices.recommend);

/**
 * The decision of one question tool call carried as a form: one item per question as asked, its heading naming the
 * count, or the question itself for a call with one question (one the owner answers in his own words), and the tool's
 * doc kept so the answer is sent while that question is shown (decision-delivery.ts queueDecisionAnswer).
 */
const toolQuestionsSpec = ({ doc, items }: ToolQuestions): DecisionChoices & Pick<DecisionSpec, "form"> => {
  const single = items.length === 1 ? items[0] : undefined;
  return {
    question: single ? single.question : `질문 ${items.length}개에 답해 주세요`,
    waiting: single ? "The question tool waits for this answer." : "The question tool waits for these answers.", blocking: true,
    options: [], recommend: 0, reason: "", doc, form: { items },
  };
};

/**
 * Opens the decision or request a lane question carries (its text in a runner/decision-text.ts form: DECISION v1/v2,
 * QUESTIONS v1, INTERVIEW v1 or REQUEST v1), once per report row; undefined when the text is a free-text question
 * (routed as before). Throws like openOwnerDecision. Supervision never hands it a DECISION text without the lane question
 * tool's doc: lane-reports.ts routeReports journals that one as LANE_QUESTION_NOT_POSTED instead.
 */
export const openLaneDecision = async (
  ctx: DecisionContext, lane: TargetLane & { readonly thread: string }, report: { readonly id: string; readonly text: string },
): Promise<OpenResult | undefined> => {
  const request = parseRequestText(report.text);
  const asked = request ? undefined : parseQuestionsText(report.text);
  const choices = request ? requestSpec(request) : asked ? toolQuestionsSpec(asked)
    : parseInterviewText(report.text) ?? parseDecisionText(report.text);
  if (!choices) return undefined;
  const task = lane.task;
  return openOwnerDecision(ctx, {
    // A lane question always blocks: an older runner's nonblocking text must not open a card that goes ahead on its recommendation.
    ...choices, ...(request ? {} : { blocking: true }), source: "lane", sourceRef: report.id, lane: lane.key, target: decisionTargetOf(lane),
    ...(task !== undefined ? { task } : {}), ...(refIds(lane.thread) ? { origin: lane.thread } : {}),
  });
};
