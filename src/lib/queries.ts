import { useEffect } from "react";
import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import {
  commands,
  events,
  type BackupSettings,
  type ChatAttachment,
  type ChatAttachmentId,
  type ChatChannel,
  type ChatChannelEdit,
  type ChatChannelId,
  type ChatMessage,
  type ChatMessageId,
  type ChatPlace,
  type ChatThread,
  type ChatThreadEdit,
  type ChatThreadFilter,
  type ChatThreadId,
  type ChatView,
  type NewChatThread,
  type CommandError,
  type CriterionId,
  type Guideline,
  type GuidelineId,
  type GuidelineUpdate,
  type NewGlobalGuideline,
  type NewTask,
  type NewWorkspace,
  type ReviewSnapshotId,
  type SaveReviewSnapshotRequest,
  type NewStickyNote,
  type StickyNote,
  type StickyNoteEdit,
  type StickyNoteId,
  type Task,
  type TaskEdit,
  type TaskId,
  type TaskListFilter,
  type TaskResolution,
  type TaskStatus,
  type Timestamp,
  type Workspace,
  type WorkspaceId,
} from "@/lib/bindings";
import { commandErrorMessage, LocalizedError } from "@/lib/error-messages";
import { appLanguageKey, useMessages } from "@/lib/i18n";
import { randomId } from "@/lib/random-id";
import { downloadBackup, downloadExport, uploadRestore } from "@/web/files";
import type { ManualLaneStartNoLane } from "@/lib/api";
import type { Messages } from "@/locales/en";
import { ApiFailure, apiRequest } from "@/web/session";
import { startManualLane } from "@/web/lane-terminal";
import { notify, taskStatusAlerts } from "@/lib/task-alerts";
import { platform } from "@/platform";

type CommandResult<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

export class CommandFailure extends LocalizedError {
  readonly kind: CommandError["kind"];
  readonly code: CommandError["code"];

  constructor(error: CommandError) {
    super((m) => commandErrorMessage(error, m));
    this.name = "CommandFailure";
    this.kind = error.kind;
    this.code = error.code;
  }
}

export async function unwrap<T>(result: Promise<CommandResult<T>>): Promise<T> {
  const outcome = await result;
  if (outcome.status === "error") {
    throw new CommandFailure(outcome.error);
  }
  return outcome.data;
}

export const queryKeys = {
  workspaces: ["workspaces"] as const,
  /**
   * The guidelines the tasks of a workspace follow, the global ones with its own; with null, the
   * global ones alone. Refetched on the workspace's guidelines-changed events, and with every
   * other list on those of a global guideline (see `invalidateGuidelines`).
   */
  guidelines: (workspaceId: WorkspaceId | null) => ["guidelines", workspaceId] as const,
  /** Every list of guidelines: the global one and each workspace's, which holds the global ones too. */
  allGuidelines: ["guidelines"] as const,
  /**
   * Tasks of every workspace, loaded in pages (see `useTasks`): dependencies cross workspaces,
   * so they are loaded together. Not `["task-list"]` alone, which held one plain list before.
   */
  tasks: ["task-list", "pages"] as const,
  /** Related links between tasks; under "tasks", so a tasks-changed event refetches them. */
  taskRelations: ["tasks", "relations"] as const,
  /** Deleted workspaces and tasks; under "tasks", so a tasks-changed event refetches them. */
  archive: ["tasks", "archive"] as const,
  /** The files attached to a task; under "tasks", so a tasks-changed event refetches them. */
  taskAttachments: (task: TaskId) => ["tasks", "attachments", task] as const,
  backups: ["backups"] as const,
  backupSettings: ["backup-settings"] as const,
  backupStatus: ["backup-status"] as const,
  mcpServerInfo: ["mcp-server-info"] as const,
  review: (from: string, to: string) => ["review", from, to] as const,
  /** Under "review", so changing it refetches every review. */
  reviewTimeZone: ["review", "time-zone"] as const,
  /** Not under "review": saved reviews never change with the tasks. */
  reviewSnapshots: ["review-snapshots"] as const,
  reviewSnapshot: (id: ReviewSnapshotId) => ["review-snapshots", id] as const,
  /** Everything of the chat with the agent: its channels, threads, and messages. */
  chat: ["chat"] as const,
  /** The messages of a channel or thread, loaded in pages back from the latest message. */
  chatMessages: (place: ChatPlace) => ["chat", "messages", place] as const,
  chatChannels: ["chat", "channels"] as const,
  chatThreads: (filter: ChatThreadFilter) => ["chat", "threads", filter] as const,
  /** Every cached thread list, whatever its filter. */
  chatThreadLists: ["chat", "threads"] as const,
  /** Messages matching a search; under "chat", so new messages refresh the results. */
  chatSearch: (query: string, place: ChatPlace | null) => ["chat", "search", query, place] as const,
  /** The bytes of an attachment as an object URL; not under "chat": a file never changes. */
  chatAttachment: (id: ChatAttachmentId) => ["chat-attachment", id] as const,
  /** The text of an attachment, such as a Markdown file the app shows. */
  chatAttachmentText: (id: ChatAttachmentId) => ["chat-attachment", id, "text"] as const,
  /** Every list of sticky notes, refetched on sticky-notes-changed events. */
  stickyNotes: ["sticky-notes"] as const,
  openStickyNotes: ["sticky-notes", "open"] as const,
  /** The closed notes, loaded in pages back from the latest. */
  closedStickyNotes: ["sticky-notes", "closed"] as const,
};

