import { expect, test } from "bun:test";
import { appendFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../src/run.ts";
import { LEAD_SKILL, Supervisor } from "../src/supervise.ts";
import { acquireSupervisor } from "../src/supervise-loop.ts";
import { Waits } from "../src/waits.ts";
import { clearLaunchHold, dequeueLaunch, enqueueLaunch } from "../src/routing.ts";
import { withState, readJournal } from "./fakes.ts";
import { takeCarriedReminders } from "../src/inbox.ts";
import { cleanups, fixture, isLaunch, restartStarts, TAKE_FIRST, taken, handed, lifecycle, restarted, restartSession, launchedSessions, quiet, launches } from "./supervise-fixture.ts";

test("a cold lead's prompt names SKILL.md and human.md by absolute path, or says human.md could not be resolved", async () => {
  const home = withState();
  cleanups.push(home.done);
  const repo = join(home.dir, "memory");
  const before = process.env.HOME;
  // An empty home has no omo memory repo for the lead's cwd.
  process.env.HOME = home.dir;
  cleanups.push(() => { process.env.HOME = before; });
  for (const [memoryCheck, memory] of [
    [{ repo }, `then your memory file ${join(repo, "system", "human.md")} in full`],
    [{ repo: "" }, `its path could not be resolved (memoryCheck.repo is unset and no omo memory repo exists for /repo under ${join(home.dir, ".omo", "memory", "agents")})`],
  ] as const) {
    const f = fixture({ memoryCheck });
    f.cold();
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("cold", "WAIT_DONE cold");
    await supervisor.flush();
    const first = (f.prompt() ?? "").split("\n")[0] ?? "";
    expect(first).toContain(`read ${LEAD_SKILL} in full`);
    expect(first).toContain(memory);
  }
});

test("an unseen newly idle agent reported as done is positive startup evidence", async () => {
  const f = fixture();
  f.cold();
  f.onWait(async () => { f.pane.agent_status = "done"; });
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("done-state", "INBOUND done-state");
  await supervisor.flush();
  expect(f.log().map((event) => event.id)).toEqual(["done-state"]);
  expect(readJournal(f.state.dir).restart).toBeUndefined();
});

test("at the TTL boundary cold delivery starts a fresh session in the same pane and stops only owned processes", async () => {
  const f = fixture();
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("cold", "WAIT_DONE cold");
  await supervisor.flush();
  expect(f.log()).toEqual([{ id: "cold", line: "WAIT_DONE cold" }]);
  expect(f.prompt()).toContain(TAKE_FIRST);
  const launched = restartStarts(f);
  expect(launched).toHaveLength(1);
  expect(launched[0]?.[3]).toBe("t1");
  expect(f.calls.filter((call) => isLaunch(call))).toEqual([]);
  expect(f.calls.filter((call) => call[0] === "kill").map((call) => call[2])).toEqual(["103"]);
  expect(f.prompt()).toContain(`tail -c +${Buffer.byteLength(`${JSON.stringify(f.log()[0])}\n`) + 1}`);
  expect(taken(f)).toEqual(["cold\tWAIT_DONE cold"]);
});

test.each([
  ["INBOUND toodo:channel/1 7 owner hello", 249_999, false],
  ["INBOUND toodo:channel/1 7 owner hello", 250_000, true],
  ["OWNER_DECISION_ANSWERED d1", 249_999, false],
  ["DECISION_ANSWER_CORRECTED d1", 249_999, false],
] as const)("a lead idle for hours takes %s with a lane event at usage %s in place unless over the cap, restart=%s", async (line, tokens, restart) => {
  const f = fixture();
  writeFileSync(f.file, JSON.stringify({ message: { usage: { totalTokens: tokens } } }) + "\n");
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  f.clock.at += 3 * 3_600_000;
  const session = f.session();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("lane", "WAIT_DONE ci green");
  supervisor.enqueue("owner", line);
  const lines = await quiet(() => supervisor.flush());
  expect(restarted(f)).toHaveLength(restart ? 1 : 0);
  expect(f.session() === session).toBe(!restart);
  expect(lines.some((l) => l.startsWith("LEAD_RESTART_TRIGGER context-cap "))).toBe(restart);
  expect(f.log().map((event) => event.id)).toEqual(["lane", "owner"]);
});

test("a stale lead with a pending durable wait is cold-started and the wait survives for the fresh lead", async () => {
  const f = fixture();
  new Waits(f.state.dir).register({ key: "release", until: "file absent", note: "tell owner", cwd: f.state.dir }, f.clock.now());
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("wait-active", "WAIT_DONE owner");
  await supervisor.flush();
  expect(restartStarts(f)).toHaveLength(1);
  expect(f.log().map((event) => event.id)).toEqual(["wait-active"]);
  expect(new Waits(f.state.dir).list()).toHaveLength(1);
});

test("a stale lead with a working registry lane is cold-started and the lane keeps working", async () => {
  const f = fixture();
  await f.deps.registry.write({
    key: "working", title: "Working lane", thread: "discord:1/2", brief: "/brief",
    done: 'command ["true"]', openedAt: "2026-10-19T00:00:00Z", status: "working",
  });
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("lane-active", "WAIT_DONE owner");
  await supervisor.flush();
  expect(restartStarts(f)).toHaveLength(1);
  expect(f.log().map((event) => event.id)).toEqual(["lane-active"]);
  expect((await f.deps.registry.read("working"))?.status).toBe("working");
});

test.each([
  [249_999, "stale"], [250_000, "context-cap"], [250_001, "context-cap"],
] as const)("stale usage %s restarts as %s despite waits and working lanes", async (tokens, kind) => {
  const f = fixture();
  new Waits(f.state.dir).register({ key: "release", until: "file absent", note: "tell owner", cwd: f.state.dir }, f.clock.now());
  await f.deps.registry.write({
    key: "working", title: "Working lane", thread: "discord:1/2", brief: "/brief",
    done: 'command ["true"]', openedAt: "2026-10-19T00:00:00Z", status: "working",
  });
  writeFileSync(f.file, [
    JSON.stringify({ type: "message", message: { role: "assistant", usage: { totalTokens: 300_000 } } }),
    JSON.stringify({ type: "message", message: { role: "assistant", usage: { totalTokens: tokens } } }),
    JSON.stringify({ type: "message", message: { role: "toolResult", content: [] } }),
  ].join("\n") + "\n");
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  f.cold();
  const lines = await quiet(async () => {
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("cap", "WAIT_DONE ci green");
    await supervisor.flush();
  });
  expect(restartStarts(f)).toHaveLength(1);
  expect(lines.some((line) => line.startsWith(`LEAD_RESTART_TRIGGER ${kind} `))).toBe(true);
  expect(f.log().map((event) => event.id)).toEqual(["cap"]);
  expect(new Waits(f.state.dir).list()).toHaveLength(1);
});

test("a custom context cap controls stale delivery rather than the default cap", async () => {
  const f = fixture({ leadContextCapTokens: 42_000 });
  new Waits(f.state.dir).register({ key: "release", until: "file absent", note: "tell owner", cwd: f.state.dir }, f.clock.now());
  writeFileSync(f.file, JSON.stringify({ message: { usage: { totalTokens: 50_000 } } }) + "\n");
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("custom-cap", "INBOUND owner");
  await supervisor.flush();
  expect(restartStarts(f)).toHaveLength(1);
});

test.each([
  [249_999, false], [250_000, true], [300_000, true],
] as const)("usage %s with a warm cache restarts=%s as context-cap", async (tokens, restart) => {
  const f = fixture();
  new Waits(f.state.dir).register({ key: "release", until: "file absent", note: "tell owner", cwd: f.state.dir }, f.clock.now());
  writeFileSync(f.file, JSON.stringify({ message: { usage: { totalTokens: tokens } } }) + "\n");
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  const lines = await quiet(async () => {
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("fresh-cap", "INBOUND owner");
    await supervisor.flush();
  });
  expect(restartStarts(f)).toHaveLength(restart ? 1 : 0);
  expect(lines.some((line) => line.startsWith(`LEAD_RESTART_TRIGGER context-cap context ${tokens} tokens at or above leadContextCapTokens 250000`) && line.includes("cache warm"))).toBe(restart);
  expect(f.log().map((event) => event.id)).toEqual(["fresh-cap"]);
});

test("a warm lead over the context cap waiting on its own child restarts only once the child is done", async () => {
  const f = fixture();
  writeFileSync(f.file, JSON.stringify({ message: { usage: { totalTokens: 260_000 } } }) + "\n" + lifecycle(1, f.clock.now()));
  const supervisor = new Supervisor(f.deps);
  const lines = await quiet(async () => {
    supervisor.enqueue("over-cap", "INBOUND over-cap");
    await supervisor.flush();
  });
  expect(restarted(f)).toEqual([]);
  expect(lines.some((line) => line.startsWith("LEAD_RESTART_DEFERRED context-cap context 260000 tokens"))).toBe(true);
  appendFileSync(f.file, lifecycle(0, f.clock.now()));
  const after = await quiet(async () => {
    supervisor.enqueue("over-cap-2", "INBOUND over-cap-2");
    await supervisor.flush();
  });
  expect(restartStarts(f)).toHaveLength(1);
  expect(after.some((line) => line.startsWith("LEAD_RESTART_TRIGGER context-cap context 260000 tokens"))).toBe(true);
});

test("a stale lead whose question to the owner is open takes delivery in place until omo no longer waits on it", async () => {
  const f = fixture();
  writeFileSync(f.file, lifecycle(0, f.clock.now(), [], ["toolu_asked"]));
  f.cold();
  const supervisor = new Supervisor(f.deps);
  const lines = await quiet(async () => {
    supervisor.enqueue("asked", "WAIT_DONE asked");
    await supervisor.flush();
  });
  expect(restarted(f)).toEqual([]);
  expect(lines.some((line) => line.startsWith("LEAD_RESTART_DEFERRED stale") && line.includes("1 open owner question(s)"))).toBe(true);
  appendFileSync(f.file, lifecycle(0, f.clock.now()));
  await quiet(async () => {
    supervisor.enqueue("answered", "WAIT_DONE answered");
    await supervisor.flush();
  });
  expect(restartStarts(f)).toHaveLength(1);
});

test("a warm lead under a raised context cap takes delivery in place at any usage below it", async () => {
  const f = fixture({ leadContextCapTokens: 1_000_000 });
  writeFileSync(f.file, JSON.stringify({ message: { usage: { totalTokens: 600_000 } } }) + "\n");
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  const lines = await quiet(async () => {
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("under-cap", "INBOUND owner");
    await supervisor.flush();
  });
  expect(restartStarts(f)).toHaveLength(0);
  expect(lines.some((line) => line.startsWith("LEAD_RESTART_TRIGGER"))).toBe(false);
  expect(f.log().map((event) => event.id)).toEqual(["under-cap"]);
});

test("a healthy cold start with holder evidence launches once and never kills the new session", async () => {
  const f = fixture();
  f.noAgent();
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("healthy", "INBOUND healthy");
  await supervisor.flush();
  expect(launchedSessions(f)).toHaveLength(1);
  expect(f.calls.filter((call) => call[0] === "kill" && call[2] === "201")).toHaveLength(0);
  expect(restartSession(f)).toBeUndefined();
});

test("a hung cold start is killed by exact session and relaunched once with the same events and offset", async () => {
  const f = fixture();
  f.cold();
  f.noAgent(); // Exercise process-launch confirmation rather than the reusable-process path.
  f.hang(1);
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("hung", "INBOUND hung");
  const before = f.clock.now();
  await supervisor.flush();
  const [first, second] = launchedSessions(f);
  expect(launchedSessions(f)).toHaveLength(2);
  expect(second).not.toBe(first);
  // the hung process (pid 201) was killed after the evidence deadline, not the original lead twice
  expect(f.calls.filter((call) => call[0] === "kill" && call[2] === "201")).toHaveLength(1);
  expect(f.clock.now() - before).toBeGreaterThanOrEqual(20_000);
  expect(f.log()).toEqual([{ id: "hung", line: "INBOUND hung" }]);
  expect(f.prompt()).toContain(TAKE_FIRST);
  expect(f.prompt()).toContain(`tail -c +${statSync(join(f.state.dir, "lead-events.log")).size + 1} -F`);
  expect(restartSession(f)).toBeUndefined();
  expect(taken(f)).toEqual(["hung\tINBOUND hung"]);
});

test("two hung launches journal LEAD_STARTUP_HUNG, retain the events, and do not relaunch in a tight loop", async () => {
  const f = fixture();
  f.cold();
  f.noAgent(); // Exercise process-launch confirmation rather than the reusable-process path.
  f.hang(2);
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("hung2", "INBOUND hung2");
    await expect(supervisor.flush()).rejects.toThrow("LEAD_STARTUP_HUNG");
  } finally { console.log = original; }
  const sessions = launchedSessions(f);
  expect(sessions).toHaveLength(2);
  expect(lines.some((line) => line === `LEAD_STARTUP_HUNG ${sessions[1]}`)).toBe(true);
  const pending = restartSession(f);
  expect(pending.phase).toBe("starting");
  expect(pending.events).toEqual([{ id: "hung2", line: "INBOUND hung2" }]);
  expect(pending.session).not.toBe(sessions[1]);
  // a later backoff retry relaunches and recovers with the retained events
  await new Supervisor(f.deps).flush();
  expect(launchedSessions(f)).toHaveLength(3);
  expect(restartSession(f)).toBeUndefined();
});

