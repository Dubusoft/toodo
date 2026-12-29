// Reading tasks: lists, search, details with their links, and the review report.

import type * as B from "../../../../src/lib/api.ts";
import { compareUnblocks, unblocksOf, type Unblocks } from "../../../../src/lib/unblocks.ts";
import { attachment } from "../../commands/chat-types.ts";
import { invalidInput, rejected } from "../../commands/errors.ts";
import { attachToTask as attachFiles } from "../../commands/task-attachments.ts";
import { reviewReport as renderReport } from "../../commands/review.ts";
import { excerpt, passage, textMatch, type DocumentExcerpt, type Excerpt, type TextMatch } from "../../commands/excerpt.ts";
import { MAX_SEARCH_LIMIT, task as taskShape, taskPageLimit } from "../../commands/types.ts";
import { blocksDependents } from "../../domain/dag.ts";
import type { Task, TaskId } from "../../domain/model.ts";
import type { TaskStatus } from "../../domain/status.ts";
import { taskId, workspaceId } from "../../domain/model.ts";
import { debugString, trim } from "../../domain/rust.ts";
import { taskAttachments } from "../../storage/chat-attachments.ts";
import { StorageError } from "../../storage/errors.ts";
import type { DocumentMatch } from "../../storage/search.ts";
import type { Storage } from "../../storage/storage.ts";
import type { TaskSummary } from "../../storage/task-query.ts";
import { MAX_DOCUMENT_BYTES } from "../../storage/task-documents.ts";
import type * as R from "./requests.ts";
import { storedTask } from "./workspaces.ts";

export function reviewReport(storage: Storage, request: ReturnType<typeof R.reviewReport>): B.ReviewReport {
  return renderReport(storage, {
    period: request.period,
    date: request.date,
    from: request.from,
    to: request.to,
    format: request.format ?? "markdown",
    timeZone: request.time_zone,
    workspaceId: request.workspace_id,
    label: request.label,
  });
}

/** Another task linked to a task. */
export type TaskLink = {
  id: number;
  workspaceId: number;
  title: string;
  status: TaskStatus;
  resolution: B.TaskResolution | null;
};

/** A task as list_tasks returns it, with whether it can start now. */
export type ListedTask = B.Task & {
  /** Whether the task is planned, does not wait until a time, and every task it depends on
   * is done, whatever its resolution, so start_task (or resume_task for a paused task) can begin it now. */
  ready: boolean;
  /** The tasks it depends on that keep it from starting: those not done yet. */
  blockedBy: TaskLink[];
  /** Tasks that depend on this task, ordered by ascending ID. */
  dependents: TaskLink[];
  /** How many unfinished tasks wait on this task, directly or through other unfinished tasks. */
  dependentCount: number;
  /** The earliest due date among those tasks; null when none has one. */
  unblocksDue: string | null;
};

/** A task as list_tasks returns it with brief: its links as IDs, without its history. */
export type BriefTask = {
  id: number;
  workspaceId: number;
  title: string;
  status: TaskStatus;
  ready: boolean;
  dueDate: string | null;
  /** The tasks it depends on, by ascending ID. */
  dependsOn: number[];
  /** The tasks it depends on that keep it from starting. */
  blockedBy: number[];
  /** The tasks that depend on it directly, by ascending ID. */
  dependents: number[];
  dependentCount: number;
  unblocksDue: string | null;
};

/** What list_tasks replies: a page of tasks, and whether the limit left matching tasks out. */
export type TaskList<T> = { tasks: T[]; more: boolean };

/** A task list_tasks matched, with what it needs to order and render it. */
type Matched = { id: TaskId; task: Task; blockedBy: TaskLink[]; ready: boolean; unblocks: Unblocks };

/** Orders `a` and `b` by their own due date, those without one last, then by ascending ID. */
function compareDue(a: Matched, b: Matched): number {
  const dueA = a.task.dueDate;
  const dueB = b.task.dueDate;
  if (dueA !== null && dueB !== null) return dueA.compare(dueB) || a.id - b.id;
  if (dueA !== null) return -1;
  if (dueB !== null) return 1;
  return a.id - b.id;
}

