import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { BASELINE_SCHEMA_VERSION, initializeSchema, MIGRATIONS, migrate, schemaVersion } from "./database.ts";
import { taskId } from "../domain/model.ts";
import { finish, memoryStorage, newTask, stored, workspace } from "./storage-fixtures.ts";

for (const version of [90, 91]) {
  test(`version 92 preserves the web's blocker verdict from version ${version}`, () => {
    using db = new Database(":memory:", { strict: true });
    const through = (v: number) => MIGRATIONS.slice(0, v - BASELINE_SCHEMA_VERSION);
    initializeSchema(db, 0, through(version));
    expect(schemaVersion(db)).toBe(version);
    db.run(`INSERT INTO workspaces (name) VALUES ('Example');
      INSERT INTO tasks (workspace_id, type, title, status) VALUES
        (1, 'feat', 'Same second', 'in_progress'), (1, 'feat', 'Resumed', 'in_progress'),
        (1, 'feat', 'Paused', 'planned'), (1, 'feat', 'Waiting', 'planned'),
        (1, 'feat', 'New', 'planned');
      INSERT INTO tasks (workspace_id, type, title, status, resolution) VALUES
        (1, 'feat', 'Finished', 'done', 'completed');
      INSERT INTO task_events (task_id, status, at) VALUES
        (1, 'in_progress', 10), (2, 'in_progress', 12), (3, 'in_progress', 3), (3, 'planned', 10),
        (4, 'in_progress', 4), (4, 'planned', 10), (5, 'planned', 10);
      INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (4, 5);
      INSERT INTO task_notes (task_id, kind, body, at) VALUES
        (1, 'blocker', 'Earlier', 10), (1, 'progress', 'Update', 9), (1, 'blocker', 'Current', 10),
        (2, 'blocker', 'Before resume', 10), (3, 'blocker', 'At pause', 10),
        (4, 'blocker', 'At pause', 10), (5, 'blocker', 'Not paused', 10),
        (6, 'blocker', 'At completion', 10)`);
    migrate(db, through(92));
    expect(schemaVersion(db)).toBe(92);
    expect(db.query("SELECT closed_at FROM task_notes ORDER BY id").values().flat())
      .toEqual([10, null, null, 12, 10, null, null, 10]);
    expect(db.query("SELECT id FROM task_notes WHERE author IS NOT NULL").all()).toEqual([]);
  });
}

const decision = { kind: "decision", body: "Use blue", author: "user", decidedBy: "owner" } as const;

test("a prior search trigger cannot make a missing task or a repeated close succeed", () => {
  const storage = memoryStorage();
  const id = storage.createTask(newTask(workspace(storage), "Palette")).id;
  storage.transaction(() => {
    const { note } = storage.writeTaskNote(id, decision);
    expect(() => storage.writeTaskNote(taskId(99), decision)).toThrow("task 99 does not exist");
    const closed = storage.closeTaskNote(id, note.id, "Withdrawn");
    storage.writeTaskNote(id, decision);
    expect(() => storage.closeTaskNote(id, note.id, "Again")).toThrow("already closed");
    expect(stored(storage, id).notes[0]).toEqual(closed);
  }, "immediate");
});

test("replays return the exact decision even after replacement, withdrawal and readoption", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const id = storage.createTask(newTask(ws, "Palette")).id;
  const first = storage.writeTaskNote(id, { ...decision, effectKey: "first" }).note;
  expect(first).toMatchObject({ author: "user", decidedBy: "owner", closedAt: null });
  storage.setClock(() => 200);
  const input = { ...decision, body: "Use red", supersedes: first.id, effectKey: "second" };
  const second = storage.writeTaskNote(id, input);
  expect(second.task.notes[0]).toEqual({ ...first, closedAt: 200, closedBy: second.note.id });
  expect(storage.writeTaskNote(id, input)).toEqual({ ...second, changed: false });
  const closed = storage.closeTaskNote(id, second.note.id, "Low contrast");
  expect(closed).toEqual({ ...second.note, closedAt: 200, closedNote: "Low contrast" });
  expect(() => storage.closeTaskNote(id, closed.id)).toThrow(/already closed.*get_task/);
  const again = storage.writeTaskNote(id, { ...input, supersedes: null, effectKey: "third" });
  expect(again.task.notes.filter((n) => n.closedAt === null)).toEqual([again.note]);
  expect(again.note.id).not.toBe(closed.id);
  const before = storage.db.query("SELECT total_changes()").values();
  expect(storage.writeTaskNote(id, input)).toEqual({ task: again.task, note: closed, changed: false });
  expect(storage.db.query("SELECT total_changes()").values()).toEqual(before);
  const other = storage.createTask(newTask(ws, "Other")).id;
  expect(storage.writeTaskNote(other, { ...decision, effectKey: "first" }).changed).toBe(true);
  expect(storage.writeTaskNote(other, decision).task.notes).toHaveLength(2);
});