test("a supervisor restart preserves queued input and does not duplicate a prior append", async () => {
  const f = fixture();
  const before = new Supervisor(f.deps);
  before.enqueue("delivered", "INBOUND delivered");
  await before.flush();
  before.enqueue("pending", "INBOUND pending");
  const after = new Supervisor(f.deps);
  after.enqueue("delivered", "INBOUND delivered");
  await after.flush();
  expect(f.log().map((event) => event.id)).toEqual(["delivered", "pending"]);
});

test("unconfirmed startup retains the transaction and recovery confirms the same launch without resubmitting", async () => {
  const f = fixture();
  f.cold();
  f.noAgent(); // Exercise process-launch confirmation rather than the reusable-process path.
  f.setConfirm(false);
  const before = new Supervisor(f.deps);
  before.enqueue("pending", "INBOUND pending");
  await expect(before.flush()).rejects.toThrow("STARTUP_UNCONFIRMED");
  expect(readJournal(f.state.dir).restart.phase).toBe("submitted");
  f.setConfirm(true);
  const after = new Supervisor(f.deps);
  await after.flush();
  expect(f.log().map((event) => event.id)).toEqual(["pending"]);
  expect(restartStarts(f)).toHaveLength(1);
  expect(readJournal(f.state.dir).restart).toBeUndefined();
});