export function listTasks(
  storage: Storage,
  request: ReturnType<typeof R.listTasks>,
): TaskList<ListedTask> | TaskList<BriefTask> {
  if (request.workspace_id !== null && storage.getWorkspace(workspaceId(request.workspace_id)) === null) {
    throw new StorageError({ kind: "workspace_not_found", workspace: request.workspace_id });
  }
  const limit = request.limit ?? DEFAULT_LIST_LIMIT;
  taskPageLimit(limit);
  let statuses: TaskStatus[] = request.status ?? [];
  if (request.ready === true) {
    // Only a planned task can be ready.
    if (statuses.length > 0 && !statuses.includes("planned")) return { tasks: [], more: false };
    statuses = ["planned"];
  }
  const byId = request.order === "id";
  const tasks = storage.queryTasks({
    workspace: request.workspace_id === null ? null : workspaceId(request.workspace_id),
    statuses,
    ids: null,
    before: request.before_id === null ? null : taskId(request.before_id),
    // One more than the limit tells whether more match. Readiness is known only once the
    // prerequisites are loaded, and the other orders rank every match, so the limit then
    // applies afterwards.
    limit: byId && request.ready === null ? limit + 1 : null,
    autopilot: request.autopilot,
  });
  const links = new Links(storage, null);
  const unblocks = unblocksOf(
    [...links.tasks.values()].map((task) => ({
      id: task.id,
      status: task.status,
      dependsOn: links.dependsOn(task.id),
      dueDate: task.dueDate === null ? null : task.dueDate.toString(),
    })),
  );
  const matched: Matched[] = tasks
    .map((task) => {
      const blockedBy = links.blockedBy(task);
      return { id: task.id, task, blockedBy, ready: isReady(task, blockedBy), unblocks: unblocks(task.id) };
    })
    .filter((item) => request.ready === null || item.ready === request.ready);
  if (request.order === "unblocks") matched.sort(compareUnblocks);
  else if (request.order === "due") matched.sort(compareDue);
  const more = matched.length > limit;
  // By ID the page is the newest matches, still by ascending ID; otherwise the first ones.
  const page = byId ? matched.slice(Math.max(0, matched.length - limit)) : matched.slice(0, limit);
  if (request.brief) {
    return {
      tasks: page.map(({ id, task, blockedBy, ready, unblocks }) => ({
        id,
        workspaceId: task.workspaceId,
        title: task.title,
        status: task.status,
        ready,
        dueDate: task.dueDate === null ? null : task.dueDate.toString(),
        dependsOn: ascending(task.dependsOn),
        blockedBy: blockedBy.map((link) => link.id),
        dependents: links.dependents(id),
        dependentCount: unblocks.count,
        unblocksDue: unblocks.due,
      })),
      more,
    };
  }
  return {
    tasks: page.map(({ id, task, blockedBy, ready, unblocks }) => ({
      ...taskShape(task),
      ready,
      blockedBy,
      dependents: links.links(links.dependents(id)),
      dependentCount: unblocks.count,
      unblocksDue: unblocks.due,
    })),
    more,
  };
}

/** `tasks` and the tasks they depend on, by ID. */
function prerequisites(storage: Storage, tasks: readonly Task[]): Map<TaskId, Task> {
  const known = new Map(tasks.map((task) => [task.id, task]));
  const missing = [...new Set(tasks.flatMap((task) => [...task.dependsOn]).filter((id) => !known.has(id)))].sort(
    (a, b) => a - b,
  );
  if (missing.length > 0) {
    for (const task of storage.queryTasks({ ids: missing })) known.set(task.id, task);
  }
  return known;
}

