import { expect, test } from "bun:test";
import { guidelineId, workspaceId } from "../domain/model.ts";
import { expectFailure, memoryStorage, workspace } from "./storage-fixtures.ts";

test("Guidelines list rules before memories in the order they were added", () => {
  const storage = memoryStorage();
  const toodo = workspace(storage).id;
  const other = workspace(storage, "Other").id;
  const lesson = storage.addGuideline({ workspaceId: toodo, kind: "memory", body: "CI runs no tests" });
  storage.addGuideline({ workspaceId: toodo, kind: "rule", body: "Write English" });
  storage.addGuideline({ workspaceId: other, kind: "rule", body: "Elsewhere" });
  storage.addGuideline({ workspaceId: toodo, kind: "memory", body: "Bindings are generated" });
  storage.addGuideline({ workspaceId: toodo, kind: "rule", body: "Never commit" });
  expect(storage.listGuidelines(toodo).map(({ body }) => body)).toEqual([
    "Write English", "Never commit", "CI runs no tests", "Bindings are generated",
  ]);
  expect(lesson).toMatchObject({
    workspaceId: toodo, kind: "memory", body: "CI runs no tests", createdAt: 100, updatedAt: 100,
  });
  expectFailure(() => storage.listGuidelines(workspaceId(99)), { kind: "workspace_not_found", workspace: 99 });
});

test("Updating a guideline keeps its creation time", () => {
  const storage = memoryStorage();
  const toodo = workspace(storage).id;
  const lesson = storage.addGuideline({ workspaceId: toodo, kind: "memory", body: "Draft" });
  storage.setClock(() => 200);
  const updated = storage.updateGuideline(lesson.id, "rule", "Run clippy");
  expect(updated).toMatchObject({ kind: "rule", body: "Run clippy", createdAt: 100, updatedAt: 200 });
  expect(storage.getGuideline(lesson.id)).toEqual(updated);
});

test("A memory keeps its effect until one is given, and a rule is always unrated", () => {
  const storage = memoryStorage();
  const toodo = workspace(storage).id;
  const lesson = storage.addGuideline({ workspaceId: toodo, kind: "memory", body: "Draft" });
  expect(lesson.effect).toBe("unrated");
  expect(storage.updateGuideline(lesson.id, "memory", "Draft", "harmful").effect).toBe("harmful");
  expect(storage.updateGuideline(lesson.id, "memory", "Rewritten").effect).toBe("harmful");
  expect(storage.updateGuideline(lesson.id, "memory", "Rewritten", "helped").effect).toBe("helped");
  expect(storage.updateGuideline(lesson.id, "rule", "Run clippy").effect).toBe("unrated");
  expect(storage.updateGuideline(lesson.id, "rule", "Run clippy", "helped").effect).toBe("unrated");
  expect(storage.listGuidelines(toodo)).toEqual([storage.getGuideline(lesson.id)!]);
});

test("Missing guidelines and workspaces are reported", () => {
  const storage = memoryStorage();
  const toodo = workspace(storage).id;
  const missing = guidelineId(42);
  expect(storage.getGuideline(missing)).toBeNull();
  expectFailure(() => storage.updateGuideline(missing, "rule", "Missing"), { kind: "guideline_not_found", guideline: 42 });
  expectFailure(() => storage.deleteGuideline(missing), { kind: "guideline_not_found", guideline: 42 });
  storage.archiveWorkspace(toodo);
  expectFailure(() => storage.addGuideline({ workspaceId: toodo, kind: "rule", body: "Orphan" }),
    { kind: "workspace_not_found", workspace: toodo });
});

test("Global guidelines join each workspace's own: rules before memories, global before local", () => {
  const storage = memoryStorage();
  const toodo = workspace(storage).id;
  const other = workspace(storage, "Other").id;
  storage.addGuideline({ workspaceId: toodo, kind: "memory", body: "Toodo memory" });
  const globalMemory = storage.addGuideline({ workspaceId: null, kind: "memory", body: "Global memory" });
  storage.addGuideline({ workspaceId: toodo, kind: "rule", body: "Toodo rule" });
  storage.addGuideline({ workspaceId: other, kind: "rule", body: "Other rule" });
  storage.addGuideline({ workspaceId: null, kind: "rule", body: "Global rule" });
  storage.addGuideline({ workspaceId: null, kind: "rule", body: "Second global rule" });
  const bodies = (list: { body: string }[]) => list.map(({ body }) => body);

  expect(globalMemory).toMatchObject({ workspaceId: null, kind: "memory", createdAt: 100, updatedAt: 100 });
  expect(bodies(storage.listEffectiveGuidelines(toodo))).toEqual([
    "Global rule", "Second global rule", "Toodo rule", "Global memory", "Toodo memory",
  ]);
  expect(bodies(storage.listEffectiveGuidelines(other))).toEqual([
    "Global rule", "Second global rule", "Other rule", "Global memory",
  ]);
  expect(bodies(storage.listGlobalGuidelines())).toEqual(["Global rule", "Second global rule", "Global memory"]);
  // The workspace's own list leaves the global ones out.
  expect(bodies(storage.listGuidelines(toodo))).toEqual(["Toodo rule", "Toodo memory"]);
  expectFailure(() => storage.listEffectiveGuidelines(workspaceId(99)), { kind: "workspace_not_found", workspace: 99 });
});

test("Global guidelines are updated and deleted by id and outlive every workspace", () => {
  const storage = memoryStorage();
  const toodo = workspace(storage).id;
  const global = storage.addGuideline({ workspaceId: null, kind: "memory", body: "Draft" });
  storage.setClock(() => 200);
  const updated = storage.updateGuideline(global.id, "rule", "Write English");
  expect(updated).toEqual({ ...global, kind: "rule", body: "Write English", updatedAt: 200 });
  const local = storage.addGuideline({ workspaceId: toodo, kind: "rule", body: "Local" });
  storage.archiveWorkspace(toodo);
  storage.purgeWorkspace(toodo);
  expect(storage.getGuideline(local.id)).toBeNull();
  expect(storage.listGlobalGuidelines()).toEqual([updated]);
  expect(storage.deleteGuideline(global.id)).toEqual(updated);
  expect(storage.listGlobalGuidelines()).toEqual([]);
});

test("Deleting returns the guideline and purging the workspace deletes the rest", () => {
  const storage = memoryStorage();
  const toodo = workspace(storage).id;
  const rule = storage.addGuideline({ workspaceId: toodo, kind: "rule", body: "Write English" });
  const memory = storage.addGuideline({ workspaceId: toodo, kind: "memory", body: "CI runs no tests" });
  expect(storage.deleteGuideline(rule.id)).toEqual(rule);
  expect(storage.listGuidelines(toodo)).toEqual([memory]);
  storage.archiveWorkspace(toodo);
  storage.purgeWorkspace(toodo);
  expect(storage.getGuideline(memory.id)).toBeNull();
});
