import { expect, test } from "bun:test";
import { documentId, taskId } from "../domain/model.ts";
import type { Task } from "../domain/model.ts";
import { expectFailure, finish, memoryStorage, newTask, workspace } from "./storage-fixtures.ts";
import type { Storage } from "./storage.ts";
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_NAME_CHARS, MAX_TASK_DOCUMENTS } from "./task-documents.ts";
import type { DocumentSearch, NewDocument } from "./task-documents.ts";

function put(storage: Storage, task: Task, fields: Partial<NewDocument> = {}) {
  return storage.putDocument(task.id, { name: "report", source: "", body: "Findings", ...fields })[0];
}

function search(storage: Storage, words: readonly string[], filters: Partial<DocumentSearch> = {}) {
  return storage.searchDocuments({ words, workspace: null, limit: 20, ...filters });
}

function found(storage: Storage, words: readonly string[], filters: Partial<DocumentSearch> = {}) {
  return search(storage, words, filters).map(({ document }) => document);
}

function body(storage: Storage, id: number): string {
  return storage.readDocument(documentId(id), 0, MAX_DOCUMENT_BYTES).text;
}

test("The same body changes nothing, and another one replaces it with a higher revision", () => {
  const storage = memoryStorage(100);
  const task = storage.createTask(newTask(workspace(storage), "Compare caches"));
  const input = { name: "report", source: "lane:cache", body: "First draft" };
  const first = {
    id: documentId(1), taskId: task.id, name: "report", source: "lane:cache", revision: 1, length: 11,
    createdAt: 100, updatedAt: 100,
  };
  expect(storage.putDocument(task.id, input)).toEqual([first, true]);
  storage.setClock(() => 200);
  expect(storage.putDocument(task.id, { ...input, name: " report\n", source: " lane:cache " })).toEqual([first, false]);
  expect(storage.putDocument(task.id, { ...input, body: "Second" })).toEqual([
    { ...first, revision: 2, length: 6, updatedAt: 200 }, true,
  ]);
  expect(body(storage, first.id)).toBe("Second");
  expect(found(storage, ["draft"])).toEqual([]);
  expect(found(storage, ["second"])).toEqual([first.id]);
});

test("Text is kept as sent but for a byte order mark and halves of surrogate pairs", () => {
  const storage = memoryStorage();
  const task = storage.createTask(newTask(workspace(storage), "Keep text"));
  for (const [text, stored] of [
    [" # Title\r\n\tend \n", " # Title\r\n\tend \n"],
    ["\ufeffMarked", "Marked"],
    ["cut \ud83d", "cut \ufffd"],
  ] as const) {
    const input = { name: "report", source: "", body: text };
    const [document] = storage.putDocument(task.id, input);
    expect(body(storage, document.id)).toBe(stored);
    expect(storage.putDocument(task.id, input)).toEqual([document, false]);
  }
});

test("Documents with one name and different sources are kept apart and listed without bodies", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const task = storage.createTask(newTask(ws, "Compare caches"));
  const other = storage.createTask(newTask(ws, "Other"));
  const first = put(storage, task, { source: "lane:first", body: "One" });
  const second = put(storage, task, { source: "lane:second", body: "Two" });
  put(storage, other);
  expect(storage.listDocuments(task.id)).toEqual([first, second]);
  expect([body(storage, first.id), body(storage, second.id)]).toEqual(["One", "Two"]);
  finish(storage, other.id);
  expect(put(storage, other, { body: "Added after it was done" }).revision).toBe(2);
});

test("A document is read in parts that never split a character", () => {
  const storage = memoryStorage();
  const task = storage.createTask(newTask(workspace(storage), "Read parts"));
  const text = "a\u{1f600}b\ud55c\u{1f680}";
  const document = put(storage, task, { body: text });
  expect(document.length).toBe(5);
  const parts: string[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const part = storage.readDocument(document.id, offset, 2);
    expect(part.document).toEqual(document);
    parts.push(part.text);
    offset = part.nextOffset;
  }
  expect(parts).toEqual(["a\u{1f600}", "b\ud55c", "\u{1f680}"]);
  expect(storage.readDocument(document.id, 0, 5)).toEqual({ document, text, nextOffset: null });
  expect(storage.readDocument(document.id, 9, 5)).toEqual({ document, text: "", nextOffset: null });
});

test("A document that cannot be stored is refused with what to change", () => {
  const storage = memoryStorage();
  const task = storage.createTask(newTask(workspace(storage), "Limits"));
  const refused = (fields: Partial<NewDocument>, message: string) =>
    expect(() => put(storage, task, fields)).toThrow(message);
  refused({ name: " " }, "its name is empty; name it after what it holds");
  refused({ name: "n".repeat(MAX_DOCUMENT_NAME_CHARS + 1) }, "its name has 201 characters; shorten it to at most 200");
  refused({ source: "s".repeat(MAX_DOCUMENT_NAME_CHARS + 1) }, "its source has 201 characters; shorten it to at most");
  refused({ name: "two\nlines" }, "send it as one line of plain text");
  refused({ body: " \n\t" }, "its body is empty; send the text to keep");
  refused({ body: "a\0b" }, "its body has NUL characters; remove them");
  // Three bytes of UTF-8 each.
  const syllables = "\ud55c".repeat(Math.floor(MAX_DOCUMENT_BYTES / 3));
  refused({ body: `${syllables}\ud55c` }, "its body has 262146 bytes of UTF-8, over the limit of 262144; shorten");
  expect(storage.listDocuments(task.id)).toEqual([]);
  expect(put(storage, task, { name: "n".repeat(MAX_DOCUMENT_NAME_CHARS), body: `${syllables}a` }).length).toBe(87_382);
});

