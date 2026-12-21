import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { defaultConfig, deliveryConfigError, loadConfig } from "../src/config.ts";
import {
  checklistLine, confirmTake, EVENT_LOG, InboxError, pausedLaneNotices, readCursorFile, recordSeen, staleOwnerMessages, take, takeCursor, takeOutput, takesDir, writeCursorFile,
} from "../src/inbox.ts";
import { SQLITE_FILE, SqliteStore } from "../src/store.ts";
import { Supervisor } from "../src/supervise.ts";
import { depsFor, fakeClock, leadTake, newWorld, withState } from "./fakes.ts";
import { BUILT_IN } from "../src/tunables.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const state = (cursor: number | null = 0): string => {
  const s = withState();
  cleanups.push(s.done);
  if (cursor !== null) writeCursorFile(s.dir, cursor);
  return s.dir;
};
const line = (id: string, text: string): string => `${JSON.stringify({ id, line: text })}\n`;
const log = (dir: string, text: string): void => { appendFileSync(join(dir, EVENT_LOG), text); };
const receipts = (dir: string): string[] => (existsSync(takesDir(dir)) ? readdirSync(takesDir(dir)) : []);
const NOW = 1_800_000_000_000;

test("send's stale guard shows the owner messages at the ref the lead has not seen, once, and a resend goes through", () => {
  const dir = state();
  log(dir, line("toodo-chat:7", "INBOUND toodo:channel/1 7 owner first"));
  leadTake(dir, { maxBytes: 16_384, now: NOW });
  log(dir, line("toodo-chat:8", "INBOUND toodo:channel/1 8 owner go ahead")
    + line("toodo-chat:9", "INBOUND toodo:thread/4 9 owner elsewhere")
    + line("visitor:1", "VISITOR toodo:channel/1 10 someone hi")
    + line("toodo-chat:11", "INBOUND toodo:channel/1 11 owner hold the   journal"));
  // 7 was taken; 9 is at another ref; the visitor line is no owner message.
  expect(staleOwnerMessages(dir, "toodo:channel/1")).toEqual({ count: 2, lines: ["UNREAD toodo:channel/1 8 go ahead", "UNREAD toodo:channel/1 11 hold the journal"] });
  expect(staleOwnerMessages(dir, "toodo:channel/1")).toEqual({ count: 0, lines: [] });
  expect(staleOwnerMessages(dir, "toodo:thread/4").count).toBe(1);
});

test("send's stale guard counts acked and answered messages as seen, cuts the preview at max, and is off without a cursor", () => {
  const dir = state();
  log(dir, [1, 2, 3, 4].map((n) => line(`toodo-chat:${n}`, `INBOUND toodo:channel/1 ${n} owner m${n}`)).join(""));
  recordSeen(dir, ["toodo-chat:1"]);
  expect(staleOwnerMessages(dir, "toodo:channel/1", [2], 1)).toEqual({ count: 2, lines: ["UNREAD toodo:channel/1 3 m3", "UNREAD_MORE toodo:channel/1 1"] });
  // Only the printed one became seen.
  expect(staleOwnerMessages(dir, "toodo:channel/1", [2])).toEqual({ count: 1, lines: ["UNREAD toodo:channel/1 4 m4"] });
  const fresh = state(null);
  log(fresh, line("toodo-chat:5", "INBOUND toodo:channel/1 5 owner m5"));
  expect(staleOwnerMessages(fresh, "toodo:channel/1")).toEqual({ count: 0, lines: [] });
});

test("take prints from the cursor to the last complete line and its confirmed receipt covers exactly that; a second take is empty", () => {
  const dir = state();
  log(dir, line("a", "WAIT_DONE one") + line("b", "LANE_REPORT k question why?") + '{"id":"c","li');
  const first = take(dir, { maxBytes: 16_384, now: NOW });
  expect(takeOutput(first)).toEqual(["a\tWAIT_DONE one", "b\tLANE_REPORT k question why?", `INBOX_END ${first.token}`]);
  expect(first.offset).toBe(Buffer.byteLength(line("a", "WAIT_DONE one") + line("b", "LANE_REPORT k question why?")));
  expect(receipts(dir)).toHaveLength(0);
  confirmTake(dir, first.token ?? "");
  expect(receipts(dir)).toHaveLength(1);
  expect(takeOutput(take(dir, { maxBytes: 16_384, now: NOW }))).toEqual(["INBOX_EMPTY"]);
  expect(receipts(dir)).toHaveLength(1);
  // The partial line completes: the next take prints it alone.
  log(dir, 'ne":"WAIT_DONE three"}\n');
  expect(leadTake(dir, { maxBytes: 16_384, now: NOW })).toEqual(["c\tWAIT_DONE three"]);
});

