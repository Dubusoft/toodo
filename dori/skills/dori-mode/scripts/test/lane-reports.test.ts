import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { loadConfig } from "../src/config.ts";
import { DEFAULT_EVENT_POLICY, eventClass } from "../src/event-policy.ts";
import { routeReports } from "../src/lane-reports.ts";
import { recordResolved } from "../src/decision-obligations.ts";
import { Supervisor } from "../src/supervise.ts";
import { setPublicStatus } from "../src/lane-toodo.ts";
import { type LaneReportStore, putReportRows, readReportRows, SqliteLaneReports } from "../src/lane-report-store.ts";
import { laneBriefPath, launchLane } from "../src/launch.ts";
import { footer } from "../src/launch-footer.ts";
import { claimDone, type FlowDeps, watchTick } from "../src/done-flow.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { addKnownSecrets, replaceKnownSecrets } from "../src/redact.ts";
import { SQLITE_FILE, SqliteStore } from "../src/store.ts";
import { depsFor, fakeClock, fakeLaneTaskWriter, fakePull, newWorld, withState, storePath, taskInput } from "./fakes.ts";
import { fakeLaneSocket } from "./fake-lane-socket.ts";
import { BUILT_IN } from "../src/tunables.ts";
import { laneOwnerWait, type OwnerDecision, readDecisions, updateDecisions } from "../src/decision-store.ts";
import { type DecisionContext, openedLine, openLaneDecision, type OpenResult } from "../src/owner-decisions.ts";
import { routeFormSubmission } from "../src/decision-inbound.ts";
import { decisionDeliveryTick } from "../src/decision-delivery.ts";
import {
  LANE_QUESTION_TOOL_DOC, parseDecisionText, serializeDecisionText, serializeQuestionsText, serializeRequestText, toolQuestionItems,
} from "../src/runner/decision-text.ts";
import { ackLaneMessage, openLaneMessages, queueLaneMessage, SqliteLaneMessages } from "../src/lane-messages.ts";
import { OwnerQuestions, questionServer } from "../src/owner-questions.ts";

// The CLI cases spawn `bun src/cli.ts`; a loaded full run on a small host needs more than bun's default 5 s per test.
setDefaultTimeout(30_000);

const T0 = Date.parse("2026-01-01T12:00:00Z");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); });

const stateDir = (): string => {
  const state = withState();
  cleanups.push(state.done);
  return state.dir;
};

/** The store rows live in. */
const STORES: readonly (readonly [string, (dir: string) => LaneReportStore])[] = [
  ["sqlite", (dir) => {
    new SqliteStore(join(dir, SQLITE_FILE), { create: true }).close();
    return new SqliteLaneReports(join(dir, SQLITE_FILE));
  }],
];

const lane = (dir: string, patch: Partial<Lane> = {}): Lane => ({
  key: "local-lane", title: "t", thread: "discord:1/2", pane: "w:p7", brief: join(dir, "brief.md"), done: "closed acme/app#3",
  openedAt: new Date(T0).toISOString(), ...patch,
});

test.each(STORES)("%s store: seq counts up per lane, ids carry (lane, generation, seq), and a consumed row leaves pending", (_name, open) => {
  const store = open(stateDir());
  cleanups.push(() => { store.close(); });
  const a1 = store.append({ lane: "lane-a", generation: 0, kind: "progress", text: "step 1", at: T0 });
  const b1 = store.append({ lane: "lane-b", generation: 0, kind: "question", text: "which base?", evidence: "PR #4", at: T0 + 1 });
  const a2 = store.append({ lane: "lane-a", generation: 0, kind: "blocked", text: "CI down", at: T0 + 2 });
  expect([a1.seq, b1.seq, a2.seq]).toEqual([1, 1, 2]);
  expect([a1.id, b1.id, a2.id]).toEqual(["lane-a:0:1", "lane-b:0:1", "lane-a:0:2"]);
  expect(store.pending().map((r) => r.id)).toEqual(["lane-a:0:1", "lane-b:0:1", "lane-a:0:2"]);
  store.consume("lane-a:0:1", T0 + 3, "thread");
  // A second consume of the same row keeps the first route.
  store.consume("lane-a:0:1", T0 + 4, "journal");
  expect(store.pending().map((r) => r.id)).toEqual(["lane-b:0:1", "lane-a:0:2"]);
  expect(store.list({ lane: "lane-a" })).toEqual([
    { id: "lane-a:0:1", lane: "lane-a", generation: 0, seq: 1, kind: "progress", text: "step 1", at: T0, consumedAt: T0 + 3, route: "thread" },
    { id: "lane-a:0:2", lane: "lane-a", generation: 0, seq: 2, kind: "blocked", text: "CI down", at: T0 + 2 },
  ]);
  expect(store.list({ lane: "lane-b" })[0]?.evidence).toBe("PR #4");
});

test.each(STORES)("%s store preserves receipts across reopen and SQLite export/import without storing file bytes", (_name, open) => {
  const dir = stateDir(), store = open(dir);
  const fileReceipt = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: true }, revision: 3, sha256: "a".repeat(64) };
  const row = store.append({ lane: "lane-a", generation: 0, kind: "done", text: "done", at: T0, fileReceipt });
  store.close();
  const reopened = new SqliteLaneReports(join(dir, SQLITE_FILE));
  cleanups.push(() => reopened.close());
  expect(reopened.pending()[0]).toEqual(row);
  expect(Object.keys(row.fileReceipt!)).toEqual(["run", "revision", "sha256"]);
  const exported = new SqliteStore(join(stateDir(), SQLITE_FILE), { create: true }), db = exported.database;
  try {
    putReportRows(db, reopened.list());
    expect(readReportRows(db)).toEqual([row]);
    expect((db.query("SELECT file_receipt FROM lane_reports").get() as { file_receipt: string }).file_receipt).toBe(JSON.stringify(fileReceipt));
  } finally { exported.close(); }
});

test("pre-feature SQLite report layouts gain a nullable receipt column and preserve legacy rows", () => {
  const path = join(stateDir(), "old.sqlite"), db = new Database(path);
  db.exec("CREATE TABLE lane_reports (id TEXT PRIMARY KEY, lane TEXT, generation INTEGER, seq INTEGER, kind TEXT, text TEXT, evidence TEXT, at INTEGER, consumed_at INTEGER, route TEXT)");
  db.run("INSERT INTO lane_reports VALUES ('old', 'lane-a', 0, 1, 'done', 'old text', NULL, 1, NULL, NULL)");
  db.close();
  const store = new SqliteLaneReports(path);
  try { expect(store.pending()[0]?.fileReceipt).toBeUndefined(); } finally { store.close(); }
  const read = new Database(path);
  try {
    expect((read.query("PRAGMA table_info(lane_reports)").all() as { name: string; notnull: number }[]).find((c) => c.name === "file_receipt")?.notnull).toBe(0);
    expect(readReportRows(read)[0]?.text).toBe("old text");
  } finally { read.close(); }
});

test("managed done rows without receipts are refused once with the leaf line, never retried or queried", async () => {
  const dir = stateDir(), world = newWorld(), deps = depsFor(world, fakeClock(T0), dir);
  const managed = lane(dir, { fileRun: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false } });
  await deps.registry.write(managed);
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  const row = store.append({ lane: managed.key, generation: 0, kind: "done", text: "missing", at: T0 });
  const journal: [string, string][] = [];
  const enqueue = (id: string, line: string) => { journal.push([id, line]); };
  expect(await routeReports(deps, store, enqueue)).toEqual([`LANE_REPORT_ROUTED ${row.id} done journal`]);
  expect(journal).toEqual([[`lane-report-refused:${row.id}`, "LANE_REPORT_FILES_MISSING local-lane: this managed lane's done report has no file snapshot; claim done again through its runner"]]);
  expect(store.pending()).toEqual([]);
  expect(await routeReports(deps, store, enqueue)).toEqual([]);
  expect(world.ops.filter((op) => op.op === "files")).toEqual([]);
  expect((await deps.registry.read(managed.key))?.claim).toBeUndefined();
});

