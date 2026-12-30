import { useEffect, useState } from "react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import {
  commands,
  type CriterionId,
  type NewTask,
  type Task,
  type TaskDocumentHit,
  type TaskEdit,
  type TaskId,
  type TaskListFilter,
  type TaskRelation,
  type TaskResolution,
  type TaskStatus,
  type Timestamp,
  type WorkspaceId,
} from "@/lib/bindings";
import { startManualLane } from "@/web/lane-terminal";
import { unwrap } from "./command";
import { queryKeys } from "./keys";
import { startLane } from "./lanes";
import { invalidateTasks, useArchiveMutation } from "./archive";

/** How many finished tasks a page of the task list loads, newest first. */
const finishedTasksPage = 100;

const openStatuses: TaskStatus[] = ["planned", "in_progress", "in_review"];

/** Loaded tasks, and the ID to load older finished tasks below; null when there are none. */
type TasksPage = { tasks: Task[]; olderBefore: TaskId | null };

export function listTasks(filter: TaskListFilter): Promise<Task[]> {
  return unwrap(commands.listTasks(filter));
}

/**
 * A page of the task list. The first holds every open task, the newest finished ones, and the
 * finished tasks the open ones depend on; each later page the next older finished tasks. So the
 * first screen loads a bounded number of tasks however long the history grows. Each asks for one
 * finished task more than a page and keeps it for the next, so a page that ends the history says so
 * even when it is full, rather than leaving an empty page to load.
 */
async function loadTasksPage(before: TaskId | null): Promise<TasksPage> {
  const finished = listTasks({ statuses: ["done"], before, limit: finishedTasksPage + 1 }).then((tasks) =>
    [...tasks].sort((a, b) => b.id - a.id),
  );
  const page = (tasks: Task[]) => tasks.slice(0, finishedTasksPage);
  const olderBefore = (tasks: Task[]) =>
    tasks.length <= finishedTasksPage ? null : Math.min(...page(tasks).map((task) => task.id));
  if (before !== null) {
    const older = await finished;
    return { tasks: page(older), olderBefore: olderBefore(older) };
  }
  const [open, finishedTasks] = await Promise.all([listTasks({ statuses: openStatuses }), finished]);
  const newest = page(finishedTasks);
  const loaded = new Set([...open, ...newest].map((task) => task.id));
  const missing = [...new Set(open.flatMap((task) => task.dependsOn))].filter((id) => !loaded.has(id));
  const chunks: TaskId[][] = [];
  for (let start = 0; start < missing.length; start += finishedTasksPage) {
    chunks.push(missing.slice(start, start + finishedTasksPage));
  }
  const prerequisites = await Promise.all(chunks.map((ids) => listTasks({ ids })));
  return { tasks: [...open, ...newest, ...prerequisites.flat()], olderBefore: olderBefore(finishedTasks) };
}

/** Every task the pages loaded, once each, ordered by ID: a page may repeat a task another holds. */
function loadedTasks(data: InfiniteData<TasksPage, TaskId | null>): Task[] {
  const byId = new Map<TaskId, Task>();
  for (const page of data.pages) {
    for (const task of page.tasks) byId.set(task.id, task);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** The loaded tasks in the cache of `queryClient`, without loading them. */
export function cachedTasks(queryClient: QueryClient): Task[] | undefined {
  const data = queryClient.getQueryData<InfiniteData<TasksPage, TaskId | null>>(queryKeys.tasks);
  return data === undefined ? undefined : loadedTasks(data);
}

/**
 * Drops the pages of older finished tasks loaded so far, keeping the first page. Every page
 * loaded is refetched on each change and saved for the next start, so pages nobody shows any
 * more would make each of those load the whole history again.
 */
async function forgetOlderTasks(queryClient: QueryClient): Promise<void> {
  const data = queryClient.getQueryData<InfiniteData<TasksPage, TaskId | null>>(queryKeys.tasks);
  if (data === undefined || data.pages.length <= 1) return;
  // A page still loading would land after the first page as if it followed it.
  await queryClient.cancelQueries({ queryKey: queryKeys.tasks, exact: true });
  queryClient.setQueryData<InfiniteData<TasksPage, TaskId | null>>(queryKeys.tasks, (current) =>
    current === undefined
      ? current
      : { pages: current.pages.slice(0, 1), pageParams: current.pageParams.slice(0, 1) },
  );
}

/**
 * Keeps the older finished tasks loaded only while `shown`: once they are hidden again, or the
 * caller unmounts, the task list goes back to its first page.
 */
export function useOlderTasksWhileShown(shown: boolean) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!shown) {
      void forgetOlderTasks(queryClient);
      return;
    }
    return () => void forgetOlderTasks(queryClient);
  }, [shown, queryClient]);
}

