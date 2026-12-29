import { displayZone, zoneLabel } from "./display-time.ts";
import { isRecord } from "./guards.ts";
import { factLanguage, type Language } from "./owner-post.ts";
import { redactSecrets } from "./redact.ts";
import type { Transcript, TranscriptEntry } from "./session-transcript.ts";
import type { LaneDecision } from "./toodo-client.ts";

/*
 * What a recording lane hands in (`record.json`), checked against the transcript it read, and the Toodo text made of
 * it. The check is what keeps a record honest: each statement names the entries it rests on, only the owner's own
 * entries make a decision the owner's, and a pull request, commit or file must appear in the session.
 */

export const RECORD_FILE = "record.json";

/** `owner`: the owner's decision; `approved`: the agent's proposal the owner agreed to; `agent`: its own choice. */
const DECIDERS = ["owner", "approved", "agent"] as const;
type Decider = (typeof DECIDERS)[number];
const TASK_TYPES = ["feat", "fix", "modify", "refactor", "docs", "test", "chore", "rnd"] as const;
type TaskType = (typeof TASK_TYPES)[number];

type Decision = { readonly what: string; readonly why: string | null; readonly by: Decider };

export type Topic = {
  readonly title: string;
  readonly type: TaskType;
  /** The existing task the work belongs to; null makes a new one. */
  readonly task: number | null;
  readonly finished: boolean;
  readonly purpose: string;
  readonly conclusion?: string;
  readonly done: readonly string[];
  readonly decisions: readonly Decision[];
  readonly pulls: readonly string[];
  readonly commits: readonly string[];
  readonly files: readonly string[];
  /** The files of the lane's output folder it made, by their paths there. */
  readonly outputs: readonly string[];
  readonly remaining: readonly string[];
};

const PULL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const TITLE_MAX = 120;

type Check = { readonly transcript: Transcript; readonly tasks: ReadonlySet<number>; readonly outputs?: readonly string[] };

/** A record's topics, what is wrong with their output files, and the files neither a topic nor `scratch` names. */
type Placed = { readonly topics: Topic[]; readonly misplaced: string[]; readonly unplaced: string[] };

/** Gives each of the `listed` output files to the topic that names it, the first one when several do. */
const placeOutputs = (raw: Record<string, unknown>, topics: readonly Topic[], listed: readonly string[]): Placed => {
  const misplaced: string[] = [];
  const owner = new Map<string, number>();
  const placed = topics.map((topic, index): Topic => ({
    ...topic, outputs: topic.outputs.filter((path) => {
      if (!listed.includes(path)) misplaced.push(`topics[${index}].outputs: ${JSON.stringify(path)} is not in the list of files`);
      else if (owner.has(path)) misplaced.push(`topics[${index}].outputs: ${JSON.stringify(path)} belongs to topics[${owner.get(path)}] already; name it in one topic`);
      else { owner.set(path, index); return true; }
      return false;
    }),
  }));
  const scratch = Array.isArray(raw.scratch) ? raw.scratch.filter((v) => typeof v === "string") : [];
  const unplaced = listed.filter((path) => !owner.has(path) && !scratch.some((s) => s === path || (s.endsWith("/") && path.startsWith(s))));
  misplaced.push(...unplaced.map((path) => `the file ${JSON.stringify(path)} is neither in the outputs of a topic nor in scratch`));
  return { topics: placed, misplaced, unplaced };
};

/**
 * Reads and checks `record.json`: its topics, or every problem found, worded for the lane that wrote it. What is wrong
 * with its output files alone comes beside the topics (`misplaced`), as it spoils no text.
 */
