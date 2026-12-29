import { expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATABASE_FILE } from "./home/data-files.ts";
import { configFromEnv } from "./http/config.ts";
import { openCore } from "./main.ts";
import { attachToTask, createChatAttachment } from "./storage/chat-attachments.ts";
import { openReader, openWriter } from "./storage/database.ts";
import { newTask, workspace } from "./storage/storage-fixtures.ts";
import { Storage } from "./storage/storage.ts";
import { createDatabase } from "./storage/testing.ts";

/** A data directory with a report attached to a task, and how to count its documents. */
function dataDir() {
  const dir = mkdtempSync(join(tmpdir(), "toodo-main-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, DATABASE_FILE);
  createDatabase(path);
  const storage = new Storage(openWriter(path, join(dir, "backups")));
  const task = storage.createTask(newTask(workspace(storage), "Compare caches"));
  const { id } = createChatAttachment(
    storage.db, { fileKey: "report", uploader: "agent", name: "report.md", contentType: "text/markdown", size: 8 }, 50,
  );
  attachToTask(storage.db, task.id, "agent", [id]);
  storage.db.close();
  mkdirSync(join(dir, "attachments"));
  writeFileSync(join(dir, "attachments", "report"), "Findings");
  const documents = () => {
    const db = openReader(path);
    try {
      return db.query("SELECT source, body FROM task_documents").all();
    } finally {
      db.close();
    }
  };
  return { dir, documents };
}

function config(dir: string, vars: Record<string, string> = {}) {
  const env: Record<string, string> = { TOODO_DATA_DIR: dir, TOODO_PUSH_GATEWAY: "off", ...vars };
  return configFromEnv((name) => env[name]);
}

test("The server copies text attachments into documents once it has started and logs one line", async () => {
  const { dir, documents } = dataDir();
  const lines: string[] = [];
  const logged = Promise.withResolvers<void>();
  const log = spyOn(console, "log").mockImplementation((line: string) => {
    if (!line.includes("task attachments")) return;
    lines.push(line);
    logged.resolve();
  });
  onTestFinished(() => log.mockRestore());
  const core = await openCore(config(dir));
  await logged.promise;
  await core.close();
  expect(lines).toEqual(["toodo: copied 1 task attachments to documents, skipped 0"]);
  expect(documents()).toEqual([{ source: "attachment:1", body: "Findings" }]);
});

test("TOODO_COPY_ATTACHMENTS=off copies nothing", async () => {
  const { dir, documents } = dataDir();
  const core = await openCore(config(dir, { TOODO_COPY_ATTACHMENTS: "off" }));
  await core.close();
  expect(documents()).toEqual([]);
});
