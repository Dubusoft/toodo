import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { askingLine, REPORTED_QUESTION } from "../src/ask-user.ts";
import { eventClass } from "../src/event-policy.ts";
import { openLaneReports } from "../src/lane-report-store.ts";
import type { RecoveryLane } from "../src/recover.ts";
import { type Lane, withStatus } from "../src/registry.ts";
import { RunnerHub } from "../src/runner/hub.ts";
import { openRunnerJournal } from "../src/runner/serve.ts";
import { laneEventReader } from "../src/supervise-hub.ts";
import { collectStatus, statusText } from "../src/status.ts";
import { queueLaneMessage, openLaneMessages } from "../src/lane-messages.ts";
import { acceptLaneEvent, LaneActivities, type LaneHubDeps, reconcileInventory } from "../src/runner/lanes-hub.ts";
import { laneActivityPass } from "../src/runner/lanes.ts";
import {
  LANE_ACTIVITY_FEATURE, LANE_QUESTION_CLOSED_FEATURE, LANE_QUESTION_TIMEOUT_FEATURE, LANE_SESSION_FEATURE,
  type RunnerControlBodies,
} from "../src/runner/protocol.ts";
import { decisionTargetOf, type OwnerDecision, readDecisions, updateDecisions } from "../src/decision-store.ts";
import { LANE_QUESTION_TOOL_DOC } from "../src/runner/decision-text.ts";
import { statusPanelPass } from "../src/status-panel.ts";
import { type AnyRunnerEvent, LANE_ASKING_FEATURE, PROTO, runnerControl, type RunnerEventType } from "../src/runner/protocol.ts";
import { RunnerUnavailable } from "../src/runner/call.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const T0 = 1_800_000_000_000;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const setup = async (extra: Partial<Lane> = {}) => {
  const s = withState();
  cleanups.push(s.done);
  const clock = fakeClock(T0);
  const deps = depsFor(newWorld(), clock, s.dir);
  const lane = {
    key: "lane-a", title: "lane a", thread: "none", brief: join(s.dir, "brief.md"), done: "command [\"true\"]",
    openedAt: new Date(T0).toISOString(), machine: "worker-a", runner: "worker-a", status: "working", pane: "p1", tab: "t1", ...extra,
  } as unknown as Lane;
  await deps.registry.write(lane);
  const store = openLaneReports(deps.config);
  cleanups.push(() => { store.close(); });
  const emitted: [string, string][] = [];
  const recovers: string[] = [];
  const hub: LaneHubDeps = {
    stateDir: s.dir, registry: deps.registry, reports: () => store, now: clock.now,
    prepareRecovery: async (_label, key) => ({ cmdId: `recover:${key}:${clock.now()}`, notes: [] }),
    emit: (id, line) => { emitted.push([id, line]); }, recover: (label, key) => { recovers.push(`${label}/${key}`); return 1; },
  };
  let seq = 0;
  const event = (type: RunnerEventType, body: object): AnyRunnerEvent => ({ v: 1, runner: "worker-a", gen: 1, epoch: 1, seq: ++seq, type, body }) as unknown as AnyRunnerEvent;
  const read = async () => (await deps.registry.read("lane-a")) as RecoveryLane | undefined;
  return { deps, hub, emitted, recovers, event, read };
};

test("only an opted-in connection gets changed lines and a paused lane releases its observer", async () => {
  const key = "lane-a";
  const record = {
    key, pane: "p1", tab: "", cwd: "/work", tokenHash: "", profile: "", mode: "", model: "", startedAt: T0, hcInstance: "hc",
  };
  const frames: RunnerControlBodies["lane.activity"][] = [];
  const released: string[] = [];
  let status = "working";
  let latest = { doing: "writing", text: "First", at: T0 };
  const client = {
    connected: true, activity: undefined as ((body: RunnerControlBodies["lane.activity"]) => boolean) | undefined,
  };
  const pass = laneActivityPass({
    client, now: () => T0, signal: new AbortController().signal, publish: () => {},
    lanes: {
      records: () => ({ [key]: { ...record, notice: { status } } }),
      activitySessions: async () => new Map([[key, "session"]]),
      sampleQuestions: () => {},
    },
    watch: {
      activity: () => latest, questions: () => new Map(), takeClosed: () => new Map(), modelStop: () => undefined,
      release: (id) => { released.push(id); },
    },
  });
  await pass();
  await pass();
  expect(frames).toEqual([]);
  client.activity = (body) => { frames.push(body); return true; };
  await pass();
  await pass();
  latest = { ...latest, at: T0 + 1 };
  await pass();
  latest = { ...latest, text: "Second" };
  await pass();
  status = "paused";
  latest = { ...latest, text: "Paused" };
  await pass();
  expect(frames.map(({ key, text }) => [key, text])).toEqual([[key, "First"], [key, "Second"]]);
  expect(released).toEqual(["session"]);
});