/**
 * The loaded tasks stay fresh until something tells they changed: a tasks-changed event or a
 * change this app made (`invalidateTasks`), events missed while the event stream was down
 * (`onReconnect` in `main.tsx`), or a snapshot restored from an earlier start
 * (`restoreQueries`). A component that shows them, such as each chat conversation, does not
 * load every page again as it mounts: over the relay that queued its own requests behind them.
 */
const tasksStaleTime = Infinity;

/**
 * Tasks of every workspace, as loaded so far: open ones and the newest finished ones first,
 * older finished ones on `fetchNextPage`, while the user scrolls toward them (see
 * `useOlderTasksWhileShown`). A status change may release dependents in other
 * workspaces, so they load together. The tasks `wanted` names (one a link or a search points at)
 * are loaded too when the pages do not hold them yet.
 */
export function useTasks(wanted: readonly (TaskId | null | undefined)[] = []) {
  const pages = useInfiniteQuery({
    queryKey: queryKeys.tasks,
    queryFn: ({ pageParam }) => loadTasksPage(pageParam),
    initialPageParam: null as TaskId | null,
    getNextPageParam: (page) => page.olderBefore,
    select: loadedTasks,
    staleTime: tasksStaleTime,
  });
  const paged = pages.data;
  const pagedIds = new Set(paged?.map((task) => task.id));
  const missing = [
    ...new Set(wanted.filter((id): id is TaskId => id !== null && id !== undefined && !pagedIds.has(id))),
  ].sort((a, b) => a - b);
  // Under the pages' key, so whatever refreshes the pages refreshes these too. The tasks loaded for the IDs missing
  // before stand while the next ones load, so a task missing both times, such as a search's hit, stays shown.
  const extra = useQuery({
    queryKey: [...queryKeys.tasks, "by-id", missing],
    queryFn: () => listTasks({ ids: missing }),
    enabled: paged !== undefined && missing.length > 0,
    staleTime: tasksStaleTime,
    placeholderData: keepPreviousData,
  });
  const missingIds = new Set(missing);
  const extraTasks = (extra.data ?? []).filter((task) => missingIds.has(task.id));
  if (paged === undefined || extraTasks.length === 0) return pages;
  return { ...pages, data: [...paged, ...extraTasks].sort((a, b) => a.id - b.id) };
}

/** How far back `useRecentlyCompleted` reaches: a week, in seconds. */
const recentlyCompletedWindow = 7 * 24 * 60 * 60;

/**
 * The tasks of every workspace completed within `recentlyCompletedWindow` of when the caller
 * mounted, loaded while `enabled`. The task list's pages go back by ID, so a task created long
 * ago and completed lately may sit on a page not loaded yet; this brings it in with the rest.
 */
export function useRecentlyCompleted(enabled: boolean) {
  const [since] = useState(() => Math.floor(Date.now() / 1000) - recentlyCompletedWindow);
  return useQuery({
    // Under the pages' key, so whatever refreshes the pages refreshes these too.
    queryKey: [...queryKeys.tasks, "completed-since", since],
    queryFn: () => listTasks({ statuses: ["done"], completedSince: since }),
    enabled,
    staleTime: tasksStaleTime,
  });
}

export type TaskHits = {
  readonly ids: readonly TaskId[];
  readonly documents: Readonly<Record<TaskId, TaskDocumentHit>>;
};

function taskHits(found: readonly (TaskId | TaskDocumentHit)[]): TaskHits {
  const hits = found.filter((hit) => typeof hit !== "number");
  return {
    ids: found.map((hit) => (typeof hit === "number" ? hit : hit.document.taskId)),
    documents: Object.fromEntries(hits.map((hit) => [hit.document.taskId, hit])),
  };
}