test("a done row for an older lane run is routed late under lane-report-late and consumed", async () => {
  const dir = stateDir(), world = newWorld(), deps = depsFor(world, fakeClock(T0), dir);
  const managed = lane(dir, { lastRecoveryAt: T0, fileRun: { id: "00000000-0000-4000-8000-000000000002", requiredReport: false } });
  await deps.registry.write(managed);
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  const fileReceipt = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, revision: 1, sha256: "a".repeat(64) };
  const row = store.append({ lane: managed.key, generation: T0 - 1, kind: "done", text: "old run", at: T0, fileReceipt });
  const journal: [string, string][] = [];
  const enqueue = (id: string, line: string) => { journal.push([id, line]); };
  expect(await routeReports(deps, store, enqueue)).toEqual([`LANE_REPORT_ROUTED ${row.id} done late`]);
  expect(journal.map(([id]) => id)).toEqual([`lane-report-late:${row.id}`]);
  expect(journal[0]?.[1]).toContain("(from a replaced session)");
  expect(store.pending()).toEqual([]);
  expect((await deps.registry.read(managed.key))?.claim).toBeUndefined();
});

test.each(STORES)("%s report retention removes old consumed rows while keeping pending, recent, and latest rows and sequence continuity", (_name, open) => {
  const store = open(stateDir());
  cleanups.push(() => { store.close(); });
  const cutoff = T0 - 30 * 24 * 60 * 60_000;
  const append = (lane: string) => store.append({ lane, generation: 0, kind: "progress", text: "progress", at: cutoff - 2 });
  const old = append("lane-a");
  const pending = append("lane-a");
  const recent = append("lane-a");
  const latest = append("lane-a");
  const single = append("lane-b");
  store.consume(old.id, cutoff - 1, "journal");
  store.consume(recent.id, cutoff, "journal");
  store.consume(latest.id, cutoff - 1, "journal");
  store.consume(single.id, cutoff - 1, "journal");
  store.prune(T0);
  expect(store.list().map((row) => row.id).sort()).toEqual([pending.id, recent.id, latest.id, single.id].sort());
  expect(store.pending().map((row) => row.id)).toEqual([pending.id]);
  expect(append("lane-a").seq).toBe(5);
  expect(append("lane-b").seq).toBe(2);
});

test.each(STORES)("%s store: rows written by another connection (a lane's CLI) are read by the supervisor's", (_name, open) => {
  const dir = stateDir();
  const supervisor = open(dir);
  const cli = open(dir);
  cleanups.push(() => { supervisor.close(); cli.close(); });
  cli.append({ lane: "lane-a", generation: 0, kind: "question", text: "q1", at: T0 });
  cli.append({ lane: "lane-a", generation: 0, kind: "question", text: "q2", at: T0 });
  expect(supervisor.pending().map((r) => r.seq)).toEqual([1, 2]);
});

test("routing: progress is a digest event and never a thread post, done is the lane's claim, a closed lane's row is a late journal event; each row once", async () => {
  const dir = stateDir();
  const world = newWorld();
  const posts: (readonly string[])[] = [];
  const base = depsFor(world, fakeClock(T0), dir, { hooks: { threadReply: ["notify", "{thread}", "{text}"] } });
  const deps = { ...base, run: async (argv: readonly string[]) => { if (argv[0] === "notify") posts.push(argv); return base.run(argv); } };
  await deps.registry.write(lane(dir));
  await deps.registry.write(lane(dir, { key: "gone-lane", closedAt: new Date(T0).toISOString() }));
  const store = new SqliteLaneReports(storePath(dir));
  store.append({ lane: "local-lane", generation: 0, kind: "progress", text: "tests green in /home/test/repo", at: T0 });
  store.append({ lane: "gone-lane", generation: 0, kind: "question", text: "still there?", at: T0 });
  store.append({ lane: "local-lane", generation: 0, kind: "done", text: "merged", evidence: "merged acme/app#3 abc123", at: T0 + 1 });
  const journal: [string, string][] = [];
  const enqueue = (id: string, line: string) => { journal.push([id, line]); };
  expect(await routeReports(deps, store, enqueue, "/home/test")).toEqual([
    "LANE_REPORT_ROUTED gone-lane:0:1 question late",
    "LANE_REPORT_ROUTED local-lane:0:1 progress journal",
    "LANE_REPORT_ROUTED local-lane:0:2 done claim",
  ]);
  // A lane's log never reaches the owner's thread: the configured thread hook is not run.
  expect(posts).toEqual([]);
  expect(journal).toEqual([
    ["lane-report-late:gone-lane:0:1", "LANE_REPORT_LATE gone-lane question still there?"],
    ["lane-report:local-lane:0:1", "LANE_REPORT local-lane progress tests green in /home/test/repo"],
  ]);
  expect(eventClass(journal[1]?.[1] ?? "", DEFAULT_EVENT_POLICY)).toBe("lead-digest");
  expect(store.list({ lane: "gone-lane" })[0]?.route).toBe("late");
  const claimed = await deps.registry.read("local-lane");
  expect(claimed && statusOf(claimed)).toBe("done-claimed");
  expect(claimed?.claim?.evidence).toBe("merged acme/app#3 abc123");
  expect(await routeReports(deps, store, enqueue, "/home/test")).toEqual([]);
  expect(posts).toEqual([]);
  expect(journal).toHaveLength(2);
});

test("routing: a milestone written after the lane's done claim withdraws it, even in the claim's pass; one written before does not", async () => {
  const dir = stateDir();
  const world = newWorld();
  const deps = depsFor(world, fakeClock(T0), dir);
  await deps.registry.write(lane(dir));
  const store = new SqliteLaneReports(storePath(dir));
  cleanups.push(() => store.close());
  const journal: [string, string][] = [];
  const enqueue = (id: string, line: string) => { journal.push([id, line]); };
  store.append({ lane: "local-lane", generation: 0, kind: "done", text: "done", evidence: "pr acme/app#3", at: T0 });
  const rework = store.append({ lane: "local-lane", generation: 0, kind: "milestone", text: "scope changed: the done above is void, reworking", at: T0 + 1 });
  await routeReports(deps, store, enqueue);
  const withdrawn = await deps.registry.read("local-lane");
  // Not done-claimed: the watcher never settles or closes the lane on the withdrawn claim.
  expect(withdrawn && statusOf(withdrawn)).toBe("not-done");
  const line = journal.find(([id]) => id === `claim-withdrawn:${rework.id}`)?.[1] ?? "";
  expect(line).toStartWith("LANE_NOT_DONE local-lane the lane withdrew its done claim");
  expect(eventClass(line, DEFAULT_EVENT_POLICY)).toBe("lead-urgent");
  // The lane withdrew the claim itself: it is not steered with [system] not done.
  expect(world.ops.filter((e) => e.op === "send").map((e) => (e.args as { text: string }).text).some((t) => t.startsWith("[system] not done"))).toBe(false);

  // Rows routed before the next claim (here in the same pass, ahead of it) leave that claim standing.
  store.append({ lane: "local-lane", generation: 0, kind: "progress", text: "rework pushed", at: T0 + 2 });
  store.append({ lane: "local-lane", generation: 0, kind: "done", text: "done again", evidence: "pr acme/app#3 again", at: T0 + 3 });
  await routeReports(deps, store, enqueue);
  const claimed = await deps.registry.read("local-lane");
  expect(claimed && statusOf(claimed)).toBe("done-claimed");
  expect(claimed?.claim?.evidence).toBe("pr acme/app#3 again");
});

/** A claiming lane on a task, with a pane and an open PR; `run` is one supervisor life over the same state dir. */
const restartable = async () => {
  const dir = stateDir();
  const clock = fakeClock(T0);
  const run = () => {
    const world = newWorld();
    world.prList = [fakePull({ number: 3, state: "OPEN", headRefOid: "a".repeat(40) })];
    const toodo = fakeLaneTaskWriter();
    const deps = { ...depsFor(world, clock, dir), laneTaskWriter: toodo.writer };
    const store = new SqliteLaneReports(storePath(dir));
    cleanups.push(() => store.close());
    const events: string[] = [];
    const route = () => routeReports(deps, store, (id) => { events.push(id); });
    const notices = () => {
      const messages = openLaneMessages(deps.config);
      try { return messages.list().map((m) => m.id); } finally { messages.close(); }
    };
    const notified = () => world.ops.filter((o) => o.op === "notify").length;
    return { deps, store, toodo, events, route, notices, notified };
  };
  const first = run();
  await first.deps.registry.write(lane(dir, { task: 42, done: "merged acme/app#3" }));
  first.store.append({ lane: "local-lane", generation: 0, kind: "done", text: "done", evidence: "sha", at: T0 });
  return { clock, run, first };
};

