import { expect, test } from "bun:test";

import { FIRST_CHANNEL } from "../domain/chat.ts";
import { workspaceId } from "../domain/model.ts";
import { stickyNoteId } from "../domain/sticky.ts";
import { createChatThread, listChatThreads } from "./chat-threads.ts";
import { expectFailure, memoryStorage, newTask, workspace } from "./storage-fixtures.ts";
import { CLOSED_PAGE, REMOVED_BY_OWNER } from "./sticky-notes.ts";

test("a posted note is stored once per client id, for a live workspace or none", () => {
  const storage = memoryStorage(100);
  const toodo = workspace(storage);
  const posted = storage.createStickyNote({ workspaceId: toodo.id, body: "Fix login", clientId: "c1" });
  expect(posted).toEqual({
    id: posted.id, workspaceId: toodo.id, body: "Fix login", status: "posted", clientId: "c1", threadId: null,
    taskIds: [], createdAt: 100, updatedAt: 100, takenAt: null, closedAt: null, closeNote: null,
  });
  storage.setClock(() => 200);
  expect(storage.createStickyNote({ workspaceId: null, body: "Again", clientId: "c1" })).toEqual(posted);
  expect(storage.createStickyNote({ workspaceId: null, body: "Loose", clientId: "c2" }).workspaceId).toBeNull();
  expectFailure(() => storage.createStickyNote({ workspaceId: workspaceId(99), body: "Lost", clientId: "c3" }), {
    kind: "workspace_not_found", workspace: 99,
  });
  storage.archiveWorkspace(toodo.id);
  expectFailure(() => storage.createStickyNote({ workspaceId: toodo.id, body: "Archived", clientId: "c4" }), {
    kind: "workspace_not_found", workspace: toodo.id,
  });
  expect(storage.listStickyNotes({ open: true, before: null }).map((n) => n.clientId)).toEqual(["c1", "c2"]);
});

test("the owner edits and removes a note only while it is posted", () => {
  const storage = memoryStorage(100);
  const toodo = workspace(storage);
  const note = storage.createStickyNote({ workspaceId: null, body: "Fix login", clientId: "c1" });
  storage.setClock(() => 150);
  expect(storage.updateStickyNote(note.id, { workspaceId: toodo.id, body: "Fix sign-in" })).toMatchObject({
    workspaceId: toodo.id, body: "Fix sign-in", status: "posted", createdAt: 100, updatedAt: 150,
  });
  storage.setClock(() => 200);
  expect(storage.removeStickyNote(note.id)).toMatchObject({
    status: "dismissed", closedAt: 200, closeNote: REMOVED_BY_OWNER, updatedAt: 200,
  });
  expectFailure(() => storage.removeStickyNote(note.id), { kind: "sticky_note_not_posted", note: note.id, status: "dismissed" });

  const taken = storage.createStickyNote({ workspaceId: null, body: "Ship", clientId: "c2" });
  storage.db.run("UPDATE sticky_notes SET status = 'taken', taken_at = 210 WHERE id = ?1", [taken.id]);
  expectFailure(() => storage.updateStickyNote(taken.id, { workspaceId: null, body: "Ship it" }), {
    kind: "sticky_note_not_posted", note: taken.id, status: "taken",
  });
  expectFailure(() => storage.removeStickyNote(taken.id), { kind: "sticky_note_not_posted", note: taken.id, status: "taken" });
  expect(storage.getStickyNote(taken.id)).toMatchObject({ body: "Ship", status: "taken", takenAt: 210 });
  expectFailure(() => storage.updateStickyNote(stickyNoteId(99), { workspaceId: null, body: "x" }), {
    kind: "sticky_note_not_found", note: 99,
  });
});

test("open notes come oldest first, closed ones a page at a time with their tasks, latest posted first", () => {
  const storage = memoryStorage(100);
  const toodo = workspace(storage);
  const task = storage.createTask(newTask(toodo, "Fix login"));
  const notes = Array.from({ length: CLOSED_PAGE + 2 }, (_, i) =>
    storage.createStickyNote({ workspaceId: null, body: `Note ${i}`, clientId: `c${i}` }));
  const [open, asking] = notes.slice(-2);
  storage.db.run("UPDATE sticky_notes SET status = 'asking', taken_at = 100 WHERE id = ?1", [asking!.id]);
  for (const closed of notes.slice(0, CLOSED_PAGE)) storage.removeStickyNote(closed.id);
  storage.db.run(
    "UPDATE sticky_notes SET status = 'registered', close_note = NULL WHERE id = ?1",
    [notes[0]!.id],
  );
  storage.db.run("INSERT INTO sticky_note_tasks (note_id, task_id) VALUES (?1, ?2)", [notes[0]!.id, task.id]);

  expect(storage.listStickyNotes({ open: true, before: null }).map((n) => [n.id, n.status])).toEqual([
    [open!.id, "posted"], [asking!.id, "asking"],
  ]);
  const firstPage = storage.listStickyNotes({ open: false, before: null });
  expect(firstPage.map((n) => n.id)).toEqual(notes.slice(0, CLOSED_PAGE).map((n) => n.id).reverse());
  const second = storage.listStickyNotes({ open: false, before: firstPage.at(-2)!.id });
  expect(second).toEqual([expect.objectContaining({ id: notes[0]!.id, status: "registered", taskIds: [task.id] })]);

  // A purged task drops off the note it was registered for.
  storage.archiveTask(task.id);
  storage.purgeTask(task.id);
  expect(storage.getStickyNote(notes[0]!.id)?.taskIds).toEqual([]);
});

test("a chat thread names the sticky note asked about in it", () => {
  const storage = memoryStorage(100);
  const note = storage.createStickyNote({ workspaceId: null, body: "Fix login", clientId: "c1" });
  const asked = createChatThread(storage.db, { channel: FIRST_CHANNEL, title: "Note #1", task: null }, 100);
  const other = createChatThread(storage.db, { channel: FIRST_CHANNEL, title: "Other", task: null }, 100);
  storage.db.run("UPDATE sticky_notes SET status = 'asking', taken_at = 100, thread_id = ?2 WHERE id = ?1", [note.id, asked.id]);
  expect(Object.fromEntries(listChatThreads(storage.db, {}).map((t) => [t.title, t.stickyNoteId]))).toEqual({
    "Note #1": note.id, Other: null,
  });
  expect(storage.getStickyNote(note.id)?.threadId).toBe(asked.id);
  const second = storage.createStickyNote({ workspaceId: null, body: "Ship", clientId: "c2" });
  expect(() => storage.db.run("UPDATE sticky_notes SET thread_id = ?1 WHERE id = ?2", [asked.id, second.id]))
    .toThrow("UNIQUE constraint failed");
  expect(other.stickyNoteId).toBeNull();
});