export const parseRecord = (text: string, { transcript, tasks, outputs = [] }: Check): Placed | { readonly problems: string[] } => {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { problems: [`${RECORD_FILE} is not JSON`] }; }
  if (!isRecord(raw) || !Array.isArray(raw.topics)) return { problems: [`${RECORD_FILE} needs a "topics" array`] };
  const problems: string[] = [];
  const byId = new Map(transcript.entries.map((entry) => [entry.id, entry]));
  const everything = transcript.entries.map((entry) => entry.text).join("\n");

  const topics = raw.topics.map((value: unknown, index): Topic => {
    const at = `topics[${index}]`;
    const topic = isRecord(value) ? value : {};
    const bad = (what: string): void => { problems.push(`${at}.${what}`); };
    const words = (of: Record<string, unknown>, field: string, where = ""): string => {
      const v = of[field];
      if (typeof v === "string" && v.trim()) return redactSecrets(v.trim());
      bad(`${where}${field} must be text`);
      return "";
    };
    const rows = (field: string): unknown[] => {
      const v = topic[field];
      if (Array.isArray(v)) return v;
      bad(`${field} must be an array`);
      return [];
    };
    const sources = (of: Record<string, unknown>, where: string): TranscriptEntry[] => {
      const ids: unknown[] = Array.isArray(of.sources) ? of.sources : [];
      if (!ids.length) bad(`${where}sources must name the entries it rests on`);
      return ids.flatMap((id) => {
        const entry = typeof id === "string" ? byId.get(id) : undefined;
        if (!entry) bad(`${where}sources: ${JSON.stringify(id)} is no entry of the conversation`);
        return entry ? [entry] : [];
      });
    };
    const found = (field: string, shape: RegExp | undefined, what: string): string[] => rows(field).flatMap((v) => {
      if (typeof v === "string" && v.trim() && (!shape || shape.test(v)) && everything.includes(v)) return [redactSecrets(v)];
      bad(`${field}: ${JSON.stringify(v)} is not ${what} that appears in the conversation as written`);
      return [];
    });
    const type = TASK_TYPES.find((t) => t === topic.type);
    if (!type) bad(`type must be one of ${TASK_TYPES.join(", ")}`);
    const task = topic.task ?? null;
    if (task !== null && !(typeof task === "number" && tasks.has(task))) bad(`task ${JSON.stringify(task)} is not in the task list; use null for work no listed task covers`);
    if (typeof topic.finished !== "boolean") bad("finished must be true or false");
    const title = words(topic, "title").replace(/\s+/g, " ");
    if (title.length > TITLE_MAX) bad(`title is longer than ${TITLE_MAX} characters`);
    const done = rows("done").map((v, i) => {
      const item = isRecord(v) ? v : {};
      sources(item, `done[${i}].`);
      return words(item, "text", `done[${i}].`);
    });
    const decisions = rows("decisions").map((v, i): Decision => {
      const where = `decisions[${i}].`;
      const item = isRecord(v) ? v : {};
      const kinds = new Set(sources(item, where).map((entry) => entry.kind));
      const by = DECIDERS.find((d) => d === item.by);
      const owner = kinds.has("U") || kinds.has("Q");
      if (!by) bad(`${where}by must be one of ${DECIDERS.join(", ")}`);
      else if (by !== "agent" && !owner) bad(`${where}by is ${by}, but no U or Q entry is among its sources; name the owner's own words, or use agent`);
      else if (by === "agent" && owner && !kinds.has("A") && !kinds.has("T")) bad(`${where}by is agent, but only entries of the owner's are among its sources; use owner, or name the agent's own entry`);
      else if (by === "approved" && !kinds.has("A") && !kinds.has("Q")) bad(`${where}by is approved, but no A entry with the agent's proposal is among its sources`);
      return { what: words(item, "what", where), why: item.why === null ? null : words(item, "why", where), by: by ?? "agent" };
    });
    if (!done.length && !decisions.length) bad("done and decisions are both empty; leave the topic out");
    if (topic.finished === true && !done.length) bad("finished is true, but done is empty");
    return {
      title, type: type ?? "chore", task: task as number | null, finished: topic.finished === true, purpose: words(topic, "purpose"), done, decisions,
      ...("conclusion" in topic ? { conclusion: words(topic, "conclusion") } : {}),
      pulls: found("pulls", PULL, "a pull request URL"), commits: found("commits", COMMIT, "a commit hash"), files: found("files", undefined, "a file"),
      outputs: Array.isArray(topic.outputs) ? topic.outputs.filter((v) => typeof v === "string") : [],
      remaining: rows("remaining").flatMap((v) => (typeof v === "string" && v.trim() ? [redactSecrets(v.trim())] : (bad("remaining must hold texts"), []))),
    };
  });
  return problems.length ? { problems } : placeOutputs(raw, topics, outputs);
};

type Words = {
  readonly did: string; readonly results: string; readonly remaining: string; readonly none: string; readonly why: string; readonly unsaid: string;
  readonly by: Readonly<Record<Decider, string>>;
  readonly origin: (lane: string, when: string) => string;
  readonly started: (lane: string) => string; readonly paused: string;
};