/** A call that never answers: the supervisor is killed inside it, so nothing after it runs. */
const killedIn = () => {
  let entered = () => {};
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  return { reached, call: (): Promise<never> => { entered(); return new Promise<never>(() => {}); } };
};

const REVIEW = ["review", 42, ["pr:https://github.com/acme/app/pull/3", "lane:local-lane"]];

test.each(["no crash", "killed before its side effects"])("done claim, %s: task in review, runner and lane told once", async (crash) => {
  const t = await restartable();
  let life = t.first;
  if (crash === "no crash") await life.route();
  else {
    const kill = killedIn();
    void routeReports({ ...life.deps, laneTaskWriter: { ...life.toodo.writer, review: kill.call } }, life.store, () => {});
    await kill.reached;
    expect(life.notices()).toEqual([]);
    life = t.run();
    await life.route();
  }
  expect(life.toodo.calls).toEqual([REVIEW]);
  expect(life.notified()).toBe(1);
  expect(life.notices()).toEqual([`claim-local-lane-${T0}`]);
  // The claim itself is announced by the watcher: routing adds no event for the lead.
  expect(life.events).toEqual([]);
  t.clock.at += 60_000;
  expect(await claimDone(life.deps, lane("unused", { task: 42 }), "sha")).toStartWith("LANE_DONE_ALREADY_CLAIMED local-lane ");
  expect(life.notices()).toEqual([`claim-local-lane-${T0}`]);
});

test.each(["no crash", "killed before its side effects"])("claim withdrawal, %s: one LANE_NOT_DONE and the task back", async (crash) => {
  const t = await restartable();
  let life = t.first;
  await life.route();
  t.clock.at = T0 + 60_000;
  const rework = life.store.append({ lane: "local-lane", generation: 0, kind: "progress", text: "back at work", at: t.clock.at });
  if (crash === "no crash") {
    life = t.run();
    await life.route();
  } else {
    const kill = killedIn();
    void routeReports({ ...life.deps, laneTaskWriter: { ...life.toodo.writer, backToInProgress: kill.call } }, life.store, () => {});
    await kill.reached;
    life = t.run();
    await life.route();
  }
  expect(life.events).toEqual([`claim-withdrawn:${rework.id}`, `lane-report:${rework.id}`]);
  expect(life.toodo.calls.map((c) => c[0])).toEqual(["backToInProgress"]);
  expect(life.notified()).toBe(1);

  // Later reports of the lane, the same words included, are not that withdrawal again.
  t.clock.at += 60_000;
  const later = ["back at work", "tests green"].map((text) =>
    life.store.append({ lane: "local-lane", generation: 0, kind: "progress", text, at: t.clock.at }));
  await life.route();
  expect(life.events.slice(2)).toEqual(later.map((r) => `lane-report:${r.id}`));
  expect(life.toodo.calls).toHaveLength(1);
  expect(life.notified()).toBe(1);
});

test("routing: a done report refused for a blocking owner decision records no claim, no claim event and no done status; the lane hears why", async () => {
  const dir = stateDir();
  const world = newWorld();
  const deps = depsFor(world, fakeClock(T0), dir);
  await deps.registry.write(lane(dir));
  const store = new SqliteLaneReports(storePath(dir));
  const decision = { id: "d1", state: "open", lane: "local-lane", source: "lane", channel: "discord:1/2", openedAt: T0, question: "Which base?", options: ["main", "dev"], recommend: 1, reason: "main is current", waiting: "the PR", blocking: true } as OwnerDecision;
  updateDecisions(dir, (f) => ({ file: { nextSeq: 2, decisions: [...f.decisions, decision] }, result: undefined }));
  const row = store.append({ lane: "local-lane", generation: 0, kind: "done", text: "merged", evidence: "merged acme/app#3 abc123", at: T0 + 1 });
  const journal: [string, string][] = [];
  expect(await routeReports(deps, store, (id: string, line: string) => { journal.push([id, line]); })).toEqual([`LANE_REPORT_ROUTED ${row.id} done claim`]);
  expect(journal).toEqual([]);
  expect(store.list({ lane: "local-lane" })[0]?.eventId).toBeUndefined();
  const after = await deps.registry.read("local-lane");
  expect(after?.claim).toBeUndefined();
  expect(world.ops.filter((e) => e.op === "send").map((e) => (e.args as { text: string }).text)[0]).toStartWith("[system] done claim not recorded: LANE_DONE_NOT_CLAIMED local-lane: blocking owner decision d1 still waits on the owner");
});

test("routing: an unregistered lane's row is a late event too, and one throwing row stays pending while the rest are routed", async () => {
  const dir = stateDir();
  const deps = depsFor(newWorld(), fakeClock(T0), dir);
  await deps.registry.write(lane(dir));
  let broken = true;
  const realRead = deps.registry.read.bind(deps.registry);
  deps.registry.read = async (key: string) => {
    if (key === "poison-lane" && broken) throw new Error("registry unreadable");
    return realRead(key);
  };
  const flaky = deps;
  const store = new SqliteLaneReports(storePath(dir));
  store.append({ lane: "poison-lane", generation: 0, kind: "question", text: "first", at: T0 });
  store.append({ lane: "nobody", generation: 0, kind: "blocked", text: "never registered", at: T0 + 1 });
  store.append({ lane: "local-lane", generation: 0, kind: "question", text: "after the poison", at: T0 + 2 });
  const journal: [string, string][] = [];
  const enqueue = (id: string, line: string) => { journal.push([id, line]); };
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try {
    expect(await routeReports(flaky, store, enqueue)).toEqual([
      "LANE_REPORT_ROUTED nobody:0:1 blocked late", "LANE_REPORT_ROUTED local-lane:0:1 question journal",
    ]);
  } finally { console.error = realError; }
  expect(errors).toEqual(["LANE_REPORT_ERROR poison-lane:0:1 registry unreadable"]);
  expect(journal.map(([id]) => id)).toEqual(["lane-report-late:nobody:0:1", "lane-report:local-lane:0:1"]);
  expect(store.pending().map((r) => r.id)).toEqual(["poison-lane:0:1"]);
  // Once the fault clears the row is routed (late: that lane is not registered).
  broken = false;
  expect(await routeReports(flaky, store, enqueue)).toEqual(["LANE_REPORT_ROUTED poison-lane:0:1 question late"]);
  expect(store.pending()).toEqual([]);
});

test("routing: progress reaches the lead as a digest LANE_REPORT, and a configured (even failing) thread hook is never run", async () => {
  const dir = stateDir();
  const base = depsFor(newWorld(), fakeClock(T0), dir, { hooks: { threadReply: ["false-hook", "{text}"] } });
  const ran: (readonly string[])[] = [];
  const deps = { ...base, run: async (argv: readonly string[]) => { if (argv[0] === "false-hook") ran.push(argv); return base.run(argv); } };
  await deps.registry.write(lane(dir));
  const store = new SqliteLaneReports(storePath(dir));
  store.append({ lane: "local-lane", generation: 0, kind: "progress", text: "half way", at: T0 });
  const journal: [string, string][] = [];
  await routeReports(deps, store, (id, line) => { journal.push([id, line]); });
  expect(journal).toEqual([["lane-report:local-lane:0:1", "LANE_REPORT local-lane progress half way"]]);
  expect(ran).toEqual([]);
  expect(store.list()[0]?.route).toBe("journal");
});

test("milestone and progress reports are digest, question and blocked stay urgent; a config-file eventPolicy is ignored", async () => {
  const dir = stateDir();
  const file = join(dir, "config.json");
  await Bun.write(file, JSON.stringify({ eventPolicy: { kinds: { "LANE_REPORT * progress": "engine-only" } } }));
  expect("eventPolicy" in await loadConfig(file, "/home/test")).toBe(false);
  const policy = BUILT_IN.eventPolicy;
  expect(eventClass("LANE_REPORT demo milestone tests green", policy)).toBe("lead-digest");
  expect(eventClass("LANE_REPORT demo progress half way", policy)).toBe("lead-digest");
  expect(eventClass("LANE_REPORT demo question which base?", policy)).toBe("lead-urgent");
  expect(eventClass("LANE_REPORT demo blocked CI down", policy)).toBe("lead-urgent");
  expect(eventClass("GH_PR acme/app#7 checks_failing sha=x u", policy)).toBe("lead-digest");
});

