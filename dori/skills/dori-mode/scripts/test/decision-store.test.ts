import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { join } from "node:path";
import {
  importDecisions, laneOwnerWait, markWentAhead, pendingBlockingDecisions, readDecisionRows, readDecisions,
  updateDecisions, type OwnerDecision,
} from "../src/decision-store.ts";
import { immediate, openStateDb, SQLITE_FILE } from "../src/store.ts";
import { withState } from "./fakes.ts";

const ordinary = { id: "d2", source: "lead", state: "open", question: "Continue?", options: ["yes", "no"], recommend: 1, reason: "check", waiting: "lane", blocking: true, channel: "c", openedAt: 0 } as const;

let state: ReturnType<typeof withState>;
let errors: string[];
let spy: Mock<typeof console.error>;
beforeEach(() => {
  state = withState();
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
});
afterEach(() => { spy.mockRestore(); state.done(); });

const rows = () => {
  const db = openStateDb(state.dir);
  try { return db.query("SELECT id, seq, state, lane, record FROM decisions ORDER BY seq").all(); } finally { db.close(); }
};

test("a missing store or no decision rows reads as no decisions without a warning", () => {
  expect(readDecisions(join(state.dir, "nowhere"))).toEqual({ nextSeq: 1, decisions: [] });
  expect(readDecisions(state.dir)).toEqual({ nextSeq: 1, decisions: [] });
  expect(errors).toEqual([]);
});

test("rows whose record is not a JSON object are dropped, named in one DECISIONS_ROW_DROPPED line each, and the other decisions still read and write", () => {
  const db = openStateDb(state.dir);
  try {
    immediate(db, () => {
      importDecisions(db, { nextSeq: 4, decisions: [ordinary as OwnerDecision] });
      db.query("INSERT INTO decisions (id, seq, state, record) VALUES ('d1', 1, 'open', '{\"id\": '), ('d3', 3, 'open', '7')").run();
    });
  } finally { db.close(); }
  const path = join(state.dir, SQLITE_FILE);
  expect(readDecisions(state.dir)).toEqual({ nextSeq: 4, decisions: [ordinary] });
  expect(readDecisions(state.dir)).toEqual({ nextSeq: 4, decisions: [ordinary] });
  expect(errors).toEqual([
    `DECISIONS_ROW_DROPPED ${path}: decision d1 is not a JSON object and is ignored`,
    `DECISIONS_ROW_DROPPED ${path}: decision d3 is not a JSON object and is ignored`,
  ]);
  updateDecisions(state.dir, (file) => ({ file: { ...file, nextSeq: 5 }, result: undefined }));
  expect(readDecisions(state.dir)).toEqual({ nextSeq: 5, decisions: [ordinary] });
  expect(rows().map((r) => (r as { id: string }).id)).toEqual(["d1", "d2", "d3"]);
});

test("updateDecisions writes only the rows that changed, and importDecisions reads back by seq", () => {
  const d = (id: string, patch: Partial<OwnerDecision> = {}) => ({ ...ordinary, id, ...patch }) as OwnerDecision;
  const db = openStateDb(state.dir);
  try {
    immediate(db, () => importDecisions(db, { nextSeq: 11, decisions: [d("d10"), d("d2", { lane: "ap-7-1" }), d("d9")] }));
    expect(readDecisionRows(db)).toEqual({ nextSeq: 11, decisions: [d("d2", { lane: "ap-7-1" }), d("d9"), d("d10")] });
  } finally { db.close(); }
  updateDecisions(state.dir, (file) => ({
    file: { ...file, decisions: file.decisions.filter((x) => x.id !== "d9").map((x) => (x.id === "d10" ? { ...x, state: "closed" as const } : x)) },
    result: undefined,
  }));
  expect(rows()).toEqual([
    { id: "d2", seq: 2, state: "open", lane: "ap-7-1", record: JSON.stringify(d("d2", { lane: "ap-7-1" })) },
    { id: "d10", seq: 10, state: "closed", lane: null, record: JSON.stringify(d("d10", { state: "closed" })) },
  ]);
  expect(readDecisions(state.dir).nextSeq).toBe(11);
});

const GRACE_MS = 3 * 60_000;
const target = { lane: "ap-7-1", runner: "local", generation: 0 };
const timedOut = {
  ...ordinary, source: "lane", lane: "ap-7-1", task: 7, target, timedOutInLane: 1_000,
} as OwnerDecision;

test("a lane went ahead of its unanswered timed-out question once its activity is past the grace", async () => {
  const revision = { rev: 1, channel: "c", message: "m", edit: 0, hash: "h", choice: 1, target, at: 2_000,
    delivery: { id: "decision-d4-r1", state: "queued", updatedAt: 2_000 } } as const;
  const { timedOutInLane: _, ...waiting } = timedOut;
  const seed = (...decisions: OwnerDecision[]) =>
    updateDecisions(state.dir, () => ({ file: { nextSeq: 9, decisions }, result: undefined }));
  const wentAhead = () => readDecisions(state.dir).decisions.map((d) => d.wentAheadAt);
  const seenAt = (at: number) => markWentAhead(state.dir, async () => new Map([["ap-7-1", { at }]]));
  const answered = { ...timedOut, id: "d4", revisions: [revision] };
  seed(timedOut, { ...waiting, id: "d3" }, answered, { ...timedOut, id: "d5", lane: "ap-8-1" });
  await seenAt(1_000 + GRACE_MS);
  expect(wentAhead()).toEqual([undefined, undefined, undefined, undefined]);
  await seenAt(1_001 + GRACE_MS);
  await seenAt(9_000 + GRACE_MS);
  expect(wentAhead()).toEqual([1_001 + GRACE_MS, undefined, undefined, undefined]);
  seed({ ...waiting, id: "d3" });
  await markWentAhead(state.dir, async () => { throw new Error("unexpected activity read"); });
});

test("a timed-out question blocks no work, and holds its lane as waiting only until it went ahead", () => {
  const { timedOutInLane: _, ...waiting } = timedOut;
  const pending = pendingBlockingDecisions([waiting, { ...timedOut, id: "d3" }], { lane: "ap-7-1" });
  expect(pending.map((d) => d.id)).toEqual(["d2"]);
  expect(pendingBlockingDecisions([timedOut], { task: 7 })).toEqual([]);
  const lanes = [{ key: "ap-7-1" }];
  expect(laneOwnerWait([timedOut], lanes)).toEqual({ waiting: new Set(["ap-7-1"]), resolvedAt: new Map() });
  expect(laneOwnerWait([{ ...timedOut, wentAheadAt: 5_000 }], lanes))
    .toEqual({ waiting: new Set(), resolvedAt: new Map([["ap-7-1", 5_000]]) });
});
