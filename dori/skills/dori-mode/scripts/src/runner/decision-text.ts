import type { ChatFormItem } from "../../../../../../src/lib/api.ts";
import { oneLine } from "../line-text.ts";
import { decodeFormValue, encodeFormValue, FORM_TEXT_MAX, INTERVIEW_FORM_MAX_ITEMS, parseFormItems } from "./interview-form.ts";

/**
 * The fixed text form of a lane question that asks the owner to choose (owner decision channel). The runner writes
 * the choices of a question tool call into the report's `text` in this form, so the runner protocol (`lane.report`) is
 * unchanged and an older hub or runner carries it like any question. The supervisor reads it back with
 * parseDecisionText; a question whose text is not in this form (an older runner's free-text question) is routed as before.
 *
 * ```
 * DECISION v1
 * Q: <question>
 * 1) <option>
 * 2) <option>
 * NOTE 2: <description of option 2>
 * REC 1: <reason>
 * WAIT: <what is paused, or what goes ahead on the recommendation>
 * MODE: blocking|nonblocking
 * ```
 *
 * A question that names the document and item it decides (`--doc`, such as `plan.md §9 D3`) is sent as `DECISION v2`: the
 * same lines with `DOC: <doc>` after `Q:`. A question without one stays DECISION v1, so an older supervisor still reads it.
 *
 * An option the lane described (omo's `ask_user_question` option `description`) gets one `NOTE <n>: <description>`
 * line after the option lines, in increasing `n`; an option without one gets none, and a question whose options have
 * no description has no NOTE line, so its text is the same as an older runner's.
 */

const DECISION_TEXT_HEAD = "DECISION v1";
const DECISION_DOC_TEXT_HEAD = "DECISION v2";
export const DECISION_OPTIONS_MIN = 2;
export const DECISION_OPTIONS_MAX = 9;
/**
 * The longest question, option and option description of a decision. They match the Toodo server's form limits
 * (server/src/commands/chat-types.ts), so a lane's question shows in the form exactly as long as it was written.
 */
export const DECISION_QUESTION_MAX = FORM_TEXT_MAX;
export const DECISION_OPTION_MAX = FORM_TEXT_MAX;
export const DECISION_OPTION_DESCRIPTION_MAX = FORM_TEXT_MAX;
export const DECISION_REASON_MAX = 300;
const DECISION_WAITING_MAX = 300;
const DECISION_DOC_MAX = 200;
/**
 * The `DOC:` a question carries when the runner read it from the lane's omo question tool (`ask_user_question`) over
 * the omo socket rather than from a lane's `dori report`. The owner's card shows it as the question's source, and the
 * answer to such a decision is sent while the lane still shows that question: omo settles an open question with the
 * text steered into the session, which is how the answer reaches the waiting tool call.
 */
export const LANE_QUESTION_TOOL_DOC = "lane question tool";

export type DecisionChoices = {
  readonly question: string;
  readonly options: readonly string[];
  /**
   * The description shown under each option, entry i for option i or null for an option without one; absent when no
   * option has one.
   */
  readonly optionDescriptions?: readonly (string | null)[];
  /** 1-based index into `options`. */
  readonly recommend: number;
  readonly reason: string;
  readonly waiting: string;
  /** false: the asker goes ahead on the recommendation while it waits. */
  readonly blocking: boolean;
  /** The document and item the question decides, such as `plan.md §9 D3`; absent when it names none. */
  readonly doc?: string;
};

/**
 * Why `choices` cannot become a decision (one line), or undefined when it can: 2-9 options, a recommendation in range, and
 * a question, reason and waiting text, each within its length, and a non-empty `--doc` within its length when given. Texts
 * are read as one line (whitespace collapsed).
 */