const cli = async (dir: string, args: string[], env: Record<string, string> = {}, config: Record<string, unknown> = {}) => {
  await Bun.write(join(dir, "config.json"), JSON.stringify(config));
  const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "report", ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: process.env.TMPDIR ?? dir, DORI_CONFIG: join(dir, "config.json"), DORI_STATE_DIR: dir, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};

test("dori report: a lane sends a report for its own key only, through its runner, and writes no row itself", async () => {
  const dir = stateDir();
  const sock = fakeLaneSocket(dir);
  cleanups.push(sock.close);
  const inLane = { DORI_LANE_KEY: "local-lane", DORI_LANE_TOKEN: "tok" };

  const ok = await cli(dir, ["local-lane", "blocked", "--text", "which base\nbranch?", "--evidence", "PR #4"], inLane);
  expect(ok).toMatchObject({ code: 0, out: "LANE_REPORTED local-lane blocked (through the runner)\n" });
  expect(sock.requests).toEqual([{
    kind: "blocked", text: "which base\nbranch?", evidence: "PR #4", key: "local-lane", token: "tok", requestId: expect.any(String),
  }]);

  const denied = await cli(dir, ["other-lane", "blocked", "--text", "x"], inLane);
  expect(denied.code).toBe(1);
  expect(denied.err).toContain("LANE_PERMISSION_DENIED lane local-lane may report only for itself, not other-lane");

  const badKind = await cli(dir, ["local-lane", "finished", "--text", "x"], inLane);
  expect(badKind.code).toBe(2);
  expect(badKind.err).toContain("usage: dori report <key> <progress|blocked|milestone|done>");

  expect(sock.requests).toHaveLength(1);
  expect(new SqliteLaneReports(storePath(dir)).list()).toHaveLength(0);
});

/** Launches a local lane through the fake runner. */
const launchLocal = async (dir: string, key = "cli-lane") => {
  const world = newWorld();
  const deps = depsFor(world, fakeClock(T0), dir, { leadPane: "w:lead" });
  const { lane: launched } = await launchLane(deps, taskInput({ key, title: "t", briefText: "do the thing\n", done: "merged acme/app#1", thread: `discord:1/${key}`, cwd: join(dir, "nogit") }));
  return { lane: launched, brief: await Bun.file(laneBriefPath(dir, key)).text() };
};

test("footer: every lane is told to use dori report and never a pane; a remote lane uses its runner's dori", async () => {
  const dir = stateDir();
  const on = await launchLocal(dir);
  expect(on.lane.reportVia).toBe("cli");
  expect(on.brief).toContain('dori report cli-lane <milestone|progress|request|blocked> --text "<what, with links>"');
  expect(on.brief).toContain('When done: dori report cli-lane done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version>"');
  expect(on.brief).not.toContain("w:lead");
  expect(on.brief).not.toContain("[REPORT] cli-lane |");
  // git and gh run with the machine's own sign-in; stored secrets come only through the lane's own dori.
  expect(on.brief).toContain("use plain git and gh, which run with this machine's own sign-in");
  expect(on.brief).toContain("`dori secret names`");
  expect(on.brief).toContain("`dori secret run <op>`");
  // A lane registered by an older dori (no reportVia) is told the same: no footer types into the lead's pane (D4).
  const old = footer({ ...on.lane, key: "old-lane", reportVia: undefined });
  expect(old).toContain('dori report old-lane <milestone|progress|request|blocked> --text "<what, with links>"');
  expect(old).not.toContain("[REPORT] old-lane |");
  // A remote lane reports through its runner's own dori.
  const remote = footer({ ...on.lane, machine: "m1", reportVia: undefined });
  expect(remote).toContain('~/.toodo/runner/bin/dori report cli-lane done --text "<one line>"');
  expect(remote).not.toContain("[REPORT] cli-lane |");
  expect(remote).toContain("`~/.toodo/runner/bin/dori secret run <op>`");
});

test("a dori-report lane's row is routed and counts as hearing from it, and an old-footer remote lane's [REPORT] line is never read", async () => {
  const dir = stateDir();
  const world = newWorld();
  const base = depsFor(world, fakeClock(T0), dir);
  const deps = base;
  await deps.registry.write(lane(dir, { key: "cli-lane", reportVia: "cli" }));
  await deps.registry.write(lane(dir, { key: "old-lane", pane: "w:p8" }));
  await deps.registry.write(lane(dir, { key: "remote-lane", pane: "w:p5", machine: "m1" }));

  // The lane's `dori report` arrives through its runner, and the hub appends it to the store (lanes-hub.ts).
  expect(new SqliteLaneReports(storePath(dir)).append({ lane: "cli-lane", generation: 0, kind: "question", text: "which base?", at: T0 }).id).toBe("cli-lane:0:1");

  // The supervisor routes the row, and the question wakes the lead.
  const journal: [string, string][] = [];
  expect(await routeReports(deps, new SqliteLaneReports(storePath(dir)), (id, line) => { journal.push([id, line]); })).toEqual(["LANE_REPORT_ROUTED cli-lane:0:1 question journal"]);
  expect(journal).toEqual([["lane-report:cli-lane:0:1", "LANE_REPORT cli-lane question which base?"]]);
  expect(eventClass("LANE_REPORT cli-lane question which base?", deps.tunables.eventPolicy)).toBe("lead-urgent");
  // Being routed is being heard: freshness counts from it.
  expect((await deps.registry.read("cli-lane"))?.lastReplyAt).toBe(T0);

  // A pane is never parsed for a report: a remote lane's question printed on its own screen reaches no one.
  world.screen = "[REPORT] remote-lane | question | need the deploy key\n❯ ";
  const pushed: string[] = [];
  await watchTick(deps, async (line) => { pushed.push(line); });
  expect(pushed.filter((line) => line.startsWith("LANE_REPORT"))).toEqual([]);
});

test("routing: journal and late events carry the lane's meta (lane, thread, cwd), an unregistered lane only its key", async () => {
  const dir = stateDir();
  const deps = depsFor(newWorld(), fakeClock(T0), dir);
  await deps.registry.write(lane(dir, { cwd: "/repo/work" }));
  await deps.registry.write(lane(dir, { key: "gone-lane", closedAt: new Date(T0).toISOString() }));
  const store = new SqliteLaneReports(storePath(dir));
  store.append({ lane: "local-lane", generation: 0, kind: "question", text: "which base?", at: T0 });
  store.append({ lane: "gone-lane", generation: 0, kind: "question", text: "still there?", at: T0 });
  store.append({ lane: "nowhere", generation: 0, kind: "question", text: "anyone?", at: T0 });
  const metas: [string, unknown][] = [];
  await routeReports(deps, store, (id, _line, meta) => { metas.push([id, meta]); });
  expect(metas).toEqual([
    ["lane-report-late:gone-lane:0:1", { lane: "gone-lane", thread: "discord:1/2" }],
    ["lane-report:local-lane:0:1", { lane: "local-lane", thread: "discord:1/2", cwd: "/repo/work" }],
    ["lane-report-late:nowhere:0:1", { lane: "nowhere" }],
  ]);
});

