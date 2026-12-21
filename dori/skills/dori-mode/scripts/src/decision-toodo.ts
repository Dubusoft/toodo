import { directAnswer, type OwnerDecision, patchOne } from "./decision-store.ts";
import { scrubForThread } from "./freshness.ts";
import { errLine } from "./line-text.ts";
import { TOODO_DEFAULT_ROOM_REF } from "./config.ts";
import { REST_LABEL } from "./runner/decision-doc.ts";
import {
  parseToodoRef, TOODO_DEFAULT_ROOM, TOODO_THREAD_REF, type ToodoAction, type ToodoChat, type ToodoChatMessage, type ToodoPlace,
} from "./messenger/toodo-chat.ts";

/** A card button's action key: decision id and option number 1-9. */
export const TOODO_CHOICE_KEY = /^(d\d{1,9}):([1-9])$/;

export const toodoChoiceKey = (decision: string, choice: number): string => `${decision}:${choice}`;

const LABEL_MAX = 80;

const buttonLabel = (text: string): string => {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length <= LABEL_MAX ? chars.join("") : `${chars.slice(0, LABEL_MAX - 1).join("").trimEnd()}…`;
};

/** The card's buttons: one per option labelled `N. <option>`, the recommended one primary; none for a request. */
export const toodoCardActions = (d: Pick<OwnerDecision, "id" | "kind" | "options" | "recommend" | "form">): ToodoAction[] =>
  d.kind !== "request" && !d.form && d.options.length > 0
    ? d.options.map((option, i) => ({ key: toodoChoiceKey(d.id, i + 1), label: buttonLabel(`${i + 1}. ${option}`), style: i + 1 === d.recommend ? "primary" : "default" }))
    : [];

/**
 * Where the owner answers `d`: a task's decision is posted in the task's Reports & decisions area, any other in this
 * chat.
 */
export const decisionAnswerPlace = (d: Pick<OwnerDecision, "task">): string =>
  d.task !== undefined ? `#${d.task} 보고·결정` : "이 대화";

/**
 * A lane's own question's card says the lead looks at it first and may settle a technical choice itself, and that the
 * lead's choice and answer stay on the card (lockSettledCards), while an owner answer given first wins.
 */
export const LEAD_FIRST_LINE =
  "리드 판단: 리드가 먼저 살펴보고, 기술적인 선택이면 대신 정해 레인에 답합니다. 그때 고른 번호와 레인에 보낸 답이 이 카드에 남습니다. "
  + "먼저 답하시면 오너 답이 우선합니다.";

const tag = (d: Pick<OwnerDecision, "kind">): string => (d.kind === "request" ? "요청" : "결정");

/** The longest line toodo-server keeps for what a thread waits on (update_thread `question`). */
const WAIT_LINE_MAX = 500;

/**
 * What `d`'s thread waits on, as toodo-server keeps it (update_thread `question`, one line of whitespace collapsed),
 * so the app's Needs attention names the question whatever is posted after the card: `[결정 d1] <question>`.
 */
export const toodoWaitLine = (d: Pick<OwnerDecision, "id" | "kind" | "question" | "interview" | "form">, home: string): string => {
  const label = d.form ? `인터뷰 ${d.id}` : d.interview ? `인터뷰 ${d.interview.step}/${d.interview.total} ${d.id}` : `${tag(d)} ${d.id}`;
  const line = scrubForThread(`[${label}] ${d.question}`, home).replace(/\s+/g, " ").trim();
  return line.length <= WAIT_LINE_MAX ? line : `${line.slice(0, WAIT_LINE_MAX - 3)}...`;
};

/**
 * The decision card's text. The
 * app renders it as Markdown, so its parts are paragraphs and the options one numbered list; the head stays plain, since
 * the chat list shows a thread's latest message as raw text. The head names the task by `title` when it is known (the
 * chat list and the push show only the message's start), else by its number. A question that names its document and item
 * (`doc`) shows it on a `출처:` line under the question. An interview item is headed `[인터뷰 k/N] <title> · <doc and item>`,
 * shows its context (labelled `배경:` and `영향:` by the document) under the question, and says how its rest option closes
 * the remaining items. A follow-up card says nothing is created before the owner answers, and a lane's own question
 * says the lead looks at it first (LEAD_FIRST_LINE).
 */
