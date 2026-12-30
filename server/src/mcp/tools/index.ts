// The tools of the MCP server: each reads its arguments, runs on the storage the Rust tool
// runs on (reads on the read-only connection, changes on the writer), and announces the
// change to connected clients when it succeeds. What the tools do is in the modules beside
// this one, over the same storage and commands as the web app, so agents follow the rules
// the app follows.

import type * as B from "../../../../src/lib/api.ts";
import type { Notifier } from "../../commands/events.ts";
import { getTaskContext } from "../../commands/task-context.ts";
import { getTaskDocument } from "../../commands/task-documents.ts";
import { task } from "../../commands/types.ts";
import { workspaceId } from "../../domain/model.ts";
import type { Storage } from "../../storage/storage.ts";
import type { Decoder } from "../args.ts";
import { SKILL } from "../instructions.ts";
import { autopilotWarnings } from "./autopilot-contract.ts";
import * as chat from "./chat.ts";
import * as create from "./create.ts";
import * as edits from "./edits.ts";
import * as lifecycle from "./lifecycle.ts";
import * as queries from "./queries.ts";
import * as R from "./requests.ts";
import * as reviewSummaries from "./review-summaries.ts";
import * as workspaces from "./workspaces.ts";

/** What the tools run on. */
export interface ToolContext {
  /** The writer connection. */
  storage: Storage;
  /** The read-only connection. */
  reader: Storage;
  notifier: Notifier;
}

/** A reply that is text as it is, rather than a value written as JSON. */
export class Text {
  constructor(readonly text: string) {}
}

/** A tool: it reads its arguments and returns what it replies, or throws. */
export type Tool = (context: ToolContext, args: Record<string, unknown>) => unknown;

/** A tool that reads its arguments with `decode`; one without arguments ignores them. */
function tool<A>(decode: Decoder<A>, run: (context: ToolContext, args: A) => unknown): Tool {
  return (context, args) => run(context, decode(args));
}

function plain(run: (context: ToolContext) => unknown): Tool {
  return (context) => run(context);
}

/** Announces that the tasks of `task`'s workspace changed, and returns `value`. */
function changed<T>(context: ToolContext, task: { workspaceId: number }, value: T): T {
  context.notifier.tasksChanged(workspaceId(task.workspaceId));
  return value;
}

/** Announces that `task` changed and replies with it whole when `verbose` is true, else with
 * its receipt and what `extra` adds to it. `notice` adds its advisory keys to either reply. */
function changedTask<T extends B.Task>(
  context: ToolContext,
  verbose: boolean | null,
  task: T,
  extra: (task: T) => Record<string, unknown> = () => ({}),
  notice: { notice?: string; autopilotWarnings?: string[] } = {},
): unknown {
  return changed(context, task, taskReply(context, verbose, task, extra(task), notice));
}

/** `task` whole when `verbose` is true, else its receipt with `extra`; `notice` joins either. */
function taskReply(
  context: ToolContext,
  verbose: boolean | null,
  task: B.Task,
  extra: Record<string, unknown>,
  notice: Record<string, unknown>,
): unknown {
  return verbose === true
    ? { ...task, ...notice }
    : { ...queries.receipt(context.storage, task.id), ...extra, ...notice };
}

/** Replies with the note a tool added or closed: `noteId` is its position in the task's notes,
 * `at` when it was left, and `note` its ID and state. A repeated `effect_key` changed nothing, so it
 * announces nothing and replies with the stored note as `replayed`. */
function notedTask(context: ToolContext, verbose: boolean | null, noted: edits.NotedTask): unknown {
  const { task, note } = noted;
  const { id, closedAt, closedBy, closedNote } = note;
  const reply = taskReply(context, verbose, task, {
    noteId: task.notes.findIndex((candidate) => candidate.id === id),
    at: note.at,
    note: { id, closedAt, closedBy, closedNote },
  }, noted.changed ? {} : { replayed: true });
  return noted.changed ? changed(context, task, reply) : reply;
}

/** The receipt fields of a criterion of `task`. */
function criterionState(task: B.Task, id: number) {
  return { criterionId: id, state: task.criteria.find((criterion) => criterion.id === id)!.state };
}

function chatChanged<T>(context: ToolContext, value: T): T {
  context.notifier.chatChanged();
  return value;
}

function workspacesChanged<T>(context: ToolContext, value: T): T {
  context.notifier.workspacesChanged();
  return value;
}

