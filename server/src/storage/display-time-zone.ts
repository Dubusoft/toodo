// The time zone the web app shows dates in, kept in `settings` so every device shows the same.

import type { Database } from "bun:sqlite";

const DISPLAY_TIME_ZONE = "display_time_zone";

/** The IANA time zone set for the web app's dates, or `null` while none is set. */
export function displayTimeZone(db: Database): string | null {
  return (
    db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?1").get(DISPLAY_TIME_ZONE)?.value ?? null
  );
}

/** Sets the time zone of the web app's dates; `null` unsets it. */
export function setDisplayTimeZone(db: Database, timeZone: string | null): void {
  if (timeZone === null) {
    db.run("DELETE FROM settings WHERE key = ?1", [DISPLAY_TIME_ZONE]);
  } else {
    db.run(
      `INSERT INTO settings (key, value) VALUES (?1, ?2)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [DISPLAY_TIME_ZONE, timeZone],
    );
  }
}
