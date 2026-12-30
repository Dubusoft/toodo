import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listBackups, stageBackup } from "./backup.ts";
import {
  BASELINE_SCHEMA_VERSION,
  BUSY_TIMEOUT_MS,
  MIGRATIONS,
  SCHEMA_VERSION,
  SchemaVersionError,
  createDatabase as createNewDatabase,
  initializeSchema,
  integrityCheck,
  migrate,
  openConnections,
  openReader,
  openWriter,
  schemaVersion,
} from "./database.ts";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "toodo-storage-"));
  path = join(dir, "toodo.sqlite3");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A database with a parent/child foreign key, at `version`, in rollback journal mode. */
function createDatabase(version: number): void {
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE parents (id INTEGER PRIMARY KEY)");
  db.run("CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents (id))");
  db.run("INSERT INTO parents (id) VALUES (1)");
  db.run(`PRAGMA user_version = ${version}`);
  db.close();
}

function pragma(db: Database, name: string): unknown {
  return Object.values(db.query<Record<string, unknown>, []>(`PRAGMA ${name}`).get()!)[0];
}

function journalModeOnDisk(): unknown {
  const db = new Database(path, { readonly: true });
  try {
    return pragma(db, "journal_mode");
  } finally {
    db.close();
  }
}

describe("connection rules", () => {
  test("the writer uses WAL, the busy timeout, and foreign keys", () => {
    createDatabase(SCHEMA_VERSION);
    const writer = openWriter(path);
    try {
      expect(pragma(writer, "journal_mode")).toBe("wal");
      expect(pragma(writer, "busy_timeout")).toBe(BUSY_TIMEOUT_MS);
      expect(pragma(writer, "foreign_keys")).toBe(1);
      expect(() => writer.run("INSERT INTO children (parent_id) VALUES (2)")).toThrow(/FOREIGN KEY/);
    } finally {
      writer.close();
    }
  });

  test("the reader uses WAL, the busy timeout, and foreign keys, and cannot write", () => {
    createDatabase(SCHEMA_VERSION);
    const { reader, close } = openConnections(path);
    try {
      expect(pragma(reader, "journal_mode")).toBe("wal");
      expect(pragma(reader, "busy_timeout")).toBe(BUSY_TIMEOUT_MS);
      expect(pragma(reader, "foreign_keys")).toBe(1);
      expect(() => reader.run("INSERT INTO parents (id) VALUES (2)")).toThrow(/readonly/);
    } finally {
      close();
    }
  });

  test("the reader reads committed data while the writer holds a write transaction", () => {
    createDatabase(SCHEMA_VERSION);
    const { writer, reader, close } = openConnections(path);
    try {
      writer.run("BEGIN IMMEDIATE");
      writer.run("INSERT INTO parents (id) VALUES (2)");
      expect(reader.query("SELECT count(*) AS n FROM parents").get()).toEqual({ n: 1 });
      writer.run("COMMIT");
      expect(reader.query("SELECT count(*) AS n FROM parents").get()).toEqual({ n: 2 });
    } finally {
      close();
    }
  });

  test("the reader refuses a database that does not use WAL", () => {
    createDatabase(SCHEMA_VERSION);
    expect(() => openReader(path)).toThrow(/write-ahead logging/);
  });

  test("the writer does not create a missing database", () => {
    expect(() => openWriter(path)).toThrow();
    expect(existsSync(path)).toBe(false);
  });
});

