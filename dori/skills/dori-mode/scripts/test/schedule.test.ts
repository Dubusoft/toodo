import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";

import * as quota from "../src/claude-quota.ts";
import { resolveEventPolicy } from "../src/event-policy.ts";
import { EventSources, readSourceStatus, SourceError, SourceSpecs } from "../src/event-sources.ts";
import { openOperations, type OperationStore, plan, settleOperation } from "../src/operations.ts";
import type { Ran, Runner } from "../src/run.ts";
import { nextCron, nextSlot, parseCron, queueRunNow, RUN_NOW_DIR, SCHEDULE_ACTION, scheduleRow, type ScheduleSpec } from "../src/schedule.ts";
import { handleScheduleRequest, setSchedulePaused } from "../src/schedule-admin.ts";
import { collectStatus, statusText } from "../src/status.ts";
import { supervise } from "../src/supervise-loop.ts";
import { Supervisor } from "../src/supervise.ts";
import { depsFor, fakeClock, manualPause, newWorld, readJournal, withState } from "./fakes.ts";

/** The local runner child supervise() starts: here one that runs nothing and exits when killed. */
const idleRunner = () => {
  let exit = (_code: number) => {};
  const exited = new Promise<number>((resolve) => { exit = resolve; });
  return { pid: 4242, exited, kill: () => { exit(0); } };
};


const cleanups: (() => void)[] = [];
afterEach(() => {
  mock.restore();
  for (const done of cleanups.splice(0).reverse()) done();
});

const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
/** 2026-10-22 21:00 KST: the jobs are added here. */
const SINCE = Date.UTC(2026, 9, 22, 12, 0);
/** 09:00 KST on 2026-10-23 and the days after. */
const nineKst = (day: number): number => Date.UTC(2026, 9, day, 0, 0);

type Heavy = { free: string | undefined; taken: string[]; released: string[] };

/**
 * One supervisor run on a state dir: a Supervisor, its operation store and a source registry running the schedules.
 * `restart` closes them all and opens new ones on the same dir, as a supervisor restart does.
 */
const world = (run: Runner = async () => ok(), alive: (pid: number) => boolean = () => false) => {
  const state = withState();
  cleanups.push(state.done);
  const clock = fakeClock(SINCE);
  const deps = depsFor(newWorld(), clock, state.dir, { eventPolicy: resolveEventPolicy({ kinds: {} }) });
  const heavy: Heavy = { free: "slot.1", taken: [], released: [] };
  const logged: string[] = [];
  let open: { supervisor: Supervisor; ops: OperationStore; sources: EventSources; stopping: AbortController } | undefined;
  const start = () => {
    const stopping = new AbortController();
    const supervisor = new Supervisor(deps);
    const ops = openOperations(deps.config);
    const sources = new EventSources({
      stateDir: state.dir, enqueue: (id, line) => supervisor.enqueue(id, line), now: clock.now, run, policy: deps.tunables.eventPolicy,
      log: (line) => { logged.push(line); },
      schedules: {
        operations: ops, journaled: (id) => supervisor.journaled(id), stop: stopping.signal, alive,
        heavy: {
          take: async (label) => { if (heavy.free === undefined) return undefined; heavy.taken.push(label); return heavy.free; },
          release: (slot) => { heavy.released.push(slot); },
        },
      },
    });
    open = { supervisor, ops, sources, stopping };
  };
  const stop = () => {
    if (!open) return;
    open.sources.close();
    open.ops.close();
    open.supervisor.close();
    open = undefined;
  };
  cleanups.push(stop);
  start();
  const live = () => open ?? (() => { throw new Error("stopped"); })();
  return {
    dir: state.dir, clock, deps, heavy, logged,
    /** One registry pass, then wait for the jobs it started. */
    tick: async () => { await live().sources.tick(); await live().sources.settled(); },
    /** One registry pass whose jobs run on: for a command a restart cuts short. */
    pass: () => live().sources.tick(),
    settled: () => live().sources.settled(),
    /** The supervisor is told to stop, as systemd's SIGTERM does. */
    halt: () => { live().stopping.abort(); },
    restart: () => { stop(); start(); },
    ops: () => live().ops,
    events: (): { id: string; line: string }[] => readJournal(state.dir).events,
    lines: (prefix: string): string[] => readJournal(state.dir).events.map((event: { line: string }) => event.line).filter((line: string) => line.startsWith(prefix)),
    specs: new SourceSpecs(state.dir),
  };
};

