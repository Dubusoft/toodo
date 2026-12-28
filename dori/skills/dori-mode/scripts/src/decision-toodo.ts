import { directAnswer, type OwnerDecision, patchOne } from "./decision-store.ts";
import { scrubForThread } from "./freshness.ts";
import type { LaneCaptures } from "./lane-toodo.ts";
import { errLine } from "./line-text.ts";
import { TOODO_DEFAULT_ROOM_REF } from "./config.ts";
import {
  parseToodoRef, TOODO_DEFAULT_ROOM, TOODO_THREAD_REF, type ToodoChat, type ToodoChatMessage, type ToodoPlace,
} from "./messenger/toodo-chat.ts";

const LABEL_MAX = 80;

const taskLabel = (text: string): string => {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length <= LABEL_MAX ? chars.join("") : `${chars.slice(0, LABEL_MAX - 1).join("").trimEnd()}…`;
};

/**
 * Whether `d`'s card goes in its task's thread: a task's decision does, except a lead decision with no lane asked from a
 * Toodo thread, which stays in that thread with the task as its metadata.
 */
export const inTaskThread = (d: Pick<OwnerDecision, "task" | "source" | "lane" | "origin">): boolean =>
  d.task !== undefined && !(d.source === "lead" && !d.lane && d.origin !== undefined && TOODO_THREAD_REF.test(d.origin));

/**
 * Where the owner answers `d`: a card in its task's thread is answered in the Conversation tab of the task's lane; any other in this
 * chat.
 */
export const decisionAnswerPlace = (d: Pick<OwnerDecision, "task" | "source" | "lane" | "origin">): string =>
  inTaskThread(d) ? `#${d.task} 레인 대화` : "이 대화";

const tag = (d: Pick<OwnerDecision, "kind">): string => (d.kind === "request" ? "요청" : "결정");

/** The longest line toodo-server keeps for what a thread waits on (update_thread `question`). */
const WAIT_LINE_MAX = 500;

/**
 * The longest question a decision card's chat body quotes. The form carries the whole question (up to 8000 characters),
 * and the server refuses a message body over 8000, so the body keeps only a preview of it.
 */
const CARD_QUESTION_MAX = 1000;

/**
 * What `d`'s thread waits on, as toodo-server keeps it (update_thread `question`, one line of whitespace collapsed),
 * so the app's Needs attention names the question whatever is posted after the card: `[결정 d1] <question>`.
 */
export const toodoWaitLine = (d: Pick<OwnerDecision, "id" | "kind" | "question" | "options" | "form">, home: string): string => {
  const label = d.form && !d.options.length ? `인터뷰 ${d.id}` : `${tag(d)} ${d.id}`;
  const line = scrubForThread(`[${label}] ${d.question}`, home).replace(/\s+/g, " ").trim();
  return line.length <= WAIT_LINE_MAX ? line : `${line.slice(0, WAIT_LINE_MAX - 3)}...`;
};

/** The chat preview names the task and question. Options and recommendation details live in the form. */
const toodoCardText = (d: OwnerDecision, home: string, title?: string): string => {
  if (d.form && !d.options.length) return scrubForThread(
    `[인터뷰] ${formTitle(d, title)}${d.doc ? ` · ${d.doc}` : ""} · 결정 ${d.form.items.length}개\n폼을 열어 모든 항목에 답한 뒤 제출해 주세요.`, home,
  );
  const where = decisionAnswerPlace(d);
  const named = d.task !== undefined && title?.trim();
  const head = [
    named ? `[${tag(d)} ${d.id}] ${taskLabel(title ?? "")}` : `[${tag(d)} ${d.id}]`,
    d.task !== undefined && !named ? `Toodo #${d.task}` : undefined,
    d.lane ? `레인 ${d.lane}` : undefined,
  ].filter(Boolean).join(" · ");
  if (d.kind === "request") return scrubForThread([
    head,
    `필요한 것: ${d.question}`,
    `이유: ${d.reason}`,
    // The d.secret text serves secret requests opened before secret requests were removed.
    d.secret
      ? `보내는 곳: Toodo 설정 > Dori > 자세히 > 작업용 비밀 키에서 이름 \`${d.secret}\`으로 값을 추가해 주세요(같은 이름이 있으면 교체). 값은 여기에 붙여넣지 마시고, 넣은 뒤 ${where}에 "완료"라고만 답해 주세요.`
      : d.file
      ? `보내는 곳: 파일 \`${d.file}\`에 넣어 주세요. 넣은 뒤 ${where}에 "완료"라고만 답해 주세요.`
      : `보내는 곳: ${where}에 답으로 보내 주세요(인증코드처럼 한 번 쓰고 끝나는 값만). 비밀번호나 API 키 같은 오래 쓰는 비밀은 여기에 올리지 마시고 Toodo 설정 > Dori > 자세히 > 작업용 비밀 키에 넣어 주세요.`,
    d.blocking ? `기다리는 쪽: ${d.lane ? `레인 ${d.lane}, ` : ""}${d.waiting}` : `먼저 진행 중: ${d.lane ? `레인 ${d.lane}, ` : ""}${d.waiting}`,
  ].join("\n\n"), home);
  return scrubForThread([
    head,
    `질문: ${cut(d.question, CARD_QUESTION_MAX)}`,
    ...(d.doc ? [`출처: ${d.doc}`] : []),
    d.blocking
      ? `기다리는 동안 멈춘 것: ${d.waiting}`
      : d.followUp
      ? "답을 기다리는 중: 고르시기 전에는 후속 태스크를 만들지 않습니다."
      : `먼저 진행 중: 추천안(${d.recommend}번)으로 진행하고 있습니다(${d.waiting}). 다르게 정하시면 되돌립니다.`,
    `폼을 열어 제출하거나, ${where}에 번호나 문장으로 답해 주세요. 열린 질문이 여러 개면 \`${d.id}=번호\` 또는 \`${d.id}: 답변\`으로 적어 주세요.`,
  ].join("\n\n"), home);
};