export const decisionChoicesProblem = (choices: {
  readonly question?: string; readonly options?: readonly string[]; readonly optionDescriptions?: readonly (string | null)[];
  readonly recommend?: number | string; readonly reason?: string; readonly waiting?: string; readonly doc?: string;
}): string | undefined => {
  const options = (choices.options ?? []).map((text) => oneLine(text));
  if (options.length < DECISION_OPTIONS_MIN || options.length > DECISION_OPTIONS_MAX) return `needs ${DECISION_OPTIONS_MIN}-${DECISION_OPTIONS_MAX} --option values, got ${options.length}`;
  const empty = options.findIndex((o) => !o);
  if (empty >= 0) return `option ${empty + 1} is empty`;
  const long = options.findIndex((o) => o.length > DECISION_OPTION_MAX);
  if (long >= 0) return `option ${long + 1} is longer than ${DECISION_OPTION_MAX} characters`;
  const described = choices.optionDescriptions;
  if (described !== undefined) {
    if (described.length !== options.length) return `needs one option description per option (null for an option without one), got ${described.length} for ${options.length} options`;
    const bad = described.findIndex((d) => d !== null && (!oneLine(d) || oneLine(d).length > DECISION_OPTION_DESCRIPTION_MAX));
    if (bad >= 0) return `option ${bad + 1}'s description must be 1-${DECISION_OPTION_DESCRIPTION_MAX} characters, or null for none`;
  }
  const recommend = typeof choices.recommend === "string" ? (/^\d+$/.test(choices.recommend.trim()) ? Number(choices.recommend.trim()) : NaN) : choices.recommend;
  if (recommend === undefined) return "needs --recommend N";
  if (!Number.isInteger(recommend) || recommend < 1 || recommend > options.length) return `--recommend must be 1-${options.length}`;
  const text = (name: string, value: string | undefined, max: number): string | undefined => {
    const v = oneLine(value ?? "");
    if (!v) return `needs ${name}`;
    return v.length > max ? `${name} is longer than ${max} characters` : undefined;
  };
  return text("a question", choices.question, DECISION_QUESTION_MAX) ?? text("--reason", choices.reason, DECISION_REASON_MAX)
    ?? text("--waiting", choices.waiting, DECISION_WAITING_MAX)
    ?? (choices.doc === undefined ? undefined : text("--doc (the document and item, such as plan.md §9 D3)", choices.doc, DECISION_DOC_MAX));
};

/** `choices` (already checked with decisionChoicesProblem) in the fixed text form: DECISION v2 with a doc, else v1. */
export const serializeDecisionText = (choices: DecisionChoices): string => [
  choices.doc === undefined ? DECISION_TEXT_HEAD : DECISION_DOC_TEXT_HEAD,
  `Q: ${oneLine(choices.question)}`,
  ...(choices.doc === undefined ? [] : [`DOC: ${oneLine(choices.doc)}`]),
  ...choices.options.map((option, i) => `${i + 1}) ${oneLine(option)}`),
  ...(choices.optionDescriptions ?? []).flatMap((d, i) => (d === null ? [] : [`NOTE ${i + 1}: ${oneLine(d)}`])),
  `REC ${choices.recommend}: ${oneLine(choices.reason)}`,
  `WAIT: ${oneLine(choices.waiting)}`,
  `MODE: ${choices.blocking ? "blocking" : "nonblocking"}`,
].join("\n");

/**
 * The choices in `text` when it is in the fixed text form and passes decisionChoicesProblem, else undefined (a free-text
 * question). Leading and trailing blank lines are ignored; any other line out of place makes it free text.
 */
