import type { OwnerDecision } from "./decision-store.ts";
import { scrubForThread } from "./freshness.ts";
import type { LaneCaptures } from "./lane-toodo.ts";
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
export const toodoWaitLine = (d: Pick<OwnerDecision, "id" | "question" | "options" | "form">, home: string): string => {
  const label = d.form && !d.options.length ? `인터뷰 ${d.id}` : `결정 ${d.id}`;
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
    named ? `[결정 ${d.id}] ${taskLabel(title ?? "")}` : `[결정 ${d.id}]`,
    d.task !== undefined && !named ? `Toodo #${d.task}` : undefined,
    d.lane ? `레인 ${d.lane}` : undefined,
  ].filter(Boolean).join(" · ");
  return scrubForThread([
    head,
    `질문: ${cut(d.question, CARD_QUESTION_MAX)}`,
    ...(d.doc ? [`출처: ${d.doc}`] : []),
    d.blocking
      ? `기다리는 동안 멈춘 것: ${d.waiting}`
      : `먼저 진행 중: 추천안(${d.recommend}번)으로 진행하고 있습니다(${d.waiting}). 다르게 정하시면 되돌립니다.`,
    `폼을 열어 제출하거나, ${where}에 번호나 문장으로 답해 주세요. 열린 질문이 여러 개면 \`${d.id}=번호\` 또는 \`${d.id}: 답변\`으로 적어 주세요.`,
  ].join("\n\n"), home);
};

/**
 * The one line that points the owner, where he asked the lead, at a blocking lead card posted in a task's thread, which
 * his chat list does not show: `[결정] #7 <title> 레인 대화에 답을 기다리는 결정이 있습니다: <question>`.
 */
export const toodoPointerText = (d: Pick<OwnerDecision, "task" | "question">, home: string, title?: string): string => {
  const named = title?.trim() ? ` ${taskLabel(title)}` : "";
  return scrubForThread(`[결정] #${d.task ?? "-"}${named} 레인 대화에 답을 기다리는 결정이 있습니다: ${cut(d.question.replace(/\s+/g, " ").trim(), 120)}`, home);
};

const formTitle = (d: OwnerDecision, title?: string): string =>
  Array.from(title?.replace(/\s+/g, " ").trim() || (d.task !== undefined ? `Toodo #${d.task}` : d.id)).slice(0, 190).join("");

/** The most details toodo-server takes on one form item (server/src/commands/chat-types.ts FORM_DETAIL_LIMIT). */
const FORM_DETAILS_MAX = 6;

/** What the owner reads on a form some of whose captures could not be attached. */
const CAPTURES_MISSED = { label: "캡처", text: "일부 캡처를 첨부하지 못했습니다. 필요하시면 레인에 캡처를 다시 요청해 주세요." };

/**
 * Post a decision form. Its message carries the `captures` of the lane's question; when
 * some could not be attached, the first form item with room for one more detail says so, on the card only.
 */
export const postToodoCard = (
  chat: Pick<ToodoChat, "reply">, place: ToodoPlace, d: OwnerDecision, home: string, title?: string,
  captures?: LaneCaptures,
): Promise<ToodoChatMessage> => {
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
  }, d.options.length ? undefined : `lane-form:${d.id}:${d.openedAt}`);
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
  /** The close text, recorded with the decision; a lane's dismissed question relays it to its lane (relaysToLane). */
  readonly text: string;
  /** The owner's line in the thread confirmation, in place of `text`. */
  readonly ownerText?: string;
  /**
   * The close posts no confirmation in the card's place: used when the owner answered directly and the lane received
   * it, or closed the form without answering, so the owner is not told about their own action.
   */
  readonly quiet?: boolean;
  readonly choice?: number;
  readonly cancel?: boolean;
  /**
   * The supervisor closed a nonblocking decision nobody will answer any more (closeStaleDecisions) on its `choice`, the
   * recommendation the work already went ahead on: the confirmation says so.
   */
  readonly proceeded?: boolean;
};

/** A lane's own question: its close is relayed to that lane (decision-relay.ts). */
export const relaysToLane = (d: Pick<OwnerDecision, "source" | "lane">): boolean => !!d.lane && d.source === "lane";

export const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 3)}...`);

export const decisionCloseText = (d: OwnerDecision, options: CloseOptions, home: string): string => {
  const picked = options.choice !== undefined ? ` ${options.choice}번(${cut(d.options[options.choice - 1] ?? "", 60)})` : "";
  const note = (options.ownerText ?? options.text).replace(/\s+/g, " ").trim();
  const outcome = options.cancel ? "취소" : options.proceeded ? `추천안으로 진행됨:${picked}` : `결정 반영:${picked}`;
  return scrubForThread(`${d.id} ${outcome}. ${note}${/[.!?。]$/.test(note) ? "" : "."}`, home);
};

