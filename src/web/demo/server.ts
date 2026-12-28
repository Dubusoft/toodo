/**
 * The demo's `Server`: it answers the app's requests from sample data held in memory (`data.ts`), with no network, so
 * the app can be tried without a server or an account. Commands (`/api/rpc/<command>`) read and change that data for
 * as long as the page lives; a command the demo does not cover answers with a `CommandError` that says so, as any
 * other `/api` route does. The event stream stays open and sends only keep-alives: every change comes from this page,
 * which refetches what it changed.
 */
import type {
  AppLanguage,
  ChatMessage,
  ChatPlace,
  CommandError,
  CommandErrorCode,
  CommandErrorKind,
  Criterion,
  CriterionId,
  CriterionInput,
  Guideline,
  GuidelineId,
  GuidelineUpdate,
  ManualLaneStartReply,
  NewGlobalGuideline,
  NewGuideline,
  NewStickyNote,
  NewTask,
  NewWorkspace,
  ReviewEntry,
  ReviewOutcome,
  StickyNote,
  StickyNoteEdit,
  StickyNoteFilter,
  Task,
  TaskEdit,
  TaskId,
  TaskListFilter,
  TaskResolution,
  TaskStatus,
  Timestamp,
  Workspace,
  WorkspaceId,
} from "@/lib/api";
import { sampleData, type DemoData } from "@/web/demo/data";
import { milestonesOf } from "@/web/demo/milestones";
import type { Server } from "@/web/server";

/** How often the event stream sends a keep-alive, as the server does: `event.ts` drops a stream quiet for 45 s. */
const KEEP_ALIVE_MS = 15_000;

class Refused extends Error {
  constructor(readonly error: CommandError) {
    super(error.message);
  }
}

function refuse(kind: CommandErrorKind, code: CommandErrorCode, message: string): never {
  throw new Refused({ kind, code, message });
}

/** What the demo says for anything it does not cover, in the language the app shows. */
async function unavailable(): Promise<string> {
  // Loaded when needed: `i18n` reaches the bindings, which reach `web/server.ts`, which loads this module.
  const { currentMessages } = await import("@/lib/i18n");
  return currentMessages().demo.unavailable;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** An event stream that sends a keep-alive now and every `KEEP_ALIVE_MS`, until it is cancelled or `signal` aborts. */
function quietEvents(signal: AbortSignal | null | undefined): Response {
  const keepAlive = new TextEncoder().encode(": keep-alive\n\n");
  let timer: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(keepAlive);
      timer = setInterval(() => controller.enqueue(keepAlive), KEEP_ALIVE_MS);
      signal?.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
          controller.close();
        },
        { once: true },
      );
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

type Args = Record<string, unknown>;

