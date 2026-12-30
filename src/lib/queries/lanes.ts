import { keepPreviousData, useMutation, useMutationState, useQuery, type MutationState } from "@tanstack/react-query";
import type { ManualLaneStartReply, Workspace, WorkspaceId, WorkspaceLaneMachines, WorkspaceLaneStartReply } from "@/lib/bindings";
import { LocalizedError } from "@/lib/error-messages";
import { randomId } from "@/lib/random-id";
import { ApiFailure } from "@/web/session";
import { openWorkspaceLane, readLaneMachines } from "@/web/lane-terminal";
import type { SupervisorMachine } from "@/lib/supervisor-status";
import type { Messages } from "@/locales/en";

/**
 * The request id of each lane start the server has not answered yet, by what it starts: a retry after a lost answer, or
 * after an answer that the lane could not be confirmed, repeats it, so the server answers with the lane that try opened
 * instead of opening another.
 */
const unansweredStarts = new Map<string, string>();

/** How a start that opened no lane reads: no machine had room (`held`), or its start could not be confirmed. */
type StartFailures = {
  held: (m: Messages, detail: string) => string;
  unconfirmed: (m: Messages, detail: string) => string;
};

/**
 * Has the server open the lane `send` asks for under a request id, `name` telling what it is for. Gives the answer of
 * the lane that started, or `null` when the server runs no supervisor, so that no agent can start; throws otherwise.
 */
export async function startLane<Reply extends ManualLaneStartReply | WorkspaceLaneStartReply>(
  name: string,
  send: (requestId: string) => Promise<Reply>,
  failures: StartFailures,
): Promise<Extract<Reply, { outcome: "started" }> | null> {
  const requestId = unansweredStarts.get(name) ?? randomId();
  unansweredStarts.set(name, requestId);
  let reply: ManualLaneStartReply | WorkspaceLaneStartReply;
  try {
    reply = await send(requestId);
  } catch (error) {
    // Only a request that got no answer at all (a network error) may have opened a lane.
    if (error instanceof TypeError) throw new LocalizedError((m) => m.app.connection.disconnected);
    unansweredStarts.delete(name);
    if (error instanceof ApiFailure && error.code === "no-supervisor") return null;
    throw error;
  }
  const { outcome } = reply;
  if (outcome === "unconfirmed") {
    const { detail } = reply;
    throw new LocalizedError((m) => failures.unconfirmed(m, detail));
  }
  unansweredStarts.delete(name);
  if (outcome === "held") {
    const { detail } = reply;
    throw new LocalizedError((m) => failures.held(m, detail));
  }
  return reply as Extract<Reply, { outcome: "started" }>;
}

/** How long what machines can open a lane is taken as still true: their room changes as lanes come and go. */
const LANE_MACHINES_STALE_MS = 30_000;

/**
 * Where a lane without a task opens in each of `workspaces` and which machines cannot open one, asked again once a
 * workspace's machine or repository or the state of one of `machines` changes. `undefined` until the server answers,
 * and from one that does not tell.
 */
export function useLaneMachines(
  workspaces: readonly Workspace[],
  machines: readonly SupervisorMachine[] | undefined,
  enabled: boolean,
): WorkspaceLaneMachines[] | undefined {
  const facts = [workspaces.map(({ id, machine, repository }) => [id, machine, repository]), machines?.map(({ label, state }) => [label, state])];
  const { data } = useQuery({
    queryKey: ["laneMachines", facts],
    queryFn: readLaneMachines,
    enabled,
    retry: false,
    staleTime: LANE_MACHINES_STALE_MS,
    refetchInterval: LANE_MACHINES_STALE_MS,
    placeholderData: keepPreviousData,
  });
  return data;
}

const openLaneKey = ["openLane"] as const;

/** A lane to open: its workspace, and the machine the owner picked, or `null` to leave that to Dori. */
type LaneToOpen = { readonly workspace: WorkspaceId; readonly machine: string | null };

/**
 * Opens a lane in a workspace for the owner to work in without a task, and gives its key. Its agent waits for the owner
 * in a new worktree of the workspace's repository, or in the default folder of one without a repository. A retry on
 * another machine is another lane: the one asked for before may still open where it was asked for.
 */
export function useOpenLane() {
  return useMutation({
    mutationKey: openLaneKey,
    mutationFn: async ({ workspace, machine }: LaneToOpen): Promise<string> => {
      const reply = await startLane(
        `workspace:${workspace}:${machine ?? ""}`,
        (requestId) => openWorkspaceLane(workspace, machine, requestId),
        { held: (m, detail) => (machine === null ? m.app.openLane.held(detail) : m.app.openLane.heldPicked(detail)), unconfirmed: (m, detail) => m.app.openLane.unconfirmed(detail) },
      );
      if (reply === null) throw new LocalizedError((m) => m.app.openLane.noDori);
      return reply.laneKey;
    },
  });
}

/**
 * How the last lane opened from this app is doing, whichever view asked for it, in `workspace` or in any: kept while
 * the owner looks elsewhere, so that a start still under way or one that failed shows when they come back.
 */
export function useLaneOpening(workspace?: WorkspaceId): MutationState<string, Error, LaneToOpen> | undefined {
  return useMutationState({
    filters: { mutationKey: openLaneKey },
    select: (mutation) => mutation.state as MutationState<string, Error, LaneToOpen>,
  })
    .filter((state) => workspace === undefined || state.variables?.workspace === workspace)
    .at(-1);
}
