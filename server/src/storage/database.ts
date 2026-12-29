// Connections to the Toodo SQLite database for the TypeScript server (bun:sqlite).
//
// A new database gets the baseline schema of `schema.sql` (version
// `BASELINE_SCHEMA_VERSION`, the last schema of the Rust server this one replaced), and
// the writer brings a database from any version between the baseline and
// `SCHEMA_VERSION` up to date with `MIGRATIONS`. Older databases are refused: the Rust
// releases migrated them up to the baseline.
//
// Every connection gets the same rules: write-ahead logging, a 5 second busy timeout, and
// foreign key enforcement. Writes go through one writer connection; reads go through a
// separate read-only connection, which under WAL reads the last committed data without
// waiting for a write in progress.

import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";

import { backupBeforeMigration } from "./backup.ts";
import BASELINE_SCHEMA from "./schema.sql" with { type: "text" };

/** The schema `schema.sql` creates: the last version the Rust server migrated to. */
export const BASELINE_SCHEMA_VERSION = 56;

/**
 * The schema changes after the baseline, in order: entry `i` takes a database from version
 * `BASELINE_SCHEMA_VERSION + i` to the next. Change the schema by appending one; never
 * edit or remove one that has shipped, since databases already carry its result.
 */
export const MIGRATIONS: readonly string[] = [
  // 57: one chat thread per task. Each task keeps its first thread, which takes the messages
  // of the task's other threads (into its channel), the furthest read point among them, and
  // the most open status (open, else closed, else archived); the others are deleted.
  `UPDATE chat_threads AS k SET read_id = g.read_id, status = g.status, closed_at = g.closed_at,
       archived_at = g.archived_at
   FROM (SELECT min(id) AS keep, max(read_id) AS read_id,
           CASE WHEN max(status = 'open') THEN 'open' WHEN max(status = 'closed') THEN 'closed'
             ELSE 'archived' END AS status,
           CASE WHEN max(status = 'open') THEN NULL ELSE min(closed_at) END AS closed_at,
           CASE WHEN max(status <> 'archived') THEN NULL ELSE max(archived_at) END AS archived_at
         FROM chat_threads WHERE task_id IS NOT NULL GROUP BY task_id HAVING count(*) > 1) AS g
   WHERE k.id = g.keep;
  UPDATE chat_messages AS m SET thread_id = k.id, channel_id = k.channel_id
   FROM chat_threads AS d JOIN chat_threads AS k
     ON k.id = (SELECT min(id) FROM chat_threads WHERE task_id = d.task_id)
   WHERE d.id = m.thread_id AND d.task_id IS NOT NULL AND d.id <> k.id;
  DELETE FROM chat_threads
   WHERE task_id IS NOT NULL
     AND id <> (SELECT min(k.id) FROM chat_threads AS k WHERE k.task_id = chat_threads.task_id);
  DROP INDEX chat_threads_task;
  CREATE UNIQUE INDEX chat_threads_task ON chat_threads (task_id) WHERE task_id IS NOT NULL;`,
  // 58: when the agent started waiting on the people's answer in a thread, unset otherwise.
  "ALTER TABLE chat_threads ADD COLUMN awaiting_at INTEGER",
  // 59: the chat and task notifications a device chooses one by one. Important chat
  // messages are on, as every message was before; task starts and finishes are off.
  `ALTER TABLE push_subscriptions ADD COLUMN important INTEGER NOT NULL DEFAULT 1
       CHECK (important IN (0, 1));
   ALTER TABLE push_subscriptions ADD COLUMN started INTEGER NOT NULL DEFAULT 0
       CHECK (started IN (0, 1));
   ALTER TABLE push_subscriptions ADD COLUMN finished INTEGER NOT NULL DEFAULT 0
       CHECK (finished IN (0, 1));`,
  // 60: the place of each chat channel in the order people set, starting in the order the
  // channels were made.
  `ALTER TABLE chat_channels ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
   UPDATE chat_channels SET position = id;`,
  // 61: the machine a workspace lives on, as Dori names its runner (`local` for the server's
  // host); unset leaves the navigation to place the workspace by its lanes.
  "ALTER TABLE workspaces ADD COLUMN machine TEXT",
  // 62: the lifetime a device token was registered with, in days, so that each use moves
  // its expiry to that long after the use; unset for a token that does not expire. A device
  // that has not signed in again since it was added expires a whole number of days after
  // it was created, which is its lifetime. For any other one the registration time is
  // lost, so it gets the days left after its last use, rounded up, which is never longer
  // than the lifetime it was registered with.
  `ALTER TABLE devices ADD COLUMN lifetime_days INTEGER;
   UPDATE devices SET lifetime_days = CASE
       WHEN (expires_at - created_at) % 86400 = 0
         AND expires_at - created_at BETWEEN 86400 AND 3650 * 86400
         THEN (expires_at - created_at) / 86400
       ELSE min(3650, max(1, (expires_at - last_seen_at + 86399) / 86400))
     END
   WHERE expires_at IS NOT NULL;`,
  // 63: a chat thread is open or closed. An archived thread becomes closed, keeping when it
  // was closed; it comes over read up to its latest message and waiting on nobody, as the
  // app showed it. The table is rebuilt without `archived_at`, keeping each thread's id and
  // the next id to hand out.
  `UPDATE chat_threads
   SET read_id = max(read_id, coalesce((SELECT max(m.id) FROM chat_messages m WHERE m.thread_id = chat_threads.id), 0)),
       awaiting_at = NULL
   WHERE status = 'archived';
  CREATE TABLE chat_threads_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id INTEGER NOT NULL REFERENCES chat_channels (id),
        title TEXT NOT NULL CHECK (trim(title) <> ''),
        task_id INTEGER REFERENCES tasks (id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
        created_at INTEGER NOT NULL,
        closed_at INTEGER CHECK ((closed_at IS NULL) = (status = 'open')),
        read_id INTEGER NOT NULL DEFAULT 0,
        awaiting_at INTEGER
    );
  INSERT INTO chat_threads_new (id, channel_id, title, task_id, status, created_at, closed_at, read_id, awaiting_at)
   SELECT id, channel_id, title, task_id, CASE WHEN status = 'open' THEN 'open' ELSE 'closed' END,
          created_at, closed_at, read_id, awaiting_at
   FROM chat_threads;
  DELETE FROM sqlite_sequence WHERE name = 'chat_threads_new';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'chat_threads_new', seq FROM sqlite_sequence WHERE name = 'chat_threads';
  DROP TABLE chat_threads;
  ALTER TABLE chat_threads_new RENAME TO chat_threads;
  CREATE INDEX chat_threads_channel ON chat_threads (channel_id);
  CREATE UNIQUE INDEX chat_threads_task ON chat_threads (task_id) WHERE task_id IS NOT NULL;`,
  // 64: the key a browser signed in with its toodo.dev account brings, which tells it from other
  // browsers of the same kind, so its name no longer has to. Such a browser used to be named
  // after its kind with its key at the end (`Chrome on macOS 4k2x`, `macOS의 Chrome 4k2x`); those
  // names lose the key to the new column.
  `ALTER TABLE devices ADD COLUMN browser_key TEXT;
   UPDATE devices SET browser_key = substr(label, -4), label = substr(label, 1, length(label) - 5)
   WHERE label GLOB '* [a-kmnp-z2-9][a-kmnp-z2-9][a-kmnp-z2-9][a-kmnp-z2-9]'
     AND EXISTS (SELECT 1 FROM (VALUES ('Edge'), ('Firefox'), ('Chrome'), ('Safari'), ('Browser'), ('브라우저')) AS kind
       WHERE substr(label, 1, length(label) - 5) = kind.column1
          OR substr(label, 1, length(label) - 5) GLOB kind.column1 || ' on *'
          OR substr(label, 1, length(label) - 5) GLOB '*의 ' || kind.column1);`,
  // 65: a guideline without a workspace is a global one, which every workspace follows. The
  // table is rebuilt to drop NOT NULL from workspace_id; each guideline keeps its id and times.
  `CREATE TABLE workspace_guidelines_new (
     id INTEGER PRIMARY KEY,
     workspace_id INTEGER REFERENCES workspaces (id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('rule', 'memory')),
     body TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   INSERT INTO workspace_guidelines_new (id, workspace_id, kind, body, created_at, updated_at)
   SELECT id, workspace_id, kind, body, created_at, updated_at FROM workspace_guidelines;
   DROP TABLE workspace_guidelines;
   ALTER TABLE workspace_guidelines_new RENAME TO workspace_guidelines;
   CREATE INDEX workspace_guidelines_workspace_id ON workspace_guidelines (workspace_id);`,
  // 66: sticky notes the owner posts for the lead to turn into tasks, open while posted, taken,
  // or asked about in their chat thread, and kept once registered as tasks or dismissed.
  `CREATE TABLE sticky_notes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id INTEGER REFERENCES workspaces (id) ON DELETE SET NULL,
     body TEXT NOT NULL CHECK (trim(body) <> ''),
     status TEXT NOT NULL DEFAULT 'posted'
       CHECK (status IN ('posted', 'taken', 'asking', 'registered', 'dismissed')),
     client_id TEXT UNIQUE,
     thread_id INTEGER UNIQUE REFERENCES chat_threads (id) ON DELETE SET NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     taken_at INTEGER,
     closed_at INTEGER CHECK ((closed_at IS NULL) = (status NOT IN ('registered', 'dismissed'))),
     close_note TEXT CHECK (status <> 'dismissed' OR close_note IS NOT NULL)
   );
   CREATE INDEX sticky_notes_open ON sticky_notes (id) WHERE closed_at IS NULL;
   CREATE TABLE sticky_note_tasks (
     note_id INTEGER NOT NULL REFERENCES sticky_notes (id) ON DELETE CASCADE,
     task_id INTEGER NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
     PRIMARY KEY (note_id, task_id)
   ) WITHOUT ROWID;
   CREATE INDEX sticky_note_tasks_task ON sticky_note_tasks (task_id);`,
  // 67: a posted sticky note may be held on the board until a time, while the owner may still
  // change it, before the lead takes it.
  `ALTER TABLE sticky_notes ADD COLUMN held_until INTEGER;`,
  // 68: files attached to a task, such as the outputs of the work done on it. They are uploads
  // like a chat message's, kept apart from the chat: a file is on a message or on a task, never
  // both. A purged task lets its files go, and the sweep of unsent uploads removes them.
  `ALTER TABLE chat_attachments ADD COLUMN task_id INTEGER REFERENCES tasks (id) ON DELETE SET NULL;
   CREATE INDEX chat_attachments_task ON chat_attachments (task_id) WHERE task_id IS NOT NULL;`,
  // 69: whether the lead creates a sticky note's tasks with autopilot on, as it did for every
  // note before.
  `ALTER TABLE sticky_notes ADD COLUMN autopilot INTEGER NOT NULL DEFAULT 1;`,
  // 70: devices of the iOS and Android app, which get notifications through the push gateway: the
  // gateway's handle of the device's APNs or FCM token, the X25519 key notifications are sealed to,
  // and the same settings and last failure a Web Push subscription has, with the same defaults. A
  // device has a Web Push subscription or a registration here, never both.
  `CREATE TABLE native_push_devices (
     device_id INTEGER PRIMARY KEY REFERENCES devices (id) ON DELETE CASCADE,
     platform TEXT NOT NULL CHECK (platform IN ('apns', 'fcm')),
     handle TEXT NOT NULL UNIQUE,
     public_key BLOB NOT NULL CHECK (length(public_key) = 32),
     created_at INTEGER NOT NULL,
     last_failure TEXT,
     last_failure_at INTEGER,
     completion INTEGER NOT NULL DEFAULT 1 CHECK (completion IN (0, 1)),
     messages INTEGER NOT NULL DEFAULT 1 CHECK (messages IN (0, 1)),
     important INTEGER NOT NULL DEFAULT 1 CHECK (important IN (0, 1)),
     started INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
     finished INTEGER NOT NULL DEFAULT 0 CHECK (finished IN (0, 1))
   );`,
  // 71: the tables and columns only the Rust server wrote go: commit records, pull request
  // snapshots, task activity, and task results, with a chat message's result. Searching tasks
  // no longer reads pull request titles, so the search index is rebuilt with that column empty.
  // The status history keeps only the statuses a task has: a move to ready was a planned task
  // becoming ready, and a cancellation a conclusion, which becomes done with the task's
  // resolution when it is still done and not adopted otherwise. A move to done records the
  // resolution it ended with, which each task's latest one gets from the task. The lead's
  // marks on the history (for_lead, taken_at, request_id, report_id) go. The chat messages and
  // the status history are rebuilt keeping every row, its id, and the next id to hand out.
  `DROP TRIGGER task_search_pull_request_inserted;
  DROP TRIGGER task_search_pull_request_updated;
  DROP TRIGGER task_search_pull_request_deleted;
  DROP VIEW task_search_source;
  CREATE VIEW task_search_source (id, title, description, notes, branch, pull_request) AS
    SELECT t.id, t.title, t.description,
        trim(coalesce(t.completion_note, '') || char(10) || coalesce(
            (SELECT group_concat(n.body, char(10)) FROM task_notes n WHERE n.task_id = t.id),
            ''), char(10)),
        trim(coalesce(
            (SELECT group_concat(r.value, ' ') FROM json_each(t.refs) r), '')),
        ''
    FROM tasks t;
  DELETE FROM task_search;
  INSERT INTO task_search (rowid, title, description, notes, branch, pull_request)
   SELECT * FROM task_search_source;
  DROP TABLE commit_records;
  DROP TABLE pull_request_snapshots;
  DROP TABLE task_activity;
  CREATE TABLE chat_messages_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        author TEXT NOT NULL CHECK (author IN ('user', 'lead', 'system')),
        body TEXT NOT NULL CHECK (trim(body) <> ''),
        client_id TEXT UNIQUE CHECK (client_id IS NULL OR author = 'user'),
        at INTEGER NOT NULL,
        delivered_at INTEGER CHECK (delivered_at IS NULL OR author = 'user'),
        seen_at INTEGER CHECK (seen_at IS NULL OR delivered_at IS NOT NULL),
        taken_at INTEGER CHECK (taken_at IS NULL OR author = 'user'),
        due_at INTEGER CHECK (due_at IS NULL OR author = 'user'),
        acked_at INTEGER CHECK (acked_at IS NULL OR author = 'user'),
        handled_at INTEGER CHECK (handled_at IS NULL OR acked_at IS NOT NULL),
        handled_reply_id INTEGER REFERENCES chat_messages (id)
            CHECK (handled_reply_id IS NULL OR handled_at IS NOT NULL),
        handled_task_id INTEGER REFERENCES tasks (id) ON DELETE SET NULL
            CHECK (handled_task_id IS NULL OR handled_at IS NOT NULL),
        origin TEXT CHECK (origin IS NULL OR author IN ('user', 'lead')),
        origin_id TEXT CHECK ((origin IS NULL) = (origin_id IS NULL)),
        channel_id INTEGER NOT NULL DEFAULT 1 REFERENCES chat_channels (id),
        thread_id INTEGER REFERENCES chat_threads (id)
    );
  INSERT INTO chat_messages_new (id, author, body, client_id, at, delivered_at, seen_at, taken_at, due_at,
       acked_at, handled_at, handled_reply_id, handled_task_id, origin, origin_id, channel_id, thread_id)
   SELECT id, author, body, client_id, at, delivered_at, seen_at, taken_at, due_at,
          acked_at, handled_at, handled_reply_id, handled_task_id, origin, origin_id, channel_id, thread_id
   FROM chat_messages;
  DELETE FROM sqlite_sequence WHERE name = 'chat_messages_new';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'chat_messages_new', seq FROM sqlite_sequence WHERE name = 'chat_messages';
  DROP TABLE chat_messages;
  ALTER TABLE chat_messages_new RENAME TO chat_messages;
  CREATE INDEX chat_messages_open ON chat_messages (id) WHERE handled_at IS NULL AND due_at IS NOT NULL;
  CREATE UNIQUE INDEX chat_messages_origin ON chat_messages (origin, origin_id) WHERE origin IS NOT NULL;
  CREATE INDEX chat_messages_place ON chat_messages (channel_id, thread_id, id);
  CREATE TRIGGER chat_search_inserted AFTER INSERT ON chat_messages BEGIN
        INSERT INTO chat_search (rowid, body) VALUES (NEW.id, NEW.body);
    END;
  CREATE TRIGGER chat_search_updated AFTER UPDATE OF body ON chat_messages BEGIN
        INSERT INTO chat_search (chat_search, rowid, body) VALUES ('delete', OLD.id, OLD.body);
        INSERT INTO chat_search (rowid, body) VALUES (NEW.id, NEW.body);
    END;
  CREATE TRIGGER chat_search_deleted AFTER DELETE ON chat_messages BEGIN
        INSERT INTO chat_search (chat_search, rowid, body) VALUES ('delete', OLD.id, OLD.body);
    END;
  DROP TABLE task_results;
  CREATE TABLE task_events_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('planned', 'in_progress', 'in_review', 'done')),
        resolution TEXT CHECK (resolution IN ('merged', 'completed', 'not_adopted'))
            CHECK (resolution IS NULL OR status = 'done'),
        at INTEGER NOT NULL,
        reason TEXT
    );
  INSERT INTO task_events_new (id, task_id, status, resolution, at, reason)
   SELECT e.id, e.task_id,
          CASE e.status WHEN 'ready' THEN 'planned' WHEN 'cancelled' THEN 'done' ELSE e.status END,
          CASE
            WHEN e.status = 'cancelled' THEN coalesce(t.resolution, 'not_adopted')
            WHEN e.status = 'done' AND e.id = (SELECT max(d.id) FROM task_events d
                WHERE d.task_id = e.task_id AND d.status IN ('done', 'cancelled')) THEN t.resolution
          END,
          e.at, e.reason
   FROM task_events e LEFT JOIN tasks t ON t.id = e.task_id;
  DELETE FROM sqlite_sequence WHERE name = 'task_events_new';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'task_events_new', seq FROM sqlite_sequence WHERE name = 'task_events';
  DROP TABLE task_events;
  ALTER TABLE task_events_new RENAME TO task_events;
  CREATE INDEX task_events_task_id ON task_events (task_id);`,
  // 72: a task's references move from the JSON array in tasks.refs to rows of their own, one
  // per reference at its place in the list, so a reference finds its tasks through an index.
  // A task may name a reference twice and several tasks may name the same one, as before.
  // Searching tasks reads the references from the new rows, which keep the index in step as
  // they change, and tasks.refs goes.
  `DROP TRIGGER task_search_task_updated;
  DROP VIEW task_search_source;
  CREATE TABLE task_refs (
     task_id INTEGER NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
     position INTEGER NOT NULL,
     ref TEXT NOT NULL,
     PRIMARY KEY (task_id, position)
   ) WITHOUT ROWID;
  CREATE INDEX task_refs_ref ON task_refs (ref, task_id);
  INSERT INTO task_refs (task_id, position, ref) SELECT t.id, j.key, j.value FROM tasks t, json_each(t.refs) j;
  CREATE VIEW task_search_source (id, title, description, notes, branch, pull_request) AS
    SELECT t.id, t.title, t.description,
        trim(coalesce(t.completion_note, '') || char(10) || coalesce(
            (SELECT group_concat(n.body, char(10)) FROM task_notes n WHERE n.task_id = t.id),
            ''), char(10)),
        trim(coalesce((SELECT group_concat(r.ref, ' ') FROM
            (SELECT ref FROM task_refs WHERE task_id = t.id ORDER BY position) r), '')),
        ''
    FROM tasks t;
  ALTER TABLE tasks DROP COLUMN refs;
  CREATE TRIGGER task_search_task_updated AFTER UPDATE OF title, description, completion_note ON tasks BEGIN
        DELETE FROM task_search WHERE rowid = OLD.id;
        INSERT INTO task_search (rowid, title, description, notes, branch, pull_request)
            SELECT * FROM task_search_source WHERE id = NEW.id;
    END;
  CREATE TRIGGER task_search_ref_inserted AFTER INSERT ON task_refs BEGIN
        DELETE FROM task_search WHERE rowid = NEW.task_id;
        INSERT INTO task_search (rowid, title, description, notes, branch, pull_request)
            SELECT * FROM task_search_source WHERE id = NEW.task_id;
    END;
  CREATE TRIGGER task_search_ref_updated AFTER UPDATE ON task_refs BEGIN
        DELETE FROM task_search WHERE rowid = OLD.task_id;
        INSERT INTO task_search (rowid, title, description, notes, branch, pull_request)
            SELECT * FROM task_search_source WHERE id = OLD.task_id;
        DELETE FROM task_search WHERE rowid = NEW.task_id;
        INSERT INTO task_search (rowid, title, description, notes, branch, pull_request)
            SELECT * FROM task_search_source WHERE id = NEW.task_id;
    END;
  CREATE TRIGGER task_search_ref_deleted AFTER DELETE ON task_refs BEGIN
        DELETE FROM task_search WHERE rowid = OLD.task_id;
        INSERT INTO task_search (rowid, title, description, notes, branch, pull_request)
            SELECT * FROM task_search_source WHERE id = OLD.task_id;
    END;`,
  // 73: the chat thread list counts unread messages and finds each thread's latest message by thread.
  "CREATE INDEX chat_messages_thread ON chat_messages (thread_id, id)",
  // 74: the thread list's unread count and latest time read the index alone, and peek_pending finds
  // untaken messages without scanning the table; both ran on every list_threads and inbox poll.
  `CREATE INDEX chat_messages_thread_cover ON chat_messages (thread_id, id, author, at);
  DROP INDEX chat_messages_thread;
  CREATE INDEX chat_messages_untaken ON chat_messages (id) WHERE author = 'user' AND taken_at IS NULL;`,
  // 75: a person may delete their own message; each deletion is kept for the agent to take, so it
  // forgets the message too. The row names a message that no longer exists, so it refers to nothing.
  `CREATE TABLE chat_deleted_messages (
        message_id INTEGER PRIMARY KEY,
        channel_id INTEGER NOT NULL,
        thread_id INTEGER,
        deleted_at INTEGER NOT NULL,
        taken_at INTEGER
    );`,
  // 76: the agent may post a message whose choice a person can change (changeable) until the
  // agent closes its actions (actions_closed_at). A message keeps every choice made on it, so
  // chat_choices gets a row ID of its own and holds several rows per message, newest last.
  `ALTER TABLE chat_messages ADD COLUMN changeable INTEGER NOT NULL DEFAULT 0 CHECK (changeable IN (0, 1));
  ALTER TABLE chat_messages ADD COLUMN actions_closed_at INTEGER;
  CREATE TABLE chat_choices_rebuilt (
        id INTEGER PRIMARY KEY,
        message_id INTEGER NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        choice_id INTEGER NOT NULL UNIQUE REFERENCES chat_messages (id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        FOREIGN KEY (message_id, key) REFERENCES chat_actions (message_id, key)
    );
  INSERT INTO chat_choices_rebuilt (message_id, key, choice_id, at)
    SELECT message_id, key, choice_id, at FROM chat_choices ORDER BY choice_id;
  DROP TABLE chat_choices;
  ALTER TABLE chat_choices_rebuilt RENAME TO chat_choices;
  CREATE INDEX chat_choices_message ON chat_choices (message_id, id);`,
  // 77: what the agent waits on in a waiting thread, such as the question of the decision it
  // asked there, on one line; unset while it says nothing or waits on nobody.
  "ALTER TABLE chat_threads ADD COLUMN awaiting_question TEXT",
  // 78: the form the agent asks on its message (JSON), with the draft people saved (JSON answers), and each
  // submission of it: the person's message that records it, with its answers.
  `CREATE TABLE chat_forms (
      message_id INTEGER PRIMARY KEY REFERENCES chat_messages (id) ON DELETE CASCADE,
      form TEXT NOT NULL,
      draft TEXT,
      draft_at INTEGER
  );
  CREATE TABLE chat_form_answers (
      answer_id INTEGER PRIMARY KEY REFERENCES chat_messages (id) ON DELETE CASCADE,
      message_id INTEGER NOT NULL REFERENCES chat_messages (id) ON DELETE CASCADE,
      answers TEXT NOT NULL,
      at INTEGER NOT NULL
  );
  CREATE INDEX chat_form_answers_message ON chat_form_answers (message_id, answer_id);`,
  // 79: the agent may name a post with an effect key, so posting it again returns the stored message
  // (effect_digest tells the same content from other content); and a thread keeps one status line, written
  // only by a newer version from its source (status_line_source, status_line_version), which an empty line
  // clears while the source and version stay.
  `ALTER TABLE chat_messages ADD COLUMN effect_key TEXT;
  ALTER TABLE chat_messages ADD COLUMN effect_digest TEXT;
  CREATE UNIQUE INDEX chat_messages_effect_key ON chat_messages (effect_key) WHERE effect_key IS NOT NULL;
  ALTER TABLE chat_threads ADD COLUMN status_line TEXT;
  ALTER TABLE chat_threads ADD COLUMN status_line_at INTEGER;
  ALTER TABLE chat_threads ADD COLUMN status_line_source TEXT;
  ALTER TABLE chat_threads ADD COLUMN status_line_version INTEGER;`,
  // 80: how a guideline memory bore on the work, as an agent rated it; unrated until then, and always for a
  // rule. Memories rated no_effect or harmful are no longer handed to agents with their tasks.
  "ALTER TABLE workspace_guidelines ADD COLUMN effect TEXT NOT NULL DEFAULT 'unrated' CHECK (effect IN ('unrated', 'helped', 'no_effect', 'harmful'))",
  // 81: the lead asks the owner about an unclear sticky note on the board itself: the question it asked, the owner's
  // answer, and when it was answered. Notes asked about in a chat thread before keep their thread_id.
  `ALTER TABLE sticky_notes ADD COLUMN question TEXT;
  ALTER TABLE sticky_notes ADD COLUMN answer TEXT;
  ALTER TABLE sticky_notes ADD COLUMN answered_at INTEGER;`,
  // 82: what the agent decided itself on its message when no person answered, recorded by the close of its
  // actions: the key of the action it chose (decided_key) and the answer it sent (decided_note).
  `ALTER TABLE chat_messages ADD COLUMN decided_key TEXT;
  ALTER TABLE chat_messages ADD COLUMN decided_note TEXT;`,
  // 83: the issue a task was linked to in the Rust era becomes an `issue:` reference after the task's others:
  // `issue:owner/repo#N` for a GitHub issue URL, otherwise `issue:` and the URL as stored. A task that already
  // names that reference keeps its list as is. The issue columns, which nothing writes anymore, go; issue_url
  // first, because its CHECK names issue_number.
  `WITH issue AS (
        SELECT id, issue_number AS number, issue_url AS url, substr(issue_url, 20) AS path
        FROM tasks WHERE issue_url IS NOT NULL
    ), owner_cut AS (
        SELECT *, instr(path, '/') AS cut FROM issue
    ), repo_cut AS (
        SELECT *, substr(path, cut + 1) AS rest, instr(substr(path, cut + 1), '/') AS rest_cut FROM owner_cut
    ), named AS (
        SELECT id, CASE
            WHEN substr(url, 1, 19) = 'https://github.com/' AND cut > 1 AND rest_cut > 1
                AND substr(rest, rest_cut) = '/issues/' || number
            THEN 'issue:' || substr(path, 1, cut - 1) || '/' || substr(rest, 1, rest_cut - 1) || '#' || number
            ELSE 'issue:' || url
        END AS ref FROM repo_cut
    )
  INSERT INTO task_refs (task_id, position, ref)
    SELECT n.id, (SELECT coalesce(max(r.position) + 1, 0) FROM task_refs r WHERE r.task_id = n.id), n.ref
    FROM named n
    WHERE NOT EXISTS (SELECT 1 FROM task_refs r WHERE r.task_id = n.id AND r.ref = n.ref);
  ALTER TABLE tasks DROP COLUMN issue_url;
  ALTER TABLE tasks DROP COLUMN issue_number;`,
  // 84: what the person added to the whole submission of a form, beside its answers; unset when they added nothing,
  // and always for a form closed without answering.
  "ALTER TABLE chat_form_answers ADD COLUMN note TEXT",
  // 85: what the agent tells people on its form while the form takes answers, such as that the agent went on
  // without them; unset while it says nothing.
  "ALTER TABLE chat_forms ADD COLUMN notice TEXT",
  // 86: the push gateway handles given up and not yet deleted at the gateway, queued at queued_at; a row stays
  // until the gateway confirms the deletion.
  `CREATE TABLE native_push_removals (
    handle TEXT PRIMARY KEY,
    queued_at INTEGER NOT NULL
  )`,
  // 87: whether an app handles the signal that clears a notification (clears), which apps from before it never get;
  // and the notifications raised about decisions, by tag: the message, thread, or sticky note each waits on, and
  // when its decision was over (settled_at), unset while it waits.
  `ALTER TABLE native_push_devices ADD COLUMN clears INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE decision_alerts (
    tag TEXT PRIMARY KEY,
    waits_on TEXT NOT NULL CHECK (waits_on IN ('message', 'thread', 'sticky_note')),
    waits_id INTEGER NOT NULL,
    raised_at INTEGER NOT NULL,
    settled_at INTEGER
  );`,
  // 88: the message a person's message replies to. It refers to no row by constraint, since the reply outlives the
  // message it names; ids are never used again, so a deleted one stays missing.
  "ALTER TABLE chat_messages ADD COLUMN reply_to_id INTEGER CHECK (reply_to_id IS NULL OR author = 'user')",
  // 89: the sticky notes go, open or closed, with the notifications raised about them. The tasks made from them, their
  // `sticky:` refs, and the chat threads a note was asked about in stay.
  `DROP TABLE sticky_note_tasks;
  DROP TABLE sticky_notes;
  CREATE TABLE decision_alerts_new (
    tag TEXT PRIMARY KEY,
    waits_on TEXT NOT NULL CHECK (waits_on IN ('message', 'thread')),
    waits_id INTEGER NOT NULL,
    raised_at INTEGER NOT NULL,
    settled_at INTEGER
  );
  INSERT INTO decision_alerts_new (tag, waits_on, waits_id, raised_at, settled_at)
    SELECT tag, waits_on, waits_id, raised_at, settled_at FROM decision_alerts WHERE waits_on <> 'sticky_note';
  DROP TABLE decision_alerts;
  ALTER TABLE decision_alerts_new RENAME TO decision_alerts;`,
  // 90: the summary of a period an agent wrote, one per workspace (unset for all of them) and days: its lines and
  // topics as JSON, each with the tasks it rests on, the time of the records it was written from (as_of), and when it
  // was written. The tasks are no references by constraint, since a summary outlives a task deleted for good.
  `CREATE TABLE review_summaries (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER REFERENCES workspaces (id) ON DELETE CASCADE,
    period TEXT NOT NULL CHECK (period IN ('week', 'month', 'quarter', 'year', 'custom')),
    from_day TEXT NOT NULL,
    to_day TEXT NOT NULL,
    lines TEXT NOT NULL,
    topics TEXT NOT NULL,
    as_of INTEGER NOT NULL,
    written_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX review_summaries_period ON review_summaries (coalesce(workspace_id, 0), from_day, to_day);`,
  // 91: documents, the long texts a task produced, one per name and source (such as `lane:<key>`, empty when it has
  // none), and an index of their own to search them, kept by triggers. A document's revision counts its bodies.
  `CREATE TABLE task_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (trim(name) <> ''),
    source TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL CHECK (trim(body) <> ''),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (task_id, name, source)
  );
  CREATE VIRTUAL TABLE task_document_search USING fts5 (name, body, tokenize = 'trigram');
  CREATE TRIGGER task_document_search_inserted AFTER INSERT ON task_documents BEGIN
    INSERT INTO task_document_search (rowid, name, body) VALUES (NEW.id, NEW.name, NEW.body);
  END;
  CREATE TRIGGER task_document_search_updated AFTER UPDATE OF name, body ON task_documents BEGIN
    DELETE FROM task_document_search WHERE rowid = OLD.id;
    INSERT INTO task_document_search (rowid, name, body) VALUES (NEW.id, NEW.name, NEW.body);
  END;
  CREATE TRIGGER task_document_search_deleted AFTER DELETE ON task_documents BEGIN
    DELETE FROM task_document_search WHERE rowid = OLD.id;
  END;`,
  // 92: leave old authors unknown. Preserve openBlocker's old verdict, including note order by id,
  // strict resume times and the latest pause after work started, regardless of its reason.
  `ALTER TABLE task_notes ADD COLUMN author TEXT CHECK (author IN ('user', 'agent', 'toodo'));
  ALTER TABLE task_notes ADD COLUMN decided_by TEXT
    CHECK (decided_by IS NULL OR (kind = 'decision' AND decided_by IN ('owner', 'agent')));
  ALTER TABLE task_notes ADD COLUMN closed_at INTEGER CHECK (closed_at IS NULL OR kind <> 'progress');
  ALTER TABLE task_notes ADD COLUMN closed_by INTEGER REFERENCES task_notes (id) ON DELETE SET NULL
    CHECK (closed_by IS NULL OR (kind = 'decision' AND closed_at IS NOT NULL));
  ALTER TABLE task_notes ADD COLUMN closed_note TEXT CHECK (closed_note IS NULL OR closed_at IS NOT NULL);
  ALTER TABLE task_notes ADD COLUMN effect_key TEXT;
  CREATE UNIQUE INDEX task_notes_effect_key ON task_notes (task_id, effect_key) WHERE effect_key IS NOT NULL;

  UPDATE task_notes AS b SET closed_at = (
    SELECT max(b.at, min(at)) FROM (
      SELECT n.at FROM task_notes n WHERE n.task_id = b.task_id AND n.id > b.id
      UNION ALL
      SELECT e.at FROM task_events e WHERE e.task_id = b.task_id AND e.at > b.at
        AND (e.status = 'in_progress' OR (e.status = 'done' AND
          EXISTS (SELECT 1 FROM tasks t WHERE t.id = b.task_id AND t.status = 'done')))
    )
  ) WHERE kind = 'blocker';
  UPDATE task_notes AS b SET closed_at = at WHERE kind = 'blocker' AND closed_at IS NULL
    AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = b.task_id AND t.status = 'done');
  UPDATE task_notes AS b SET closed_at = at WHERE kind = 'blocker' AND closed_at IS NULL
    AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = b.task_id AND t.status = 'planned')
    AND b.at = (SELECT CASE WHEN e.status = 'planned' THEN e.at END FROM task_events e
      WHERE e.task_id = b.task_id AND e.status <> 'done' ORDER BY e.id DESC LIMIT 1)
    AND EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = b.task_id AND e.status = 'in_progress')
    AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks p ON p.id = d.depends_on_id
      JOIN workspaces w ON w.id = p.workspace_id WHERE d.task_id = b.task_id AND p.status <> 'done'
        AND p.archived_at IS NULL AND w.archived_at IS NULL);`,
  // 93: search keeps a task's conclusion, decisions in force, and criteria in columns of their own, so each can be
  // searched alone. A withdrawn or replaced decision and the server's own notes are with the other notes. The index holds
  // the trigrams of a text, so a word of one or two characters is found by the trigrams that start with it, which the
  // vocabulary tables list. The two line breaks after each text give such a word at its end a trigram too.
  `DROP TRIGGER task_search_task_inserted;
  DROP TRIGGER task_search_task_updated;
  DROP TRIGGER task_search_task_deleted;
  DROP TRIGGER task_search_note_inserted;
  DROP TRIGGER task_search_note_deleted;
  DROP TRIGGER task_search_ref_inserted;
  DROP TRIGGER task_search_ref_updated;
  DROP TRIGGER task_search_ref_deleted;
  DROP VIEW task_search_source;
  DROP TABLE task_search;
  CREATE VIRTUAL TABLE task_search USING fts5 (
    title, conclusion, decisions, description, criteria, notes, refs, tokenize = 'trigram'
  );
  CREATE VIRTUAL TABLE task_search_vocabulary USING fts5vocab (task_search, row);
  CREATE VIEW task_search_source (id, title, conclusion, decisions, description, criteria, notes, refs) AS
    SELECT t.id, t.title || char(10, 10), coalesce(t.completion_note, '') || char(10, 10),
      coalesce((SELECT group_concat(n.body, char(10)) FROM task_notes n WHERE n.task_id = t.id
        AND n.kind = 'decision' AND n.closed_at IS NULL AND n.author IS NOT 'toodo'), '') || char(10, 10),
      t.description || char(10, 10),
      coalesce((SELECT group_concat(c.text || coalesce(char(10) || c.evidence, ''), char(10))
        FROM task_criteria c WHERE c.task_id = t.id), '') || char(10, 10),
      coalesce((SELECT group_concat(n.body, char(10)) FROM task_notes n WHERE n.task_id = t.id
        AND NOT (n.kind = 'decision' AND n.closed_at IS NULL AND n.author IS NOT 'toodo')), '') || char(10, 10),
      coalesce((SELECT group_concat(r.ref, ' ') FROM
        (SELECT ref FROM task_refs WHERE task_id = t.id ORDER BY position) r), '') || char(10, 10)
    FROM tasks t;
  CREATE TRIGGER task_search_task_deleted AFTER DELETE ON tasks BEGIN
    DELETE FROM task_search WHERE rowid = OLD.id;
  END;
  ${([
    ["task_inserted", "INSERT ON tasks", "NEW.id"],
    ["task_updated", "UPDATE OF title, description, completion_note ON tasks", "NEW.id"],
    ["note_inserted", "INSERT ON task_notes", "NEW.task_id"],
    ["note_updated", "UPDATE OF body, kind, closed_at, author ON task_notes", "NEW.task_id"],
    ["note_deleted", "DELETE ON task_notes", "OLD.task_id"],
    ["criterion_inserted", "INSERT ON task_criteria", "NEW.task_id"],
    ["criterion_updated", "UPDATE OF text, evidence ON task_criteria", "NEW.task_id"],
    ["criterion_deleted", "DELETE ON task_criteria", "OLD.task_id"],
    ["ref_inserted", "INSERT ON task_refs", "NEW.task_id"],
    ["ref_updated", "UPDATE ON task_refs", "OLD.task_id, NEW.task_id"],
    ["ref_deleted", "DELETE ON task_refs", "OLD.task_id"],
  ] as const).map(([name, event, tasks]) => `CREATE TRIGGER task_search_${name} AFTER ${event} BEGIN
    DELETE FROM task_search WHERE rowid IN (${tasks});
    INSERT INTO task_search (rowid, title, conclusion, decisions, description, criteria, notes, refs)
      SELECT * FROM task_search_source WHERE id IN (${tasks});
  END;`).join("\n  ")}
  INSERT INTO task_search (rowid, title, conclusion, decisions, description, criteria, notes, refs)
    SELECT * FROM task_search_source;

  DROP TRIGGER task_document_search_inserted;
  DROP TRIGGER task_document_search_updated;
  DROP TABLE task_document_search;
  CREATE VIRTUAL TABLE task_document_search USING fts5 (name, body, tokenize = 'trigram');
  CREATE VIRTUAL TABLE task_document_search_vocabulary USING fts5vocab (task_document_search, row);
  CREATE TRIGGER task_document_search_inserted AFTER INSERT ON task_documents BEGIN
    INSERT INTO task_document_search (rowid, name, body)
      VALUES (NEW.id, NEW.name || char(10, 10), NEW.body || char(10, 10));
  END;
  CREATE TRIGGER task_document_search_updated AFTER UPDATE OF name, body ON task_documents BEGIN
    DELETE FROM task_document_search WHERE rowid = OLD.id;
    INSERT INTO task_document_search (rowid, name, body)
      VALUES (NEW.id, NEW.name || char(10, 10), NEW.body || char(10, 10));
  END;
  INSERT INTO task_document_search (rowid, name, body)
    SELECT id, name || char(10, 10), body || char(10, 10) FROM task_documents;`,
];