/** The demo's data and the commands over it, with `now` the time a change is recorded at. */
function demoCommands(data: DemoData, now: () => Timestamp): Map<string, (args: Args) => unknown> {
  const archivedTasks = new Set<TaskId>();
  const stickyNotes: StickyNote[] = [];
  let language: AppLanguage | null = null;
  const next = {
    workspace: Math.max(...data.workspaces.map((workspace) => workspace.id)) + 1,
    task: Math.max(...data.tasks.map((task) => task.id)) + 1,
    criterion: Math.max(0, ...data.tasks.flatMap((task) => task.criteria.map((criterion) => criterion.id))) + 1,
    guideline: Math.max(0, ...data.guidelines.map((guideline) => guideline.id)) + 1,
    message: Math.max(0, ...data.messages.map((message) => message.id)) + 1,
    stickyNote: 1,
  };

  const workspace = (id: WorkspaceId): Workspace =>
    data.workspaces.find((candidate) => candidate.id === id) ?? refuse("notFound", "workspaceNotFound", `workspace ${id} not found`);
  const liveWorkspace = (id: WorkspaceId): Workspace => {
    const found = workspace(id);
    if (found.archivedAt !== null) refuse("rejected", "rejected", `workspace ${id} is archived`);
    return found;
  };
  const isLive = (task: Task) => !archivedTasks.has(task.id) && workspace(task.workspaceId).archivedAt === null;
  const anyTask = (id: TaskId): Task =>
    data.tasks.find((candidate) => candidate.id === id) ?? refuse("notFound", "taskNotFound", `task ${id} not found`);
  const task = (id: TaskId): Task => {
    const found = anyTask(id);
    if (!isLive(found)) refuse("notFound", "taskNotFound", `task ${id} not found`);
    return found;
  };
  const guideline = (id: GuidelineId): Guideline =>
    data.guidelines.find((candidate) => candidate.id === id) ?? refuse("notFound", "guidelineNotFound", `guideline ${id} not found`);
  const stickyNote = (id: number): StickyNote =>
    stickyNotes.find((candidate) => candidate.id === id) ?? refuse("notFound", "stickyNoteNotFound", `sticky note ${id} not found`);

  const settled = (dependency: Task) => dependency.status === "done" && dependency.resolution !== "not_adopted";
  const ready = (target: Task) => target.dependsOn.every((id) => settled(anyTask(id)));

  const move = (target: Task, status: TaskStatus, reason: string | null, reopened = false): Task => {
    target.status = status;
    target.timeline.push({ status, at: now(), reopened, reason: reason?.trim() || null });
    target.milestones = milestonesOf(target.timeline);
    return target;
  };
  const expect = (target: Task, allowed: readonly TaskStatus[], action: string) => {
    if (!allowed.includes(target.status)) {
      refuse("rejected", "invalidTransition", `cannot ${action} task ${target.id} while it is ${target.status}`);
    }
  };
  const finish = (target: Task, resolution: TaskResolution, note: string | null): Task => {
    target.resolution = resolution;
    target.completionNote = note?.trim() || null;
    target.wait = null;
    return move(target, "done", note);
  };
  const addRefs = (target: Task, refs: readonly string[] | null) => {
    for (const ref of refs ?? []) if (!target.refs.includes(ref)) target.refs.push(ref);
  };
  const criteriaFrom = (inputs: readonly CriterionInput[], current: readonly Criterion[]): Criterion[] =>
    inputs.map((input) => {
      const kept = input.id == null ? undefined : current.find((criterion) => criterion.id === input.id);
      if (input.id != null && kept === undefined) refuse("notFound", "criterionNotFound", `criterion ${input.id} not found`);
      const kind = input.kind ?? kept?.kind ?? "manual";
      const target = kind === "url" ? (input.target ?? kept?.target ?? null) : null;
      const text = (input.text ?? kept?.text ?? "").trim();
      if (text === "") refuse("invalidInput", "invalidInput", "a criterion needs its text");
      if (kept !== undefined && kept.kind === kind && kept.target === target) return { ...kept, text };
      return { id: next.criterion++, text, kind, target, state: "pending", evidence: null, checkedBy: null, checkedAt: null };
    });
  const reachable = (from: TaskId, to: TaskId): boolean =>
    from === to || anyTask(from).dependsOn.some((id) => reachable(id, to));

  const listTasks = (filter: TaskListFilter | null): Task[] => {
    let tasks = data.tasks.filter(isLive);
    if (filter?.workspaceId != null) tasks = tasks.filter((candidate) => candidate.workspaceId === filter.workspaceId);
    if (filter?.statuses?.length) tasks = tasks.filter((candidate) => filter.statuses!.includes(candidate.status));
    if (filter?.ids != null) tasks = tasks.filter((candidate) => filter.ids!.includes(candidate.id));
    if (filter?.before != null) tasks = tasks.filter((candidate) => candidate.id < filter.before!);
    tasks.sort((a, b) => a.id - b.id);
    return filter?.limit != null ? tasks.slice(-filter.limit) : tasks;
  };

  const OUTCOMES: Record<TaskStatus, ReviewOutcome> = {
    done: "completed",
    in_review: "opened_for_review",
    in_progress: "started",
    planned: "planned",
  };
  const OUTCOME_ORDER: readonly ReviewOutcome[] = ["completed", "opened_for_review", "started", "worked_on", "planned"];
  const localMidnight = (day: string, days = 0) => {
    const [year, month, date] = day.split("-").map(Number);
    return new Date(year!, month! - 1, date! + days).getTime() / 1000;
  };
  const reviewEntry = (target: Task, start: Timestamp, end: Timestamp): ReviewEntry | null => {
    let best: { outcome: ReviewOutcome; at: Timestamp } | null = null;
    for (const event of target.timeline) {
      if (event.at < start || event.at >= end) continue;
      const outcome = OUTCOMES[event.status];
      const rank = OUTCOME_ORDER.indexOf(outcome);
      if (best === null || rank < OUTCOME_ORDER.indexOf(best.outcome) || (outcome === best.outcome && event.at > best.at)) {
        best = { outcome, at: event.at };
      }
    }
    if (best === null) return null;
    return { pullRequest: null, task: target, outcome: best.outcome, at: best.at, commits: [], archived: !isLive(target) };
  };

  const chatAt = (place: ChatPlace) => (message: ChatMessage) =>
    place.channel !== undefined ? message.channelId === place.channel && message.threadId === null : message.threadId === place.thread;
  const openNote = (note: StickyNote) => note.status === "posted" || note.status === "taken" || note.status === "asking";

  const commands: Record<string, (args: Args) => unknown> = {
    app_info: () => ({ name: "toodo", version: "demo" }),
    get_app_language: () => language,
    set_app_language: (args) => (language = (args as { language: AppLanguage | null }).language),

    list_workspaces: () => data.workspaces.filter((candidate) => candidate.archivedAt === null),
    get_workspace: (args) => workspace((args as { id: WorkspaceId }).id),
    create_workspace: (args) => {
      const { workspace: fields } = args as { workspace: NewWorkspace };
      const name = fields.name.trim();
      if (name === "") refuse("invalidInput", "invalidInput", "a workspace needs a name");
      const created: Workspace = {
        id: next.workspace++,
        name,
        description: fields.description?.trim() || null,
        repository: fields.repository?.trim() || null,
        machine: fields.machine?.trim() || null,
        archivedAt: null,
      };
      data.workspaces.push(created);
      return created;
    },
    update_workspace: (args) => {
      const { workspace: fields } = args as { workspace: Workspace };
      return Object.assign(liveWorkspace(fields.id), {
        name: fields.name.trim(),
        description: fields.description?.trim() || null,
        repository: fields.repository?.trim() || null,
        machine: fields.machine?.trim() || null,
      });
    },
    delete_workspace: (args) => {
      liveWorkspace((args as { id: WorkspaceId }).id).archivedAt = now();
      return null;
    },
    restore_workspace: (args) => {
      const found = workspace((args as { id: WorkspaceId }).id);
      found.archivedAt = null;
      return found;
    },
    purge_workspace: (args) => {
      const { id } = args as { id: WorkspaceId };
      if (workspace(id).archivedAt === null) refuse("rejected", "rejected", `workspace ${id} is not archived`);
      data.workspaces = data.workspaces.filter((candidate) => candidate.id !== id);
      data.tasks = data.tasks.filter((candidate) => candidate.workspaceId !== id);
      return null;
    },
    list_archive: () => ({
      workspaces: data.workspaces.filter((candidate) => candidate.archivedAt !== null),
      tasks: data.tasks.filter((candidate) => archivedTasks.has(candidate.id) && workspace(candidate.workspaceId).archivedAt === null),
    }),

    list_guidelines: (args) => {
      const { workspaceId } = args as { workspaceId: WorkspaceId };
      return data.guidelines.filter((candidate) => candidate.workspaceId === workspaceId);
    },
    list_effective_guidelines: (args) => {
      const { workspaceId } = args as { workspaceId: WorkspaceId | null };
      const order = (candidate: Guideline) =>
        (candidate.kind === "rule" ? 0 : 2) + (candidate.workspaceId === null ? 0 : 1);
      return data.guidelines
        .filter((candidate) => candidate.workspaceId === null || candidate.workspaceId === workspaceId)
        .sort((a, b) => order(a) - order(b) || a.id - b.id);
    },
    add_guideline: (args) => {
      const { guideline: fields } = args as { guideline: NewGuideline };
      liveWorkspace(fields.workspaceId);
      const added: Guideline = { id: next.guideline++, workspaceId: fields.workspaceId, kind: fields.kind, effect: "unrated", body: fields.body.trim(), createdAt: now(), updatedAt: now() };
      data.guidelines.push(added);
      return added;
    },
    add_global_guideline: (args) => {
      const { guideline: fields } = args as { guideline: NewGlobalGuideline };
      const added: Guideline = { id: next.guideline++, workspaceId: null, kind: fields.kind, effect: "unrated", body: fields.body.trim(), createdAt: now(), updatedAt: now() };
      data.guidelines.push(added);
      return added;
    },
    update_guideline: (args) => {
      const { guideline: fields } = args as { guideline: GuidelineUpdate };
      const stored = guideline(fields.id);
      // A rule is never rated; a memory keeps its effect unless a new one is given.
      const effect = fields.kind === "rule" ? "unrated" : (fields.effect ?? stored.effect);
      return Object.assign(stored, { kind: fields.kind, effect, body: fields.body.trim(), updatedAt: now() });
    },
    delete_guideline: (args) => {
      const deleted = guideline((args as { id: GuidelineId }).id);
      data.guidelines = data.guidelines.filter((candidate) => candidate !== deleted);
      return deleted;
    },

    list_tasks: (args) => listTasks((args as { filter: TaskListFilter | null }).filter),
    search_tasks: (args) => {
      const { query, limit } = args as { query: string; limit: number | null };
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length === 0) return [];
      const found = data.tasks.filter(isLive).filter((candidate) => {
        const text = `${candidate.title} ${candidate.description}`.toLowerCase();
        return words.every((word) => text.includes(word));
      });
      return found.map((candidate) => candidate.id).sort((a, b) => b - a).slice(0, limit ?? 20);
    },
    get_task: (args) => task((args as { id: TaskId }).id),
    create_task: (args) => {
      const { task: fields } = args as { task: NewTask };
      liveWorkspace(fields.workspaceId);
      const title = fields.title.trim();
      if (title === "") refuse("invalidInput", "invalidInput", "a task needs a title");
      const timeline = [{ status: "planned" as const, at: now(), reopened: false, reason: null }];
      const created: Task = {
        id: next.task++,
        workspaceId: fields.workspaceId,
        taskType: fields.taskType,
        title,
        description: fields.description,
        status: "planned",
        resolution: null,
        dependsOn: [],
        estimate: fields.estimate,
        dueDate: fields.dueDate?.trim() || null,
        labels: [...new Set(fields.labels ?? [])].sort(),
        refs: [],
        completionNote: null,
        timeline,
        milestones: milestonesOf(timeline),
        notes: [],
        criteria: criteriaFrom(fields.criteria, []),
        wait: null,
        autopilot: fields.autopilot ?? false,
        autopilotAt: fields.autopilot ? now() : null,
      };
      data.tasks.push(created);
      return created;
    },
    update_task: (args) => {
      const { task: edit } = args as { task: TaskEdit };
      const target = task(edit.id);
      const title = edit.title.trim();
      if (title === "") refuse("invalidInput", "invalidInput", "a task needs a title");
      if (edit.criteria !== null && target.status === "done") refuse("rejected", "rejected", "the criteria of a done task cannot change");
      Object.assign(target, {
        taskType: edit.taskType,
        title,
        description: edit.description,
        estimate: edit.estimate,
        dueDate: edit.dueDate?.trim() || null,
      });
      if (edit.labels != null) target.labels = [...new Set(edit.labels)].sort();
      if (edit.autopilot != null && edit.autopilot !== target.autopilot) {
        target.autopilot = edit.autopilot;
        target.autopilotAt = edit.autopilot ? now() : null;
      }
      if (edit.criteria !== null) target.criteria = criteriaFrom(edit.criteria, target.criteria);
      if (edit.status === "in_review" && target.status !== "in_review") {
        expect(target, ["in_progress"], "send for review");
        move(target, "in_review", null);
      }
      return target;
    },
    move_task: (args) => {
      const { id, workspaceId } = args as { id: TaskId; workspaceId: WorkspaceId };
      liveWorkspace(workspaceId);
      return Object.assign(task(id), { workspaceId });
    },
    start_task: (args) => {
      const { id, reason, refs } = args as { id: TaskId; reason: string | null; refs: string[] | null };
      const target = task(id);
      expect(target, ["planned"], "start");
      if (!ready(target)) refuse("rejected", "dependenciesNotDone", `task ${id} waits on tasks that are not done`);
      target.wait = null;
      addRefs(target, refs);
      return move(target, "in_progress", reason);
    },
    pause_task: (args) => {
      const target = task((args as { id: TaskId }).id);
      expect(target, ["in_progress", "in_review"], "pause");
      return move(target, "planned", null);
    },
    wait_task: (args) => {
      const { id, until, reason } = args as { id: TaskId; until: Timestamp; reason: string | null };
      const target = task(id);
      expect(target, ["planned", "in_progress", "in_review"], "make wait");
      target.wait = { until, status: target.wait?.status ?? target.status };
      if (target.status !== "planned") move(target, "planned", reason);
      return target;
    },
    end_wait: (args) => {
      const target = task((args as { id: TaskId }).id);
      if (target.wait === null) refuse("rejected", "rejected", `task ${target.id} does not wait`);
      const { status } = target.wait;
      target.wait = null;
      return status === "planned" ? target : move(target, status, null);
    },
    check_criterion: (args) => {
      const { taskId, criterionId, met, evidence } = args as { taskId: TaskId; criterionId: CriterionId; met: boolean; evidence: string | null };
      const target = task(taskId);
      if (target.status === "done") refuse("rejected", "rejected", `task ${taskId} is done`);
      const criterion =
        target.criteria.find((candidate) => candidate.id === criterionId) ?? refuse("notFound", "criterionNotFound", `criterion ${criterionId} not found`);
      Object.assign(criterion, {
        state: met ? "met" : "pending",
        evidence: evidence?.trim() || null,
        checkedBy: "user",
        checkedAt: now(),
      });
      if (target.status === "in_progress" && target.criteria.every((candidate) => candidate.state === "met")) {
        move(target, "in_review", null);
      }
      return target;
    },
    complete_task: (args) => {
      const { id, note, refs } = args as { id: TaskId; note: string | null; refs: string[] | null };
      const target = task(id);
      expect(target, ["in_progress", "in_review"], "complete");
      if (target.criteria.some((criterion) => criterion.state !== "met")) {
        refuse("rejected", "rejected", `task ${id} has criteria that are not met`);
      }
      addRefs(target, refs);
      return finish(target, "completed", note);
    },
    conclude_task: (args) => {
      const { id, note, outcome, shippedWith } = args as { id: TaskId; note: string; outcome: "not_adopted" | "shipped_with" | null; shippedWith: TaskId | null };
      const target = task(id);
      if (target.status === "done") refuse("rejected", "invalidTransition", `task ${id} is done already`);
      if (outcome === "shipped_with") {
        if (shippedWith === null || anyTask(shippedWith).status !== "done") refuse("rejected", "rejected", "the task it shipped with must be done");
        return finish(target, "completed", note);
      }
      if (note.trim() === "") refuse("invalidInput", "invalidInput", "a conclusion needs a note");
      return finish(target, "not_adopted", note);
    },
    set_completion_note: (args) => {
      const { id, note } = args as { id: TaskId; note: string };
      const target = task(id);
      expect(target, ["done"], "note the outcome of");
      target.completionNote = note.trim() || null;
      return target;
    },
    reopen_task: (args) => {
      const { id, reason } = args as { id: TaskId; reason: string };
      const target = task(id);
      expect(target, ["done"], "reopen");
      target.notes.push({ kind: "progress", body: reason.trim(), at: now() });
      target.resolution = null;
      target.completionNote = null;
      return move(target, "planned", reason, true);
    },
    set_task_outcome: (args) => {
      const { id, resolution, note } = args as { id: TaskId; resolution: TaskResolution; note: string };
      const target = task(id);
      expect(target, ["done"], "correct the outcome of");
      target.resolution = resolution;
      target.completionNote = note.trim() || null;
      return target;
    },
    delete_task: (args) => {
      archivedTasks.add(task((args as { id: TaskId }).id).id);
      return null;
    },
    delete_done_tasks: (args) => {
      const done = listTasks({ workspaceId: liveWorkspace((args as { workspaceId: WorkspaceId }).workspaceId).id, statuses: ["done"] });
      done.forEach((candidate) => archivedTasks.add(candidate.id));
      return done.length;
    },
    restore_task: (args) => {
      const target = anyTask((args as { id: TaskId }).id);
      archivedTasks.delete(target.id);
      return target;
    },
    purge_task: (args) => {
      const { id } = args as { id: TaskId };
      if (!archivedTasks.has(anyTask(id).id)) refuse("rejected", "rejected", `task ${id} is not archived`);
      archivedTasks.delete(id);
      data.tasks = data.tasks.filter((candidate) => candidate.id !== id);
      data.tasks.forEach((candidate) => (candidate.dependsOn = candidate.dependsOn.filter((dependency) => dependency !== id)));
      data.relations = data.relations.filter((relation) => relation.taskId !== id && relation.relatedId !== id);
      return null;
    },
    add_dependency: (args) => {
      const { taskId, dependsOn, confirmPause } = args as { taskId: TaskId; dependsOn: TaskId; confirmPause: boolean };
      const target = task(taskId);
      const prerequisite = task(dependsOn);
      if (reachable(dependsOn, taskId)) refuse("rejected", "dependencyCycle", "the dependency would make a cycle");
      if (target.dependsOn.includes(dependsOn)) return "added";
      const pauses = target.status !== "planned" && target.status !== "done" && !settled(prerequisite);
      if (pauses && !confirmPause) return "confirm_pause";
      target.dependsOn = [...target.dependsOn, dependsOn].sort((a, b) => a - b);
      if (pauses) move(target, "planned", `Waits on #${dependsOn}`);
      return "added";
    },
    remove_dependency: (args) => {
      const { taskId, dependsOn } = args as { taskId: TaskId; dependsOn: TaskId };
      const target = task(taskId);
      if (!target.dependsOn.includes(dependsOn)) refuse("notFound", "dependencyNotFound", "no such dependency");
      target.dependsOn = target.dependsOn.filter((id) => id !== dependsOn);
      return null;
    },
    list_task_relations: () => data.relations.filter((relation) => isLive(anyTask(relation.taskId)) && isLive(anyTask(relation.relatedId))),
    add_task_relation: (args) => {
      const { taskId, relatedId } = args as { taskId: TaskId; relatedId: TaskId };
      task(taskId);
      task(relatedId);
      if (taskId === relatedId) refuse("rejected", "rejected", "a task cannot be related to itself");
      const relation = { taskId: Math.min(taskId, relatedId), relatedId: Math.max(taskId, relatedId) };
      if (!data.relations.some((known) => known.taskId === relation.taskId && known.relatedId === relation.relatedId)) {
        data.relations.push(relation);
      }
      return null;
    },
    remove_task_relation: (args) => {
      const { taskId, relatedId } = args as { taskId: TaskId; relatedId: TaskId };
      const [low, high] = [Math.min(taskId, relatedId), Math.max(taskId, relatedId)];
      const before = data.relations.length;
      data.relations = data.relations.filter((relation) => relation.taskId !== low || relation.relatedId !== high);
      if (data.relations.length === before) refuse("notFound", "relationNotFound", "no such related link");
      return null;
    },
    list_task_attachments: (args) => {
      task((args as { taskId: TaskId }).taskId);
      return [];
    },

    review_period: (args) => {
      const { from, to } = args as { from: string; to: string };
      const start = localMidnight(from);
      const end = localMidnight(to, 1);
      const entries = data.tasks
        .flatMap((candidate) => reviewEntry(candidate, start, end) ?? [])
        .sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome) || a.at - b.at);
      return { from, to, start, end, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, entries };
    },
    get_review_time_zone: () => ({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, configured: null }),
    list_review_snapshots: () => [],

    list_chat_channels: () => data.channels,
    list_chat_threads: () => [],
    list_chat: (args) => {
      const { place } = args as { place: ChatPlace };
      return {
        agent: { name: "Dori", avatarUrl: null },
        messages: data.messages.filter(chatAt(place)),
        hasEarlier: false,
        typingUntil: null,
        activity: null,
      };
    },
    mark_chat_read: () => null,
    search_chat: (args) => {
      const { query } = args as { query: string };
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      return data.messages
        .filter((message) => words.every((word) => message.body.toLowerCase().includes(word)))
        .map((message) => ({ message, channelName: data.channels.find((channel) => channel.id === message.channelId)?.name ?? "", threadTitle: null }));
    },
    send_chat_message: (args) => {
      const { place, body, clientId, replyTo } = args as {
        place: ChatPlace;
        body: string;
        clientId: string;
        replyTo: number | null;
      };
      if (place.channel === undefined) refuse("notFound", "chatThreadNotFound", `thread ${place.thread} not found`);
      const sent = data.messages.find((message) => message.clientId === clientId);
      if (sent !== undefined) return sent;
      const original = data.messages.find((message) => message.id === replyTo);
      const message: ChatMessage = {
        id: next.message++,
        clientId,
        channelId: place.channel,
        threadId: null,
        author: "user",
        body,
        at: now(),
        deliveredAt: null,
        ackedAt: null,
        handledAt: null,
        handledReplyId: null,
        handledTaskId: null,
        overdue: false,
        actions: [],
        chosen: null,
        choices: [],
        changeable: false,
        actionsClosed: null,
        form: null,
        formOf: null,
        choiceOf: null,
        replyTo:
          original === undefined
            ? null
            : { messageId: original.id, original: { author: original.author, body: original.body } },
        attachments: [],
      };
      data.messages.push(message);
      return message;
    },

    list_sticky_notes: (args) => {
      const { filter } = args as { filter: StickyNoteFilter };
      if (filter.open) return stickyNotes.filter(openNote);
      return stickyNotes
        .filter((note) => !openNote(note) && (filter.before == null || note.id < filter.before))
        .sort((a, b) => b.id - a.id);
    },
    create_sticky_note: (args) => {
      const { note: fields } = args as { note: NewStickyNote };
      const created: StickyNote = {
        id: next.stickyNote++,
        workspaceId: fields.workspaceId,
        body: fields.body.trim(),
        status: "posted",
        threadId: null,
        question: null,
        answer: null,
        answeredAt: null,
        taskIds: [],
        createdAt: now(),
        takenAt: null,
        closedAt: null,
        closeNote: null,
        overdue: false,
        autopilot: fields.autopilot ?? true,
      };
      stickyNotes.push(created);
      return created;
    },
    update_sticky_note: (args) => {
      const { id, edit } = args as { id: number; edit: StickyNoteEdit };
      const note = stickyNote(id);
      if (!openNote(note)) refuse("rejected", "stickyNoteClosed", `sticky note ${id} is closed`);
      return Object.assign(note, { workspaceId: edit.workspaceId, body: edit.body.trim(), autopilot: edit.autopilot ?? note.autopilot });
    },
    hold_sticky_note: (args) => stickyNote((args as { id: number }).id),
    remove_sticky_note: (args) => {
      const note = stickyNote((args as { id: number }).id);
      if (!openNote(note)) refuse("rejected", "stickyNoteClosed", `sticky note ${note.id} is closed`);
      return Object.assign(note, { status: "dismissed", closedAt: now() });
    },
  };
  return new Map(Object.entries(commands));
}