test("only the owner's live activity wakes quiet panels, without writing the registry", async () => {
  const { deps, hub, read } = await setup();
  const activities = new LaneActivities();
  const tokenFile = join(hub.stateDir, "test-token");
  writeFileSync(tokenFile, "test");
  const pushed: unknown[] = [];
  const pass = statusPanelPass({
    endpoint: { url: "http://example.test", tokenFile }, now: hub.now, status: () => collectStatus(deps),
    quota: async () => ({ results: [], text: "" }), cachedQuota: () => undefined, screen: async () => ({ text: "" }),
    activities: async () => activities.snapshot(await deps.registry.open()),
    fetch: async (_, init) => {
      if (typeof init.body === "string") pushed.push(JSON.parse(init.body).lanes[0].activity);
      return Response.json({ watchers: 0 });
    },
  });
  const before = await read();
  const item = { doing: "editing", text: "Update settings", at: T0 };
  const body = { key: "lane-a", ...item };
  await pass();
  await activities.accept(deps.registry, "worker-b", body);
  await pass();
  expect(pushed).toEqual([undefined]);
  await activities.accept(deps.registry, "worker-a", body);
  await pass();
  await pass();
  expect(await read()).toEqual(before);
  await deps.registry.patch("lane-a", { status: "paused" });
  await pass();
  expect(pushed).toEqual([undefined, item, undefined]);
  await activities.accept(deps.registry, "worker-a", body);
  await deps.registry.patch("lane-a", { status: "working" });
  expect(activities.snapshot(await deps.registry.open()).size).toBe(0);
});

test("P1: the owner's lane.started after a hello recovery clears recoveryPending", async () => {
  const t = await setup({ recoveryPreviousPane: "p0", recoveryExhausted: true } as Partial<Lane>);
  await reconcileInventory(t.hub, "worker-a", []);
  expect(t.recovers).toEqual(["worker-a/lane-a"]);
  expect((await t.read())?.recoveryPending).toBe(true);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p2", tab: "t2", session: "" }));
  const lane = await t.read();
  expect(lane?.pane).toBe("p2");
  expect(lane?.tab).toBe("t2");
  expect(lane?.recoveryPending).toBeUndefined();
  expect(lane?.recoveryPreviousPane).toBeUndefined();
  expect(lane?.recoveryExhausted).toBeUndefined();
});

test.each(["preparation", "capability"])("one hello %s refusal leaves fields untouched and still dispatches the next owned lane", async (failure) => {
  const t = await setup({ recoveryAfter: 7, recoveryPreviousPane: "old", recoveryExhausted: true } as Partial<Lane>);
  const before = (await t.read())!;
  await t.deps.registry.write({ ...before, key: "lane-b", pane: "pb" });
  const notified: string[] = [], prepared: string[] = [], dispatched: string[] = [];
  let id = 0;
  const refusal = failure === "capability"
    ? new RunnerUnavailable("worker-a", "disconnected", "no admitted connection for lane.recover")
    : new Error("LANE_FILE_READ_FAILED lane-a: cannot read attachment");
  await reconcileInventory({ ...t.hub, newFileRunId: () => `run-${++id}`,
    registry: { read: t.deps.registry.read.bind(t.deps.registry), update: t.deps.registry.update.bind(t.deps.registry),
      open: async () => [(await t.deps.registry.read("lane-a"))!, (await t.deps.registry.read("lane-b"))!],
    },
    notify: (_label, lane) => { notified.push(lane.key); },
    prepareRecovery: async (_label, key) => {
      prepared.push(key);
      if (key === "lane-a") throw refusal;
      return { cmdId: `recover:${key}:1`, notes: [] };
    },
    recover: (_label, key, body) => {
      dispatched.push(key);
      expect(body).toEqual({ cmdId: "recover:lane-b:1", notes: [] });
      return 1;
    },
  }, "worker-a", []);
  expect(notified).toEqual(["lane-a", "lane-b"]);
  expect(prepared).toEqual(["lane-a", "lane-b"]);
  expect(dispatched).toEqual(["lane-b"]);
  expect(await t.read()).toEqual(before);
  expect(t.emitted).toEqual([["lane-recover-refused:worker-a:lane-a:run-1", refusal.message]]);
  expect((await t.deps.registry.read("lane-b"))?.recoveryPending).toBe(true);
});

