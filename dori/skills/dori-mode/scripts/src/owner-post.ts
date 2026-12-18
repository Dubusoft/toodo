import { guardText } from "./messenger/http.ts";
import { oneLine } from "./line-text.ts";
import { fileSecretKind, secretKind, type SecretKind } from "./redact.ts";

/*
 * The owner post contract: every result and status text Dori shows the owner about a lane (its task thread's result
 * posts and status line, the status panel) is an OwnerPost, checked by checkOwnerPost and drawn by renderOwnerPost. The
 * state is never the writer's word: lane-state.ts derives it from the lane's records. A post that fails the check is
 * not shown; the writer gets the problems back. Plain conversation (an answer to an owner message) is free text and
 * passes leakProblems, claimProblems and toneProblems.
 */

/** The languages Dori writes fixed text in. */
export type Language = "ko" | "ja" | "zh" | "en";

/** The owner's language (config ownerLanguage) as one of the languages Dori writes fixed text in; anything else is English. */
export const factLanguage = (language: string | undefined): Language => {
  const l = (language ?? "").trim().toLowerCase();
  if (/^ko\b|korean|한국/.test(l)) return "ko";
  if (/^ja\b|japanese|日本/.test(l)) return "ja";
  if (/^zh\b|chinese|中文|汉语|漢語/.test(l)) return "zh";
  return "en";
};

export type Stage =
  | "working" | "paused" | "claimed" | "pr-open" | "merged" | "report" | "review-failed" | "not-adopted" | "cancelled" | "unknown";
export type Checks = "pending" | "passed" | "failed";
export type TaskState = "open" | "done" | "unknown";

/** What the lane's records show, as lane-state.ts reads them. */
export type PostState = {
  readonly stage: Stage;
  /** For `pr-open`: the checks of the claimed PRs. */
  readonly checks?: Checks;
  readonly task: TaskState;
  /** For `cancelled`: a claimed PR still reads open. */
  readonly openPr?: boolean;
  /** For `report` and `review-failed`: the report is attached to the task (read back). */
  readonly reportAttached?: boolean;
};

/** The stages that report an outcome or a done claim (even without a PR), and can settle its report obligation. */
export const RESULT_STAGES: ReadonlySet<Stage> = new Set<Stage>(["claimed", "pr-open", "merged", "report", "review-failed", "not-adopted", "cancelled"]);
export const isResultStage = (stage: Stage): boolean => RESULT_STAGES.has(stage);

export type NextBy = "lead" | "lane" | "auto";

/** The three plain lines of a result: what was done, how, and the conclusion with its evidence. */
export type PostSummary = { readonly what: string; readonly how: string; readonly result: string };

/** One piece of follow-up work the lane suggests: the work and why it is worth doing, one sentence each. */
export type FollowUp = { readonly what: string; readonly why: string };
/** The most follow-up suggestions one post carries. */
export const FOLLOW_UPS_MAX = 3;

export type OwnerPost = {
  /** What changes for the owner: one sentence, or the task's title (`form: "title"`). */
  readonly subject: string;
  readonly form: "sentence" | "title";
  readonly state: PostState;
  /** One short line of grounds. */
  readonly reason?: string;
  /** https links, shown after the text (at most MAX_LINKS, then "and N more"). */
  readonly links: readonly string[];
  /** What the owner must do; null is nothing, and the post shows no owner to-do line. */
  readonly owner: string | null;
  /** What happens next and who does it; null is nothing, and the post shows no next to-do line. */
  readonly next: { readonly by: NextBy; readonly what: string } | null;
  /** What was done, how, and the conclusion: shown right after the first line as one line of sentences (result, what, how), without labels. */
  readonly summary?: PostSummary;
  /** Suggested follow-up work, each for the owner to approve as a new task: shown after the owner and next steps. */
  readonly followUps?: readonly FollowUp[];
};

export const SLOT_MAX = 140;
/** The most characters of one summary line. */
export const SUMMARY_MAX = 300;
export const NOTE_MAX = 1000;
export const MAX_LINKS = 3;

export type ProblemCode =
  | "EMPTY" | "MULTILINE" | "TOO_LONG" | "ESCAPED" | "LABEL_FORGED" | "EXEC_DETAIL" | "URL_IN_TEXT" | "BAD_LINK" | "DEPLOY_CLAIM"
  | "STATE_UNKNOWN" | "TOO_MANY" | "UNSUPPORTED_CLAIM" | "BANNED_TERM" | "DEFERRED_DECISION" | "SECRET";
export type Problem = { readonly slot: string; readonly code: ProblemCode; readonly detail: string };

/**
 * What the check knows beyond the text: the lane's key (and other lane keys), the commits its PRs name, and the terms
 * text to the owner must not hold (config ownerBannedTerms; undefined is DEFAULT_OWNER_BANNED_TERMS).
 */
export type CheckContext = { readonly laneKeys?: readonly string[]; readonly shas?: readonly string[]; readonly bannedTerms?: readonly string[] };

const ESCAPES = /\\u[0-9a-fA-F]{4}|\\[ntr]|\\x[0-9a-fA-F]{2}|\uFFFD/;