test("a partial final log record is recovered from the durable inbox", async () => {
  const f = fixture();
  const before = new Supervisor(f.deps);
  before.enqueue("recover", "INBOUND recover");
  writeFileSync(join(f.state.dir, "lead-events.log"), '{"id":"recover"');
  const after = new Supervisor(f.deps);
  await after.flush();
  expect(f.log()).toEqual([{ id: "recover", line: "INBOUND recover" }]);
});

test("only one supervisor may own a state directory and releasing it permits a restart", () => {
  const f = fixture();
  const release = acquireSupervisor(f.state.dir);
  try { expect(() => acquireSupervisor(f.state.dir)).toThrow("lock"); }
  finally { release(); }
  acquireSupervisor(f.state.dir)();
});

test("a shell with no live agent starts the lead instead of appending into an unmonitored log", async () => {
  const f = fixture();
  f.noAgent();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("missing", "INBOUND missing-agent");
  await supervisor.flush();
  expect(f.prompt()).toContain(TAKE_FIRST);
  expect(restartStarts(f)).toHaveLength(1);
  expect(taken(f)).toEqual(["missing\tINBOUND missing-agent"]);
});

test("stale ready state from the old occupant cannot confirm a new generation", async () => {
  const f = fixture();
  f.noAgent();
  f.cold();
  let stale = true;
  // The first read after the launch still shows the old occupant, ready, in the foreground.
  const run: Runner = async (argv, options) => {
    const result = await f.deps.run(argv, options);
    if (argv[0] === "hc" && argv[2] === "get" && f.command() && stale) {
      stale = false;
      return { ...result, out: JSON.stringify({ ...JSON.parse(result.out), status: { app: "omo", state: "idle" }, foreground: { pid: 99, argv: ["omo", "--session-id", "old-generation"] } }) };
    }
    return result;
  };
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("fresh", "INBOUND fresh");
  await supervisor.flush();
  expect(stale).toBe(false);
  expect(restartStarts(f)).toHaveLength(1);
  expect(readJournal(f.state.dir).restart).toBeUndefined();
});

