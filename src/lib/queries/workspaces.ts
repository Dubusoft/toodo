import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { commands, type NewWorkspace, type Workspace, type WorkspaceId } from "@/lib/bindings";
import { unwrap } from "./command";
import { queryKeys } from "./keys";
import { useArchiveMutation } from "./archive";

export function useWorkspaces() {
  return useQuery({
    queryKey: queryKeys.workspaces,
    queryFn: () => unwrap(commands.listWorkspaces()),
    // Every change is announced or made here, so a view that opens on a list just loaded need not load it again.
    staleTime: 30_000,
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
