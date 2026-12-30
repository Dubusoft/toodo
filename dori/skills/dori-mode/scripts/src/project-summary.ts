import type { ToodoTask } from "./autopilot.ts";
import { oneLine } from "./line-text.ts";
import { openOwnerDecisions } from "./owner-decisions.ts";
import { factLanguage, type Language, taskSubject } from "./owner-post.ts";
import type { ToodoClient } from "./toodo-client.ts";

/*
 * `dori summary`: how each project (toodo workspace) stands, from toodo's tasks and the open owner decisions. One block
 * per workspace with any activity, which the lead sends as its own message: work in progress, in review, done in the
 * last days, blocked, and the decisions that wait on the owner.
 */

/** How many days back `done` reaches by default. */
export const SUMMARY_DAYS = 7;
const DAY_S = 86_400;
/** The most characters of an owner to-do's question. */
const QUESTION_MAX = 200;

export type SummaryItem = { readonly task: number; readonly title: string };
/** Why a task is blocked: an unfinished prerequisite, a wait, a pause, or (in progress) a blocker as its latest note. */
export type BlockedWhy = "prerequisite" | "waiting" | "paused" | "blocker";
export type OwnerTodo = { readonly decision: string; readonly task?: number; readonly question: string };

export type ProjectSummary = {
  /** null: the "Other" block, the owner to-dos of no task toodo has. */
  readonly workspaceId: number | null;
  /** The workspace's name; null when it has none (or for the "Other" block). */
  readonly name: string | null;
  readonly inProgress: readonly SummaryItem[];
  readonly inReview: readonly SummaryItem[];
  readonly done: readonly SummaryItem[];
  readonly blocked: readonly (SummaryItem & { readonly why: BlockedWhy })[];
  readonly ownerTodos: readonly OwnerTodo[];
};

type SummaryReader = Pick<ToodoClient, "tasksWhere" | "tasksByIds" | "workspace">;

/** A prerequisite that no longer holds its dependent back: done and adopted. */
const finished = (t: ToodoTask): boolean => t.status === "done" && t.resolution !== "not_adopted";

/**
 * Why `t` is blocked, or undefined. A prerequisite toodo no longer has (archived or deleted) holds nothing back, as on
 * toodo-server. A blocked in-progress task shows only under blocked.
 */
const blockedWhy = (t: ToodoTask, byId: ReadonlyMap<number, ToodoTask>): BlockedWhy | undefined => {
  if (t.status === "in_progress") return t.notes?.at(-1)?.kind === "blocker" ? "blocker" : undefined;
  if (t.status !== "planned") return undefined;
  if (t.wait !== null) return "waiting";
  if (t.dependsOn.some((id) => { const p = byId.get(id); return p !== undefined && !finished(p); })) return "prerequisite";
  if (t.pausedAt !== null) return "paused";
  return undefined;
};

const item = (t: ToodoTask): SummaryItem => ({ task: t.id, title: t.title });

/**
 * The summary of every workspace (or only `workspace`) with any activity, by workspace id; the "Other" block (open owner
 * decisions of no task toodo has) last, and only without `workspace`. `now` is milliseconds; done means completed within
 * the last `days` days. Owner to-dos are the decisions in state `open`, grouped by their task's workspace.
 */
export const collectProjectSummary = async (
  reader: SummaryReader, stateDir: string, now: number, opts: { readonly days: number; readonly workspace?: number },
): Promise<ProjectSummary[]> => {
  const tasks = (await reader.tasksWhere({
    ...(opts.workspace !== undefined ? { workspaceId: opts.workspace } : {}), statuses: ["planned", "in_progress", "in_review", "done"],
  })).sort((a, b) => a.id - b.id);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const decisions = openOwnerDecisions(stateDir).filter((d) => d.state === "open");
  const outside = [...tasks.filter((t) => t.status === "planned").flatMap((t) => t.dependsOn), ...decisions.flatMap((d) => (d.task !== undefined ? [d.task] : []))]
    .filter((id) => !byId.has(id));
  if (outside.length) for (const t of await reader.tasksByIds(outside)) byId.set(t.id, t);

  const since = now / 1000 - opts.days * DAY_S;
  type Draft = { inProgress: SummaryItem[]; inReview: SummaryItem[]; done: SummaryItem[]; blocked: (SummaryItem & { why: BlockedWhy })[]; ownerTodos: OwnerTodo[] };
  const drafts = new Map<number | null, Draft>();
  const draft = (workspaceId: number | null): Draft => {
    let d = drafts.get(workspaceId);
    if (!d) drafts.set(workspaceId, d = { inProgress: [], inReview: [], done: [], blocked: [], ownerTodos: [] });
    return d;
  };
  for (const t of tasks) {
    const why = blockedWhy(t, byId);
    if (why) draft(t.workspaceId).blocked.push({ ...item(t), why });
    else if (t.status === "in_progress") draft(t.workspaceId).inProgress.push(item(t));
    else if (t.status === "in_review") draft(t.workspaceId).inReview.push(item(t));
    else if (t.status === "done" && t.completedAt !== undefined && t.completedAt >= since) draft(t.workspaceId).done.push(item(t));
  }
  for (const d of decisions) {
    const workspaceId = d.task === undefined ? null : byId.get(d.task)?.workspaceId ?? null;
    if (opts.workspace !== undefined && workspaceId !== opts.workspace) continue;
    draft(workspaceId).ownerTodos.push({ decision: d.id, ...(d.task !== undefined ? { task: d.task } : {}), question: d.question });
  }

  const ids = [...drafts.keys()].filter((id): id is number => id !== null).sort((a, b) => a - b);
  const out: ProjectSummary[] = [];
  for (const id of ids) out.push({ workspaceId: id, name: (await reader.workspace(id))?.name ?? null, ...draft(id) });
  const other = drafts.get(null);
  if (other) out.push({ workspaceId: null, name: null, ...other });
  return out;
};

