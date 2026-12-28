import { basename } from "node:path";
import type { ChatFormItem } from "../../../../../../src/lib/api.ts";
import { oneLine } from "../line-text.ts";
import { decodeFormValue, encodeFormValue, FORM_TEXT_MAX, INTERVIEW_FORM_MAX_ITEMS, parseFormItems, type InterviewForm } from "./interview-form.ts";

/**
 * The fixed text form of a lane question that asks the owner to choose (owner decision channel). The lane CLI checks
 * the choices and writes them into the report's `text` in this form, so the runner protocol (`lane.report`) is unchanged
 * and an older hub or runner carries it like any question. The supervisor reads it back with parseDecisionText; a
 * question whose text is not in this form (an older runner's free-text question) is routed as before.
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
 * Older runners may send one item of a decision interview, adding after `DOC:` `STEP: <k>/<N>` (with ` REST <R>` when
 * its last option R closes every remaining item on its recommendation) and, when the document gives background, an
 * impact or a dependency on an earlier answer, `CONTEXT: <text>`.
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
/** A request has no form: its "what is needed" is shown in the card's chat body, so it stays short. */
export const REQUEST_NEED_MAX = 300;
export const DECISION_REASON_MAX = 300;
const DECISION_WAITING_MAX = 300;
const DECISION_DOC_MAX = 200;
const DECISION_CONTEXT_MAX = 500;
const INTERVIEW_TEXT_HEAD = "INTERVIEW v1";
/**
 * The `DOC:` a question carries when the runner read it from the lane's omo question tool (`ask_user_question`) over
 * the omo socket rather than from a lane's `dori report`. The owner's card shows it as the question's source, and the
 * answer to such a decision is sent while the lane still shows that question: omo settles an open question with the
 * text steered into the session, which is how the answer reaches the waiting tool call.
 */
export const LANE_QUESTION_TOOL_DOC = "lane question tool";

export type InterviewChoices = DecisionChoices & { readonly form: InterviewForm };

/** Where a question stands in a decision interview: item `step` of `total`, `rest` the option that takes the recommendation for it and every remaining item. */
type InterviewStep = {
  readonly step: number;
  readonly total: number;
  readonly rest?: number;
  /** The document's background, impact and the earlier answer it builds on, as one line. */
  readonly context?: string;
};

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
  /** Set on one item of a decision interview, which always names its `doc`. */
  readonly interview?: InterviewStep;
};

const interviewProblem = (interview: InterviewStep, options: number, recommend: number | undefined, doc: string | undefined): string | undefined => {
  const { step, total, rest, context } = interview;
  if (doc === undefined) return "an interview item needs its --doc";
  if (!Number.isInteger(total) || total < 2 || total > 99) return "an interview has 2-99 items";
  if (!Number.isInteger(step) || step < 1 || step > total) return `an interview step must be 1-${total}`;
  if (rest !== undefined && (rest !== options || rest === recommend)) return "an interview's rest option is its last option and not the recommendation";
  if (context !== undefined && (!oneLine(context) || oneLine(context).length > DECISION_CONTEXT_MAX)) return `an interview context is 1-${DECISION_CONTEXT_MAX} characters`;
  return undefined;
};


/**
 * Why `choices` cannot become a decision (one line), or undefined when it can: 2-9 options, a recommendation in range, and
 * a question, reason and waiting text, each within its length, and a non-empty `--doc` within its length when given. Texts
 * are read as one line (whitespace collapsed).
 */
export const decisionChoicesProblem = (choices: {
  readonly question?: string; readonly options?: readonly string[]; readonly optionDescriptions?: readonly (string | null)[];
  readonly recommend?: number | string; readonly reason?: string; readonly waiting?: string; readonly doc?: string; readonly interview?: InterviewStep;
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
    ?? (choices.doc === undefined ? undefined : text("--doc (the document and item, such as plan.md §9 D3)", choices.doc, DECISION_DOC_MAX))
    ?? (choices.interview === undefined ? undefined : interviewProblem(choices.interview, options.length, recommend, choices.doc));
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
  const step = doc === undefined ? null : /^STEP: (\d{1,2})\/(\d{1,2})(?: REST (\d))?$/.exec(lines[i] ?? "");
  if (step) i++;
  const context = step ? /^CONTEXT: (.+)$/.exec(lines[i] ?? "")?.[1] : undefined;
  if (context !== undefined) i++;
  const interview: InterviewStep | undefined = step
    ? { step: Number(step[1]), total: Number(step[2]), ...(step[3] ? { rest: Number(step[3]) } : {}), ...(context !== undefined ? { context } : {}) }
    : undefined;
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
    ...(doc !== undefined ? { doc } : {}), ...(interview ? { interview } : {}) };
  return decisionChoicesProblem(choices) === undefined ? choices : undefined;
};

