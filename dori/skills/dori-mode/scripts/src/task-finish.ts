import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { AUTO_RETRY_LIMIT, LANE_DONE_EVENT, LANE_FAILED_EVENT } from "./autopilot.ts";
import { postsInConversation } from "./conversation-posts.ts";
import { laneRunId, pullRequestRef, type ReportPlace } from "./lane-toodo.ts";
import { installedResult, type LaneResult, type ResultBrief } from "./lane-result.ts";
import { type Lane, type Registry, statusOf } from "./registry.ts";
import type { ToodoTaskRecord, ToodoWriter } from "./toodo-client.ts";
import { errLine, oneLine } from "./line-text.ts";
import {
  checkNote, fixedNext, type FollowUp, leakProblems, type OwnerPost, renderOwnerPost, type TaskState,
  taskSubject,
} from "./owner-post.ts";
import { mergeAnchor as shaAnchor } from "./owner-post-store.ts";

export { factLanguage } from "./owner-post.ts";

/**
 * A result brief binds the task writes to the claimed result.json and the original criteria. Only older briefs
 * infer evidence from merges or report citations and use the owner's post as the note, as described below.
 *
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
export type TaskFinish = { readonly tag: TaskFinishTag; readonly lines: readonly string[]; readonly held?: boolean };

/** How an append ended: `appended`, or `skipped` with why (a closed thread, no report message, too long). Throws on a failed edit. */
export type AppendOutcome = { readonly appended: true; readonly message: string } | { readonly appended: false; readonly why: string };