/** How long the search text rests before the server searches it, so typing asks once rather than per key. */
const searchDelay = 250;

/**
 * The tasks of every workspace the server's search finds for the search text `query`, best match
 * first, which may be older finished tasks the loaded pages do not hold: their `ids`, and in
 * `documents` the hit of each that a document adds words to. The server is asked
 * once the text has rested for `searchDelay`, and the hits of the text before stand while it
 * searches. A blank query finds none, at once. `searching` is set from a change of the text until
 * the server first answers for it, not while it refreshes the hits as tasks change.
 */
export function useTaskSearch(query: string) {
  const trimmed = query.trim();
  const [rested, setRested] = useState(trimmed);
  useEffect(() => {
    const timer = setTimeout(() => setRested(trimmed), searchDelay);
    return () => clearTimeout(timer);
  }, [trimmed]);
  const searched = trimmed === "" ? "" : rested;
  const search = useQuery({
    // Under the pages' key, so whatever refreshes the pages searches again.
    queryKey: [...queryKeys.tasks, "search", searched],
    queryFn: () => unwrap(commands.searchTasks(searched, null, null, true)),
    select: taskHits,
    enabled: searched !== "",
    staleTime: tasksStaleTime,
    // A disabled query would keep the earlier hits too, and a cleared search wants none.
    placeholderData: searched === "" ? undefined : keepPreviousData,
  });
  return { ...search, searching: trimmed !== "" && (searched !== trimmed || (search.isFetching && !search.isFetched)) };
}

/** The tasks `ids` with every task they wait on, directly or through others. */
async function listWithPrerequisites(ids: TaskId[]): Promise<Task[]> {
  const listed = new Map<TaskId, Task>();
  for (let next = ids; next.length > 0; ) {
    const found = await listTasks({ ids: next });
    for (const task of found) listed.set(task.id, task);
    next = [...new Set(found.flatMap((task) => task.dependsOn))].filter((id) => !listed.has(id));
  }
  return [...listed.values()];
}

const noTasks: Task[] = [];

/**
 * The task numbered `id`, asked of the server once `id` has rested for `searchDelay`, and with
 * `withPrerequisites` also those it waits on; no tasks for null. `searching` is set until the
 * server answers; a failed read finds nothing.
 */
export function useNumberedTask(id: TaskId | null, withPrerequisites: boolean): { found: Task[]; searching: boolean } {
  const [rested, setRested] = useState<TaskId | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setRested(id), searchDelay);
    return () => clearTimeout(timer);
  }, [id]);
  const ids = id === null || rested !== id ? [] : [id];
  const numbered = useQuery({
    // Under the pages' key, so whatever refreshes the pages refreshes these too.
    queryKey: [...queryKeys.tasks, "numbered", ids, withPrerequisites],
    queryFn: () => (withPrerequisites ? listWithPrerequisites(ids) : listTasks({ ids })),
    enabled: ids.length > 0,
    staleTime: tasksStaleTime,
    retry: false,
  });
  return { found: numbered.data ?? noTasks, searching: id !== null && (rested !== id || numbered.isLoading) };
}

/** The mutation key of task `id`'s Starts (`useStartTask`), which its details read (`TaskWithLane`). */
export const startTaskKey = (id: TaskId) => ["startTask", id] as const;

/** What a Start asks for: whether a paused task's autopilot lane resumes in place, rather than a manual lane opening. */
export type TaskStartVariables = { resumeInPlace: boolean };

/** What a Start gives: the started task, and the key of the manual lane it opened (null when resumed in place). */
export type TaskStart = { task: Task; laneKey: string | null };

/**
 * Starts planned task `id` from the web app: the server opens a lane for it whose agent waits for the owner, then puts
 * the task in progress in that lane (`startManualLane`). When the server runs no supervisor, no agent can start, so the
 * task only changes status: it goes in progress with no lane. When no machine has room (`held`), the lane's start could
 * not be confirmed, or the workspace names no repository or machine, the task stays as it was and the start fails with
 * that. A paused (started once, then paused or reopened) manual task resumes the same way, reusing its still-open lane;
 * only a paused task that carries an autopilot lane (`resumeInPlace`) resumes directly. A paused task marked for
 * autopilot does not come here (`useRequestResume`). Every Start of the task carries `startTaskKey(id)`, so the task's
 * details can follow one started anywhere.
 */