test("cron in Asia/Seoul: weekday, list and step fields, and both day fields restricted means either", () => {
  // Saturday 2026-10-24 12:00 KST -> Monday 08:30 KST.
  expect(new Date(nextCron(parseCron("30 8 * * 1-5"), "Asia/Seoul", Date.UTC(2026, 9, 24, 3, 0)) ?? 0).toISOString()).toBe("2026-10-25T23:30:00.000Z");
  expect(new Date(nextCron(parseCron("*/15 9-10 * * *"), "Asia/Seoul", Date.UTC(2026, 9, 23, 0, 50)) ?? 0).toISOString()).toBe("2026-10-23T01:00:00.000Z");
  // Day 1 of the month or a Sunday, whichever is first: Sunday 2026-10-25.
  expect(new Date(nextCron(parseCron("0 0 1 * 0"), "Asia/Seoul", Date.UTC(2026, 9, 23, 0, 0)) ?? 0).toISOString()).toBe("2026-10-24T15:00:00.000Z");
  expect(new Date(nextCron(parseCron("@daily"), "UTC", Date.UTC(2026, 9, 23, 0, 0)) ?? 0).toISOString()).toBe("2026-10-24T00:00:00.000Z");
  for (const bad of ["0 9 * *", "60 * * * *", "0 9 * * mon", "5-1 * * * *"]) expect(() => parseCron(bad)).toThrow(SourceError);
  const specs = new SourceSpecs(withState().dir);
  const base = { type: "schedule", kind: "BRIEF", text: "x", since: SINCE };
  expect(() => specs.add({ ...base, name: "never", cron: "0 0 31 2 *" })).toThrow("never fires");
  expect(() => specs.add({ ...base, name: "both", cron: "0 9 * * *", everySec: 60 })).toThrow("exactly one of cron and everySec");
  expect(() => specs.add({ ...base, name: "fast", everySec: 10 })).toThrow("at least 60");
  expect(() => specs.add({ ...base, name: "zone", cron: "0 9 * * *", tz: "Mars/Olympus" })).toThrow("not a known time zone");
  expect(() => specs.add({ ...base, name: "heavyemit", cron: "0 9 * * *", heavy: true })).toThrow("for command jobs");
  expect(() => specs.add({ ...base, name: "reserved", kind: "SCHEDULE_FAILED", cron: "0 9 * * *" })).toThrow("built-in event kind");
  expect(specs.add({ ...base, name: "ok", cron: "0 9 * * *" })).toMatchObject({ tz: "Asia/Seoul", catchUp: "once" });
});

test("a job fires at its slot and not before, and exactly once after a restart that spanned its slot", async () => {
  const w = world();
  w.specs.add({ name: "brief", type: "schedule", kind: "DAILY_BRIEF", cron: "0 9 * * *", text: "morning brief", since: SINCE });
  w.clock.at = nineKst(23) - 60_000;
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toEqual([]);
  w.clock.at = nineKst(23) + 10_000;
  await w.tick();
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toEqual(["DAILY_BRIEF morning brief"]);
  expect(w.events().find((event) => event.line.startsWith("DAILY_BRIEF"))?.id).toBe("schedule:brief:2026-10-23T00:00:00.000Z");
  // Last run in the store: a verified row for the slot.
  expect(w.ops().list({ lane: "schedule:brief" }).map((op) => [op.target, op.state])).toEqual([["2026-10-23T00:00:00.000Z", "verified"]]);

  // Down from 10:00 to 12:00 the next day: the 09:00 slot passed while it was down and runs once on start.
  w.restart();
  w.clock.at = nineKst(24) + 3 * 3_600_000;
  await w.tick();
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toHaveLength(2);
  w.restart();
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toHaveLength(2);

  // Three days down: catchUp once runs only the newest missed slot.
  w.restart();
  w.clock.at = nineKst(27) + 5 * 3_600_000;
  await w.tick();
  w.restart();
  await w.tick();
  expect(w.events().filter((event) => event.line.startsWith("DAILY_BRIEF")).map((event) => event.id)).toEqual([
    "schedule:brief:2026-10-23T00:00:00.000Z", "schedule:brief:2026-10-24T00:00:00.000Z", "schedule:brief:2026-10-27T00:00:00.000Z",
  ]);
  const status = readSourceStatus(w.dir)?.sources.brief;
  expect(status).toMatchObject({ type: "schedule", lastSlot: nineKst(27), lastResult: "emitted", events: 3 });
  const row = scheduleRow(w.specs.list()[0] as ScheduleSpec, status, w.clock.at);
  expect(new Date(row.nextRunAt ?? 0).toISOString()).toBe("2026-10-28T00:00:00.000Z");
});

