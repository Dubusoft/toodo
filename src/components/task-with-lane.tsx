import { useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useMutationState, useQueries, type MutationState } from "@tanstack/react-query";
import { MessagesSquare } from "lucide-react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { OpenThreadInChat } from "@/components/chat/conversation";
import { laneStatus } from "@/components/lane-status";
import { hasWorkflow } from "@/components/lane-view";
import { Progress } from "@/components/progress";
import type { ChatAttachment, ChatAttachmentId, ChatMessageId, TaskId } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { showLaneScreen } from "@/lib/lane-screen";
import { useMessages } from "@/lib/i18n";
import {
  queryKeys,
  startTaskKey,
  useChatThreads,
  useTaskAttachments,
  useTasks,
  type TaskStart,
  type TaskStartVariables,
} from "@/lib/queries";
import type { SupervisorLaneDag } from "@/lib/supervisor-status";
import { apiRequest } from "@/web/session";
import { openLanes, useSupervisorStatus } from "@/web/supervisor-status";

/**
 * What a task's details did with one Start of the task (its mutation), however often they remount: whether they handled
 * it once it settled, moving to the lane it opened (`TaskWithLane`).
 */
type StartSeen = { opened?: true };
const startsSeen = new WeakMap<object, StartSeen>();

function seenOf(start: object): StartSeen {
  let seen = startsSeen.get(start);
  if (seen === undefined) startsSeen.set(start, (seen = {}));
  return seen;
}

/**
 * The tasks whose work was asked to show (`showTaskWork`), with the thread message to show, if any: each stays until
 * the details of its task take it, now or once opened.
 */
const threadRequests = new Map<TaskId, { message: ChatMessageId | null }>();
const threadRequestListeners = new Set<() => void>();

function subscribeThreadRequests(listener: () => void): () => void {
  threadRequestListeners.add(listener);
  return () => threadRequestListeners.delete(listener);
}

/**
 * Asks to show task `task`'s work: its lane on the Agents page's lane screen when it has one, else its thread in the
 * chat, at `message` when given. The task's details take the request as they show (`TaskWithLane`), so it
 * may come just before they open, as when a notification or a link opens the task.
 */
export function showTaskWork(task: TaskId, message: ChatMessageId | null = null): void {
  threadRequests.set(task, { message });
  for (const listener of threadRequestListeners) listener();
}

/**
 * Task `task`'s latest Start from this app, whichever row started it (`startTaskKey`), when it opened a manual lane
 * rather than resuming an autopilot lane in place.
 */
function useManualStart(task: TaskId) {
  const starts = useMutationState({
    filters: { mutationKey: startTaskKey(task) },
    select: (mutation) => ({
      mutation: mutation as object,
      state: mutation.state as MutationState<TaskStart, Error, TaskStartVariables>,
    }),
  });
  const latest = starts.at(-1);
  return latest?.state.variables?.resumeInPlace === false ? latest : undefined;
}

/**
 * A manual lane on its way for the task: with no key, the note in a task's details says the lane's screen opens;
 * with a key, the lane screen says its terminal opens in place.
 */
export function LaneStarting({ laneKey }: { laneKey: string | null }) {
  const m = useMessages();
  const t = m.details.lane;
  return (
    <section role="region" aria-label={laneKey === null ? m.details.sheet.laneTitle : t.label(laneKey)} className="flex flex-col gap-2 text-sm">
      {laneKey !== null && <h4 className="font-medium wrap-anywhere">{laneKey}</h4>}
      <Progress>{t.preparing}</Progress>
      <p className="text-xs text-muted-foreground">{laneKey === null ? t.preparingMoveHint : t.preparingHint}</p>
    </section>
  );
}

/** Why the task's Start opened no lane, as its row says too. */
function LaneStartFailed({ error }: { error: Error }) {
  const m = useMessages();
  return (
    <p role="alert" className="text-sm break-words-keep text-destructive">
      {breakAtHyphens(m.details.lane.startFailed(errorMessage(error, m)))}
    </p>
  );
}

/** The name the supervisor saves a closed lane's last workflow under on the lane's task, `lane-dag-<key>.json`. */
const SAVED_DAG_NAME = /^lane-dag-(.+)\.json$/;