function chatOptions(place: ChatPlace) {
  const initialPageParam: ChatMessageId | null = null;
  return infiniteQueryOptions({
    queryKey: queryKeys.chatMessages(place),
    queryFn: ({ pageParam }: { pageParam: ChatMessageId | null }) => unwrap(commands.listChat(place, pageParam)),
    initialPageParam,
    getNextPageParam: (page) => (page.hasEarlier ? (page.messages[0]?.id ?? null) : null),
    // Reuse the prefetched page on entry. Chat changes and reconnects still invalidate it.
    staleTime: 30_000,
  });
}

/**
 * The messages of a channel or thread of the chat with the agent connected over MCP: pages, the
 * latest first, refetched on chat-changed events (see `useServerEvents`).
 */
export function useChat(place: ChatPlace) {
  return useInfiniteQuery(chatOptions(place));
}

/** The chat's channels with their unread counts. */
export function useChatChannels() {
  return useQuery({ queryKey: queryKeys.chatChannels, queryFn: () => unwrap(commands.listChatChannels()) });
}

/** The threads `filter` selects, the latest active first. */
export function useChatThreads<T = ChatThread[]>(filter: ChatThreadFilter, select?: (threads: ChatThread[]) => T) {
  return useQuery({ queryKey: queryKeys.chatThreads(filter), queryFn: () => unwrap(commands.listChatThreads(filter)), select });
}

/**
 * Warms newly unread conversations from the same server lists that supply their badges.
 * Do not queue the whole inbox: keep at most four recent candidates and one request in flight
 * so prefetching cannot fill the relay with message pages.
 */