/** `keys`: effect keys already posted on a shared Toodo server, refused with other content as toodo-server does. */
const questionWorld = async (keys = new Map<string, string>()) => {
  const dir = stateDir();
  const clock = fakeClock(T0);
  const deps = depsFor(newWorld(), clock, dir);
  const target = lane(dir, { task: 1 });
  await deps.registry.write(target);
  let store = new SqliteLaneReports(storePath(dir));
  cleanups.push(() => store.close());
  const posts: string[] = [];
  const ctx: DecisionContext = {
    config: deps.config, now: clock.now, home: "/home/test",
    toodo: () => ({
      taskThread: async () => ({ kind: "thread", id: 1 }), ensureOpen: async () => {}, awaiting: async () => {},
      reply: async (place, body, _handles, _files, _actions, _changeable, form, effectKey) => {
        const content = JSON.stringify([place, body, form]);
        if (effectKey !== undefined && (keys.get(effectKey) ?? content) !== content) throw new Error(`effect_key ${effectKey} already posted with other content`);
        if (effectKey !== undefined) keys.set(effectKey, content);
        posts.push(body);
        return { id: posts.length, place, author: "agent", body, attachments: [] };
      },
    }),
  };
  const events: string[] = [];
  const pass = (enqueue: (id: string, line: string) => void = (id) => { events.push(id); }) =>
    routeReports(deps, store, enqueue, ctx.home, (l, report) => openLaneDecision(ctx, l, report));
  const ask = (i: number) => store.append({ lane: target.key, generation: 0, kind: "question", at: clock.now(),
    text: serializeDecisionText({ question: `Question ${i}?`, options: ["Keep", "Replace"], recommend: 2,
      reason: `Reason ${i}`, waiting: "Implementation", blocking: true, doc: LANE_QUESTION_TOOL_DOC }) });
  /** One lane question tool call with these questions, as the runner reports it (one QUESTIONS v1 row). */
  const askCall = (...questions: number[]) => {
    const items = toolQuestionItems(questions.map((i) => ({ question: `Question ${i}?`, options: ["Keep", "Replace"], truncated: false })));
    if (!items) throw new Error("expected a form");
    return store.append({ lane: target.key, generation: 0, kind: "question", at: clock.now(),
      text: serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items }) });
  };
  return { dir, clock, target, ctx, posts, events, pass, ask, askCall, store: { append: (row: Parameters<typeof store.append>[0]) => store.append(row) },
    decisions: () => readDecisions(dir).decisions,
    rows: () => store.list(), restart: () => { store.close(); store = new SqliteLaneReports(storePath(dir)); } };
};

test("each question report opens its own decision on the pass that routes it, never merged with another", async () => {
  const w = await questionWorld();
  w.ask(1);
  w.clock.at += 5000;
  w.ask(2);
  w.ask(3);
  expect(await w.pass()).toHaveLength(3);
  expect(w.posts).toHaveLength(3);
  expect(w.events).toEqual(["owner-decision-opened:d1", "owner-decision-opened:d2", "owner-decision-opened:d3"]);
  expect(w.rows().map((r) => [r.route, r.eventId])).toEqual(w.events.map((e) => ["decision", e]));
  // A lane question tool's question marks no option as recommended.
  expect(w.decisions().map((d) => d.form?.items)).toEqual([1, 2, 3].map((i) => [{
    id: "D1", question: `Question ${i}?`, options: ["Keep", "Replace"], recommend: null, allowText: true,
    details: [expect.objectContaining({ text: `Reason ${i}` }), expect.objectContaining({ text: "Implementation" }),
      { label: "출처", text: LANE_QUESTION_TOOL_DOC }],
  }]));
});

test("a question tool call with several questions opens one decision with an item per question, as asked", async () => {
  const w = await questionWorld();
  const row = w.askCall(1, 2, 3);
  expect(await w.pass()).toEqual([`LANE_REPORT_ROUTED ${row.id} question decision`]);
  expect(w.posts).toHaveLength(1);
  expect(w.posts[0]).not.toContain("undefined");
  expect(w.events).toEqual(["owner-decision-opened:d1"]);
  expect(w.decisions()).toHaveLength(1);
  expect(w.decisions()[0]).toMatchObject({
    question: "질문 3개에 답해 주세요", options: [], recommend: 0, doc: LANE_QUESTION_TOOL_DOC, blocking: true, sourceRef: row.id,
  });
  expect(w.decisions()[0]?.form?.path).toBeUndefined();
  expect(w.decisions()[0]?.form?.items).toEqual([1, 2, 3].map((i) => ({
    id: `Q${i}`, question: `Question ${i}?`, options: ["Keep", "Replace"], recommend: null, allowText: true,
    details: [expect.objectContaining({ label: "근거" }), expect.objectContaining({ label: "대기" }),
      { label: "출처", text: LANE_QUESTION_TOOL_DOC }],
  })));
});

test("restarting after posting a question tool call's form does not post it again", async () => {
  const w = await questionWorld();
  const row = w.askCall(1, 2);
  expect(await w.pass(() => { throw new Error("journal unavailable"); })).toEqual([]);
  expect(w.posts).toHaveLength(1);
  expect(w.rows().every((r) => r.consumedAt === undefined)).toBe(true);
  w.restart();
  expect(await w.pass()).toHaveLength(1);
  expect(await w.pass()).toEqual([]);
  expect(w.posts).toHaveLength(1);
  expect(w.decisions()).toHaveLength(1);
  expect(w.decisions()[0]?.sourceRef).toBe(row.id);
  expect(w.events).toEqual(["owner-decision-opened:d1"]);
});

test("a reinstalled Dori's first question tool form posts on a server that holds the earlier install's", async () => {
  const keys = new Map<string, string>();
  const earlier = await questionWorld(keys);
  earlier.askCall(1, 2);
  await earlier.pass();
  const later = await questionWorld(keys);
  later.clock.at += 24 * 60 * 60_000;
  later.askCall(3, 4);
  expect(await later.pass()).toHaveLength(1);
  expect([earlier.decisions()[0]?.id, later.decisions()[0]?.id]).toEqual(["d1", "d1"]);
  expect(later.posts).toHaveLength(1);
  expect(later.decisions()[0]?.form?.items.map((i) => i.question)).toEqual(["Question 3?", "Question 4?"]);
});

test("a question tool form's submission relays each answer in one message sent while the question shows, and closes on ack", async () => {
  const w = await questionWorld();
  w.askCall(1, 2);
  await w.pass();
  const wait = () => laneOwnerWait(w.decisions(), [w.target]).waiting.has(w.target.key);
  expect(wait()).toBe(true);
  const d = w.decisions()[0]!;
  const store = new SqliteLaneMessages(storePath(w.dir));
  cleanups.push(() => store.close());
  const lanes = async () => [w.target];
  const routing = { stateDir: w.dir, store: () => store, lanes, now: w.clock.now, emit: async () => {}, log: () => {} };
  const result = await routeFormSubmission(routing, d.toodo!.place, { id: "submission", content: "Submitted", attachments: [] }, {
    messageId: d.toodo!.message, answers: [{ item: "Q2", text: "A third way" }, { item: "Q1", choice: 2 }],
  });
  expect(result.side).toBe("direct");
  expect(store.list()).toHaveLength(1);
  const message = store.list()[0]!;
  expect(message.text).toMatch(/Question 1\?: .*Replace/);
  expect(message.text).toMatch(/Question 2\?: .*A third way/);
  expect(message.text).toContain(`dori report ack ${message.id}`);
  expect(message.text).not.toContain("--doc");
  expect(message.text).not.toContain("--answer");
  // The answer is what releases the waiting question, so it is not held back while that question shows.
  expect(message.refuseWhileAsking).toBeUndefined();
  expect(message.whileWorking).toBe(true);
  expect(wait()).toBe(false);
  ackLaneMessage(store, w.target.key, message.id, w.clock.now());
  await decisionDeliveryTick({ ...w.ctx, enqueue: () => {}, log: () => {} }, store, lanes);
  expect(w.decisions()[0]?.state).toBe("closed");
  expect(w.decisions()[0]?.revisions?.[0]?.delivery.state).toBe("acked");
});

test("routing: a question with choices opens an owner decision through the opener and is consumed with route decision", async () => {
  const dir = stateDir();
  const deps = depsFor(newWorld(), fakeClock(T0), dir);
  await deps.registry.write(lane(dir));
  const store = new SqliteLaneReports(storePath(dir));
  const choices = { question: "which base?", options: ["main", "develop"], recommend: 1, reason: "main is current", waiting: "the PR", blocking: true, doc: LANE_QUESTION_TOOL_DOC };
  const row = store.append({ lane: "local-lane", generation: 0, kind: "question", text: serializeDecisionText(choices), at: T0 });
  const asked: string[] = [];
  const decision: OwnerDecision = { ...choices, id: "d1", state: "open", lane: "local-lane", source: "lane", sourceRef: row.id, channel: "9", thread: "10", openedAt: T0 };
  const opener = async (_lane: Lane, report: { readonly id: string; readonly text: string }): Promise<OpenResult | undefined> => {
    asked.push(report.id);
    return parseDecisionText(report.text) ? { decision } : undefined;
  };
  const journal: [string, string][] = [];
  expect(await routeReports(deps, store, (id, line) => { journal.push([id, line]); }, "/home/test", opener)).toEqual([`LANE_REPORT_ROUTED ${row.id} question decision`]);
  expect(asked).toEqual([row.id]);
  expect(journal).toEqual([["owner-decision-opened:d1", openedLine(decision)]]);
  expect(journal[0]?.[1]).toStartWith("OWNER_DECISION_OPENED d1 lane-question local-lane blocking");
  expect(store.list()[0]).toMatchObject({ route: "decision", eventId: "owner-decision-opened:d1" });
});

