import { expect, test } from "bun:test";
import { guideline } from "../../commands/types.ts";
import { guidelineId, taskId } from "../../domain/model.ts";
import { memoryStorage } from "../../storage/storage-fixtures.ts";
import { taskDetails } from "./queries.ts";
import * as R from "./requests.ts";
import { createTaskIn, storageWithWorkspace, toolFailure } from "./tool-fixtures.ts";
import {
  addGuideline, archiveWorkspace, createWorkspace, getGuidelines, listWorkspaces,
  removeGuideline, taskGuidelines, updateGuideline, updateWorkspace,
} from "./workspaces.ts";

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

test("Tasks read the global guidelines with their workspace's, which agents cannot change", () => {
  const { storage, ws } = storageWithWorkspace();
  const task = createTaskIn(storage, ws.id)("Add login");
  const local = addGuideline(storage, R.addGuideline({ workspace_id: ws.id, kind: "rule", body: "Write English" }));
  const global = guideline(storage.addGuideline({ workspaceId: null, kind: "rule", body: "Never push to main" }));
  const globalMemory = guideline(storage.addGuideline({ workspaceId: null, kind: "memory", body: "CI is slow" }));

  expect(getGuidelines(storage, R.getGuidelines({ scope: "global" }))).toEqual({
    workspace: null, guidelines: [global, globalMemory],
  });
  const effective = getGuidelines(storage, R.getGuidelines({ workspace_id: ws.id }));
  expect(effective).toEqual({ workspace: { id: ws.id, name: "toodo" }, guidelines: [global, local, globalMemory] });
  expect(taskDetails(storage, task.id).guidelines).toEqual(effective.guidelines);

  // Agents change only the guidelines of a workspace, however they come by a global id.
  for (const run of [
    () => updateGuideline(storage, R.updateGuideline({ id: global.id, body: "Push anywhere" })),
    () => removeGuideline(storage, R.removeGuideline({ id: global.id })),
  ]) {
    const error = toolFailure(run);
    expect(error.code).toBe("rejected");
    expect(error.message).toContain("Settings > AI guidelines");
    expect(error.message).toContain("add_guideline");
  }
  expect(storage.listGlobalGuidelines().map(guideline)).toEqual([global, globalMemory]);

  // Once the workspace is archived, its tasks still carry the global guidelines.
  storage.archiveWorkspace(ws.id);
  expect(taskGuidelines(storage, ws.id)).toEqual([global, globalMemory]);
});

test("Guidelines round trip and get_task includes them", () => {
  const { storage, ws } = storageWithWorkspace();
  const task = createTaskIn(storage, ws.id)("Add login");
  const added = addGuideline(storage, R.addGuideline({ workspace_id: ws.id, body: "  Ask before migrating " }));
  expect(added.kind).toBe("memory");
  expect(added.body).toBe("Ask before migrating");
  const rule = addGuideline(storage, R.addGuideline({ workspace_id: ws.id, kind: "rule", body: "Write English" }));
  const updated = updateGuideline(storage, R.updateGuideline({ id: added.id, kind: "rule" }));
  expect([updated.kind, updated.body]).toEqual(["rule", "Ask before migrating"]);

  const listed = getGuidelines(storage, R.getGuidelines({ workspace_id: ws.id }));
  expect(listed.workspace?.name).toBe("toodo");
  expect(listed.guidelines).toEqual([updated, rule]);
  expect(taskDetails(storage, R.getTask({ id: task.id }).id).guidelines).toEqual(listed.guidelines);
  expect(removeGuideline(storage, R.removeGuideline({ id: rule.id }))).toEqual(rule);

  for (const run of [
    () => updateGuideline(storage, R.updateGuideline({ id: 999, body: "x" })),
    () => removeGuideline(storage, R.removeGuideline({ id: 999 })),
  ]) {
    const error = toolFailure(run);
    expect(error.code).toBe("guidelineNotFound");
    expect(error.message).toContain("get_guidelines");
  }
  for (const run of [
    () => getGuidelines(storage, R.getGuidelines({ workspace_id: 999 })),
    () => addGuideline(storage, R.addGuideline({ workspace_id: 999, body: "x" })),
  ]) {
    const error = toolFailure(run);
    expect(error.code).toBe("workspaceNotFound");
    expect(error.message).toContain("list_workspaces");
  }
});

test("Memories rated no_effect or harmful stay in get_guidelines but not with tasks, and rules are never rated", () => {
  const { storage, ws } = storageWithWorkspace();
  const task = createTaskIn(storage, ws.id)("Add login");
  const rule = addGuideline(storage, R.addGuideline({ workspace_id: ws.id, kind: "rule", body: "Write English" }));
  const kept = addGuideline(storage, R.addGuideline({ workspace_id: ws.id, body: "Use bun" }));
  const noEffect = addGuideline(storage, R.addGuideline({ workspace_id: ws.id, body: "CI is slow" }));
  const harmful = addGuideline(storage, R.addGuideline({ workspace_id: ws.id, body: "Skip tests" }));
  const globalMemory = guideline(storage.addGuideline({ workspaceId: null, kind: "memory", body: "Global" }));
  storage.updateGuideline(guidelineId(globalMemory.id), "memory", "Global", "harmful");
  expect(kept.effect).toBe("unrated");

  const helped = updateGuideline(storage, R.updateGuideline({ id: kept.id, effect: "helped" }));
  expect([helped.body, helped.effect]).toEqual(["Use bun", "helped"]);
  const rated = [
    updateGuideline(storage, R.updateGuideline({ id: noEffect.id, effect: "no_effect" })),
    updateGuideline(storage, R.updateGuideline({ id: harmful.id, effect: "harmful" })),
  ];
  // Rewriting a memory without an effect keeps its rating.
  expect(updateGuideline(storage, R.updateGuideline({ id: kept.id, body: "Use bun 1.4" })).effect).toBe("helped");

  const listed = getGuidelines(storage, R.getGuidelines({ workspace_id: ws.id })).guidelines;
  expect(listed.map(({ id, effect }) => [id, effect])).toEqual([
    [rule.id, "unrated"], [globalMemory.id, "harmful"], [kept.id, "helped"],
    [rated[0]!.id, "no_effect"], [rated[1]!.id, "harmful"],
  ]);
  const handed = taskGuidelines(storage, ws.id).map(({ id }) => id);
  expect(handed).toEqual([rule.id, kept.id]);
  expect(taskDetails(storage, task.id).guidelines.map(({ id }) => id)).toEqual(handed);

  const error = toolFailure(() => updateGuideline(storage, R.updateGuideline({ id: rule.id, effect: "helped" })));
  expect(error.code).toBe("rejected");
  expect(error.message).toContain("rate only memories");
  expect(storage.getGuideline(guidelineId(rule.id))?.effect).toBe("unrated");
});