/** The status a refused command answers with: a missing object is 404, anything else 400, as on the server. */
function statusOf(error: CommandError): number {
  return error.kind === "notFound" ? 404 : 400;
}

/**
 * The demo server over a fresh copy of the sample data; `now` tells the time changes are recorded at, in seconds since
 * the epoch. Its local storage keys are its own (`demo:<name>`), apart from any real server's.
 */
export function demoServer(now: () => Timestamp = () => Math.floor(Date.now() / 1000)): Server {
  const commands = demoCommands(sampleData(now()), now);
  return {
    key: (name) => `demo:${name}`,
    async fetch(path, init = {}) {
      const { pathname } = new URL(path, "http://demo.invalid");
      if (pathname === "/api") return json(200, {});
      if (pathname === "/api/events") return quietEvents(init.signal);
      if (pathname.startsWith("/api/rpc/")) {
        const command = commands.get(decodeURIComponent(pathname.slice("/api/rpc/".length)));
        if (command === undefined) return json(400, { kind: "rejected", code: "rejected", message: await unavailable() });
        try {
          const args = typeof init.body === "string" && init.body !== "" ? (JSON.parse(init.body) as Args) : {};
          return json(200, command(args) ?? null);
        } catch (error) {
          if (error instanceof Refused) return json(statusOf(error.error), error.error);
          throw error;
        }
      }
      // The demo has no lanes: its Start puts the task in progress in memory by `start_task`, with no lane ref.
      const manualStart = /^\/api\/tasks\/(\d+)\/manual-start$/.exec(pathname);
      if (manualStart !== null) {
        const id = Number(manualStart[1]);
        try {
          const task = commands.get("start_task")!({ id, reason: null, refs: null }) as Task;
          return json(200, { outcome: "started", task, laneKey: `demo-${id}` } satisfies ManualLaneStartReply);
        } catch (error) {
          if (error instanceof Refused) return json(statusOf(error.error), error.error);
          throw error;
        }
      }
      return json(404, { kind: "notFound", code: "notFound", message: await unavailable() });
    },
  };
}