export const toodoCardText = (d: OwnerDecision, home: string, title?: string): string => {
  if (d.form) return scrubForThread(
    `[인터뷰] ${formTitle(d, title)}${d.doc ? ` · ${d.doc}` : ""} · 결정 ${d.form.items.length}개\n폼을 열어 모든 항목에 답한 뒤 제출해 주세요.`, home,
  );
  const where = decisionAnswerPlace(d);
  const named = d.task !== undefined && title?.trim();
  const interview = d.kind !== "request" ? d.interview : undefined;
  const head = interview ? [
    `[인터뷰 ${interview.step}/${interview.total}] ${named ? buttonLabel(title ?? "") : d.task !== undefined ? `Toodo #${d.task}` : d.id}`,
    d.doc,
  ].filter(Boolean).join(" · ") : [
    named ? `[${tag(d)} ${d.id}] ${buttonLabel(title ?? "")}` : `[${tag(d)} ${d.id}]`,
    d.task !== undefined && !named ? `Toodo #${d.task}` : undefined,
    d.lane ? `레인 ${d.lane}` : undefined,
  ].filter(Boolean).join(" · ");
  if (d.kind === "request") return scrubForThread([
    head,
    `필요한 것: ${d.question}`,
    `이유: ${d.reason}`,
    d.secret
      ? `보내는 곳: Toodo 설정 > Dori > 자세히 > 작업용 비밀 키에서 이름 \`${d.secret}\`으로 값을 추가해 주세요(같은 이름이 있으면 교체). 값은 여기에 붙여넣지 마시고, 넣은 뒤 ${where}에 "완료"라고만 답해 주세요.`
      : d.file
      ? `보내는 곳: 파일 \`${d.file}\`에 넣어 주세요. 넣은 뒤 ${where}에 "완료"라고만 답해 주세요.`
      : `보내는 곳: ${where}에 답으로 보내 주세요(인증코드처럼 한 번 쓰고 끝나는 값만). 비밀번호나 API 키 같은 오래 쓰는 비밀은 여기에 올리지 마시고 Toodo 설정 > Dori > 자세히 > 작업용 비밀 키에 넣어 주세요.`,
    d.blocking ? `기다리는 쪽: ${d.lane ? `레인 ${d.lane}, ` : ""}${d.waiting}` : `먼저 진행 중: ${d.lane ? `레인 ${d.lane}, ` : ""}${d.waiting}`,
  ].join("\n\n"), home);
  return scrubForThread([
    head,
    `질문: ${d.question}`,
    ...(interview ? (interview.context ? [interview.context] : []) : d.doc ? [`출처: ${d.doc}`] : []),
    d.options.map((option, i) => `${i + 1}. ${option}${i + 1 === d.recommend ? " ← 추천" : ""}`).join("\n"),
    `추천 이유: ${d.reason}`,
    d.blocking
      ? `기다리는 동안 멈춘 것: ${d.waiting}`
      : d.followUp
      ? "답을 기다리는 중: 고르시기 전에는 후속 태스크를 만들지 않습니다."
      : `먼저 진행 중: 추천안(${d.recommend}번)으로 진행하고 있습니다(${d.waiting}). 다르게 정하시면 되돌립니다.`,
    ...(d.source === "lane" && !interview ? [LEAD_FIRST_LINE] : []),
    `버튼을 누르거나, ${where}에 번호나 문장으로 답해 주세요. 열린 질문이 여러이면 \`${d.id}=번호\`로 답해 주세요.${interview?.rest
      ? ` ${interview.rest}번을 고르거나 "${REST_LABEL}"라고 답하시면 이 항목과 남은 항목을 모두 추천안으로 정합니다.` : ""}`,
  ].join("\n\n"), home);
};

/**
 * The one line that points the owner, where he asked the lead, at a blocking lead card posted in a task's thread, which
 * his chat list does not show: `[요청] #7 <title> 보고·결정에 답을 기다리는 요청이 있습니다: <question>`.
 */
export const toodoPointerText = (d: Pick<OwnerDecision, "kind" | "task" | "question">, home: string, title?: string): string => {
  const named = title?.trim() ? ` ${buttonLabel(title)}` : "";
  return scrubForThread(`[${tag(d)}] #${d.task ?? "-"}${named} 보고·결정에 답을 기다리는 ${tag(d)}이 있습니다: ${cut(d.question.replace(/\s+/g, " ").trim(), 120)}`, home);
};

const formTitle = (d: OwnerDecision, title?: string): string =>
  Array.from(title?.replace(/\s+/g, " ").trim() || (d.task !== undefined ? `Toodo #${d.task}` : d.id)).slice(0, 190).join("");

/**
 * Posts `d`'s card at `place`: its text and buttons. The buttons stay changeable, so the owner may pick another option
 * until the supervisor locks the card (decision-toodo-cards.ts) once the lane acked the answer or the decision closed.
 */
