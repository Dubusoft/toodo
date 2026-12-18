import { expect, test } from "bun:test";

import { FIRST_CHANNEL, type ChatThread } from "../domain/chat.ts";
import { workspaceId } from "../domain/model.ts";
import { EDIT_HOLD, POSTED_HOLD, stickyNoteId, type StickyNoteId } from "../domain/sticky.ts";
import { createChatThread, listChatThreads } from "./chat-threads.ts";
import { expectFailure, memoryStorage, newTask, workspace } from "./storage-fixtures.ts";
import { CLOSED_PAGE, REMOVED_BY_OWNER, replacedBy } from "./sticky-notes.ts";
import type { Storage } from "./storage.ts";

/** Asks about a taken note in a chat thread, as the lead did before questions moved to the board. */
function askInThread(storage: Storage, note: StickyNoteId): ChatThread {
  const thread = createChatThread(storage.db, { channel: FIRST_CHANNEL, title: "Which build?", task: null }, storage.now());
  storage.db.run("UPDATE sticky_notes SET status = 'asking', thread_id = ?2 WHERE id = ?1", [note, thread.id]);
  return thread;
}

test("a posted note is stored once per client id, for a live workspace or none", () => {
  const storage = memoryStorage(100);
  const toodo = workspace(storage);
  const posted = storage.createStickyNote({ workspaceId: toodo.id, body: "Fix login", clientId: "c1" });
  expect(posted).toEqual({
    id: posted.id, workspaceId: toodo.id, body: "Fix login", status: "posted", clientId: "c1", threadId: null,
    question: null, answer: null, answeredAt: null, taskIds: [], createdAt: 100, updatedAt: 100, heldUntil: 100 + POSTED_HOLD, takenAt: null, closedAt: null, closeNote: null,
    autopilot: true,
  });
  const manual = storage.createStickyNote({ workspaceId: null, body: "By hand", clientId: "c0", autopilot: false });
  expect(storage.getStickyNote(manual.id)?.autopilot).toBe(false);
  storage.removeStickyNote(manual.id);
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

test("the owner edits a posted note in place and removes it", () => {
  const storage = memoryStorage(100);
  const toodo = workspace(storage);
  const note = storage.createStickyNote({ workspaceId: null, body: "Fix login", clientId: "c1" });
  storage.setClock(() => 150);
  expect(storage.updateStickyNote(note.id, { workspaceId: toodo.id, body: "Fix sign-in" })).toMatchObject({
    workspaceId: toodo.id, body: "Fix sign-in", status: "posted", createdAt: 100, updatedAt: 150, autopilot: true,
  });
  expect(storage.updateStickyNote(note.id, { workspaceId: toodo.id, body: "Fix sign-in", autopilot: false }).autopilot).toBe(false);
  expect(storage.updateStickyNote(note.id, { workspaceId: toodo.id, body: "Fix sign-in" }).autopilot).toBe(false);
  storage.setClock(() => 200);
  expect(storage.removeStickyNote(note.id)).toMatchObject({
    status: "dismissed", closedAt: 200, closeNote: REMOVED_BY_OWNER, updatedAt: 200,
  });
  expectFailure(() => storage.removeStickyNote(note.id), { kind: "sticky_note_closed", note: note.id, status: "dismissed" });
  expectFailure(() => storage.updateStickyNote(note.id, { workspaceId: null, body: "Too late" }), {
    kind: "sticky_note_closed", note: note.id, status: "dismissed",
  });
  expectFailure(() => storage.updateStickyNote(stickyNoteId(99), { workspaceId: null, body: "x" }), {
    kind: "sticky_note_not_found", note: 99,
  });
});

test("an edit of a note the lead has replaces it with a new posted note, which the next take hands over", () => {
  const storage = memoryStorage(100);
  const toodo = workspace(storage);
  const note = storage.createStickyNote({ workspaceId: null, body: "Ship", clientId: "c1", autopilot: false });
  storage.setClock(() => 100 + POSTED_HOLD);
  expect(storage.pendingStickyNotes(true).map((n) => n.id)).toEqual([note.id]);
  const thread = askInThread(storage, note.id);

  storage.setClock(() => 150);
  const replacement = storage.updateStickyNote(note.id, { workspaceId: toodo.id, body: "Ship the beta build" });
  expect(replacement).toMatchObject({
    workspaceId: toodo.id, body: "Ship the beta build", status: "posted", clientId: null, threadId: null,
    createdAt: 150, takenAt: null, closedAt: null, autopilot: false,
  });
  expect(replacement.id).not.toBe(note.id);
  expect(storage.getStickyNote(note.id)).toMatchObject({
    body: "Ship", status: "dismissed", closedAt: 150, closeNote: replacedBy(replacement.id), threadId: thread.id,
  });
  expect(listChatThreads(storage.db, {}).find((t) => t.id === thread.id)).toMatchObject({
    status: "closed", closedAt: 150, awaitingAt: null,
  });
  expect(storage.pendingStickyNotes(true).map((n) => [n.id, n.body])).toEqual([[replacement.id, "Ship the beta build"]]);
  expectFailure(() => storage.closeStickyNote(note.id, { tasks: [], note: "done" }), {
    kind: "sticky_note_not_open", note: note.id, status: "dismissed", change: "close",
  });

  // An edit that sets autopilot gives the replacement that value instead of the old note's.
  storage.setClock(() => 150 + POSTED_HOLD);
  storage.askStickyNote(replacement.id, "Which beta?");
  const switched = storage.updateStickyNote(replacement.id, { workspaceId: null, body: "Ship beta 2", autopilot: true });
  expect([switched.body, switched.autopilot]).toEqual(["Ship beta 2", true]);
});

test("a posted note is held from the lead for a while after posting and while the owner edits it", () => {
  const storage = memoryStorage(100);
  const note = storage.createStickyNote({ workspaceId: null, body: "Fix login", clientId: "c1" });
  const pending = () => storage.pendingStickyNotes(false).map((n) => n.id);
  expect(pending()).toEqual([]);
  expect(storage.nextStickyNoteRelease()).toBe(100 + POSTED_HOLD);

  // Opening the edit holds it past the posted hold; the open edit holds it again.
  storage.setClock(() => 110);
  expect(storage.holdStickyNote(note.id, true).heldUntil).toBe(110 + EDIT_HOLD);
  storage.setClock(() => 100 + POSTED_HOLD);
  expect(storage.pendingStickyNotes(true)).toEqual([]);
  storage.setClock(() => 170);
  storage.holdStickyNote(note.id, true);
  storage.setClock(() => 110 + EDIT_HOLD);
  expect(pending()).toEqual([]);
  expect(storage.nextStickyNoteRelease()).toBe(170 + EDIT_HOLD);

  // Saving lets it go with the saved text.
  storage.updateStickyNote(note.id, { workspaceId: null, body: "Fix sign-in" });
  expect(storage.nextStickyNoteRelease()).toBeNull();
  expect(storage.pendingStickyNotes(true).map((n) => [n.id, n.body, n.status, n.heldUntil])).toEqual([
    [note.id, "Fix sign-in", "taken", null],
  ]);
  expect(storage.holdStickyNote(note.id, true)).toMatchObject({ status: "taken", heldUntil: null });

  // Closing the edit without saving lets it go too, and a lapsed hold lets it go on its own.
  const closed = storage.createStickyNote({ workspaceId: null, body: "Ship", clientId: "c2" });
  storage.holdStickyNote(closed.id, true);
  storage.holdStickyNote(closed.id, false);
  const lapsed = storage.createStickyNote({ workspaceId: null, body: "Ship again", clientId: "c3" });
  storage.holdStickyNote(lapsed.id, true);
  expect(pending()).toEqual([closed.id]);
  storage.setClock(() => storage.getStickyNote(lapsed.id)!.heldUntil!);
  expect(pending()).toEqual([closed.id, lapsed.id]);
  expectFailure(() => storage.holdStickyNote(stickyNoteId(99), true), { kind: "sticky_note_not_found", note: 99 });
});

test("the owner removes a note the lead has, and its question thread closes with it", () => {
  const storage = memoryStorage(100);
  const note = storage.createStickyNote({ workspaceId: null, body: "Ship", clientId: "c1" });
  storage.setClock(() => 100 + POSTED_HOLD);
  storage.pendingStickyNotes(true);
  const thread = askInThread(storage, note.id);
  storage.setClock(() => 200);
  expect(storage.removeStickyNote(note.id)).toMatchObject({
    status: "dismissed", closedAt: 200, closeNote: REMOVED_BY_OWNER, threadId: thread.id,
  });
  expect(listChatThreads(storage.db, {}).find((t) => t.id === thread.id)).toMatchObject({ status: "closed", awaitingAt: null });

  const registered = storage.createStickyNote({ workspaceId: null, body: "Fix login", clientId: "c2" });
  storage.setClock(() => 200 + POSTED_HOLD);
  storage.pendingStickyNotes(true);
  const task = storage.createTask(newTask(workspace(storage), "Fix login"));
  storage.closeStickyNote(registered.id, { tasks: [task.id], note: null });
  expectFailure(() => storage.removeStickyNote(registered.id), {
    kind: "sticky_note_closed", note: registered.id, status: "registered",
  });
  expectFailure(() => storage.updateStickyNote(registered.id, { workspaceId: null, body: "Fix it all" }), {
    kind: "sticky_note_closed", note: registered.id, status: "registered",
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

test("the lead asks about a taken note on the board, and the owner's answer hands it back at once", () => {
  const storage = memoryStorage(100);
  const note = storage.createStickyNote({ workspaceId: null, body: "Ship", clientId: "c1" });
  expectFailure(() => storage.askStickyNote(note.id, "Which build?"), {
    kind: "sticky_note_not_open", note: note.id, status: "posted", change: "ask",
  });
  storage.setClock(() => 100 + POSTED_HOLD);
  storage.pendingStickyNotes(true);
  expectFailure(() => storage.answerStickyNote(note.id, "Beta"), { kind: "sticky_note_not_asking", note: note.id, status: "taken" });

  const threads = listChatThreads(storage.db, {}).length;
  expect(storage.askStickyNote(note.id, "Which build?")).toMatchObject({
    status: "asking", question: "Which build?", answer: null, answeredAt: null, threadId: null,
  });
  expect(listChatThreads(storage.db, {})).toHaveLength(threads);
  expectFailure(() => storage.askStickyNote(note.id, "Again?"), {
    kind: "sticky_note_not_open", note: note.id, status: "asking", change: "ask",
  });

  // The answer posts the note again, held by nothing, so the next take hands it over with the answer.
  storage.setClock(() => 200);
  expect(storage.answerStickyNote(note.id, "The beta build")).toMatchObject({
    status: "posted", question: "Which build?", answer: "The beta build", answeredAt: 200, heldUntil: null,
  });
  expect(storage.nextStickyNoteRelease()).toBeNull();
  expect(storage.pendingStickyNotes(true)).toMatchObject([
    { id: note.id, status: "taken", takenAt: 200, question: "Which build?", answer: "The beta build", answeredAt: 200 },
  ]);

  // Asking again replaces the question and clears the earlier answer.
  expect(storage.askStickyNote(note.id, "Which beta?")).toMatchObject({
    status: "asking", question: "Which beta?", answer: null, answeredAt: null,
  });
  storage.removeStickyNote(note.id);
  expectFailure(() => storage.answerStickyNote(note.id, "Late"), { kind: "sticky_note_closed", note: note.id, status: "dismissed" });
  expectFailure(() => storage.answerStickyNote(stickyNoteId(99), "x"), { kind: "sticky_note_not_found", note: 99 });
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
