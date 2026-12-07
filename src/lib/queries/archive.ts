import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { commands, type TaskId, type WorkspaceId } from "@/lib/bindings";
import { unwrap } from "./command";
import { queryKeys } from "./keys";

/** The workspaces and tasks deleting archived, to restore or purge. */
export function useArchive() {
  return useQuery({ queryKey: queryKeys.archive, queryFn: () => unwrap(commands.listArchive()) });
}

/**
 * Refetches what a change of tasks can change, whether this app made it or the server reports
 * it (tasks-changed, e.g. after an MCP call): the task pages and what loads under them, the
 * task links and the archive (under "tasks"), and reviews.
 */
export function invalidateTasks(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
    queryClient.invalidateQueries({ queryKey: ["tasks"] }),
    queryClient.invalidateQueries({ queryKey: ["review"] }),
  ]);
}

/**
 * Commands that move workspaces or tasks into or out of the archive, which changes the
 * workspaces as well as the tasks.
 */
export function useArchiveMutation<T>(mutationFn: (variables: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () =>
      Promise.all([
        invalidateTasks(queryClient),
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces, exact: true }),
      ]),
  });
}

export function useRestoreWorkspace() {
  return useArchiveMutation((id: WorkspaceId) => unwrap(commands.restoreWorkspace(id)));
}

/** Deletes an archived workspace for good with its tasks and their history. */
export function usePurgeWorkspace() {
  return useArchiveMutation((id: WorkspaceId) => unwrap(commands.purgeWorkspace(id)));
}

export function useRestoreTask() {
  return useArchiveMutation((id: TaskId) => unwrap(commands.restoreTask(id)));
}

/** Deletes an archived task for good with its history. */
export function usePurgeTask() {
  return useArchiveMutation((id: TaskId) => unwrap(commands.purgeTask(id)));
}
