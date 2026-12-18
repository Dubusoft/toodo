import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { AUTO_RETRY_LIMIT, LANE_DONE_EVENT, LANE_FAILED_EVENT } from "./autopilot.ts";
import { pullRequestRef } from "./lane-toodo.ts";
import type { Lane } from "./registry.ts";
import type { ToodoClient, ToodoTaskRecord, ToodoWriter } from "./toodo-client.ts";
import { TOODO_DEFAULT_ROOM, type ToodoChat } from "./messenger/toodo-chat.ts";
import { errLine, oneLine } from "./line-text.ts";
import {
  checkNote, fixedNext, type FollowUp, leakProblems, type OwnerPost, renderOwnerPost, type TaskFinishOutcome, type TaskState, taskFinishedText,
  taskSubject,
} from "./owner-post.ts";
import { mergeAnchor as shaAnchor } from "./owner-post-store.ts";

export { factLanguage } from "./owner-post.ts";

/**
 * The follow-up of a lane that closed after its PR merged, done by the supervisor instead of the lead: the lane's Toodo
 * task (`dori launch --task`) gets every pending manual criterion checked with the merge as evidence and is completed
 * with a note naming the PR and its merge SHA (ToodoWriter reads every write back), then the lane's last report gets
 * the merge appended as one fixed fact line (mergeFactLine). The close line then carries `toodo=done` and, after a claim
 * the lead already took, is digest (event-policy.ts). A merged lane with no task gets the same line with no Toodo part
 * (`MERGE_FACT <key> ...`, digest); its close stays `toodo=no-task`. So does a lane whose task toodo refused or did not
 * confirm: the merge is appended without the Toodo part and the task is left to the lead (`toodo=failed`). With no merge
 * read back nothing is appended and the task is left to the lead.
 *
 * An autopilot lane's close is told the same way: its AUTOPILOT_LANE_DONE is rewritten `toodo=done` (digest) once the
 * supervisor completed the task (finishedOutcome). A repo-less autopilot lane has no PR, nor has a repo lane that closed
 * on its report (work with no PR to make, its `report.md` installed; done-flow.ts): the report its claim installed is the
 * evidence, criterion by criterion (reportFinish). Each pending manual criterion is checked only when the report cites it
 * (criterionEvidence: a list item, table row or heading section with the criterion's wording and a result beside it); the
 * task is completed only when every one was cited, otherwise the cited ones stay checked, the rest stay pending and the
 * task is left to the lead (`toodo=failed`). A file installed beside the report that declares a gate verdict other than
 * PASS (its first line `VERDICT: <V>`) checks and completes nothing (`toodo=failed`). An autopilot lane that closed not adopted (no PR, its `not-adopted.md`
 * installed; done-flow.ts) has its task concluded `not_adopted` with that conclusion as the note (notAdoptedFinish), and
 * its AUTOPILOT_LANE_DONE is rewritten `toodo=not-adopted` (digest). An autopilot task the supervisor did not finish, or whose lane closed
 * cancelled, gets a blocker note (taskBlocker, read back) and its one failure line says so; a cancelled lane's task is
 * then paused back to planned, so autopilot relaunches it once its contract changes. done-flow.ts marks the launch
 * attempt (autopilot.ts markLaneToodo) so the task is written to and told about once.
 * A supervisor close stays pending through task follow-up and outcome handoff, so the watcher resumes both even if
 * the lane is already closed. A settled launch attempt supplies the outcome again without another ledger write.
 */

/** A lane PR read back merged: its merge SHA and base, as CI_MERGED / MERGE_VERIFIED report them. */
export type LaneMerge = { readonly repo: string; readonly number: number; readonly url: string; readonly base: string; readonly sha: string };