test("routing: a DECISION question not from the lane's question tool opens no owner decision and wakes the lead with its next step", async () => {
  const w = await questionWorld();
  const journal: [string, string][] = [];
  const rows = [
    w.store.append({ lane: w.target.key, generation: 0, kind: "question", at: w.clock.now(), text: serializeDecisionText({
      question: "Which cache?", options: ["Redis", "Memory"], recommend: 1, reason: "Shared", waiting: "The PR", blocking: true, doc: "plan.md D2" }) }),
    w.store.append({ lane: w.target.key, generation: 0, kind: "question", at: w.clock.now(), text: serializeDecisionText({
      question: "Which base?", options: ["main", "dev"], recommend: 2, reason: "Current", waiting: "The PR", blocking: true }) }),
  ];
  expect(await w.pass((id, line) => { journal.push([id, line]); })).toEqual(rows.map((r) => `LANE_REPORT_ROUTED ${r.id} question journal`));
  expect(w.posts).toEqual([]);
  expect(w.decisions()).toEqual([]);
  expect(journal.map(([id]) => id)).toEqual(rows.map((r) => `lane-question-not-posted:${r.id}`));
  expect(journal[0]?.[1]).toStartWith(`LANE_QUESTION_NOT_POSTED ${w.target.key} Which cache?: not posted to the owner;`);
  expect(journal[1]?.[1]).toContain(`with dori runner upgrade, then tell the lane with dori lane send ${w.target.key} to ask again with ask_user_question`);
  expect(eventClass(journal[0]?.[1] ?? "", DEFAULT_EVENT_POLICY)).toBe("lead-urgent");
  expect(w.rows().map((r) => [r.route, r.eventId, r.consumedAt !== undefined])).toEqual(journal.map(([id]) => ["journal", id, true]));
});

test("routing: a tool DECISION v2 question and a QUESTIONS v1 call each still open exactly one decision", async () => {
  const w = await questionWorld();
  const one = w.ask(1);
  const call = w.askCall(2, 3);
  expect(await w.pass()).toEqual([`LANE_REPORT_ROUTED ${one.id} question decision`, `LANE_REPORT_ROUTED ${call.id} question decision`]);
  expect(w.decisions().map((d) => [d.sourceRef, d.doc])).toEqual([[one.id, LANE_QUESTION_TOOL_DOC], [call.id, LANE_QUESTION_TOOL_DOC]]);
  expect(w.posts).toHaveLength(2);
});

test("routing: a nonblocking input request opens no owner decision and reaches the lead as a digest event", async () => {
  const dir = stateDir();
  const deps = depsFor(newWorld(), fakeClock(T0), dir);
  await deps.registry.write(lane(dir));
  const store = new SqliteLaneReports(storePath(dir));
  const text = serializeRequestText({ need: "check the upload on a real phone", reason: "the simulator has no camera", waiting: "merging the PR", blocking: false });
  const row = store.append({ lane: "local-lane", generation: 0, kind: "question", text, at: T0 });
  const asked: string[] = [];
  const journal: [string, string][] = [];
  const opener = async (_lane: Lane, report: { readonly id: string }): Promise<OpenResult | undefined> => { asked.push(report.id); return undefined; };
  expect(await routeReports(deps, store, (id, line) => { journal.push([id, line]); }, "/home/test", opener)).toEqual([`LANE_REPORT_ROUTED ${row.id} question journal`]);
  expect(asked).toEqual([]);
  expect(journal).toHaveLength(1);
  expect(journal[0]?.[0]).toBe(`lane-request:${row.id}`);
  expect(journal[0]?.[1]).toStartWith("LANE_REQUEST_NONBLOCKING local-lane check the upload on a real phone");
  expect(eventClass(journal[0]?.[1] ?? "", DEFAULT_EVENT_POLICY)).toBe("lead-digest");
});

test("routing: an older runner's secret request opens no owner decision and reaches the lead as LANE_REQUEST_NOT_POSTED", async () => {
  const dir = stateDir();
  const deps = depsFor(newWorld(), fakeClock(T0), dir);
  await deps.registry.write(lane(dir));
  const store = new SqliteLaneReports(storePath(dir));
  for (const blocking of [true, false]) {
    const text = serializeRequestText({ need: "the publish code", reason: "publish later", waiting: "the build", blocking })
      .replace("SEND: thread", "SEND: secret NPM_TOKEN");
    store.append({ lane: "local-lane", generation: 0, kind: "question", text, at: T0 });
  }
  const asked: string[] = [];
  const journal: [string, string][] = [];
  const opener = async (_lane: Lane, report: { readonly id: string }): Promise<OpenResult | undefined> => { asked.push(report.id); return undefined; };
  await routeReports(deps, store, (id, line) => { journal.push([id, line]); }, "/home/test", opener);
  expect(asked).toEqual([]);
  expect(journal.map(([id]) => id)).toEqual(store.list().map((row) => `lane-request-not-posted:${row.id}`));
  for (const [, line] of journal) expect(line).toStartWith("LANE_REQUEST_NOT_POSTED local-lane secret NPM_TOKEN: not posted to the owner;");
});

test("routing: a free-text question the opener declines is journaled as a LANE_REPORT question as before", async () => {
  const dir = stateDir();
  const deps = depsFor(newWorld(), fakeClock(T0), dir);
  await deps.registry.write(lane(dir));
  const store = new SqliteLaneReports(storePath(dir));
  const row = store.append({ lane: "local-lane", generation: 0, kind: "question", text: "which base?", at: T0 });
  const journal: [string, string][] = [];
  expect(await routeReports(deps, store, (id, line) => { journal.push([id, line]); }, "/home/test", async () => undefined)).toEqual([`LANE_REPORT_ROUTED ${row.id} question journal`]);
  expect(journal).toEqual([[`lane-report:${row.id}`, "LANE_REPORT local-lane question which base?"]]);
  expect(store.list()[0]?.route).toBe("journal");
});

/** A fake Toodo MCP server: task 12's thread is 7; it records thread posts and status line writes, and fails `failStatus` writes. */
const fakeToodo = (dir: string, failStatus = 0) => {
  const tokenFile = join(dir, "mcp-token");
  writeFileSync(tokenFile, "mcp-1\n");
  const posts: unknown[] = [], statuses: unknown[] = [];
  let failing = failStatus;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const rpc = await req.json() as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
    // The capability probe: this server takes effect keys and status lines (toodo-client.ts capabilities).
    if (rpc.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [
      { name: "reply_in_chat", inputSchema: { properties: { thread_id: {}, body: {}, effect_key: {} } } },
      { name: "update_thread", inputSchema: { properties: { id: {}, status_line: {} } } },
    ] } });
    const { name, arguments: args } = rpc.params;
    let result: unknown;
    if (name === "list_threads") result = [{ id: 7, taskId: 12, status: "open" }];
    else if (name === "reply_in_chat") { posts.push(args); result = { id: 31, channelId: 1, threadId: 7, author: "agent", body: args.body, attachments: [] }; }
    else if (name === "update_thread") {
      statuses.push(args);
      if (failing > 0) { failing -= 1; return new Response("down", { status: 503 }); }
      result = { id: 7 };
    } else return new Response(null, { status: 400 });
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
  } });
  cleanups.push(() => { void server.stop(true); });
  return { toodoWriter: { url: server.url.href, tokenFile }, posts, statuses };
};

/** Deps whose threadReply hook and task notes are recorded, against `toodo`, with a Korean owner. */
const conversationDeps = (dir: string, toodo: ReturnType<typeof fakeToodo>, ownerLanguage = "Korean") => {
  const world = newWorld(), hooked: (readonly string[])[] = [], notes: [number, string, string][] = [];
  const base = depsFor(world, fakeClock(T0), dir, { hooks: { threadReply: ["notify", "{thread}", "{text}"] }, toodoWriter: toodo.toodoWriter, ownerLanguage });
  const laneTaskWriter = {
    review: async () => {}, pause: async () => {}, resume: async () => {}, backToInProgress: async () => {},
    addProgressNote: async (task: number, note: string, kind: string) => { notes.push([task, note, kind]); },
  } as unknown as NonNullable<FlowDeps["laneTaskWriter"]>;
  const deps: FlowDeps = { ...base, laneTaskWriter, run: async (argv: readonly string[]) => { if (argv[0] === "notify") hooked.push(argv); return base.run(argv); } };
  return { deps, hooked, notes };
};