test("a backlog past --max-bytes prints whole lines then INBOX_MORE, the receipt covers only those, and one oversized line goes alone", () => {
  const dir = state();
  const lines = [line("a", "x".repeat(40)), line("b", "y".repeat(40)), line("c", "z".repeat(40))];
  log(dir, lines.join(""));
  const size = Buffer.byteLength(lines[0] ?? "");
  const first = take(dir, { maxBytes: size + 10, now: NOW });
  expect(takeOutput(first)).toEqual([`a\t${"x".repeat(40)}`, `INBOX_MORE 2 ${2 * size} ${first.token}`]);
  expect(first.offset).toBe(size);
  confirmTake(dir, first.token ?? "");
  expect(leadTake(dir, { maxBytes: 5, now: NOW })).toEqual([`b\t${"y".repeat(40)}`, `INBOX_MORE 1 ${size}`]);
  expect(leadTake(dir, { maxBytes: 16_384, now: NOW })).toEqual([`c\t${"z".repeat(40)}`]);
});

test("--peek prints without a receipt, and without a published cursor take refuses instead of printing the whole log", () => {
  const dir = state();
  log(dir, line("a", "WAIT_DONE one"));
  expect(takeOutput(take(dir, { maxBytes: 16_384, now: NOW, peek: true }))).toEqual(["a\tWAIT_DONE one"]);
  expect(receipts(dir)).toEqual([]);
  const bare = state(null);
  log(bare, line("a", "WAIT_DONE one"));
  expect(() => take(bare, { maxBytes: 16_384, now: NOW })).toThrow(InboxError);
});

test("the take cursor is the max over the cursor file and every receipt, so a crash in the consume order never reprints", () => {
  const dir = state(100);
  mkdirSync(takesDir(dir), { recursive: true });
  // Crash after the store moved but before the cursor file: the receipts still carry the offset.
  writeFileSync(join(takesDir(dir), `${NOW}-b.json`), JSON.stringify({ offset: 150, at: NOW }));
  writeFileSync(join(takesDir(dir), `${NOW + 1}-a.json`), JSON.stringify({ offset: 120, at: NOW + 1 }));
  expect(takeCursor(dir)).toBe(150);
  // Crash after the cursor file but before the receipts were dropped.
  writeCursorFile(dir, 150);
  expect(takeCursor(dir)).toBe(150);
});

test("the supervisor consumes take receipts in every mode: cursor file first, then the receipts are dropped", async () => {
  const s = withState();
  cleanups.push(s.done);
  const world = newWorld();
  world.panes.push({ pane_id: "hc:t1", workspace_id: "w", agent: "omo", agent_status: "working" });
  const supervisor = new Supervisor(depsFor(world, fakeClock(NOW), s.dir));
  cleanups.push(() => { supervisor.close(); });
  supervisor.enqueue("wait:1", "WAIT_DONE ci green");
  await supervisor.flush();
  expect(readCursorFile(s.dir)).toBe(0);
  const taken = take(s.dir, { maxBytes: 16_384, now: NOW });
  confirmTake(s.dir, taken.token ?? "");
  await supervisor.reportTick();
  expect(readCursorFile(s.dir)).toBe(taken.offset);
  expect(receipts(s.dir)).toEqual([]);
});

test("delivery config: the defaults are safe, unsafe timings are refused, and a delivery key in the file is ignored", async () => {
  const base = BUILT_IN.delivery;
  expect("mode" in base).toBe(false);
  expect(deliveryConfigError(base)).toBeUndefined();
  expect(deliveryConfigError({ ...base, push: { ...base.push, ackSec: 5 } })).toContain("ackSec");
  expect(deliveryConfigError({ ...base, push: { ...base.push, escalateMin: 1, ackSec: 45, retries: 2 } })).toContain("escalateMin");
  expect(deliveryConfigError({ ...base, restartMaxPerHour: 0 })).toContain("restartMaxPerHour");
  const dir = state();
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ delivery: { mode: "shadow", push: { ackSec: 60, debounceMs: 2000 } } }));
  expect("delivery" in await loadConfig(path, dir)).toBe(false);
});

