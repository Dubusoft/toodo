// The time zone the web app shows dates in, kept in `settings` so every device shows the same.

import type { Database } from "bun:sqlite";
import { setSetting, setting } from "./settings.ts";

const DISPLAY_TIME_ZONE = "display_time_zone";

/** The IANA time zone set for the web app's dates, or `null` while none is set. */
export function displayTimeZone(db: Database): string | null {
  return setting(db, DISPLAY_TIME_ZONE);
}

/** Sets the time zone of the web app's dates; `null` unsets it. */
export function setDisplayTimeZone(db: Database, timeZone: string | null): void {
  setSetting(db, DISPLAY_TIME_ZONE, timeZone);
}