test("catchUp skip records the missed slots without running them; the next slot on time runs", async () => {
  const w = world();
  w.specs.add({ name: "tick", type: "schedule", kind: "HOURLY", everySec: 3_600, text: "hourly", catchUp: "skip", since: SINCE });
  w.clock.at = SINCE + 5 * 3_600_000 + 20 * 60_000;
  await w.tick();
  expect(w.lines("HOURLY")).toEqual([]);
  const [skipped] = w.ops().list({ lane: "schedule:tick" });
  expect(skipped).toMatchObject({ target: new Date(SINCE + 5 * 3_600_000).toISOString(), state: "verified" });
  expect(skipped?.detail).toContain("skipped: 5 slot(s) missed");
  w.clock.at = SINCE + 6 * 3_600_000 + 30_000;
  await w.tick();
  expect(w.lines("HOURLY")).toEqual(["HOURLY hourly"]);
});

test("catchUp skip: a missed slot a stop left planned is recorded skipped on the next start, never run", async () => {
  const w = world();
  w.specs.add({ name: "tick", type: "schedule", kind: "HOURLY", everySec: 3_600, text: "hourly", catchUp: "skip", since: SINCE });
  w.clock.at = SINCE + 5 * 3_600_000 + 20 * 60_000;
  // The supervisor stopped right after planning the missed slot, before recording it skipped.
  plan(w.ops(), w.clock.at, { lane: "schedule:tick", action: SCHEDULE_ACTION, target: new Date(SINCE + 5 * 3_600_000).toISOString(), data: JSON.stringify({ missed: 5 }) });
  w.restart();
  await w.tick();
  expect(w.lines("HOURLY")).toEqual([]);
  const [skipped] = w.ops().list({ lane: "schedule:tick" });
  expect(skipped?.state).toBe("verified");
  expect(skipped?.detail).toContain("skipped: 5 slot(s) missed");
  expect(readSourceStatus(w.dir)?.sources.tick).toMatchObject({ lastResult: "skipped 5 missed" });
});

test("a heavy command job waits for a free slot, releases it, and a failing command is one SCHEDULE_FAILED event", async () => {
  const calls: { argv: readonly string[]; timeoutMs?: number; cwd?: string }[] = [];
  const w = world(async (argv, opts) => {
    calls.push({ argv, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}), ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
    return argv[0] === "build" ? ok("built\nall green\n") : { code: 2, out: "", err: "disk full" };
  });
  w.specs.add({ name: "nightly", type: "schedule", kind: "NIGHTLY", cron: "0 9 * * *", command: ["build"], cwd: "/srv", heavy: true, timeoutSec: 900, since: SINCE });
  w.specs.add({ name: "backup", type: "schedule", kind: "BACKUP", cron: "0 9 * * *", command: ["backup"], since: SINCE });
  w.heavy.free = undefined;
  w.clock.at = nineKst(23) + 10_000;
  await w.tick();
  // No slot: the heavy job did not run and its row stays planned; the light job ran.
  expect(calls.map((call) => call.argv[0])).toEqual(["backup"]);
  expect(w.ops().list({ lane: "schedule:nightly" }).map((op) => op.state)).toEqual(["planned"]);
  expect(readSourceStatus(w.dir)?.sources.nightly?.waiting).toBe("heavy slot");
  // Well past the grace period: the planned run is still due, not a missed slot.
  w.heavy.free = "slot.1";
  w.clock.at += 20 * 60_000;
  await w.tick();
  await w.tick();
  expect(calls).toEqual([{ argv: ["backup"], timeoutMs: 600_000 }, { argv: ["build"], timeoutMs: 900_000, cwd: "/srv" }]);
  expect(w.heavy).toMatchObject({ taken: ["schedule:nightly"], released: ["slot.1"] });
  expect(w.lines("NIGHTLY")).toEqual(["NIGHTLY nightly: built all green"]);
  expect(w.lines("SCHEDULE_FAILED")).toEqual(["SCHEDULE_FAILED backup exited 2: disk full"]);
  expect(readSourceStatus(w.dir)?.sources.backup?.lastResult).toBe("failed exit 2");
  expect(readSourceStatus(w.dir)?.sources.nightly?.waiting).toBeUndefined();
  const status = await collectStatus({ ...w.deps, config: { ...w.deps.config, displayTimeZone: "Asia/Seoul" }, run: async () => ok("active") });
  expect(statusText(status)).toContain('\nschedules:\n  nightly next=10-24 09:00 KST (in 24h)\n  backup next=10-24 09:00 KST (in 24h) last="failed exit 2"\n');
});

