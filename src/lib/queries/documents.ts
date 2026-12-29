import { useEffect } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { commands, type TaskDocument, type TaskDocumentPart, type TaskId } from "@/lib/bindings";
import { CommandFailure, unwrap } from "./command";
import { queryKeys } from "./keys";

/**
 * The documents of a task, oldest first, without their text. A server older than documents does not know the command,
 * and its tasks have none.
 */
export function useTaskDocuments(task: TaskId) {
  return useQuery({
    queryKey: queryKeys.taskDocuments(task),
    queryFn: () =>
      unwrap(commands.listTaskDocuments(task)).catch((error: unknown): TaskDocument[] => {
        if (error instanceof CommandFailure && error.code === "unknownCommand") return [];
        throw error;
      }),
  });
}

/**
 * The text of `document`, read part after part from its start to its end, each once the one before it is in. A part of
 * another revision than the first means the document was replaced in between, so it is read again from the start. After
 * a part that could not be read the reading waits for `retry`, keeping the text read so far.
 *
 * `text` is null until the first part is in; while more is to come, it ends at its last line break, so no line shows
 * cut in two. `percent` tells how much of the document it holds.
 */
export function useTaskDocumentText(document: TaskDocument) {
  const { data, error, fetchStatus, hasNextPage, isFetchNextPageError, fetchNextPage, refetch } = useInfiniteQuery({
    queryKey: queryKeys.taskDocumentText(document.id, document.revision),
    queryFn: ({ pageParam }) => unwrap(commands.getTaskDocument(document.id, pageParam, null)),
    initialPageParam: 0,
    getNextPageParam: (part: TaskDocumentPart) => part.nextOffset,
    staleTime: Infinity,
  });
  const parts = data?.pages ?? [];
  const revision = parts[0]?.document.revision;
  const changed = parts.findIndex((part) => part.document.revision !== revision);
  const current = changed < 0 ? parts : parts.slice(0, changed);
  useEffect(() => {
    if (fetchStatus !== "idle" || error !== null) return;
    if (changed >= 0) void refetch();
    else if (hasNextPage) void fetchNextPage();
  }, [fetchStatus, error, changed, hasNextPage, refetch, fetchNextPage]);

  const read = current.map((part) => part.text).join("");
  const complete = data !== undefined && changed < 0 && !hasNextPage;
  const lineEnd = read.lastIndexOf("\n");
  const length = current[0]?.document.length ?? document.length;
  const readTo = current.at(-1)?.nextOffset ?? (complete ? length : 0);
  return {
    text: data === undefined ? null : complete || lineEnd < 0 ? read : read.slice(0, lineEnd + 1),
    complete,
    percent: length === 0 ? 100 : Math.floor((readTo * 100) / length),
    // While a retry runs the failure is past.
    failure: fetchStatus === "idle" ? error : null,
    retry: () => void (isFetchNextPageError ? fetchNextPage() : refetch()),
  };
}
