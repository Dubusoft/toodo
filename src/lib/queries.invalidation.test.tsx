import { QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, test } from "vitest";
// First, so the queries below load the mocked bindings.
import { mocked } from "@/test/app";
import { queryKeys, useCompleteTask, useDeleteWorkspace, usePauseTask, useSetReviewTimeZone } from "@/lib/queries";

const underTasks: QueryKey[] = [queryKeys.taskRelations, queryKeys.archive];
const underReview: QueryKey[] = [queryKeys.review("2026-11-01", "2026-11-30"), queryKeys.reviewTimeZone];
const elsewhere: QueryKey[] = [queryKeys.reviewSnapshots, queryKeys.chat];

/** A client holding every key under test, and which of them are invalidated now. */
function seededClient() {
  const client = new QueryClient();
  client.setQueryData(queryKeys.tasks, { pages: [], pageParams: [] });
  for (const key of [queryKeys.workspaces, ...underTasks, ...underReview, ...elsewhere]) client.setQueryData(key, []);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const isInvalidated = (key: QueryKey) => client.getQueryState(key)?.isInvalidated;
  return { isInvalidated, wrapper };
}

test.each([
  { name: "useCompleteTask", hook: useCompleteTask, run: () => mocked.completeTask, variables: 1 },
  { name: "usePauseTask", hook: usePauseTask, run: () => mocked.pauseTask, variables: 1 },
])("$name refetches the tasks, their links, the archive, and reviews, and not the workspaces", async ({ hook, run, variables }) => {
  run().mockResolvedValue({ status: "ok", data: null } as never);
  const { isInvalidated, wrapper } = seededClient();
  const { result } = renderHook(() => hook(), { wrapper });

  await act(() => result.current.mutateAsync(variables));

  for (const key of [queryKeys.tasks, ...underTasks, ...underReview]) expect(isInvalidated(key), JSON.stringify(key)).toBe(true);
  for (const key of [queryKeys.workspaces, ...elsewhere]) expect(isInvalidated(key), JSON.stringify(key)).toBe(false);
});

test("deleting a workspace refetches the workspaces too", async () => {
  mocked.deleteWorkspace.mockResolvedValue({ status: "ok", data: null });
  const { isInvalidated, wrapper } = seededClient();
  const { result } = renderHook(() => useDeleteWorkspace(), { wrapper });

  await act(() => result.current.mutateAsync(1));

  for (const key of [queryKeys.tasks, queryKeys.workspaces, ...underTasks, ...underReview]) {
    expect(isInvalidated(key), JSON.stringify(key)).toBe(true);
  }
  for (const key of elsewhere) expect(isInvalidated(key), JSON.stringify(key)).toBe(false);
});

test("setting the review time zone refetches the reviews and not the tasks", async () => {
  mocked.setReviewTimeZone.mockResolvedValue({ status: "ok", data: null } as never);
  const { isInvalidated, wrapper } = seededClient();
  const { result } = renderHook(() => useSetReviewTimeZone(), { wrapper });

  await act(() => result.current.mutateAsync(null));

  for (const key of underReview) expect(isInvalidated(key), JSON.stringify(key)).toBe(true);
  for (const key of [queryKeys.tasks, ...underTasks, queryKeys.workspaces, ...elsewhere]) {
    expect(isInvalidated(key), JSON.stringify(key)).toBe(false);
  }
});
