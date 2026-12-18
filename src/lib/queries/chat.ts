import {
  infiniteQueryOptions,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import {
  commands,
  type ChatChannel,
  type ChatChannelEdit,
  type ChatChannelId,
  type ChatFormAnswer,
  type ChatMessage,
  type ChatMessageId,
  type ChatPlace,
  type ChatThread,
  type ChatThreadEdit,
  type ChatThreadFilter,
  type ChatThreadId,
  type ChatView,
  type NewChatThread,
} from "@/lib/bindings";
import { platform } from "@/platform";
import { unwrap } from "./command";
import { queryKeys } from "./keys";

function chatOptions(place: ChatPlace | null) {
  const initialPageParam: ChatMessageId | null = null;
  return infiniteQueryOptions({
    queryKey: queryKeys.chatMessages(place),
    queryFn:
      place === null
        ? skipToken
        : ({ pageParam }: { pageParam: ChatMessageId | null }) => unwrap(commands.listChat(place, pageParam)),
    initialPageParam,
    getNextPageParam: (page) => (page.hasEarlier ? (page.messages[0]?.id ?? null) : null),
    // Reuse the prefetched page on entry. Chat changes and reconnects still invalidate it.
    staleTime: 30_000,
  });
}

/**
 * The messages of a channel or thread of the chat with the agent connected over MCP: pages, the
 * latest first, refetched on chat-changed events (see `useServerEvents`). Nothing is read without
 * a place (`null`), as for a lane whose task has no thread.
 */
export function useChat(place: ChatPlace | null) {
  return useInfiniteQuery(chatOptions(place));
}

/** The message `id`, with the channel and thread it was written in; a deleted one fails with `chatMessageNotFound`. */
export function findChatMessage(id: ChatMessageId): Promise<ChatMessage> {
  return unwrap(commands.getChatMessage(id));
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
export function watchUnreadChat(queryClient: QueryClient) {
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

/**
 * Saves the answers given so far on the form of the agent's message as its draft, replacing the earlier one, so
 * every device opens the form with them.
 */
export function useSaveChatFormDraft() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, answers }: { messageId: ChatMessageId; answers: ChatFormAnswer[] }) =>
      unwrap(commands.saveChatFormDraft(messageId, answers)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
}

/**
 * Submits an answer to every item of the form on the agent's message, which the agent receives as the person's
 * message; `clientId` names the submission, so a retry stores it once.
 */
export function useSubmitChatForm() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, answers, clientId }: { messageId: ChatMessageId; answers: ChatFormAnswer[]; clientId: string }) =>
      unwrap(commands.submitChatForm(messageId, answers, clientId)),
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