function watchUnreadChat(queryClient: QueryClient) {
  const cache = queryClient.getQueryCache();
  const threadsKey = queryKeys.chatThreads({});
  let channels = new Map<ChatChannelId, ChatChannel>();
  let threads = new Map<ChatThreadId, ChatThread>();
  const queued = new Map<string, ChatPlace>();
  let warming = false;
  const queue = (key: string, place: ChatPlace) => {
    queued.delete(key);
    queued.set(key, place);
    const first = queued.keys().next().value;
    if (queued.size > 4 && first !== undefined) queued.delete(first);
  };
  const warm = async () => {
    warming = true;
    for (const [key, place] of queued) {
      queued.delete(key);
      const unread = place.channel !== undefined ? channels.get(place.channel)?.unread : threads.get(place.thread)?.unread;
      if (!unread) continue;
      const options = chatOptions(place);
      const query = cache.find({ queryKey: options.queryKey });
      if (query?.getObserversCount() || (query !== undefined && query.state.fetchStatus !== "idle")) continue;
      // Opening starts at the newest message. Older pages can be loaded again on demand.
      await queryClient.prefetchInfiniteQuery({ ...options, pages: 1, staleTime: 0, retry: false });
    }
    warming = false;
  };
  const unsubscribe = cache.subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
    if (event.query === cache.find({ queryKey: queryKeys.chatChannels })) {
      const next = queryClient.getQueryData<ChatChannel[]>(queryKeys.chatChannels) ?? [];
      for (const channel of next) {
        if (channel.unread > (channels.get(channel.id)?.unread ?? 0)) queue(`channel:${channel.id}`, { channel: channel.id });
      }
      channels = new Map(next.map((channel) => [channel.id, channel]));
    } else if (event.query === cache.find({ queryKey: threadsKey })) {
      const next = queryClient.getQueryData<ChatThread[]>(threadsKey) ?? [];
      for (const thread of [...next].reverse()) {
        const previous = threads.get(thread.id);
        if (thread.unread > 0 && (thread.unread > (previous?.unread ?? 0) || thread.lastMessageAt !== previous?.lastMessageAt ||
          thread.lastMessage !== previous?.lastMessage)) queue(`thread:${thread.id}`, { thread: thread.id });
      }
      threads = new Map(next.map((thread) => [thread.id, thread]));
    }
    if (!warming && queued.size > 0) void warm();
  });
  return () => {
    unsubscribe();
    queued.clear();
  };
}

/**
 * Clears the unread counts of `places` in the cached channel and thread lists at once, before
 * the server records the read, so every badge and total drawn from them clears with it. Fetches
 * of those lists still on their way are dropped, since their counts predate the read; the lists
 * fetched after the read carry the server's counts.
 */
export async function showChatRead(queryClient: QueryClient, places: readonly ChatPlace[]) {
  const channels = new Set(places.flatMap((place) => (place.channel === undefined ? [] : [place.channel])));
  const threads = new Set(places.flatMap((place) => (place.thread === undefined ? [] : [place.thread])));
  // A first load has nothing to fall back to, so only refetches are dropped.
  const refetching = (query: Query) => query.state.data !== undefined;
  await Promise.all([
    queryClient.cancelQueries({ queryKey: queryKeys.chatChannels, predicate: refetching }),
    queryClient.cancelQueries({ queryKey: queryKeys.chatThreadLists, predicate: refetching }),
  ]);
  queryClient.setQueryData<ChatChannel[]>(queryKeys.chatChannels, (list) =>
    list?.map((channel) => (channels.has(channel.id) && channel.unread > 0 ? { ...channel, unread: 0 } : channel)),
  );
  queryClient.setQueriesData<ChatThread[]>({ queryKey: queryKeys.chatThreadLists }, (list) =>
    list?.map((thread) => (threads.has(thread.id) && thread.unread > 0 ? { ...thread, unread: 0 } : thread)),
  );
}

/**
 * Records that a channel or thread was read up to a message, which clears its unread count: at
 * once in the lists (see `showChatRead`), then as the server counts it. The notifications of what
 * was read leave this device's tray at once too (`clearChatNotifications`).
 */
export function useMarkChatRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ place, upTo }: { place: ChatPlace; upTo: ChatMessageId }) =>
      unwrap(commands.markChatRead(place, upTo)),
    onMutate: ({ place, upTo }) => {
      void platform.clearChatNotifications(place, upTo);
      return showChatRead(queryClient, [place]);
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.chatChannels }),
        queryClient.invalidateQueries({ queryKey: queryKeys.chatThreadLists }),
      ]),
  });
}

/**
 * Records that each of `places` was read up to its latest message, as showing it would, which
 * clears their unread counts: at once in the lists (see `showChatRead`), then as the server
 * counts them. A message that arrives meanwhile stays unread, and so does its notification in this
 * device's tray, which loses those of the messages read (`clearChatNotifications`).
 */
export function useMarkChatPlacesRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (places: readonly ChatPlace[]) =>
      Promise.all(
        places.map(async (place) => {
          const newest = (await unwrap(commands.listChat(place, null))).messages.at(-1)?.id;
          if (newest === undefined) return;
          void platform.clearChatNotifications(place, newest);
          await unwrap(commands.markChatRead(place, newest));
        }),
      ),
    onMutate: (places) => showChatRead(queryClient, places),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
}