test("a crash mid-command leaves an attempted row: it reads back ambiguous once and never reruns until resolved", async () => {
  const calls: string[] = [];
  const w = world(async (argv) => { calls.push(argv[0] ?? ""); return ok("done"); });
  w.specs.add({ name: "deploy", type: "schedule", kind: "DEPLOY", cron: "0 9 * * *", command: ["deploy"], since: SINCE });
  // The run was attempted when the supervisor died: the row is durable, the command's result never journaled.
  const target = new Date(nineKst(23)).toISOString();
  const op = plan(w.ops(), nineKst(23), { lane: "schedule:deploy", action: SCHEDULE_ACTION, target });
  settleOperation(w.ops(), nineKst(23), op.id, "attempted", "attempted");
  w.restart();
  w.clock.at = nineKst(23) + 60_000;
  await w.tick();
  await w.tick();
  expect(calls).toEqual([]);
  expect(w.ops().get(op.id)?.state).toBe("ambiguous");
  expect(w.lines("OPERATION_AMBIGUOUS")).toEqual([
    `OPERATION_AMBIGUOUS ${op.id} interrupted attempt and the read-back cannot tell whether it happened; check whether deploy ran, then dori ops resolve ${op.id} --as verified|retry`,
  ]);
  // The lead resolves it as not run (dori ops resolve --as retry): it runs once.
  settleOperation(w.ops(), w.clock.at, op.id, "planned", "resolved by the lead");
  await w.tick();
  await w.tick();
  expect(calls).toEqual(["deploy"]);
  expect(w.lines("DEPLOY")).toEqual(["DEPLOY deploy: done"]);
});

/** A command whose next `cuts` runs a restart cuts short (they never answer); `started` resolves as each one starts. */
const cutCommand = (cuts: number) => {
  let runs = 0;
  let started = Promise.withResolvers<void>();
  const run: Runner = async (_argv, opts) => {
    runs++;
    opts?.onStart?.(100 + runs);
    if (runs > cuts) return ok("done");
    started.resolve();
    return new Promise<never>(() => {});
  };
  return { run, runs: () => runs, started: async () => { await started.promise; started = Promise.withResolvers<void>(); } };
};

const DEPLOY = { name: "deploy", type: "schedule", kind: "DEPLOY", cron: "0 9 * * *", command: ["deploy"], since: SINCE };

test("rerunInterrupted runs a command a restart cut short exactly once more", async () => {
  const command = cutCommand(1);
  const w = world(command.run);
  // catchUp is about slots that never ran: skip does not hold the rerun back.
  w.specs.add({ ...DEPLOY, catchUp: "skip", rerunInterrupted: true });
  w.clock.at = nineKst(23) + 10_000;
  await w.pass();
  await command.started();
  w.restart();
  w.clock.at += 20 * 60_000;
  for (let i = 0; i < 3; i++) await w.tick();
  w.restart();
  await w.tick();
  expect(command.runs()).toBe(2);
  expect(w.lines("DEPLOY")).toEqual(["DEPLOY deploy: done"]);
  expect(w.lines("OPERATION_AMBIGUOUS")).toEqual([]);
  expect(w.ops().list({ lane: "schedule:deploy" }).map((op) => [op.state, op.attempts])).toEqual([["verified", 2]]);
});