test("A task with the most documents still takes new bodies for those it has", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const task = storage.createTask(newTask(ws, "Full"));
  for (let i = 1; i <= MAX_TASK_DOCUMENTS; i++) put(storage, task, { name: `part ${i}` });
  expectFailure(() => put(storage, task, { name: "one more" }), {
    kind: "documents_full", task: task.id, limit: MAX_TASK_DOCUMENTS,
  });
  expect(put(storage, task, { name: "part 1", body: "Replaced" }).revision).toBe(2);
  storage.transaction(() => {
    put(storage, task, { name: "part 2", body: "Reindexed" });
    expectFailure(() => put(storage, task, { name: "after reindex" }), {
      kind: "documents_full", task: task.id, limit: MAX_TASK_DOCUMENTS,
    });
  }, "immediate");
  expect(storage.listDocuments(task.id)).toHaveLength(MAX_TASK_DOCUMENTS);
  expect(put(storage, storage.createTask(newTask(ws, "Empty"))).revision).toBe(1);
});

test("Search finds documents by any word, those with the most words first", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const task = storage.createTask(newTask(ws, "Untitled"));
  const one = put(storage, task, { name: "one", body: "The cache is slow" });
  const both = put(storage, task, { name: "both", body: "The Cache evicts by latency" });
  const named = put(storage, task, { name: "latency", body: "Numbers" });
  expect(found(storage, ["cache", "latency"])).toEqual([both.id, named.id, one.id]);
  expect(found(storage, ["cache", "latency"], { limit: 1 })).toEqual([both.id]);
  const [first] = search(storage, ["latency", "latency", "zzz"]);
  expect(first).toEqual({ task: task.id, document: named.id, matched: 1, rank: expect.any(Number) });
  expect(first!.rank).toBeLessThan(0);
  expect(found(storage, ["zzz"])).toEqual([]);
  expect(found(storage, [])).toEqual([]);
});

test("Search matches words shorter than three characters and takes operators literally", () => {
  const storage = memoryStorage();
  const task = storage.createTask(newTask(workspace(storage), "Untitled"));
  const korean = put(storage, task, { name: "korean", body: "\uc11c\ubc84 \ubc30\ud3ec" });
  const literal = put(storage, task, { name: "literal", body: '100% of "quoted" (NOT* ready)' });
  expect(search(storage, ["\ubc30\ud3ec"])).toEqual([{ task: task.id, document: korean.id, matched: 1, rank: 0 }]);
  expect(found(storage, ["\uc11c\ubc84", "ready"]).sort()).toEqual([korean.id, literal.id]);
  for (const word of ["%", '"quoted"', "(NOT*"]) expect(found(storage, [word])).toEqual([literal.id]);
  for (const word of ["_x", "name:literal", "NEAR(a"]) expect(found(storage, [word])).toEqual([]);
});

test("Documents follow their task's workspace, archive, and deletion", () => {
  const storage = memoryStorage();
  const primary = workspace(storage);
  const other = workspace(storage, "Other");
  const task = storage.createTask(newTask(primary, "Moved"));
  const document = put(storage, task);
  storage.moveTask(task.id, other.id);
  expect(found(storage, ["findings"], { workspace: primary.id })).toEqual([]);
  expect(found(storage, ["findings"], { workspace: other.id })).toEqual([document.id]);

  const notFound = { kind: "task_not_found", task: task.id } as const;
  const unreachable = () => {
    expect(found(storage, ["findings"])).toEqual([]);
    expectFailure(() => storage.readDocument(document.id, 0, 10), {
      kind: "document_not_found", document: document.id,
    });
    expectFailure(() => storage.listDocuments(task.id), notFound);
    expectFailure(() => put(storage, task), notFound);
  };
  storage.archiveTask(task.id);
  unreachable();
  storage.restoreTask(task.id);
  expect(storage.listDocuments(task.id)).toEqual([document]);
  storage.archiveWorkspace(other.id);
  unreachable();
  storage.restoreWorkspace(other.id);
  expect(found(storage, ["findings"])).toEqual([document.id]);
  storage.deleteTask(task.id);
  unreachable();
  expect(storage.db.query("SELECT rowid FROM task_document_search").all()).toEqual([]);
  expectFailure(() => storage.listDocuments(taskId(99)), { kind: "task_not_found", task: 99 });
});
