import { expect, test } from "bun:test";
import { memoryStorage } from "../storage/storage-fixtures.ts";
import { commandFailure as failure } from "./command-fixtures.ts";
import { MAX_TASK_PAGE, taskQuery } from "./types.ts";
import { createWorkspace } from "./workspaces.ts";

test("Workspace metadata is stored without interpreting the repository", () => {
  const storage = memoryStorage();
  const created = createWorkspace(storage, { name: " toodo ", description: "# Planning", repository: "discord:tasks" });
  expect(created).toEqual({ id: created.id, name: "toodo", description: "# Planning", repository: "discord:tasks", machine: null, archivedAt: null });
  expect(createWorkspace(storage, { name: "dori", description: null, repository: null, machine: " mac-mini " }).machine).toBe("mac-mini");
  expect(createWorkspace(storage, { name: "notes", description: null, repository: null, machine: "  " }).machine).toBeNull();
  expect(failure(() => createWorkspace(storage, { name: " ", description: null, repository: null })).code).toBe("invalidInput");
});

test("A task list filter bounds the page and the IDs", () => {
  const invalid = (filter: Parameters<typeof taskQuery>[0]) => failure(() => taskQuery(filter)).code === "invalidInput";
  expect(invalid({ limit: 0 })).toBe(true);
  expect(invalid({ limit: MAX_TASK_PAGE + 1 })).toBe(true);
  expect(taskQuery({ limit: 1 }).limit).toBe(1);
  expect(taskQuery({ limit: MAX_TASK_PAGE }).limit).toBe(MAX_TASK_PAGE);
  const ids = (count: number) => ({ ids: Array.from({ length: count }, (_, index) => index + 1) });
  expect(invalid(ids(MAX_TASK_PAGE + 1))).toBe(true);
  expect(taskQuery(ids(MAX_TASK_PAGE)).ids).toHaveLength(MAX_TASK_PAGE);
  expect(taskQuery({ statuses: [] }).statuses).toEqual([]);
});
