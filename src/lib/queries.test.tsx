import { QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, onTestFinished, test, vi } from "vitest";
// First, so the queries below load the mocked bindings.
import { mocked, mockedEvents } from "@/test/app";
import type { ChatMessage, ChatPlace, ChatView } from "@/lib/bindings";
import { appLanguageKey } from "@/lib/i18n";
import { queryKeys, useAddGuideline, useChat, useChatChannels, useChatThreads, useServerEvents } from "@/lib/queries";

/** The lists of guidelines a client caches: the global one and two workspaces'. */
const guidelineLists = [queryKeys.guidelines(null), queryKeys.guidelines(1), queryKeys.guidelines(2)];

/** A client holding every list of `guidelineLists`, and which of them are invalidated now. */
function guidelinesClient() {
  const client = new QueryClient();
  for (const key of guidelineLists) client.setQueryData(key, []);
  const invalidated = () => guidelineLists.map((key) => client.getQueryState(key)?.isInvalidated);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { invalidated, wrapper };
}

test("a tasks-changed event refetches the tasks, their links, the archive, and reviews", () => {
  const client = new QueryClient();
  const changed: QueryKey[] = [
    queryKeys.tasks,
    queryKeys.taskRelations,
    queryKeys.archive,
    queryKeys.review("2026-11-01", "2026-11-30"),
  ];
  const unchanged: QueryKey[] = [queryKeys.workspaces, queryKeys.reviewSnapshots, queryKeys.chat];
  client.setQueryData(queryKeys.tasks, { pages: [], pageParams: [] });
  for (const key of [...changed.slice(1), ...unchanged]) client.setQueryData(key, []);
  for (const event of [
    mockedEvents.tasksChanged,
    mockedEvents.workspacesChanged,
    mockedEvents.guidelinesChanged,
    mockedEvents.chatChanged,
    mockedEvents.appLanguageChanged,
    mockedEvents.stickyNotesChanged,
  ]) {
    event.listen.mockResolvedValue(() => {});
  }
  renderHook(() => useServerEvents(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  const onTasksChanged = mockedEvents.tasksChanged.listen.mock.lastCall?.[0];
  expect(onTasksChanged).toBeDefined();
  onTasksChanged?.({ event: "tasks-changed", id: 1, payload: { workspaceId: 1 } });

  for (const key of changed) expect(client.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
  for (const key of unchanged) expect(client.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(false);
});

test("a chat-changed event refetches the chat and nothing else", () => {
  const client = new QueryClient();
  client.setQueryData(queryKeys.chat, { pages: [], pageParams: [] });
  client.setQueryData(queryKeys.workspaces, []);
  for (const event of [
    mockedEvents.tasksChanged,
    mockedEvents.workspacesChanged,
    mockedEvents.guidelinesChanged,
    mockedEvents.chatChanged,
    mockedEvents.appLanguageChanged,
    mockedEvents.stickyNotesChanged,
  ]) {
    event.listen.mockResolvedValue(() => {});
  }
  renderHook(() => useServerEvents(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  mockedEvents.chatChanged.listen.mock.lastCall?.[0]({ event: "chat-changed", id: 2, payload: null });

  expect(client.getQueryState(queryKeys.chat)?.isInvalidated).toBe(true);
  expect(client.getQueryState(queryKeys.workspaces)?.isInvalidated).toBe(false);
});

test("a change to the chat or the sticky notes, and coming back, clear settled notifications", async () => {
  localStorage.setItem("toodo-server-token", "device-token");
  const getNotifications = vi.fn(async () => []);
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ getNotifications }) },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(navigator, "serviceWorker");
    localStorage.clear();
  });
  for (const event of Object.values(mockedEvents)) event.listen.mockResolvedValue(() => {});
  const client = new QueryClient();
  renderHook(() => useServerEvents(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  mockedEvents.chatChanged.listen.mock.lastCall?.[0]({ event: "chat-changed", id: 1, payload: null });
  await waitFor(() => expect(getNotifications).toHaveBeenCalledTimes(1));
  mockedEvents.stickyNotesChanged.listen.mock.lastCall?.[0]({ event: "sticky-notes-changed", id: 2, payload: null });
  await waitFor(() => expect(getNotifications).toHaveBeenCalledTimes(2));
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(getNotifications).toHaveBeenCalledTimes(3));
});

test.each([
  { place: { thread: 5 }, warm: true },
  { place: { channel: 2 }, warm: false },
] satisfies { place: ChatPlace; warm: boolean }[])("new unread messages in $place are ready before opening", async ({ place, warm }) => {
  for (const event of Object.values(mockedEvents)) event.listen.mockResolvedValue(() => {});
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const message: ChatMessage = {
    id: 18, body: "New reply", channelId: 2, threadId: place.thread ?? null, author: "agent", at: 2,
    deliveredAt: null, ackedAt: null, handledAt: null, handledReplyId: null, handledTaskId: null,
    overdue: false, actions: [], chosen: null, choices: [], changeable: false, actionsClosed: null, form: null, formOf: null, choiceOf: null,
    attachments: [],
  };
  const page: ChatView = {
    agent: { name: "Agent", avatarUrl: null }, messages: [message], hasEarlier: false, typingUntil: null, activity: null,
  };
  const channels = [
    { id: 1, name: "general", createdAt: 1, push: true, unread: 0 },
    { id: 2, name: "work", createdAt: 1, push: true, unread: 0 },
  ];
  const thread = {
    id: 5, channelId: 2, taskId: 7, title: "Ship", status: "open" as const, createdAt: 1, closedAt: null,
    unread: 0, lastMessageAt: 1, lastMessage: "Earlier", awaitingAt: null, awaitingQuestion: null, stickyNoteId: null,
  };
  mocked.listChat.mockClear().mockResolvedValue({ status: "ok", data: page });
  mocked.markChatRead.mockClear();
  mocked.listChatChannels.mockResolvedValue({ status: "ok", data: channels });
  mocked.listChatThreads.mockResolvedValue({ status: "ok", data: [thread] });
  const list = renderHook(() => {
    useServerEvents();
    return [useChatChannels().data, useChatThreads({}).data];
  }, { wrapper });
  await waitFor(() => expect(list.result.current).toEqual([channels, [thread]]));
  if (warm) client.setQueryData(queryKeys.chatMessages(place), {
    pages: [{ ...page, messages: [{ ...message, id: 17, body: "Earlier" }] }],
    pageParams: [null],
  });

  if (warm) {
    mocked.listChatThreads.mockResolvedValue({
      status: "ok", data: [{ ...thread, unread: 1, lastMessageAt: 2, lastMessage: "New reply" }],
    });
  } else {
    mocked.listChatChannels.mockResolvedValue({
      status: "ok", data: channels.map((channel) => channel.id === 2 ? { ...channel, unread: 1 } : channel),
    });
  }
  await act(async () => {
    await mockedEvents.chatChanged.listen.mock.lastCall?.[0]({ event: "chat-changed", id: 2, payload: null });
  });

  await waitFor(() => expect(client.getQueryData(queryKeys.chatMessages(place))).toMatchObject({ pages: [page] }));
  expect(mocked.listChat.mock.calls).toEqual([[place, null]]);
  expect(mocked.markChatRead).not.toHaveBeenCalled();
  const opened = renderHook(() => useChat(place), { wrapper });
  expect(opened.result.current.data?.pages[0]?.messages.at(-1)?.id).toBe(18);
  expect(opened.result.current.isFetching).toBe(false);
});

test("a sticky-notes-changed event refetches the open and past notes and not the chat", () => {
  const client = new QueryClient();
  client.setQueryData(queryKeys.openStickyNotes, []);
  client.setQueryData(queryKeys.closedStickyNotes, { pages: [], pageParams: [] });
  client.setQueryData(queryKeys.chat, { pages: [], pageParams: [] });
  for (const event of [
    mockedEvents.tasksChanged,
    mockedEvents.workspacesChanged,
    mockedEvents.guidelinesChanged,
    mockedEvents.chatChanged,
    mockedEvents.appLanguageChanged,
    mockedEvents.stickyNotesChanged,
  ]) {
    event.listen.mockResolvedValue(() => {});
  }
  renderHook(() => useServerEvents(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  mockedEvents.stickyNotesChanged.listen.mock.lastCall?.[0]({ event: "sticky-notes-changed", id: 3, payload: null });

  expect(client.getQueryState(queryKeys.openStickyNotes)?.isInvalidated).toBe(true);
  expect(client.getQueryState(queryKeys.closedStickyNotes)?.isInvalidated).toBe(true);
  expect(client.getQueryState(queryKeys.chat)?.isInvalidated).toBe(false);
});

test("a guidelines-changed event refetches its workspace's guidelines, and every list for a global one", () => {
  const { invalidated, wrapper } = guidelinesClient();
  for (const event of [
    mockedEvents.tasksChanged,
    mockedEvents.workspacesChanged,
    mockedEvents.guidelinesChanged,
    mockedEvents.chatChanged,
    mockedEvents.appLanguageChanged,
    mockedEvents.stickyNotesChanged,
  ]) {
    event.listen.mockResolvedValue(() => {});
  }
  renderHook(() => useServerEvents(), { wrapper });

  const onGuidelinesChanged = mockedEvents.guidelinesChanged.listen.mock.lastCall?.[0];
  onGuidelinesChanged?.({ event: "guidelines-changed", id: 1, payload: { workspaceId: 1 } });
  expect(invalidated()).toEqual([false, true, false]);

  onGuidelinesChanged?.({ event: "guidelines-changed", id: 2, payload: { workspaceId: null } });
  expect(invalidated()).toEqual([true, true, true]);
});

test("a guideline added to a workspace refetches its list, and a global one every list", async () => {
  const added = { kind: "rule" as const, effect: "unrated" as const, createdAt: 1700000000, updatedAt: 1700000000 };
  mocked.addGuideline.mockResolvedValue({ status: "ok", data: { ...added, id: 1, workspaceId: 2, body: "Run the tests." } });
  mocked.addGlobalGuideline.mockResolvedValue({ status: "ok", data: { ...added, id: 2, workspaceId: null, body: "Write English." } });
  const { invalidated, wrapper } = guidelinesClient();
  const { result } = renderHook(() => useAddGuideline(), { wrapper });

  await result.current.mutateAsync({ workspaceId: 2, kind: "rule", body: "Run the tests." });
  expect(mocked.addGuideline).toHaveBeenLastCalledWith({ workspaceId: 2, kind: "rule", body: "Run the tests." });
  expect(mocked.addGlobalGuideline).not.toHaveBeenCalled();
  expect(invalidated()).toEqual([false, false, true]);

  await result.current.mutateAsync({ workspaceId: null, kind: "rule", body: "Write English." });
  expect(mocked.addGlobalGuideline).toHaveBeenLastCalledWith({ kind: "rule", body: "Write English." });
  expect(invalidated()).toEqual([true, true, true]);
});

test("an app-language-changed event takes each language set elsewhere", () => {
  const client = new QueryClient();
  client.setQueryData(appLanguageKey, null);
  for (const event of [
    mockedEvents.tasksChanged,
    mockedEvents.workspacesChanged,
    mockedEvents.guidelinesChanged,
    mockedEvents.chatChanged,
    mockedEvents.appLanguageChanged,
    mockedEvents.stickyNotesChanged,
  ]) {
    event.listen.mockResolvedValue(() => {});
  }
  renderHook(() => useServerEvents(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  const onAppLanguageChanged = mockedEvents.appLanguageChanged.listen.mock.lastCall?.[0];
  for (const [id, language] of ["ko", "en", "ko", null].entries()) {
    onAppLanguageChanged?.({ event: "app-language-changed", id, payload: language as "ko" | "en" | null });
    expect(client.getQueryData(appLanguageKey)).toBe(language);
  }
});