test.each([false, true])("a final hello gate refusal restores only its proposal; newer pending writer = %s", async (newer) => {
  const t = await setup({ recoveryAfter: 3, recoveryPreviousPane: "prior" });
  const before = (await t.read())!;
  let dispatched = false;
  const pending = { id: "00000000-0000-4000-8000-000000000099", requiredReport: false };
  await reconcileInventory({ ...t.hub, newFileRunId: () => "proposal", journalHead: () => 10,
    registry: { read: t.deps.registry.read.bind(t.deps.registry), open: t.deps.registry.open.bind(t.deps.registry),
      update: async (key, mutate) => {
        if (dispatched && newer) await t.deps.registry.patch(key, { pendingFileRun: pending, title: "newer writer" });
        return t.deps.registry.update(key, mutate);
      },
    },
    recover: () => {
      dispatched = true;
      throw new RunnerUnavailable("worker-a", "outdated", "changed gate");
    },
  }, "worker-a", []);
  const after = await t.read();
  if (newer) expect(after).toMatchObject({ pendingFileRun: pending, title: "newer writer", recoveryAfter: 10 });
  else expect(after).toMatchObject({ recoveryAfter: before.recoveryAfter, recoveryPreviousPane: before.recoveryPreviousPane });
  expect(after?.recoveryPending).toBe(newer ? true : undefined);
  expect(t.emitted[0]?.[0]).toBe("lane-recover-refused:worker-a:lane-a:proposal");
});

test("managed started events accept only current/pending runs even when the pane id is reused", async () => {
  const active = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
  const pending = { ...active, id: "00000000-0000-4000-8000-000000000002" };
  const t = await setup({ fileRun: active, pendingFileRun: pending, recoveryPending: true });
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p1", tab: "t1", session: "", fileRun: { ...active, id: "00000000-0000-4000-8000-000000000003" } }));
  expect((await t.read())?.pendingFileRun).toEqual(pending);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p1", tab: "t1", session: "", fileRun: active }));
  expect((await t.read())?.fileRun).toEqual(active);
  expect((await t.read())?.pendingFileRun).toBeUndefined();
});

test("a re-adopted lane with no file run takes the run its runner's start carries in its own pane, and only there", async () => {
  const run = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
  const t = await setup();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p2", tab: "t1", session: "", fileRun: run }));
  expect((await t.read())?.fileRun).toBeUndefined();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p1", tab: "t1", session: "", fileRun: run }));
  expect(await t.read()).toMatchObject({ pane: "p1", fileRun: run });
});

test.each(["recover", "lane-start"])("failed %s results restore only their matching proposal and survive registry reload", async (prefix) => {
  const active = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
  const pending = { ...active, id: "00000000-0000-4000-8000-000000000002" };
  const t = await setup({ fileRun: active, pendingFileRun: pending, recoveryPending: true, recoveryAfter: 10 });
  const prior = { recoveryAfter: 3, recoveryPreviousPane: "prior", recoveryExhausted: true };
  const cmdId = `${prefix}:lane-a:7`;
  await t.deps.registry.patch<RecoveryLane>("lane-a", { fileProposal: { cmdId, runId: pending.id, prior } });
  await acceptLaneEvent(t.hub, "worker-a", t.event("cmd.result", { cmdId: `${prefix}:lane-a:6`, cmdSeq: 1, state: "failed", detail: "old failure" }), 11);
  expect((await t.read())?.pendingFileRun).toEqual(pending);
  await acceptLaneEvent(t.hub, "worker-a", t.event("cmd.result", { cmdId, cmdSeq: 2, state: "failed", detail: "failed" }), 12);
  expect(await t.read()).toMatchObject({ fileRun: active, pane: "p1", ...prior });
  expect((await t.read())?.pendingFileRun).toBeUndefined();
  expect((await t.read())?.recoveryPending).toBeUndefined();
  expect((await t.read())?.fileProposal).toBeUndefined();
});

test("a failed result cannot retire a newer pending run even if the command metadata is stale", async () => {
  const pending = { id: "00000000-0000-4000-8000-000000000002", requiredReport: false };
  const t = await setup({ pendingFileRun: pending, recoveryPending: true });
  await t.deps.registry.patch<RecoveryLane>("lane-a", { fileProposal: { cmdId: "recover:lane-a:7", runId: "older-run", prior: {} } });
  await acceptLaneEvent(t.hub, "worker-a", t.event("cmd.result", { cmdId: "recover:lane-a:7", cmdSeq: 1, state: "failed", detail: "failed" }), 12);
  expect(await t.read()).toMatchObject({ pendingFileRun: pending, recoveryPending: true });
});

test("the longest runner refusal leaf is preserved in full after whitespace collapse", async () => {
  const t = await setup();
  const leaf = "LANE_FILES_SANDBOX_OLD lane-a: sandboxCheck succeeded without DORI_LANE_FILES=1; run dori runner update and refresh the maintained lane-sandbox wrapper, or update the configured custom wrapper to grant own-key .files read-only and .out read-write and print DORI_LANE_FILES=1 after its successful --check; then retry";
  await acceptLaneEvent(t.hub, "worker-a", t.event("cmd.result", {
    cmdId: "recover:lane-a:1", cmdSeq: 1, state: "failed", detail: `RUNNER_CMD_FAILED\n${leaf}`,
  }));
  expect(t.emitted[0]?.[1]).toBe(`RUNNER_RECOVER_FAILED lane-a runner=worker-a RUNNER_CMD_FAILED ${leaf}; the lane was not recovered: fix the runner and let it reconnect, or dori close lane-a --cancelled --reason TEXT and launch again`);
});

