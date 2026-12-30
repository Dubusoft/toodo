import { tasksReadIn } from "./lead-wakes.ts";

/**
 * `dori send`'s check that the lead read the tasks its reply speaks about. A reply may give a task's status from a
 * list, but what the task decided, did or left to do comes from its record, so such a reply needs that task's
 * `get_task_context` or `get_task` in the lead's session first.
 */

/** A task reference (#N): not `repo#N`, an HTML entity, or the number of a pull request or issue. */
const TASK_REF = /(?<![\w&/])(?<!(?:\bPR|\bpull request|\bissue|이슈) ?)#(\d+)/gi;
/** Words of a task's status or of what the lead does with it next, which a list or the lead's own action backs. */
const STATUS = /진행 ?중|검토 ?중|리뷰 ?중|대기 ?중|멈[춰췄춘]|일시 ?정지|예정|완료|끝났|끝난|병합|시작(?:했|됐|하겠|할|합니다)|등록|맡겼|확인(?:해 ?보|하겠|한 뒤)|읽어 ?보|살펴 ?보|(?:말씀|알려|답변?) ?드리겠|\b(?:in progress|in review|paused|waiting|planned|done|finished|merged|started|registered|created|queued|(?:check|read|look)ing|(?:will|'ll|let me) (?:check|read|look))\b|進行中|レビュー中|完了|待機中|登録|確認し|进行中|审查中|完成|等待|确认一下|查看/i;
/** Words that give a reason, a decision, a result or what is left: the task's content. */
const CONTENT = /때문|이유|원인|결정|결론|채택|않기로|하기로|기로 (?:했|한|정)|대신|남은|남았|남아|바꿨|바꾸었|고쳤|없앴|해결|구현|\b(?:because|reason|cause|decid\w+|decision|conclu\w+|adopted|instead|remain\w*|left|changed|fixed|removed|implement\w+)\b|理由|原因|決定|結論|採用|残|决定|结论|采用|剩/i;
/** The most characters a status mention has besides its reference; a longer one says more than the status. */
const STATUS_CHARS = 100;

/** What `text` says about each task it names: from the reference to the next one or to the end of its paragraph. */
const mentions = (text: string): { readonly task: number; readonly said: string }[] =>
  text.split(/\n\s*\n/).flatMap((paragraph) => {
    const refs = [...paragraph.matchAll(TASK_REF)];
    return refs.map((ref, i) => ({
      task: Number(ref[1]),
      // A sentence may open before its reference ("the cause is in #12"); that part belongs to the first one.
      said: `${i === 0 ? paragraph.slice(0, ref.index) : ""} ${paragraph.slice(ref.index + ref[0].length, refs[i + 1]?.index)}`.replace(/https?:\/\/\S+/g, "").trim(),
    }));
  });

/** The tasks whose content `text` states, beyond their status, in the order it names them. */
export const tasksStated = (text: string): number[] =>
  [...new Set(mentions(text).filter(({ said }) => said && (CONTENT.test(said) || !STATUS.test(said) || said.length > STATUS_CHARS)).map((m) => m.task))];

/**
 * The refusal of a reply that states the content of tasks the lead session of `sessionFile` has not read, else undefined.
 * No session file, or one that cannot be read: nothing to check against.
 */
export const unreadTaskClaims = (text: string, sessionFile: string | undefined): string | undefined => {
  const stated = tasksStated(text);
  if (!stated.length || !sessionFile) return undefined;
  let read: ReadonlySet<number>;
  try { read = tasksReadIn(sessionFile); } catch (e) {
    if (e instanceof Error && "code" in e) return undefined;
    throw e;
  }
  const unread = stated.filter((task) => !read.has(task));
  if (!unread.length) return undefined;
  return `SEND_TASK_UNREAD ${unread.map((task) => `#${task}`).join(" ")}: nothing was posted. This reply says what ${unread.length > 1 ? "these tasks" : "this task"} decided, did or left, but this session has not read ${unread.length > 1 ? "them" : "it"}. Read ${unread.map((task) => `get_task_context {"id": ${task}}`).join(", ")} (a report in documents with get_task_document), correct the reply against it, saying so when it records no conclusion or reason, and send it again; or name only the task's status`;
};