test.each([
  ["progress", "작업 중", "LANE_REPORT local-lane progress (c) tests green", "engine-only"],
  ["milestone", "진행 단계 갱신", "LANE_REPORT local-lane milestone (c) tests green", "engine-only"],
  ["blocked", "리드 확인 중", "LANE_REPORT local-lane blocked tests green", "lead-urgent"],
  ["done", "완료 확인 대기", undefined, undefined],
] as const)("a conversation lane's %s row posts nothing to the thread and sets the fixed status line", async (kind, status, line, cls) => {
  const dir = stateDir(), toodo = fakeToodo(dir);
  const { deps, hooked, notes } = conversationDeps(dir, toodo);
  await deps.registry.write(lane(dir, { task: 12, conversation: "c" }));
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  store.append({ lane: "local-lane", generation: 0, kind: "progress", text: "warming up", at: T0 });
  await routeReports(deps, store, () => {}, "/home/test");
  const row = store.append({ lane: "local-lane", generation: 0, kind, text: "tests green", at: T0 + 1 });
  const journal: [string, string][] = [];
  await routeReports(deps, store, (id, l) => { journal.push([id, l]); }, "/home/test");
  expect(toodo.posts).toEqual([]);
  expect(hooked).toEqual([]);
  // The version only grows: the first status took the clock's time, this one is one past it.
  expect(toodo.statuses.at(-1)).toEqual({ id: 7, status_line: status, status_source: "local-lane", status_version: T0 + 1 });
  const blocker = kind === "blocked" ? { blockedEventId: `lane-report:${row.id}` } : {};
  expect((await deps.registry.read("local-lane"))?.publicStatus).toEqual({ text: status, kind, at: T0, version: T0 + 1, ...blocker });
  expect(store.list().find((r) => r.id === row.id)?.consumedAt).toBe(T0);
  expect(journal).toEqual(line ? [[`lane-report:${row.id}`, line]] : []);
  if (line && cls) expect(eventClass(line, DEFAULT_EVENT_POLICY)).toBe(cls);
  // A milestone still becomes a progress note on the task.
  expect(notes).toEqual(kind === "milestone" ? [[12, "tests green", "progress"]] : []);
  if (kind === "done") expect((await deps.registry.read("local-lane"))?.claim?.text).toBe("tests green");
});

const blockedLane = async () => {
  const dir = stateDir(), toodo = fakeToodo(dir);
  const { deps } = conversationDeps(dir, toodo, "English");
  const current = lane(dir, { task: 12 });
  await deps.registry.write(current);
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  const supervisor = new Supervisor(deps); cleanups.push(() => supervisor.close());
  const resolve = (id: string) => {
    recordResolved(dir, id, T0);
    supervisor.resolveTick();
  };
  const activity = new Map<string, { at: number }>();
  const pass = () => routeReports(deps, store, supervisor.enqueue.bind(supervisor), "/home/test", undefined, undefined, {
    resolved: (id) => supervisor.resolved(id), snapshot: () => activity,
  });
  const report = async (kind: "blocked" | "progress") => {
    const row = store.append({ lane: current.key, generation: 0, kind, text: "CI", at: T0 });
    await pass();
    return `lane-report:${row.id}`;
  };
  const first = await report("blocked");
  const status = async () => (await deps.registry.read(current.key))?.publicStatus;
  return { deps, toodo, current, status, pass, report, first, resolve, activity };
};

test("only resolving the current blocker restores Working once on the lane and thread", async () => {
  const { toodo, status, pass, report, first, resolve } = await blockedLane();
  const second = await report("blocked");
  resolve(first);
  await pass();
  expect((await status())?.kind).toBe("blocked");
  resolve(second);
  await pass();
  await pass();
  expect(await status()).toMatchObject({ kind: "progress", text: "Working", version: T0 + 2 });
  expect(toodo.statuses.at(-1)).toEqual({ id: 7, status_line: "Working", status_source: "local-lane", status_version: T0 + 2 });
  expect(toodo.statuses).toHaveLength(3);
});

test("a parked lane stays blocked through the grace period and resumes on later activity", async () => {
  const { current, activity, pass, status } = await blockedLane();
  await pass();
  expect((await status())?.kind).toBe("blocked");
  activity.set(current.key, { at: T0 + 180_000 });
  await pass();
  expect((await status())?.kind).toBe("blocked");
  activity.set(current.key, { at: T0 + 180_001 });
  await pass();
  expect(await status()).toMatchObject({ kind: "progress", text: "Working" });
});

test("a later progress report restores Working without a resolution or activity", async () => {
  const { report, status } = await blockedLane();
  await report("progress");
  expect(await status()).toMatchObject({ kind: "progress", text: "Working" });
});

test("resolution and activity leave a working lane's result intact", async () => {
  const { deps, current, first, resolve, activity, pass, status } = await blockedLane();
  await setPublicStatus(deps, current, "Checks passed", "result");
  resolve(first);
  activity.set(current.key, { at: T0 + 200_000 });
  await pass();
  expect(await status()).toMatchObject({ kind: "result", text: "Checks passed", version: T0 + 1 });
});

test.each(["paused", "not-done", "done-claimed", "verified-done", "closed"] as const)(
  "resolving a blocker does not resume a %s lane", async (state) => {
    const { deps, current, first, resolve, pass, toodo } = await blockedLane();
    await deps.registry.patch(current.key, { status: state });
    resolve(first);
    await pass();
    expect(toodo.statuses).toHaveLength(1);
  },
);

test("a conversation lane's status line follows the owner's language", async () => {
  const dir = stateDir(), toodo = fakeToodo(dir);
  const { deps } = conversationDeps(dir, toodo, "English");
  await deps.registry.write(lane(dir, { task: 12, conversation: "c" }));
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  store.append({ lane: "local-lane", generation: 0, kind: "milestone", text: "tests green", at: T0 });
  await routeReports(deps, store, () => {}, "/home/test");
  expect(toodo.statuses).toEqual([{ id: 7, status_line: "Progress updated", status_source: "local-lane", status_version: T0 }]);
});

test("a conversation lane's late or stale-run row never writes the status line", async () => {
  const dir = stateDir(), toodo = fakeToodo(dir);
  const { deps } = conversationDeps(dir, toodo);
  await deps.registry.write(lane(dir, { task: 12, conversation: "c", lastRecoveryAt: T0 }));
  await deps.registry.write(lane(dir, { key: "gone-lane", task: 12, conversation: "c", closedAt: new Date(T0).toISOString() }));
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  store.append({ lane: "local-lane", generation: T0 - 1, kind: "progress", text: "old run", at: T0 });
  store.append({ lane: "gone-lane", generation: 0, kind: "progress", text: "after close", at: T0 });
  expect(await routeReports(deps, store, () => {}, "/home/test")).toEqual([
    "LANE_REPORT_ROUTED gone-lane:0:1 progress late", `LANE_REPORT_ROUTED local-lane:${T0 - 1}:1 progress late`,
  ]);
  expect(toodo.statuses).toEqual([]);
  expect(toodo.posts).toEqual([]);
});

test("a failed status write is logged, never holds the rows, and is retried once for the lane's newest status only", async () => {
  const dir = stateDir(), toodo = fakeToodo(dir, 1);
  const { deps } = conversationDeps(dir, toodo);
  await deps.registry.write(lane(dir, { task: 12, conversation: "c" }));
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  store.append({ lane: "local-lane", generation: 0, kind: "progress", text: "one", at: T0 });
  store.append({ lane: "local-lane", generation: 0, kind: "milestone", text: "two", at: T0 + 1 });
  const errors: string[] = [], realError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try {
    expect(await routeReports(deps, store, () => {}, "/home/test")).toHaveLength(2);
  } finally { console.error = realError; }
  expect(store.pending()).toEqual([]);
  expect(errors.filter((e) => e.startsWith("TOODO_STATUS_LINE_FAILED local-lane 2:"))).toHaveLength(1);
  // Only the newest row's status (the milestone) was written, and it failed.
  expect(toodo.statuses).toEqual([{ id: 7, status_line: "진행 단계 갱신", status_source: "local-lane", status_version: T0 }]);
  expect(await routeReports(deps, store, () => {}, "/home/test")).toEqual([]);
  expect(await routeReports(deps, store, () => {}, "/home/test")).toEqual([]);
  // Retried once, with the same text and a grown version; then nothing is owed.
  expect(toodo.statuses).toEqual([
    { id: 7, status_line: "진행 단계 갱신", status_source: "local-lane", status_version: T0 },
    { id: 7, status_line: "진행 단계 갱신", status_source: "local-lane", status_version: T0 + 1 },
  ]);
});