/** Every tool by name, the names of the Rust server's `tools/list`. */
export const TOOLS: Readonly<Record<string, Tool>> = {
  read_toodo_skill: plain(() => new Text(SKILL)),
  list_workspaces: plain(({ reader }) => workspaces.listWorkspaces(reader)),
  create_workspace: tool(R.createWorkspace, (context, args) =>
    workspacesChanged(context, workspaces.createWorkspace(context.storage, args))),
  update_workspace: tool(R.updateWorkspace, (context, args) =>
    workspacesChanged(context, workspaces.updateWorkspace(context.storage, args))),
  archive_workspace: tool(R.archiveWorkspace, (context, args) => {
    const change = workspaces.archiveWorkspace(context.storage, args);
    return change.confirmed ? workspacesChanged(context, change) : change;
  }),
  list_tasks: tool(R.listTasks, ({ reader }, args) => queries.listTasks(reader, args)),
  search_tasks: tool(R.searchTasks, ({ reader }, args) => queries.searchTasks(reader, args)),
  get_task: tool(R.getTask, ({ reader }, args) => queries.taskDetails(reader, args.id)),
  get_task_context: tool(R.getTaskContext, ({ reader }, args) => getTaskContext(reader, args.id, args.limit)),
  get_task_document: tool(R.getTaskDocument, ({ reader }, args) =>
    getTaskDocument(reader, args.id, args.offset, args.limit)),
  put_task_document: tool(R.putTaskDocument, (context, { task_id, name, source, body }) => {
    const task = workspaces.storedTask(context.storage, task_id);
    const [document, written] = context.storage.putDocument(task.id, { name, source: source ?? "", body });
    const reply = { document, changed: written };
    return written ? changed(context, task, reply) : reply;
  }),
  add_related: tool(R.related, (context, args) => {
    const details = queries.addRelated(context.storage, args);
    return changed(context, details.task, details);
  }),
  remove_related: tool(R.related, (context, args) => {
    const details = queries.removeRelated(context.storage, args);
    return changed(context, details.task, details);
  }),
  attach_to_task: tool(R.attachToTask, (context, args) => {
    const details = queries.attachToTask(context.storage, args);
    return changed(context, details.task, details);
  }),
  current_task: tool(R.currentTask, ({ reader }, args) => queries.currentTask(reader, args)),
  create_task: tool(R.createTask, (context, args) => {
    const created = create.createTask(context.storage, args);
    const [similar] = create.similarTaskWarnings(context.storage, [created]);
    return changed(context, created, { ...created, ...autopilotWarnings(context.storage, created), ...similar });
  }),
  create_plan: tool(R.createPlan, (context, args) => {
    const plan = create.createPlan(context.storage, args);
    const touched = [...new Set(plan.tasks.map((planned) => planned.workspaceId))].sort((a, b) => a - b);
    for (const workspace of touched) context.notifier.tasksChanged(workspaceId(workspace));
    const similar = create.similarTaskWarnings(context.storage, plan.tasks);
    return {
      tasks: plan.tasks.map((planned, index) => ({
        ...planned, ...autopilotWarnings(context.storage, planned), ...similar[index],
      })),
    };
  }),
  check_criterion: tool(R.checkCriterion, (context, args) =>
    changedTask(context, args.verbose, edits.checkCriterion(context.storage, args), (task) =>
      criterionState(task, args.criterion_id))),
  add_criterion: tool(R.addCriterion, (context, args) => {
    const added = edits.addCriterion(context.storage, args);
    return changedTask(context, args.verbose, added, (task) =>
      criterionState(task, task.criteria.at(-1)!.id), edits.descriptionNotice(added));
  }),
  remove_criterion: tool(R.removeCriterion, (context, args) => {
    const removed = edits.removeCriterion(context.storage, args);
    return changedTask(context, args.verbose, removed, () => ({
      criterionId: args.criterion_id,
    }), edits.descriptionNotice(removed));
  }),
  update_task: tool(R.updateTask, (context, args) => {
    const before = task(workspaces.storedTask(context.storage, args.id));
    const updated = edits.updateTask(context.storage, args);
    return changedTask(context, args.verbose, updated, undefined, {
      ...edits.criteriaNotice(before, updated),
      ...autopilotWarnings(context.storage, updated),
    });
  }),
  move_task: tool(R.moveTask, (context, args) => {
    const moved = edits.moveTask(context.storage, args);
    context.notifier.tasksChanged(workspaceId(moved.fromWorkspaceId));
    return changed(context, moved.task, moved);
  }),
  add_dependency: tool(R.addDependencies, (context, args) => {
    const reply = edits.addDependencies(context.storage, args);
    return changed(context, reply.task.task, reply);
  }),
  add_progress_note: tool(R.addProgressNote, (context, args) =>
    notedTask(context, args.verbose, edits.addNote(context.storage, args.kind ?? "progress", args))),
  report_blocker: tool(R.addNote, (context, args) =>
    notedTask(context, args.verbose, edits.addNote(context.storage, "blocker", args))),
  close_note: tool(R.closeNote, (context, args) =>
    notedTask(context, args.verbose, edits.closeNote(context.storage, args))),
  pause_task: tool(R.pauseTask, (context, args) =>
    changedTask(context, args.verbose, lifecycle.pauseTask(context.storage, args))),
  wait_task: tool(R.waitTask, (context, args) =>
    changedTask(context, args.verbose, lifecycle.waitTask(context.storage, args), (task) => ({ wait: task.wait }))),
  end_wait: tool(R.endWait, (context, args) =>
    changedTask(context, args.verbose, lifecycle.endWait(context.storage, args))),
  resume_task: tool(R.resumeTask, (context, args) =>
    changedTask(context, args.verbose, lifecycle.resumeTask(context.storage, args))),
  delete_task: tool(R.deleteTask, (context, args) => {
    const change = lifecycle.deleteTask(context.storage, args);
    return change.confirmed ? changed(context, change.task, change) : change;
  }),
  delete_done_tasks: tool(R.deleteDoneTasks, (context, args) => {
    const change = lifecycle.deleteDoneTasks(context.storage, args);
    if (change.confirmed) context.notifier.tasksChanged(workspaceId(change.workspaceId));
    return change;
  }),
  reopen_task: tool(R.reopenTask, (context, args) => {
    const change = lifecycle.reopenTask(context.storage, args);
    return change.confirmed ? changed(context, change.task, change) : change;
  }),
  start_task: tool(R.startTask, (context, args) =>
    changedTask(context, args.verbose, lifecycle.startTask(context.storage, args))),
  complete_task: tool(R.completeTask, async (context, args) =>
    changedTask(context, args.verbose, await lifecycle.completeTask(context.storage, args), (task) => ({
      resolution: task.resolution,
    }))),
  conclude_task: tool(R.concludeTask, (context, args) => {
    const concluded = lifecycle.concludeTask(context.storage, args);
    return changed(context, concluded, concluded);
  }),
  remove_dependency: tool(R.dependency, (context, args) => {
    const reply = edits.removeDependency(context.storage, args);
    return changed(context, reply.task.task, reply);
  }),
  review_report: tool(R.reviewReport, ({ reader }, args) => queries.reviewReport(reader, args)),
  get_review_summary: tool(R.getReviewSummary, ({ reader }, args) => reviewSummaries.getReviewSummary(reader, args)),
  save_review_summary: tool(R.saveReviewSummary, (context, args) => {
    const saved = reviewSummaries.saveReviewSummary(context.storage, args);
    context.notifier.reviewSummaryChanged(saved);
    return saved;
  }),
  peek_pending: plain(({ storage }) => chat.pendingChat(storage, false)),
  take_pending: tool(R.takeChat, (context, args) => {
    const taken = chat.pendingChat(context.storage, true, args.ids);
    return taken.length > 0 ? chatChanged(context, taken) : taken;
  }),
  peek_deleted_chat: plain(({ storage }) => chat.deletedChat(storage, false)),
  take_deleted_chat: tool(R.takeChat, ({ storage }, args) => chat.deletedChat(storage, true, args.ids)),
  reply_in_chat: tool(R.replyInChat, (context, args) => {
    const { message, notice, replayed } = chat.replyInChat(context.storage, args);
    // A replay was announced when it was first posted: no second push or typing change.
    if (replayed) return { ...message, replayed: true };
    context.notifier.agentPosted(message, notice);
    return message;
  }),
  close_chat_actions: tool(R.closeChatActions, (context, args) =>
    chatChanged(context, chat.closeChatActions(context.storage, args))),
  set_form_notice: tool(R.setFormNotice, (context, args) =>
    chatChanged(context, chat.setFormNotice(context.storage, args))),
  ack_chat: tool(R.ackChat, (context, args) => chatChanged(context, chat.ackChat(context.storage, args))),
  mark_chat_handled: tool(R.markChatHandled, (context, args) =>
    chatChanged(context, chat.markChatHandled(context.storage, args))),
  list_chat: tool(R.listChat, ({ reader }, args) => chat.listChat(reader, args)),
  search_chat: tool(R.searchChat, ({ reader }, args) => chat.searchChat(reader, args)),
  set_typing: tool(R.setTyping, (context, args) => {
    context.notifier.agentTyping(chat.typingPlace(args), args.typing);
    return { typing: args.typing };
  }),
  list_channels: plain(({ reader }) => chat.listChannels(reader)),
  create_channel: tool(R.createChannel, (context, args) =>
    chatChanged(context, chat.createChannel(context.storage, args))),
  list_threads: tool(R.listThreads, ({ reader }, args) => chat.listThreads(reader, args)),
  create_thread: tool(R.createThread, (context, args) =>
    chatChanged(context, chat.createThread(context.storage, args.task_id, args.title))),
  update_thread: tool(R.updateThread, (context, args) => {
    const { thread, awaiting, changed } = chat.updateThread(context.storage, args);
    if (awaiting !== null) context.notifier.agentAwaiting(awaiting.notice, awaiting.latest);
    return changed ? chatChanged(context, thread) : thread;
  }),
};