/** The schema version this server reads and writes. */
export const SCHEMA_VERSION = BASELINE_SCHEMA_VERSION + MIGRATIONS.length;

/** How long a statement waits for a lock held by another connection or process. */
export const BUSY_TIMEOUT_MS = 5000;

/** The rows a new database starts with: the `general` chat channel, created at `now`. */
const SEED = "INSERT INTO chat_channels (id, name, read_id, created_at) VALUES (1, 'general', 0, ?)";

/** The database's schema version is outside `BASELINE_SCHEMA_VERSION`..`SCHEMA_VERSION`, or
 * is not `SCHEMA_VERSION` where no migration can run. */
export class SchemaVersionError extends Error {
  readonly found: number;
  readonly supported: number;

  constructor(path: string, found: number, oldest = BASELINE_SCHEMA_VERSION) {
    const hint =
      found < BASELINE_SCHEMA_VERSION
        ? "it was written by an older Toodo; migrate it with the last Rust toodo-server release first (docs/host.md)"
        : found < oldest
          ? "open the writer first, which migrates it"
          : "it was written by a newer Toodo";
    const versions = oldest === SCHEMA_VERSION ? `version ${SCHEMA_VERSION} is` : `versions ${oldest} to ${SCHEMA_VERSION} are`;
    super(`${path} has schema version ${found}, but only ${versions} supported: ${hint}`);
    this.name = "SchemaVersionError";
    this.found = found;
    this.supported = SCHEMA_VERSION;
  }
}

