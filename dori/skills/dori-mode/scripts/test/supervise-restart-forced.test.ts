import { expect, test } from "bun:test";
import { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Supervisor } from "../src/supervise.ts";
import { childWork } from "../src/supervise-lead-lifecycle.ts";
import { Waits } from "../src/waits.ts";
import { pendingLeadRestart, requestLeadRestart } from "../src/lead-restart.ts";
import { readJournal } from "./fakes.ts";
import { POINTER_PREFIX } from "../src/supervise-push.ts";
import { recordReported } from "../src/lane-outcomes.ts";
import { fixture, isLaunch, isTyped, restartStarts, TAKE_FIRST, taken, lifecycle, restarted, quiet } from "./supervise-fixture.ts";

test("a forced restart takes a warm idle lead without traffic and applies model and thinking", async () => {
  const f = fixture();
  requestLeadRestart(f.deps.config, f.clock.now(), "test/forced", "high");
  const supervisor = new Supervisor(f.deps);
  await supervisor.flush();
  expect(f.calls.filter((call) => isTyped(call)).map((call) => call[5])).toContain("/model test/forced");
  expect(f.calls.filter((call) => isTyped(call)).map((call) => call[5])).toContain("/thinking high");
  expect(restartStarts(f)).toHaveLength(1);
  expect(pendingLeadRestart(f.state.dir)).toBeUndefined();
  expect(readJournal(f.state.dir).models).toEqual([{ model: "test/forced", thinking: "high" }]);
  await supervisor.flush();
  expect(restartStarts(f)).toHaveLength(1);
});

test.each(["working", "blocked", "unknown"])("a forced restart waits for a %s lead while events still deliver warm", async (status) => {
  const f = fixture();
  f.pane.agent_status = status;
  const request = requestLeadRestart(f.deps.config, f.clock.now(), "test/forced");
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("queued", "INBOUND queued");
  await supervisor.flush();
  expect(f.log()).toEqual([{ id: "queued", line: "INBOUND queued" }]);
  expect(f.calls.some((call) => call[0] === "kill" || isLaunch(call))).toBe(false);
  expect(pendingLeadRestart(f.state.dir)?.id).toBe(request.id);
  f.pane.agent_status = "idle";
  await new Supervisor(f.deps).flush();
  expect(f.calls).toContainEqual(["hc", "--json", "send", "t1", "--", "/model test/forced"]);
  expect(pendingLeadRestart(f.state.dir)).toBeUndefined();
});

test("a bare forced restart takes the supervisor's reloaded config and preserves a newer request arriving at startup", async () => {
  const f = fixture();
  const supervisor = new Supervisor(f.deps);
  // config.json was edited and reloaded: a request without --model or --thinking restarts on the live config.
  Object.assign(f.deps.config, { leadModel: "edited/model", leadThinking: "medium" });
  requestLeadRestart(f.deps.config, f.clock.now());
  f.onWait(async () => {
    f.onWait(async () => {});
    requestLeadRestart(f.deps.config, f.clock.now(), "newer/model", "high");
    f.pane.agent_status = "working";
  });
  await supervisor.flush();
  expect(f.calls).toContainEqual(["hc", "--json", "send", "t1", "--", "/model edited/model"]);
  expect(f.calls).toContainEqual(["hc", "--json", "send", "t1", "--", "/thinking medium"]);
  expect(pendingLeadRestart(f.state.dir)?.models[0]?.model).toBe("newer/model");
});

test.each([false, true])("a durable wait wakes a cold=%s lead through normal delivery", async (cold) => {
  const f = fixture();
  if (cold) f.cold();
  const file = join(f.state.dir, "ready");
  writeFileSync(file, "");
  new Waits(f.state.dir).register({ key: "release", until: `file ${file}`, note: "tell owner", cwd: f.state.dir }, f.clock.now());
  const supervisor = new Supervisor(f.deps);
  await new Waits(f.state.dir).tick(f.clock.now, f.deps.run, (id, line) => supervisor.enqueue(id, line));
  await supervisor.flush();
  expect(f.log().map((event) => event.line)).toEqual(["WAIT_DONE release tell owner"]);
  expect(restartStarts(f)).toHaveLength(cold ? 1 : 0);
});