/** A whole interview travels as one question report without changing the runner's report protocol. */
export const serializeInterviewText = (choices: InterviewChoices): string => [
  INTERVIEW_TEXT_HEAD, `Q: ${choices.question}`, `DOC: ${JSON.stringify(choices.form.path)}`,
  `ITEMS: ${encodeFormValue(choices.form.items)}`, `WAIT: ${choices.waiting}`, "MODE: blocking",
].join("\n");

export const parseInterviewText = (text: string): InterviewChoices | undefined => {
  const match = /^INTERVIEW v1\r?\nQ: ([^\r\n]+)\r?\nDOC: ("[^\r\n]*")\r?\nITEMS: ([\w-]+)\r?\nWAIT: ([^\r\n]+)\r?\nMODE: blocking$/
    .exec(text.trim());
  if (!match) return undefined;
  const [, question = "", doc = "", token = "", waiting = ""] = match;
  if (!question.trim() || question.length > DECISION_QUESTION_MAX || !waiting.trim() || waiting.length > DECISION_WAITING_MAX) return undefined;
  let path: unknown;
  try { path = JSON.parse(doc); }
  catch (e) { if (e instanceof SyntaxError) return undefined; throw e; }
  if (typeof path !== "string" || !path.trim() || /[\r\n\0]/.test(path)) return undefined;
  const items = parseFormItems(decodeFormValue(token));
  // A document interview item decides between its options: a text-only item belongs to a lane question tool form only.
  if (!items || items.some((i) => !i.allowText || !i.options.length)) return undefined;
  return interviewChoices({ path, items }, { question, waiting });
};

export const interviewChoices = (
  form: InterviewForm, context: Pick<DecisionChoices, "question" | "waiting">,
): InterviewChoices => ({ ...context, form, doc: basename(form.path), options: [], recommend: 0, reason: "", blocking: true });

/** The reason and waiting text every question of the lane's question tool carries, since the DECISION text form needs both. */
const TOOL_QUESTION_REASON = "Asked in the lane's question tool; the lane gave no recommendation.";
const TOOL_QUESTION_WAITING = "The lane's question tool waits for this answer.";

/**
 * The form item that asks `choices` under `id`, its reason, waiting text, source and background as details in the
 * owner's card. The fixed texts of a question tool's question are left out: they tell the owner nothing, and push its
 * captures and options apart. `recommend` is the option the form marks as recommended, or null to mark none.
 */
export const questionFormItem = (
  { question, options, optionDescriptions, reason, waiting, doc, interview }: Omit<DecisionChoices, "recommend" | "blocking">, id: string,
  recommend: number | null,
): ChatFormItem => ({
  id, question, options: [...options],
  ...(optionDescriptions?.some((d) => d !== null) ? { optionDescriptions: [...optionDescriptions] } : {}),
  recommend, allowText: true,
  details: [
    ...(reason === TOOL_QUESTION_REASON ? [] : [{ label: "근거", text: reason }]),
    ...(waiting === TOOL_QUESTION_WAITING ? [] : [{ label: "대기", text: waiting }]),
    ...(doc && doc !== LANE_QUESTION_TOOL_DOC ? [{ label: "출처", text: doc }] : []),
    ...(interview?.context ? [{ label: "배경", text: interview.context }] : []),
  ],
});

/** One question of an omo `ask_user_question` call, as the runner's omo watch reads it (omo-watch.ts OmoQuestion). */
type ToolQuestion = {
  readonly question: string; readonly options: readonly string[]; readonly truncated: boolean;
  /** Entry i describes option i, or null; absent when no option has a description. */
  readonly optionDescriptions?: readonly (string | null)[];
};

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
    ? questions.map((q, i) => questionFormItem(toolQuestionChoices(q), ids[i]!, null))
    : undefined;
};

/**
 * The fixed text form of one lane question tool call with several questions, carried over a single `question` report
 * so the call stays one owner decision with one form item per question, as asked. `DOC` is the lane's tool doc
 * (LANE_QUESTION_TOOL_DOC) and `ITEMS` the form items (toolQuestionItems) in the encoding INTERVIEW v1 uses. A call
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

/**
 * The fixed text form of a lane request for owner input (a one-time code, a file or value only the owner can give), carried
 * over a `question` report like DECISION v1. `SEND: thread` asks for a reply in the request thread; `SEND: file <path>`
 * asks the owner to put a non-secret file there and only say so in the thread. No request asks for a secret: an older
 * runner's `SEND: secret <NAME>` row does not parse (see retiredSecretRequestName).
 *
 * ```
 * REQUEST v1
 * NEED: <what is needed>
 * WHY: <why>
 * SEND: thread|file <path>
 * WAIT: <what is paused, or what goes ahead meanwhile>
 * MODE: blocking|nonblocking
 * ```
 */
