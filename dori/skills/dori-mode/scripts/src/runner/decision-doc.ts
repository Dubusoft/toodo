import { oneLine } from "../line-text.ts";
import {
  DECISION_CONTEXT_MAX, DECISION_OPTION_MAX, DECISION_OPTIONS_MAX, DECISION_OPTIONS_MIN, DECISION_QUESTION_MAX, DECISION_REASON_MAX,
  interviewChoices, type DecisionChoices, type InterviewChoices,
} from "./decision-text.ts";
import {
  decodeFormValue, formAnswerFits, formTextLine, INTERVIEW_FORM_MAX_ITEMS, INTERVIEW_FORM_MIN_ITEMS,
  parseFormAnswers, type FormAnswer,
} from "./interview-form.ts";
import { basename } from "node:path";

/*
 * A decision interview (`dori report <key> interview --doc <path>`, the lead's `dori decision interview`): the owner
 * decisions a plan or design document lists are read from its decision section by parsing, never by a model's summary,
 * and asked as one form or as individual cards. The document itself holds the interview's state: an answered item
 * carries a `결정:` line naming the decision that answered it.
 *
 * ```
 * ## 결정 사항            (any heading naming 결정 or Decisions)
 * ### D1. <question naming its subject and what to choose>
 * 배경: <what the owner needs to know>
 * 1. <option>
 * 2. <option>
 * 추천: 1
 * 근거: <why the recommendation>
 * 영향: <how each choice changes the plan>
 * 의존: D0               (optional: items answered first)
 * 결정: 1번 (d42, 2026-12-15)   (written by dori; `(리드, ...)` for one the lead settled before the interview)
 * ```
 *
 * English keys work too (Background, Recommend, Reason, Impact, Depends, Decided).
 */

export type DocDecided = {
  readonly choice: number;
  readonly text?: string;
  /** The decision id that answered it (`d42`), or `리드` for an item the lead settled in the document. */
  readonly by: string;
  readonly date?: string;
  /** Closed by the owner's "나머지는 추천대로" on another item's card, never asked on its own. */
  readonly rest: boolean;
};

export type DocItem = {
  readonly id: string;
  readonly question: string;
  readonly background?: string;
  readonly options: readonly string[];
  readonly recommend?: number;
  readonly reason?: string;
  readonly impact?: string;
  readonly depends: readonly string[];
  readonly decided?: DocDecided;
  /** The line index of the item's heading and of the first line after its body. */
  readonly head: number;
  readonly end: number;
};

export type DecisionDoc = { readonly items: readonly DocItem[]; readonly problems: readonly string[] };

/** The fewest items an interview takes: one decision is asked as an ordinary question. */
export const INTERVIEW_MIN_ITEMS = 2;
/** The rest option takes one of the card's DECISION_OPTIONS_MAX places. */
const ITEM_OPTIONS_MAX = DECISION_OPTIONS_MAX - 1;
export const REST_LABEL = "나머지는 추천대로";

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const SECTION = /결정|decisions?\b/i;
const ITEM = /^([A-Z]{1,3}\d{1,3})[.:)]?\s+(.+)$/;
const FIELD = /^\s*(?:[-*]\s+)?(배경|background|추천|recommend(?:ation)?|근거|reason|영향|impact|의존|depends(?: on)?|결정|decided)\s*[:：]\s*(.*)$/i;
const OPTION = /^\s*(\d{1,2})[.)]\s+(.+)$/;
const DECIDED = /^(\d{1,2})번 \((d\d{1,9}|리드)(?:, (\d{4}-\d{2}-\d{2}))?(, 나머지는 추천대로)?\)\s*$/;
const DECIDED_TEXT = /^직접 입력 \((d\d{1,9}), (\d{4}-\d{2}-\d{2})\): (.+)$/;

const KEYS: Record<string, "background" | "recommend" | "reason" | "impact" | "depends" | "decided"> = {
  배경: "background", background: "background", 추천: "recommend", recommend: "recommend", recommendation: "recommend",
  근거: "reason", reason: "reason", 영향: "impact", impact: "impact", 의존: "depends", depends: "depends", "depends on": "depends",
  결정: "decided", decided: "decided",
};

const fieldKey = (line: string): string | undefined => {
  const f = FIELD.exec(line);
  return f ? KEYS[(f[1] as string).toLowerCase()] : undefined;
};

