import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { freshnessTick } from "../src/freshness.ts";
import { type LaneReport, type LaneReportStore, putReportRows, SqliteLaneReports, UNFENCED_GENERATION } from "../src/lane-report-store.ts";
import type { Lane } from "../src/registry.ts";
import { SQLITE_FILE, SqliteStore } from "../src/store.ts";
import { depsFor, fakeClock, newWorld, withState, storePath } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); });

const STORES: readonly (readonly [string, (dir: string, rows: LaneReport[]) => LaneReportStore])[] = [
  ["sqlite", (dir, rows) => {
    const store = new SqliteStore(join(dir, SQLITE_FILE), { create: true });
    try { store.transaction("full", () => putReportRows(store.database, rows)); } finally { store.close(); }
    return new SqliteLaneReports(join(dir, SQLITE_FILE));
  }],
];

const lane = (key: string, pane: string): Lane => ({
  key, title: key, thread: "chat:team/9", pane, brief: "/b.md", done: "merged acme/app#1", openedAt: new Date(T0).toISOString(), lastReplyAt: T0,
});

test.each(STORES)("%s store: 100 lanes reporting rows cost the freshness sweep no pane read; once rows stop for idleEscalateMin the pane is read again", async (_name, open) => {
  const state = withState();
  cleanups.push(state.done);
  const world = newWorld();
  const deps = (ms: number) => depsFor(world, fakeClock(ms), state.dir, { hooks: { threadReply: ["notify", "{thread}", "{text}"] } });
  // Seed the existing state directly: this tests a 100-lane sweep, not 200 separately durable CLI writes.
  // Keep the real registry and report stores for both ticks, including every registry patch the fallback makes.
  mkdirSync(join(state.dir, "lanes"));
  const rows: LaneReport[] = [];
  for (let i = 0; i < 100; i++) {
    const key = `lane-${i}`;
    writeFileSync(join(state.dir, "lanes", `${key}.json`), JSON.stringify({ ...lane(key, `w:p${i}`), version: 1 }));
    rows.push({ id: `${key}:${UNFENCED_GENERATION}:1`, lane: key, generation: UNFENCED_GENERATION, seq: 1, kind: "progress", text: `step ${i}`, at: T0 + 15 * MIN });
  }
  const store = open(state.dir, rows);
  cleanups.push(() => { store.close(); });
  // Silent by replies past idleEscalateMin (30), but every lane wrote a row 25 min ago: nothing to read or post.
  expect(await freshnessTick(deps(T0 + 40 * MIN), undefined, store)).toEqual([]);
  expect(world.ops).toEqual([]);
  expect(world.calls.filter((c) => c[0] === "hc")).toEqual([]);
  // Without the store the same tick reads every lane's status through its runner and escalates it; no pane's text is
  // read for a report and nothing is typed.
  expect((await freshnessTick(deps(T0 + 40 * MIN))).filter((a) => a.kind === "idle-escalate")).toHaveLength(100);
  expect(world.ops.filter((e) => e.op === "screen")).toEqual([]);
  expect(world.ops.filter((e) => e.op === "send")).toEqual([]);
});

test("a lane with no row, or whose last row is older than idleEscalateMin, is escalated with its silence counted from that row", async () => {
  const state = withState();
  cleanups.push(state.done);
  const store = new SqliteLaneReports(storePath(state.dir));
  const world = newWorld();
  const deps = (ms: number) => depsFor(world, fakeClock(ms), state.dir);
  await deps(T0).registry.write(lane("no-rows", "w:p1"));
  await deps(T0).registry.write(lane("old-row", "w:p2"));
  store.append({ lane: "old-row", generation: UNFENCED_GENERATION, kind: "milestone", text: "tests green", at: T0 + 5 * MIN });
  // 32 min after T0: no-rows is silent; old-row's row is 27 min old, so it is still heard.
  expect((await freshnessTick(deps(T0 + 32 * MIN), undefined, store)).map((a) => `${a.kind} ${a.lane}`)).toEqual(["idle-escalate no-rows"]);
  // 30 min after its row, old-row falls back to the pane and is escalated, its silence counted from the row; no-rows'
  // next escalation is not due until 90 min of silence.
  const acts = await freshnessTick(deps(T0 + 35 * MIN), undefined, store);
  expect(acts.map((a) => `${a.kind} ${a.lane}`)).toEqual(["idle-escalate old-row"]);
  expect(acts[0]?.detail).toStartWith("30 min silent");
});

test("a quiet lane already escalated this silence is not rewritten by later freshness ticks", async () => {
  const state = withState();
  cleanups.push(state.done);
  const world = newWorld();
  world.screen = "❯ ";
  const deps = depsFor(world, fakeClock(T0 + 21 * MIN), state.dir, { hooks: { threadReply: ["notify", "{thread}", "{text}"] } });
  await deps.registry.write({ ...lane("held", "w:p1"), idleEscalations: 1, lastIdleEscalateAt: T0 + 21 * MIN });
  const record = join(state.dir, "lanes", "held.json");
  const before = readFileSync(record, "utf8");
  await freshnessTick(deps);
  await freshnessTick(deps);
  expect(readFileSync(record, "utf8")).toBe(before);
});