test.each([
  ["progress", "작업 중", "journal", "LANE_REPORT local-lane progress half way"],
  ["milestone", "진행 단계 갱신", "journal", "LANE_REPORT local-lane milestone half way"],
  ["done", "완료 확인 대기", "claim", undefined],
] as const)("a legacy lane's %s row posts nothing to the thread and sets its public status instead", async (kind, status, route, line) => {
  const dir = stateDir(), toodo = fakeToodo(dir);
  const { deps, hooked, notes } = conversationDeps(dir, toodo);
  await deps.registry.write(lane(dir, { task: 12 }));
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  store.append({ lane: "local-lane", generation: 0, kind, text: "half way", at: T0 });
  const journal: [string, string][] = [];
  expect(await routeReports(deps, store, (id, l) => { journal.push([id, l]); }, "/home/test")).toEqual([`LANE_REPORT_ROUTED local-lane:0:1 ${kind} ${route}`]);
  // Neither the thread hook nor the task thread hears the lane's words.
  expect(hooked).toEqual([]);
  expect(toodo.posts).toEqual([]);
  // A legacy lane's events carry no conversation tag.
  expect(journal).toEqual(line ? [["lane-report:local-lane:0:1", line]] : []);
  expect((await deps.registry.read("local-lane"))?.publicStatus).toEqual({ text: status, kind, at: T0, version: T0 });
  expect(toodo.statuses).toEqual([{ id: 7, status_line: status, status_source: "local-lane", status_version: T0 }]);
  expect(notes).toEqual(kind === "milestone" ? [[12, "half way", "progress"]] : []);
});

test("a milestone the task cannot show is no task note, and its event says why", async () => {
  const dir = stateDir(), toodo = fakeToodo(dir);
  const { deps, notes } = conversationDeps(dir, toodo);
  await deps.registry.write(lane(dir, { task: 12 }));
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  store.append({ lane: "local-lane", generation: 0, kind: "milestone", text: "see https://example.invalid/x", at: T0 });
  const journal: [string, string][] = [];
  expect(await routeReports(deps, store, (id, l) => { journal.push([id, l]); }, "/home/test")).toEqual(["LANE_REPORT_ROUTED local-lane:0:1 milestone journal"]);
  expect(notes).toEqual([]);
  expect(journal).toEqual([["lane-report:local-lane:0:1", "LANE_REPORT local-lane milestone see https://example.invalid/x (task note skipped: URL_IN_TEXT)"]]);
  // The fixed status is still set: it never carries the lane's words.
  expect(toodo.statuses).toEqual([{ id: 7, status_line: "진행 단계 갱신", status_source: "local-lane", status_version: T0 }]);
  expect(toodo.posts).toEqual([]);
});

test("a lane's answer holding a stored secret takes the late-answer route and is not posted", async () => {
  const value = "dori-test-throwaway-123";
  addKnownSecrets([value]);
  try {
    const dir = stateDir(), toodo = fakeToodo(dir);
    const { deps } = conversationDeps(dir, toodo);
    await deps.registry.write(lane(dir, { task: 12, conversation: "c", fileRun: { id: "run-1", requiredReport: false } }));
    const messages = new SqliteLaneMessages(storePath(dir)); cleanups.push(() => messages.close());
    const questions = new OwnerQuestions(messages);
    const { question } = questions.assign({ server: questionServer(toodo.toodoWriter.url), thread: 7, task: 12, id: 50, body: "Which key?", lane: "local-lane", run: "run-1", now: T0, ackMs: 60_000 },
      (token) => queueLaneMessage(messages, T0, { id: "owner-q-50", lane: "local-lane", subject: "q", text: token }));
    const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
    const row = store.append({ lane: "local-lane", generation: 0, kind: "reply", text: `the key is ${value}`, replyTo: "50", token: question.token, at: T0 });
    const journal: [string, string][] = [];
    expect(await routeReports(deps, store, (id, l) => { journal.push([id, l]); }, "/home/test", undefined, questions)).toEqual([`LANE_REPORT_ROUTED ${row.id} reply late`]);
    expect(journal.map(([id]) => id)).toEqual([`owner-question-late-answer:${row.id}`]);
    expect(journal.map(([, l]) => l).join("\n")).not.toContain(value);
    expect(toodo.posts).toEqual([]);
  } finally {
    replaceKnownSecrets([]);
  }
});

test("a lane's answer holding a literal escape takes the late-answer route; the same question answered cleanly is posted", async () => {
  const dir = stateDir(), toodo = fakeToodo(dir);
  const { deps } = conversationDeps(dir, toodo);
  await deps.registry.write(lane(dir, { task: 12, conversation: "c", fileRun: { id: "run-1", requiredReport: false } }));
  const messages = new SqliteLaneMessages(storePath(dir)); cleanups.push(() => messages.close());
  const questions = new OwnerQuestions(messages);
  const { question } = questions.assign({ server: questionServer(toodo.toodoWriter.url), thread: 7, task: 12, id: 50, body: "Which format?", lane: "local-lane", run: "run-1", now: T0, ackMs: 60_000 },
    (token) => queueLaneMessage(messages, T0, { id: "owner-q-50", lane: "local-lane", subject: "q", text: token }));
  const store = new SqliteLaneReports(storePath(dir)); cleanups.push(() => store.close());
  const escaped = store.append({ lane: "local-lane", generation: 0, kind: "reply", text: "the old format \\u00e9", replyTo: "50", token: question.token, at: T0 });
  const journal: [string, string][] = [];
  const enqueue = (id: string, l: string) => { journal.push([id, l]); };
  expect(await routeReports(deps, store, enqueue, "/home/test", undefined, questions)).toEqual([`LANE_REPORT_ROUTED ${escaped.id} reply late`]);
  expect(journal.map(([id]) => id)).toEqual([`owner-question-late-answer:${escaped.id}`]);
  expect(journal[0]?.[1]).toStartWith("OWNER_QUESTION_LATE_ANSWER local-lane 50 ");
  expect(toodo.posts).toEqual([]);
  expect(questions.get(question.server, 50)?.state).toBe("assigned");
  // The lane still owns the question: the same answer without the escape is posted.
  const clean = store.append({ lane: "local-lane", generation: 0, kind: "reply", text: "the old format", replyTo: "50", token: question.token, at: T0 });
  expect(await routeReports(deps, store, enqueue, "/home/test", undefined, questions)).toEqual([`LANE_REPORT_ROUTED ${clean.id} reply thread`]);
  expect(toodo.posts).toHaveLength(1);
  expect(toodo.posts[0]).toMatchObject({ thread_id: 7, body: "the old format", handles: [50] });
});

test("a done report without GitHub access tells both the lane and the lead how to sign in and resubmit", async () => {
  const dir = stateDir();
  const world = newWorld();
  const base = depsFor(world, fakeClock(T0), dir);
  const issueState = async () => ({ ok: false, code: 1, status: 401, error: "Bad credentials" } as const);
  const deps = { ...base, github: { ...base.github, issueState } };
  await deps.registry.write(lane(dir));
  const store = new SqliteLaneReports(storePath(dir));
  cleanups.push(() => store.close());
  const row = store.append({ lane: "local-lane", generation: 0, kind: "done", text: "ready", at: T0 + 1 });
  const journal: [string, string][] = [];
  await routeReports(deps, store, (id, line) => { journal.push([id, line]); });
  const fix = "gh auth login --hostname github.com; then have the lane report done again";
  expect(journal).toEqual([[`lane-report-refused:${row.id}`, expect.stringContaining(fix)]]);
  expect(world.ops.find((e) => e.op === "send")?.args).toMatchObject({ text: expect.stringContaining(fix) });
  expect((await deps.registry.read("local-lane"))?.claim).toBeUndefined();
});
