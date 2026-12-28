// The notifications raised about decisions, an agent's question waiting on the person, by the tag
// devices show them under, so that they can be cleared once the decision is over: answered on any
// device, cancelled, or closed by the agent. Each row names what its decision waits on, and whether
// it still waits is always read from there (`STILL_WAITS`), so no answer has to report itself.
// Functions that act at a time take it (`at`, Unix seconds) from the caller.

import type { Database } from "bun:sqlite";

/** How long a settled notification is remembered, for the apps that ask about it later, in seconds. */
const SETTLED_KEPT = 30 * 24 * 60 * 60;

/** Whether the chat message `m` offers a choice or form nobody has answered and the agent has not closed. */
const OPEN_MESSAGE = `m.actions_closed_at IS NULL
    AND (EXISTS (SELECT 1 FROM chat_actions WHERE message_id = m.id)
      OR EXISTS (SELECT 1 FROM chat_forms WHERE message_id = m.id))
    AND NOT EXISTS (SELECT 1 FROM chat_choices WHERE message_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM chat_form_answers WHERE message_id = m.id)`;

/** Whether what a row of `decision_alerts` waits on still waits; one that is gone does not. */
const STILL_WAITS = `CASE waits_on
    WHEN 'message' THEN EXISTS (SELECT 1 FROM chat_messages m WHERE m.id = waits_id AND ${OPEN_MESSAGE})
    WHEN 'thread' THEN EXISTS (SELECT 1 FROM chat_threads t WHERE t.id = waits_id AND t.awaiting_at IS NOT NULL)
    WHEN 'sticky_note' THEN EXISTS (SELECT 1 FROM sticky_notes n WHERE n.id = waits_id AND n.status = 'asking')
  END`;

/** A notification about a decision: its tag and the places the decision may wait in. */
export interface DecisionAlert {
  tag: string;
  message: number | null;
  thread: number | null;
  stickyNote: number | null;
}

/** What the decision `alert` tells of waits on: its sticky note, else its message while that offers an
 * open choice or form, else its thread; `null` when it has none of them. */
function waitsOn(db: Database, alert: DecisionAlert): ["message" | "thread" | "sticky_note", number] | null {
  if (alert.stickyNote !== null) return ["sticky_note", alert.stickyNote];
  if (alert.message !== null) {
    const open = db.query(`SELECT 1 FROM chat_messages m WHERE m.id = ?1 AND ${OPEN_MESSAGE}`).get(alert.message);
    if (open !== null) return ["message", alert.message];
  }
  return alert.thread === null ? null : ["thread", alert.thread];
}

/** Records that `alert` is raised at `at`. A tag raised before waits anew, as a sticky note can be asked
 * about again under the same one. Rows settled longer than `SETTLED_KEPT` ago go. */
export function raiseDecisionAlert(db: Database, alert: DecisionAlert, at: number): void {
  db.transaction(() => {
    db.run("DELETE FROM decision_alerts WHERE settled_at < ?1", [at - SETTLED_KEPT]);
    const waits = waitsOn(db, alert);
    if (waits === null) return;
    db.run(
      `INSERT INTO decision_alerts (tag, waits_on, waits_id, raised_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (tag) DO UPDATE SET waits_on = excluded.waits_on, waits_id = excluded.waits_id,
           raised_at = excluded.raised_at, settled_at = NULL`,
      [alert.tag, ...waits, at],
    );
  })();
}

/** Settles at `at` every notification whose decision is over, and returns the tags settled now. */
export function settleDecisionAlerts(db: Database, at: number): string[] {
  return db
    .query<{ tag: string }, [number]>(
      `UPDATE decision_alerts SET settled_at = ?1 WHERE settled_at IS NULL AND NOT ${STILL_WAITS} RETURNING tag`,
    )
    .all(at)
    .map((row) => row.tag);
}

/** The tags of the notifications settled last, newest first, at most `limit`. A tag raised anew waits again, so
 * it is not among them. */
export function latestSettled(db: Database, limit: number): string[] {
  return db
    .query<{ tag: string }, [number]>(
      "SELECT tag FROM decision_alerts WHERE settled_at IS NOT NULL ORDER BY settled_at DESC, tag LIMIT ?1",
    )
    .all(limit)
    .map((row) => row.tag);
}

/** Those of `tags` that were raised for a decision that is over by now, settled yet or not. */
export function settledAmong(db: Database, tags: readonly string[]): string[] {
  return db
    .query<{ tag: string }, [string]>(
      `SELECT tag FROM decision_alerts
       WHERE tag IN (SELECT value FROM json_each(?1)) AND (settled_at IS NOT NULL OR NOT ${STILL_WAITS})
       ORDER BY tag`,
    )
    .all(JSON.stringify(tags))
    .map((row) => row.tag);
}