export const parseDecisionText = (text: string): DecisionChoices | undefined => {
  const lines = text.trim().split("\n").map((line) => line.trimEnd());
  const head = lines[0]?.trim();
  if (head !== DECISION_TEXT_HEAD && head !== DECISION_DOC_TEXT_HEAD) return undefined;
  const question = /^Q: (.+)$/.exec(lines[1] ?? "")?.[1];
  const doc = head === DECISION_DOC_TEXT_HEAD ? /^DOC: (.+)$/.exec(lines[2] ?? "")?.[1] : undefined;
  if (head === DECISION_DOC_TEXT_HEAD && !doc) return undefined;
  let i = doc === undefined ? 2 : 3;
  const options: string[] = [];
  for (; i < lines.length; i++) {
    const m = /^(\d+)\) (.+)$/.exec(lines[i] ?? "");
    if (!m || Number(m[1]) !== options.length + 1) break;
    options.push(m[2] as string);
  }
  const descriptions: (string | null)[] = options.map(() => null);
  let described = false;
  for (let last = 0; i < lines.length; i++) {
    const m = /^NOTE (\d+): (.+)$/.exec(lines[i] ?? "");
    if (!m) break;
    const n = Number(m[1]);
    if (n <= last || n > options.length) return undefined;
    descriptions[n - 1] = m[2] as string;
    described = true;
    last = n;
  }
  const rec = /^REC (\d+): (.+)$/.exec(lines[i] ?? "");
  const wait = /^WAIT: (.+)$/.exec(lines[i + 1] ?? "")?.[1];
  const mode = /^MODE: (blocking|nonblocking)$/.exec(lines[i + 2] ?? "")?.[1];
  if (!question || !rec || !wait || !mode || lines.length !== i + 3) return undefined;
  const choices: DecisionChoices = { question, options, ...(described ? { optionDescriptions: descriptions } : {}), recommend: Number(rec[1]), reason: rec[2] as string, waiting: wait, blocking: mode === "blocking",
    ...(doc !== undefined ? { doc } : {}) };
  return decisionChoicesProblem(choices) === undefined ? choices : undefined;
};

/** The reason and waiting text every question of the lane's question tool carries, since the DECISION text form needs both. */
const TOOL_QUESTION_REASON = "Asked in the lane's question tool; the lane gave no recommendation.";
const TOOL_QUESTION_WAITING = "The lane's question tool waits for this answer.";

/**
 * The form item that asks `choices` under `id`, its reason, waiting text, source and background as details in the
 * owner's card. The fixed texts of a question tool's question are left out: they tell the owner nothing, and push its
 * captures and options apart. `recommend` is the option the form marks as recommended, or null to mark none.
 */
export const questionFormItem = (
  { question, options, optionDescriptions, reason, waiting, doc }: Omit<DecisionChoices, "recommend" | "blocking">, id: string,
  recommend: number | null,
): ChatFormItem => ({
  id, question, options: [...options],
  ...(optionDescriptions?.some((d) => d !== null) ? { optionDescriptions: [...optionDescriptions] } : {}),
  recommend, allowText: true,
  details: [
    ...(reason === TOOL_QUESTION_REASON ? [] : [{ label: "근거", text: reason }]),
    ...(waiting === TOOL_QUESTION_WAITING ? [] : [{ label: "대기", text: waiting }]),
    ...(doc && doc !== LANE_QUESTION_TOOL_DOC ? [{ label: "출처", text: doc }] : []),
  ],
});

/** One question of an omo `ask_user_question` call, as the runner's omo watch reads it (omo-watch.ts OmoQuestion). */
type ToolQuestion = {
  readonly question: string; readonly options: readonly string[]; readonly truncated: boolean;
  /** Entry i describes option i, or null; absent when no option has a description. */
  readonly optionDescriptions?: readonly (string | null)[];
  /** The lane asked for a one-time value (ONE_TIME_HEADER). */
  readonly oneTime?: true;
};

/**
 * The question tool header, exactly, that marks a question without options as asking for a one-time value such as a
 * login code: the form item is `oneTime`, so the answer reaches the lane and is kept nowhere else.
 */
export const ONE_TIME_HEADER = "one-time";

/**
 * The decision a question from a lane's question tool becomes: blocking, its source doc the lane's tool doc, and a
 * reason that says the lane gave no recommendation. `recommend` is 1 only because the DECISION text form needs one in
 * range; the owner's form marks no option for a tool question (owner-decisions.ts questionItem).
 */
export const toolQuestionChoices = ({ question, options, truncated, optionDescriptions }: ToolQuestion): DecisionChoices => ({
  question, options, ...(optionDescriptions ? { optionDescriptions } : {}), recommend: 1, blocking: true, doc: LANE_QUESTION_TOOL_DOC,
  reason: TOOL_QUESTION_REASON + (truncated ? ` Only the first ${options.length} options are shown.` : ""),
  waiting: TOOL_QUESTION_WAITING,
});