test("a rerun a restart cuts short too goes to the lead and never runs by itself again, and so does the lead's own retry", async () => {
  const command = cutCommand(3);
  const w = world(command.run);
  w.specs.add({ ...DEPLOY, rerunInterrupted: true });
  w.clock.at = nineKst(23) + 10_000;
  await w.pass();
  await command.started();
  w.restart();
  await w.tick();
  expect(w.lines("OPERATION_AMBIGUOUS")).toEqual([]);
  await w.pass();
  await command.started();
  w.restart();
  for (let i = 0; i < 3; i++) await w.tick();
  expect(command.runs()).toBe(2);
  const told = w.lines("OPERATION_AMBIGUOUS");
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("it already ran again once after a restart; check whether deploy ran");

  const [op] = w.ops().list({ lane: "schedule:deploy" });
  settleOperation(w.ops(), w.clock.at, op?.id ?? "", "planned", "resolved by the lead");
  await w.pass();
  await command.started();
  w.restart();
  for (let i = 0; i < 3; i++) await w.tick();
  expect(command.runs()).toBe(3);
  expect(w.lines("OPERATION_AMBIGUOUS")).toHaveLength(2);
});

test("a rerun waits for the interrupted command's process to end, and past its timeout the lead decides", async () => {
  for (const ends of [true, false]) {
    const command = cutCommand(1);
    const alive = new Set([101]);
    const w = world(command.run, (pid) => alive.has(pid));
    w.specs.add({ ...DEPLOY, rerunInterrupted: true, timeoutSec: 900 });
    w.clock.at = nineKst(23) + 10_000;
    await w.pass();
    await command.started();
    w.restart();
    w.clock.at += 899_000;
    await w.tick();
    await w.tick();
    expect(command.runs()).toBe(1);
    expect(readSourceStatus(w.dir)?.sources.deploy?.waiting).toBe("leftover run");
    if (ends) alive.clear();
    else w.clock.at += 1_000;
    await w.tick();
    await w.tick();
    expect([command.runs(), w.lines("DEPLOY").length, w.lines("OPERATION_AMBIGUOUS").length]).toEqual(ends ? [2, 1, 0] : [1, 0, 1]);
    expect(readSourceStatus(w.dir)?.sources.deploy?.waiting).toBeUndefined();
  }
});

test("rerunInterrupted: a command the supervisor's own stop killed runs again after it; one that failed by itself does not", async () => {
  let code = 143;
  let runs = 0;
  const exited: { resolve: () => void }[] = [];
  const w = world(async () => {
    runs++;
    exited.shift()?.resolve();
    return code === 0 ? ok("done") : { code, out: "", err: "Terminated" };
  });
  const nextExit = (): Promise<void> => { const exit = Promise.withResolvers<void>(); exited.push(exit); return exit.promise; };
  w.specs.add({ ...DEPLOY, rerunInterrupted: true });
  w.clock.at = nineKst(23) + 10_000;
  let exit = nextExit();
  await w.pass();
  await exit;
  // The command's exit is seen before the stop.
  w.halt();
  await w.settled();
  expect(w.lines("SCHEDULE_FAILED")).toEqual([]);
  w.restart();
  code = 0;
  await w.tick();
  await w.tick();
  expect(runs).toBe(2);
  expect(w.lines("DEPLOY")).toEqual(["DEPLOY deploy: done"]);

  code = 1;
  w.clock.at = nineKst(24) + 10_000;
  exit = nextExit();
  await w.pass();
  await exit;
  await w.tick();
  await w.tick();
  expect(runs).toBe(3);
  expect(w.lines("SCHEDULE_FAILED")).toEqual(["SCHEDULE_FAILED deploy exited 1: Terminated"]);
});