export const postToodoCard = (
  chat: Pick<ToodoChat, "reply">, place: ToodoPlace, d: OwnerDecision, home: string, title?: string,
): Promise<ToodoChatMessage> => {
  const actions = toodoCardActions(d);
  if (d.form) return chat.reply(place, toodoCardText(d, home, title), [], [], [], false, {
    title: scrubForThread(`[인터뷰] ${formTitle(d, title)}`, home),
    items: d.form.items.map((i) => ({ ...i, question: scrubForThread(i.question, home),
      options: i.options.map((o) => scrubForThread(o, home)),
      details: i.details.map((detail) => ({ ...detail, text: scrubForThread(detail.text, home) })),
    })),
    // The server keeps effect keys forever, and a fresh state dir numbers decisions from d1 again.
  }, d.form.path ? undefined : `lane-form:${d.id}:${d.openedAt}`);
  return chat.reply(place, toodoCardText(d, home, title), [], [], actions, actions.length > 0);
};

/** The `channel` a decision on the Toodo chat is recorded with (its thread is the place's chat ref). */
export const TOODO_DECISION_CHANNEL = TOODO_DEFAULT_ROOM_REF;

/**
 * Where a decision goes on the Toodo chat, so the owner meets it where the work is: its task's thread (opened with
 * `title` when it has none), else the Toodo thread it was asked from (its `origin`), else the default room.
 */
export const toodoDecisionPlace = async (
  chat: Pick<ToodoChat, "taskThread" | "ensureOpen">, d: { readonly task?: number; readonly origin?: string }, title = "",
): Promise<ToodoPlace> => {
  if (d.task !== undefined) return chat.taskThread(d.task, title);
  if (d.origin === undefined || !TOODO_THREAD_REF.test(d.origin)) return TOODO_DEFAULT_ROOM;
  const origin = parseToodoRef(d.origin);
  await chat.ensureOpen(origin.id);
  return origin;
};


export type CloseOptions = {
  /** The close text: the reply to the owner, except for a decision that relays to its lane, where it goes to the lane (relaysToLane). */
  readonly text: string;
  /** The owner's line in the thread confirmation, in place of `text` (or of the automatic line when `text` goes to the lane). */
  readonly ownerText?: string;
  readonly choice?: number;
  /** `<channel>/<message>` of an answer the owner gave outside the decision thread. */
  readonly from?: string;
  readonly cancel?: boolean;
  /**
   * The supervisor closed a nonblocking decision nobody will answer any more (closeStaleDecisions) on its `choice`, the
   * recommendation the work already went ahead on: the confirmation says so, not that the lead decided it.
   */
  readonly proceeded?: boolean;
  /** The tasks each covered answer message holds; the close covers one of them (the rest go to `dori handled --lane`). */
  readonly tasks?: number;
};

/**
 * A lane's own question or request (asked with `dori report`), or a lead decision opened with `--relay-to`: its close
 * text is relayed to that lane (decision-relay.ts), not shown to the owner.
 */
export const relaysToLane = (d: Pick<OwnerDecision, "source" | "lane" | "relayTo">): boolean =>
  !!d.lane && (d.source === "lane" || d.relayTo === d.lane);

/**
 * Whether the lead settled `d` itself, before any owner answer: no answer recorded or delivered, no owner message the
 * close covered (`from`), and not a cancel or a close on the recommendation the work went ahead on. The close
 * confirmation says so (decisionCloseText) and the card's lock records the lead's choice and answer (lockSettledCards).
 */
export const leadDecided = (
  d: Pick<OwnerDecision, "answeredAt" | "revisions" | "coveredAnswers">,
  close: { readonly from?: string; readonly cancel?: boolean; readonly proceeded?: boolean },
): boolean =>
  d.answeredAt === undefined && !d.revisions?.length && !(close.from !== undefined && isAnswerRef(close.from))
  && !d.coveredAnswers?.length && !close.cancel && !close.proceeded;