test("the sqlite store keeps inbox and forcedRestarts, and a version 3 database is migrated to hold them", () => {
  const dir = state();
  const path = join(dir, SQLITE_FILE);
  const created = new SqliteStore(path, { create: true });
  const db = new Database(path);
  db.exec("ALTER TABLE lead_state DROP COLUMN inbox; ALTER TABLE lead_state DROP COLUMN forced_restarts; UPDATE meta SET value = '3' WHERE key = 'schema_version'");
  db.close();
  created.close();
  const journal = {
    events: [],
    inbox: { takenOffset: 42, mode: "push+tail", sessionSince: NOW, push: { at: NOW, upto: 84, attempts: 2, batch: "b1", first: NOW - 1 } },
    forcedRestarts: [{ at: NOW, cause: "forced" }],
  };
  const store = new SqliteStore(path);
  store.save(journal, "full");
  store.close();
  const reread = new SqliteStore(path);
  const back = reread.read(false);
  reread.close();
  expect({ inbox: back.inbox, forcedRestarts: back.forcedRestarts }).toEqual({ inbox: journal.inbox, forcedRestarts: journal.forcedRestarts });
});

const metaLine = (id: string, text: string, meta: object): string => `${JSON.stringify({ id, line: text, meta })}\n`;

test("take groups lines under lane headers in first-seen order, lines without meta go last under ## other, and everything printed is receipted", () => {
  const dir = state();
  log(dir, metaLine("a", "LANE_REPORT alpha question one?", { lane: "alpha", thread: "discord:1/2", cwd: "/repo/a" })
    + line("n", "WAIT_DONE no meta")
    + metaLine("b", "LANE_REPORT beta blocked stuck", { lane: "beta", cwd: "/repo/b" })
    + metaLine("c", "LANE_REPORT_LATE alpha milestone two", { lane: "alpha", thread: "discord:1/2", cwd: "/repo/a" })
    + metaLine("d", "WAIT_DONE gamma ok", { lane: "gamma" })
    + line("m", "WAIT_DONE also none"));
  const result = take(dir, { maxBytes: 16_384, now: NOW });
  expect(takeOutput(result)).toEqual([
    "## lane alpha  thread discord:1/2  cwd /repo/a",
    "a\tLANE_REPORT alpha question one?",
    "c\tLANE_REPORT_LATE alpha milestone two",
    "## lane beta  cwd /repo/b",
    "b\tLANE_REPORT beta blocked stuck",
    "## lane gamma",
    "d\tWAIT_DONE gamma ok",
    "## other",
    "n\tWAIT_DONE no meta",
    "m\tWAIT_DONE also none",
    `INBOX_END ${result.token}`,
  ]);
  // Grouping is output only: the receipt covers every printed line in log order, and the cursor moves past all of them.
  expect(result.events.map((e) => e.id)).toEqual(["a", "n", "b", "c", "d", "m"]);
  confirmTake(dir, result.token ?? "");
  expect(receipts(dir)).toHaveLength(1);
  expect(takeOutput(take(dir, { maxBytes: 16_384, now: NOW }))).toEqual(["INBOX_EMPTY"]);
});

test("when no line has meta the take output is byte-identical to the ungrouped form, and malformed meta counts as none", () => {
  const dir = state();
  log(dir, line("a", "WAIT_DONE one") + `${JSON.stringify({ id: "b", line: "WAIT_DONE two", meta: { lane: 5, thread: "" } })}\n` + JSON.stringify({ id: "c", line: "x", meta: "bad" }) + "\n");
  expect(takeOutput(take(dir, { maxBytes: 16_384, now: NOW, peek: true })).join("\n")).toBe("a\tWAIT_DONE one\nb\tWAIT_DONE two\nc\tx");
});

test("checklistLine: owner chat plus an outcome event puts one checklist line first, deduping lane keys", () => {
  expect(checklistLine(["e1\tINBOUND toodo 1 hi", "e2\tLANE_DONE_CLAIMED alpha ok", "e3\tINBOUND toodo 1 again", "e4\tLANE_CLOSED alpha", "e5\tCI_MERGED pr=1 lane=beta"]))
    .toBe("checklist:e1\tCHECKLIST this batch owes: reply to 2 owner message(s); report lane alpha, beta (dori reported <key> --text SUBJECT --owner ... --next ...)");
});

const owner = (ref: string, id: number): { line: string } => ({ line: `INBOUND ${ref} ${id} owner go on` });

test("pausedLaneNotices: owner chat in a paused lane's thread gets one notice naming dori resume, once per lane", () => {
  const lanes = [{ key: "alpha", thread: "toodo:thread/4", status: "paused" as const }];
  expect(pausedLaneNotices([owner("toodo:thread/4", 1), owner("toodo:thread/4", 2)], lanes)).toEqual([
    "PAUSED_LANE toodo:thread/4 alpha: lane alpha in this thread is paused; when the owner says to go on, run dori resume alpha (dori resume --blocker TEXT resumes every lane that reported the same blocker)",
  ]);
});

