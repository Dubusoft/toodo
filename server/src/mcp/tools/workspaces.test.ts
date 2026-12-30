import { expect, test } from "bun:test";
import { taskId } from "../../domain/model.ts";
import { memoryStorage } from "../../storage/storage-fixtures.ts";
import * as R from "./requests.ts";
import { createTaskIn, storageWithWorkspace, toolFailure } from "./tool-fixtures.ts";
import { archiveWorkspace, createWorkspace, listWorkspaces, updateWorkspace } from "./workspaces.ts";

test("Workspace metadata updates keep omitted fields and clear nulls", () => {
  const storage = memoryStorage();
  const created = createWorkspace(storage, R.createWorkspace({
    name: "Planning", description: "# Notes", repository: "discord:tasks", machine: "mac-mini",
  }));
  expect(created.machine).toBe("mac-mini");
  const updated = updateWorkspace(storage, R.updateWorkspace({ id: created.id, name: "Renamed" }));
  expect(updated.description).toBe("# Notes");
  expect(updated.repository).toBe("discord:tasks");
  expect(updated.machine).toBe("mac-mini");
  expect(updateWorkspace(storage, R.updateWorkspace({ id: created.id, machine: "local" })).machine).toBe("local");
  expect(listWorkspaces(storage)[0]!.machine).toBe("local");

  const cleared = updateWorkspace(storage, R.updateWorkspace({
    id: created.id, description: null, repository: null, machine: null,
  }));
  expect(cleared.name).toBe("Renamed");
  expect(cleared.description).toBeNull();
  expect(cleared.repository).toBeNull();
  expect(cleared.machine).toBeNull();
  expect(Object.keys(cleared).sort()).toEqual(["archivedAt", "description", "id", "machine", "name", "repository"]);
});

test("Archiving a workspace requires confirmation and no active work", () => {
  const { storage, ws } = storageWithWorkspace();
  const task = createTaskIn(storage, ws.id)("Add login");
  storage.setTaskStatus(taskId(task.id), "in_progress");
  const archive = (confirm: boolean) => archiveWorkspace(storage, R.archiveWorkspace({ id: ws.id, confirm }));

  const active = toolFailure(() => archive(true));
  expect(active.kind).toBe("rejected");
  expect(active.message).toContain("#1 (in_progress)");
  expect(active.message).toContain("pause_task");
  expect(listWorkspaces(storage)).toHaveLength(1);

  storage.concludeTask(taskId(task.id), "Not needed", null);
  const preview = archive(false);
  expect(preview.confirmed).toBe(false);
  expect(preview.message).toContain('"confirm": true');
  expect(listWorkspaces(storage)).toHaveLength(1);

  const archived = archive(true);
  expect(archived.confirmed).toBe(true);
  expect(archived.workspace.id).toBe(ws.id);
  expect(listWorkspaces(storage)).toEqual([]);
  expect(storage.archivedWorkspaces()).toHaveLength(1);
  expect(storage.reviewTasks().filter((stored) => stored.id === task.id)).toHaveLength(1);

  const again = toolFailure(() => archive(true));
  expect(again.code).toBe("workspaceNotFound");
  expect(again.message).toContain("list_workspaces");
});