/** The tasks `task` depends on that keep it from starting: those not done yet. `tasks` holds them by ID. */
function blockedByOf(tasks: ReadonlyMap<TaskId, TaskSummary>, task: Task): TaskLink[] {
  return taskLinks(
    tasks,
    [...task.dependsOn].filter((id) => {
      const prerequisite = tasks.get(id);
      return prerequisite !== undefined && blocksDependents(prerequisite);
    }),
  );
}

/** Links to the tasks `ids` of `tasks`. */
function taskLinks(tasks: ReadonlyMap<TaskId, TaskSummary>, ids: Iterable<TaskId>): TaskLink[] {
  const links: TaskLink[] = [];
  for (const id of ids) {
    const task = tasks.get(id);
    if (task === undefined) continue;
    links.push({ id: task.id, workspaceId: task.workspaceId, title: task.title, status: task.status, resolution: task.resolution });
  }
  return links;
}

/** Whether `task` can start (or resume) now: it is planned, does not wait until a time, and
 * nothing blocks it. A wait that ends makes it ready again. */
function isReady(task: Task, blockedBy: readonly TaskLink[]): boolean {
  return task.status === "planned" && task.wait === null && blockedBy.length === 0;
}

/** What a tool that changes a task replies by default instead of the whole task. */
export type Receipt = {
  id: number;
  status: TaskStatus;
  /** Whether the task can start now, as list_tasks reports it. */
  ready: boolean;
};

/** The receipt of task `id` as it is stored now. */
export function receipt(storage: Storage, id: number): Receipt {
  const stored = storedTask(storage, id);
  return { id: stored.id, status: stored.status, ready: isReady(stored, blockedByOf(prerequisites(storage, [stored]), stored)) };
}

/** `links` as a list such as "#3 (planned), #4 (done as not_adopted)". */
export function describeLinks(links: readonly TaskLink[]): string {
  return links
    .map((link) => `#${link.id} (${link.resolution === "not_adopted" ? "done as not_adopted" : link.status})`)
    .join(", ");
}

/** The warning for an `in_progress` task that adding the prerequisites `added` paused: nothing
 * resumes it, and prerequisites with no real ordering reason should be undone. */
export function pauseWarning(details: TaskDetails, added: readonly number[]): string {
  const id = details.task.id;
  const blockers = details.blockedBy;
  const blocking = added.filter((prerequisite) => blockers.some((link) => link.id === prerequisite));
  return `task ${id} was in_progress and is now paused (planned) until ${describeLinks(blockers)} ${blockers.length === 1 ? "is" : "are"} done; nothing resumes it on its own: call resume_task {"id": ${id}} once they are done. If task ${id} does not need their result (e.g. sibling tasks of one request ordered only to run them one by one), undo this with remove_dependency {"task_id": ${id}, "depends_on": [${blocking.join(", ")}]}, link them with add_related instead, and call resume_task {"id": ${id}}.`;
}

/** What a dependency change means for `details`' task and what to do next. */
export function dependencyMessage(details: TaskDetails, paused: boolean): string {
  const { task } = details;
  const id = task.id;
  const blockers = details.blockedBy;
  const waiting = describeLinks(blockers);
  let message: string;
  if (paused) {
    message = `task ${id} is paused until ${waiting} ${blockers.length === 1 ? "is" : "are"} done; call resume_task once its prerequisites are complete.`;
  } else if (task.status === "in_progress") {
    message = `task ${id} stays in_progress: every task it depends on is done.`;
  } else if (task.status === "in_review") {
    message = blockers.length === 0
      ? `task ${id} stays in_review: every task it depends on is done.`
      : `task ${id} is in_review, so it was not paused and can still complete before ${waiting}; call pause_task if it must wait for them.`;
  } else if (task.status === "done") {
    message = `task ${id} is done.`;
  } else if (blockers.length > 0) {
    message = `task ${id} waits for ${waiting} before it can start.`;
  } else if (task.wait !== null) {
    message = `task ${id} no longer waits on any task, but waits until a time: it is ready once that wait ends.`;
  } else if (task.milestones.startedAt !== null) {
    message = `task ${id} is paused and no longer waits on any task: resume_task resumes it.`;
  } else {
    message = `task ${id} is ready: nothing it depends on blocks start_task.`;
  }
  return message;
}

