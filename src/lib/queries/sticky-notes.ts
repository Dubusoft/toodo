import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  commands,
  type NewStickyNote,
  type StickyNote,
  type StickyNoteEdit,
  type StickyNoteId,
} from "@/lib/bindings";
import { unwrap } from "./command";
import { queryKeys } from "./keys";

/** The open sticky notes: posted, taken by the lead, or asked about; the oldest first. */
export function useStickyNotes() {
  return useQuery({
    queryKey: queryKeys.openStickyNotes,
    queryFn: () => unwrap(commands.listStickyNotes({ open: true })),
  });
}

/** The registered and dismissed sticky notes, the latest first, a page at a time; loaded only while `enabled`. */
export function useClosedStickyNotes(enabled: boolean) {
  return useInfiniteQuery({
    queryKey: queryKeys.closedStickyNotes,
    queryFn: ({ pageParam }) => unwrap(commands.listStickyNotes({ open: false, before: pageParam })),
    initialPageParam: null as StickyNoteId | null,
    // The server answers a full page while there may be more; an empty one ends them.
    getNextPageParam: (page: StickyNote[]) => (page.length === 0 ? undefined : page[page.length - 1].id),
    enabled,
  });
}

/**
 * A command that changes a sticky note; the lists refetch once it lands, without holding back
 * the callbacks of `mutate` until they have.
 */
function useStickyNoteMutation<T>(mutationFn: (variables: T) => Promise<StickyNote>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.stickyNotes }),
  });
}

/** The ID of the latest placeholder note: negative, so it never matches a note the server keeps. */
let lastPlaceholderId = 0;

/** Whether `note` stands in for a note still being posted (see `useCreateStickyNote`). */
export function isPostingStickyNote(note: StickyNote): boolean {
  return note.id < 0;
}

/**
 * Posts a new note. It shows at once at the end of the open notes as a placeholder
 * (`isPostingStickyNote`), which the server's note replaces once it lands, and a refused post
 * takes off again; notes other posts add meanwhile stay. The lists refetch once the server
 * answers, without holding back the callbacks of `mutate`.
 */
export function useCreateStickyNote() {
  const queryClient = useQueryClient();
  const updateOpen = (update: (notes: StickyNote[]) => StickyNote[]) =>
    queryClient.setQueryData<StickyNote[]>(queryKeys.openStickyNotes, (notes) => notes && update(notes));
  return useMutation({
    mutationFn: (note: NewStickyNote) => unwrap(commands.createStickyNote(note)),
    onMutate: async ({ workspaceId, body, autopilot }) => {
      const tempId = --lastPlaceholderId;
      // A refetch on its way predates the post; a first load has nothing to fall back to.
      await queryClient.cancelQueries({
        queryKey: queryKeys.openStickyNotes,
        predicate: (query) => query.state.data !== undefined,
      });
      updateOpen((notes) => [
        ...notes,
        {
          id: tempId,
          workspaceId,
          body,
          status: "posted",
          threadId: null,
          question: null,
          answer: null,
          answeredAt: null,
          taskIds: [],
          createdAt: Math.floor(Date.now() / 1000),
          takenAt: null,
          closedAt: null,
          closeNote: null,
          overdue: false,
          autopilot: autopilot ?? true,
        },
      ]);
      return { tempId };
    },
    onSuccess: (created, _note, { tempId }) =>
      updateOpen((notes) =>
        notes.some((note) => note.id === created.id)
          ? notes.filter((note) => note.id !== tempId)
          : notes.map((note) => (note.id === tempId ? created : note)),
      ),
    onError: (_error, _note, context) => {
      if (context !== undefined) updateOpen((notes) => notes.filter((note) => note.id !== context.tempId));
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.stickyNotes }),
  });
}

/** Changes a note still on the board; the server refuses one the lead has taken. */
export function useUpdateStickyNote() {
  return useStickyNoteMutation(({ id, edit }: { id: StickyNoteId; edit: StickyNoteEdit }) =>
    unwrap(commands.updateStickyNote(id, edit)),
  );
}

/** Keeps a posted note from the lead while the owner edits it, or lets it go once the edit
 * closes. The holds and releases run one after another, so a release never overtakes the hold
 * it ends. */
export function useHoldStickyNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, held }: { id: StickyNoteId; held: boolean }) => unwrap(commands.holdStickyNote(id, held)),
    scope: { id: "hold-sticky-note" },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.stickyNotes }),
  });
}

/** Takes a note still on the board off it, as dismissed; the server refuses one the lead has taken. */
export function useRemoveStickyNote() {
  return useStickyNoteMutation((id: StickyNoteId) => unwrap(commands.removeStickyNote(id)));
}

/**
 * Answers the question the lead asks about a note, which goes back to the lead at once with the answer. The note
 * shows answered as soon as the server has the answer, ahead of the lists' refetch, so its answer form never shows
 * again in between; the server refuses a note the lead no longer asks about.
 */
export function useAnswerStickyNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, answer }: { id: StickyNoteId; answer: string }) => unwrap(commands.answerStickyNote(id, answer)),
    onSuccess: (answered) => {
      queryClient.setQueryData<StickyNote[]>(queryKeys.openStickyNotes, (notes) =>
        notes?.map((note) => (note.id === answered.id ? answered : note)),
      );
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.stickyNotes }),
  });
}