test("P3: a lane with no pane yet (its lane.start still queued) is not recovered by the hello", async () => {
  const t = await setup({ pane: undefined, tab: undefined });
  await reconcileInventory(t.hub, "worker-a", []);
  expect(t.recovers).toEqual([]);
  expect((await t.read())?.recoveryPending).toBeUndefined();
  expect(t.emitted).toEqual([]);
});

test("P2: the owner's lane.state dead raises one urgent RUNNER_LANE_DEAD; working and idle raise nothing", async () => {
  const t = await setup();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.state", { key: "lane-a", status: "working", pane: "p1" }));
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.state", { key: "lane-a", status: "idle", pane: "p1" }));
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.state", { key: "lane-a", status: "dead", pane: "p1" }));
  expect(t.emitted).toEqual([["runner-lane-dead:worker-a:3", expect.stringMatching(/^RUNNER_LANE_DEAD lane-a runner=worker-a pane=p1 .*dori close lane-a --cancelled --reason TEXT/)]]);
  expect(eventClass(t.emitted[0]?.[1] ?? "")).toBe("lead-urgent");
});

test("a lane.asking frame with the old prefix from an older runner is rebuilt into one new-format line", async () => {
  const t = await setup();
  const old = "LANE_ASKING lane-a waits on an on-screen question, not dori report: Pick a region | options: seoul / tokyo";
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.asking", { key: "lane-a", text: old }));
  expect(t.emitted).toEqual([
    ["runner-lane-asking:worker-a:1", "LANE_ASKING lane-a waits on an on-screen question (the owner sees it in the lane panel; do not dismiss or re-ask it): Pick a region | options: seoul / tokyo | answer: dori lane answer lane-a --option N (from 1) or --text TEXT"],
  ]);
});

test.each([
  { name: "a closed lane", extra: { closedAt: new Date(T0).toISOString() }, pane: "p1" },
  { name: "a lane with a launch reservation", extra: { launchReservation: "tok" }, pane: "p1" },
  { name: "a lane with a recovery under way", extra: { recoveryPending: true }, pane: "p1" },
  { name: "a pane the lane has left", extra: {}, pane: "p0" },
])("a replayed lane.state dead about $name raises nothing", async ({ extra, pane }) => {
  const t = await setup(extra as Partial<Lane>);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.state", { key: "lane-a", status: "dead", pane, reason: "agent-gone" }));
  expect(t.emitted).toEqual([]);
});

test("RUNNER_LANE_DEAD is raised once per lane and pane until the lane is seen alive there or starts again", async () => {
  const t = await setup();
  const dead = (pane: string) => t.event("lane.state", { key: "lane-a", status: "dead", pane, reason: "agent-gone" });
  await acceptLaneEvent(t.hub, "worker-a", dead("p1"));
  await acceptLaneEvent(t.hub, "worker-a", dead("p1"));
  expect(t.emitted.map(([id]) => id)).toEqual(["runner-lane-dead:worker-a:1"]);
  expect((await t.read())?.deadAlertPane).toBe("p1");
  // missing is not alive: the alert stays held.
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.state", { key: "lane-a", status: "missing", pane: "p1", reason: "pane-missing" }));
  await acceptLaneEvent(t.hub, "worker-a", dead("p1"));
  expect(t.emitted).toHaveLength(1);
  // Alive again on p1, then dead: a new alert.
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.state", { key: "lane-a", status: "idle", pane: "p1" }));
  expect((await t.read())?.deadAlertPane).toBeUndefined();
  await acceptLaneEvent(t.hub, "worker-a", dead("p1"));
  expect(t.emitted.map(([id]) => id)).toEqual(["runner-lane-dead:worker-a:1", "runner-lane-dead:worker-a:6"]);
  // A fresh start clears it too, and its pane's dead is raised.
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p1", tab: "t1", session: "" }));
  expect((await t.read())?.deadAlertPane).toBeUndefined();
  await acceptLaneEvent(t.hub, "worker-a", dead("p1"));
  expect(t.emitted).toHaveLength(3);
});

test("the owner's lane.state dead carries the runner's reason into RUNNER_LANE_DEAD", async () => {
  const t = await setup();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.state", { key: "lane-a", status: "dead", pane: "p1", reason: "pane-missing" }));
  expect(t.emitted[0]?.[1]).toStartWith("RUNNER_LANE_DEAD lane-a runner=worker-a pane=p1 reason=pane-missing ");
});

