import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LaneMessage, LaneMessageStore } from "../src/lane-messages.ts";
import { RUNNER_LANE_CLI } from "../src/launch-footer.ts";
import { redactSecrets, replaceKnownSecrets } from "../src/redact.ts";
import type { Lane } from "../src/registry.ts";
import { diffSecrets, secretNoticeText } from "../src/secret-notice.ts";
import { SecretStore } from "../src/secret-store.ts";
import { watchSecretStore } from "../src/supervise-secrets.ts";

const OLD = "dori-test-canary-old-41b2";
const NEW = "dori-test-canary-new-88d0";
const OTHER = "dori-test-canary-other-3e9f";

describe("diffSecrets", () => {
  test("names added, replaced and deleted, sorted; unchanged names are none", () => {
    const prev = new Map([["KEEP", "same"], ["GH_TOKEN", "old"], ["GONE", "x"]]);
    const next = new Map<string, string | null>([["KEEP", "same"], ["GH_TOKEN", "new"], ["ADDED", "y"]]);
    expect(diffSecrets(prev, next)).toEqual([
      { name: "ADDED", change: "added" }, { name: "GH_TOKEN", change: "replaced" }, { name: "GONE", change: "deleted" },
    ]);
  });

  test("a name that cannot be read is no change and never a deletion", () => {
    expect(diffSecrets(new Map([["GH_TOKEN", "old"]]), new Map([["GH_TOKEN", null], ["NEW_ONE", null]]))).toEqual([]);
  });
});

describe("secretNoticeText", () => {
  test("names the changes and the dori the lane runs, never a value", () => {
    const changes = diffSecrets(new Map([["GH_TOKEN", OLD]]), new Map([["GH_TOKEN", NEW]]));
    expect(secretNoticeText(changes, {})).toBe("Secrets changed: GH_TOKEN (replaced). Run commands that need them as: dori secret exec -- <command>");
    const remote = secretNoticeText(changes, { machine: "m1" });
    expect(remote).toContain(`${RUNNER_LANE_CLI} secret exec -- <command>`);
    for (const text of [secretNoticeText(changes, {}), remote]) {
      expect(text).not.toContain(OLD);
      expect(text).not.toContain(NEW);
    }
  });
});

const lane = (key: string, patch: Partial<Lane> = {}): Lane => ({
  key, title: key, thread: "none", brief: "b", done: "d", openedAt: "2026-01-01T00:00:00Z", pane: `p-${key}`, reportVia: "cli", ...patch,
});

/** An in-memory lane message store that records, at each put, whether the `stored()` values were already masked. */
const memoryMessages = (stored: () => readonly string[]): { store: LaneMessageStore; maskedAtPut: boolean[] } => {
  const rows = new Map<string, LaneMessage>();
  const maskedAtPut: boolean[] = [];
  return {
    maskedAtPut,
    store: {
      get: (id) => rows.get(id),
      put: (m) => { maskedAtPut.push(stored().every((value) => redactSecrets(value) === "[REDACTED]")); rows.set(m.id, m); },
      list: (filter = {}) => [...rows.values()].filter((m) => (filter.lane === undefined || m.lane === filter.lane) && (filter.states === undefined || filter.states.includes(m.state))),
      close: () => {},
    },
  };
};

describe("watchSecretStore", () => {
  let home: string;
  let dir: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "secret-watch-")); dir = join(home, "secrets"); });
  afterEach(() => { replaceKnownSecrets([]); rmSync(home, { recursive: true, force: true }); });

  test("queues one names-only notice per eligible lane after masking, coalescing a debounce window", async () => {
    const lanes = [
      lane("local-a"), lane("remote-b", { machine: "m1" }), lane("review-c", { review: true }), lane("adopted-d", { reportVia: undefined }),
      lane("paused-e", { status: "paused" }), lane("closed-f", { closedAt: "2026-01-02T00:00:00Z" }), lane("nopane-g", { pane: undefined }),
    ];
    let current: string[] = [];
    const messages = memoryMessages(() => current);
    let changed = (): void => {};
    const pending = new Map<number, () => Promise<void>>();
    let nextTimer = 0;
    const fire = async (): Promise<void> => {
      const due = [...pending.values()];
      pending.clear();
      for (const rescan of due) await rescan();
    };
    const store = new SecretStore({ dir, run: async () => ({ code: 1, out: "", err: "decrypt refused" }) });
    const lines: string[] = [];
    const stop = await watchSecretStore({
      registry: { open: async () => lanes }, messages: () => messages.store, store, now: () => 5_000, log: (line) => { lines.push(line); },
      debounceMs: 2_000,
      subscribe: (watched, onChange) => { expect(watched).toBe(dir); changed = onChange; return () => { changed = () => {}; }; },
      schedule: (rescan, ms) => { expect(ms).toBe(2_000); const id = nextTimer++; pending.set(id, rescan); return () => { pending.delete(id); }; },
    });
    expect(statSync(dir).mode & 0o777).toBe(0o700);

    await store.add("GH_TOKEN", OLD);
    changed();
    await store.add("OTHER", OTHER);
    changed();
    current = [OLD, OTHER];
    expect(pending.size).toBe(1);
    await fire();
    expect(messages.store.list().map((m) => [m.lane, m.text.split(". Confirm")[0]])).toEqual([
      ["local-a", "Secrets changed: GH_TOKEN (added), OTHER (added). Run commands that need them as: dori secret exec -- <command>"],
      ["remote-b", `Secrets changed: GH_TOKEN (added), OTHER (added). Run commands that need them as: ${RUNNER_LANE_CLI} secret exec -- <command>`],
    ]);

    await store.update("GH_TOKEN", NEW);
    store.delete("OTHER");
    // A legacy file whose decrypt fails is unreadable: no change, so it adds no name to the notice.
    writeFileSync(join(dir, "LEGACY.cred"), "x", { mode: 0o600 });
    current = [NEW];
    changed();
    await fire();
    const second = messages.store.list().slice(2);
    expect(second.map((m) => [m.lane, m.text.split(". Run")[0]])).toEqual([
      ["local-a", "Secrets changed: GH_TOKEN (replaced), OTHER (deleted)"], ["remote-b", "Secrets changed: GH_TOKEN (replaced), OTHER (deleted)"],
    ]);
    expect(messages.maskedAtPut).toEqual([true, true, true, true]);
    expect(redactSecrets(`x ${OLD} y`)).toBe("x [REDACTED] y");

    // A rescan that finds the same values sends nothing.
    changed();
    await fire();
    expect(messages.store.list()).toHaveLength(4);
    for (const text of [...messages.store.list().map((m) => JSON.stringify(m)), ...lines]) {
      for (const value of [OLD, NEW, OTHER]) expect(text).not.toContain(value);
    }

    stop();
    changed();
    expect(pending.size).toBe(0);
  });
});
