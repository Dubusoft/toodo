import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentId } from "../domain/model.ts";
import type { Task } from "../domain/model.ts";
import { attachmentsStoredAsDocuments, copySummary, copyTextAttachments, isTextAttachment } from "./attachment-documents.ts";
import { attachToTask, createChatAttachment, taskAttachments } from "./chat-attachments.ts";
import { memoryStorage, newTask, workspace } from "./storage-fixtures.ts";
import type { Storage } from "./storage.ts";
import { MAX_DOCUMENT_BYTES, MAX_TASK_DOCUMENTS } from "./task-documents.ts";

function fixture() {
  const storage = memoryStorage();
  const dir = mkdtempSync(join(tmpdir(), "toodo-attachment-documents-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const task = storage.createTask(newTask(workspace(storage), "Compare caches"));
  let files = 0;
  /** Attaches a file to `to`, without its bytes when `content` is null. */
  const attach = (content: string | Uint8Array | null, name = "report.md", to: Task = task, uploader: "agent" | "user" = "agent") => {
    const fileKey = `file-${(files += 1)}`;
    if (content !== null) writeFileSync(join(dir, fileKey), content);
    const { id } = createChatAttachment(
      storage.db, { fileKey, uploader, name, contentType: "text/markdown", size: content === null ? 1 : Buffer.byteLength(content) }, 50,
    );
    attachToTask(storage.db, to.id, uploader, [id]);
    return id;
  };
  return { storage, dir, task, attach };
}

function documents(storage: Storage, task: Task) {
  return storage.listDocuments(task.id).map(({ id, name, source }) => [
    name, source, storage.readDocument(documentId(id), 0, MAX_DOCUMENT_BYTES).text,
  ]);
}

test("Markdown and plain text files are texts, and data files are not", () => {
  for (const [name, type] of [
    ["report.md", "text/markdown"], ["report.MD", "application/octet-stream"], ["notes.markdown", "text/plain"],
    ["notes.txt", "text/plain; charset=utf-8"], ["README", "text/plain; charset=utf-8"], ["README", "text/markdown"],
  ] as const) expect([name, isTextAttachment(name, type)]).toEqual([name, true]);
  for (const [name, type] of [
    ["rows.csv", "text/plain"], ["rows.csv", "text/csv"], ["data.json", "application/json"], ["run.log", "text/plain"],
    ["page.html", "text/html"], ["shot.png", "image/png"], ["blob", "application/octet-stream"],
  ] as const) expect([name, isTextAttachment(name, type)]).toEqual([name, false]);
});

test("Attachments of one name each become a document, and stay", async () => {
  const { storage, dir, task, attach } = fixture();
  const ids = [attach("First"), attach("Second"), attach("Second")];
  attach("a,b", "rows.csv");
  const attachments = taskAttachments(storage.db, task.id);
  const files = readdirSync(dir);

  const copy = await copyTextAttachments(storage, dir);
  expect(copySummary(copy)).toBe("copied 3 task attachments to documents, skipped 0");
  expect([...copy.workspaces]).toEqual([task.workspaceId]);
  expect(documents(storage, task)).toEqual([
    ["report.md", `attachment:${ids[0]}`, "First"],
    ["report.md", `attachment:${ids[1]}`, "Second"],
    ["report.md", `attachment:${ids[2]}`, "Second"],
  ]);
  expect(taskAttachments(storage.db, task.id)).toEqual(attachments);
  expect(readdirSync(dir)).toEqual(files);
});

test("Only the agent's files whose name and text a document of the task has are stored as documents", async () => {
  const { storage, dir, task, attach } = fixture();
  storage.putDocument(task.id, { name: "report.md", source: "lane:cache", body: "Ergebnis: größer" });
  const other = storage.createTask(newTask(workspace(storage, "Other"), "Measure caches"));
  const report = attach("Ergebnis: größer");
  const marked = attach("\ufeffErgebnis: größer");
  attach("Ergebnis: kürzer");
  attach("Ergebnis: größer", "notes.md");
  attach("Ergebnis: größer", "report.md", task, "user");
  attach(null);
  attach("Ergebnis: größer", "report.md", other);

  expect([...await attachmentsStoredAsDocuments(storage, dir, task.id)].sort()).toEqual([report, marked]);
  expect((await attachmentsStoredAsDocuments(storage, dir, other.id)).size).toBe(0);

  storage.putDocument(task.id, { name: "report.md", source: "lane:cache", body: "Ergebnis: kleine" });
  expect((await attachmentsStoredAsDocuments(storage, dir, task.id)).size).toBe(0);
});

test("A second run copies nothing, also after a document changed or its task was archived", async () => {
  const { storage, dir, task, attach } = fixture();
  const archived = storage.createTask({ ...newTask(workspace(storage, "Old"), "Remove caches") });
  const id = attach("First");
  attach("Old", "report.md", archived);
  await copyTextAttachments(storage, dir);
  storage.putDocument(task.id, { name: "report.md", source: `attachment:${id}`, body: "Edited" });
  storage.archiveTask(archived.id);

  const copy = await copyTextAttachments(storage, dir);
  expect(copySummary(copy)).toBe("copied 0 task attachments to documents, skipped 0");
  expect(copy.workspaces.size).toBe(0);
  expect(documents(storage, task)).toEqual([["report.md", `attachment:${id}`, "Edited"]]);
});

test("A run that ended early is completed by the next one", async () => {
  const { storage, dir, task, attach } = fixture();
  const ids = [attach("First"), attach("Second"), attach("Third")];
  let read = 0;
  expect((await copyTextAttachments(storage, dir, () => (read += 1) > 1)).copied).toBe(1);
  expect(storage.listDocuments(task.id)).toHaveLength(1);
  expect((await copyTextAttachments(storage, dir)).copied).toBe(2);
  expect(documents(storage, task).map(([, source]) => source)).toEqual(ids.map((id) => `attachment:${id}`));
});

test("Files that cannot be documents are skipped and counted by reason", async () => {
  const { storage, dir, task, attach } = fixture();
  const other = (title: string) => storage.createTask(newTask(workspace(storage, title), title));
  attach("x".repeat(MAX_DOCUMENT_BYTES + 1));
  attach(null);
  attach(new Uint8Array([0x61, 0xff, 0x62]));
  attach("a\0b");
  attach(" \n\t");
  attach(`Set token=${"a1".repeat(10)}`);
  attach("Named", `${"n".repeat(200)}.md`);
  storage.putDocument(task.id, { name: "report", source: "lane:cache", body: "Known" });
  attach("Known");
  const archived = other("Archived");
  attach("Old", "report.md", archived);
  storage.archiveTask(archived.id);
  const full = other("Full");
  for (let i = 0; i < MAX_TASK_DOCUMENTS; i += 1) {
    storage.putDocument(full.id, { name: `part ${i}`, source: "", body: "Part" });
  }
  attach("One more", "report.md", full);
  const kept = attach("x".repeat(MAX_DOCUMENT_BYTES));

  const copy = await copyTextAttachments(storage, dir);
  expect(copy.copied).toBe(1);
  expect(Object.fromEntries(copy.skipped)).toEqual({
    "too large": 1, "unreadable file": 1, "not UTF-8 text": 2, empty: 1, credential: 1, "invalid name": 1,
    "already a document": 1, archived: 1, "task full": 1,
  });
  expect(storage.listDocuments(task.id).map(({ source }) => source)).toEqual(["lane:cache", `attachment:${kept}`]);
  expect(storage.listDocuments(full.id)).toHaveLength(MAX_TASK_DOCUMENTS);
  expect(copySummary(copy)).toStartWith("copied 1 task attachments to documents, skipped 10 (1 too large, ");
});