/**
 * What a close says about its task, as `toodo=<tag>` on the close line: `done` (completed and read back; the report was
 * appended, or there was nothing it could be appended to without a new post; or the task already reads done and
 * completed, with or without a merge read back), `append-failed` (completed, the append failed), `failed` (not completed),
 * `unmerged` (no merge read back and the task not read done, so not completed), `no-task`, `not-adopted` (concluded
 * not adopted and read back, or it already read done).
 */
export type TaskFinishTag = "done" | "append-failed" | "failed" | "unmerged" | "no-task" | "not-adopted";
export type TaskFinish = { readonly tag: TaskFinishTag; readonly lines: readonly string[] };

/** How an append ended: `appended`, or `skipped` with why (a closed thread, no report message, too long). Throws on a failed edit. */
export type AppendOutcome = { readonly appended: true; readonly message: string } | { readonly appended: false; readonly why: string };

export type TaskFinisherDeps = {
  readonly writer: Pick<ToodoWriter, "read" | "checkCriterion" | "completeTask" | "concludeNotAdopted">;
  /** Posts `post`, the follow-up of `lane`'s outcome, into its task thread as the fact `anchor` names (lane-toodo.ts publishOwnerPost). */
  readonly append: (lane: Lane, post: OwnerPost, anchor: string) => Promise<AppendOutcome>;
  /** Attaches the lane's report to its task and says whether the task now has it (lane-toodo.ts attachLaneOutput). */
  readonly attachReport?: (lane: Lane) => Promise<boolean>;
  /** The owner's language (config ownerLanguage), read at each finish so a config reload applies. */
  readonly language?: () => string | undefined;
  /** The summary lines lane `lane` wrote for the owner (lane-toodo.ts laneSummary), shown in each follow-up and its note. */
  readonly summary?: (lane: Lane) => OwnerPost["summary"];
  /** The follow-up work lane `lane` suggested (lane-toodo.ts laneFollowUps), shown in each follow-up for the owner to approve. */
  readonly followUps?: (lane: Lane) => readonly FollowUp[];
};

/**
 * The merges of a closed lane (done-flow.ts laneMerges), or why none was read back; for a repo-less autopilot lane, the
 * lead-host path of the report its claim installed (done-flow.ts laneReport), whose text is the criteria's evidence (also
 * for a repo lane closed on its report); for an
 * autopilot lane closed not adopted, the lead-host path of the `not-adopted.md` its claim installed.
 */
export type LaneMergeRead =
  | { readonly merges: readonly LaneMerge[] } | { readonly report: string } | { readonly notAdopted: string }
  | { readonly why: string };

/** `task` is undefined for a lane with no Toodo task: only the merge fact line is appended. */
export type TaskFinisher = (lane: Lane, task: number | undefined, read: LaneMergeRead) => Promise<TaskFinish>;


type FinishPost = Pick<OwnerPost, "state" | "links" | "next">;

/**
 * A follow-up post of lane `lane` in the owner's language: its task as the subject, the lane's summary lines when it
 * wrote ones that pass, its follow-up suggestions when it made any, nothing for the owner to do.
 */
const finishPost = (deps: TaskFinisherDeps, lane: Lane, post: FinishPost): OwnerPost => {
  const summary = deps.summary?.(lane);
  const followUps = deps.followUps?.(lane) ?? [];
  return {
    subject: taskSubject(lane, deps.language?.()), form: "title", owner: null, ...post, ...(summary ? { summary } : {}),
    ...(followUps.length ? { followUps } : {}),
  };
};

/** The end of a fact line whose follow-up `post` carries suggestions: ` follow-ups=<n>`, so the lead opens one card each. */
const followUpsTag = (post: OwnerPost): string => (post.followUps?.length ? ` follow-ups=${post.followUps.length}` : "");

/**
 * The follow-up of a merge, with no judgment in it: the PRs as links, merged, and the task done when the supervisor
 * completed it (or read it done). A task whose completion could not be confirmed is unknown, and checking it is the lead's.
 */