test("the shell interval before a new agent registers is not a startup failure", async () => {
  const f = fixture();
  f.noAgent();
  // The first read after the launch shows the terminal's shell with no agent registered yet.
  let registering = true;
  const run: Runner = async (argv, options) => {
    const result = await f.deps.run(argv, options);
    if (argv[0] === "hc" && argv[2] === "get" && f.command() && registering) {
      registering = false;
      return { ...result, out: JSON.stringify({ ...JSON.parse(result.out), status: null, foreground: null }) };
    }
    return result;
  };
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("registering", "INBOUND registering");
  await supervisor.flush();
  expect(registering).toBe(false);
  expect(restartStarts(f)).toHaveLength(1);
  expect(readJournal(f.state.dir).restart).toBeUndefined();
});

test("a lead that wakes during cold process resolution receives a warm append without interruption", async () => {
  const f = fixture();
  f.cold();
  let lists = 0;
  const run: Runner = async (argv, options) => {
    if (argv[0] === "hc" && argv[2] === "ls" && ++lists === 3) f.pane.agent_status = "working";
    return f.deps.run(argv, options);
  };
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("race", "INBOUND race");
  await supervisor.flush();
  expect(f.log().map((event) => event.id)).toEqual(["race"]);
  expect(f.calls.some((call) => call[0] === "kill" || isLaunch(call))).toBe(false);
});