/** Of a task's files, the newest (the highest id) that saves a closed lane's workflow (`SAVED_DAG_NAME`), with the lane's key. */
function newestSavedDag(files: readonly ChatAttachment[]): { id: ChatAttachmentId; laneKey: string } | null {
  let newest: { id: ChatAttachmentId; laneKey: string } | null = null;
  for (const { id, name } of files) {
    const laneKey = SAVED_DAG_NAME.exec(name)?.[1];
    if (laneKey !== undefined && (newest === null || id > newest.id)) newest = { id, laneKey };
  }
  return newest;
}

/**
 * The lane workflow a saved file's `text` holds, or `null` for one that does not read as one: anyone may attach a file
 * of its name, so it is taken only with the `at`, `runs` and (when present) `tasks` the views read.
 */
function readSavedDag(text: string): SupervisorLaneDag | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    console.warn("toodo: a saved lane workflow is not JSON", error);
    return null;
  }
  const dag = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (typeof dag.at === "number" && Array.isArray(dag.runs) && (dag.tasks === undefined || Array.isArray(dag.tasks))) {
    return value as SupervisorLaneDag;
  }
  console.warn("toodo: a saved lane workflow lacks the time or the runs it is drawn from");
  return null;
}

/**
 * The workflow a lane of task `task` last reported, with the lane's key, which the supervisor saves on the task as the
 * lane closes, on this host or a runner alike: the task's newest saved workflow (`newestSavedDag`), read once, as its
 * file never changes. `null` while the task has none or it loads, and for one that does not read as a lane's workflow
 * (`readSavedDag`) or holds neither a run nor a subagent to draw; also for no task (`null`), as a lane on the Agents
 * page may have none, whose files are then not read.
 */
export function useSavedLaneDag(task: TaskId | null): { laneKey: string; dag: SupervisorLaneDag } | null {
  const newest = newestSavedDag(useTaskAttachments(task).data ?? []);
  // Its text is kept as the file's other reads keep it (`useChatAttachmentText`), and read as a workflow from there.
  const [saved] = useQueries({
    queries: (newest === null ? [] : [newest.id]).map((id) => ({
      queryKey: queryKeys.chatAttachmentText(id),
      queryFn: async () => (await apiRequest(`/api/chat/attachments/${id}`)).text(),
      staleTime: Infinity,
      select: readSavedDag,
    })),
  });
  const dag = saved?.data ?? null;
  if (newest === null || dag === null || !hasWorkflow(dag)) return null;
  return { laneKey: newest.laneKey, dag };
}

/**
 * The key of the lane task `task` was last worked in: the last of its `lane:<key>` refs, as a task gains each ref after
 * those it has. `null` while it names none, or its tasks load.
 */
function useLastLane(task: TaskId): string | null {
  const refs = useTasks([task]).data?.find((candidate) => candidate.id === task)?.refs ?? [];
  const ref = refs.filter((candidate) => candidate.startsWith("lane:") && candidate.length > "lane:".length).at(-1);
  return ref === undefined ? null : ref.slice("lane:".length);
}

/**
 * A task's details, `children` (the task's row in a task details sheet's list), with the way to the task's work. The
 * details show no lane of their own: the Agents page's lane screen is the one place a lane's work shows, and the
 * details ask the app to move there (`showLaneScreen`).
 *
 * While the task has a lane, an Open work button above the task moves to that lane's screen: an open lane of the task
 * the Dori status lists (a working one, else another open one), else the last of its closed lanes, the one whose
 * workflow runs and subagents were saved on the task last (`useSavedLaneDag`), else, once the status is read, the last
 * lane the task names in its refs (`useLastLane`).
 *
 * A Start that opens a manual lane (`useStartTask`), whichever row started it, says above the task that its lane is
 * starting until the server answers; once the answer names the lane, the app moves to the lane's screen, once per
 * Start, which takes control of its terminal as it starts (the request's `start`). A Start that opened no lane (the
 * server runs no supervisor, so only the status changed) leaves the details alone, and one that failed says why above
 * the task. Only a Start this view drives, one it opened or sees pending, does so: a settled one an earlier view
 * handled, which the mutation cache still keeps, does not move details opened later.
 *
 * A request to show the task's thread (`showTaskWork`), from a notification, a link, or Needs attention, moves to the
 * lane's screen when the task has a lane, whose conversation holds the thread's decision and request cards; whether it
 * has one is known once the task and the Dori status are read. Without a lane, both a request and Open work
 * open the task's thread directly in the chat.
 */
