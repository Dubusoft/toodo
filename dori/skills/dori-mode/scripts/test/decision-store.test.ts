import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { join } from "node:path";
import { importDecisions, readDecisionRows, readDecisions, updateDecisions, type OwnerDecision } from "../src/decision-store.ts";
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