/** The date a `결정:` line carries: `now` as YYYY-MM-DD in this machine's time zone. */
export const decidedDate = (now: number): string => {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** The `결정:` line dori writes under an answered item. */
export const decidedLine = (d: DocDecided): string =>
  d.text !== undefined ? `결정: 직접 입력 (${d.by}, ${d.date}): ${formTextLine(d.text)}`
    : `결정: ${d.choice}번 (${d.by}${d.date ? `, ${d.date}` : ""}${d.rest ? `, ${REST_LABEL}` : ""})`;

const itemProblems = (item: DocItem): string[] => {
  const p: string[] = [];
  const at = `${item.id}`;
  if (item.question.length > DECISION_QUESTION_MAX) p.push(`${at}: the question is longer than ${DECISION_QUESTION_MAX} characters`);
  if (item.options.length < DECISION_OPTIONS_MIN || item.options.length > ITEM_OPTIONS_MAX) p.push(`${at}: needs ${DECISION_OPTIONS_MIN}-${ITEM_OPTIONS_MAX} numbered options (1. ..., 2. ...), got ${item.options.length}`);
  const long = item.options.findIndex((o) => o.length > DECISION_OPTION_MAX);
  if (long >= 0) p.push(`${at}: option ${long + 1} is longer than ${DECISION_OPTION_MAX} characters`);
  if (item.recommend === undefined || item.recommend < 1 || item.recommend > item.options.length) p.push(`${at}: needs a line "추천: N" naming one of its options`);
  if (!item.reason) p.push(`${at}: needs a line "근거: <why the recommendation>"`);
  else if (item.reason.length > DECISION_REASON_MAX) p.push(`${at}: 근거 is longer than ${DECISION_REASON_MAX} characters`);
  if (item.decided && item.decided.text === undefined && (item.decided.choice < 1 || item.decided.choice > item.options.length)) p.push(`${at}: its 결정 line names option ${item.decided.choice}, which it does not have`);
  return p;
};

/**
 * The decision items of `text`'s first decision section (a heading naming 결정 or Decisions; its items are the deeper
 * headings `D1. <question>` under it), each with its fields, and every problem that keeps it from an interview: a
 * missing section, fewer than INTERVIEW_MIN_ITEMS items, an item without 2-8 options, a recommendation or a reason, a
 * `결정:` line not in dori's form, a dependency on an unknown item or a cycle.
 */
export const parseDecisionDoc = (text: string): DecisionDoc => {
  const lines = text.split("\n");
  const problems: string[] = [];
  let level = 0;
  let start = -1;
  // The section is the first heading naming 결정 whose next heading is a deeper item, so a title such as "# 결정 카드 계획" is not taken.
  const headings = lines.flatMap((line, at) => {
    const h = HEADING.exec(line);
    return h ? [{ at, level: (h[1] as string).length, title: h[2] as string }] : [];
  });
  for (const [n, h] of headings.entries()) {
    const next = headings[n + 1];
    if (SECTION.test(h.title) && !ITEM.test(h.title) && next && next.level > h.level && ITEM.test(next.title)) { level = h.level; start = h.at; break; }
  }
  if (start < 0) return { items: [], problems: ["no decision section: add a heading such as \"## 결정 사항\" with one sub-heading per item, \"### D1. <question>\""] };
  let stop = lines.length;
  const heads: { at: number; id: string; question: string }[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const h = HEADING.exec(lines[i] ?? "");
    if (!h) continue;
    if ((h[1] ?? "").length <= level) { stop = i; break; }
    const item = ITEM.exec(h[2] ?? "");
    if (item) heads.push({ at: i, id: item[1] as string, question: oneLine(item[2] as string) });
  }
  const items = heads.map((h, n): DocItem => {
    let end = n + 1 < heads.length ? (heads[n + 1] as { at: number }).at : stop;
    for (let i = h.at + 1; i < end; i++) if (HEADING.test(lines[i] ?? "")) { end = i; break; }
    const fields: Record<string, string> = {};
    const options: string[] = [];
    let decided: DocDecided | undefined;
    for (let i = h.at + 1; i < end; i++) {
      const line = lines[i] ?? "";
      const f = FIELD.exec(line);
      if (f) {
        const key = KEYS[(f[1] as string).toLowerCase()];
        const value = oneLine(f[2] as string);
        if (key === "decided") {
          const d = DECIDED.exec(value);
          const free = DECIDED_TEXT.exec((f[2] ?? "").trim());
          if (d) decided = { choice: Number(d[1]), by: d[2] as string, ...(d[3] ? { date: d[3] } : {}), rest: d[4] !== undefined };
          else if (free?.[1] && free[2] && free[3]) decided = { choice: 0, by: free[1], date: free[2], text: free[3], rest: false };
          else problems.push(`${h.id}: its decision line "${value}" is not in dori's numbered or free-text format`);
        } else if (key) fields[key] = value;
        continue;
      }
      const o = OPTION.exec(line);
      if (o && Number(o[1]) === options.length + 1) options.push(oneLine(o[2] as string));
    }
    const recommend = fields.recommend ? /^(\d{1,2})/.exec(fields.recommend)?.[1] : undefined;
    return {
      id: h.id, question: h.question, options, depends: (fields.depends ?? "").split(/[\s,]+/).filter((x) => /^[A-Z]{1,3}\d{1,3}$/.test(x)),
      ...(fields.background ? { background: fields.background } : {}), ...(recommend ? { recommend: Number(recommend) } : {}),
      ...(fields.reason ? { reason: fields.reason } : {}), ...(fields.impact ? { impact: fields.impact } : {}),
      ...(decided ? { decided } : {}), head: h.at, end,
    };
  });
  if (items.length < INTERVIEW_MIN_ITEMS) problems.push(`the decision section has ${items.length} item(s); an interview takes ${INTERVIEW_MIN_ITEMS} or more (ask a single one with the question kind and --doc)`);
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) problems.push(`${item.id}: two items have this id`);
    ids.add(item.id);
    problems.push(...itemProblems(item));
  }
  for (const item of items) for (const dep of item.depends) if (!ids.has(dep)) problems.push(`${item.id}: depends on ${dep}, which the section does not have`);
  if (!problems.length && interviewOrder(items).length !== items.filter((i) => !i.decided).length) problems.push("the 의존 lines form a cycle");
  return { items, problems };
};