test("the owner's lane.ack acks the addressed lane message; a wrong lane's or unknown id is LANE_ACK_FAILED; a forged ack changes nothing", async () => {
  const t = await setup();
  const messages = openLaneMessages(t.deps.config);
  cleanups.push(() => { messages.close(); });
  queueLaneMessage(messages, T0, { id: "m1", lane: "lane-a", subject: "s", text: "t" });
  queueLaneMessage(messages, T0, { id: "m2", lane: "lane-b", subject: "s", text: "t" });
  const hub = { ...t.hub, messages: () => messages };
  await acceptLaneEvent(hub, "worker-a", t.event("lane.ack", { key: "lane-a", id: "m1" }));
  expect(messages.get("m1")?.state).toBe("acked");
  await acceptLaneEvent(hub, "worker-a", t.event("lane.ack", { key: "lane-a", id: "m2" }));
  await acceptLaneEvent(hub, "worker-a", t.event("lane.ack", { key: "lane-a", id: "nope" }));
  expect(messages.get("m2")?.state).toBe("queued");
  expect(t.emitted.map(([id]) => id)).toEqual(["lane-ack-failed:worker-a:2", "lane-ack-failed:worker-a:3"]);
  expect(t.emitted[0]?.[1]).toStartWith("LANE_ACK_FAILED lane-a m2 ");
  await acceptLaneEvent(hub, "worker-b", t.event("lane.ack", { key: "lane-a", id: "m1" }));
  expect(t.emitted[2]?.[1]).toStartWith("RUNNER_FORGED_EVENT runner=worker-b key=lane-a type=lane.ack");
});

test("an event for a key the registry has no lane for is LANE_ORPHAN once per runner and key and stores nothing", async () => {
  const t = await setup();
  const store = openLaneReports(t.deps.config);
  cleanups.push(() => { store.close(); });
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.report", { key: "ghost", kind: "done", text: "finished" }));
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.state", { key: "ghost", status: "working", pane: "p9" }));
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.report", { key: "ghost", kind: "done", text: "again" }));
  expect(t.emitted.map(([id]) => id)).toEqual(["lane-orphan:worker-a:ghost", "lane-orphan:worker-a:ghost", "lane-orphan:worker-a:ghost"]);
  expect(t.emitted[0]?.[1]).toStartWith("LANE_ORPHAN ghost runner=worker-a ");
  expect(t.emitted[0]?.[1]).not.toContain("dori adopt");
  expect(t.emitted[1]?.[1]).toContain("dori adopt ghost --machine worker-a --pane p9");
  expect(store.list()).toEqual([]);
  expect(await t.deps.registry.read("ghost")).toBeNull();
});

test("an event for a lane another runner owns is still RUNNER_FORGED_EVENT", async () => {
  const t = await setup();
  await acceptLaneEvent(t.hub, "worker-b", t.event("lane.report", { key: "lane-a", kind: "done", text: "x" }));
  await acceptLaneEvent(t.hub, "worker-b", t.event("lane.state", { key: "lane-a", status: "idle" }));
  expect(t.emitted.map(([, line]) => line)).toEqual([
    "RUNNER_FORGED_EVENT runner=worker-b key=lane-a type=lane.report owner=worker-a",
    "RUNNER_FORGED_EVENT runner=worker-b key=lane-a type=lane.state owner=worker-a",
  ]);
});

test("the hello calls LaneHubDeps.notify for every lane the runner owns, and only those", async () => {
  const t = await setup();
  const notified: [string, string][] = [];
  await reconcileInventory({ ...t.hub, notify: (label, lane) => { notified.push([label, lane.key]); } }, "worker-a", [{ key: "lane-a", pane: "pa", tab: "ta" }]);
  expect(notified).toEqual([["worker-a", "lane-a"]]);
});

test.each([false, true])("journaled questions follow the admitted runner's clear capability: %s", async (supports) => {
  const t = await setup();
  const { stateDir, now } = t.hub;
  const journal = openRunnerJournal(stateDir, now);
  const hub = new RunnerHub({ stateDir, now, monotonic: now, epoch: 1, commit: journal.commit });
  cleanups.unshift(() => { hub.close(); journal.close(); });
  const drain = laneEventReader(stateDir, t.hub);
  const head = { runner: "worker-a", gen: 1, epoch: 1 };
  const hello = hub.hello(runnerControl(head, "hello", {
    label: head.runner, gen: 1, proto: PROTO, hostId: "host", cmdAck: 0,
    features: supports ? [LANE_ASKING_FEATURE, LANE_ACTIVITY_FEATURE, LANE_QUESTION_CLOSED_FEATURE,
      LANE_QUESTION_TIMEOUT_FEATURE, LANE_SESSION_FEATURE] : [],
  }));
  expect(hello.ok && hello.reply.body.trackAsking).toBe(supports ? true : undefined);
  expect(hello.ok && hello.reply.body.questionClosed).toBe(supports ? true : undefined);
  expect(hello.ok && hello.reply.body.questionTimedOut).toBe(supports ? true : undefined);
  expect(hello.ok && hello.reply.body.laneSession).toBe(supports ? true : undefined);
  expect(hello.ok && hello.reply.body.trackActivity).toBe(supports ? true : undefined);
  hub.heartbeat(runnerControl(head, "heartbeat", {}));
  const ask = () => hub.receive(t.event("lane.asking", { key: "lane-a", text: "Proceed?" }));
  ask();
  await drain();
  expect((await collectStatus(t.deps)).lanes.map((lane) => lane.asking)).toEqual([supports ? true : undefined]);
  expect(t.emitted).toHaveLength(1);
  hub.receive(t.event("lane.progress", { key: "lane-a", askingCleared: true }));
  await drain();
  expect((await t.read())?.asking).toBeUndefined();
  expect(t.emitted).toHaveLength(1);
  ask();
  hub.receive(t.event("lane.started", { key: "lane-a", pane: "p1", tab: "t1", session: "" }));
  await drain();
  expect((await t.read())?.asking).toBeUndefined();
  ask();
  await drain();
  const lane = await t.read();
  if (!lane) throw new Error("missing lane");
  expect(lane.asking).toBe(supports ? true : undefined);
  expect(withStatus(lane, "closed", "finished", new Date(T0).toISOString()).asking).toBeUndefined();
});