test("a large multibyte event reaches the new lead through take without exceeding the pane command line", async () => {
  const f = fixture();
  f.cold();
  const text = "한".repeat(2000);
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("discord:123:1", `WAIT_DONE 123 1 Owner ${text}`);
  await supervisor.flush();
  // The prompt carries no event, so a large body cannot reach the pane command line; take hands it over whole.
  expect(handed(f)).toContain(text);
  expect(Buffer.byteLength(f.command() ?? "")).toBeLessThan(4096);
});

test("a cold start delivers only untaken events and carries held launches until they start", async () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("toodo:chat:22", "INBOUND 11 22 owner project-alpha");
  await supervisor.flush();
  expect(taken(f)).toEqual(["toodo:chat:22\tINBOUND 11 22 owner project-alpha"]);
  supervisor.enqueue("toodo:chat:23", "INBOUND 11 23 owner project-beta");
  await supervisor.flush();
  enqueueLaunch(f.state.dir, { key: "held-lane", title: "held", done: "merged acme/app#1", brief: "/b.md", queuedAt: "2027-01-15T08:00:00.000Z", reasons: ["memory"] });
  // When an unrelated event causes a cold restart.
  f.cold();
  // The held queue is named after the restart's session, as journaled when the prompt is typed.
  let session: string | undefined;
  f.onWait(async () => { session ??= restartSession(f)?.phase.startsWith("soft:") ? restartSession(f)?.session : undefined; });
  supervisor.enqueue("restart-trigger", "WAIT_DONE release");
  await supervisor.flush();
  expect(launches(f)).toHaveLength(1);
  expect(session).toMatch(/^[0-9a-f-]{36}$/);
  // Then the prompt lists nothing, and take prints each id exactly once: the untaken events, then the reminders.
  const lines = handed(f).split("\n");
  expect(lines.map((line) => line.split("\t")[0])).toEqual(["toodo:chat:23", "restart-trigger", `launch-queue:${session}`]);
  expect(lines[2]).toContain("held-lane");
  expect(taken(f)).toEqual(["INBOX_EMPTY"]);
  expect(takeCarriedReminders(f.state.dir).map((line) => line.split("\t")[0])).toEqual([`launch-queue:${session}`]);
  dequeueLaunch(f.state.dir, "held-lane");
  await supervisor.journalTick();
  expect(takeCarriedReminders(f.state.dir)).toEqual([]);
});

test("a cold handoff always carries the held launch queue, even after LAUNCH_READY lowered the flag", async () => {
  const f = fixture();
  f.cold();
  enqueueLaunch(f.state.dir, { key: "held-lane", title: "held", done: "merged acme/app#1", brief: "/b.md", queuedAt: "2027-01-15T08:00:00.000Z", reasons: ["memory"] });
  clearLaunchHold(f.state.dir);
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("toodo:chat:1", "WAIT_DONE 1 1 owner hi");
  await supervisor.flush();
  const handoff = handed(f);
  expect(handoff).toContain("LAUNCH_QUEUE held launches are still waiting");
  expect(handoff).toContain("held-lane");
});