export function useStartTask(id: TaskId) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: startTaskKey(id),
    mutationFn: async ({ resumeInPlace }: TaskStartVariables): Promise<TaskStart> => {
      if (resumeInPlace) return { task: await unwrap(commands.startTask(id, null, null)), laneKey: null };
      const reply = await startLane(`task:${id}`, (requestId) => startManualLane(id, requestId), {
        held: (m, detail) => m.tasks.startHeld(detail),
        unconfirmed: (m, detail) => m.tasks.startUnconfirmed(detail),
      });
      if (reply === null) return { task: await unwrap(commands.startTask(id, null, null)), laneKey: null };
      return { task: reply.task, laneKey: reply.laneKey };
    },
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/**
 * Asks autopilot to run a paused task marked for it again. The task waits to start (`resumeRequestedAt`) until the
 * supervisor has its open lane go on or starts a new one, so nothing shows as in progress without an agent.
 */
export function useRequestResume() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: TaskId) => unwrap(commands.requestResume(id)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/**
 * Completes an `in_progress` or `in_review` task once its manual criteria are checked; the
 * backend checks its URL criteria first.
 */
export function useCompleteTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: TaskId) => unwrap(commands.completeTask(id, null, null)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/**
 * Concludes a task without completing its own criteria: `not_adopted` (e.g. research that is not
 * adopted) with `note` as its conclusion, or `shipped_with` the completed task `shippedWith`.
 */
export function useConcludeTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      note,
      shippedWith = null,
    }: {
      id: TaskId;
      note: string;
      shippedWith?: TaskId | null;
    }) => unwrap(commands.concludeTask(id, note, shippedWith === null ? "not_adopted" : "shipped_with", shippedWith)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/** Saves the completion note of a done task; an empty note clears it. */
export function useSetCompletionNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, note }: { id: TaskId; note: string }) => unwrap(commands.setCompletionNote(id, note)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/**
 * Reopens a done task completed or concluded by mistake: it becomes `planned` again, paused if it
 * was started, and `reason` is kept as a progress note with the earlier outcome.
 */
export function useReopenTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: TaskId; reason: string }) => unwrap(commands.reopenTask(id, reason)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/** Corrects how a done task ended; `note` becomes its completion note and the change is kept as a progress note. */
export function useSetTaskOutcome() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, resolution, note }: { id: TaskId; resolution: TaskResolution; note: string }) =>
      unwrap(commands.setTaskOutcome(id, resolution, note)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}

export function useUpdateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (task: TaskEdit) => unwrap(commands.updateTask(task)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/** Moves a task into another workspace; reviews group tasks by workspace, so they refetch too. */
export function useMoveTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, workspaceId }: { id: TaskId; workspaceId: WorkspaceId }) =>
      unwrap(commands.moveTask(id, workspaceId)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/** Commands that change tasks that other tasks, possibly in other workspaces, may wait on. */
function useTasksMutation<T>(mutationFn: (variables: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => invalidateTasks(queryClient),
  });
}

/**
 * Pauses a started task: its agent stops, then it becomes planned again. It fails when the agent did not stop, and the
 * task stays started.
 */
export function usePauseTask() {
  return useTasksMutation((id: TaskId) => unwrap(commands.pauseTask(id)));
}

/**
 * Makes a task wait until `until`: it is paused until then and returns to its status on its own.
 * A waiting task gets the new time.
 */
export function useWaitTask() {
  return useTasksMutation(({ id, until, reason }: { id: TaskId; until: Timestamp; reason: string | null }) =>
    unwrap(commands.waitTask(id, until, reason)),
  );
}

/** Ends the wait of a task now: it returns to the status it had when the wait began. */
export function useEndWait() {
  return useTasksMutation((id: TaskId) => unwrap(commands.endWait(id)));
}

type CriterionCheck = { taskId: TaskId; criterionId: CriterionId; met: boolean; evidence: string | null };