export function currentTask(storage: Storage, request: ReturnType<typeof R.currentTask>): B.Task {
  const reference = request.ref === null ? "" : trim(request.ref);
  if (reference === "") {
    throw invalidInput("call current_task with ref set to a task reference, or call get_task with id");
  }
  const matches = storage.tasksWithRef(reference);
  if (matches.length !== 1) {
    throw rejected(
      `ref ${debugString(reference)} matches ${matches.length} tasks (${matches.map((task) => task.id).join(", ")}); call get_task with the intended id, or current_task with a unique ref`,
    );
  }
  return taskShape(matches[0]);
}

/** How many tasks list_tasks returns when no limit is given. */
const DEFAULT_LIST_LIMIT = 50;

/** How many tasks search_tasks returns when no limit is given: fewer than the web search, to keep
 * the reply an agent reads short. */
const DEFAULT_SEARCH_HITS = 10;

/** The refs search_tasks shows: the lanes and pull requests of a task. get_task has them all. */
const HIT_REF_PREFIXES = ["lane:", "pr:"];

/** A task that search_tasks found, with its links to other tasks. */
export type SearchHit = {
  id: number;
  workspaceId: number;
  /** The name of the task's workspace. */
  workspace: string;
  taskType: B.TaskType;
  title: string;
  status: TaskStatus;
  resolution: B.TaskResolution | null;
  /** Its `lane:` and `pr:` refs. */
  refs: string[];
  /** Tasks this task waits on. */
  dependsOn: number[];
  /** Tasks that wait on this task. */
  dependents: number[];
  /** Related tasks, which neither wait on this task nor block it. */
  related: number[];
  /** Its conclusion, or without one the part of its text that matched. */
  excerpt: Excerpt | null;
  /** The passage of its own text that matched, when the title and the excerpt do not show it; null when they do, or
   * when the reply has no room for it (`MATCHES_REPLY_CHARS`). */
  match: TextMatch | null;
  /** The document with words of the query that the task's own text lacks, else null. */
  document: DocumentExcerpt | null;
};

/** What search_tasks replies: at most `SEARCH_REPLY_CHARS` characters as JSON. */
export type SearchResult = {
  /** The tasks found, best match first. */
  tasks: SearchHit[];
  /** The IDs of the tasks found that did not fit, best match first. */
  omitted: number[];
};

/** How long the reply of search_tasks may be: room for some 30 hits of 600 characters each. */
export const SEARCH_REPLY_CHARS = 20_000;

/** How long a reply may grow by showing the matches of its tasks, best match first, when every field is searched. */
export const MATCHES_REPLY_CHARS = 6_000;

/** A task with its whole history and its links, as get_task returns it. */
export type TaskDetails = {
  /** The task: description, status timeline, notes, completion note (the conclusion of a
   * task done as not_adopted), and pull request. */
  task: B.Task;
  /** The name of the task's workspace. */
  workspace: string;
  /** Tasks this task waits on. */
  dependsOn: TaskLink[];
  /** Whether the task is planned, does not wait until a time, and every task it depends on
   * is done, whatever its resolution, so start_task (or resume_task for a paused task) can begin it now. */
  ready: boolean;
  /** The tasks of `dependsOn` that keep it from starting: those not done yet. */
  blockedBy: TaskLink[];
  /** Tasks that wait on this task. */
  dependents: TaskLink[];
  /** Related tasks, which neither wait on this task nor block it. */
  related: TaskLink[];
  /** The files attached to the task, such as the outputs of the work on it; read each at
   * `/mcp/attachments/<id>`. */
  attachments: B.ChatAttachment[];
  documents: B.TaskDocument[];
};

const ascending = (ids: Iterable<TaskId>) => [...ids].sort((a, b) => a - b);

/** The links of some live tasks, or of every one: what each waits on, what waits on it, and
 * what is related to it, with a summary of each task at either end of those links. */