test("rerunInterrupted is off unless set, is turned on and off without moving the job's slots, and is refused for a text job", () => {
  const w = world();
  w.specs.add({ name: "brief", type: "schedule", kind: "DAILY_BRIEF", cron: "0 9 * * *", text: "morning brief", since: SINCE });
  w.specs.add(DEPLOY);
  const later = SINCE + 3_600_000;
  const flags = (reply: ReturnType<typeof handleScheduleRequest>) => (reply.ok ? reply.jobs.map((job) => job.rerunInterrupted) : reply.error);
  expect(flags(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "list" }, later))).toEqual([undefined, false]);
  expect(flags(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "deploy", rerunInterrupted: true }, later))).toEqual([undefined, true]);
  expect(w.specs.list()[1]).toMatchObject({ rerunInterrupted: true, catchUp: "once", since: SINCE });
  // Another edit keeps it.
  expect(flags(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "deploy", timing: { everySec: 3_600 } }, later))).toEqual([undefined, true]);
  expect(flags(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "deploy", rerunInterrupted: false }, later))).toEqual([undefined, false]);
  expect(w.specs.list()[1]).not.toHaveProperty("rerunInterrupted");
  expect(flags(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "brief", rerunInterrupted: true }, later))).toContain("are for command jobs");
  const job = { name: "tidy", kind: "TIDY", everySec: 3_600, command: "tidy", rerunInterrupted: true } as const;
  expect(flags(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "add", job }, later))).toEqual([undefined, false, true]);
});

test("run-now runs a job once as its own row and leaves its schedule as it was", async () => {
  const w = world();
  w.specs.add({ name: "brief", type: "schedule", kind: "DAILY_BRIEF", cron: "0 9 * * *", text: "morning brief", since: SINCE });
  w.clock.at = SINCE + 3_600_000;
  queueRunNow(w.dir, "brief", w.clock.at);
  queueRunNow(w.dir, "gone", w.clock.at + 1);
  await w.tick();
  await w.tick();
  expect(w.events().filter((event) => event.line.startsWith("DAILY_BRIEF")).map((event) => event.id)).toEqual([`schedule:brief:now@${new Date(SINCE + 3_600_000).toISOString()}`]);
  const spec = w.specs.list()[0] as ScheduleSpec;
  expect(scheduleRow(spec, readSourceStatus(w.dir)?.sources.brief, w.clock.at).nextRunAt).toBe(nineKst(23));
  expect(nextSlot(spec, w.clock.at)).toBe(nineKst(23));
  w.clock.at = nineKst(23) + 1_000;
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toHaveLength(2);
});

test("a paused job runs no slot and skips the one it left planned; resuming never catches up, and run-now still runs", async () => {
  const w = world();
  w.specs.add({ name: "brief", type: "schedule", kind: "DAILY_BRIEF", cron: "0 9 * * *", text: "morning brief", since: SINCE });
  setSchedulePaused(w.specs, "brief", true, SINCE);
  // A slot planned just before the pause.
  plan(w.ops(), nineKst(23), { lane: "schedule:brief", action: SCHEDULE_ACTION, target: new Date(nineKst(23)).toISOString() });
  w.clock.at = nineKst(24) + 10_000;
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toEqual([]);
  expect(w.ops().list({ lane: "schedule:brief" }).map((op) => [op.state, op.detail])).toEqual([["verified", "skipped: the job is paused"]]);
  const paused = w.specs.list()[0] as ScheduleSpec;
  const row = scheduleRow(paused, readSourceStatus(w.dir)?.sources.brief, w.clock.at);
  expect([row.paused, "nextRunAt" in row]).toEqual([true, false]);
  queueRunNow(w.dir, "brief", w.clock.at);
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toHaveLength(1);

  // Resumed at noon three days on: the 09:00 slots it passed stay unrun, the next one runs.
  w.clock.at = nineKst(27) + 3 * 3_600_000;
  setSchedulePaused(w.specs, "brief", false, w.clock.at);
  const resumed = w.specs.list()[0] as ScheduleSpec;
  expect([resumed.since, "paused" in resumed]).toEqual([w.clock.at, false]);
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toHaveLength(1);
  w.clock.at = nineKst(28) + 10_000;
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toHaveLength(2);
});