/** The number a question starts with, after any brackets, quotes or markdown, as `Q<n>`; undefined when it has none. */
const originalQuestionId = (question: string): string | undefined => {
  const digits = /^[\s[(<{*_`"'#>-]*Q(\d{1,2})(?!\d)/i.exec(question)?.[1];
  return digits === undefined ? undefined : `Q${Number(digits)}`;
};

/** The item id of each question: its own number when all have distinct ones, else its place in the call. */
const questionIds = (questions: readonly ToolQuestion[]): string[] => {
  const own = questions.map((q) => originalQuestionId(q.question));
  return own.every((id) => id !== undefined) && new Set(own).size === own.length
    ? (own as string[])
    : questions.map((_, i) => `Q${i + 1}`);
};

/**
 * The form items of one question tool call, in the order asked, each with the question's options as asked (fewer than
 * DECISION_OPTIONS_MIN, or none, for a question the lane leaves to the owner's own words), no recommended option and
 * free text allowed. An item is named by the number its question starts with (`Q3`, from "Q3. ...", "[Q3] ..." or
 * "**Q3** ...") when every question of the call has one and they are distinct, so a call that continues an earlier one
 * keeps the lane's numbering; otherwise by its place in the call, `Q1`..`Qn`, so the ids stay unique. Undefined when
 * the call is no such form: a single question with DECISION_OPTIONS_MIN or more options (sent as DECISION v2), more
 * than INTERVIEW_FORM_MAX_ITEMS questions, or a question with options cut at DECISION_OPTIONS_MAX.
 */
export const toolQuestionItems = (questions: readonly ToolQuestion[]): ChatFormItem[] | undefined => {
  const ids = questionIds(questions);
  return questions.length >= 1 && questions.length <= INTERVIEW_FORM_MAX_ITEMS
    && !(questions.length === 1 && (questions[0]?.options.length ?? 0) >= DECISION_OPTIONS_MIN)
    && questions.every((q) => !q.truncated && q.options.length <= DECISION_OPTIONS_MAX)
    ? questions.map((q, i) => ({ ...questionFormItem(toolQuestionChoices(q), ids[i]!, null), ...(q.oneTime ? { oneTime: true } : {}) }))
    : undefined;
};

/**
 * The fixed text form of one lane question tool call with several questions, carried over a single `question` report
 * so the call stays one owner decision with one form item per question, as asked. `DOC` is the lane's tool doc
 * (LANE_QUESTION_TOOL_DOC) and `ITEMS` the form items (toolQuestionItems) as encodeFormValue writes them. A call
 * with one question that has options to choose from is sent as DECISION v2 instead, so an older supervisor still reads
 * it; a call with one text-only question is one QUESTIONS v1 item, which only a supervisor that accepts text-only items
 * reads.
 *
 * ```
 * QUESTIONS v1
 * DOC: <doc>
 * ITEMS: <encoded form items>
 * MODE: blocking
 * ```
 */
const QUESTIONS_TEXT_HEAD = "QUESTIONS v1";

export type ToolQuestions = { readonly doc: string; readonly items: readonly ChatFormItem[] };

export const serializeQuestionsText = ({ doc, items }: ToolQuestions): string =>
  [QUESTIONS_TEXT_HEAD, `DOC: ${oneLine(doc)}`, `ITEMS: ${encodeFormValue(items)}`, "MODE: blocking"].join("\n");

/**
 * The questions in `text` when it is in the QUESTIONS v1 form with a doc within DECISION_DOC_MAX and 1 or more valid
 * items, each with DECISION_OPTIONS_MIN to DECISION_OPTIONS_MAX options or a text-only item (fewer options, free text
 * allowed and no recommended option), else undefined.
 */
export const parseQuestionsText = (text: string): ToolQuestions | undefined => {
  const match = /^QUESTIONS v1\r?\nDOC: ([^\r\n]+)\r?\nITEMS: ([\w-]+)\r?\nMODE: blocking$/.exec(text.trim());
  if (!match) return undefined;
  const [, doc = "", token = ""] = match;
  if (!doc.trim() || doc.length > DECISION_DOC_MAX) return undefined;
  const items = parseFormItems(decodeFormValue(token));
  if (!items || items.some((i) => i.options.length < DECISION_OPTIONS_MIN && (!i.allowText || i.recommend !== null))) {
    return undefined;
  }
  return { doc, items };
};