export function useCreateChatChannel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => unwrap(commands.createChatChannel(name)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chatChannels }),
  });
}

/**
 * Renames a channel or turns its notifications on or off. A notification switch shows in the
 * cached channel list at once, so the bell and the list's mark turn with the click, and a refused
 * one turns back; the list is refetched once the server answers, so it settles on the server's.
 */
export function useUpdateChatChannel() {
  const queryClient = useQueryClient();
  const showPush = (id: ChatChannelId, push: boolean) =>
    queryClient.setQueryData<ChatChannel[]>(queryKeys.chatChannels, (list) =>
      list?.map((channel) => (channel.id === id ? { ...channel, push } : channel)),
    );
  return useMutation({
    mutationFn: ({ id, edit }: { id: ChatChannelId; edit: ChatChannelEdit }) =>
      unwrap(commands.updateChatChannel(id, edit)),
    onMutate: async ({ id, edit }) => {
      if (edit.push == null) return;
      // A refetch on its way predates the switch; a first load has nothing to fall back to.
      await queryClient.cancelQueries({ queryKey: queryKeys.chatChannels, predicate: (query) => query.state.data !== undefined });
      showPush(id, edit.push);
    },
    onError: (_error, { id, edit }) => {
      if (edit.push != null) showPush(id, !edit.push);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.chatChannels }),
  });
}

/**
 * Saves a new order of the channels, given as the channels in that order. The list shows it at
 * once; the server's answer replaces it only when no later move is on its way, and a refused
 * move loads the order the server keeps.
 */
export function useReorderChatChannels() {
  const queryClient = useQueryClient();
  const mutationKey = ["reorderChatChannels"];
  return useMutation({
    mutationKey,
    mutationFn: (ordered: readonly ChatChannel[]) =>
      unwrap(commands.reorderChatChannels(ordered.map((channel) => channel.id))),
    onMutate: async (ordered) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.chatChannels });
      queryClient.setQueryData(queryKeys.chatChannels, ordered);
    },
    onSuccess: (channels) => {
      if (queryClient.isMutating({ mutationKey }) === 1) queryClient.setQueryData(queryKeys.chatChannels, channels);
    },
    onError: () => queryClient.invalidateQueries({ queryKey: queryKeys.chatChannels }),
  });
}

/** Deletes a channel with its threads and messages. */
export function useDeleteChatChannel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: ChatChannelId) => unwrap(commands.deleteChatChannel(id)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
}

/** Deletes a person's own message with its attachments. */
export function useDeleteChatMessage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: ChatMessageId) => unwrap(commands.deleteChatMessage(id)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
}

export function useCreateChatThread() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (thread: NewChatThread) => unwrap(commands.createChatThread(thread)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
}

/** Retitles a thread, links or unlinks its task, or opens or closes it. */
export function useUpdateChatThread() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, edit }: { id: ChatThreadId; edit: ChatThreadEdit }) => unwrap(commands.updateChatThread(id, edit)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
}

/** The messages the loaded pages of the chat hold, oldest first. */
export function chatMessages(data: InfiniteData<ChatView, unknown>): ChatMessage[] {
  return [...data.pages].reverse().flatMap((page) => page.messages);
}

/**
 * Chooses an action on the agent's message, which the agent receives as the person's message;
 * `clientId` names the click, so a retry stores it once.
 */
export function useChooseChatAction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, key, clientId }: { messageId: ChatMessageId; key: string; clientId: string }) =>
      unwrap(commands.chooseChatAction(messageId, key, clientId)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
}

/** Messages matching `query`, best first; nothing is asked while it is blank. */
export function useSearchChat(query: string, place: ChatPlace | null) {
  const trimmed = query.trim();
  return useQuery({
    queryKey: queryKeys.chatSearch(trimmed, place),
    queryFn: () => unwrap(commands.searchChat(trimmed, place)),
    enabled: trimmed !== "",
  });
}