describe("schema version guard", () => {
  for (const version of [0, BASELINE_SCHEMA_VERSION - 1, SCHEMA_VERSION + 1]) {
    test(`version ${version} is rejected and the file is left unchanged`, () => {
      createDatabase(version);
      for (const open of [openWriter, openReader]) {
        let error: unknown;
        try {
          open(path).close();
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(SchemaVersionError);
        expect((error as SchemaVersionError).found).toBe(version);
        expect((error as SchemaVersionError).supported).toBe(SCHEMA_VERSION);
      }
      expect(journalModeOnDisk()).toBe("delete");
    });
  }

  test("the baseline version opens, migrated to the current one", () => {
    const db = new Database(path, { create: true, strict: true });
    initializeSchema(db, 0, []);
    db.close();
    const { writer, close } = openConnections(path);
    try {
      expect(schemaVersion(writer)).toBe(SCHEMA_VERSION);
      expect(integrityCheck(writer)).toEqual(["ok"]);
    } finally {
      close();
    }
  });
});

describe("schema creation and migrations", () => {
  /** An in-memory database at the baseline schema, before any migration. */
  function baseline(): Database {
    const db = new Database(":memory:", { strict: true });
    initializeSchema(db, 0, []);
    return db;
  }

  test("a new database has the current schema and the general channel created at the given time", () => {
    createNewDatabase(path, 1234);
    const { writer, close } = openConnections(path);
    try {
      expect(schemaVersion(writer)).toBe(SCHEMA_VERSION);
      expect(writer.query("SELECT id, name, created_at FROM chat_channels").all()).toEqual([
        { id: 1, name: "general", created_at: 1234 },
      ]);
      expect(integrityCheck(writer)).toEqual(["ok"]);
    } finally {
      close();
    }
  });

  test("the migration after the baseline brings it to the next version, once", () => {
    const db = baseline();
    const migrations = ["CREATE TABLE read_marks (id INTEGER PRIMARY KEY)"];
    expect(schemaVersion(db)).toBe(BASELINE_SCHEMA_VERSION);
    migrate(db, migrations);
    expect(schemaVersion(db)).toBe(BASELINE_SCHEMA_VERSION + 1);
    migrate(db, migrations);
    expect(schemaVersion(db)).toBe(BASELINE_SCHEMA_VERSION + 1);
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'read_marks'").all()).toEqual([{ name: "read_marks" }]);
    db.close();
  });

  test("version 57 merges each task's chat threads into its first, which makes them unique", () => {
    const db = baseline();
    db.run("INSERT INTO workspaces (name) VALUES ('toodo')");
    for (const title of ["Ship", "Docs", "Old"]) {
      db.run("INSERT INTO tasks (workspace_id, type, title, status) VALUES (1, 'feat', ?1, 'planned')", [title]);
    }
    db.run("INSERT INTO chat_channels (id, name, created_at) VALUES (2, 'lanes', 0)");
    const thread = (channel: number, task: number | null, status: string, closed: number | null, archived: number | null, read: number) =>
      Number(
        db.run(
          `INSERT INTO chat_threads (channel_id, title, task_id, status, created_at, closed_at, archived_at, read_id)
           VALUES (?1, 'Thread', ?2, ?3, 0, ?4, ?5, ?6)`,
          [channel, task, status, closed, archived, read],
        ).lastInsertRowid,
      );
    const say = (channel: number, thread: number) =>
      db.run("INSERT INTO chat_messages (author, body, at, channel_id, thread_id) VALUES ('user', 'Hi', 0, ?1, ?2)", [channel, thread]);
    const ship = [thread(1, 1, "closed", 10, null, 0), thread(2, 1, "archived", 20, 30, 3), thread(1, 1, "open", null, null, 1)];
    const docs = thread(1, 2, "closed", 5, null, 0);
    const old = [thread(1, 3, "archived", 40, 50, 0), thread(1, 3, "archived", 30, 60, 0)];
    const loose = [thread(1, null, "open", null, null, 0), thread(1, null, "open", null, null, 0)];
    say(1, ship[0]!);
    say(2, ship[1]!);
    say(2, ship[1]!);
    say(1, ship[2]!);
    say(1, docs);
    say(1, loose[1]!);
    const before = db.query("SELECT count(*) AS n FROM chat_messages").get();

    migrate(db, MIGRATIONS.slice(0, 1));

    expect(schemaVersion(db)).toBe(57);
    expect(
      db.query("SELECT id, channel_id, task_id, status, closed_at, archived_at, read_id FROM chat_threads ORDER BY id").all(),
    ).toEqual([
      { id: ship[0], channel_id: 1, task_id: 1, status: "open", closed_at: null, archived_at: null, read_id: 3 },
      { id: docs, channel_id: 1, task_id: 2, status: "closed", closed_at: 5, archived_at: null, read_id: 0 },
      { id: old[0], channel_id: 1, task_id: 3, status: "archived", closed_at: 30, archived_at: 60, read_id: 0 },
      { id: loose[0], channel_id: 1, task_id: null, status: "open", closed_at: null, archived_at: null, read_id: 0 },
      { id: loose[1], channel_id: 1, task_id: null, status: "open", closed_at: null, archived_at: null, read_id: 0 },
    ]);
    expect(db.query("SELECT count(*) AS n FROM chat_messages").get()).toEqual(before);
    expect(db.query("SELECT channel_id, thread_id, count(*) AS n FROM chat_messages GROUP BY 1, 2 ORDER BY 2").all()).toEqual([
      { channel_id: 1, thread_id: ship[0], n: 4 },
      { channel_id: 1, thread_id: docs, n: 1 },
      { channel_id: 1, thread_id: loose[1], n: 1 },
    ]);
    expect(() => thread(1, 2, "open", null, null, 0)).toThrow("UNIQUE constraint failed: chat_threads.task_id");
    thread(1, null, "open", null, null, 0);
    expect(integrityCheck(db)).toEqual(["ok"]);
    db.close();
  });

  test("version 62 records the lifetime of each device token that expires", () => {
    const db = baseline();
    const DAY = 86_400;
    const device = (label: string, created: number, seen: number, expires: number | null) =>
      db.run(
        `INSERT INTO devices (label, token_hash, created_at, last_seen_at, expires_at)
         VALUES (?1, printf('%064d', ?2), ?3, ?4, ?5)`,
        [label, created + seen, created, seen, expires],
      );
    // Registered once, 30 days: its expiry is a whole number of days after its creation.
    device("Laptop", 1_000, 1_000 + 5 * DAY, 1_000 + 30 * DAY);
    // Signed in again at 5_000 for 7 days, seen a day later: the days left, rounded up.
    device("Phone", 0, 5_000 + DAY + 5, 5_000 + 7 * DAY);
    device("Tablet", 0, 7, null);
    // Expired long ago: one day, which it never gets to use.
    device("Old", 0, 400, 500);

    migrate(db, MIGRATIONS.slice(0, 6));

    expect(schemaVersion(db)).toBe(62);
    expect(db.query("SELECT label, expires_at, lifetime_days FROM devices ORDER BY id").all()).toEqual([
      { label: "Laptop", expires_at: 1_000 + 30 * DAY, lifetime_days: 30 },
      { label: "Phone", expires_at: 5_000 + 7 * DAY, lifetime_days: 6 },
      { label: "Tablet", expires_at: null, lifetime_days: null },
      { label: "Old", expires_at: 500, lifetime_days: 1 },
    ]);
    db.close();
  });

  test("version 64 moves the key at the end of an account sign-in's name to its own column", () => {
    const db = baseline();
    migrate(db, MIGRATIONS.slice(0, 7));
    const labels = [
      "Chrome on Windows ez5v",
      "Windows의 Chrome ez5v",
      "iOS의 Safari 4k2x",
      "Browser 23ab",
      // Names a person typed: no browser before the last word, or a last word outside the keys' alphabet.
      "Studio desk",
      "Chrome on macOS work",
      "Phone",
    ];
    labels.forEach((label, i) =>
      db.run("INSERT INTO devices (label, token_hash, created_at, last_seen_at) VALUES (?1, printf('%064d', ?2), 0, 0)", [label, i]),
    );

    migrate(db, MIGRATIONS.slice(0, 8));

    expect(schemaVersion(db)).toBe(64);
    expect(db.query("SELECT label, browser_key FROM devices ORDER BY id").all()).toEqual([
      { label: "Chrome on Windows", browser_key: "ez5v" },
      { label: "Windows의 Chrome", browser_key: "ez5v" },
      { label: "iOS의 Safari", browser_key: "4k2x" },
      { label: "Browser", browser_key: "23ab" },
      { label: "Studio desk", browser_key: null },
      { label: "Chrome on macOS work", browser_key: null },
      { label: "Phone", browser_key: null },
    ]);
    db.close();
  });

  test("version 63 closes archived chat threads, read and waiting on nobody, and allows only open and closed", () => {
    const db = baseline();
    migrate(db, MIGRATIONS.slice(0, 6));
    db.run("INSERT INTO workspaces (name) VALUES ('toodo')");
    db.run("INSERT INTO tasks (workspace_id, type, title, status) VALUES (1, 'feat', 'Ship', 'planned')");
    const thread = (task: number | null, status: string, closed: number | null, archived: number | null, awaiting: number | null) =>
      Number(
        db.run(
          `INSERT INTO chat_threads (channel_id, title, task_id, status, created_at, closed_at, archived_at, awaiting_at)
           VALUES (1, 'Thread', ?1, ?2, 0, ?3, ?4, ?5)`,
          [task, status, closed, archived, awaiting],
        ).lastInsertRowid,
      );
    const say = (thread: number, author: string) =>
      Number(db.run("INSERT INTO chat_messages (author, body, at, channel_id, thread_id) VALUES (?1, 'Hi', 0, 1, ?2)", [author, thread]).lastInsertRowid);
    const archived = thread(1, "archived", 10, 20, 15);
    const closed = thread(null, "closed", 30, null, null);
    const open = thread(null, "open", null, null, 40);
    const gone = thread(null, "open", null, null, null);
    db.run("DELETE FROM chat_threads WHERE id = ?1", [gone]);
    say(archived, "lead");
    const last = say(archived, "user");
    say(closed, "lead");

    migrate(db, MIGRATIONS.slice(0, 7));

    expect(schemaVersion(db)).toBe(63);
    expect(db.query("SELECT id, task_id, status, closed_at, read_id, awaiting_at FROM chat_threads ORDER BY id").all()).toEqual([
      { id: archived, task_id: 1, status: "closed", closed_at: 10, read_id: last, awaiting_at: null },
      { id: closed, task_id: null, status: "closed", closed_at: 30, read_id: 0, awaiting_at: null },
      { id: open, task_id: null, status: "open", closed_at: null, read_id: 0, awaiting_at: 40 },
    ]);
    expect(db.query("SELECT thread_id, count(*) AS n FROM chat_messages GROUP BY 1 ORDER BY 1").all()).toEqual([
      { thread_id: archived, n: 2 },
      { thread_id: closed, n: 1 },
    ]);
    expect(db.query("SELECT name FROM pragma_table_info('chat_threads') WHERE name = 'archived_at'").all()).toEqual([]);
    expect(() => db.run("INSERT INTO chat_threads (channel_id, title, status, created_at, closed_at) VALUES (1, 'Put away', 'archived', 0, 50)"))
      .toThrow("CHECK constraint failed");
    // The task keeps its one thread, and a new thread never takes the id of a deleted one.
    expect(() => db.run("INSERT INTO chat_threads (channel_id, title, task_id, created_at) VALUES (1, 'Again', 1, 0)"))
      .toThrow("UNIQUE constraint failed: chat_threads.task_id");
    expect(Number(db.run("INSERT INTO chat_threads (channel_id, title, created_at) VALUES (1, 'New', 0)").lastInsertRowid)).toBe(gone + 1);
    expect(integrityCheck(db)).toEqual(["ok"]);
    db.close();
  });

  /** What the schema says of workspace_guidelines: whether workspace_id may be null, its
   * foreign key, and its index. */
  function guidelineTable(db: Database) {
    return {
      nullable: db.query("SELECT \"notnull\" FROM pragma_table_info('workspace_guidelines') WHERE name = 'workspace_id'").get(),
      references: db.query("SELECT \"table\", \"from\", \"to\", on_delete FROM pragma_foreign_key_list('workspace_guidelines')").all(),
      indexes: db.query("SELECT name FROM pragma_index_list('workspace_guidelines') WHERE origin = 'c'").all(),
    };
  }

  const GUIDELINE_TABLE = {
    nullable: { notnull: 0 },
    references: [{ table: "workspaces", from: "workspace_id", to: "id", on_delete: "CASCADE" }],
    indexes: [{ name: "workspace_guidelines_workspace_id" }],
  };

  test("version 65 lets a guideline go without a workspace and keeps every guideline of a version 64 database", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 8));
    expect(schemaVersion(old)).toBe(64);
    old.run("INSERT INTO workspaces (id, name) VALUES (1, 'toodo'), (2, 'site')");
    old.run(
      `INSERT INTO workspace_guidelines (id, workspace_id, kind, body, created_at, updated_at) VALUES
         (3, 1, 'rule', 'Write English', 10, 20), (7, 2, 'memory', 'CI is slow', 30, 40), (8, 1, 'memory', 'Use bun', 50, 50)`,
    );
    old.close();

    const db = new Database(path, { strict: true });
    try {
      migrate(db, MIGRATIONS.slice(0, 9));
      db.run("PRAGMA foreign_keys = ON");
      expect(schemaVersion(db)).toBe(65);
      expect(db.query("SELECT id, workspace_id, kind, body, created_at, updated_at FROM workspace_guidelines ORDER BY id").all()).toEqual([
        { id: 3, workspace_id: 1, kind: "rule", body: "Write English", created_at: 10, updated_at: 20 },
        { id: 7, workspace_id: 2, kind: "memory", body: "CI is slow", created_at: 30, updated_at: 40 },
        { id: 8, workspace_id: 1, kind: "memory", body: "Use bun", created_at: 50, updated_at: 50 },
      ]);
      expect(guidelineTable(db)).toEqual(GUIDELINE_TABLE);
      // A global guideline has no workspace; a guideline of a missing workspace or an unknown kind is refused.
      db.run("INSERT INTO workspace_guidelines (workspace_id, kind, body, created_at, updated_at) VALUES (NULL, 'rule', 'Be brief', 60, 60)");
      expect(() => db.run("INSERT INTO workspace_guidelines (workspace_id, kind, body, created_at, updated_at) VALUES (99, 'rule', 'Orphan', 0, 0)"))
        .toThrow("FOREIGN KEY constraint failed");
      expect(() => db.run("INSERT INTO workspace_guidelines (workspace_id, kind, body, created_at, updated_at) VALUES (1, 'note', 'x', 0, 0)"))
        .toThrow("CHECK constraint failed");
      // Deleting a workspace deletes its guidelines and leaves the global ones.
      db.run("DELETE FROM workspaces WHERE id = 1");
      expect(db.query("SELECT id, workspace_id FROM workspace_guidelines ORDER BY id").all()).toEqual([
        { id: 7, workspace_id: 2 },
        { id: 9, workspace_id: null },
      ]);
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 71 drops the Rust server's records and keeps every chat message and status change of a version 70 database", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 14));
    expect(schemaVersion(old)).toBe(70);
    old.run("INSERT INTO workspaces (id, name) VALUES (1, 'Toodo')");
    old.run(`INSERT INTO tasks (id, workspace_id, type, title, status, resolution) VALUES
      (1, 1, 'feat', 'Merged work', 'done', 'merged'),
      (2, 1, 'feat', 'Reopened work', 'planned', NULL),
      (3, 1, 'feat', 'Cancelled work', 'done', 'completed')`);
    old.run(`INSERT INTO task_results (id, task_id, kind, pull_request_number, at) VALUES (5, 1, 'merged', 7, 14)`);
    old.run(`INSERT INTO chat_messages (id, author, body, at, result_id) VALUES
      (7, 'system', 'Task #1 merged', 14, 5), (8, 'lead', 'Noted', 15, NULL)`);
    old.run("INSERT INTO chat_actions (message_id, position, key, label) VALUES (7, 0, 'open', 'Open')");
    old.run(`INSERT INTO task_events (id, task_id, status, at, for_lead, taken_at, request_id, report_id, reason) VALUES
      (10, 1, 'planned', 10, 0, NULL, NULL, NULL, NULL),
      (11, 1, 'ready', 11, 1, 11, NULL, NULL, NULL),
      (12, 1, 'in_progress', 12, 0, NULL, 'event-12/start-1', NULL, 'Started'),
      (13, 1, 'done', 13, 0, NULL, NULL, 7, NULL),
      (14, 1, 'done', 14, 1, NULL, NULL, NULL, 'Merged'),
      (20, 2, 'planned', 20, 0, NULL, NULL, NULL, NULL),
      (21, 2, 'cancelled', 21, 0, NULL, NULL, NULL, 'Dropped'),
      (30, 3, 'cancelled', 30, 0, NULL, NULL, NULL, NULL)`);
    old.run(`INSERT INTO commit_records (task_id, position, sha, message, author, committed_at)
      VALUES (1, 0, 'abc', 'Add login', 'Ada', 12)`);
    old.run(`INSERT INTO pull_request_snapshots (task_id, number, title, additions, deletions, changed_files,
      review_count, reviewer_count) VALUES (1, 7, 'Historical pull request', 10, 2, 3, 1, 1)`);
    old.run(`INSERT INTO task_activity (task_id, dedup_key, kind, source, external_ref, title, occurred_at,
      received_at, confirmed_at) VALUES (1, 'abc', 'commit', 'git_poll', 'abc', 'Add login', 12, 12, 12)`);
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
      for (const gone of ["commit_records", "pull_request_snapshots", "task_activity", "task_results"]) {
        expect(tables).not.toContain(gone);
      }
      expect(db.query("SELECT id, author, body FROM chat_messages ORDER BY id").all()).toEqual([
        { id: 7, author: "system", body: "Task #1 merged" },
        { id: 8, author: "lead", body: "Noted" },
      ]);
      expect(db.query("SELECT name FROM pragma_table_info('chat_messages') WHERE name = 'result_id'").all()).toEqual([]);
      expect(db.query("SELECT message_id, key FROM chat_actions").all()).toEqual([{ message_id: 7, key: "open" }]);
      expect(db.query("SELECT id, task_id, status, resolution, at, reason FROM task_events ORDER BY id").all()).toEqual([
        { id: 10, task_id: 1, status: "planned", resolution: null, at: 10, reason: null },
        { id: 11, task_id: 1, status: "planned", resolution: null, at: 11, reason: null },
        { id: 12, task_id: 1, status: "in_progress", resolution: null, at: 12, reason: "Started" },
        { id: 13, task_id: 1, status: "done", resolution: null, at: 13, reason: null },
        { id: 14, task_id: 1, status: "done", resolution: "merged", at: 14, reason: "Merged" },
        { id: 20, task_id: 2, status: "planned", resolution: null, at: 20, reason: null },
        { id: 21, task_id: 2, status: "done", resolution: "not_adopted", at: 21, reason: "Dropped" },
        { id: 30, task_id: 3, status: "done", resolution: "completed", at: 30, reason: null },
      ]);
      expect(db.query("SELECT name FROM pragma_table_info('task_events') ORDER BY cid").all().map((row) => (row as { name: string }).name))
        .toEqual(["id", "task_id", "status", "resolution", "at", "reason"]);
      expect(() => db.run("INSERT INTO task_events (task_id, status, at) VALUES (1, 'ready', 40)")).toThrow();
      expect(() => db.run("INSERT INTO task_events (task_id, status, resolution, at) VALUES (1, 'planned', 'merged', 40)")).toThrow();

      // Ids go on after the highest one handed out, and the chat search follows new messages.
      expect(db.run("INSERT INTO task_events (task_id, status, at) VALUES (2, 'in_progress', 40)").lastInsertRowid).toBe(31);
      expect(db.run("INSERT INTO chat_messages (author, body, at) VALUES ('lead', 'Fresh reply', 41)").lastInsertRowid).toBe(9);
      expect(db.query("SELECT rowid FROM chat_search WHERE chat_search MATCH 'Fresh'").all()).toEqual([{ rowid: 9 }]);

      // The search index keeps every task, without pull request titles, and follows changes.
      expect(db.query("SELECT rowid, trim(title, char(10)) AS title, trim(refs, char(10)) AS refs FROM task_search ORDER BY rowid").all()).toEqual([
        { rowid: 1, title: "Merged work", refs: "" },
        { rowid: 2, title: "Reopened work", refs: "" },
        { rowid: 3, title: "Cancelled work", refs: "" },
      ]);
      expect(db.query("SELECT rowid FROM task_search WHERE task_search MATCH 'Historical'").all()).toEqual([]);
      db.run("UPDATE tasks SET title = 'Renamed work' WHERE id = 2");
      expect(db.query("SELECT rowid FROM task_search WHERE task_search MATCH 'Renamed'").all()).toEqual([{ rowid: 2 }]);
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 72 moves the refs of a version 71 database into task_refs in their order", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 15));
    expect(schemaVersion(old)).toBe(71);
    old.run("INSERT INTO workspaces (id, name) VALUES (1, 'Toodo')");
    old.run(`INSERT INTO tasks (id, workspace_id, type, title, status, refs) VALUES
      (1, 1, 'feat', 'Login', 'in_progress', '["lane:login","pr:https://example.com/pull/7","branch:login","lane:login"]'),
      (2, 1, 'feat', 'Unnamed', 'planned', '[]'),
      (3, 1, 'fix', 'Login fix', 'planned', '["pr:https://example.com/pull/7"]')`);
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT task_id, position, ref FROM task_refs ORDER BY task_id, position").all()).toEqual([
        { task_id: 1, position: 0, ref: "lane:login" },
        { task_id: 1, position: 1, ref: "pr:https://example.com/pull/7" },
        { task_id: 1, position: 2, ref: "branch:login" },
        { task_id: 1, position: 3, ref: "lane:login" },
        { task_id: 3, position: 0, ref: "pr:https://example.com/pull/7" },
      ]);
      expect(db.query("SELECT name FROM pragma_table_info('tasks') WHERE name = 'refs'").all()).toEqual([]);
      expect(db.query("SELECT DISTINCT task_id FROM task_refs WHERE ref = 'pr:https://example.com/pull/7' ORDER BY task_id").all())
        .toEqual([{ task_id: 1 }, { task_id: 3 }]);

      // The search index reads the refs from the new rows and follows their changes.
      expect(db.query("SELECT rowid, trim(refs, char(10)) AS refs FROM task_search ORDER BY rowid").all()).toEqual([
        { rowid: 1, refs: "lane:login pr:https://example.com/pull/7 branch:login lane:login" },
        { rowid: 2, refs: "" },
        { rowid: 3, refs: "pr:https://example.com/pull/7" },
      ]);
      db.run("INSERT INTO task_refs (task_id, position, ref) VALUES (2, 0, 'lane:signup')");
      expect(db.query("SELECT rowid FROM task_search WHERE task_search MATCH 'signup'").all()).toEqual([{ rowid: 2 }]);
      db.run("UPDATE task_refs SET ref = 'lane:register' WHERE task_id = 2");
      expect(db.query("SELECT rowid FROM task_search WHERE task_search MATCH 'signup'").all()).toEqual([]);
      expect(db.query("SELECT rowid FROM task_search WHERE task_search MATCH 'register'").all()).toEqual([{ rowid: 2 }]);
      db.run("DELETE FROM task_refs WHERE task_id = 1");
      expect(db.query("SELECT trim(refs, char(10)) AS refs FROM task_search WHERE rowid = 1").get()).toEqual({ refs: "" });
      db.run("UPDATE tasks SET title = 'Sign in' WHERE id = 1");
      expect(db.query("SELECT rowid FROM task_search WHERE task_search MATCH 'sign'").all()).toEqual([{ rowid: 1 }]);
      db.run("DELETE FROM tasks WHERE id = 3");
      expect(db.query("SELECT count(*) AS n FROM task_refs WHERE task_id = 3").get()).toEqual({ n: 0 });
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 79 keeps a version 78 database's messages and threads unkeyed, without a status line, and one message per effect key", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 22));
    expect(schemaVersion(old)).toBe(78);
    old.run("INSERT INTO chat_threads (id, channel_id, title, created_at) VALUES (1, 1, 'Ship', 0)");
    old.run("INSERT INTO chat_messages (id, author, body, at, channel_id, thread_id) VALUES (1, 'user', 'Hi', 0, 1, 1)");
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT effect_key, effect_digest FROM chat_messages").all()).toEqual([{ effect_key: null, effect_digest: null }]);
      expect(db.query("SELECT status_line, status_line_at, status_line_source, status_line_version FROM chat_threads").all())
        .toEqual([{ status_line: null, status_line_at: null, status_line_source: null, status_line_version: null }]);
      const keyed = (id: number, key: string | null) =>
        db.run(
          "INSERT INTO chat_messages (id, author, body, at, channel_id, thread_id, effect_key, effect_digest) VALUES (?1, 'lead', 'A', 0, 1, 1, ?2, 'd')",
          [id, key],
        );
      keyed(2, "k1");
      keyed(3, null);
      keyed(4, null);
      expect(() => keyed(5, "k1")).toThrow("UNIQUE constraint failed: chat_messages.effect_key");
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 80 rates every guideline of a version 79 database unrated and allows only the known effects", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 23));
    expect(schemaVersion(old)).toBe(79);
    old.run("INSERT INTO workspace_guidelines (id, workspace_id, kind, body, created_at, updated_at) VALUES (1, NULL, 'memory', 'CI is slow', 0, 0)");
    old.close();

    const db = new Database(path, { strict: true });
    try {
      migrate(db, MIGRATIONS.slice(0, 24));
      expect(schemaVersion(db)).toBe(80);
      expect(db.query("SELECT id, effect FROM workspace_guidelines").all()).toEqual([{ id: 1, effect: "unrated" }]);
      db.run("UPDATE workspace_guidelines SET effect = 'no_effect' WHERE id = 1");
      expect(() => db.run("UPDATE workspace_guidelines SET effect = 'pending' WHERE id = 1")).toThrow("CHECK constraint failed");
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 83 moves the linked issue of a version 82 database into an issue ref and drops the issue columns", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 26));
    expect(schemaVersion(old)).toBe(82);
    old.run("INSERT INTO workspaces (id, name) VALUES (1, 'Toodo')");
    old.run(`INSERT INTO tasks (id, workspace_id, type, title, status, issue_number, issue_url) VALUES
      (1, 1, 'feat', 'GitHub issue', 'planned', 12, 'https://github.com/acme/rocket/issues/12'),
      (2, 1, 'feat', 'Other tracker', 'planned', 3, 'https://gitlab.com/acme/toodo/-/issues/3'),
      (3, 1, 'feat', 'With refs', 'in_progress', 7, 'https://github.com/acme/toodo/issues/7'),
      (4, 1, 'fix', 'Already linked', 'planned', 9, 'https://github.com/acme/toodo/issues/9'),
      (5, 1, 'fix', 'No issue', 'planned', NULL, NULL),
      (6, 1, 'fix', 'Extra slash', 'planned', 5, 'https://github.com/acme/toodo/sub/issues/5')`);
    old.run(`INSERT INTO task_refs (task_id, position, ref) VALUES
      (3, 0, 'lane:refs'), (3, 1, 'pr:https://github.com/acme/toodo/pull/8'),
      (4, 0, 'issue:acme/toodo#9'), (5, 0, 'lane:plain')`);
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT task_id, position, ref FROM task_refs ORDER BY task_id, position").all()).toEqual([
        { task_id: 1, position: 0, ref: "issue:acme/rocket#12" },
        { task_id: 2, position: 0, ref: "issue:https://gitlab.com/acme/toodo/-/issues/3" },
        { task_id: 3, position: 0, ref: "lane:refs" },
        { task_id: 3, position: 1, ref: "pr:https://github.com/acme/toodo/pull/8" },
        { task_id: 3, position: 2, ref: "issue:acme/toodo#7" },
        { task_id: 4, position: 0, ref: "issue:acme/toodo#9" },
        { task_id: 5, position: 0, ref: "lane:plain" },
        { task_id: 6, position: 0, ref: "issue:https://github.com/acme/toodo/sub/issues/5" },
      ]);
      expect(
        db.query("SELECT name FROM pragma_table_info('tasks') WHERE name IN ('issue_number', 'issue_url')").all(),
      ).toEqual([]);
      expect(db.query("SELECT rowid FROM task_search WHERE task_search MATCH 'rocket'").all()).toEqual([{ rowid: 1 }]);
      expect(db.query("SELECT rowid FROM task_search WHERE task_search MATCH 'gitlab'").all()).toEqual([{ rowid: 2 }]);
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 84 keeps the form submissions of a version 83 database, with no note", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 27));
    expect(schemaVersion(old)).toBe(83);
    old.run("INSERT INTO chat_messages (id, author, body, at, channel_id) VALUES (1, 'lead', 'Ask', 0, 1), (2, 'user', 'Q1', 1, 1)");
    old.run("INSERT INTO chat_forms (message_id, form) VALUES (1, '{}')");
    old.run("INSERT INTO chat_form_answers (answer_id, message_id, answers, at) VALUES (2, 1, '[]', 1)");
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT answer_id, answers, note FROM chat_form_answers").all()).toEqual([
        { answer_id: 2, answers: "[]", note: null },
      ]);
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 89 drops the sticky notes of a version 88 database and keeps its tasks, chat, and other decision alerts", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 32));
    expect(schemaVersion(old)).toBe(88);
    old.run("INSERT INTO workspaces (id, name) VALUES (1, 'toodo')");
    old.run("INSERT INTO tasks (id, workspace_id, type, title, status) VALUES (4, 1, 'feat', 'Fix login', 'planned')");
    old.run("INSERT INTO task_refs (task_id, position, ref) VALUES (4, 0, 'sticky:1')");
    old.run("INSERT INTO chat_threads (id, channel_id, title, created_at, awaiting_at) VALUES (7, 1, 'Note #3', 0, 5)");
    old.run("INSERT INTO chat_messages (id, author, body, at, channel_id, thread_id) VALUES (2, 'lead', 'Which page?', 5, 1, 7)");
    old.run(`INSERT INTO sticky_notes (id, workspace_id, body, status, thread_id, question, created_at, updated_at, closed_at, close_note) VALUES
      (1, 1, 'Fix login', 'registered', NULL, NULL, 0, 0, 9, NULL), (2, NULL, 'Ship', 'asking', NULL, 'Which build?', 0, 0, NULL, NULL),
      (3, 1, 'Old', 'asking', 7, NULL, 0, 0, NULL, NULL), (4, NULL, 'New', 'posted', NULL, NULL, 0, 0, NULL, NULL),
      (5, NULL, 'Twice', 'dismissed', NULL, NULL, 0, 0, 9, 'duplicate')`);
    old.run("INSERT INTO sticky_note_tasks (note_id, task_id) VALUES (1, 4)");
    old.run(`INSERT INTO decision_alerts (tag, waits_on, waits_id, raised_at, settled_at) VALUES
      ('sticky-2-asking', 'sticky_note', 2, 5, NULL), ('sticky-1-asking', 'sticky_note', 1, 5, 6),
      ('chat-2', 'message', 2, 5, 6), ('thread-7-awaiting', 'thread', 7, 5, NULL)`);
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE '%sticky%'").all()).toEqual([]);
      expect(db.query("SELECT t.id, t.status, r.ref FROM tasks t JOIN task_refs r ON r.task_id = t.id").all()).toEqual([
        { id: 4, status: "planned", ref: "sticky:1" },
      ]);
      expect(db.query("SELECT m.id, m.body, t.awaiting_at FROM chat_messages m JOIN chat_threads t ON t.id = m.thread_id").all()).toEqual([
        { id: 2, body: "Which page?", awaiting_at: 5 },
      ]);
      expect(db.query("SELECT * FROM decision_alerts ORDER BY tag").all()).toEqual([
        { tag: "chat-2", waits_on: "message", waits_id: 2, raised_at: 5, settled_at: 6 },
        { tag: "thread-7-awaiting", waits_on: "thread", waits_id: 7, raised_at: 5, settled_at: null },
      ]);
      expect(() => db.run("INSERT INTO decision_alerts (tag, waits_on, waits_id, raised_at) VALUES ('x', 'sticky_note', 1, 0)")).toThrow(
        "CHECK constraint failed",
      );
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 90 adds review summaries to a version 89 database and keeps its saved reviews", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 33));
    expect(schemaVersion(old)).toBe(89);
    old.run("INSERT INTO workspaces (id, name) VALUES (1, 'toodo')");
    old.run(`INSERT INTO review_snapshots (title, period, from_day, to_day, time_zone, workspace_id, label, start_at, end_at,
      created_at, entry_count, entries, workspaces, markdown, csv)
      VALUES ('First week', 'week', '2026-11-02', '2026-11-08', 'UTC', 1, NULL, 100, 200, 150, 0, '[]', '[]', '# Week', 'id')`);
    const saved = old.query("SELECT * FROM review_snapshots").all();
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT * FROM review_snapshots").all()).toEqual(saved);
      const add = (workspace: string) => db.run(`INSERT INTO review_summaries
        (workspace_id, period, from_day, to_day, lines, topics, as_of, written_at)
        VALUES (${workspace}, 'week', '2026-11-02', '2026-11-08', '[]', '[]', 150, 150)`);
      add("1");
      add("NULL");
      for (const workspace of ["1", "NULL"]) expect(() => add(workspace)).toThrow("UNIQUE constraint failed");
      db.run("DELETE FROM workspaces WHERE id = 1");
      expect(db.query("SELECT workspace_id FROM review_summaries").all()).toEqual([{ workspace_id: null }]);
    } finally {
      db.close();
    }
  });

  test("version 91 adds task documents to a version 90 database, searched apart from the tasks", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 34));
    expect(schemaVersion(old)).toBe(90);
    old.run("INSERT INTO workspaces (id, name) VALUES (1, 'toodo')");
    old.run("INSERT INTO tasks (id, workspace_id, type, title, status) VALUES (4, 1, 'feat', 'Fix login', 'planned')");
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      const matches = (index: string, word: string) =>
        db.query(`SELECT rowid FROM ${index} WHERE ${index} MATCH ?`).values(word).flat();
      const add = () => db.run(`INSERT INTO task_documents (id, task_id, name, body, created_at, updated_at)
        VALUES (7, 4, 'report', 'Session expired', 5, 5)`);
      add();
      expect(db.query("SELECT source, revision FROM task_documents").all()).toEqual([{ source: "", revision: 1 }]);
      expect(matches("task_document_search", "expired")).toEqual([7]);
      expect(matches("task_search", "expired")).toEqual([]);
      expect(matches("task_search", "login")).toEqual([4]);
      expect(() => db.run(`INSERT INTO task_documents (task_id, name, body, created_at, updated_at)
        VALUES (4, 'report', 'Again', 5, 5)`)).toThrow("UNIQUE constraint failed");
      db.run("DELETE FROM tasks WHERE id = 4");
      expect(matches("task_document_search", "expired")).toEqual([]);
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test.each([90, 91, 92])("version 93 splits what a version %i database searches into fields", (version) => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, version - BASELINE_SCHEMA_VERSION));
    expect(schemaVersion(old)).toBe(version);
    old.run(`INSERT INTO workspaces (id, name) VALUES (1, 'toodo');
      INSERT INTO tasks (id, workspace_id, type, title, description, status, resolution, completion_note)
        VALUES (4, 1, 'feat', 'Cache reads', 'Pages load slowly', 'done', 'completed', 'Reads are fast');
      INSERT INTO task_notes (id, task_id, kind, body, at) VALUES (1, 4, 'decision', 'Use Redis', 1), (2, 4, 'progress', 'Measured', 2);
      INSERT INTO task_criteria (task_id, position, text, kind) VALUES (4, 0, 'Hit rate above half', 'manual');
      INSERT INTO task_refs (task_id, position, ref) VALUES (4, 0, 'lane:cache'), (4, 1, 'pr:7')`);
    if (version > 90) {
      old.run(`INSERT INTO task_documents (id, task_id, name, body, created_at, updated_at)
        VALUES (7, 4, 'report', 'Load test', 5, 5)`);
    }
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      const names = ["title", "conclusion", "decisions", "description", "criteria", "notes", "refs"];
      // Every text ends with two line breaks, so that a short word at its end has a trigram.
      const fields = () => db.query(`SELECT rowid AS id, ${names.map((name) =>
        `substr(${name}, 1, length(${name}) - 2) AS ${name}`)} FROM task_search`).all();
      const migrated = {
        id: 4, title: "Cache reads", conclusion: "Reads are fast", decisions: "Use Redis", description: "Pages load slowly",
        criteria: "Hit rate above half", notes: "Measured", refs: "lane:cache pr:7",
      };
      expect(fields()).toEqual([migrated]);
      const startingWith = (index: string, word: string) =>
        db.query(`SELECT term FROM ${index}_vocabulary WHERE term >= ?1 AND term < ?1 || 'z'`).values(word).flat();
      expect(startingWith("task_search", "st")).toEqual(["st\n"]);
      expect(startingWith("task_document_search", "st")).toEqual(version > 90 ? ["st\n"] : []);
      // A withdrawn decision and the server's own go to the notes, and a checked criterion brings its evidence.
      db.run("UPDATE task_notes SET closed_at = 3 WHERE id = 1");
      db.run("INSERT INTO task_notes (task_id, kind, body, at, author) VALUES (4, 'decision', 'Criterion changed', 3, 'toodo')");
      db.run("UPDATE task_criteria SET evidence = 'Load test'");
      expect(fields()).toEqual([{
        ...migrated, decisions: "", notes: "Use Redis\nMeasured\nCriterion changed", criteria: "Hit rate above half\nLoad test",
      }]);
      db.run("DELETE FROM task_criteria");
      db.run("DELETE FROM task_refs");
      expect(fields()).toMatchObject([{ criteria: "", refs: "" }]);
      db.run("DELETE FROM tasks WHERE id = 4");
      expect(fields()).toEqual([]);
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("version 95 drops the guidelines of a version 94 database and keeps its workspaces and tasks", () => {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, 38));
    expect(schemaVersion(old)).toBe(94);
    old.run(`INSERT INTO workspaces (id, name) VALUES (1, 'toodo'), (2, 'site');
      INSERT INTO tasks (id, workspace_id, type, title, status) VALUES
        (1, 1, 'feat', 'Cache reads', 'planned'), (2, 2, 'fix', 'Fix the header', 'in_progress');
      INSERT INTO workspace_guidelines (workspace_id, kind, body, created_at, updated_at) VALUES
        (1, 'rule', 'Write English', 1, 2), (NULL, 'memory', 'CI is slow', 3, 4)`);
    const kept = (db: Database) =>
      ["workspaces", "tasks"].map((table) => db.query(`SELECT * FROM ${table} ORDER BY id`).all());
    const before = kept(old);
    old.close();

    const db = openWriter(path);
    try {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE '%guideline%'").all()).toEqual([]);
      expect(kept(db)).toEqual(before);
      expect(integrityCheck(db)).toEqual(["ok"]);
    } finally {
      db.close();
    }
  });

  test("a migration that leaves a dangling reference is rolled back", () => {
    const db = baseline();
    expect(() =>
      migrate(db, ["INSERT INTO tasks (workspace_id, type, title, status) VALUES (999, 'feat', 'orphan', 'planned')"]),
    ).toThrow(`migration to version ${BASELINE_SCHEMA_VERSION + 1} left a row of tasks referring to a row that does not exist`);
    expect(schemaVersion(db)).toBe(BASELINE_SCHEMA_VERSION);
    expect(db.query("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
    db.close();
  });
});

