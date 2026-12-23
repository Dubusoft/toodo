// Single-key rows of the `settings` table that the server keeps for every device.

import type { Database } from "bun:sqlite";

/** The value of `key`, or `null` while none is set. */
export function setting(db: Database, key: string): string | null {
  return db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?1").get(key)?.value ?? null;
}

/** Sets `key` to `value`, or unsets it when `value` is `null`. */
export function setSetting(db: Database, key: string, value: string | null): void {
  if (value === null) {
    db.run("DELETE FROM settings WHERE key = ?1", [key]);
  } else {
    db.run(
      `INSERT INTO settings (key, value) VALUES (?1, ?2)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }
}
