// The language of the web app's screens, kept in `settings` so every device shows the same.

import type { Database } from "bun:sqlite";
import type { AppLanguage } from "../../../src/lib/api.ts";
import { setSetting, setting } from "./settings.ts";

const APP_LANGUAGE = "app_language";

/** The language set for the web app's screens, or `null` while none is set. */
export function appLanguage(db: Database): AppLanguage | null {
  const value = setting(db, APP_LANGUAGE);
  return value === "en" || value === "ko" ? value : null;
}

/** Sets the language of the web app's screens; `null` unsets it. */
export function setAppLanguage(db: Database, language: AppLanguage | null): AppLanguage | null {
  setSetting(db, APP_LANGUAGE, language);
  return language;
}
