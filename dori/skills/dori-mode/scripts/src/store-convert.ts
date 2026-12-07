import { convertJsonStore, convertStateFiles } from "./store-import.ts";
import { jsonStorePending, SQLITE_FILE } from "./store.ts";

const warned = new Set<string>();
const warnOnce = (id: string, line: string): void => {
  if (warned.has(id)) return;
  warned.add(id);
  console.error(line);
};

/**
 * Converts a state dir still on the retired json store to supervisor.sqlite, once, before anything opens its store.
 * It runs at the CLI entry points that read the store, not in loadConfig, so config readers such as the runner bundle
 * never pull in the store conversion. A refusal, or an older supervisor still holding the lock, leaves the json files as
 * they are with one STORE_CONVERT_FAILED line; the next command tries again, and the supervisor refuses to start on them
 * (STORE_IMPORT_PENDING). Once the journal is in the database, the json state files beside it (decisions, waits, review jobs,
 * launch slots) move into it the same way, one STORE_CONVERTED line each (convertStateFiles).
 */
export const convertJsonState = async (stateDir: string): Promise<void> => {
  try {
    const now = Date.now();
    if (jsonStorePending(stateDir) && convertJsonStore(stateDir, now)) warnOnce("storeConverted", `STORE_CONVERTED ${stateDir}: the json store moved into ${SQLITE_FILE}`);
    for (const file of convertStateFiles(stateDir, now)) warnOnce(`stateConverted:${file}`, `STORE_CONVERTED ${stateDir}: ${file} moved into ${SQLITE_FILE}`);
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    warnOnce("storeConvertFailed", `STORE_CONVERT_FAILED ${stateDir}: ${e.message}`);
  }
};