/**
 * Creates the database file at `path`, which must not exist yet, with the current schema
 * and no data but the `general` chat channel created at `now` (seconds).
 */
export function createDatabase(path: string, now = Math.floor(Date.now() / 1000)): void {
  const db = new Database(path, { create: true, strict: true });
  try {
    initializeSchema(db, now);
  } finally {
    db.close();
  }
}

/** Gives the empty database `db` the current schema and the rows of a new database. */
export function initializeSchema(db: Database, now: number, migrations: readonly string[] = MIGRATIONS): void {
  db.transaction(() => {
    db.run(BASELINE_SCHEMA);
    db.run(SEED, [now]);
  })();
  migrate(db, migrations);
}

/**
 * Brings `db`, at a version from `BASELINE_SCHEMA_VERSION` up, to the version after
 * `migrations`, one transaction per migration, each committed only when no row is left
 * referring to a missing one. Foreign keys must be off, so a migration can rebuild a table.
 */
export function migrate(db: Database, migrations: readonly string[] = MIGRATIONS): void {
  const latest = BASELINE_SCHEMA_VERSION + migrations.length;
  for (let version = schemaVersion(db); version < latest; version++) {
    db.transaction(() => {
      db.run(migrations[version - BASELINE_SCHEMA_VERSION]!);
      const violation = db.query<{ table: string }, []>("PRAGMA foreign_key_check").get();
      if (violation !== null) {
        throw new Error(`migration to version ${version + 1} left a row of ${violation.table} referring to a row that does not exist`);
      }
      db.run(`PRAGMA user_version = ${version + 1}`);
    })();
  }
}