test("a reported question tracks the wait without a second urgent lead obligation", async () => {
  const t = await setup();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.asking", { key: "lane-a", text: REPORTED_QUESTION, tracked: true }));
  expect((await t.read())?.asking).toBe(true);
  expect(t.emitted.map(([, line]) => eventClass(line))).toEqual(["lead-digest"]);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.progress", { key: "lane-a", askingCleared: true, tracked: true }));
  expect((await t.read())?.asking).toBeUndefined();
});

/** A hub whose lane-a waits on the owner's answer to its question tool question "Where?" (d1). */
const askedWhere = async () => {
  const t = await setup();
  const lane = await t.read();
  if (!lane) throw new Error("missing lane");
  const decision = {
    id: "d1", state: "open", source: "lane", lane: "lane-a", channel: "toodo", question: "Where?", options: ["East", "West"], recommend: 1,
    reason: "", waiting: "w", blocking: true, openedAt: T0, target: decisionTargetOf(lane), doc: LANE_QUESTION_TOOL_DOC,
  } as unknown as OwnerDecision;
  updateDecisions(t.hub.stateDir, () => ({ file: { nextSeq: 2, decisions: [decision] }, result: undefined }));
  return t;
};

test("a question that timed out in the lane is marked apart from one closed there", async () => {
  const t = await askedWhere();
  const progress = (body: { questionTimedOut?: string[]; questionClosed?: string[] }) =>
    acceptLaneEvent(t.hub, "worker-a", t.event("lane.progress", { key: "lane-a", ...body }));
  await progress({ questionTimedOut: ["When?"] });
  expect(readDecisions(t.hub.stateDir).decisions[0]?.timedOutInLane).toBeUndefined();
  await progress({ questionTimedOut: ["Where?"] });
  expect(readDecisions(t.hub.stateDir).decisions[0]).toMatchObject({ state: "open", timedOutInLane: T0 });
  expect(readDecisions(t.hub.stateDir).decisions[0]?.closedInLane).toBeUndefined();
  await progress({ questionClosed: ["Where?"] });
  expect(readDecisions(t.hub.stateDir).decisions[0]?.closedInLane).toBe(T0);
});

test("a question closed in the lane marks its waiting form for closing, and nothing for another question", async () => {
  const t = await askedWhere();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.progress", { key: "lane-a", questionClosed: ["When?"] }));
  expect(readDecisions(t.hub.stateDir).decisions[0]?.closedInLane).toBeUndefined();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.progress", { key: "lane-a", questionClosed: ["Where?"] }));
  expect(readDecisions(t.hub.stateDir).decisions[0]?.closedInLane).toBe(T0);
  expect(readDecisions(t.hub.stateDir).decisions[0]?.timedOutInLane).toBeUndefined();
  expect(t.emitted).toEqual([]);
});

test("the owning runner's omo session is stored on its open lane, and nothing for another runner or a closed lane", async () => {
  const t = await setup();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.progress", { key: "lane-a", omoSession: "s1" }));
  expect((await t.read())?.omoSession).toBe("s1");
  await acceptLaneEvent(t.hub, "worker-b", t.event("lane.progress", { key: "lane-a", omoSession: "s2" }));
  expect((await t.read())?.omoSession).toBe("s1");
  expect((await t.read())?.session).toBeUndefined();
  const closed = await setup({ closedAt: new Date(T0).toISOString() });
  await acceptLaneEvent(closed.hub, "worker-a", closed.event("lane.progress", { key: "lane-a", omoSession: "s3" }));
  expect((await closed.read())?.omoSession).toBeUndefined();
});

