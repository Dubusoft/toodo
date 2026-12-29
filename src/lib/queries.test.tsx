import { QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, onTestFinished, test, vi } from "vitest";
// First, so the queries below load the mocked bindings.
import { mocked, mockedEvents } from "@/test/app";
import type { ChatMessage, ChatPlace, ChatView, TasksChanged, WorkspacesChanged } from "@/lib/bindings";
import { appLanguageKey } from "@/lib/i18n";
import { queryKeys, useChat, useChatChannels, useChatThreads, useServerEvents } from "@/lib/queries";
import { notify } from "@/lib/task-alerts";
import { clientId } from "@/web/client-id";

vi.mock("@/lib/task-alerts", async (original) => ({
  ...(await original<typeof import("@/lib/task-alerts")>()),
  notify: vi.fn(async () => {}),
}));

test("a tasks-changed event refetches the tasks, their links, the archive, and reviews", () => {
  const client = new QueryClient();
  const week = { period: "week" as const, from: "2026-11-02" };
  const changed: QueryKey[] = [
    queryKeys.tasks,
    queryKeys.taskRelations,
    queryKeys.archive,
    queryKeys.review("2026-11-01", "2026-11-30"),
    queryKeys.reviewSummary(week),
    queryKeys.reviewSummaryStatus(week),
  ];
  const unchanged: QueryKey[] = [queryKeys.workspaces, queryKeys.reviewSnapshots, queryKeys.chat];
  client.setQueryData(queryKeys.tasks, { pages: [], pageParams: [] });
  for (const key of [...changed.slice(1), ...unchanged]) client.setQueryData(key, []);
  for (const event of [
    mockedEvents.tasksChanged,
    mockedEvents.workspacesChanged,
    mockedEvents.chatChanged,
    mockedEvents.appLanguageChanged,
    mockedEvents.reviewSummaryChanged,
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

test("a change made in an app loads the tasks again in the other apps only, without a notification", async () => {
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  onTestFinished(() => hasFocus.mockRestore());
  vi.mocked(notify).mockClear();
  for (const event of Object.values(mockedEvents)) event.listen.mockResolvedValue(() => {});
  const client = new QueryClient();
  client.setQueryData(queryKeys.tasks, { pages: [], pageParams: [] });
  renderHook(() => useServerEvents(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const changed = (payload: TasksChanged) =>
    act(async () => mockedEvents.tasksChanged.listen.mock.lastCall?.[0]({ event: "tasks-changed", id: 1, payload }));

  await changed({ workspaceId: null, client: clientId });
  expect(client.getQueryState(queryKeys.tasks)?.isInvalidated).toBe(false);

  await changed({ workspaceId: null, client: "another-app" });
  expect(client.getQueryState(queryKeys.tasks)?.isInvalidated).toBe(true);
  expect(notify).not.toHaveBeenCalled();

  await changed({ workspaceId: 1 });
  expect(notify).toHaveBeenCalledTimes(1);
});

test("workspaces changed in an app load again in the other apps only", () => {
  for (const event of Object.values(mockedEvents)) event.listen.mockResolvedValue(() => {});
  const client = new QueryClient();
  client.setQueryData(queryKeys.workspaces, []);
  renderHook(() => useServerEvents(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const changed = (payload: WorkspacesChanged) =>
    mockedEvents.workspacesChanged.listen.mock.lastCall?.[0]({ event: "workspaces-changed", id: 1, payload });

  changed({ client: clientId });
  expect(client.getQueryState(queryKeys.workspaces)?.isInvalidated).toBe(false);

  changed({ client: "another-app" });
  expect(client.getQueryState(queryKeys.workspaces)?.isInvalidated).toBe(true);
});

test("a chat-changed event refetches the chat and nothing else", () => {
  const client = new QueryClient();
  client.setQueryData(queryKeys.chat, { pages: [], pageParams: [] });
  client.setQueryData(queryKeys.workspaces, []);
  for (const event of [
    mockedEvents.tasksChanged,
    mockedEvents.workspacesChanged,
    mockedEvents.chatChanged,
    mockedEvents.appLanguageChanged,
    mockedEvents.reviewSummaryChanged,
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

test("a review-summary-changed event refetches the summaries and what was asked of the lead, and nothing else", () => {
  const client = new QueryClient();
  const week = { period: "week" as const, from: "2026-11-02" };
  const changed: QueryKey[] = [
    queryKeys.reviewSummary(week),
    queryKeys.reviewSummaryStatus(week),
    queryKeys.reviewSummary({ ...week, workspaceId: 1 }),
  ];
  const unchanged: QueryKey[] = [queryKeys.review("2026-11-02", "2026-11-08"), queryKeys.reviewTimeZone, queryKeys.workspaces];
  for (const key of [...changed, ...unchanged]) client.setQueryData(key, null);
  for (const event of Object.values(mockedEvents)) event.listen.mockResolvedValue(() => {});
  renderHook(() => useServerEvents(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  mockedEvents.reviewSummaryChanged.listen.mock.lastCall?.[0]({
    event: "review-summary-changed",
    id: 3,
    payload: { workspaceId: null, from: "2026-11-02", to: "2026-11-08" },
  });

  for (const key of changed) expect(client.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
  for (const key of unchanged) expect(client.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(false);
});

test("a change to the chat, and coming back, clear settled notifications", async () => {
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
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(getNotifications).toHaveBeenCalledTimes(2));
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
    unread: 0, lastMessageAt: 1, lastMessage: "Earlier", awaitingAt: null, awaitingQuestion: null,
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

test("an app-language-changed event takes each language set elsewhere", () => {
  const client = new QueryClient();
  client.setQueryData(appLanguageKey, null);
  for (const event of [
    mockedEvents.tasksChanged,
    mockedEvents.workspacesChanged,
    mockedEvents.chatChanged,
    mockedEvents.appLanguageChanged,
    mockedEvents.reviewSummaryChanged,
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