export function TaskWithLane({ task, children }: { task: TaskId; children: ReactNode }) {
  const m = useMessages();
  const t = m.details.lane;
  const openThread = useContext(OpenThreadInChat);
  const request = useSyncExternalStore(subscribeThreadRequests, () => threadRequests.get(task));
  // A task has one thread, which Dori opens with the task's first lane.
  const thread = useChatThreads({ taskId: task }).data?.[0];
  const shownTask = useTasks([task]).data?.find((candidate) => candidate.id === task);
  // The details show no lane's screen, so the status is not followed with `watch`.
  const { snapshot, error } = useSupervisorStatus(true, { watch: false });
  const saved = useSavedLaneDag(task);
  const lastLane = useLastLane(task);
  const latest = useManualStart(task);
  // The Start this view opens (none handled it yet) or sees pending, followed once settled; a settled one an earlier
  // view handled, which the mutation cache still keeps, is left alone.
  const [driven, setDriven] = useState<object | null>(null);
  if (
    latest !== undefined &&
    driven !== latest.mutation &&
    (latest.state.status === "pending" || seenOf(latest.mutation).opened !== true)
  ) {
    setDriven(latest.mutation);
  }
  const start = latest?.mutation === driven ? latest : undefined;
  const seen = start === undefined ? undefined : seenOf(start.mutation);
  const settled = start !== undefined && start.state.status !== "pending";
  const startedKey = start?.state.status === "success" ? (start.state.data?.laneKey ?? null) : null;
  const starting = start?.state.status === "pending";
  const startError = start?.state.status === "error" ? start.state.error : null;
  const lanes = snapshot === null ? [] : openLanes(snapshot).filter((lane) => lane.task === task);
  const openLane = lanes.find((lane) => laneStatus(lane) === "working") ?? lanes[0];
  // The lane Open work moves to: an open one, else the one whose workflow was saved on the task last, else the last
  // lane the task names, once the status says that no lane of the task is open.
  const laneKey = openLane?.key ?? saved?.laneKey ?? (snapshot === null ? null : lastLane);
  // Whether the task has a lane is known once the task and the Dori status (or why it could not be read) are.
  const lanesKnown = (snapshot !== null || error !== null) && shownTask !== undefined;
  useLayoutEffect(() => {
    if (seen === undefined || !settled || seen.opened === true) return;
    seen.opened = true;
    if (startedKey !== null) showLaneScreen({ laneKey: startedKey, task, start: true });
  }, [seen, settled, startedKey]);
  useLayoutEffect(() => {
    if (request === undefined || threadRequests.get(task) !== request) return;
    if (laneKey !== null) {
      threadRequests.delete(task);
      showLaneScreen({ laneKey, task, start: false });
    } else if (lanesKnown && thread !== undefined) {
      threadRequests.delete(task);
      openThread?.(thread, request.message);
    }
  }, [task, request, laneKey, lanesKnown, thread, openThread]);
  const startNote = starting ? (
    <li className="px-4 pt-2">
      <LaneStarting laneKey={null} />
    </li>
  ) : (
    startError !== null && (
      <li className="px-4 pt-2">
        <LaneStartFailed error={startError} />
      </li>
    )
  );
  return (
    <>
      {startNote}
      {(laneKey !== null || thread !== undefined) && (
        <li className="flex justify-end px-4 pt-2">
          <Button
            size="sm"
            variant="secondary"
            icon={<MessagesSquare />}
            label={t.openWork}
            onClick={() => {
              if (laneKey !== null) showLaneScreen({ laneKey, task, start: false });
              else if (thread !== undefined) openThread?.(thread, null);
            }}
          />
        </li>
      )}
      {children}
    </>
  );
}