export class Links {
  /** The tasks asked about and every task linked to them, by ID. */
  readonly tasks: Map<TaskId, TaskSummary>;
  readonly #workspaces: Map<number, string>;
  readonly #dependsOn = new Map<TaskId, Set<TaskId>>();
  readonly #dependents = new Map<TaskId, Set<TaskId>>();
  readonly #related = new Map<TaskId, Set<TaskId>>();

  /** The links of tasks `ids`, or of every task when null. */
  constructor(storage: Storage, ids: readonly TaskId[] | null) {
    const add = (map: Map<TaskId, Set<TaskId>>, key: TaskId, value: TaskId) => {
      const set = map.get(key) ?? new Set<TaskId>();
      set.add(value);
      map.set(key, set);
    };
    const linked = new Set(ids);
    for (const { task, dependsOn } of storage.dependencyEdges(ids)) {
      add(this.#dependsOn, task, dependsOn);
      add(this.#dependents, dependsOn, task);
      linked.add(task).add(dependsOn);
    }
    for (const [a, b] of storage.relationsOf(ids)) {
      add(this.#related, a, b);
      add(this.#related, b, a);
      linked.add(a).add(b);
    }
    const summaries = storage.taskSummaries(ids === null ? null : ascending(linked));
    this.tasks = new Map(summaries.map((task) => [task.id, task]));
    this.#workspaces = new Map(storage.listWorkspaces().map((workspace) => [workspace.id, workspace.name]));
  }

  workspace(task: Task): string {
    return this.#workspaces.get(task.workspaceId) ?? "";
  }

  dependsOn(id: TaskId): TaskId[] {
    return ascending(this.#dependsOn.get(id) ?? []);
  }

  dependents(id: TaskId): TaskId[] {
    return ascending(this.#dependents.get(id) ?? []);
  }

  related(id: TaskId): TaskId[] {
    return ascending(this.#related.get(id) ?? []);
  }

  /** The tasks `task` depends on that keep it from starting: those not done yet. */
  blockedBy(task: Task): TaskLink[] {
    return blockedByOf(this.tasks, task);
  }

  links(ids: Iterable<TaskId>): TaskLink[] {
    return taskLinks(this.tasks, ids);
  }
}

/** The task number a query consists of, e.g. `431` or `#431`. */
function taskNumber(query: string): TaskId | null {
  const trimmed = trim(query);
  const digits = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (!/^[0-9]+$/.test(digits)) return null;
  const parsed = BigInt(digits);
  return parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? taskId(Number(parsed)) : null;
}

/** The hits that fit in a reply of `SEARCH_REPLY_CHARS` characters, and the IDs of the others. */
function fitting(hits: readonly SearchHit[]): SearchResult {
  const result: SearchResult = { tasks: [], omitted: [] };
  let room = SEARCH_REPLY_CHARS - JSON.stringify({ tasks: [], omitted: hits.map((hit) => hit.id) }).length;
  for (const hit of hits) {
    const length = JSON.stringify(hit).length + 1;
    if (length <= room) {
      room -= length;
      result.tasks.push(hit);
    } else {
      result.omitted.push(hit.id);
    }
  }
  return result;
}

function documentExcerpt(storage: Storage, match: DocumentMatch, title: string): DocumentExcerpt {
  const { document, text } = storage.readDocument(match.id, 0, MAX_DOCUMENT_BYTES);
  return { id: document.id, name: document.name, text: passage(text, match.words, title).text };
}

/** Tasks matching the query, best match first, each with its links and an excerpt. A query that
 * is a task number puts that task first, in any workspace, ahead of the text matches. */
export function searchTasks(storage: Storage, request: ReturnType<typeof R.searchTasks>): SearchResult {
  if (trim(request.query) === "") throw invalidInput("query must contain a word");
  if (request.workspace_id !== null && storage.getWorkspace(workspaceId(request.workspace_id)) === null) {
    throw new StorageError({ kind: "workspace_not_found", workspace: request.workspace_id });
  }
  const { fields, status } = request;
  if (fields?.length === 0) throw invalidInput("fields must name a field; leave it out to search every field");
  const limit = Math.min(request.limit ?? DEFAULT_SEARCH_HITS, MAX_SEARCH_LIMIT);
  const hits = storage.searchTaskHits({
    query: request.query,
    fields,
    workspace: request.workspace_id === null ? null : workspaceId(request.workspace_id),
    status,
    limit,
  });
  const matches = new Map(hits.map((hit) => [hit.task, hit]));
  let ids = hits.map((hit) => hit.task);
  const numbered = taskNumber(request.query);
  const tasks = new Map(
    storage.queryTasks({ ids: numbered === null ? ids : [...new Set([...ids, numbered])] }).map((task) => [task.id, task]),
  );
  const named = numbered === null ? undefined : tasks.get(numbered);
  if (numbered !== null && named !== undefined && (status === null || named.status === status)) {
    ids = [numbered, ...ids.filter((other) => other !== numbered)].slice(0, limit);
  }
  const links = new Links(storage, ids);
  const found = ids.map((id): SearchHit => {
    const task = tasks.get(id);
    if (task === undefined) throw new StorageError({ kind: "task_not_found", task: id });
    const document = matches.get(id)?.document ?? null;
    return {
      id,
      workspaceId: task.workspaceId,
      workspace: links.workspace(task),
      taskType: task.taskType,
      title: task.title,
      status: task.status,
      resolution: task.resolution,
      refs: task.refs.filter((ref) => HIT_REF_PREFIXES.some((prefix) => ref.startsWith(prefix))),
      dependsOn: [...task.dependsOn],
      dependents: links.dependents(id),
      related: links.related(id),
      excerpt: excerpt(task, request.query),
      match: null,
      document: document === null ? null : documentExcerpt(storage, document, task.title),
    };
  });
  // Showing where the words are is worth more the better a task matches, and most when the search named the fields.
  let room = fields === null ? MATCHES_REPLY_CHARS - JSON.stringify({ tasks: found, omitted: [] }).length : Infinity;
  for (const hit of found) {
    if (room <= 0) break;
    const match = textMatch(tasks.get(taskId(hit.id))!, matches.get(taskId(hit.id))?.words ?? [], fields, hit.excerpt);
    room -= JSON.stringify(match).length;
    if (room > 0) hit.match = match;
  }
  return fitting(found);
}

/** A task with its history and the tasks it is linked to. */
export function taskDetails(storage: Storage, id: number): TaskDetails {
  const task = storedTask(storage, id);
  const links = new Links(storage, [task.id]);
  const blockedBy = links.blockedBy(task);
  return {
    task: taskShape(task),
    workspace: links.workspace(task),
    dependsOn: links.links(task.dependsOn),
    ready: isReady(task, blockedBy),
    blockedBy,
    dependents: links.links(links.dependents(task.id)),
    related: links.links(links.related(task.id)),
    attachments: taskAttachments(storage.db, task.id).map(attachment),
    documents: storage.listDocuments(task.id),
  };
}

/** Attaches files the agent uploaded to a task and returns the task with its files. */
export function attachToTask(storage: Storage, request: ReturnType<typeof R.attachToTask>): TaskDetails {
  attachFiles(storage, "agent", request.task_id, request.attachments);
  return taskDetails(storage, request.task_id);
}

/** Links two tasks as related and returns the first with its links. */
export function addRelated(storage: Storage, request: ReturnType<typeof R.related>): TaskDetails {
  storage.addRelated(taskId(request.task_id), taskId(request.related_id));
  return taskDetails(storage, request.task_id);
}

/** Removes the related link between two tasks and returns the first with its links. */
export function removeRelated(storage: Storage, request: ReturnType<typeof R.related>): TaskDetails {
  storage.removeRelated(taskId(request.task_id), taskId(request.related_id));
  return taskDetails(storage, request.task_id);
}
