import type { ChatFormItem } from "../../../../../../src/lib/api.ts";
import { isRecord } from "../guards.ts";

export const INTERVIEW_FORM_MAX_ITEMS = 30;

export type QuestionForm = { readonly items: readonly ChatFormItem[] };

export type FormAnswer = { readonly item: string } & (
  | { readonly choice: number; readonly text?: never }
  | { readonly text: string; readonly choice?: never }
);

/**
 * The longest question, option or option description a form item carries: toodo-server's chat form limits
 * (server/src/commands/chat-types.ts), which equal its 8000-character message limit.
 */
export const FORM_TEXT_MAX = 8000;

const bounded = (value: unknown, max: number): value is string =>
  typeof value === "string" && !!value.trim() && Array.from(value).length <= max;
const itemId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,16}$/.test(value);
/**
 * A form item: 1-9 options, or none for an item the owner answers only in his own words (free text allowed and no
 * recommended option), such as a lane question tool question without options. Only such an item may be `oneTime`.
 */
const isItem = (value: unknown): value is ChatFormItem =>
  isRecord(value) && itemId(value.id) && bounded(value.question, FORM_TEXT_MAX) && typeof value.allowText === "boolean"
  && Array.isArray(value.options) && value.options.length <= 9
  && (value.options.length >= 1 || (value.allowText && value.recommend === null))
  && (value.oneTime === undefined || (typeof value.oneTime === "boolean" && !(value.oneTime && value.options.length)))
  && value.options.every((o) => bounded(o, FORM_TEXT_MAX))
  && (value.optionDescriptions === undefined || (Array.isArray(value.optionDescriptions)
    && value.optionDescriptions.length === value.options.length
    && value.optionDescriptions.every((d) => d === null || bounded(d, FORM_TEXT_MAX))))
  && (value.recommend === null || (typeof value.recommend === "number" && Number.isInteger(value.recommend)
    && value.recommend >= 1 && value.recommend <= value.options.length))
  && Array.isArray(value.details) && value.details.length <= 6
  && value.details.every((d) => isRecord(d) && bounded(d.label, 40) && bounded(d.text, 1000));

export const parseFormItems = (value: unknown): ChatFormItem[] | undefined =>
  Array.isArray(value) && value.length >= 1 && value.length <= INTERVIEW_FORM_MAX_ITEMS && value.every(isItem)
  && new Set(value.map((i) => i.id)).size === value.length ? value : undefined;

/** Normalizes both MCP's nullable answer fields and the compact CLI token. */
export const parseFormAnswers = (value: unknown): FormAnswer[] | undefined => {
  if (!Array.isArray(value) || value.length > INTERVIEW_FORM_MAX_ITEMS) return undefined;
  const answers: FormAnswer[] = [];
  const seen = new Set<string>();
  for (const v of value) {
    if (!isRecord(v) || !itemId(v.item) || seen.has(v.item)) return undefined;
    const { item, choice, text } = v;
    if (text == null && typeof choice === "number" && Number.isInteger(choice) && choice >= 1 && choice <= 9) {
      answers.push({ item, choice });
    } else if (choice == null && typeof text === "string" && bounded(text.trim(), 1000)) {
      answers.push({ item, text: text.trim() });
    } else return undefined;
    seen.add(item);
  }
  return answers;
};

export const formAnswerFits = (answer: FormAnswer, item: Pick<ChatFormItem, "options" | "allowText">): boolean =>
  answer.choice === undefined ? item.allowText : answer.choice <= item.options.length;

export const encodeFormValue = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

export const decodeFormValue = (token: string): unknown => {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return undefined;
  try { return JSON.parse(Buffer.from(token, "base64url").toString("utf8")); }
  catch (e) { if (e instanceof SyntaxError) return undefined; throw e; }
};

/** An answer on one line. Preserve other whitespace in it. */
export const formTextLine = (text: string): string => text.replace(/\r\n|[\r\n\u2028\u2029]/g, " ");

/** The line of the note the owner added to a whole form submission, flattened to one line like a text answer. */
export const formNoteLine = (note: string): string => `덧붙인 말: ${JSON.stringify(formTextLine(note))}`;

/** Whether `form` asks for a one-time value, which is kept only until its question closes. */
export const asksOneTime = (form: QuestionForm | undefined): boolean => form?.items.some((item) => item.oneTime) ?? false;

/** `answers` to `form` with every one-time value emptied. */
export const withoutOneTime = (form: QuestionForm, answers: readonly FormAnswer[]): FormAnswer[] =>
  answers.map((a) => (a.text !== undefined && form.items.some((i) => i.id === a.item && i.oneTime) ? { item: a.item, text: "" } : a));

/**
 * One line per answered item. The lane reads a one-time value exactly as the owner wrote it; `kept` lines, which stay
 * in an event or a task note, leave it out.
 */
export const formAnswerLines = (form: QuestionForm, answers: readonly FormAnswer[], kept = false): string =>
  form.items.flatMap((item) => {
    const answer = answers.find((a) => a.item === item.id);
    if (!answer) return [];
    const label = answer.choice === undefined
      ? item.oneTime ? kept ? "한 번 쓰는 값(기록하지 않음)" : `한 번 쓰는 값: ${answer.text}`
        : `직접 입력 ${JSON.stringify(formTextLine(answer.text))}`
      : `${answer.choice}번 ${item.options[answer.choice - 1]}`;
    return [`- ${item.id} ${item.question}: ${label}`];
  }).join("\n");
