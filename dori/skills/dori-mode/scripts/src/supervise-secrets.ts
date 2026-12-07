import { chmodSync, existsSync, mkdirSync, watch } from "node:fs";
import { addKnownSecrets } from "./redact.ts";
import { SecretStore, SecretStoreError } from "./secret-store.ts";
import { diffSecrets, type SecretChange, secretNoticeText } from "./secret-notice.ts";
import { type LaneMessageStore } from "./lane-messages.ts";
import { type FlowDeps } from "./done-flow.ts";
import { type Lane, statusOf } from "./registry.ts";
import { queueSteering } from "./ci-follow.ts";

/** How long the store must stay quiet before a rescan: every change in that window makes one notice per lane. */
export const SECRET_NOTICE_DEBOUNCE_MS = 2_000;

export type SecretWatchDeps = {
  readonly registry: Pick<FlowDeps["registry"], "open">;
  readonly messages: () => LaneMessageStore;
  readonly store?: Pick<SecretStore, "dir" | "list" | "read">;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly debounceMs?: number;
  /** Calls `changed` on every change in `dir` until the returned function is called (default: fs.watch). */
  readonly subscribe?: (dir: string, changed: () => void) => () => void;
  /** Runs `rescan` once after `ms` unless the returned function is called first (default: setTimeout). */
  readonly schedule?: (rescan: () => Promise<void>, ms: number) => () => void;
};

/**
 * A lane the notice reaches: open, not paused, with a pane, started by a launch (an adopted pane has no `dori report`
 * footer), not a review, and not web-manual (nothing is typed into a lane its owner drives).
 */
const takesSecretNotice = (lane: Lane): boolean =>
  !lane.review && !lane.webManual && lane.reportVia === "cli" && lane.pane !== undefined && statusOf(lane) !== "closed" && statusOf(lane) !== "paused";

const storeErrorCode = (e: unknown): string => (e instanceof SecretStoreError ? e.code : "SECRET_STORE_FAILED");

/**
 * Registers every secret store value with the masking registry, then rescans after each change to the store directory
 * (created 0700 when missing, subscribed to before the first scan). Values stay registered for the process lifetime, so
 * a replaced or deleted value is still masked. A name added, replaced or deleted since the last scan queues one
 * names-only lane message per lane that takes it (takesSecretNotice), local or remote, which the lane message delivery
 * types through `lane.send`; masks are registered first. A name that cannot be read is no change. Failures are logged
 * with error codes only and never thrown. Returns the function that stops the watch.
 */
export const watchSecretStore = async (deps: SecretWatchDeps): Promise<() => void> => {
  const store = deps.store ?? new SecretStore();
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => { console.error(line); });
  const subscribe = deps.subscribe ?? ((dir: string, changed: () => void) => {
    const watcher = watch(dir, changed);
    watcher.on("error", (e) => { log(`SECRET_STORE_WATCH_FAILED ${e.message}`); });
    return () => { watcher.close(); };
  });
  const schedule = deps.schedule ?? ((rescan: () => Promise<void>, ms: number) => {
    const timer = setTimeout(() => { void rescan(); }, ms);
    return () => { clearTimeout(timer); };
  });
  let known = new Map<string, string>();
  let stopped = false;
  let revision = 0;

  const notify = async (changes: readonly SecretChange[]): Promise<void> => {
    let lanes: Lane[];
    try { lanes = (await deps.registry.open()).filter(takesSecretNotice); } catch (e) {
      log(`SECRET_NOTICE_FAILED lanes unreadable: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (stopped) return;
    const at = now();
    const names = changes.map((c) => c.name).join(",");
    revision += 1;
    for (const lane of lanes) {
      try {
        const message = queueSteering(deps.messages(), at, lane, {
          id: `secrets-${lane.key}-${at}-${revision}`, subject: `${lane.key} secrets ${at}-${revision}`, text: secretNoticeText(changes, lane),
        });
        log(`SECRET_NOTICE_QUEUED ${lane.key} ${message.id} ${names}`);
      } catch (e) {
        log(`SECRET_NOTICE_FAILED ${lane.key}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };

  const scan = async (first: boolean): Promise<void> => {
    let listed;
    try { listed = store.list(); } catch (e) {
      log(`SECRET_STORE_WATCH_FAILED ${storeErrorCode(e)}`);
      return;
    }
    const next = new Map<string, string | null>();
    for (const { name } of listed) {
      try { next.set(name, await store.read(name)); } catch (e) {
        next.set(name, null);
        log(`SECRET_STORE_READ_SKIPPED ${name} ${storeErrorCode(e)}`);
      }
    }
    const values = [...next.values()].filter((value) => value !== null);
    addKnownSecrets(values);
    const changes = diffSecrets(known, next);
    known = new Map([...next].flatMap(([name, value]) => {
      const kept = value ?? known.get(name);
      return kept === undefined ? [] : [[name, kept] as const];
    }));
    if (!first && changes.length > 0 && !stopped) await notify(changes);
  };
  let scanning = Promise.resolve();
  const rescan = (first = false): Promise<void> => (scanning = scanning.then(() => scan(first)));

  try {
    if (!existsSync(store.dir)) {
      mkdirSync(store.dir, { recursive: true, mode: 0o700 });
      chmodSync(store.dir, 0o700);
    }
  } catch (e) {
    log(`SECRET_STORE_WATCH_FAILED ${e instanceof Error ? e.message : String(e)}`);
  }
  let cancel: (() => void) | undefined;
  let unsubscribe = (): void => {};
  try {
    unsubscribe = subscribe(store.dir, () => {
      if (stopped) return;
      cancel?.();
      cancel = schedule(() => rescan(), deps.debounceMs ?? SECRET_NOTICE_DEBOUNCE_MS);
    });
  } catch (e) {
    log(`SECRET_STORE_WATCH_FAILED ${e instanceof Error ? e.message : String(e)}`);
  }
  await rescan(true);
  return () => { stopped = true; cancel?.(); unsubscribe(); };
};