export const mergePost = (deps: TaskFinisherDeps, lane: Lane, merges: readonly LaneMerge[], task: TaskState): OwnerPost =>
  finishPost(deps, lane, {
    state: { stage: "merged", task }, links: merges.map((m) => m.url),
    next: task === "unknown" ? { by: "lead", what: fixedNext("checkTask", deps.language?.()) } : null,
  });

/** The fact a merge follow-up is: the merge commits of its PRs. */
const mergeAnchor = (merges: readonly LaneMerge[]): string => shaAnchor(merges.map((m) => m.sha));

const appendedText = (appended: AppendOutcome): string => appended.appended ? `appended (${appended.message})` : `not appended: ${appended.why}`;

/** The lead's fallback for a follow-up the supervisor could not post: `dori reported` posts it from the lane's records. */
const appendYourself = (lane: Lane): string => `dori reported ${lane.key} --text SUBJECT --owner none --next none`;

/**
 * Appends the merge fact line with no Toodo part (a lane with no task, or one whose task the supervisor did not complete)
 * and says how it ended as a `MERGE_FACT <key> ...` line (digest). Never throws.
 */
const appendMergeFact = async (deps: TaskFinisherDeps, lane: Lane, merges: readonly LaneMerge[], task: TaskState = "open"): Promise<string> => {
  const head = `MERGE_FACT ${lane.key} ${merges.map((m) => `${m.url} merge=${m.sha}`).join(" ")}`;
  if (lane.task === undefined) return `${head}; report not appended: the lane has no Toodo task`;
  const post = mergePost(deps, lane, merges, task);
  try {
    return `${head}; report ${appendedText(await deps.append(lane, post, mergeAnchor(merges)))}${followUpsTag(post)}`;
  } catch (e) {
    return `${head}; report not appended: ${errLine(e)}; append it with ${appendYourself(lane)}${followUpsTag(post)}`;
  }
};

/**
 * Records why an autopilot lane's task was not finished, as a blocker note; with `pause` (a cancelled lane, its attempt
 * settled failed) it then pauses the task back to planned. Returns what to say about it (never throws).
 */
export type TaskBlocker = (lane: Lane, task: number, why: string, pause?: boolean) => Promise<string>;

/**
 * The blocker note is the same text for the same lane and reason, so a repeated write finds it and sends nothing
 * (ToodoWriter.reportBlocker). With `pause` the task is paused after the note (ToodoWriter.pause: already written when it
 * reads planned), so autopilot retries it by itself once its description, refs or criteria change (autopilot.ts
 * ledgerState, up to AUTO_RETRY_LIMIT attempts); otherwise the owner decides. Without `pause` the task's status stays.
 */
export const taskBlocker = (writer: Pick<ToodoWriter, "reportBlocker" | "pause">): TaskBlocker => async (lane, task, why, pause) => {
  const next = pause
    ? `Autopilot retries it by itself once this task's description, refs or criteria change (up to ${AUTO_RETRY_LIMIT} attempts since the last re-arm); otherwise the owner decides whether to fix, drop or retry it.`
    : "Autopilot does not launch it again; the lead decides whether to fix, drop or retry it.";
  // The note is the task's record: the lane is its `lane:` ref, and a reason carrying an execution detail stays with the lead.
  const reason = leakProblems(why).length ? "the lead has the details" : oneLine(why, 500);
  const note = `This task's autopilot run ended without finishing it: ${reason}. ${next}`;
  let said: string;
  try {
    await writer.reportBlocker(task, note);
    said = `blocker recorded on toodo task #${task}`;
  } catch (e) {
    return `blocker not recorded on toodo task #${task}: ${errLine(e)}`;
  }
  if (!pause) return said;
  try {
    await writer.pause(task, `autopilot lane ${lane.key} was cancelled`);
    return `${said}; task paused`;
  } catch (e) {
    return `${said}; task not paused: ${errLine(e)}`;
  }
};