test.each([false, true])("a close after a taken and reported claim wakes the lead at once, restart=%s between them", async (restart) => {
  const f = fixture();
  const pointers = () => f.calls.filter((call) => isTyped(call) && (call[5] ?? "").startsWith(POINTER_PREFIX)).length;
  let supervisor = new Supervisor(f.deps);
  supervisor.enqueue("done-claim:alpha:1", "LANE_DONE_CLAIMED alpha w:p1 proof");
  await supervisor.flush();
  expect(taken(f)).toEqual(["done-claim:alpha:1\tLANE_DONE_CLAIMED alpha w:p1 proof"]);
  recordReported(f.state.dir, "alpha", f.clock.now());
  const before = pointers();
  if (restart) supervisor = new Supervisor(f.deps);
  // No other traffic: only the close can wake the lead (the lead's Toodo cleanup waits on it).
  f.clock.at += 5 * 60_000;
  supervisor.enqueue("lane-closed:alpha", "LANE_CLOSED alpha closed seen-claim https://x");
  await supervisor.flush();
  expect(pointers()).toBe(before + 1);
  expect(taken(f)).toEqual(["lane-closed:alpha\tLANE_CLOSED alpha closed seen-claim https://x"]);
});

test("a lead's own child work is read from its newest session-lifecycle entry; monitors and deliveries are not its children", () => {
  const f = fixture();
  const at = f.clock.now();
  writeFileSync(f.file, lifecycle(0, at, [{ source: "terminal-monitors", activeCount: 1 }, { source: "delivery:senpi-task.send-outcome", activeCount: 2 }]));
  expect(childWork(f.file)).toBeUndefined();
  appendFileSync(f.file, lifecycle(2, at, [{ source: "senpi-codemode", activeCount: 1 }, { source: "terminal-monitors", activeCount: 1 }]));
  expect(childWork(f.file)).toEqual({ children: 2, background: 1, questions: 0, since: at });
  appendFileSync(f.file, JSON.stringify({ type: "message", message: { role: "assistant", content: [] } }) + "\n");
  expect(childWork(f.file)?.children).toBe(2);
  appendFileSync(f.file, lifecycle(0, at + 1));
  expect(childWork(f.file)).toBeUndefined();
});

test("a lead-restart request waits while the idle lead waits on its own child, and applies once the child is done", async () => {
  const f = fixture();
  writeFileSync(f.file, lifecycle(1, f.clock.now()));
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  const request = requestLeadRestart(f.deps.config, f.clock.now(), "test/forced");
  const supervisor = new Supervisor(f.deps);
  const lines = await quiet(async () => {
    supervisor.enqueue("child-running", "INBOUND child-running");
    await supervisor.flush();
    await supervisor.flush();
  });
  expect(restarted(f)).toEqual([]);
  expect(f.log().map((event) => event.id)).toEqual(["child-running"]);
  expect(pendingLeadRestart(f.state.dir)?.id).toBe(request.id);
  expect(lines.filter((line) => line.startsWith(`LEAD_RESTART_DEFERRED request ${request.id}`))).toHaveLength(1);
  appendFileSync(f.file, lifecycle(0, f.clock.now()));
  const after = await quiet(() => supervisor.flush());
  expect(f.calls).toContainEqual(["hc", "--json", "send", "t1", "--", "/model test/forced"]);
  expect(pendingLeadRestart(f.state.dir)).toBeUndefined();
  expect(after.filter((line) => line.startsWith(`LEAD_RESTART_TRIGGER request dori lead-restart ${request.id}`))).toHaveLength(1);
});

test.each([[59, false], [60, true]] as const)("a child wait of %s min against leadChildWaitMaxMin 60 lets the request through=%s", async (minutes, restart) => {
  const f = fixture();
  writeFileSync(f.file, lifecycle(1, f.clock.now() - minutes * 60_000));
  requestLeadRestart(f.deps.config, f.clock.now(), "test/forced");
  const lines = await quiet(() => new Supervisor(f.deps).flush());
  expect(restartStarts(f)).toHaveLength(restart ? 1 : 0);
  expect(lines.some((line) => line.startsWith("LEAD_CHILD_WAIT_EXPIRED request"))).toBe(restart);
  expect(lines.some((line) => line.startsWith("LEAD_RESTART_DEFERRED request"))).toBe(!restart);
});

