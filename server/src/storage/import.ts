// Merging another Toodo database into this one.
//
// Workspaces and tasks with their history are added next to the data already here.
// Imported rows get IDs after every ID this database has used, so nothing here changes;
// references between imported rows move along. Devices, push subscriptions, connected
// OAuth apps, settings, saved reviews, the chat, the sticky notes, and the global guidelines
// of the other database are not imported: they belong to the server that kept them. A
// sticky note's tasks come over as tasks, which name it in their refs.

import type { Database } from "bun:sqlite";

import type { StagedBackup } from "./backup.ts";

/** What `importBackup` added. */
export interface ImportSummary {
  workspaces: number;
  tasks: number;
  /** Task #N of the imported database is task #(N + offset) here. */
  taskIdOffset: number;
}

const SOURCE = "import_source";

/**
 * How a column of an imported table gets its value: the expression to select, in which
 * `{w}` and `{t}` are the workspace and task ID offsets, or `null` to leave it to its
 * default (a new row ID, for example).
 */
type Columns = Record<string, string | null>;

/** The imported tables in the order they are inserted, with the columns not copied as they
 * are and, for a table of which only some rows are imported, the condition they meet. */
export const IMPORTED_TABLES: readonly (readonly [string, Columns, string?])[] = [
  ["workspaces", { id: "id + {w}" }],
  ["workspace_guidelines", { id: null, workspace_id: "workspace_id + {w}" }, "workspace_id IS NOT NULL"],
  ["tasks", { id: "id + {t}", workspace_id: "workspace_id + {w}" }],
  ["task_dependencies", { task_id: "task_id + {t}", depends_on_id: "depends_on_id + {t}" }],
  ["task_events", { id: null, task_id: "task_id + {t}" }],
  ["task_notes", { id: null, task_id: "task_id + {t}" }],
  ["task_relations", { task_id: "task_id + {t}", related_id: "related_id + {t}" }],
  ["task_criteria", { id: null, task_id: "task_id + {t}" }],
  ["task_labels", { task_id: "task_id + {t}" }],
  ["task_refs", { task_id: "task_id + {t}" }],
];

/**
 * Tables that are deliberately left out, see the module comment. `task_search` is filled
 * by the triggers on the imported tables.
 */
export const SKIPPED_TABLES: readonly string[] = [
  "devices",
  "push_subscriptions",
  "native_push_devices",
  "native_push_removals",
  "decision_alerts",
  "oauth_clients",
  "oauth_grants",
  "oauth_tokens",
  "chat_messages",
  "chat_channels",
  "chat_threads",
  "chat_actions",
  "chat_choices",
  "chat_forms",
  "chat_form_answers",
  "chat_attachments",
  "chat_deleted_messages",
  "chat_search",
  "sticky_notes",
  "sticky_note_tasks",
  "task_search",
  "settings",
  "review_snapshots",
  // Adoptions only drive the ready announcements of the server that recorded them.
  "task_adoptions",
];

/** Adds the workspaces and tasks of `staged` to `db` in one transaction. */
export function importBackup(db: Database, staged: StagedBackup): ImportSummary {
  return staged.attachTo(db, SOURCE, () => db.transaction(() => merge(db))());
}

function merge(db: Database): ImportSummary {
  // Imported rows may refer to rows imported after them, e.g. a task merged with a later
  // one; the references are checked once everything is in.
  db.run("PRAGMA defer_foreign_keys = ON");
  const w = offset(db, "workspaces");
  const t = offset(db, "tasks");
  const count = (table: string) =>
    db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${SOURCE}.${table}`).get()?.n ?? 0;
  const summary = { workspaces: count("workspaces"), tasks: count("tasks"), taskIdOffset: t };
  for (const [table, columns, condition] of IMPORTED_TABLES) {
    const all = db
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((row) => row.name);
    const where = condition === undefined ? "" : ` WHERE ${condition}`;
    // Rows without an ID of their own get new ones in their original order.
    const order = all.includes("id") ? " ORDER BY id" : "";
    const names: string[] = [];
    const values: string[] = [];
    for (const name of all) {
      const value = name in columns ? columns[name] : name;
      if (value === null || value === undefined) {
        continue;
      }
      names.push(name);
      values.push(value.replaceAll("{w}", String(w)).replaceAll("{t}", String(t)));
    }
    db.run(
      `INSERT INTO main.${table} (${names.join(", ")}) SELECT ${values.join(", ")} FROM ${SOURCE}.${table}${where}${order}`,
    );
  }
  moveTaskRefs(db, t);
  return summary;
}

/**
 * References of the form `task:<id>`, such as the one a shipped-with conclusion writes,
 * name tasks of the imported database, so they move along with the task IDs. One whose
 * task is not in that database is dropped: its number would name an unrelated task here.
 * Every other reference is kept as it is.
 */
function moveTaskRefs(db: Database, t: number): void {
  const imported = new Set(
    db.query<{ id: number }, []>(`SELECT id FROM ${SOURCE}.tasks`).all().map((row) => row.id),
  );
  const rows = db
    .query<{ task_id: number; position: number; ref: string }, []>(
      `SELECT task_id, position, ref FROM ${SOURCE}.task_refs WHERE ref LIKE 'task:%'`,
    )
    .all();
  for (const { task_id: id, position, ref: reference } of rows) {
    const task = taskRef(reference);
    if (task === null) {
      continue;
    }
    // A dropped reference leaves a gap in the positions, which only order the refs.
    if (imported.has(task)) {
      db.run("UPDATE main.task_refs SET ref = ?3 WHERE task_id = ?1 AND position = ?2", [id + t, position, `task:${task + t}`]);
    } else {
      db.run("DELETE FROM main.task_refs WHERE task_id = ?1 AND position = ?2", [id + t, position]);
    }
  }
}

/** The task ID of a `task:<id>` reference. */
function taskRef(reference: string): number | null {
  const match = /^task:(\d+)$/.exec(reference);
  const id = Number(match?.[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * The offset that puts imported IDs of `table` after every ID it ever used, including
 * those of deleted rows, which AUTOINCREMENT never hands out again.
 */
function offset(db: Database, table: string): number {
  return (
    db
      .query<{ offset: number }, []>(
        `SELECT max(
           coalesce((SELECT seq FROM main.sqlite_sequence WHERE name = '${table}'), 0),
           coalesce((SELECT max(id) FROM main.${table}), 0)) AS offset`,
      )
      .get()?.offset ?? 0
  );
}