test("a change from the web app applies on the supervisor's next pass, and a refused one leaves the jobs as they were", async () => {
  const w = world();
  w.specs.add({ name: "brief", type: "schedule", kind: "DAILY_BRIEF", cron: "0 9 * * *", text: "morning brief", since: SINCE });
  // 22:00 KST: moved to 23:30 the same evening, it runs then instead of at 09:00.
  w.clock.at = SINCE + 3_600_000;
  const edited = handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "brief", timing: { cron: "30 23 * * *" } }, w.clock.at);
  expect(edited).toMatchObject({ ok: true, timeZone: { name: "Asia/Seoul", label: "KST" }, jobs: [{ name: "brief", cron: "30 23 * * *", tz: "Asia/Seoul", nextRunAt: Date.UTC(2026, 9, 22, 14, 30), paused: false }] });
  w.clock.at = Date.UTC(2026, 9, 22, 14, 30) + 10_000;
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toEqual(["DAILY_BRIEF morning brief"]);
  const listed = handleScheduleRequest(w.dir, "Asia/Seoul", { op: "list" }, w.clock.at);
  expect(listed).toMatchObject({ ok: true, jobs: [{ lastResult: "emitted", nextRunAt: Date.UTC(2026, 9, 23, 14, 30) }] });

  const before = readFileSync(w.specs.path, "utf8");
  expect(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "brief", timing: { cron: "0 0 31 2 *" } }, w.clock.at)).toEqual({ ok: false, error: 'schedule brief: cron "0 0 31 2 *" never fires' });
  expect(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "pause", name: "nope" }, w.clock.at)).toEqual({ ok: false, error: 'no schedule "nope"' });
  expect(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "add", job: { name: "brief", kind: "X_KIND", everySec: 3_600, text: "x" } }, w.clock.at)).toEqual({ ok: false, error: "source brief already exists; remove it first" });
  expect(readFileSync(w.specs.path, "utf8")).toBe(before);

  const added = handleScheduleRequest(w.dir, "Asia/Seoul", { op: "add", job: { name: "digest", kind: "GMAIL_DIGEST", cron: "0 6 * * *", command: "echo hi" } }, w.clock.at);
  expect(added).toMatchObject({ ok: true, jobs: [{ name: "brief" }, { name: "digest", command: ["sh", "-c", "echo hi"], catchUp: "once" }] });
  expect(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "run-now", name: "brief" }, w.clock.at)).toMatchObject({ ok: true });
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toHaveLength(2);
  expect(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "remove", name: "digest" }, w.clock.at)).toMatchObject({ ok: true, jobs: [{ name: "brief" }] });
});

test("a job's description is optional, changes alone without moving its slots, and an empty one removes it", () => {
  const w = world();
  w.specs.add({ name: "brief", type: "schedule", kind: "DAILY_BRIEF", cron: "0 9 * * *", text: "morning brief", since: SINCE });
  const added = handleScheduleRequest(w.dir, "Asia/Seoul", { op: "add", job: { name: "digest", kind: "GMAIL_DIGEST", cron: "0 6 * * *", command: "echo hi", description: " Gmail digest for #daily-reports " } }, SINCE);
  expect(added).toMatchObject({ ok: true, jobs: [{ name: "brief", description: null }, { name: "digest", description: "Gmail digest for #daily-reports" }] });

  const later = SINCE + 3_600_000;
  expect(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "brief", description: "Morning brief" }, later)).toMatchObject({ ok: true, jobs: [{ description: "Morning brief", cron: "0 9 * * *" }, {}] });
  expect((w.specs.list()[0] as ScheduleSpec).since).toBe(SINCE);
  handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "brief", timing: { cron: "30 23 * * *" } }, later);
  expect(w.specs.list()[0]).toMatchObject({ description: "Morning brief", cron: "30 23 * * *", since: later });

  expect(handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "brief", description: "x".repeat(501) }, later)).toEqual({ ok: false, error: "schedule brief: description must be at most 500 characters" });
  handleScheduleRequest(w.dir, "Asia/Seoul", { op: "edit", name: "brief", description: " " }, later);
  expect("description" in (w.specs.list()[0] as ScheduleSpec)).toBe(false);
});