const REQUEST_TEXT_HEAD = "REQUEST v1";
const REQUEST_FILE_MAX = 300;

type InputRequest = {
  readonly need: string;
  readonly reason: string;
  /** Where the owner puts the value instead of replying in the thread; undefined: reply in the thread. */
  readonly file?: string;
  readonly waiting: string;
  readonly blocking: boolean;
};

/**
 * Long-lived secrets: never requested from the owner, in chat, in a file or by name. A request naming one is refused;
 * short one-time codes (2FA, login or device codes) may come back in the thread.
 */
const LONG_LIVED_SECRET = /pass(?:word|phrase|wd)|api[\s_-]?key|secret|token|private[\s_-]?key|credential|비밀번호|패스워드|암호|토큰|시크릿|API\s?키|개인\s?키/i;

/** A file path the owner can write to: absolute (`/...`, `C:\...`) or under the home directory (`~/...`). */
const isOwnerPath = (path: string): boolean => /^(?:\/|~\/|[A-Za-z]:[\\/])\S/.test(path);

/**
 * Why a request naming a long-lived secret is refused: secrets are only the ones the owner stored himself (Toodo
 * Settings > Dori > Details > Work secret keys, or `dori secret add`), used through `dori secret exec`.
 */
const SECRET_NOT_REQUESTED = "a long-lived secret (password, API key, token) is never requested from the owner: use the stored ones (listed by dori secret names) through dori secret exec -- <command>; when the one you need is not stored, report blocked to the lead naming it";

/**
 * Why `request` cannot be sent (one line), or undefined when it can: a need, reason and waiting text within their lengths,
 * an absolute or `~/` file path when given, and no long-lived secret named in the need or reason.
 */
export const inputRequestProblem = (request: {
  readonly need?: string; readonly reason?: string; readonly file?: string; readonly waiting?: string;
}): string | undefined => {
  const text = (name: string, value: string | undefined, max: number): string | undefined => {
    const v = oneLine(value ?? "");
    if (!v) return `needs ${name}`;
    return v.length > max ? `${name} is longer than ${max} characters` : undefined;
  };
  const problem = text("what is needed (--text)", request.need, REQUEST_NEED_MAX) ?? text("--reason", request.reason, DECISION_REASON_MAX)
    ?? text("--waiting", request.waiting, DECISION_WAITING_MAX);
  if (problem) return problem;
  const file = request.file === undefined ? undefined : oneLine(request.file);
  if (file !== undefined) {
    if (!isOwnerPath(file)) return `--file must be an absolute or ~/ path, got "${file}"`;
    if (file.length > REQUEST_FILE_MAX) return `--file is longer than ${REQUEST_FILE_MAX} characters`;
  }
  return LONG_LIVED_SECRET.test(`${request.need} ${request.reason}`) ? SECRET_NOT_REQUESTED : undefined;
};

/** What an owner card may be about: a one-time code, money, product direction, or an operation that is hard to undo. */
export const OWNER_DECISION_KINDS = ["2fa", "cost", "product", "irreversible"] as const;

const KIND_LIST = OWNER_DECISION_KINDS.join("|");
const KIND_NEEDED = `--kind ${KIND_LIST}: an owner card is only for a one-time code, money, product direction or a hard-to-undo operation; settle any other choice yourself and open no card`;

/** Agent work an owner card must not ask for, each with the wording that gives it away. A 2FA request may name the login it is for. */
const AGENT_WORK_ASKS: readonly { readonly work: string; readonly pattern: RegExp; readonly exceptKind?: string }[] = [
  { work: "retry", pattern: /\b(?:retry|re-?run|try\s+again)\b|재시도|다시\s*시도|다시\s*실행|다시\s*돌려/i },
  { work: "run QA", pattern: /\bQA\b|\btest\s+(?:it|this)\b|검수|테스트해/i },
  { work: "log in", pattern: /\b(?:log\s?in|sign\s?in)\b|로그인/i, exceptKind: "2fa" },
  // Only an instruction to the owner (an imperative, or a Korean request ending), so a product question about
  // permissions or settings ("Should we change the permission model?") still passes.
  {
    work: "change an account or console setting",
    pattern: new RegExp([
      String.raw`(?:^|\bplease\s+|\b(?:could|can|would)\s+you\s+)(?:raise|grant|change|update|approve|increase|edit|toggle)\b[^.?]{0,80}\b(?:permissions?|installations?|settings?)\b`,
      String.raw`(?:권한|설치|설정)[^.?]{0,40}(?:올리|올려|변경|승인|부여|바꿔|바꾸|켜|꺼)[^.?]{0,10}(?:주세요|주십시오|주시|줘|바랍니다)`,
    ].join("|"), "i"),
  },
];