/**
 * The undecided items in the order the interview asks them: the document's order, except that an item waits for the
 * items it depends on (the writer puts the hardest to undo first). An item in a dependency cycle is left out.
 */
export const interviewOrder = (items: readonly DocItem[]): DocItem[] => {
  const settled = new Set(items.filter((i) => i.decided).map((i) => i.id));
  const order: DocItem[] = [];
  let left = items.filter((i) => !i.decided);
  for (;;) {
    const next = left.find((i) => i.depends.every((d) => settled.has(d)));
    if (!next) return order;
    order.push(next);
    settled.add(next.id);
    left = left.filter((i) => i !== next);
  }
};

const optionText = (item: DocItem, choice: number): string => item.options[choice - 1] ?? "";
const cutTo = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 3)}...`);

/** Groups all remaining items when there are enough to use a form instead of cards. */
export const interviewForm = (parsed: DecisionDoc, path: string): InterviewChoices | { readonly problem: string } | undefined => {
  const order = interviewOrder(parsed.items);
  if (order.length < INTERVIEW_FORM_MIN_ITEMS) return undefined;
  if (order.length > INTERVIEW_FORM_MAX_ITEMS) return { problem: `an interview form takes at most ${INTERVIEW_FORM_MAX_ITEMS} undecided items` };
  if (/[\r\n\0]/.test(path)) return { problem: "the document path must be on one line" };
  const name = basename(path);
  const items = order.map((item) => ({
    id: item.id, question: item.question, options: [...item.options], recommend: item.recommend ?? null, allowText: true,
    details: Object.entries({ 배경: item.background, 근거: item.reason, 영향: item.impact, 의존: item.depends.join(", ") })
      .flatMap(([label, text]) => text ? [{ label, text: cutTo(text, 1000) }] : []),
  }));
  return interviewChoices({ path, items }, {
    question: cutTo(`${name}의 결정 ${items.length}개를 어떻게 정할까요?`, DECISION_QUESTION_MAX),
    waiting: cutTo(`인터뷰 응답(${name})`, 300),
  });
};

/**
 * The card for the interview's next item (the first of interviewOrder), or undefined when every item is decided. `doc`
 * names the document on the card (its file name). The card's last option takes the recommendation for this and every
 * remaining item when more than one remains; its context joins the sentence naming the answers it builds on, the
 * background and the impact.
 */
export const interviewQuestion = (parsed: DecisionDoc, doc: string): { readonly item: DocItem; readonly choices: DecisionChoices } | undefined => {
  const order = interviewOrder(parsed.items);
  const item = order[0];
  if (!item) return undefined;
  const byId = new Map(parsed.items.map((i) => [i.id, i]));
  const builds = item.depends.flatMap((id) => {
    const dep = byId.get(id);
    if (!dep?.decided) return [];
    const d = dep.decided;
    const picked = d.text !== undefined ? `직접 입력(${cutTo(d.text, 60)})` : `${d.choice}번(${cutTo(optionText(dep, d.choice), 60)})`;
    return [`${id}에서 ${picked}을 골랐으므로 그것을 전제로 묻습니다.`];
  });
  const context = oneLine([...builds, item.background ? `배경: ${item.background}` : "", item.impact ? `영향: ${item.impact}` : ""].filter(Boolean).join(" "));
  const rest = order.length > 1 ? item.options.length + 1 : undefined;
  return {
    item,
    choices: {
      question: item.question,
      options: [...item.options, ...(rest ? [`${REST_LABEL} (이 항목 포함 남은 ${order.length}개)`] : [])],
      recommend: item.recommend ?? 1,
      reason: item.reason ?? "",
      waiting: `인터뷰의 다음 항목(${doc})`,
      blocking: true,
      doc: `${doc} ${item.id}`,
      interview: {
        step: parsed.items.length - order.length + 1, total: parsed.items.length, ...(rest ? { rest } : {}),
        ...(context ? { context: cutTo(context, DECISION_CONTEXT_MAX) } : {}),
      },
    },
  };
};

export type InterviewAnswer = { readonly decision: string; readonly date: string } & (
  | { readonly choice: number; readonly form?: never }
  | { readonly form: readonly FormAnswer[]; readonly choice?: never }
);

export const parseInterviewAnswer = (arg: string, now: number): InterviewAnswer | undefined => {
  const match = /^(d\d{1,9})=(\d{1,2}|@[A-Za-z0-9_-]+)$/i.exec(arg.trim());
  if (!match?.[1] || !match[2]) return undefined;
  const decision = match[1].toLowerCase();
  const date = decidedDate(now);
  const value = match[2];
  if (!value.startsWith("@")) return { decision, date, choice: Number(value) };
  const form = parseFormAnswers(decodeFormValue(value.slice(1)));
  return form && form.length >= INTERVIEW_FORM_MIN_ITEMS ? { decision, date, form } : undefined;
};

/**
 * `text` with the owner's answer written in: decision `decision` answered the interview's next item (or, when a
 * `결정:` line already names `decision`, the item it answered: a corrected answer replaces those lines). A choice of the
 * rest option writes that item and every remaining one at their recommendations, the others marked 나머지는 추천대로.
 * A problem (one line) when the answer does not fit.
 */
export const applyInterviewAnswer = (text: string, answer: InterviewAnswer): { readonly text: string; readonly closed: readonly DocItem[] } | { readonly problem: string } => {
  const parsed = parseDecisionDoc(text);
  if (parsed.problems.length) return { problem: parsed.problems.join("; ") };
  const earlier = parsed.items.filter((i) => i.decided?.by === answer.decision);
  // A correction reopens what the earlier answer closed, so it is asked from the item that answer's card asked.
  const reopened = parsed.items.map((i) => (earlier.includes(i) ? { ...i, decided: undefined } : i));
  const order = interviewOrder(reopened);
  const marker = { by: answer.decision, date: answer.date, rest: false };
  const writes = new Map<string, DocDecided>();
  if (answer.form) {
    if (earlier.length && (answer.form.length !== earlier.length || earlier.some((i) => !answer.form.some((a) => a.item === i.id)))) {
      return { problem: `a correction to ${answer.decision} must answer the same items` };
    }
    for (const submitted of answer.form) {
      const item = order.find((i) => i.id === submitted.item);
      if (!item || !formAnswerFits(submitted, { options: [...item.options], allowText: true })) {
        return { problem: `answer for ${submitted.item} does not fit an open item` };
      }
      writes.set(item.id, submitted.choice === undefined ? { ...marker, choice: 0, text: submitted.text }
        : { ...marker, choice: submitted.choice });
    }
  } else {
    const target = earlier.length ? reopened.find((i) => i.id === earlier.find((e) => !e.decided?.rest)?.id) ?? order[0] : order[0];
    if (!target) return { problem: "every item is already decided" };
    const rest = order.length > 1 ? target.options.length + 1 : undefined;
    if (!Number.isInteger(answer.choice) || answer.choice < 1 || answer.choice > (rest ?? target.options.length)) {
      return { problem: `${target.id} takes 1-${rest ?? target.options.length}, got ${answer.choice}` };
    }
    if (answer.choice === rest) {
      for (const item of order) writes.set(item.id, { ...marker, choice: item.recommend ?? 1, rest: item.id !== target.id });
    } else writes.set(target.id, { ...marker, choice: answer.choice });
  }
  const lines = text.split("\n");
  // From the bottom up, so earlier indexes stay valid.
  for (const item of [...reopened].sort((a, b) => b.head - a.head)) {
    const write = writes.get(item.id);
    if (!write && !earlier.some((e) => e.id === item.id)) continue;
    const old = lines.slice(item.head + 1, item.end);
    let last = old.length;
    while (last > 0 && !old[last - 1]?.trim()) last--;
    const body = old.slice(0, last).filter((line) => fieldKey(line) !== "decided");
    lines.splice(item.head + 1, old.length, ...body, ...(write ? [decidedLine(write)] : []), ...old.slice(last));
  }
  return { text: lines.join("\n"), closed: order.filter((i) => writes.has(i.id)) };
};

const SUMMARY_HEAD = "[인터뷰 결과]";
const SUMMARY_LINE = /^- (\S+) (.+?): (\d{1,2})번 (.*) \((d\d{1,9}|리드)(, 나머지는 추천대로)?\)(?: · 추천 (\d{1,2})번과 다름)?$/;

/**
 * The interview's end: one line per item in the document's order with its choice and the decision that made it, and
 * `· 추천 R번과 다름` on each item whose choice is not its recommendation; the head counts those. Undefined while an item
 * is undecided.
 */
export const interviewSummary = (parsed: DecisionDoc, doc: string): string | undefined => {
  if (parsed.items.some((i) => !i.decided)) return undefined;
  const differs = (i: DocItem): boolean => i.decided?.choice !== i.recommend;
  return [
    `${SUMMARY_HEAD} ${doc} · 항목 ${parsed.items.length}개, 추천과 다른 항목 ${parsed.items.filter(differs).length}개`,
    ...parsed.items.map((i) => {
      const d = i.decided as DocDecided;
      const picked = d.text !== undefined ? `직접 입력 ${JSON.stringify(d.text)}` : `${d.choice}번 ${cutTo(optionText(i, d.choice), 80)}`;
      return `- ${i.id} ${cutTo(i.question, 120)}: ${picked} (${d.by}${d.rest ? `, ${REST_LABEL}` : ""})${differs(i) ? ` · 추천 ${i.recommend}번과 다름` : ""}`;
    }),
  ].join("\n");
};

/**
 * The Toodo decision notes an interview summary adds: one per item closed by 나머지는 추천대로, which had no card of its
 * own (every carded answer is noted when its decision closes). Deterministic, so a repeated summary dedupes. None for
 * a text that is not a summary.
 */
export const interviewRestNotes = (summary: string): string[] => {
  const lines = summary.trim().split("\n");
  const head = lines[0]?.startsWith(`${SUMMARY_HEAD} `) ? /^\[인터뷰 결과\] (.+?) · 항목 \d+개/.exec(lines[0])?.[1] : undefined;
  if (!head) return [];
  return lines.slice(1).flatMap((line) => {
    const m = SUMMARY_LINE.exec(line);
    if (!m || !m[6]) return [];
    return [`Owner decision ${m[5]} (interview ${head} ${m[1]}, the remaining items taken as recommended): ${m[2]}\n\nChosen: ${m[3]}. ${m[4]}`];
  });
};