/** Execution details: each with what it names, so a refusal can say what to rewrite. */
const EXEC_RULES: readonly (readonly [string, RegExp])[] = [
  ["lane key", /\bap-\d+-\d+\b/],
  ["commit", /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/],
  ["commit", /(?:커밋|commit|sha|head|해시)\s*[:#]?\s*[0-9a-f]{7,40}\b/i],
  ["path", /(?:^|[\s("'])(?:\/[\w.@-]+){2,}/],
  ["path", /(?:^|[\s("'])~\//],
  ["file name", /\b[\w-]+\.(?:ts|tsx|js|mjs|cjs|json|md|log|sh|py|sql|ya?ml|toml|txt|lock)\b/],
  ["command", /\b(?:dori|git|gh|npm|npx|bun|cargo|curl|ssh|systemctl|docker|pytest|make|kubectl)\s+(?:-{1,2}[A-Za-z][\w-]*|[a-z][\w-]*\b)/],
  ["command flag", /(?:^|\s)--[a-z][\w-]*/],
  ["code", /`/],
  ["event name", /\b[A-Z]{2,}(?:[_-][A-Z]{2,})+\b/],
  ["event name", /\b[A-Z]{8,}\b/],
  ["key=value", /\b[a-z][\w.-]*=[\w./:-]+/],
  ["label", /\[[a-z][a-z-]*\]/],
  ["identifier", /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/],
  ["repository", /\b[\w.-]+\/[\w.-]+#\d+\b/],
  ["branch", /\b[a-z][\w-]*\/(?:\d+|[\w]*-[\w-]*)\b/],
  ["variable", /\$[A-Z_][A-Z0-9_]*/],
];
/** Product names shaped like a file name. */
const NAMES = /^(?:node|next|vue|nuxt|three|express|react|deno)\.js$/i;

const words = (text: string): string[] => text.match(/\b[\w-]+\.(?:js)\b/gi) ?? [];

/** The execution details in `text`, by what they name (empty: none). */
const execDetails = (text: string, ctx: CheckContext): string[] => {
  const found: string[] = [];
  for (const [what, rule] of EXEC_RULES) {
    const m = rule.exec(text);
    if (!m) continue;
    if (what === "file name" && words(text).length && words(text).every((w) => NAMES.test(w)) && !/\.(?!js\b)\w+\b/.test(m[0])) continue;
    found.push(`${what} "${m[0].trim()}"`);
  }
  for (const key of ctx.laneKeys ?? []) if (key.length >= 3 && text.includes(key)) found.push(`lane key "${key}"`);
  for (const sha of ctx.shas ?? []) {
    const m = new RegExp(`\\b${sha.slice(0, 7)}[0-9a-f]*\\b`, "i").exec(text);
    if (sha.length >= 7 && m) found.push(`commit "${m[0]}"`);
  }
  return [...new Set(found)];
};

/** A clause that plans, checks, negates or conditions a deployment says nothing about one having happened. */
const HEDGED = /않았|않습|않은|않고|안 했|못했|전입니다|전이|전에|해야|는지|되면|하면|예정|확인합니다|확인하겠|확인할|할게|하겠|아직|not\b|n't\b|\bbefore\b|\bwill\b|\bpending\b|\byet\b|\bonce\b|\bafter\b|まだ|予定|未|尚未|将/i;
const DEPLOYED = [
  /배포(?:했|됐|되었|를 마쳤|를 완료|\s*완료)/,
  /(?:운영|프로덕션|서비스|사이트|앱|서버)[^.,;。]{0,12}?(?:반영|적용)(?:됐|되었|했|\s*완료)/,
  /(?:운영|프로덕션|서비스|사이트|앱|서버)[^.,;。]{0,12}?(?:올렸|올라갔)/,
  /(?:반영|출시|릴리스)\s*완료/, /출시(?:했|됐|되었)/, /릴리스(?:했|됐|되었)/,
  /사용할 수 있|사용 가능|쓸 수 있|라이브(?:에|로|입니다)/,
  /\b(?:deployed|released|rolled out|shipped|in prod(?:uction)?|live now|now (?:live|available)|users can now)\b/i,
  /デプロイしました|リリースしました|公開しました|利用できます/,
  /已部署|已发布|已上线|可以使用/,
];

/** The clause of `text` that claims a deployment or availability outright, if any. */
const deployClaim = (text: string): string | undefined => {
  for (const clause of text.split(/[.。!?;,，、]/)) {
    if (HEDGED.test(clause)) continue;
    const m = DEPLOYED.map((rule) => rule.exec(clause)).find(Boolean);
    if (m) return m[0];
  }
  return undefined;
};

/** Clauses that say work is fixed, resolved or healthy (not a deployment: those are DEPLOYED). */
const RESOLVED = [
  /반영(?:됐|되었|\s*완료)/, /해결(?:됐|되었|했|\s*완료)/, /고쳤|고쳐졌/, /수정(?:됐|되었|\s*완료)/,
  /정상(?:입니다|이에요)/, /정상(?:으로|적으로)\s*(?:동작|작동)/, /정상화(?:됐|되었)/, /문제(?:가)?\s?없습니다/,
  /\bfixed\b/i, /\bresolved\b/i, /\bworking (?:now|again|normally)\b/i, /\bback to normal\b/i,
  /解決しました|修正しました|反映されました|正常です/,
  /已解决|已修复|已生效|正常了/,
];
/** Evidence a claim may cite anywhere in the text: a task number, a PR, or a GitHub pull link. */
const EVIDENCE = [/#\d+/, /\bPR\s*#?\d+/i, /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/];

/**
 * The claim a free text makes that work landed (deployed, applied, resolved, fixed, working normally) while citing no
 * evidence (a task number or a PR); a text with a hedged clause or with evidence anywhere has no problem.
 */
export const claimProblems = (text: string, slot = "text"): Problem[] => {
  if (EVIDENCE.some((rule) => rule.test(text))) return [];
  for (const clause of text.split(/[.。!?;,，、\n]/)) {
    if (HEDGED.test(clause)) continue;
    const m = [...DEPLOYED, ...RESOLVED].map((rule) => rule.exec(clause)).find(Boolean);
    if (m) return [{ slot, code: "UNSUPPORTED_CLAIM", detail: `"${m[0]}" claims the work landed without evidence; name the completed task (#N) or the merged PR (PR #N or its link) that shows it, or say what was checked instead` }];
  }
  return [];
};

/** The one-syllable Korean surnames an address such as "김씨" or "박 님" starts with. */
const SURNAMES = "김이박최정강조윤장임한오서신권황안송류유전홍고문양손배백허남심노하곽성차주우구민진엄채원천방공현함변염추석설길연위표왕금옥육맹탁국";

/** The particles an address word may carry and still be the whole word. */
const PARTICLE = "(?:이|은|는|도|가|을|를|의|한테|에게|께|께서|아|이랑|랑|하고)?";

/**
 * The built-in config ownerBannedTerms: the titles and words Dori never writes to the owner. "형" only as an address
 * (not 형식, 형태, 유형, 원형), and a surname with 씨 or 님 (or 형 after a space) as a whole word, a particle allowed.
 * Surname and 형 with no space is left out: it spells nouns (원형, 유형, 변형, 신형).
 */
export const DEFAULT_OWNER_BANNED_TERMS: readonly string[] = [
  "사장님",
  "브리프",
  `/(?<![가-힣\\w])형(?:님)?${PARTICLE}(?![가-힣])/`,
  `/(?<![가-힣])[${SURNAMES}](?:\\s?(?:씨|님)|\\s형)${PARTICLE}(?![가-힣])/`,
];

/**
 * The rule one ownerBannedTerms entry stands for: `/pattern/flags` is a regular expression (g and y dropped), anything
 * else a literal term matched case-insensitively. Throws when the pattern does not compile.
 */
export const bannedTermRule = (entry: string): RegExp => {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(entry.trim());
  if (m) return new RegExp(m[1] ?? "", (m[2] ?? "").replace(/[gy]/g, ""));
  return new RegExp(entry.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
};

/** The banned terms `text` holds, as matched (trimmed), one per matching entry of `terms`. */
export const bannedTermsIn = (text: string, terms: readonly string[] = DEFAULT_OWNER_BANNED_TERMS): string[] =>
  terms.flatMap((entry) => { const m = bannedTermRule(entry).exec(text); return m ? [m[0].trim()] : []; });

/** Phrases that put off a decision the owner already approved: "if nobody objects", in Korean and English. */
const DEFERRALS = [
  /반대(?:가|하시는\s*분이)?\s*없(?:으시면|으면|다면)/, /이견(?:이)?\s*없(?:으시면|으면|다면)/, /말씀(?:이)?\s*없(?:으시면|으면)/,
  /\bunless (?:you|anyone|someone) objects?\b/i, /\bif (?:there (?:are|is) )?no objections?\b/i,
];

/**
 * The tone problems of text to the owner: every banned term (`ctx.bannedTerms`, else DEFAULT_OWNER_BANNED_TERMS) it
 * holds, and a phrase that defers an approved decision.
 */
export const toneProblems = (text: string, ctx: CheckContext = {}, slot = "text"): Problem[] => {
  const problems: Problem[] = [];
  for (const term of bannedTermsIn(text, ctx.bannedTerms)) {
    problems.push({ slot, code: "BANNED_TERM", detail: `"${term}" is banned in text to the owner (config ownerBannedTerms); rewrite without it: write 가게 for a shop owner's business, and address the owner without a title` });
  }
  const deferral = DEFERRALS.map((rule) => rule.exec(text)).find(Boolean);
  if (deferral) problems.push({ slot, code: "DEFERRED_DECISION", detail: `"${deferral[0]}" puts off a decision the owner already approved; act on the approval now and say what was done, or ask one clear question with the options` });
  return problems;
};

/** Polite sentence endings (…요, …니다, …니까, …세요, …죠). */
const POLITE_END = /(?:요|니다|니까|세요|죠|시오)$/;
/** Informal (banmal) sentence endings, and the plain …다 style. */
const BANMAL_END = /(?:[했됐봤왔갔줬였었았겠]어|있어|없어|싫어|알아|몰라|좋아|맞아|잖아|거든|[할될줄볼갈]게|[할갈볼]래|해|줘|봐|돼|야|[했됐있없겠]지|하자|[가-힣]네|[가-힣]다)$/;
/** Noun-ending fragments that end like banmal. */
const NOUN_END = /(?:올해|이해|오해|피해|손해|방해|재해|견해|분야|시야|바다)$/;
/** A past or future stem (a syllable ending in ㅆ: 고쳤, 먹었) before an informal 어, 지 or 네. */
const pastInformal = (word: string): boolean => {
  const stem = word.codePointAt(word.length - 2) ?? 0;
  return stem >= 0xac00 && stem <= 0xd7a3 && (stem - 0xac00) % 28 === 20 && /[어지네]$/.test(word);
};

/**
 * The last words of the Korean sentences in `text` that end in informal speech (banmal or the plain …다 style), in
 * order, without repeats; polite sentences and noun-ending fragments give none. A warning only, never a refusal.
 */
export const banmalEndings = (text: string): string[] => {
  const found: string[] = [];
  for (const sentence of text.split(/[.!?。！？\n]+/)) {
    const last = sentence.trim().split(/\s+/).pop() ?? "";
    const word = last.replace(/[^가-힣]+$/, "");
    if (!word || /https?:\/\//.test(last) || POLITE_END.test(word) || NOUN_END.test(word) || !(BANMAL_END.test(word) || pastInformal(word))) continue;
    if (!found.includes(word)) found.push(word);
  }
  return found;
};

/** The labels the post no longer draws for the summary, by language: kept so a slot cannot bring the labeled form back. */
const RETIRED_SUMMARY_LABELS: Readonly<Record<Language, PostSummary>> = {
  ko: { what: "무엇을", how: "어떻게", result: "결론" },
  ja: { what: "やったこと", how: "やり方", result: "結論" },
  zh: { what: "做了什么", how: "怎么做", result: "结论" },
  en: { what: "What", how: "How", result: "Result" },
};
const SUMMARY_KEYS = ["what", "how", "result"] as const;

/** The labels the renderer once drew, in every language: a slot holding one would bring the labeled form back. */
const LABELS = [...Object.values(RETIRED_SUMMARY_LABELS).flatMap((l) => SUMMARY_KEYS.map((k) => l[k])), "오너 할 일", "리드 할 일", "작업 담당 할 일", "자동 처리 할 일", "담당 할 일", "결과 보기",
  "オーナーのやること", "リードのやること", "担当のやること", "自動処理", "結果を見る",
  "负责人待办", "所有者待办", "自动处理", "查看结果", "Owner to do", "Lead to do", "Lane to do", "Automatic", "See the result",
  "후속 작업 제안", "後続作業の提案", "后续工作建议", "Suggested follow-up work"];

/** The refusal for a secret of `kind` in `slot`: names the kind, never the value, and the way to ask the owner for one. */
export const secretProblem = (kind: SecretKind, slot: string): Problem => ({
  slot, code: "SECRET",
  detail: `it holds ${kind === "stored" ? "a value from the secret store" : "a credential (a token, key or password)"}; `
    + "never send a secret to the owner: remove it and send again. When the owner must give one, a lane asks with dori report <key> request --secret NAME; the lead asks with dori decision open --request --secret NAME. Either has the owner enter it in Toodo Settings > Dori > Details > Work secret keys",
});

/** One SECRET problem per file that holds a secret (see fileSecretKind). */
export const fileSecretProblems = (files: readonly { readonly name: string; readonly data: Uint8Array; readonly contentType: string }[]): Problem[] =>
  files.flatMap((file) => {
    const kind = fileSecretKind(file);
    return kind ? [secretProblem(kind, `file ${file.name}`)] : [];
  });

/**
 * The leaks a free text Dori posts (an answer, a `dori send`) must not carry: a secret (a stored value or a credential
 * shape, checked on the raw text), a literal escape, an execution detail the owner would have to decode (lane key,
 * commit, path, event name). Checked on the text as written and as posted.
 */
export const leakProblems = (text: string, ctx: CheckContext = {}, slot = "text"): Problem[] => {
  const problems: Problem[] = [];
  const secret = secretKind(text);
  if (secret) problems.push(secretProblem(secret, slot));
  if (ESCAPES.test(text)) problems.push({ slot, code: "ESCAPED", detail: "a literal escape (\\u, \\n, \\t, \\x) or a broken character; write the characters themselves" });
  const posted = guardText(text);
  const strict = execDetails(posted, ctx).filter((d) => /^(?:lane key|commit|path|event name)/.test(d));
  if (strict.length) problems.push({ slot, code: "EXEC_DETAIL", detail: `${strict.join(", ")}; say what changed in plain words` });
  return problems;
};

/** Slot words a lead has used as line labels in free text, beyond the renderer's LABELS. */
const SLOT_WORDS = ["무엇을", "무엇", "어떻게", "결론", "결과", "원인", "조치", "근거", "요약"];
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LABEL_LINE = new RegExp(`^\\s*(?:(?:[-*]|\\d+\\.)\\s+)?(?:${[...LABELS, ...SLOT_WORDS].map(escapeRegExp).join("|")})\\s*[:：]`, "m");

/** LABEL_FORGED when a line of a free text starts with a slot label (`결론:`, `- 무엇을: …`): write it as sentences. A colon inside a sentence passes. */
export const labelFormProblems = (text: string, slot = "text"): Problem[] => {
  const found = LABEL_LINE.exec(guardText(text));
  return found ? [{ slot, code: "LABEL_FORGED", detail: `a line starts with the label "${found[0].trim().replace(/^(?:[-*]|\d+\.)\s+/, "")}"; write it as sentences, not labeled lines` }] : [];
};

const checkSlot = (slot: string, text: string, ctx: CheckContext, opts: { readonly multiline?: boolean; readonly max?: number } = {}): Problem[] => {
  const problems: Problem[] = [];
  const posted = guardText(text).trim();
  const max = opts.max ?? SLOT_MAX;
  if (!posted) return [{ slot, code: "EMPTY", detail: "it is empty" }];
  const secret = secretKind(text);
  if (secret) problems.push(secretProblem(secret, slot));
  if (ESCAPES.test(text)) problems.push({ slot, code: "ESCAPED", detail: "a literal escape (\\u, \\n, \\t, \\x) or a broken character; write the characters themselves" });
  if (!opts.multiline && /\n/.test(posted)) problems.push({ slot, code: "MULTILINE", detail: "it must be one line" });
  if (posted.length > max) problems.push({ slot, code: "TOO_LONG", detail: `${posted.length} characters, at most ${max}` });
  const label = LABELS.find((l) => posted.includes(`${l}:`));
  if (label) problems.push({ slot, code: "LABEL_FORGED", detail: `it holds the line label "${label}:"` });
  if (/https?:\/\/|\bwww\./i.test(posted)) problems.push({ slot, code: "URL_IN_TEXT", detail: "links go in --link, not in the text" });
  const details = execDetails(posted, ctx);
  if (details.length) problems.push({ slot, code: "EXEC_DETAIL", detail: `${details.join(", ")}; say what changed in plain words` });
  const claim = deployClaim(posted);
  if (claim) problems.push({ slot, code: "DEPLOY_CLAIM", detail: `"${claim}" claims a deployment Dori has not verified; say what was verified (the state line says the rest)` });
  return problems;
};

/** A slot of a post to the owner: the public checks and the tone checks. */
const postSlot = (slot: string, text: string, ctx: CheckContext, opts: { readonly max?: number } = {}): Problem[] =>
  [...checkSlot(slot, text, ctx, opts), ...toneProblems(text, ctx, slot)];

/** The problems of one public slot's text (a title, a sentence), as checkOwnerPost judges each slot. */
export const slotProblems = (text: string, ctx: CheckContext = {}): Problem[] => checkSlot("text", text, ctx);

/** Every problem of `post`; empty means it may be shown. */
export const checkOwnerPost = (post: OwnerPost, ctx: CheckContext = {}): Problem[] => {
  const problems: Problem[] = [];
  if (post.state.stage === "unknown") problems.push({ slot: "state", code: "STATE_UNKNOWN", detail: "the lane's records do not show where it stands" });
  // A title-form subject is the task's own title, as the owner or the task's writer named it: not Dori's words.
  problems.push(...(post.form === "title" ? checkSlot : postSlot)("subject", post.subject, ctx));
  if (post.reason !== undefined) problems.push(...postSlot("reason", post.reason, ctx));
  if (post.owner !== null) problems.push(...postSlot("owner", post.owner, ctx));
  if (post.next !== null) problems.push(...postSlot("next", post.next.what, ctx));
  if (post.summary !== undefined) {
    for (const k of SUMMARY_KEYS) problems.push(...postSlot(`summary.${k}`, post.summary[k], ctx, { max: SUMMARY_MAX }));
  }
  const followUps = post.followUps ?? [];
  if (followUps.length > FOLLOW_UPS_MAX) problems.push({ slot: "followUps", code: "TOO_MANY", detail: `${followUps.length} suggestions, at most ${FOLLOW_UPS_MAX}` });
  followUps.forEach((f, i) => problems.push(...postSlot(`followUp.${i + 1}.what`, f.what, ctx), ...postSlot(`followUp.${i + 1}.why`, f.why, ctx)));
  for (const link of post.links) if (!/^https:\/\/[^\s<>"]+$/.test(link)) problems.push({ slot: "link", code: "BAD_LINK", detail: `"${link}" is not one https link` });
  return problems;
};

/** The problems of a multi-line text Dori keeps on the task (a milestone note, a criterion's evidence). */
export const checkNote = (text: string, ctx: CheckContext = {}): Problem[] => checkSlot("note", text, ctx, { multiline: true, max: NOTE_MAX });

/** One problem per line, for a refusal. */
export const problemText = (problems: readonly Problem[]): string => problems.map((p) => `${p.slot} ${p.code}: ${p.detail}`).join("; ");

type Sentences = {
  readonly stage: Readonly<Record<Exclude<Stage, "pr-open">, string>>;
  readonly pr: Readonly<Record<Checks, string>>;
  readonly taskUnknown: string;
  readonly openPr: string;
  readonly reportAttached: string;
  /** The terminal mark a sentence gets when it lacks one, and what joins sentences on a line. */
  readonly mark: string;
  readonly join: string;
  /** The lead-in of the owner's step. */
  readonly ownerLead: string;
  /** The lead-in of a next step a person or lane takes (an automatic one has none). */
  readonly takes: Readonly<Record<Exclude<NextBy, "auto">, string>>;
  readonly more: (n: number) => string;
  readonly kinds: Readonly<Record<StatusKind, string>>;
  /** The line that introduces the follow-up suggestions. */
  readonly followUps: string;
};

/** The report kinds whose status line is a fixed text. */
export type StatusKind = "progress" | "milestone" | "blocked" | "done";

const SENTENCES: Readonly<Record<Language, Sentences>> = {
  ko: {
    stage: {
      working: "작업 중입니다.", paused: "잠시 멈췄습니다.", claimed: "완료 확인 중입니다.",
      merged: "병합했습니다.", report: "조사를 마쳤습니다.",
      "review-failed": "검토 결과가 통과하지 못했습니다.", "not-adopted": "채택하지 않기로 했습니다.", cancelled: "작업을 취소했습니다.",
      unknown: "상태를 확인하지 못했습니다.",
    },
    pr: { pending: "수정안을 올렸고 자동 검사 중입니다. 아직 병합 전입니다.", passed: "수정안이 자동 검사를 통과했습니다. 아직 병합 전입니다.", failed: "수정안의 자동 검사가 실패했습니다." },
    taskUnknown: "작업 완료 기록은 확인하지 못했습니다.",
    openPr: "수정안은 닫히지 않은 채 남아 있습니다.", reportAttached: "보고서는 작업의 첨부에 있습니다.",
    mark: ".", join: " ", ownerLead: "부탁드릴 일이 있습니다.",
    takes: { lead: "이어서 리드가 맡습니다.", lane: "이어서 작업 담당이 맡습니다." }, more: (n) => `외 ${n}건`,
    kinds: { progress: "작업 중", milestone: "진행 단계 갱신", blocked: "리드 확인 중", done: "완료 확인 대기" },
    followUps: "이어서 하면 좋을 일을 제안합니다.",
  },
  ja: {
    stage: {
      working: "作業中です。", paused: "一時停止しています。", claimed: "完了を確認しています。",
      merged: "マージしました。", report: "調査を終えました。",
      "review-failed": "レビューは通りませんでした。", "not-adopted": "採用しないことにしました。", cancelled: "作業を取り消しました。",
      unknown: "状態を確認できませんでした。",
    },
    pr: { pending: "修正案を出し、自動チェック中です。まだマージしていません。", passed: "修正案は自動チェックを通りました。まだマージしていません。", failed: "修正案の自動チェックが失敗しました。" },
    taskUnknown: "タスクの完了記録は確認できませんでした。",
    openPr: "修正案は閉じられずに残っています。", reportAttached: "報告書はタスクに添付されています。",
    mark: "。", join: "", ownerLead: "お願いしたいことがあります。",
    takes: { lead: "この後はリードが引き継ぎます。", lane: "この後は担当が引き継ぎます。" }, more: (n) => `ほか${n}件`,
    kinds: { progress: "作業中", milestone: "進捗を更新", blocked: "リードが確認中", done: "完了確認待ち" },
    followUps: "続けて取り組むとよい作業を提案します。",
  },
  zh: {
    stage: {
      working: "正在进行。", paused: "已暂停。", claimed: "正在确认完成。",
      merged: "已合并。", report: "调查已完成。",
      "review-failed": "审查未通过。", "not-adopted": "决定不采纳。", cancelled: "工作已取消。",
      unknown: "无法确认状态。",
    },
    pr: { pending: "已提交修改，自动检查进行中。尚未合并。", passed: "修改已通过自动检查。尚未合并。", failed: "修改的自动检查失败了。" },
    taskUnknown: "无法确认任务的完成记录。",
    openPr: "修改仍处于打开状态。", reportAttached: "报告附在任务中。",
    mark: "。", join: "", ownerLead: "有一件事需要您处理。",
    takes: { lead: "接下来由负责人跟进。", lane: "接下来由执行者跟进。" }, more: (n) => `等${n}项`,
    kinds: { progress: "进行中", milestone: "进度已更新", blocked: "负责人确认中", done: "等待完成确认" },
    followUps: "建议接下来做这些工作。",
  },
  en: {
    stage: {
      working: "Work is in progress.", paused: "It is paused.", claimed: "Completion is being checked.",
      merged: "Merged.", report: "The investigation is finished.",
      "review-failed": "The review did not pass.", "not-adopted": "It was not adopted.", cancelled: "The work was cancelled.",
      unknown: "Its state could not be read.",
    },
    pr: { pending: "The fix is up and its checks are running. Not merged yet.", passed: "The fix passed its checks. Not merged yet.", failed: "The fix failed its checks." },
    taskUnknown: "The task's completion could not be read back.",
    openPr: "Its pull request is still open.", reportAttached: "The report is attached to the task.",
    mark: ".", join: " ", ownerLead: "There is one thing for you to do.",
    takes: { lead: "The lead takes it from here.", lane: "The lane takes it from here." }, more: (n) => `and ${n} more`,
    kinds: { progress: "Working", milestone: "Progress updated", blocked: "Lead is checking", done: "Waiting for completion check" },
    followUps: "Here is follow-up work worth doing next.",
  },
};

/** The sentence `state` reads as, in `language`. */
export const stateSentence = (state: PostState, language: string | undefined): string => {
  const s = SENTENCES[factLanguage(language)];
  const head = state.stage === "pr-open" ? s.pr[state.checks ?? "pending"] : s.stage[state.stage];
  const extra = [
    ...(state.stage === "cancelled" && state.openPr ? [s.openPr] : []),
    ...((state.stage === "report" || state.stage === "review-failed") && state.reportAttached ? [s.reportAttached] : []),
    ...(state.task === "unknown" && isResultStage(state.stage) ? [s.taskUnknown] : []),
  ];
  return [head, ...extra].join(" ");
};

/** The fixed status line of report kind `kind` in `language`: never the lane's text. */
export const kindStatusText = (kind: StatusKind, language: string | undefined): string => SENTENCES[factLanguage(language)].kinds[kind];

/** How the supervisor finished a lane's task: completed, or concluded not adopted. */
export type TaskFinishOutcome = "done" | "not-adopted";

/**
 * The default room's line about a finished task, in Dori's language (Korean or English), as the result sentence of
 * each outcome: `titled` follows `#<id> <title>: ` and `bare` follows `#<id> ` when the task has no title. `#<id>`
 * stays plain text so the web chat links it to the task.
 */
const TASK_FINISHED: Readonly<Record<"ko" | "en", Readonly<Record<TaskFinishOutcome, { titled: string; bare: string }>>>> = {
  ko: {
    done: { titled: "작업이 끝났습니다.", bare: "작업이 끝났습니다." },
    "not-adopted": { titled: "채택되지 않고 마무리되었습니다.", bare: "작업은 채택되지 않고 마무리되었습니다." },
  },
  en: {
    done: { titled: "finished.", bare: "has been finished." },
    "not-adopted": { titled: "closed without being adopted.", bare: "was closed without being adopted." },
  },
};

/**
 * The one line telling the owner task `task` was finished with `outcome`, in `language` (Korean when it reads as
 * Korean, else English): the number and the title (on one line, clipped to SLOT_MAX) first, then the result, as
 * `#<id> <title>: <result>.`, or `#<id> <result>.` when the task has no title.
 */
export const taskFinishedText = (task: number, title: string | undefined, outcome: TaskFinishOutcome, language: string | undefined): string => {
  const result = TASK_FINISHED[factLanguage(language) === "ko" ? "ko" : "en"][outcome];
  const shown = oneLine(title ?? "", SLOT_MAX);
  return shown ? `#${task} ${shown}: ${result.titled}` : `#${task} ${result.bare}`;
};

/** The status line a published post leaves on its thread: its state sentence's first sentence. */
export const postStatusText = (state: PostState, language: string | undefined): string => {
  const sentence = stateSentence(state, language);
  return sentence.split(/(?<=[.。])\s*/)[0] ?? sentence;
};

/**
 * The summary lane `ctx`'s summary.md gives (LANE_SUMMARY_NAME): its `what:`, `how:` and `result:` lines (keys in any
 * case, a list marker allowed, every other line ignored), or why it gives none: a key missing or empty, a line the
 * public checks refuse (as checkOwnerPost would), or one not written in `language`.
 */
export const parseLaneSummary = (
  text: string, language: string | undefined, ctx: CheckContext = {},
): { readonly summary: PostSummary } | { readonly why: string } => {
  const found: Partial<Record<(typeof SUMMARY_KEYS)[number], string>> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:[-*+]\s+)?(what|how|result)\s*:(.*)$/i.exec(line);
    const key = m?.[1]?.toLowerCase() as (typeof SUMMARY_KEYS)[number] | undefined;
    if (key && found[key] === undefined) found[key] = (m?.[2] ?? "").trim();
  }
  const missing = SUMMARY_KEYS.filter((k) => !found[k]);
  if (missing.length) return { why: `missing or empty ${missing.map((k) => `${k}:`).join(", ")}` };
  const summary: PostSummary = { what: found.what ?? "", how: found.how ?? "", result: found.result ?? "" };
  const problems = SUMMARY_KEYS.flatMap((k) => postSlot(`summary.${k}`, summary[k], ctx, { max: SUMMARY_MAX }));
  if (problems.length) return { why: problemText(problems) };
  const foreign = SUMMARY_KEYS.filter((k) => !writtenIn(summary[k], language));
  if (foreign.length) return { why: `${foreign.join(", ")} not written in the owner's language (${factLanguage(language)})` };
  return { summary };
};

/**
 * The follow-up suggestions lane `ctx`'s summary.md gives: its `follow-up: <work> | <why>` lines (key in any case, a
 * list marker allowed), the first FOLLOW_UPS_MAX kept. A line that is malformed, that the public checks refuse, or that
 * is not written in `language` is dropped, with why in `dropped`. Independent of parseLaneSummary.
 */
export const parseLaneFollowUps = (
  text: string, language: string | undefined, ctx: CheckContext = {},
): { readonly followUps: FollowUp[]; readonly dropped: string[] } => {
  const followUps: FollowUp[] = [];
  const dropped: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:[-*+]\s+)?follow-up\s*:(.*)$/i.exec(line);
    if (!m) continue;
    const value = (m[1] ?? "").trim();
    const bar = value.indexOf(" | ");
    if (bar < 0) {
      dropped.push(`"${value}" is not <work> | <why>`);
      continue;
    }
    const f: FollowUp = { what: value.slice(0, bar).trim(), why: value.slice(bar + 3).trim() };
    const problems = [...postSlot("follow-up.what", f.what, ctx), ...postSlot("follow-up.why", f.why, ctx)];
    if (problems.length) dropped.push(problemText(problems));
    else if (!writtenIn(f.what, language) || !writtenIn(f.why, language)) dropped.push(`"${value}" not written in the owner's language (${factLanguage(language)})`);
    else if (followUps.length >= FOLLOW_UPS_MAX) dropped.push(`"${value}" is past the first ${FOLLOW_UPS_MAX}`);
    else followUps.push(f);
  }
  return { followUps, dropped };
};

/** `text` trimmed, with the language's terminal mark when it ends without one. */
const asSentence = (text: string, s: Sentences): string => {
  const t = text.trim();
  return /[.。!?！？]$/.test(t) ? t : `${t}${s.mark}`;
};

/** A lead-in and the sentence it introduces, as one line. */
const lead = (leadIn: string, text: string, s: Sentences): string => `${leadIn}${s.join}${asSentence(text, s)}`;

/** The next step by `by` as one line: a lead or lane step names who takes it, an automatic one already does. */
const nextLine = (by: NextBy, text: string, s: Sentences): string => (by === "auto" ? asSentence(text, s) : lead(s.takes[by], text, s));

/**
 * `post` as the owner reads it, in sentences with no slot labels: the conclusion (subject and state) first, the summary
 * as one line (result, what, how) when given, a reason line when given, the owner's step only when the owner has one,
 * the next step only when there is one (a lead or lane step says who takes it), the suggested follow-up work under an
 * intro line when given, then a line of links. A part whose value would be "nothing" is left out. Call checkOwnerPost
 * first.
 */
export const renderOwnerPost = (post: OwnerPost, language: string | undefined): string => {
  const s = SENTENCES[factLanguage(language)];
  const state = stateSentence(post.state, language);
  const subject = post.subject.trim();
  const first = post.form === "title" ? `${subject}: ${state}` : `${subject}${/[.。!?！？]$/.test(subject) ? "" : "."} ${state}`;
  const links = post.links.slice(0, MAX_LINKS);
  const rest = post.links.length - links.length;
  const summary = post.summary;
  return [
    first,
    ...(summary ? [(["result", "what", "how"] as const).map((k) => asSentence(summary[k], s)).join(s.join)] : []),
    ...(post.reason ? [post.reason.trim()] : []),
    ...(post.owner?.trim() ? [lead(s.ownerLead, post.owner, s)] : []),
    ...(post.next?.what.trim() ? [nextLine(post.next.by, post.next.what, s)] : []),
    ...(post.followUps?.length ? [s.followUps, ...post.followUps.map((f, i) => `${i + 1}. ${asSentence(f.what, s)}${s.join}${asSentence(f.why, s)}`)] : []),
    ...(links.length ? [`${links.join(" ")}${rest > 0 ? ` ${s.more(rest)}` : ""}`] : []),
  ].join("\n");
};

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
/** The least share of a text's letters in the owner's script: Korean, Japanese and Chinese text mixes in Latin names. */
const OWN_SCRIPT_MIN = 0.3;
/** English text may carry a few foreign letters (a name), not more. */
const LATIN_MIN = 0.9;

/**
 * Whether `text` reads as written in `language` (config ownerLanguage, as factLanguage reads it): the share of its
 * letters in that language's script, ignoring links and code spans. Unset or any other language is English.
 */
export const writtenIn = (text: string, language: string | undefined): boolean => {
  const letters = [...text.replace(/https?:\/\/\S+/g, " ").replace(/`[^`]*`/g, " ")].filter((c) => /\p{L}/u.test(c));
  if (!letters.length) return false;
  const share = (script: RegExp): number => letters.filter((c) => script.test(c)).length / letters.length;
  switch (factLanguage(language)) {
    case "ko": return share(/\p{Script=Hangul}/u) >= OWN_SCRIPT_MIN;
    case "ja": return share(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u) >= OWN_SCRIPT_MIN && letters.some((c) => KANA.test(c));
    case "zh": return share(/\p{Script=Han}/u) >= OWN_SCRIPT_MIN && !letters.some((c) => KANA.test(c));
    case "en": return share(/\p{Script=Latin}/u) >= LATIN_MIN;
  }
};

const TASK_NAME: Readonly<Record<Language, (task: number | undefined) => string>> = {
  ko: (task) => (task === undefined ? "이 작업" : `작업 #${task}`),
  ja: (task) => (task === undefined ? "この作業" : `タスク #${task}`),
  zh: (task) => (task === undefined ? "此任务" : `任务 #${task}`),
  en: (task) => (task === undefined ? "This work" : `Task #${task}`),
};

/**
 * The subject of a post the supervisor writes about lane `lane`: its title when the title passes the public checks and
 * reads in the owner's language, else "Task #N" (its task number) in that language. Always a title-form subject.
 */
export const taskSubject = (lane: { readonly key: string; readonly title?: string; readonly task?: number }, language: string | undefined): string => {
  const title = (lane.title ?? "").trim();
  if (title && title !== lane.key && !slotProblems(title, { laneKeys: [lane.key] }).length && writtenIn(title, language)) return title;
  return TASK_NAME[factLanguage(language)](lane.task);
};

/** The supervisor's fixed next steps, in the owner's language. */
export type FixedNext = "autoMerge" | "checkTask";
const NEXT: Readonly<Record<Language, Readonly<Record<FixedNext, string>>>> = {
  ko: { autoMerge: "리뷰와 병합 조건이 맞으면 수퍼바이저가 병합합니다.", checkTask: "작업 완료 기록을 확인합니다." },
  ja: { autoMerge: "レビューとマージ条件がそろえばスーパーバイザーがマージします。", checkTask: "タスクの完了記録を確認します。" },
  zh: { autoMerge: "审查和合并条件满足后由监督程序合并。", checkTask: "确认任务的完成记录。" },
  en: { autoMerge: "The supervisor merges it once its review and merge conditions hold.", checkTask: "Check the task's completion record." },
};
export const fixedNext = (next: FixedNext, language: string | undefined): string => NEXT[factLanguage(language)][next];


/** The two sandbox facts a lane's thread shows: the lane runs without isolation, or it did not start. */
export type SandboxNotice = "unsandboxed" | "refused";
const SANDBOX: Readonly<Record<Language, Readonly<Record<SandboxNotice, { readonly text: string; readonly lead: string }>>>> = {
  ko: { unsandboxed: { text: "이 작업은 격리 없이 실행 중입니다.", lead: "격리 없이 실행해도 되는지 확인합니다." }, refused: { text: "이 작업은 격리 환경을 준비하지 못해 시작하지 않았습니다.", lead: "실행 환경을 확인합니다." } },
  ja: { unsandboxed: { text: "この作業は隔離なしで実行中です。", lead: "隔離なしで実行してよいか確認します。" }, refused: { text: "この作業は隔離環境を用意できず、開始していません。", lead: "実行環境を確認します。" } },
  zh: { unsandboxed: { text: "此任务正在无隔离运行。", lead: "确认无隔离运行是否可以。" }, refused: { text: "此任务未能准备隔离环境，尚未开始。", lead: "检查运行环境。" } },
  en: { unsandboxed: { text: "This work is running without isolation.", lead: "Check that running it without isolation is fine." }, refused: { text: "This work did not start: its isolation could not be prepared.", lead: "Check the run environment." } },
};

/** A sandbox notice as the owner reads it: the fact first, then the lead's step as a lead next step reads. */
export const sandboxNoticeText = (notice: SandboxNotice, language: string | undefined): string => {
  const lang = factLanguage(language);
  const s = SENTENCES[lang];
  return [SANDBOX[lang][notice].text, nextLine("lead", SANDBOX[lang][notice].lead, s)].join("\n");
};
