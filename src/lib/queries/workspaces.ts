import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  commands,
  type Guideline,
  type GuidelineId,
  type GuidelineUpdate,
  type NewGlobalGuideline,
  type NewWorkspace,
  type Workspace,
  type WorkspaceId,
} from "@/lib/bindings";
import { unwrap } from "./command";
import { queryKeys } from "./keys";
import { useArchiveMutation } from "./archive";

export function useWorkspaces() {
  return useQuery({
    queryKey: queryKeys.workspaces,
    queryFn: () => unwrap(commands.listWorkspaces()),
  });
}

export function useCreateWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (workspace: NewWorkspace) => unwrap(commands.createWorkspace(workspace)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.workspaces }),
  });
}

/** Saves an edited workspace's name, description, or repository. */
export function useUpdateWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (workspace: Workspace) => unwrap(commands.updateWorkspace(workspace)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.workspaces, exact: true }),
  });
}

/** Archives a workspace with its tasks. */
export function useDeleteWorkspace() {
  return useArchiveMutation((id: WorkspaceId) => unwrap(commands.deleteWorkspace(id)));
}

/**
 * The guidelines the tasks of a workspace follow: the global rules, its own rules, the global
 * memory, then its own memory, each in the order they were added. With null, the global
 * guidelines alone, rules first.
 */
export function useGuidelines(workspaceId: WorkspaceId | null) {
  return useQuery({
    queryKey: queryKeys.guidelines(workspaceId),
    queryFn: () => unwrap(commands.listEffectiveGuidelines(workspaceId)),
  });
}

/**
 * Refetches the guidelines a change in `workspaceId` touches: that workspace's, or every list
 * when a global guideline (null) changed, since every workspace follows the global ones.
 */
export function invalidateGuidelines(queryClient: QueryClient, workspaceId: WorkspaceId | null) {
  return queryClient.invalidateQueries({
    queryKey: workspaceId === null ? queryKeys.allGuidelines : queryKeys.guidelines(workspaceId),
  });
}

/** Commands that change a guideline; each answers with it, whose scope names the lists to refetch. */
function useGuidelineMutation<T>(mutationFn: (variables: T) => Promise<Guideline>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (guideline) => invalidateGuidelines(queryClient, guideline.workspaceId),
  });
}

/** Adds a guideline to a workspace, or a global one when `workspaceId` is null. */
export function useAddGuideline() {
  return useGuidelineMutation(
    ({ workspaceId, ...guideline }: NewGlobalGuideline & { workspaceId: WorkspaceId | null }) =>
      unwrap(
        workspaceId === null
          ? commands.addGlobalGuideline(guideline)
          : commands.addGuideline({ workspaceId, ...guideline }),
      ),
  );
}

/** Replaces the kind and body of a guideline. */
export function useUpdateGuideline() {
  return useGuidelineMutation((guideline: GuidelineUpdate) => unwrap(commands.updateGuideline(guideline)));
}

/** Deletes a guideline for good. */
export function useDeleteGuideline() {
  return useGuidelineMutation((id: GuidelineId) => unwrap(commands.deleteGuideline(id)));
}