test.each([true, false])("a stale idle lead with a running child=%s takes the event in place instead of a cold start", async (child) => {
  const f = fixture();
  writeFileSync(f.file, child ? lifecycle(1, f.clock.now()) : lifecycle(0, f.clock.now()));
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  f.cold();
  const lines = await quiet(async () => {
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("stale", "WAIT_DONE stale");
    await supervisor.flush();
  });
  expect(restartStarts(f)).toHaveLength(child ? 0 : 1);
  expect(f.log().map((event) => event.id)).toEqual(["stale"]);
  expect(lines.some((line) => line.startsWith("LEAD_RESTART_DEFERRED stale idle 5 min"))).toBe(child);
  expect(lines.some((line) => line.startsWith("LEAD_RESTART_TRIGGER stale idle 5 min (past cacheTtlMin 5)"))).toBe(!child);
});

test.each([
  "not json\n",
  '{"message":{"role":"toolResult"}}\n',
  '{"message":{"usage":{"totalTokens":"200000"}}}\n',
  '{"message":{"usage":null}}\n',
  '{"message":{"usage":{"totalTokens":-1}}}\n',
])("unreadable usage is under-cap for a stale lead with a wait: %s", async (text) => {
  // Under-cap: the stale restart is named stale, never context-cap.
  const f = fixture();
  new Waits(f.state.dir).register({ key: "release", until: "file absent", note: "tell owner", cwd: f.state.dir }, f.clock.now());
  writeFileSync(f.file, text);
  utimesSync(f.file, f.clock.now() / 1000, f.clock.now() / 1000);
  f.cold();
  const lines = await quiet(async () => {
    const supervisor = new Supervisor(f.deps);
    supervisor.enqueue("unreadable", "WAIT_DONE owner");
    await supervisor.flush();
  });
  expect(restartStarts(f)).toHaveLength(1);
  expect(lines.some((line) => line.startsWith("LEAD_RESTART_TRIGGER stale "))).toBe(true);
  expect(lines.some((line) => line.startsWith("LEAD_RESTART_TRIGGER context-cap "))).toBe(false);
});

test.each(["paused", "done-claimed", "not-done", "closed"] as const)("a %s lane does not retain a stale lead", async (status) => {
  const f = fixture();
  await f.deps.registry.write({
    key: "inactive", title: "Inactive lane", thread: "discord:1/2", brief: "/brief",
    done: 'command ["true"]', openedAt: "2026-10-19T00:00:00Z", status,
  });
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("inactive-lane", "WAIT_DONE owner");
  await supervisor.flush();
  expect(restartStarts(f)).toHaveLength(1);
});

test("an expired but working lead receives an append and is never stopped", async () => {
  const f = fixture();
  f.cold();
  f.pane.agent_status = "working";
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("working", "INBOUND working");
  await supervisor.flush();
  expect(f.log().map((event) => event.id)).toEqual(["working"]);
  expect(f.calls.some((call) => call[0] === "kill" || isLaunch(call))).toBe(false);
});

test("events arriving during restart stay queued and follow the prompt handoff exactly once", async () => {
  const f = fixture();
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("first", "WAIT_DONE first");
  f.onWait(async () => {
    supervisor.enqueue("second", "WAIT_DONE second");
    f.pane.agent_status = "working";
  });
  await Promise.all([supervisor.flush(), supervisor.flush()]);
  expect(f.log().map((event) => event.id)).toEqual(["first", "second"]);
  // Neither is inline (not owner messages): the new lead's first take prints each exactly once.
  expect(f.prompt()).toContain(TAKE_FIRST);
  expect(f.prompt()).not.toContain('"id":"first"');
  expect(f.prompt()).not.toContain('"id":"second"');
  expect(restartStarts(f)).toHaveLength(1);
  expect(taken(f)).toEqual(["first\tWAIT_DONE first", "second\tWAIT_DONE second"]);
  expect(taken(f)).toEqual(["INBOX_EMPTY"]);
});