/** Uploads a file for a message to come; the message takes it by the returned attachment's ID. */
export async function uploadChatAttachment(file: File): Promise<ChatAttachment> {
  const response = await apiRequest(`/api/chat/attachments?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  return (await response.json()) as ChatAttachment;
}

/** The files attached to a task, in the order they were uploaded. */
export function useTaskAttachments(task: TaskId) {
  return useQuery({ queryKey: queryKeys.taskAttachments(task), queryFn: () => unwrap(commands.listTaskAttachments(task)) });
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

/** Where agents reach Toodo's MCP server, and the last request it turned away. */
export function useMcpServerInfo() {
  return useQuery({
    queryKey: queryKeys.mcpServerInfo,
    queryFn: () => commands.mcpServerInfo(),
    refetchInterval: 5000,
  });
}

/** Backups in Toodo's backup directory, newest first. */
export function useBackups() {
  return useQuery({
    queryKey: queryKeys.backups,
    queryFn: () => unwrap(commands.listBackups()),
  });
}

export function useBackupSettings() {
  return useQuery({
    queryKey: queryKeys.backupSettings,
    queryFn: () => commands.getBackupSettings(),
  });
}

/**
 * Whether the latest automatic backup failed. The server checks for a due backup every ten
 * minutes, so this is refetched every minute.
 */
export function useBackupStatus() {
  return useQuery({
    queryKey: queryKeys.backupStatus,
    queryFn: () => commands.getBackupStatus(),
    refetchInterval: 60_000,
  });
}

/** Saving may write an automatic backup right away, so the backup list and status are refetched. */
export function useSaveBackupSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: BackupSettings) => unwrap(commands.saveBackupSettings(settings)),
    onSuccess: (settings) => {
      queryClient.setQueryData(queryKeys.backupSettings, settings);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.backups }),
        queryClient.invalidateQueries({ queryKey: queryKeys.backupStatus }),
      ]);
    },
  });
}

/** Replaces all data with a backup from Toodo's backup directory, by its file name. */
export function useRestoreBackup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => unwrap(commands.restoreBackup(name)),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

/** Downloads a snapshot of the server's database; resolves with its file name. */
export function useDownloadExport() {
  return useMutation({ mutationFn: downloadExport });
}

/** Downloads a backup from the server's backup directory. */
export function useDownloadBackup() {
  return useMutation({ mutationFn: downloadBackup });
}

/** Replaces all data on the server with an uploaded database file. */
export function useUploadRestore() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: uploadRestore,
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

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

/** The workspaces and tasks deleting archived, to restore or purge. */
export function useArchive() {
  return useQuery({ queryKey: queryKeys.archive, queryFn: () => unwrap(commands.listArchive()) });
}

/**
 * Refetches what a change of tasks can change, whether this app made it or the server reports
 * it (tasks-changed, e.g. after an MCP call): the task pages and what loads under them, the
 * task links and the archive (under "tasks"), and reviews.
 */
function invalidateTasks(queryClient: QueryClient) {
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
function useArchiveMutation<T>(mutationFn: (variables: T) => Promise<unknown>) {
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
function invalidateGuidelines(queryClient: QueryClient, workspaceId: WorkspaceId | null) {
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

/** How many finished tasks a page of the task list loads, newest first. */
export const finishedTasksPage = 100;

const openStatuses: TaskStatus[] = ["planned", "in_progress", "in_review"];

/** Loaded tasks, and the ID to load older finished tasks below; null when there are none. */
export type TasksPage = { tasks: Task[]; olderBefore: TaskId | null };

export function listTasks(filter: TaskListFilter): Promise<Task[]> {
  return unwrap(commands.listTasks(filter));
}

/**
 * A page of the task list. The first holds every open task, the newest finished ones, and the
 * finished tasks the open ones depend on; each later page the next older finished tasks. So the
 * first screen loads a bounded number of tasks however long the history grows.
 */
async function loadTasksPage(before: TaskId | null): Promise<TasksPage> {
  const finished = listTasks({ statuses: ["done"], before, limit: finishedTasksPage });
  const olderBefore = (tasks: Task[]) =>
    tasks.length < finishedTasksPage ? null : Math.min(...tasks.map((task) => task.id));
  if (before !== null) {
    const older = await finished;
    return { tasks: older, olderBefore: olderBefore(older) };
  }
  const [open, newest] = await Promise.all([listTasks({ statuses: openStatuses }), finished]);
  const loaded = new Set([...open, ...newest].map((task) => task.id));
  const missing = [...new Set(open.flatMap((task) => task.dependsOn))].filter((id) => !loaded.has(id));
  const chunks: TaskId[][] = [];
  for (let start = 0; start < missing.length; start += finishedTasksPage) {
    chunks.push(missing.slice(start, start + finishedTasksPage));
  }
  const prerequisites = await Promise.all(chunks.map((ids) => listTasks({ ids })));
  return { tasks: [...open, ...newest, ...prerequisites.flat()], olderBefore: olderBefore(newest) };
}

/** Every task the pages loaded, once each, ordered by ID: a page may repeat a task another holds. */
export function loadedTasks(data: InfiniteData<TasksPage, TaskId | null>): Task[] {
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
  // Under the pages' key, so whatever refreshes the pages refreshes these too.
  const extra = useQuery({
    queryKey: [...queryKeys.tasks, "by-id", missing],
    queryFn: () => listTasks({ ids: missing }),
    enabled: paged !== undefined && missing.length > 0,
    staleTime: tasksStaleTime,
  });
  const extraTasks = missing.length === 0 ? [] : (extra.data ?? []);
  if (paged === undefined || extraTasks.length === 0) return pages;
  return { ...pages, data: [...paged, ...extraTasks].sort((a, b) => a.id - b.id) };
}

/**
 * Tasks of every workspace with a milestone or commit in the days `from` to `to`, judged in the
 * review time zone of the server, with the period it judged them by.
 */
export function useReview(from: string, to: string) {
  return useQuery({
    queryKey: queryKeys.review(from, to),
    queryFn: () => unwrap(commands.reviewPeriod(from, to)),
  });
}

/** The time zone the server judges reviewed periods in. */
export function useReviewTimeZone() {
  return useQuery({
    queryKey: queryKeys.reviewTimeZone,
    queryFn: () => unwrap(commands.getReviewTimeZone()),
  });
}

/** Sets the review time zone (`null` for the server's own); every review is refetched. */
export function useSetReviewTimeZone() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (timeZone: string | null) => unwrap(commands.setReviewTimeZone(timeZone)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["review"] }),
  });
}

/** The saved reviews, the most recently saved first. */
export function useReviewSnapshots() {
  return useQuery({
    queryKey: queryKeys.reviewSnapshots,
    queryFn: () => unwrap(commands.listReviewSnapshots()),
  });
}

/** A saved review as it was saved; nothing is loaded while `id` is null. */
export function useReviewSnapshot(id: ReviewSnapshotId | null) {
  return useQuery({
    queryKey: queryKeys.reviewSnapshot(id ?? 0),
    queryFn: () => unwrap(commands.getReviewSnapshot(id ?? 0)),
    enabled: id !== null,
    staleTime: Infinity,
  });
}

export function useSaveReviewSnapshot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: SaveReviewSnapshotRequest) => unwrap(commands.saveReviewSnapshot(request)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.reviewSnapshots }),
  });
}

export function useDeleteReviewSnapshot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: ReviewSnapshotId) => unwrap(commands.deleteReviewSnapshot(id)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.reviewSnapshots }),
  });
}

/**
 * Applies the task, workspace, guideline, chat, and App language changes the server reports
 * while the app is mounted, so a change made on another device or by an agent shows here too.
 */
export function useServerEvents() {
  const queryClient = useQueryClient();
  const { alerts } = useMessages();
  useEffect(() => watchUnreadChat(queryClient), [queryClient]);
  useEffect(() => {
    const subscriptions = [
      events.tasksChanged.listen(async () => {
        const previous = cachedTasks(queryClient);
        await invalidateTasks(queryClient);
        // The app being in focus means the user already sees the change on the task.
        if (previous === undefined || document.hasFocus()) {
          return;
        }
        const next = cachedTasks(queryClient) ?? [];
        notify(taskStatusAlerts(previous, next, alerts)).catch((error: unknown) =>
          console.error("toodo: failed to show status notifications", error),
        );
      }),
      events.workspacesChanged.listen(() =>
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces, exact: true }),
      ),
      events.guidelinesChanged.listen((event) => invalidateGuidelines(queryClient, event.payload.workspaceId)),
      events.chatChanged.listen(() => queryClient.invalidateQueries({ queryKey: queryKeys.chat })),
      events.stickyNotesChanged.listen(() => queryClient.invalidateQueries({ queryKey: queryKeys.stickyNotes })),
      events.appLanguageChanged.listen((event) => queryClient.setQueryData(appLanguageKey, event.payload)),
    ];
    return () => {
      for (const subscription of subscriptions) {
        void subscription.then((unlisten) => unlisten());
      }
    };
  }, [queryClient, alerts]);
}

/**
 * The request id of each web Start the server has not answered yet, by task: a retry after a lost answer, or after an
 * answer that the lane could not be confirmed, repeats it, so the server answers with the lane that try opened instead
 * of opening another.
 */
const unansweredStarts = new Map<TaskId, string>();

/** What the owner is told to fix when a manual start can open no lane at all (`ManualLaneStartNoLane`). */
const NO_LANE: Record<ManualLaneStartNoLane["code"], (m: Messages) => string> = {
  "no-supervisor": (m) => m.tasks.startNoSupervisor,
};

/** The mutation key of task `id`'s Starts (`useStartTask`), which its lane's view reads (`TaskWithLane`). */
export const startTaskKey = (id: TaskId) => ["startTask", id] as const;

/** What a Start asks for: whether a paused task's autopilot lane resumes in place, rather than a manual lane opening. */
export type TaskStartVariables = { resumeInPlace: boolean };

/** What a Start gives: the started task, and the key of the manual lane it opened (null when resumed in place). */
export type TaskStart = { task: Task; laneKey: string | null };

/**
 * Starts planned task `id` from the web app: the server opens a lane for it whose agent waits for the owner, then puts
 * the task in progress in that lane (`startManualLane`). When no machine has room (`held`), the lane's start could not
 * be confirmed, or no lane can open at all (the server runs no supervisor, or the workspace names no repository or
 * machine), the task stays as it was and the start fails with that. A paused (started once, then paused or reopened)
 * manual task resumes the same way, reusing its still-open lane; only a paused task that carries an autopilot lane
 * (`resumeInPlace`) resumes directly, its lane picking the work up again. Every Start of the task carries
 * `startTaskKey(id)`, so the task's details can follow one started anywhere.
 */
export function useStartTask(id: TaskId) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: startTaskKey(id),
    mutationFn: async ({ resumeInPlace }: TaskStartVariables): Promise<TaskStart> => {
      if (resumeInPlace) return { task: await unwrap(commands.startTask(id, null, null)), laneKey: null };
      const requestId = unansweredStarts.get(id) ?? randomId();
      unansweredStarts.set(id, requestId);
      const reply = await startManualLane(id, requestId).catch((error: unknown) => {
        // Only a request that got no answer at all (a network error) may have opened a lane.
        if (!(error instanceof TypeError)) {
          unansweredStarts.delete(id);
          throw error instanceof ApiFailure && error.code !== null && Object.hasOwn(NO_LANE, error.code)
            ? new LocalizedError(NO_LANE[error.code as ManualLaneStartNoLane["code"]])
            : error;
        }
        throw new LocalizedError((m) => m.app.connection.disconnected);
      });
      if (reply.outcome === "unconfirmed") {
        throw new LocalizedError((m) => m.tasks.startUnconfirmed(reply.laneKey, reply.detail));
      }
      unansweredStarts.delete(id);
      if (reply.outcome === "held") throw new LocalizedError((m) => m.tasks.startHeld(reply.detail));
      return { task: reply.task, laneKey: reply.laneKey };
    },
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

/** Pauses a started task: it becomes planned again. */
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
export function useTaskRelations() {
  return useQuery({
    queryKey: queryKeys.taskRelations,
    queryFn: () => unwrap(commands.listTaskRelations()),
  });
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