export function schemaVersion(db: Database): number {
  return pragmaValue(db, "user_version") as number;
}

/**
 * Opens the writer connection to the existing database at `path`, migrates it to
 * `SCHEMA_VERSION`, and switches it to write-ahead logging. An older database is first saved
 * into `backupDir`; when that fails, it is closed unchanged. A database of a version it
 * cannot migrate is closed unchanged and rejected with `SchemaVersionError`.
 */
export function openWriter(path: string, backupDir = join(dirname(path), "backups")): Database {
  const db = new Database(path, { readwrite: true, create: false, strict: true });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    checkSchemaVersion(db, path, BASELINE_SCHEMA_VERSION);
    if (schemaVersion(db) < SCHEMA_VERSION) {
      const saved = backupBeforeMigration(db, backupDir, Math.floor(Date.now() / 1000));
      console.log(`toodo: saved the database before migrating it as ${saved.path}`);
      migrate(db);
    }
    const mode = pragmaValue(db, "journal_mode = WAL");
    if (mode !== "wal") {
      throw new Error(`${path} could not be switched to write-ahead logging (journal mode ${mode})`);
    }
    // The switch creates the -wal and -shm files only on the next read. A read-only
    // connection cannot create them and fails to open until they exist.
    db.query("SELECT count(*) FROM sqlite_master").get();
    db.run("PRAGMA foreign_keys = ON");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Opens a read-only connection to the database at `path`, which must already be at
 * `SCHEMA_VERSION` and use write-ahead logging (the writer migrates and switches it).
 * Writes through it fail.
 */
export function openReader(path: string): Database {
  const db = new Database(path, { readonly: true, strict: true });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    checkSchemaVersion(db, path, SCHEMA_VERSION);
    const mode = pragmaValue(db, "journal_mode");
    if (mode !== "wal") {
      throw new Error(
        `${path} does not use write-ahead logging (journal mode ${mode}); open the writer first`,
      );
    }
    db.run("PRAGMA foreign_keys = ON");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface Connections {
  writer: Database;
  reader: Database;
  close(): void;
}

/** The writer, which migrates the database after a backup into `backupDir` (see `openWriter`), and a reader. */
export function openConnections(path: string, backupDir?: string): Connections {
  const writer = openWriter(path, backupDir);
  let reader: Database;
  try {
    reader = openReader(path);
  } catch (error) {
    writer.close();
    throw error;
  }
  return {
    writer,
    reader,
    close() {
      reader.close();
      writer.close();
    },
  };
}

/** The rows of `PRAGMA integrity_check`: `["ok"]` for an intact database. */
export function integrityCheck(db: Database): string[] {
  return db
    .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
    .all()
    .map((row) => row.integrity_check);
}

/** Refuses a database outside `oldest`..`SCHEMA_VERSION`. */
function checkSchemaVersion(db: Database, path: string, oldest: number): void {
  const found = schemaVersion(db);
  if (found < oldest || found > SCHEMA_VERSION) {
    throw new SchemaVersionError(path, found, oldest);
  }
}

function pragmaValue(db: Database, pragma: string): unknown {
  const row = db.query<Record<string, unknown>, []>(`PRAGMA ${pragma}`).get();
  return row === null ? undefined : Object.values(row)[0];
}