test("a run-now request whose time is no date is set aside and the schedules keep ticking", async () => {
  const w = world();
  w.specs.add({ name: "brief", type: "schedule", kind: "DAILY_BRIEF", cron: "0 9 * * *", text: "morning brief", since: SINCE });
  w.clock.at = SINCE + 3_600_000;
  const dir = join(w.dir, RUN_NOW_DIR);
  mkdirSync(dir, { recursive: true });
  // 1e999 parses as Infinity; 1e300 is finite but past the last date a Date can hold.
  writeFileSync(join(dir, "0-infinite.json"), '{"name":"brief","at":1e999}');
  writeFileSync(join(dir, "1-out-of-range.json"), '{"name":"brief","at":1e300}');
  queueRunNow(w.dir, "brief", w.clock.at);
  await w.tick();
  await w.tick();
  expect(existsSync(join(dir, "0-infinite.json.bad")) && existsSync(join(dir, "1-out-of-range.json.bad"))).toBe(true);
  expect(w.logged.filter((line) => line.startsWith("SCHEDULE_RUN_NOW_BAD"))).toHaveLength(2);
  expect(w.lines("DAILY_BRIEF")).toHaveLength(1);
  w.clock.at = nineKst(23) + 1_000;
  await w.tick();
  expect(w.lines("DAILY_BRIEF")).toHaveLength(2);
});

test("the real supervisor runs a due job through the registry", async () => {
  const state = withState();
  cleanups.push(state.done);
  const home = process.env.HOME;
  const socket = process.env.NOTIFY_SOCKET;
  process.env.HOME = state.dir;
  delete process.env.NOTIFY_SOCKET;
  cleanups.push(() => {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    if (socket === undefined) delete process.env.NOTIFY_SOCKET; else process.env.NOTIFY_SOCKET = socket;
  });
  const error = console.error;
  console.error = () => {};
  cleanups.push(() => { console.error = error; });
  spyOn(quota, "omoQuotaLookup").mockReturnValue(async () => ({ results: [], text: "" }));
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response(JSON.stringify({ id: "33" }), { status: 200 }), { preconnect: fetch.preconnect }));
  const clock = fakeClock(nineKst(23) + 10_000);
  const w = newWorld();
  w.panes.push({ pane_id: "hc:t1", workspace_id: "test", agent: "omo", agent_status: "working" });
  const base = depsFor(w, clock, state.dir, {
    defaultModel: "test/model",
  });
  const deps = {
    ...base,
    run: async (argv: readonly string[]): Promise<Ran> => {
      if (argv[0] === "df") return ok("Filesystem 1K-blocks Used Available\n/dev/x 1 1 209715200");
      if (argv[0] === "nightly-report") return ok("3 lanes closed");
      return base.run(argv);
    },
  };
  new SourceSpecs(state.dir).add({ name: "report", type: "schedule", kind: "NIGHTLY", cron: "0 9 * * *", command: ["nightly-report"], since: SINCE });
  // Each pass after the first waits for the test, not for real time: once all five loops (four tasks and the stall
  // check) are parked and the sources are not done yet, they take their next pass.
  const pauses = manualPause();
  const pause = (ms: number, signal: AbortSignal) => {
    const parked = pauses.pause(ms, signal);
    if (pauses.parked() === 5) setImmediate(() => { if (!done()) pauses.tick(); });
    return parked;
  };
  const controller = new AbortController();
  const running = supervise(deps, controller.signal, { spawnRunner: idleRunner }, async () => true, undefined, pause);
  const done = () => readSourceStatus(state.dir)?.sources.report?.lastResult === "ok";
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { watcher.close(); reject(new Error(`timed out; status ${readFileSync(join(state.dir, "sources-status.json"), "utf8")}`)); }, 20_000);
      const watcher = watch(state.dir, () => { if (done()) { clearTimeout(timer); watcher.close(); resolve(); } });
      if (done()) { clearTimeout(timer); watcher.close(); resolve(); }
    });
  } finally {
    controller.abort();
    await running;
  }
  const lines = readJournal(state.dir).events.map((event: { line: string }) => event.line);
  expect(lines.filter((line: string) => line.startsWith("NIGHTLY "))).toEqual(["NIGHTLY report: 3 lanes closed"]);
  const ops = openOperations(base.config);
  try { expect(ops.list({ lane: "schedule:report" }).map((op) => op.state)).toEqual(["verified"]); } finally { ops.close(); }
}, 30_000);