/**
 * The one line that points the owner, where he asked the lead, at a blocking lead card posted in a task's thread, which
 * his chat list does not show: `[요청] #7 <title> 레인 대화에 답을 기다리는 요청이 있습니다: <question>`.
 */
export const toodoPointerText = (d: Pick<OwnerDecision, "kind" | "task" | "question">, home: string, title?: string): string => {
  const named = title?.trim() ? ` ${taskLabel(title)}` : "";
  return scrubForThread(`[${tag(d)}] #${d.task ?? "-"}${named} 레인 대화에 답을 기다리는 ${tag(d)}이 있습니다: ${cut(d.question.replace(/\s+/g, " ").trim(), 120)}`, home);
};

const formTitle = (d: OwnerDecision, title?: string): string =>
  Array.from(title?.replace(/\s+/g, " ").trim() || (d.task !== undefined ? `Toodo #${d.task}` : d.id)).slice(0, 190).join("");

/** The most details toodo-server takes on one form item (server/src/commands/chat-types.ts FORM_DETAIL_LIMIT). */
const FORM_DETAILS_MAX = 6;

/** What the owner reads on a form some of whose captures could not be attached. */
const CAPTURES_MISSED = { label: "캡처", text: "일부 캡처를 첨부하지 못했습니다. 필요하시면 레인에 캡처를 다시 요청해 주세요." };

/**
 * Post a decision form or a plain input request. A form's message carries the `captures` of the lane's question; when
 * some could not be attached, the first form item with room for one more detail says so, on the card only.
 */
export const postToodoCard = (
  chat: Pick<ToodoChat, "reply">, place: ToodoPlace, d: OwnerDecision, home: string, title?: string,
  captures?: LaneCaptures,
): Promise<ToodoChatMessage> => {
  if (d.kind === "request") return chat.reply(place, toodoCardText(d, home, title));
  if (!d.form) throw new Error(`Missing decision form for ${d.id}`);
  const noted = captures?.missed ? d.form.items.findIndex((i) => i.details.length < FORM_DETAILS_MAX) : -1;
  return chat.reply(place, toodoCardText(d, home, title), [], captures?.attachments, [], false, {
    title: scrubForThread(`[${d.options.length ? "결정" : "인터뷰"}] ${formTitle(d, title)}`, home),
    items: d.form.items.map((i, at) => ({ ...i, question: scrubForThread(i.question, home),
      options: i.options.map((o) => scrubForThread(o, home)),
      ...(i.optionDescriptions ? { optionDescriptions: i.optionDescriptions.map((d) => (d === null ? null : scrubForThread(d, home))) } : {}),
      details: [
        ...i.details.map((detail) => ({ ...detail, text: scrubForThread(detail.text, home) })), ...(at === noted ? [CAPTURES_MISSED] : []),
      ],
    })),
    // The server keeps effect keys forever, and a fresh state dir numbers decisions from d1 again.
  }, d.form.path || d.options.length ? undefined : `lane-form:${d.id}:${d.openedAt}`);
};

/** The `channel` a decision on the Toodo chat is recorded with (its thread is the place's chat ref). */
export const TOODO_DECISION_CHANNEL = TOODO_DEFAULT_ROOM_REF;

/**
 * Where a decision goes on the Toodo chat, so the owner meets it where the work is: its task's thread (opened with
 * `title` when it has none) unless inTaskThread keeps it out, else the Toodo thread it was asked from (its `origin`),
 * else the default room.
 */
export const toodoDecisionPlace = async (
  chat: Pick<ToodoChat, "taskThread" | "ensureOpen">, d: Pick<OwnerDecision, "task" | "source" | "lane" | "origin">, title = "",
): Promise<ToodoPlace> => {
  if (d.task !== undefined && inTaskThread(d)) return chat.taskThread(d.task, title);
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
  /**
   * The close posts no confirmation in the card's place: used when the owner answered directly and the lane received
   * it, or closed the form without answering, so the owner is not told about their own action.
   */
  readonly quiet?: boolean;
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
  // Real submission messages get receipts; legacy synthetic click ids fail isAnswerRef.
  const recorded = (d.answers ?? []).map(refKey).filter(isAnswerRef);
  const fromKey = from && isAnswerRef(from) ? [from] : [];
  const form = d.answers?.findLast((a) => a.form !== undefined || a.submitted);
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