const WORDS: Readonly<Record<Language, Words>> = {
  en: {
    did: "What was done", results: "Results", remaining: "What remains", none: "None", why: "Why", unsaid: "the conversation does not say",
    by: { owner: "Decided by the owner", approved: "Proposed by the agent, approved by the owner", agent: "Decided by the agent" },
    origin: (lane, when) => `Recorded from the conversation of lane \`${lane}\`${when && ` (${when})`}. Open work on this task shows it.`,
    started: (lane) => `The owner worked on it directly in lane ${lane}`, paused: "The lane ended with work left",
  },
  ko: {
    did: "한 일", results: "결과물", remaining: "남은 일", none: "없음", why: "이유", unsaid: "대화에 나오지 않음",
    by: { owner: "오너가 정함", approved: "에이전트가 제안하고 오너가 승인함", agent: "에이전트가 스스로 정함" },
    origin: (lane, when) => `레인 \`${lane}\`의 대화에서 기록했습니다${when && ` (${when})`}. 이 태스크의 작업 열기에서 원래 대화를 볼 수 있습니다.`,
    started: (lane) => `오너가 레인 ${lane}에서 직접 작업함`, paused: "남은 일이 있는 채로 레인이 끝남",
  },
  ja: {
    did: "行った作業", results: "成果物", remaining: "残りの作業", none: "なし", why: "理由", unsaid: "会話には出てきません",
    by: { owner: "オーナーが決定", approved: "エージェントが提案し、オーナーが承認", agent: "エージェントが自ら決定" },
    origin: (lane, when) => `レーン \`${lane}\` の会話から記録しました${when && `(${when})`}。このタスクの作業を開くと元の会話を見られます。`,
    started: (lane) => `オーナーがレーン ${lane} で直接作業`, paused: "作業が残ったままレーンが終了",
  },
  zh: {
    did: "完成的工作", results: "成果", remaining: "剩余工作", none: "无", why: "原因", unsaid: "对话中没有说明",
    by: { owner: "由所有者决定", approved: "由代理提出并经所有者同意", agent: "由代理自行决定" },
    origin: (lane, when) => `根据通道 \`${lane}\` 的对话记录${when && `(${when})`}。在此任务中打开工作即可查看原对话。`,
    started: (lane) => `所有者在通道 ${lane} 中直接工作`, paused: "通道结束时仍有剩余工作",
  },
};

/** The Toodo text of one topic: its note, one decision note per decision, and the reasons of its status moves. */
export type TopicText = {
  readonly note: string; readonly conclusion?: string;
  /** A text alone is a decision of a record stored by an older dori. */
  readonly decisions: readonly (LaneDecision | string)[];
  readonly started: string; readonly paused: string;
};

const when = ({ entries }: Transcript, zone: string): string => {
  const times = entries.flatMap((entry) => (entry.at === undefined ? [] : [entry.at]));
  if (!times.length) return "";
  const shown = (ms: number): string => new Intl.DateTimeFormat("sv-SE", { timeZone: displayZone(zone), dateStyle: "short", timeStyle: "short" }).format(ms);
  const [first, last] = [times[0]!, times.at(-1)!];
  return `${shown(first)} - ${shown(last)} ${zoneLabel(zone, last)}`;
};

export const topicText = (
  topic: Topic, lane: string, transcript: Transcript, config: { readonly ownerLanguage?: string; readonly displayTimeZone: string },
): TopicText => {
  const w = WORDS[factLanguage(config.ownerLanguage)];
  const list = (items: readonly string[]): string => (items.length ? items.map((item) => `- ${item}`).join("\n") : `- ${w.none}`);
  const files = [...topic.files, ...topic.outputs.filter((path) => !topic.files.some((file) => file === path || file.endsWith(`/${path}`)))];
  const results = [...topic.pulls, ...topic.commits.map((sha) => `\`${sha}\``), ...files.map((file) => `\`${file}\``)];
  return {
    ...(topic.conclusion ? { conclusion: topic.conclusion } : {}),
    note: [
      `### ${w.did}`, list(topic.done), `### ${w.results}`, list(results), `### ${w.remaining}`, list(topic.remaining),
      w.origin(lane, when(transcript, config.displayTimeZone)),
    ].join("\n\n"),
    decisions: topic.decisions.map((d): LaneDecision => {
      const text = `${d.what}\n\n${w.why}: ${d.why ?? w.unsaid}`;
      const signed = `**${w.by[d.by]}**: ${text}`;
      // Toodo knows owner and agent only: that the owner approved a proposal of the agent's stays in the text.
      return d.by === "approved" ? { text: signed, decidedBy: "owner", signed } : { text, decidedBy: d.by, signed };
    }),
    started: w.started(lane), paused: w.paused,
  };
};