export type TaskFinisherDeps = {
  readonly registry?: Pick<Registry, "read">;
  readonly writer: Pick<ToodoWriter, "read" | "checkCriterion" | "completeTask" | "concludeNotAdopted" | "addDecision">;
  /** Posts `post`, the follow-up of `lane`'s outcome, to the owner as the fact `anchor` names (lane-toodo.ts publishOwnerPost). */
  readonly append: (lane: Lane, post: OwnerPost, anchor: string) => Promise<AppendOutcome>;
  /**
   * Puts the lane's outputs on its task (its report and not-adopted.md as documents, its review media as attachments)
   * and says how the task now keeps report.md (lane-toodo.ts attachLaneOutput). Called on every close that finishes a
   * task: a merge, a report, a not-adopted conclusion; a file the task has already is not added again.
   */
  readonly attachReport?: (lane: Lane) => Promise<ReportPlace | undefined>;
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
export type TaskFinisher = (lane: Lane, task: number | undefined, read: LaneMergeRead,
  registry?: Pick<Registry, "read">, stateDir?: string) => Promise<TaskFinish>;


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

/**
 * The lead's fallback for a follow-up the supervisor could not post: `dori reported` posts it from the lane's records,
 * without the lane's suggestions once they are settled (Lane.followUpsSettled).
 */
const appendYourself = (lane: Lane): string =>
  `dori reported ${lane.key} --text SUBJECT --owner none --next none${lane.followUpsSettled ? " --follow-up none" : ""}`;

/**
 * Appends the merge fact line with no Toodo part (a lane with no task, or one whose task the supervisor did not complete)
 * and says how it ended as a `MERGE_FACT <key> ...` line (digest). Never throws.
 */
const appendMergeFact = async (deps: TaskFinisherDeps, lane: Lane, merges: readonly LaneMerge[], task: TaskState = "open"): Promise<string> => {
  const head = `MERGE_FACT ${lane.key} ${merges.map((m) => `${m.url} merge=${m.sha}`).join(" ")}`;
  if (lane.task === undefined && !postsInConversation(lane)) return `${head}; report not appended: the lane has no Toodo task`;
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

/**
 * An autopilot outcome line after its lane's task follow-up: AUTOPILOT_LANE_DONE asks the lead to complete the task only
 * while the supervisor has not (`toodo=done` otherwise, which is digest). Any other line is returned as is.
 */
export const finishedOutcome = (line: string, finish: TaskFinish | undefined): string => {
  if (!line.startsWith(`${LANE_DONE_EVENT} `)) return line;
  if (finish?.held) return line.replace(/: complete toodo task (#\d+)$/, ": toodo task $1 not completed (moved back after the claim)");
  if (!taskCompleted(finish)) return line;
  return finish?.tag === "not-adopted"
    ? line.replace(/: complete toodo task (#\d+)$/, " toodo=not-adopted: toodo task $1 concluded not adopted and read back by the supervisor")
    : line.replace(/: complete toodo task (#\d+)$/, " toodo=done: toodo task $1 completed and read back by the supervisor");
};

/** An AUTOPILOT_LANE_FAILED line with what was recorded on its task (`said`, from TaskBlocker) and `toodo=blocked`. */
export const blockedOutcome = (line: string, said: string): string =>
  line.startsWith(`${LANE_FAILED_EVENT} `) ? line.replace(/: tell the owner; /, ` toodo=blocked: ${said}; tell the owner; `) : line;

export const notCompletedLine = (lane: Lane, task: number, why: string): string =>
  `TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} ${oneLine(why, 200)}; finish it yourself ` +
  (lane.resultBrief ? "(review result.json and verify the current criteria first)"
    : `(complete_task with the PR and its merge SHA, then ${appendYourself(lane)})`);

/** A withdrawal can leave the task in progress again. Neither the task nor the close snapshot alone is enough. */
const readForFinish = async (deps: TaskFinisherDeps, lane: Lane, task: number): Promise<ToodoTaskRecord | TaskFinish> => {
  const record = await deps.writer.read(task);
  if (record.status === "done") return record;
  const current = (await deps.registry?.read(lane.key)) ?? lane;
  const why = statusOf(current) === "not-done"
    ? "lane is not done; left for the lane to claim again"
    : record.status === "planned" ? "task was moved back to planned after the claim; not completed" : undefined;
  return why ? { tag: "failed", held: true, lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} ${why}`] } : record;
};

/**
 * A close with no merge read back (no PR of the lane, or one not read merged) completes nothing. Its task is read first:
 * one the lead already finished (done, completed) needs no follow-up, so the close says `toodo=done` with no line;
 * otherwise, or when the read fails, the lead is told to finish it.
 */
const unmergedFinish = async (deps: TaskFinisherDeps, lane: Lane, task: number, why: string): Promise<TaskFinish> => {
  let unread = "";
  try {
    const record = await readForFinish(deps, lane, task);
    if ("tag" in record) return record;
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
    const record = await readForFinish(deps, lane, task);
    if ("tag" in record) return record;
    let current = record;
    for (const criterion of record.criteria) {
      if (current.status === "done" && current.resolution === "completed") break;
      if (criterion.kind !== "manual" || criterion.state === "met") continue;
      const evidence = done.evidence(criterion.text);
      if (evidence === undefined) {
        uncited.push(criterion);
      } else {
        await deps.writer.checkCriterion(task, criterion.id, evidence);
        checked += 1;
        const next = await readForFinish(deps, lane, task);
        if ("tag" in next) return next;
        current = next;
      }
    }
    if (!uncited.length && !(current.status === "done" && current.resolution === "completed")) {
      await deps.writer.completeTask(task, { note: done.note });
    }
  } catch (e) {
    return { tag: "failed", lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} toodo: ${errLine(e)}; finish it yourself (${done.yourself})`] };
  }
  if (uncited.length) {
    const rest = checked ? "; the cited ones were checked; the lead checks the rest" : "; the lead checks them";
    return { tag: "failed", lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} ${done.uncited} for manual criteria ${criteriaList(uncited)}${rest} with check_criterion and evidence, then completes the task`] };
  }
  return completedPost(deps, lane, done.head, done.post, done.anchor);
};

const completedPost = async (
  deps: TaskFinisherDeps, lane: Lane, head: string, post: OwnerPost, anchor: string,
): Promise<TaskFinish> => {
  try {
    return { tag: "done", lines: [`${head}; report ${appendedText(await deps.append(lane, post, anchor))}${followUpsTag(post)}`] };
  } catch (e) {
    return { tag: "append-failed", lines: [`${head}; report not appended: ${errLine(e)}; append it with ${appendYourself(lane)}${followUpsTag(post)}`] };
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
const reportFinish = (deps: TaskFinisherDeps, lane: Lane, task: number, report: string, result?: LaneResult): Promise<TaskFinish> => {
  const failed = failedVerdict(report);
  if (failed) {
    const why = `${failed.file} says VERDICT: ${failed.verdict}; criteria not checked`;
    return Promise.resolve({ tag: "failed", lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} ${oneLine(why, 200)}; the lead decides: re-review the task, or conclude it (conclude_task)`] });
  }
  return reportCompletion(deps, lane, task, report, result);
};

/**
 * The evidence a criterion gets when the block its report cites carries execution details: the report itself, where the
 * task keeps it.
 */
const REPORT_EVIDENCE: Record<ReportPlace, string> = {
  document: "Evidence is in the lane's report (report.md), a document of this task.",
  attachment: "Evidence is in the lane's report (report.md) attached to this task.",
};

const reportCompletion = async (deps: TaskFinisherDeps, lane: Lane, task: number, report: string, result?: LaneResult): Promise<TaskFinish> => {
  const post = finishPost(deps, lane, { state: { stage: "report", task: "done" }, links: [], next: null });
  const head = `TOODO_TASK_COMPLETED ${lane.key} #${task} report=${report}`;
  const place = await deps.attachReport?.(lane).catch(() => undefined);
  if (result && lane.resultBrief) {
    const stopped = await writeResult(deps, lane, task, lane.resultBrief, result, []);
    return stopped ?? completedPost(deps, lane, head, post, "report");
  }
  let text = "";
  try {
    text = readFileSync(report, "utf8");
  } catch {
    // An unreadable report cites nothing: no criterion is checked and the task is left to the lead.
  }
  // A cited block the task shows as is must pass the public checks; otherwise the report on the task is the evidence.
  return noPrFinish(deps, lane, task, {
    evidence: (criterion) => {
      const block = criterionEvidence(text, criterion);
      if (block === undefined || !checkNote(block, { laneKeys: [lane.key] }).length) return block;
      return place && REPORT_EVIDENCE[place];
    },
    uncited: `report ${report} gives no evidence the task can show`,
    note: renderOwnerPost(post, deps.language?.()),
    post,
    anchor: "report",
    head,
    yourself: `complete_task with the report ${report}`,
  });
};

/** The conclusion text kept in the task's note, capped so a long file still fits one toodo note. */
const CONCLUSION_MAX = 4000;

const resultNote = (result: LaneResult): string => [result.conclusion, result.why, result.limits].filter(Boolean).join("\n\n");

/**
 * An autopilot lane closed not adopted: its task is concluded `not_adopted` with the lane's conclusion as the note, then
 * its report gets the not-adopted fact line. A task already done (the lead finished it first) is left as it is.
 */
const notAdoptedPost = (deps: TaskFinisherDeps, lane: Lane): OwnerPost =>
  finishPost(deps, lane, { state: { stage: "not-adopted", task: "done" }, links: [], next: null });

const notAdoptedFinish = async (
  deps: TaskFinisherDeps, lane: Lane, task: number, file: string, result?: LaneResult,
): Promise<TaskFinish> => {
  const head = `TOODO_TASK_NOT_ADOPTED ${lane.key} #${task} conclusion=${file}`;
  const post = notAdoptedPost(deps, lane);
  await deps.attachReport?.(lane).catch(() => undefined);
  try {
    const record = await readForFinish(deps, lane, task);
    if ("tag" in record) return record;
    if (record.status === "done") return { tag: record.resolution === "not_adopted" ? "not-adopted" : "done", lines: [] };
    const text = readFileSync(file, "utf8").trim();
    if (result) {
      await writeDecisions(deps, lane, task, result);
      await deps.writer.concludeNotAdopted(task, resultNote(result));
    } else {
      const conclusion = text.length > CONCLUSION_MAX ? `${text.slice(0, CONCLUSION_MAX - 1)}…` : text;
      // The lane's conclusion is the note when the task can show it; the rendered outcome always follows it.
      const shown = conclusion && !checkNote(conclusion, { laneKeys: [lane.key] }).length ? conclusion : "";
      await deps.writer.concludeNotAdopted(task, [shown, renderOwnerPost(post, deps.language?.())].filter(Boolean).join("\n\n"));
    }
  } catch (e) {
    if (result) return { tag: "failed", lines: [notCompletedLine(lane, task, `toodo: ${errLine(e)}`)] };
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

/** A closed lane's result no longer changes, so its run and a decision's place in it name that decision. */
const writeDecisions = async (deps: TaskFinisherDeps, lane: Lane, task: number, result: LaneResult): Promise<void> => {
  for (const [index, { what, why, decidedBy }] of result.decisions.entries()) {
    const text = `${what}\n\nWhy: ${why}`;
    await deps.writer.addDecision(task, { text, decidedBy, signed: `${text}\n\nDecided by: ${decidedBy}` }, `${laneRunId(lane)}:${index}`);
  }
};

/** Compare again on the writer's last get_task, not just on the read that started the close. */
const writeResult = async (
  deps: TaskFinisherDeps, lane: Lane, task: number, brief: ResultBrief, result: LaneResult, merges: readonly LaneMerge[],
): Promise<TaskFinish | undefined> => {
  const expected = new Map(brief.criteria.map((c) => [c.id, c]));
  const problems = new Set<string>();
  const matches = (record: ToodoTaskRecord, id: number): boolean => {
    const before = expected.get(id);
    const now = record.criteria.find((c) => c.id === id);
    if (before && now && before.text === now.text && before.kind === now.kind && before.target === (now.target ?? null)) return true;
    problems.add(`#${id} ${!before ? "new" : !now ? "removed" : "changed"}`);
    return false;
  };
  const ready = (record: ToodoTaskRecord): boolean => {
    for (const id of expected.keys()) matches(record, id);
    for (const c of record.criteria) if (!expected.has(c.id)) matches(record, c.id);
    for (const finding of result.criteria) {
      if (!("unverified" in finding) || expected.get(finding.id)?.kind !== "manual") continue;
      const current = record.criteria.find((c) => c.id === finding.id);
      if (current && current.state !== "met") problems.add(`#${finding.id} unverified`);
    }
    return !problems.size && record.status !== "planned" && record.status !== "done";
  };
  try {
    const initial = await readForFinish(deps, lane, task);
    if ("tag" in initial) return initial;
    if (initial.status === "done") return { tag: "done", lines: merges.length ? [await appendMergeFact(deps, lane, merges, "done")] : [] };
    await writeDecisions(deps, lane, task, result);
    for (const finding of result.criteria) {
      const { id } = finding;
      if ("unverified" in finding || expected.get(id)?.kind !== "manual") continue;
      await deps.writer.checkCriterion(task, id, finding.evidence, true, (r) =>
        matches(r, id) && r.status !== "planned" && r.status !== "done" && !r.criteria.some((c) => c.id === id && c.state === "met"));
    }
    const current = await readForFinish(deps, lane, task);
    if ("tag" in current) return current;
    if (ready(current)) {
      const completed = await deps.writer.completeTask(task, {
        note: resultNote(result),
        refs: merges.map((m) => pullRequestRef(m.repo, m.number)), allow: ready,
      });
      if (completed.task.status === "done" && completed.task.resolution === "completed") return;
    }
    const reason = [...problems].join(", ") || "task status changed";
    return { tag: "failed", lines: [`TOODO_TASK_NOT_COMPLETED ${lane.key} #${task} ${reason}; the lead must review the current criteria and verify outstanding work before completing`] };
  } catch (e) {
    return { tag: "failed", lines: [notCompletedLine(lane, task, `toodo: ${errLine(e)}`)] };
  }
};

export const taskFinisher = (base: TaskFinisherDeps): TaskFinisher => async (lane, task, read, registry, stateDir) => {
  const deps = registry ? { ...base, registry } : base;
  if (task === undefined) return "merges" in read ? { tag: "no-task", lines: [await appendMergeFact(deps, lane, read.merges)] } : { tag: "no-task", lines: [] };
  if ("why" in read) return unmergedFinish(deps, lane, task, read.why);
  let result: LaneResult | undefined;
  if (lane.resultBrief) {
    const checked = stateDir && lane.claim?.resultSha ? installedResult(stateDir, lane, lane.resultBrief, "notAdopted" in read) : undefined;
    if (!checked?.result || !checked.sha || checked.sha !== lane.claim?.resultSha) {
      const lines = [notCompletedLine(lane, task, `result.json: ${checked?.problems.join(" ") || "missing or changed since admission"}`)];
      if ("merges" in read) lines.push(await appendMergeFact(deps, lane, read.merges, "unknown"));
      return { tag: "failed", lines };
    }
    result = checked.result;
  }
  if ("report" in read) return reportFinish(deps, lane, task, read.report, result);
  if ("notAdopted" in read) return notAdoptedFinish(deps, lane, task, read.notAdopted, result);
  const { merges } = read;
  const post = mergePost(deps, lane, merges, "done");
  await deps.attachReport?.(lane).catch(() => undefined);
  if (result && lane.resultBrief) {
    const stopped = await writeResult(deps, lane, task, lane.resultBrief, result, merges);
    if (stopped?.tag === "failed" && !stopped.held) {
      return { ...stopped, lines: [...stopped.lines, await appendMergeFact(deps, lane, merges, "unknown")] };
    }
    if (stopped) return stopped;
  } else try {
    const record = await readForFinish(deps, lane, task);
    if ("tag" in record) return record;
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
      else {
        await deps.writer.checkCriterion(task, criterion.id, evidence);
        const current = await readForFinish(deps, lane, task);
        if ("tag" in current) return current;
        if (current.status === "done" && current.resolution === "completed") {
          return { tag: "done", lines: [await appendMergeFact(deps, lane, merges, "done")] };
        }
      }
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
  return completedPost(deps, lane, head, post, mergeAnchor(merges));
};