/**
 * Checks or unchecks a manual criterion of a task that is not done. Checking the last one
 * moves a started task to awaiting completion.
 */
export function useCheckCriterion() {
  return useTasksMutation(({ taskId, criterionId, met, evidence }: CriterionCheck) =>
    unwrap(commands.checkCriterion(taskId, criterionId, met, evidence)),
  );
}

/**
 * Resolves an open blocker or withdraws a decision in force. The tasks load again after a refusal too: the note may
 * have been closed elsewhere first.
 */
export function useCloseNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, noteId, note }: { taskId: TaskId; noteId: number; note: string | null }) =>
      unwrap(commands.closeNote(taskId, noteId, note)),
    onSettled: () => invalidateTasks(queryClient),
  });
}

/** Archives a task while keeping its history. */
export function useDeleteTask() {
  return useArchiveMutation((id: TaskId) => unwrap(commands.deleteTask(id)));
}

/** Archives every done task of a workspace while keeping their history. */
export function useDeleteDoneTasks() {
  return useArchiveMutation((workspaceId: WorkspaceId) => unwrap(commands.deleteDoneTasks(workspaceId)));
}

/**
 * How many done tasks a workspace has: what `useDeleteDoneTasks` archives. The server counts
 * them, since the loaded pages may hold only the newest. Nothing loads until `enabled`.
 */
export function useDoneTaskCount(workspaceId: WorkspaceId, enabled: boolean) {
  return useQuery({
    // Under the pages' key, so whatever refreshes the pages counts again.
    queryKey: [...queryKeys.tasks, "done-count", workspaceId],
    queryFn: async () => (await listTasks({ workspaceId, statuses: ["done"] })).length,
    enabled,
  });
}

/** The edge `id -> dependsOn`; `dependsOn` may be a task of another workspace. */
type Dependency = { id: TaskId; dependsOn: TaskId };

/**
 * Adds the edge `id -> dependsOn`. Without `confirmPause`, a prerequisite that would pause the
 * started task is not added and the outcome is `confirm_pause`: the server decides, so the
 * user is asked before the pause even when the cached tasks are stale.
 */
export function useAddDependency() {
  return useTasksMutation(({ id, dependsOn, confirmPause }: Dependency & { confirmPause: boolean }) =>
    unwrap(commands.addDependency(id, dependsOn, confirmPause)),
  );
}

export function useRemoveDependency() {
  return useTasksMutation(({ id, dependsOn }: Dependency) => unwrap(commands.removeDependency(id, dependsOn)));
}

/** Every related link between tasks of any workspaces. */
export function useTaskRelations({ enabled = true } = {}) {
  return useQuery({
    queryKey: queryKeys.taskRelations,
    queryFn: () => unwrap(commands.listTaskRelations()),
    enabled,
  });
}

/** The tasks `relations` link to task `id`, from either end of the link. */
export function relatedIds(id: TaskId, relations: readonly TaskRelation[]): TaskId[] {
  return relations.flatMap(({ taskId, relatedId }) => (taskId === id ? [relatedId] : relatedId === id ? [taskId] : []));
}

/** The tasks linked to the one whose details show, for `useTasks` to load those its pages do not hold; none for null. */
export function useRelatedIds(id: TaskId | null): TaskId[] {
  const relations = useTaskRelations({ enabled: id !== null }).data;
  return id === null || relations === undefined ? [] : relatedIds(id, relations);
}

/** The link between `taskId` and `relatedId`, which may belong to another workspace. */
type Relation = { taskId: TaskId; relatedId: TaskId };

function useRelationMutation(mutationFn: (relation: Relation) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.taskRelations }),
  });
}

export function useAddRelation() {
  return useRelationMutation(({ taskId, relatedId }) => unwrap(commands.addTaskRelation(taskId, relatedId)));
}

export function useRemoveRelation() {
  return useRelationMutation(({ taskId, relatedId }) => unwrap(commands.removeTaskRelation(taskId, relatedId)));
}

export function useCreateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (task: NewTask) => unwrap(commands.createTask(task)),
    onSuccess: () => invalidateTasks(queryClient),
  });
}