describe("backup before a migration", () => {
  const OLD_VERSION = SCHEMA_VERSION - 1;

  /** A database one version behind with a workspace named `committed`; the caller closes it. */
  function createOldDatabase(): Database {
    const old = new Database(path, { create: true, strict: true });
    initializeSchema(old, 0, MIGRATIONS.slice(0, -1));
    old.run("INSERT INTO workspaces (name) VALUES ('committed')");
    return old;
  }

  /** The schema version, schema, and workspace names of the database at `file`, read without migrating it. */
  function contents(file: string): unknown {
    const db = new Database(file);
    try {
      return {
        version: pragma(db, "user_version"),
        schema: db.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
        workspaces: db.query("SELECT name FROM workspaces ORDER BY id").values().flat(),
      };
    } finally {
      db.close();
    }
  }

  test("an older database is saved at its old version, with what only its write-ahead log holds", () => {
    const old = createOldDatabase();
    old.run("PRAGMA journal_mode = WAL");
    old.run("PRAGMA wal_autocheckpoint = 0");
    old.run("INSERT INTO workspaces (name) VALUES ('in the log')");
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    const before = contents(path);
    expect(before).toMatchObject({ version: OLD_VERSION, workspaces: ["committed", "in the log"] });

    const writer = openWriter(path);
    expect(schemaVersion(writer)).toBe(SCHEMA_VERSION);
    writer.close();
    old.close();

    const [saved, ...others] = listBackups(join(dir, "backups"));
    expect(others).toEqual([]);
    expect(saved).toMatchObject({ kind: "preMigration", schemaVersion: OLD_VERSION });
    expect(readdirSync(join(dir, "backups"))).toHaveLength(1);

    // Restored by hand, as docs/troubleshooting.md describes, it is the old state again.
    for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
    copyFileSync(saved!.path, path);
    expect(contents(path)).toEqual(before);
    openWriter(path).close();
    expect(contents(path)).toMatchObject({ version: SCHEMA_VERSION, workspaces: ["committed", "in the log"] });
    expect(contents(saved!.path)).toEqual(before);
  });

  test("a database is left unchanged when its backup directory cannot be written", () => {
    createOldDatabase().close();
    const before = contents(path);
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "a file where the directory should be");

    expect(() => openWriter(path, blocked)).toThrow(
      `before migrating it from schema version ${OLD_VERSION} to ${SCHEMA_VERSION}`,
    );
    expect(() => openWriter(path, blocked)).toThrow(`Make ${blocked} a directory the toodo-server user can write`);
    expect(contents(path)).toEqual(before);

    rmSync(blocked);
    openWriter(path, blocked).close();
    expect(listBackups(blocked)).toHaveLength(1);
  });

  test("a database too damaged to copy is left unchanged and leaves no backup file", () => {
    createOldDatabase().close();
    const bytes = readFileSync(path);
    bytes.fill(0x5a, 4096, 3 * 4096);
    writeFileSync(path, bytes);

    expect(() => openWriter(path)).toThrow("the database was not changed");
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(join(dir, "backups"))).toEqual([]);
  });

  test("a new database, a current one, and the copy a restore stages are not saved", () => {
    createNewDatabase(path);
    openWriter(path).close();
    openWriter(path).close();
    expect(existsSync(join(dir, "backups"))).toBe(false);

    rmSync(path);
    createOldDatabase().close();
    stageBackup(path);
    expect(existsSync(join(dir, "backups"))).toBe(false);
  });
});