test("only an open decision of the same task can be replaced and a refusal writes nothing", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const id = storage.createTask(newTask(ws, "Layout")).id;
  const other = storage.createTask(newTask(ws, "Other")).id;
  const foreign = storage.writeTaskNote(other, decision).note;
  const withdrawn = storage.writeTaskNote(id, decision).note;
  storage.closeTaskNote(id, withdrawn.id);
  const blocker = storage.writeTaskNote(id, { kind: "blocker", author: "agent", body: "Access" }).note;
  const progress = storage.writeTaskNote(id, { kind: "progress", author: "agent", body: "Draft" }).note;
  const before = stored(storage, id);
  for (const supersedes of [foreign.id, withdrawn.id, blocker.id, progress.id, progress.id + 1, 999]) {
    expect(() => storage.writeTaskNote(id, { ...decision, supersedes })).toThrow(/open decision/);
  }
  expect(() => storage.closeTaskNote(id, progress.id)).toThrow(/progress notes/);
  expect(stored(storage, id)).toEqual(before);
  expect(storage.closeTaskNote(id, blocker.id, "Granted")).toEqual({ ...blocker, closedAt: 100, closedNote: "Granted" });
});

test("starts, resumes, waits returning to work and completion close blockers, not progress", () => {
  const storage = memoryStorage();
  const id = storage.createTask(newTask(workspace(storage), "Review")).id;
  const block = () => storage.writeTaskNote(id, { kind: "blocker", author: "agent", body: "Access" });
  block();
  expect(storage.setTaskStatus(id, "in_progress").notes[0].closedAt).toBe(100);
  storage.pauseTask(id, null);
  block();
  block();
  const progress = storage.addTaskNote(id, "progress", "Asked");
  expect(progress.notes.slice(1, 3).map((n) => n.closedAt)).toEqual([null, null]);
  storage.setClock(() => 200);
  expect(storage.startTask(id, null, []).notes.slice(1, 3).map((n) => n.closedAt)).toEqual([200, 200]);
  storage.waitTask(id, 300, null);
  const waiting = block().note;
  storage.setClock(() => 300);
  storage.endDueWaits();
  expect(stored(storage, id).notes.find((n) => n.id === waiting.id)?.closedAt).toBe(300);
  block();
  expect(storage.completeTask(id, null, []).notes.at(-1)?.closedAt).toBe(300);
});

test("archiving a workspace closes the automatic blockers it frees outside it, not those that wait inside it", () => {
  const storage = memoryStorage();
  const [library, app] = ["Library", "App"].map((name) => workspace(storage, name));
  const [api, inside] = ["API", "Inside"].map((title) => storage.createTask(newTask(library, title)).id);
  const [outside, waiting, other] = ["Outside", "Waiting", "Other"].map((title) =>
    storage.createTask(newTask(app, title)).id);
  for (const id of [inside, outside, waiting]) {
    storage.startTask(id, null, []);
    storage.addDependencies(id, id === waiting ? [api, other] : [api]);
  }
  // A live planned dependent would keep the workspace from being archived.
  storage.archiveTask(outside);
  storage.archiveTask(waiting);
  storage.setClock(() => 200);
  storage.archiveWorkspace(library.id);
  expect(storage.restoreTask(outside).notes[0].closedAt).toBe(200);
  expect(storage.restoreTask(waiting).notes[0].closedAt).toBeNull();
  storage.restoreWorkspace(library.id);
  expect(stored(storage, inside).notes[0].closedAt).toBeNull();
});

for (const action of ["finish", "remove", "archive", "conclude", "delete"]) {
  test(`only the last prerequisite releases the automatic blocker: ${action}`, () => {
    const storage = memoryStorage();
    const ws = workspace(storage);
    const [id, first, last] = ["Dependent", "First", "Last"].map((name) => storage.createTask(newTask(ws, name)).id);
    storage.startTask(id, null, []);
    const automatic = storage.addDependencies(id, [first, last]).task.notes[0];
    storage.writeTaskNote(id, { kind: "blocker", body: automatic.body, author: "agent" });
    const times = () => stored(storage, id).notes.map((n) => n.closedAt);
    finish(storage, first);
    expect(times()).toEqual([null, null]);
    storage.setClock(() => 200);
    switch (action) {
      case "finish": finish(storage, last); break;
      case "remove": storage.removeDependency(id, last); break;
      case "archive": storage.archiveTask(last); break;
      case "conclude": storage.concludeTask(last, "Not needed", null); break;
      case "delete": storage.deleteTask(last); break;
    }
    expect(times()).toEqual([200, null]);
  });
}
