import { expect, test } from "bun:test";
import { finish, memoryStorage, newTask, workspace } from "./storage-fixtures.ts";
import { watchedTasks } from "./task-watch.ts";

test("Watched tasks are the live tasks' statuses, resolutions, and titles", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const shelved = workspace(storage, "Shelved");
  const [planned, active, review, done, dropped, archived] = ["Planned", "Active", "Review", "Done", "Dropped", "Archived"]
    .map((title) => storage.createTask(newTask(ws, title)).id);
  const hidden = storage.createTask(newTask(shelved, "Hidden")).id;
  storage.setTaskStatus(active, "in_progress");
  storage.setTaskStatus(review, "in_progress");
  storage.setTaskStatus(review, "in_review");
  finish(storage, done);
  storage.concludeTask(dropped, "Not needed", null);
  storage.archiveTask(archived);
  storage.archiveWorkspace(shelved.id);

  const byId = (a: { id: number }, b: { id: number }) => a.id - b.id;
  const watched = watchedTasks(storage.db).sort(byId);
  expect(watched).toEqual(
    storage.listAllTasks().map(({ id, status, resolution, title }) => ({ id, status, resolution, title })).sort(byId),
  );
  expect(watched.map(({ id, status, resolution }) => [id, status, resolution])).toEqual([
    [planned, "planned", null],
    [active, "in_progress", null],
    [review, "in_review", null],
    [done, "done", "merged"],
    [dropped, "done", "not_adopted"],
  ]);
  expect(watched.some(({ id }) => id === hidden)).toBe(false);
});