test("a question of a lane its owner works in without a task shows it asking and is never the lead's", async () => {
  const t = await setup({ webManual: true, workspace: 3 });
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.asking", { key: "lane-a", text: "Pick a region", tracked: true }));
  expect((await t.read())?.asking).toBe(true);
  expect(t.emitted).toEqual([]);
});

test("P2: the owner's lane.asking raises urgent LANE_ASKING, as a local lane's question does", async () => {
  const t = await setup();
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.asking", { key: "lane-a", text: "Proceed with\nthe migration? [y/n]" }));
  // What the runner actually sends (lanes.ts): its own askingLine, which keeps one prefix, not two.
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.asking", { key: "lane-a", text: askingLine("lane-a", { question: "Pick a region", options: ["seoul", "tokyo"], pending: 1 }) }));
  expect(t.emitted).toEqual([
    ["runner-lane-asking:worker-a:1", "LANE_ASKING lane-a waits on an on-screen question (the owner sees it in the lane panel; do not dismiss or re-ask it): Proceed with the migration? [y/n] | answer: dori lane answer lane-a --option N (from 1) or --text TEXT"],
    ["runner-lane-asking:worker-a:2", "LANE_ASKING lane-a waits on an on-screen question (the owner sees it in the lane panel; do not dismiss or re-ask it): Pick a region | options: seoul / tokyo | answer: dori lane answer lane-a --option N (from 1) or --text TEXT"],
  ]);
  expect(eventClass(t.emitted[0]?.[1] ?? "")).toBe("lead-urgent");
});

test("P7: a failed lane.recover result raises one urgent RUNNER_RECOVER_FAILED; a verified one, or a lane unknown to its runner, raises nothing", async () => {
  const t = await setup();
  await acceptLaneEvent(t.hub, "worker-a", t.event("cmd.result", { cmdId: "recover:lane-a:5", cmdSeq: 2, state: "verified", detail: "recovered" }));
  await acceptLaneEvent(t.hub, "worker-a", t.event("cmd.result", { cmdId: "recover:lane-a:6", cmdSeq: 3, state: "failed", detail: "RUNNER_LANE_UNKNOWN\nlane-a" }));
  // The recovery sweep starts a lane its runner does not know again.
  expect(t.emitted).toEqual([]);
  await acceptLaneEvent(t.hub, "worker-a", t.event("cmd.result", { cmdId: "recover:lane-a:7", cmdSeq: 4, state: "failed", detail: "RUNNER_LANE_UNREADABLE lane-a" }));
  expect(t.emitted).toEqual([["runner-recover-failed:worker-a:3", expect.stringMatching(/^RUNNER_RECOVER_FAILED lane-a runner=worker-a RUNNER_LANE_UNREADABLE lane-a; /)]]);
  expect(eventClass(t.emitted[0]?.[1] ?? "")).toBe("lead-urgent");
});

test.each([
  ["paused", { status: "paused" }],
  ["given up by recovery", { recoveryPending: true, recoveryExhausted: true }],
] as [string, Partial<RecoveryLane>][])("a lane unknown to its runner that is %s is started again by nobody, so the lead still hears of it", async (_name, extra) => {
  const t = await setup(extra);
  await acceptLaneEvent(t.hub, "worker-a", t.event("cmd.result", { cmdId: "recover:lane-a:6", cmdSeq: 1, state: "failed", detail: "RUNNER_LANE_UNKNOWN lane-a" }));
  expect(t.emitted).toEqual([["runner-recover-failed:worker-a:1", expect.stringMatching(/^RUNNER_RECOVER_FAILED lane-a runner=worker-a RUNNER_LANE_UNKNOWN lane-a; /)]]);
});

test("P8: a replayed old lane.started does not overwrite the pane a newer inventory set", async () => {
  const t = await setup();
  await reconcileInventory(t.hub, "worker-a", [{ key: "lane-a", pane: "p9", tab: "t9" }]);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p1", tab: "t1", session: "" }));
  expect((await t.read())?.pane).toBe("p9");
  expect((await t.read())?.tab).toBe("t9");
  expect(t.emitted).toEqual([]);
});

test("B1: a registry lane recoveryPending without recoveryAfter (older entry) still clears on its owner's journaled lane.started", async () => {
  const t = await setup({ recoveryPending: true, recoveryPreviousPane: "p0" } as Partial<Lane>);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p2", tab: "t2", session: "" }), 1);
  const lane = await t.read();
  expect(lane?.pane).toBe("p2");
  expect(lane?.recoveryPending).toBeUndefined();
  expect(lane?.recoveryPreviousPane).toBeUndefined();
});