/** Tags whose task the supervisor finished (completed, or concluded not adopted) and read back. */
export const taskCompleted = (finish: TaskFinish | undefined): boolean => finish?.tag === "done" || finish?.tag === "append-failed" || finish?.tag === "not-adopted";

/** Posts the Toodo chat default room's one line about task `task`, which the supervisor finished with `outcome`. */
export type TaskFinishedNotice = (task: number, outcome: TaskFinishOutcome) => Promise<void>;

export type TaskFinishedNoticeDeps = {
  readonly chat: () => Pick<ToodoChat, "reply" | "capabilities">;
  /** Reads the Toodo app's language and the task's title. */
  readonly client: Pick<ToodoClient, "appLanguage" | "task">;
  /** The owner's language (config ownerLanguage), the line's language while the app's is unset or unreadable. */
  readonly language: () => string | undefined;
};

/**
 * The supervisor's notice of a finished task in the default room (owner-post.ts taskFinishedText), apart from the
 * result post in the task's own thread. A server whose chat takes `effectKey` gets `task-finished:<task>`, so a notice
 * replayed after a crash before the task's mark is written stays one message; an older server gets the post unkeyed,
 * and the mark alone keeps a resumed close from posting again. A failed post throws to the caller.
 */
export const taskFinishedNotice = (deps: TaskFinishedNoticeDeps): TaskFinishedNotice => async (task, outcome) => {
  const [appLanguage, title] = await Promise.all([
    // An unset or unreadable app language (an older server too) leaves the owner's language to pick.
    deps.client.appLanguage().catch(() => null),
    // Without its title the line names the task by number only.
    deps.client.task(task).then((t) => t?.title, () => undefined),
  ]);
  const chat = deps.chat();
  const effectKey = (await chat.capabilities()).effectKey ? `task-finished:${task}` : undefined;
  const text = taskFinishedText(task, title, outcome, appLanguage ?? deps.language());
  await chat.reply(TOODO_DEFAULT_ROOM, text, [], [], [], false, undefined, effectKey);
};

/**
 * An autopilot outcome line after its lane's task follow-up: AUTOPILOT_LANE_DONE asks the lead to complete the task only
 * while the supervisor has not (`toodo=done` otherwise, which is digest). Any other line is returned as is.
 */
