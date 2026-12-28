// The "What's new" text both stores ask for with every new version. mobile/release-notes/<version>.json holds the text
// of one version; a version without its own file uses mobile/release-notes/default.json. Each file maps a language
// ("en", "ko") to its text.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Google Play's limit; the App Store allows 4000.
const MAX_LENGTH = 500;

export function readReleaseNotes(root, version) {
  const own = join(root, `mobile/release-notes/${version}.json`);
  const file = existsSync(own) ? own : join(root, "mobile/release-notes/default.json");
  const notes = JSON.parse(readFileSync(file, "utf8"));
  for (const [language, text] of Object.entries(notes)) {
    if (!text.trim() || text.length > MAX_LENGTH) {
      throw new Error(`${file}: the "${language}" text must have 1 to ${MAX_LENGTH} characters`);
    }
  }
  return notes;
}

// The text for a store locale such as "en-US" or "ko-KR".
export function releaseNote(notes, locale) {
  const text = notes[locale.split("-")[0]];
  if (!text) throw new Error(`mobile/release-notes has no text for the store language ${locale}`);
  return text;
}