/**
 * Wording that asks the owner to approve what the lane made or will do, and wording of an approval that is instead a step
 * only the owner can take on a device or account. An approval is a choice the owner answers in the question tool's form,
 * where the lane's captures are attached and a note comes back; a request card only takes a code or a file.
 */
const APPROVAL_ASK = new RegExp([
  String.raw`(?:^|[.!?:]\s+|\bplease\s+|\b(?:could|can|would)\s+you\s+)approve\b`,
  String.raw`\bapprove\s+or\s+(?:reject|deny|decline)\b|\byour\s+approval\b`,
  String.raw`승인(?:을|를)?\s*(?:해\s*(?:주|줘)|부탁|요청|바랍니다|여부|(?:또는|이나|\/)\s*(?:거절|반려))`,
].join("|"), "i");
const DEVICE_STEP = /\b(?:log[\s-]?in|sign[\s-]?in|device|2FA|MFA|passkey|authenticator|verification)\b|로그인|기기|인증|2단계/i;

/** Whether request text asks for an approval rather than for a code, a file or a step on the owner's device or account. */
export const asksOwnerToApprove = (text: string): boolean => {
  const line = oneLine(text);
  return APPROVAL_ASK.test(line) && !DEVICE_STEP.test(line);
};

/**
 * Why an owner card (decision or request) cannot be opened (one line), or undefined when it can: a `kind` from
 * OWNER_DECISION_KINDS, and a question that does not ask the owner to log in (except for a 2fa request), retry, run QA, or
 * change an account or console setting (permissions, an installation's approval, a dashboard setting).
 */
export const ownerDecisionKindProblem = ({ kind, question }: { kind?: string; question?: string }): string | undefined => {
  if (!kind) return `needs ${KIND_NEEDED}`;
  if (!(OWNER_DECISION_KINDS as readonly string[]).includes(kind)) return `unknown kind "${oneLine(kind)}": needs ${KIND_NEEDED}`;
  const text = oneLine(question ?? "");
  const ask = AGENT_WORK_ASKS.find((a) => a.exceptKind !== kind && a.pattern.test(text));
  return ask === undefined ? undefined
    : `the question asks the owner to ${ask.work}: do that yourself: a lane on a machine with a browser does it, signed in through the browser skill (launch it there with dori launch --machine <label> or the task's machine:<label> ref); only a code that reaches the owner's phone is a 2fa request; open no card`;
};

/** `request` (already checked with inputRequestProblem) in the fixed text form. */
export const serializeRequestText = (request: InputRequest): string => [
  REQUEST_TEXT_HEAD,
  `NEED: ${oneLine(request.need)}`,
  `WHY: ${oneLine(request.reason)}`,
  `SEND: ${request.file === undefined ? "thread" : `file ${oneLine(request.file)}`}`,
  `WAIT: ${oneLine(request.waiting)}`,
  `MODE: ${request.blocking ? "blocking" : "nonblocking"}`,
].join("\n");

/** The request in `text` when it is in the fixed text form and passes inputRequestProblem, else undefined. */
export const parseRequestText = (text: string): InputRequest | undefined => {
  const lines = text.trim().split("\n").map((line) => line.trimEnd());
  if (lines.length !== 6 || lines[0]?.trim() !== REQUEST_TEXT_HEAD) return undefined;
  const need = /^NEED: (.+)$/.exec(lines[1] ?? "")?.[1];
  const reason = /^WHY: (.+)$/.exec(lines[2] ?? "")?.[1];
  const send = /^SEND: (thread|file (.+))$/.exec(lines[3] ?? "");
  const waiting = /^WAIT: (.+)$/.exec(lines[4] ?? "")?.[1];
  const mode = /^MODE: (blocking|nonblocking)$/.exec(lines[5] ?? "")?.[1];
  if (!need || !reason || !send || !waiting || !mode) return undefined;
  const request: InputRequest = { need, reason, ...(send[2] ? { file: send[2] } : {}), waiting, blocking: mode === "blocking" };
  return inputRequestProblem(request) === undefined ? request : undefined;
};

/**
 * The secret name of a REQUEST v1 text whose SEND line is `secret <NAME>`, else undefined. Only a runner from before
 * secret requests were removed writes one; parseRequestText rejects it, and supervision journals it for the lead
 * instead of opening an owner request (lane-reports.ts routeReports).
 */
export const retiredSecretRequestName = (text: string): string | undefined => {
  const lines = text.trim().split("\n").map((line) => line.trimEnd());
  return lines[0]?.trim() === REQUEST_TEXT_HEAD ? /^SEND: secret (\S+)$/.exec(lines[3] ?? "")?.[1] : undefined;
};