test("B1: the hello records the journal head; a start at or before it is stale, a later one completes the recovery", async () => {
  const t = await setup();
  await reconcileInventory({ ...t.hub, journalHead: () => 7 }, "worker-a", []);
  expect((await t.read())?.recoveryAfter).toBe(7);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "old", tab: "t-old", session: "" }), 7);
  expect((await t.read())?.pane).toBe("p1");
  expect((await t.read())?.recoveryPending).toBe(true);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p2", tab: "t2", session: "" }), 8);
  const lane = await t.read();
  expect(lane?.pane).toBe("p2");
  expect(lane?.recoveryPending).toBeUndefined();
  expect(lane?.recoveryAfter).toBeUndefined();
});

test("S-04: a lane.started for a lane closed with no pane is refused, gets lane.close and one LANE_STARTED_AFTER_CLOSE", async () => {
  const closedAt = new Date(T0 + 1_000).toISOString();
  const t = await setup({ pane: undefined, tab: undefined, status: "paused", launchReservation: "tok", closedAt } as Partial<Lane>);
  const closes: string[] = [];
  const hub: LaneHubDeps = { ...t.hub, close: (label, key, cmdId) => { closes.push(`${label}/${key}/${cmdId}`); return 1; } };
  const before = await t.read();
  await acceptLaneEvent(hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p9", tab: "t9", session: "" }));
  const after = await t.read();
  expect(after?.pane).toBeUndefined();
  expect(after?.version).toBe(before?.version);
  expect(closes).toEqual(["worker-a/lane-a/late-start-close:lane-a:1"]);
  expect(t.emitted).toHaveLength(1);
  expect(t.emitted[0]?.[1]).toStartWith("LANE_STARTED_AFTER_CLOSE lane-a runner=worker-a pane=p9 ");
});

test("S-04: a replayed lane.started for a lane closed with its pane is ignored, nothing sent", async () => {
  const t = await setup({ closedAt: new Date(T0 + 1_000).toISOString() } as Partial<Lane>);
  const closes: string[] = [];
  const hub: LaneHubDeps = { ...t.hub, close: (_l, key) => { closes.push(key); return 1; } };
  await acceptLaneEvent(hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p1", tab: "t1", session: "" }));
  expect(closes).toEqual([]);
  expect(t.emitted).toEqual([]);
});

test("S-04: a lane.started for an unconfirmed launch reservation releases it and the lane works; a confirmed-in-flight one is left to its launch", async () => {
  const t = await setup({ pane: undefined, tab: undefined, status: "paused", launchReservation: "tok", launchUnconfirmed: true } as Partial<Lane>);
  await acceptLaneEvent(t.hub, "worker-a", t.event("lane.started", { key: "lane-a", pane: "p2", tab: "t2", session: "" }));
  const lane = await t.read();
  expect(lane).toMatchObject({ pane: "p2", tab: "t2" });
  expect(lane?.status).toBeUndefined();
  expect(lane?.launchReservation).toBeUndefined();
  expect(lane?.launchUnconfirmed).toBeUndefined();
  expect(t.emitted.map(([, line]) => line.split(" ")[0])).toEqual(["LAUNCH_CONFIRMED_LATE"]);
  expect(eventClass(t.emitted[0]?.[1] ?? "")).toBe("lead-digest");

  const u = await setup({ pane: undefined, tab: undefined, status: "paused", launchReservation: "tok" } as Partial<Lane>);
  await acceptLaneEvent(u.hub, "worker-a", u.event("lane.started", { key: "lane-a", pane: "p2", tab: "t2", session: "" }));
  expect(await u.read()).toMatchObject({ pane: "p2", status: "paused", launchReservation: "tok" });
  expect(u.emitted).toEqual([]);
});

test("a lane its model calls stopped reads so in the status until a call works, and the lead hears of the stop once", async () => {
  const t = await setup();
  const report = (modelStop: object) => acceptLaneEvent(t.hub, "worker-a", t.event("lane.progress", { key: "lane-a", modelStop }));
  await report({ cause: "none" });
  expect(t.emitted).toEqual([]);
  await report({ cause: "login", provider: "claude", accounts: ["one"] });
  // A restarted runner reports the same stop again.
  await report({ cause: "login", provider: "claude", accounts: ["one"] });
  expect(t.emitted.map(([, line]) => line)).toEqual([expect.stringMatching(/^LANE_MODEL_STOPPED lane-a runner=worker-a cause=login provider=claude /)]);
  expect(t.emitted.map(([, line]) => eventClass(line))).toEqual(["lead-urgent"]);
  expect((await t.read())?.modelStop).toEqual({ cause: "login", provider: "claude", accounts: ["one"], at: T0 });
  const stopped = statusText(await collectStatus(t.deps));
  expect(stopped.split("\n")[0]).toContain("lane model-stop-login: lane-a");
  expect(stopped).toMatch(/^ {2}lane-a working .*model-stop=login$/m);
  await report({ cause: "none" });
  expect((await t.read())?.modelStop).toBeUndefined();
  expect(statusText(await collectStatus(t.deps))).not.toContain("model-stop");
  expect(t.emitted).toHaveLength(1);
});