export const finishedOutcome = (line: string, finish: TaskFinish | undefined): string => {
  if (!line.startsWith(`${LANE_DONE_EVENT} `) || !taskCompleted(finish)) return line;
  return finish?.tag === "not-adopted"
    ? line.replace(/: complete toodo task (#\d+)$/, " toodo=not-adopted: toodo task $1 concluded not adopted and read back by the supervisor")
    : line.replace(/: complete toodo task (#\d+)$/, " toodo=done: toodo task $1 completed and read back by the supervisor");
};

/** An AUTOPILOT_LANE_FAILED line with what was recorded on its task (`said`, from TaskBlocker) and `toodo=blocked`. */
export const blockedOutcome = (line: string, said: string): string =>
  line.startsWith(`${LANE_FAILED_EVENT} `) ? line.replace(/: tell the owner; /, ` toodo=blocked: ${said}; tell the owner; `) : line;

export const notCompletedLine = (lane: Lane, task: number, why: string): string =>
  `TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} ${oneLine(why, 200)}; finish it yourself (complete_task with the PR and its merge SHA, then ${appendYourself(lane)})`;

/**
 * A close with no merge read back (no PR of the lane, or one not read merged) completes nothing. Its task is read first:
 * one the lead already finished (done, completed) needs no follow-up, so the close says `toodo=done` with no line;
 * otherwise, or when the read fails, the lead is told to finish it.
 */
const unmergedFinish = async (writer: Pick<ToodoWriter, "read">, lane: Lane, task: number, why: string): Promise<TaskFinish> => {
  let unread = "";
  try {
    const record = await writer.read(task);
    if (record.status === "done" && record.resolution === "completed") return { tag: "done", lines: [] };
  } catch (e) {
    unread = `; the task could not be read: ${errLine(e)}`;
  }
  return { tag: "unmerged", lines: [notCompletedLine(lane, task, `no merge read back: ${why}${unread}`)] };
};

/** The evidence a report gives for one criterion is clipped to this many characters. */
const EVIDENCE_MAX = 400;
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s+/;
const HEADING = /^(#{1,6})\s/;
const LETTER = /[\p{L}\p{N}]/u;

/**
 * Text as compared for a citation: NFKC, lower case, each line without its list marker, number or checkbox, markdown
 * marks and `(manual)` / `(url)` kind tags dropped, whitespace collapsed.
 */
const citationText = (text: string): string => text.normalize("NFKC").toLowerCase().split(/\r?\n/)
  .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/^\s*\[[ x]\]\s*/, ""))
  .join(" ").replace(/\((?:manual|url)\)/g, "").replace(/[*_`#>|[\]]/g, "").replace(/\s+/g, " ").trim();

/** Whether citation text `text` holds `wanted` and something more than it: a result, not a bare restatement. */
const saysMore = (text: string, wanted: string): boolean => {
  const at = text.indexOf(wanted);
  return at >= 0 && LETTER.test(text.slice(0, at) + text.slice(at + wanted.length));
};

/**
 * A report's blocks: each top-level list item (an unindented `-`, `*`, `+`, `1.` or `1)` line with the lines under it,
 * up to the next top-level item, heading or blank line), each table row, and each heading's section (up to the next
 * heading of the same or a higher level; its body leaves out the headings under it).
 */
const reportBlocks = (report: string): { readonly items: string[]; readonly sections: { readonly heading: string; readonly body: string }[] } => {
  const lines = report.split(/\r?\n/);
  const items: string[][] = [];
  const sections: { heading: string; body: string }[] = [];
  let item: string[] | undefined;
  for (const [i, line] of lines.entries()) {
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 0;
      const end = lines.findIndex((l, j) => j > i && (HEADING.exec(l)?.[1]?.length ?? Infinity) <= level);
      sections.push({ heading: line, body: lines.slice(i + 1, end < 0 ? undefined : end).filter((l) => !HEADING.test(l)).join("\n") });
      item = undefined;
    } else if (/^\s*\|/.test(line)) {
      items.push([line]);
      item = undefined;
    } else if (!line.trim()) {
      item = undefined;
    } else if (LIST_ITEM.test(line)) {
      item = [line];
      items.push(item);
    } else {
      item?.push(line);
    }
  }
  return { items: items.map((b) => b.join("\n")), sections };
};

/**
 * The block of `reportText` that gives evidence for the criterion `criterionText`, as one line, or undefined: the first
 * list item or table row holding the criterion's wording with a result beside it, else the first heading section with
 * the wording in its heading or body and a result in its body (a heading line is never the result). Both sides are
 * compared as citationText; a criterion shorter than four characters there is never cited.
 */
export const criterionEvidence = (reportText: string, criterionText: string): string | undefined => {
  const wanted = citationText(criterionText);
  if (wanted.length < 4) return undefined;
  const { items, sections } = reportBlocks(reportText);
  const item = items.find((b) => saysMore(citationText(b), wanted));
  if (item !== undefined) return oneLine(item, EVIDENCE_MAX);
  const section = sections.find(({ heading, body }) => {
    const text = citationText(body);
    return text.includes(wanted) ? saysMore(text, wanted) : citationText(heading).includes(wanted) && LETTER.test(text);
  });
  return section && oneLine(`${section.heading}\n${section.body}`, EVIDENCE_MAX);
};

/**
 * What a close with no PR finishes its task on: each pending manual criterion's evidence (undefined: not cited, left
 * pending for the lead), what a line says has none, the completion note, the line's head, and the lead's fallback.
 */
type NoPrCompletion = {
  readonly evidence: (criterion: string) => string | undefined;
  /** Reads what the evidence needs for these pending criteria, before any is checked. */
  readonly prepare?: (criteria: readonly string[]) => Promise<void>;
  readonly uncited: string;
  readonly note: string;
  /** The follow-up the task's completion posts. */
  readonly post: OwnerPost;
  readonly anchor: string;
  readonly head: string;
  readonly yourself: string;
};

type Criterion = ToodoTaskRecord["criteria"][number];

/** Criteria as `#<id> "<text>"`, clipped so a line naming them stays bounded. */
const criteriaList = (criteria: readonly Criterion[]): string => oneLine(criteria.map((c) => `#${c.id} "${oneLine(c.text, 60)}"`).join(", "), 300);

/**
 * A lane closed with no PR (on its installed report, or the close of the lane its task was opened for): each pending
 * manual criterion its evidence cites is checked with that evidence. When every one was cited the task is completed,
 * then its report gets the task-done fact line (no merge part); otherwise it is not completed and the lead checks the
 * rest.
 */
const noPrFinish = async (deps: TaskFinisherDeps, lane: Lane, task: number, done: NoPrCompletion): Promise<TaskFinish> => {
  const uncited: Criterion[] = [];
  let checked = 0;
  try {
    const record = await deps.writer.read(task);
    await done.prepare?.(record.criteria.filter((c) => c.kind === "manual" && c.state !== "met").map((c) => c.text));
    for (const criterion of record.criteria) {
      if (criterion.kind !== "manual" || criterion.state === "met") continue;
      const evidence = done.evidence(criterion.text);
      if (evidence === undefined) {
        uncited.push(criterion);
      } else {
        await deps.writer.checkCriterion(task, criterion.id, evidence);
        checked += 1;
      }
    }
    if (!uncited.length) await deps.writer.completeTask(task, { note: done.note });
  } catch (e) {
    return { tag: "failed", lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} toodo: ${errLine(e)}; finish it yourself (${done.yourself})`] };
  }
  if (uncited.length) {
    const rest = checked ? "; the cited ones were checked; the lead checks the rest" : "; the lead checks them";
    return { tag: "failed", lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} ${done.uncited} for manual criteria ${criteriaList(uncited)}${rest} with check_criterion and evidence, then completes the task`] };
  }
  const head = done.head;
  try {
    return { tag: "done", lines: [`${head}; report ${appendedText(await deps.append(lane, done.post, done.anchor))}${followUpsTag(done.post)}`] };
  } catch (e) {
    return { tag: "append-failed", lines: [`${head}; report not appended: ${errLine(e)}; append it with ${appendYourself(lane)}${followUpsTag(done.post)}`] };
  }
};

/** The first installed file beside `report` (report.md included) whose first non-empty line declares a `VERDICT:` other than PASS. Unreadable files are skipped. */
export const failedVerdict = (report: string): { readonly file: string; readonly verdict: string } | undefined => {
  const dir = dirname(report);
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith(".")).map((e) => e.name).sort();
  } catch {
    return undefined;
  }
  for (const name of names) {
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    const first = (text.split("\n").map((l) => l.trim()).find(Boolean) ?? "").replace(/^[#\s*_]+/, "");
    const m = /^VERDICT:[\s*_]*(\S+)/i.exec(first);
    const verdict = m?.[1]?.replace(/\W+$/, "").toUpperCase();
    if (verdict && verdict !== "PASS") return { file: join(dir, name), verdict };
  }
  return undefined;
};

/**
 * A lane closed with its report installed and no PR (repo-less, or a repo lane closed on its report).
 * A file installed beside the report whose first line is a `VERDICT:` other than PASS blocks completion: no criterion is
 * checked and the task is left to the lead. Otherwise each pending manual criterion the report cites (criterionEvidence)
 * is checked with that block as evidence, and the task is completed only when the report cites every one.
 */
const reportFinish = (deps: TaskFinisherDeps, lane: Lane, task: number, report: string): Promise<TaskFinish> => {
  const failed = failedVerdict(report);
  if (failed) {
    const why = `${failed.file} says VERDICT: ${failed.verdict}; criteria not checked`;
    return Promise.resolve({ tag: "failed", lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} ${oneLine(why, 200)}; the lead decides: re-review the task, or conclude it (conclude_task)`] });
  }
  return reportCompletion(deps, lane, task, report);
};

/** The evidence a criterion gets when the block its report cites carries execution details: the report itself, attached to the task. */
const REPORT_EVIDENCE = "Evidence is in the lane's report (report.md) attached to this task.";

const reportCompletion = (deps: TaskFinisherDeps, lane: Lane, task: number, report: string): Promise<TaskFinish> => {
  let text = "";
  try {
    text = readFileSync(report, "utf8");
  } catch {
    // An unreadable report cites nothing: no criterion is checked and the task is left to the lead.
  }
  const post = finishPost(deps, lane, { state: { stage: "report", task: "done" }, links: [], next: null });
  // A cited block the task shows as is must pass the public checks; otherwise the attached report is the evidence.
  const attached = deps.attachReport ? deps.attachReport(lane).catch(() => false) : Promise.resolve(false);
  const cited = new Map<string, string | undefined>();
  return noPrFinish(deps, lane, task, {
    evidence: (criterion) => cited.get(criterion),
    prepare: async (criteria) => {
      const has = await attached;
      for (const criterion of criteria) {
        const block = criterionEvidence(text, criterion);
        cited.set(criterion, block === undefined ? undefined : !checkNote(block, { laneKeys: [lane.key] }).length ? block : has ? REPORT_EVIDENCE : undefined);
      }
    },
    uncited: `report ${report} gives no evidence the task can show`,
    note: renderOwnerPost(post, deps.language?.()),
    post,
    anchor: "report",
    head: `TOODO_TASK_COMPLETED ${lane.key} #${task} report=${report}`,
    yourself: `complete_task with the report ${report}`,
  });
};

/** The conclusion text kept in the task's note, capped so a long file still fits one toodo note. */
const CONCLUSION_MAX = 4000;

/**
 * An autopilot lane closed not adopted: its task is concluded `not_adopted` with the lane's conclusion as the note, then
 * its report gets the not-adopted fact line. A task already done (the lead finished it first) is left as it is.
 */
const notAdoptedPost = (deps: TaskFinisherDeps, lane: Lane): OwnerPost =>
  finishPost(deps, lane, { state: { stage: "not-adopted", task: "done" }, links: [], next: null });

const notAdoptedFinish = async (deps: TaskFinisherDeps, lane: Lane, task: number, file: string): Promise<TaskFinish> => {
  const head = `TOODO_TASK_NOT_ADOPTED ${lane.key} #${task} conclusion=${file}`;
  const post = notAdoptedPost(deps, lane);
  try {
    const record = await deps.writer.read(task);
    if (record.status === "done") return { tag: record.resolution === "not_adopted" ? "not-adopted" : "done", lines: [] };
    const text = readFileSync(file, "utf8").trim();
    const conclusion = text.length > CONCLUSION_MAX ? `${text.slice(0, CONCLUSION_MAX - 1)}…` : text;
    // The lane's conclusion is the note when the task can show it; the rendered outcome always follows it.
    const shown = conclusion && !checkNote(conclusion, { laneKeys: [lane.key] }).length ? conclusion : "";
    await deps.writer.concludeNotAdopted(task, [shown, renderOwnerPost(post, deps.language?.())].filter(Boolean).join("\n\n"));
  } catch (e) {
    return { tag: "failed", lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} toodo: ${errLine(e)}; finish it yourself (conclude_task not_adopted with the conclusion ${file})`] };
  }
  try {
    return { tag: "not-adopted", lines: [`${head}; report ${appendedText(await deps.append(lane, post, "not-adopted"))}${followUpsTag(post)}`] };
  } catch (e) {
    return { tag: "not-adopted", lines: [`${head}; report not appended: ${errLine(e)}; append it with ${appendYourself(lane)}${followUpsTag(post)}`] };
  }
};

/**
 * A criterion that asks for a check on a real device or a real screen (Korean or English). A merge shows no such check,
 * so the merge path leaves it to the lead.
 */
const REAL_DEVICE = /실\s*기기|실\s*단말|실\s*화면|실제\s*(?:기기|폰|단말|화면)|real[\s-]+(?:device|screen)|physical[\s-]+device|on[\s-]device/i;

export const needsRealDevice = (text: string): boolean => REAL_DEVICE.test(text);

export const taskFinisher = (deps: TaskFinisherDeps): TaskFinisher => async (lane, task, read) => {
  if (task === undefined) return "merges" in read ? { tag: "no-task", lines: [await appendMergeFact(deps, lane, read.merges)] } : { tag: "no-task", lines: [] };
  if ("report" in read) return reportFinish(deps, lane, task, read.report);
  if ("notAdopted" in read) return notAdoptedFinish(deps, lane, task, read.notAdopted);
  if ("why" in read) return unmergedFinish(deps.writer, lane, task, read.why);
  const { merges } = read;
  const post = mergePost(deps, lane, merges, "done");
  try {
    const record = await deps.writer.read(task);
    // The lead already completed it (with its own refs): toodo refuses to complete a done task, and nothing is left to do
    // but append the merge, without the Toodo part since the supervisor did not complete it.
    if (record.status === "done" && record.resolution === "completed") return { tag: "done", lines: [await appendMergeFact(deps, lane, merges, "done")] };
    // The task shows its evidence and note: the PRs read back merged, no commit or lane key (those stay in the refs).
    const evidence = `Merged: ${merges.map((m) => m.url).join(", ")} (read back merged when the lane closed)`;
    const unshown: Criterion[] = [];
    for (const criterion of record.criteria) {
      // A URL criterion is checked by toodo itself when the task completes.
      if (criterion.kind !== "manual" || criterion.state === "met") continue;
      if (needsRealDevice(criterion.text)) unshown.push(criterion);
      else await deps.writer.checkCriterion(task, criterion.id, evidence);
    }
    if (unshown.length) {
      // The merge does not show a real-device check: the task stays open for the lead (its PR refs are not recorded, as no
      // writer method adds refs without completing).
      return { tag: "failed", lines: [notCompletedLine(lane, task, `the merge does not show the real-device criteria ${criteriaList(unshown)}; check them with check_criterion and real-device evidence, then complete the task`), await appendMergeFact(deps, lane, merges, "unknown")] };
    }
    await deps.writer.completeTask(task, { note: renderOwnerPost(post, deps.language?.()), refs: merges.map((m) => pullRequestRef(m.repo, m.number)) });
  } catch (e) {
    // The merge still happened: its fact line is appended without the Toodo part, and the task stays the lead's.
    // A completion not confirmed (refused, or written but not read back) leaves the task unknown: the lead checks it.
    return { tag: "failed", lines: [notCompletedLine(lane, task, `toodo: ${errLine(e)}`), await appendMergeFact(deps, lane, merges, "unknown")] };
  }
  const head = `TOODO_TASK_COMPLETED ${lane.key} #${task} ${merges.map((m) => `${m.url} merge=${m.sha}`).join(" ")}`;
  try {
    const appended = await deps.append(lane, post, mergeAnchor(merges));
    return { tag: "done", lines: [`${head}; report ${appendedText(appended)}${followUpsTag(post)}`] };
  } catch (e) {
    return { tag: "append-failed", lines: [`${head}; report not appended: ${errLine(e)}; append it with ${appendYourself(lane)}${followUpsTag(post)}`] };
  }
};