type SummaryTexts = {
  readonly heading: (name: string) => string;
  readonly unnamed: (id: number) => string;
  readonly inProgress: string;
  readonly inReview: string;
  readonly done: (days: number) => string;
  readonly blocked: string;
  readonly ownerTodos: string;
  readonly why: Readonly<Record<BlockedWhy, string>>;
  readonly other: string;
  readonly more: (n: number) => string;
};

const TEXTS: Readonly<Record<Language, SummaryTexts>> = {
  ko: {
    heading: (name) => `[${name}] 현황`, unnamed: (id) => `워크스페이스 #${id}`,
    inProgress: "진행 중", inReview: "검토 중", done: (days) => `최근 ${days}일 완료`, blocked: "막힘", ownerTodos: "오너 할 일",
    why: { prerequisite: "선행 작업 대기", waiting: "대기 중", paused: "일시 정지", blocker: "차단 보고" },
    other: "기타", more: (n) => `…외 ${n}줄`,
  },
  ja: {
    heading: (name) => `[${name}] の状況`, unnamed: (id) => `ワークスペース #${id}`,
    inProgress: "進行中", inReview: "レビュー中", done: (days) => `直近${days}日の完了`, blocked: "停滞", ownerTodos: "オーナーの対応事項",
    why: { prerequisite: "先行作業待ち", waiting: "待機中", paused: "一時停止", blocker: "ブロッカー報告" },
    other: "その他", more: (n) => `…ほか ${n} 行`,
  },
  zh: {
    heading: (name) => `[${name}] 进展`, unnamed: (id) => `工作区 #${id}`,
    inProgress: "进行中", inReview: "审查中", done: (days) => `最近 ${days} 天完成`, blocked: "受阻", ownerTodos: "负责人待办",
    why: { prerequisite: "等待前置任务", waiting: "等待中", paused: "已暂停", blocker: "已报告阻碍" },
    other: "其他", more: (n) => `…另有 ${n} 行`,
  },
  en: {
    heading: (name) => `[${name}] status`, unnamed: (id) => `Workspace #${id}`,
    inProgress: "In progress", inReview: "In review", done: (days) => `Done in the last ${days} days`, blocked: "Blocked", ownerTodos: "Owner to-dos",
    why: { prerequisite: "waiting on a prerequisite", waiting: "waiting", paused: "paused", blocker: "blocker reported" },
    other: "Other", more: (n) => `…and ${n} more lines`,
  },
};

/** `#N <title>` when the title passes the public checks in the owner's language, else the task's name in it (taskSubject). */
const taskLine = (i: SummaryItem, language: string | undefined): string => {
  const subject = taskSubject({ key: "", title: i.title, task: i.task }, language);
  return subject === i.title.trim() ? `#${i.task} ${subject}` : subject;
};

/** Longest text of one block, sent as one message. */
export const BLOCK_MAX_CHARS = 1900;

/** `lines` joined, cut from the end to at most BLOCK_MAX_CHARS with a line saying how many were left out. */
const capped = (lines: readonly string[], more: (n: number) => string): string => {
  const text = lines.join("\n");
  if (text.length <= BLOCK_MAX_CHARS) return text;
  const kept = [...lines];
  while (kept.length > 1 && [...kept, more(lines.length - kept.length)].join("\n").length > BLOCK_MAX_CHARS) kept.pop();
  return [...kept, more(lines.length - kept.length)].join("\n");
};

/**
 * One text per block, in the owner's language (config ownerLanguage): the heading, then each section that has entries
 * as its label and one `- ` line per entry. A block with no entries is left out. `days` is the window `done` covers.
 */
export const renderProjectSummary = (list: readonly ProjectSummary[], language: string | undefined, days: number): string[] => {
  const t = TEXTS[factLanguage(language)];
  return list.flatMap((p) => {
    const sections: [string, string[]][] = [
      [t.inProgress, p.inProgress.map((i) => taskLine(i, language))],
      [t.inReview, p.inReview.map((i) => taskLine(i, language))],
      [t.done(days), p.done.map((i) => taskLine(i, language))],
      [t.blocked, p.blocked.map((i) => `${taskLine(i, language)} (${t.why[i.why]})`)],
      [t.ownerTodos, p.ownerTodos.map((o) => `${o.task !== undefined ? `#${o.task} ` : ""}${oneLine(o.question, QUESTION_MAX)}`)],
    ];
    const body = sections.filter(([, entries]) => entries.length).flatMap(([label, entries]) => [label, ...entries.map((e) => `- ${e}`)]);
    if (!body.length) return [];
    const heading = p.workspaceId === null ? t.other : t.heading(p.name ?? t.unnamed(p.workspaceId));
    return [capped([heading, ...body], t.more)];
  });
};