export const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 3)}...`);

export const decisionCloseText = (d: OwnerDecision, options: CloseOptions, home: string): string => {
  // Without a choice, a direct answer in the owner's own words that is on its way to the lane (or reached it) is shown.
  const own = options.choice === undefined && directAnswer(d) ? d.revisions?.at(-1)?.text : undefined;
  const picked = options.choice !== undefined ? ` ${options.choice}번(${cut(d.options[options.choice - 1] ?? "", 60)})`
    : own ? ` 직접 쓴 답("${cut(own.replace(/\s+/g, " ").trim(), 60)}")` : "";
  // An owner message the close covered (`--from`, kept as coveredAnswers for the Toodo close line) is the owner's answer.
  const by = leadDecided(d, options) ? " (리드가 정함)" : "";
  const note = (options.ownerText ?? (relaysToLane(d) ? `레인 ${d.lane}에 전달합니다` : options.text)).replace(/\s+/g, " ").trim();
  const outcome = options.cancel ? "취소" : d.kind === "request" ? "요청 처리" : options.proceeded ? `추천안으로 진행됨:${picked}` : `결정 반영:${picked}`;
  return scrubForThread(`${d.id} ${outcome}${d.kind === "request" ? "" : by}. ${note}${/[.!?。]$/.test(note) ? "" : "."}`, home);
};

/** The chat receipts recorded when the lead closes a decision. */
export type DecisionReceipts = {
  readonly ack: (channel: string, message: string) => Promise<void>;
  readonly handled: (channel: string, message: string, tasks: number) => Promise<void>;
};

export type AnswerRef = { readonly channel: string; readonly message: string };

export type AnswerOutcome = {
  /** The task count each covered message was recorded with (coverage 1/tasks). */
  readonly tasks: number;
  readonly acked: readonly AnswerRef[];
  readonly ackFailed: readonly (AnswerRef & { readonly error: string })[];
  readonly handled: readonly AnswerRef[];
  readonly handledFailed: readonly (AnswerRef & { readonly error: string })[];
  /** Answer messages acked but not covered (the shared chat place covers only the first answer). */
  readonly left: readonly AnswerRef[];
};

const refKey = (a: AnswerRef): string => `${a.channel}/${a.message}`;
/** Whether `from` identifies one Toodo owner message. */
export const isAnswerRef = (from: string): boolean => /^toodo:(channel|thread)\/\d+\/\d+$/.test(from);
/** The ref of a `<channel>/<message>` key; a Toodo channel ref (`toodo:thread/<id>`) holds a slash itself. */
export const refOf = (key: string): AnswerRef => {
  const cut = key.lastIndexOf("/");
  return cut < 0 ? { channel: key, message: "" } : { channel: key.slice(0, cut), message: key.slice(cut + 1) };
};

/**
 * A shared chat place's close covers the first recorded text answer and `--from`; later messages are only acked.
 */
export const answerTargets = (d: OwnerDecision, from: string | undefined): { readonly covered: string[]; readonly left: string[] } => {
  // A card choice gets its own status reply rather than close receipts.
  const recorded = (d.answers ?? []).filter((a) => a.choice === undefined).map(refKey).filter(isAnswerRef);
  const fromKey = from && isAnswerRef(from) ? [from] : [];
  const form = d.answers?.findLast((a) => a.form !== undefined);
  const covered = [...new Set([...(form ? [refKey(form)] : recorded.slice(0, 1)), ...fromKey])];
  return { covered, left: [...new Set(recorded)].filter((key) => !covered.includes(key)) };
};

/** The close's lines about the answer messages, in the order they happened. */
export const answerOutcomeLines = (o: AnswerOutcome): string[] => {
  const tasks = o.tasks > 1 ? ` --tasks ${o.tasks}` : "";
  return [
    ...o.acked.map((a) => `DECISION_ACKED ${a.channel} ${a.message}`),
    ...o.ackFailed.map((a) => `DECISION_ACK_FAILED ${a.channel} ${a.message}: ${a.error}; the close went on`),
    ...o.handled.map((a) => `DECISION_HANDLED ${a.channel} ${a.message} coverage=1/${o.tasks}`),
    ...o.handledFailed.map((a) => `DECISION_HANDLED_FAILED ${a.channel} ${a.message}: ${a.error}; run the close again, or dori handled ${a.channel} ${a.message} --reply${tasks}`),
    ...o.left.map((a) => `DECISION_ANSWER_LEFT ${a.channel} ${a.message}: acked, not covered by the close; cover it with dori handled ${a.channel} ${a.message} --reply|--lane KEY`),
  ];
};

/** Records handled --reply for each covered answer not recorded yet, each success noted on the decision at once. */
export const recordAnswersHandled = async (
  stateDir: string, receipts: DecisionReceipts, d: OwnerDecision,
): Promise<{ readonly handled: AnswerRef[]; readonly handledFailed: (AnswerRef & { readonly error: string })[] }> => {
  const handled: AnswerRef[] = [];
  const handledFailed: (AnswerRef & { readonly error: string })[] = [];
  const done = new Set(d.handledAnswers ?? []);
  for (const key of d.coveredAnswers ?? []) {
    if (done.has(key) || !isAnswerRef(key)) continue;
    const ref = refOf(key);
    try {
      await receipts.handled(ref.channel, ref.message, d.closeTasks ?? 1);
      patchOne(stateDir, d.id, (x) => ({ ...x, handledAnswers: [...new Set([...(x.handledAnswers ?? []), key])] }));
      handled.push(ref);
    } catch (e) {
      handledFailed.push({ ...ref, error: errLine(e) });
    }
  }
  return { handled, handledFailed };
};