test("pausedLaneNotices: working, closed and other-thread lanes and channel chat give none", () => {
  const lanes = [
    { key: "alpha", thread: "toodo:thread/4", status: "working" as const },
    { key: "beta", thread: "toodo:thread/4", status: "paused" as const, closedAt: "2026-01-01T00:00:00Z" },
    { key: "gamma", thread: "toodo:thread/5", status: "paused" as const },
  ];
  expect(pausedLaneNotices([owner("toodo:thread/4", 1)], lanes)).toEqual([]);
  expect(pausedLaneNotices([owner("toodo:channel/1", 2), { line: "LANE_CLOSED alpha" }], lanes)).toEqual([]);
});

test("checklistLine: owner-only and outcome-only batches get none", () => {
  expect(checklistLine(["e1\tINBOUND toodo 1 hi", "e2\tWAIT_DONE x"])).toBeUndefined();
  expect(checklistLine(["e1\tLANE_CLOSED alpha", "report-open:beta\tREPORT_OPEN beta since now: run it"])).toBeUndefined();
  expect(checklistLine([])).toBeUndefined();
});

test("checklistLine: a REPORT_OPEN listing plus owner chat names its lane in the checklist", () => {
  expect(checklistLine(["e9\tINBOUND toodo 2 yo", "report-open:delta\tREPORT_OPEN delta since 2026: run dori reported delta --text SUBJECT --owner TEXT|none --next TEXT|none"]))
    .toBe("checklist:e9\tCHECKLIST this batch owes: reply to 1 owner message(s); report lane delta (dori reported <key> --text SUBJECT --owner ... --next ...)");
});

test("checklistLine: an UNREPORTED warning plus owner chat gives the checklist", () => {
  expect(checklistLine(["e9\tINBOUND toodo 2 yo", "unreported:gamma:1:1\tUNREPORTED gamma claimed done 5 min ago and the owner has not been told: run dori reported gamma --text SUBJECT --owner TEXT|none --next TEXT|none"]))
    .toBe("checklist:e9\tCHECKLIST this batch owes: reply to 1 owner message(s); report lane gamma (dori reported <key> --text SUBJECT --owner ... --next ...)");
});

test("take prints owner messages first, before lane groups and ## other, without changing the receipt order", () => {
  const dir = state();
  log(dir, metaLine("a", "LANE_REPORT alpha question one?", { lane: "alpha", cwd: "/repo/a" })
    + line("n", "WAIT_DONE no meta")
    + line("toodo:chat:2", "INBOUND toodo 1 hello")
    + line("toodo:chat:3", "INBOUND toodo 1 hello there"));
  const result = take(dir, { maxBytes: 16_384, now: NOW });
  expect(takeOutput(result)).toEqual([
    "## owner",
    "toodo:chat:2\tINBOUND toodo 1 hello",
    "toodo:chat:3\tINBOUND toodo 1 hello there",
    "## lane alpha  cwd /repo/a",
    "a\tLANE_REPORT alpha question one?",
    "## other",
    "n\tWAIT_DONE no meta",
    `INBOX_END ${result.token}`,
  ]);
  expect(result.events.map((e) => e.id)).toEqual(["a", "n", "toodo:chat:2", "toodo:chat:3"]);
});

test("sticky notes follow the owner chat under ## memo, and the checklist counts only the chat", () => {
  const dir = state();
  log(dir, metaLine("a", "LANE_DONE_CLAIMED alpha ok", { lane: "alpha" })
    + line("toodo-sticky:3", "STICKY_NOTE #3 workspace=none owner fix the login page")
    + line("toodo-chat:2", "INBOUND toodo:channel/1 2 owner hello"));
  const result = take(dir, { maxBytes: 16_384, now: NOW });
  expect(takeOutput(result, (l) => l.startsWith("STICKY_NOTE "))).toEqual([
    "## owner",
    "toodo-chat:2\tINBOUND toodo:channel/1 2 owner hello",
    "## memo",
    "toodo-sticky:3\t[resolve] STICKY_NOTE #3 workspace=none owner fix the login page",
    "## lane alpha",
    "a\tLANE_DONE_CLAIMED alpha ok",
    `INBOX_END ${result.token}`,
  ]);
  expect(checklistLine(result.events.map((e) => `${e.id}\t${e.line}`))).toBe(
    "checklist:a\tCHECKLIST this batch owes: reply to 1 owner message(s); report lane alpha (dori reported <key> --text SUBJECT --owner ... --next ...)",
  );
});

test("without any meta, owner lines still lead the ungrouped output", () => {
  const dir = state();
  log(dir, line("n", "WAIT_DONE x") + line("toodo:chat:2", "INBOUND toodo 1 hi"));
  expect(takeOutput(take(dir, { maxBytes: 16_384, now: NOW, peek: true }))).toEqual(["toodo:chat:2\tINBOUND toodo 1 hi", "n\tWAIT_DONE x"]);
});
