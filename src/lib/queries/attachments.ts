import { skipToken, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { commands, type ChatAttachment, type ChatAttachmentId, type TaskId } from "@/lib/bindings";
import { apiRequest } from "@/web/session";
import { unwrap } from "./command";
import { queryKeys } from "./keys";

/** Uploads a file for a message to come; the message takes it by the returned attachment's ID. */
export async function uploadChatAttachment(file: File): Promise<ChatAttachment> {
  const response = await apiRequest(`/api/chat/attachments?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  return (await response.json()) as ChatAttachment;
}

/** The files attached to a task, in the order they were uploaded; none are read for no task (`null`). */
export function useTaskAttachments(task: TaskId | null) {
  return useQuery({
    queryKey: queryKeys.taskAttachments(task),
    queryFn: task === null ? skipToken : () => unwrap(commands.listTaskAttachments(task)),
  });
}

/** Uploads files and attaches them to a task; the task's files are then those the server answers with. */
export function useAttachToTask(task: TaskId) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (files: readonly File[]) => {
      const uploaded: ChatAttachmentId[] = [];
      for (const file of files) uploaded.push((await uploadChatAttachment(file)).id);
      return unwrap(commands.attachToTask(task, uploaded));
    },
    onSuccess: (attached) => queryClient.setQueryData(queryKeys.taskAttachments(task), attached),
  });
}

/** Removes a file from a task and deletes it. */
export function useRemoveTaskAttachment(task: TaskId) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (attachment: ChatAttachmentId) => unwrap(commands.removeTaskAttachment(task, attachment)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.taskAttachments(task) }),
  });
}

/**
 * Object URLs of attachments' bytes, in their order, fetched signed in: an image or link cannot
 * send the token itself. Each URL is kept for as long as the app runs, as the file never changes.
 */
export function useChatAttachmentUrls(ids: readonly ChatAttachmentId[]) {
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: queryKeys.chatAttachment(id),
      queryFn: async () => URL.createObjectURL(await (await apiRequest(`/api/chat/attachments/${id}`)).blob()),
      staleTime: Infinity,
      gcTime: Infinity,
    })),
  });
}

/** An attachment's text, fetched signed in; never refetched, as the file never changes. */
export function useChatAttachmentText(id: ChatAttachmentId) {
  return useQuery({
    queryKey: queryKeys.chatAttachmentText(id),
    queryFn: async () => (await apiRequest(`/api/chat/attachments/${id}`)).text(),
    staleTime: Infinity,
  });
}
