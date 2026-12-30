import { describe, expect, test } from "bun:test";

import type { LaneTerminalOutput } from "../../src/lib/api.ts";
import { LANE_CONVERSATION_WAIT_MS } from "../../src/lib/lane-conversation.ts";
import type { HostToWorker } from "./protocol.ts";
import { type Spawn, type SupervisorEvent, SupervisorHost, type SupervisorTunables, type Timers, type WorkerEvents } from "./supervisor.ts";

class FakeTimers implements Timers {
  #now = 0;
  #next = 0;
  #due = new Map<number, { at: number; run: () => void }>();
  now = () => this.#now;
  setTimeout = (run: () => void, ms: number): unknown => {
    const id = ++this.#next;
    this.#due.set(id, { at: this.#now + ms, run });
    return id;
  };
  clearTimeout = (handle: unknown): void => { this.#due.delete(handle as number); };
  /** Moves the clock forward by `ms`, running each timer that falls due in order. */
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      const [id, timer] = [...this.#due].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0] ?? [];
      if (id === undefined || !timer) break;
      this.#due.delete(id);
      this.#now = timer.at;
      timer.run();
    }
    this.#now = end;
  }
}

type FakeWorker = { events: WorkerEvents; posted: HostToWorker[]; terminated: boolean };

const setup = (tunables: Partial<SupervisorTunables> = {}) => {
  const timers = new FakeTimers();
  const workers: FakeWorker[] = [];
  const spawn: Spawn = (events) => {
    const worker: FakeWorker = { events, posted: [], terminated: false };
    workers.push(worker);
    return { post: (message) => { worker.posted.push(message); }, terminate: () => { worker.terminated = true; } };
  };
  const host = new SupervisorHost(spawn, {
    timers,
    tunables: {
      heartbeatIntervalMs: 30_000, heartbeatTimeoutMs: 90_000, backoffBaseMs: 1_000, backoffMaxMs: 8_000,
      stableAfterMs: 600_000, breakerThreshold: 5, breakerWindowMs: 600_000, breakerCooldownMs: 1_800_000, stopDeadlineMs: 20_000,
      ...tunables,
    },
  });
  const events: SupervisorEvent[] = [];
  host.on((event) => { events.push(event); });
  const latest = (): FakeWorker => {
    const worker = workers.at(-1);
    if (!worker) throw new Error("no worker spawned");
    return worker;
  };
  return { host, timers, workers, events, latest };
};

const retryDelays = (events: SupervisorEvent[]) =>
  events.flatMap((event) => (event.kind === "failed" ? [event.retryInMs] : []));

describe("SupervisorHost", () => {
  test("restarts a failed Worker after a delay that doubles up to the maximum", () => {
    const { host, timers, workers, events, latest } = setup();
    host.start();
    for (let i = 0; i < 4; i++) {
      latest().events.exit(1);
      const delay = retryDelays(events).at(-1) ?? 0;
      timers.advance(delay - 1);
      expect(workers).toHaveLength(i + 1);
      timers.advance(1);
      expect(workers).toHaveLength(i + 2);
    }
    expect(retryDelays(events)).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(workers.slice(0, -1).every((worker) => worker.terminated)).toBe(true);
  });

  test("hands a scheduled-jobs request to the running Worker and resolves with its answer", async () => {
    const { host, latest } = setup();
    await expect(host.schedules({ op: "list" })).rejects.toThrow("the supervisor is idle");
    host.start();
    await expect(host.schedules({ op: "list" })).rejects.toThrow("the supervisor is starting");
    latest().events.message({ type: "ready" });
    const answer = host.schedules({ op: "pause", name: "gmail-digest" });
    expect(latest().posted).toEqual([{ type: "schedules", id: 1, request: { op: "pause", name: "gmail-digest" } }]);
    latest().events.message({ type: "schedules", id: 1, reply: { ok: true, jobs: [], timeZone: { name: "Asia/Seoul", label: "KST" } } });
    expect(await answer).toEqual({ ok: true, jobs: [], timeZone: { name: "Asia/Seoul", label: "KST" } });
  });

  test("hands an order for a review summary to the running Worker and resolves with its answer", async () => {
    const { host, timers, latest } = setup({ requestTimeoutMs: 5_000 });
    const order = { period: "week", from: "2026-11-02", to: "2026-11-08", workspaceId: null, requestedAt: 1 } as const;
    await expect(host.reviewSummary(order)).rejects.toThrow("the supervisor is idle");
    host.start();
    latest().events.message({ type: "ready" });
    const answer = host.reviewSummary(order);
    expect(latest().posted).toEqual([{ type: "review-summary", id: 1, order }]);
    latest().events.message({ type: "review-summary", id: 1, reply: { ok: true } });
    expect(await answer).toEqual({ ok: true });
    const silent = host.reviewSummary(order);
    timers.advance(5_000);
    await expect(silent).rejects.toThrow("the supervisor did not answer within 5000 ms");
  });

  test("hands GitHub event pages to the Worker only while it runs", () => {
    const { host, latest } = setup();
    const events = [{ event: "pull_request", repo: "acme/app", number: 7, headSha: "abc", ref: null }];
    expect(host.githubEvents(events)).toBe(false);
    host.start();
    expect(host.githubEvents(events)).toBe(false);
    latest().events.message({ type: "ready" });
    expect(host.githubEvents(events)).toBe(true);
    expect(host.githubEvents([])).toBe(true);
    expect(latest().posted).toEqual([{ type: "github-events", events }, { type: "github-events", events: [] }]);
    latest().events.exit(1);
    expect(host.githubEvents(events)).toBe(false);
  });

  test("relays a machines request beside a scheduled-jobs one, each answer to its own request, and hands on the jobs the Worker sends", async () => {
    const { host, latest } = setup();
    const jobs: unknown[] = [];
    host.onJob((job) => { jobs.push(job); });
    host.start();
    latest().events.message({ type: "ready" });
    const machines = host.machines({ op: "install", machine: "local", tool: "hc" });
    const schedules = host.schedules({ op: "list" });
    expect(latest().posted).toEqual([
      { type: "machines", id: 1, request: { op: "install", machine: "local", tool: "hc" } },
      { type: "schedules", id: 2, request: { op: "list" } },
    ]);
    const job = {
      id: "job-1", kind: "install", tool: "hc", provider: null, account: null, machine: "local", state: "running", command: "hc update", startedAt: 1, endedAt: null,
      log: "$ hc update\n", exitCode: null, version: null, signIn: null, problem: null,
    } as const;
    latest().events.message({ type: "schedules", id: 2, reply: { ok: true, jobs: [], timeZone: { name: "Asia/Seoul", label: "KST" } } });
    latest().events.message({ type: "machines", id: 1, reply: { ok: true, job } });
    latest().events.message({ type: "machine-job", job: { ...job, state: "succeeded", exitCode: 0 } });
    expect(await machines).toEqual({ ok: true, job });
    expect(await schedules).toEqual({ ok: true, jobs: [], timeZone: { name: "Asia/Seoul", label: "KST" } });
    expect(jobs).toEqual([{ ...job, state: "succeeded", exitCode: 0 }]);
  });

  test("a scheduled-jobs request fails when the Worker does not answer in time or dies first", async () => {
    const { host, timers, latest } = setup({ requestTimeoutMs: 5_000 });
    host.start();
    latest().events.message({ type: "ready" });
    const silent = host.schedules({ op: "list" });
    timers.advance(5_000);
    await expect(silent).rejects.toThrow("the supervisor did not answer within 5000 ms");
    const pending = host.schedules({ op: "list" });
    latest().events.exit(1);
    await expect(pending).rejects.toThrow("the supervisor stopped before it answered");
  });

  test("relays the server update's status and start, and rejects what the Worker could not do or answer in time", async () => {
    const { host, timers, latest } = setup({ requestTimeoutMs: 10_000, serverUpdateTimeoutMs: 90_000 });
    host.start();
    await expect(host.serverUpdateStatus()).rejects.toThrow("the supervisor is starting");
    latest().events.message({ type: "ready" });
    const update = { supported: true, state: "running", trigger: "manual", startedAt: 1, endedAt: null, exitCode: null, log: "" } as const;
    const status = host.serverUpdateStatus();
    const start = host.serverUpdateStart();
    const again = host.serverUpdateStart();
    expect(latest().posted).toEqual([
      { type: "server-update", id: 1, request: { op: "status" } },
      { type: "server-update", id: 2, request: { op: "start" } },
      { type: "server-update", id: 3, request: { op: "start" } },
    ]);
    latest().events.message({ type: "server-update", id: 3, reply: { ok: true, update, started: false } });
    latest().events.message({ type: "server-update", id: 2, reply: { ok: true, update, started: true } });
    latest().events.message({ type: "server-update", id: 1, reply: { ok: false, error: "state dir unreadable" } });
    expect(await start).toEqual({ started: true, update });
    expect(await again).toEqual({ started: false, update });
    await expect(status).rejects.toThrow("state dir unreadable");
    // A status read waits the short deadline, a start the long one.
    const silentStatus = host.serverUpdateStatus();
    const silentStart = host.serverUpdateStart();
    timers.advance(10_000);
    await expect(silentStatus).rejects.toThrow("within 10000 ms");
    timers.advance(80_000);
    await expect(silentStart).rejects.toThrow("within 90000 ms");
  });

  test("answers manual-lane and terminal requests by id, each with its own deadline", async () => {
    const { host, timers, latest } = setup({ terminalTimeoutMs: 5_000 });
    host.start();
    latest().events.message({ type: "ready" });
    const start = host.manualStart({ task: 7 as never, requestId: "req-1" });
    const discard = host.manualDiscard({ laneKey: "wm-7-abc", requestId: "req-1" });
    const terminal = host.terminal({ op: "check", laneKey: "wm-7-abc" });
    const end = host.endLane({ laneKey: "wm-7-abc" });
    const moved = host.taskLanes({ op: "pause", task: 7 });
    expect(latest().posted).toEqual([
      { type: "manual-start", id: 1, request: { task: 7, requestId: "req-1" } },
      { type: "manual-discard", id: 2, request: { laneKey: "wm-7-abc", requestId: "req-1" } },
      { type: "lane-terminal", id: 3, request: { op: "check", laneKey: "wm-7-abc" } },
      { type: "lane-end", id: 4, request: { laneKey: "wm-7-abc" } },
      { type: "task-lanes", id: 5, request: { op: "pause", task: 7 } },
    ]);
    const ended = { type: "lane-ended", task: 7, laneKey: "wm-7-abc", cause: "owner" } as const;
    const notices: unknown[] = [];
    const stop = host.onLaneEnded((event) => { notices.push(event); });
    latest().events.message(ended);
    expect(notices).toEqual([ended]);
    stop();
    latest().events.message({ type: "task-lanes", id: 5, reply: { outcome: "done" } });
    latest().events.message({ type: "lane-end", id: 4, reply: { outcome: "ended" } });
    expect(await moved).toEqual({ outcome: "done" });
    latest().events.message({ type: "lane-terminal", id: 3, reply: { ok: true, gen: 2 } });
    latest().events.message({ type: "manual-discard", id: 2, reply: { outcome: "closed" } });
    latest().events.message({ type: "manual-start", id: 1, reply: { outcome: "staged", laneKey: "wm-7-abc" } });
    expect(await start).toEqual({ outcome: "staged", laneKey: "wm-7-abc" });
    expect(await discard).toEqual({ outcome: "closed" });
    expect(await terminal).toEqual({ ok: true, gen: 2 });
    expect(await end).toEqual({ outcome: "ended" });
    const machines = host.laneMachines({ workspaces: [] });
    expect(latest().posted.at(-1)).toEqual({ type: "lane-machines", id: 6, request: { workspaces: [] } });
    latest().events.message({ type: "lane-machines", id: 6, reply: { ok: true, workspaces: [] } });
    expect(await machines).toEqual({ ok: true, workspaces: [] });
    const silent = host.terminal({ op: "close", lease: "l1" });
    timers.advance(5_000);
    await expect(silent).rejects.toThrow("the supervisor did not answer within 5000 ms");
  });

  test("answers a lane conversation request by id with the terminal deadline, and rejects while the Worker is down", async () => {
    const { host, timers, latest } = setup({ terminalTimeoutMs: 5_000 });
    await expect(host.conversation({ laneKey: "ap-7-1" })).rejects.toThrow("the supervisor is idle");
    host.start();
    latest().events.message({ type: "ready" });
    const read = host.conversation({ laneKey: "ap-7-1" });
    expect(latest().posted).toEqual([{ type: "lane-conversation", id: 1, request: { laneKey: "ap-7-1" } }]);
    const conversation = { entries: [{ kind: "user" as const, id: "u1", text: "hi" }], more: false, state: "idle" };
    latest().events.message({ type: "lane-conversation", id: 1, reply: { ok: true, conversation } });
    expect(await read).toEqual({ ok: true, conversation });
    const silent = host.conversation({ laneKey: "ap-7-1" });
    timers.advance(5_000);
    await expect(silent).rejects.toThrow("the supervisor did not answer within 5000 ms");
  });

  test("answers a tool output request by id", async () => {
    const { host, latest } = setup({ terminalTimeoutMs: 5_000 });
    host.start();
    latest().events.message({ type: "ready" });
    const request = { laneKey: "ap-7-1", entry: "0123456789abcdef", line: 42 };
    const read = host.toolOutput(request);
    expect(latest().posted).toEqual([{ type: "lane-tool-output", id: 1, request }]);
    latest().events.message({ type: "lane-tool-output", id: 1, reply: { ok: true, output: "built" } });
    expect(await read).toEqual({ ok: true, output: "built" });
  });

  test("answers a lane folder request by id with the terminal deadline, and rejects while the Worker is down", async () => {
    const { host, timers, latest } = setup({ terminalTimeoutMs: 5_000 });
    await expect(host.dir({ laneKey: "ap-7-1", path: "src" })).rejects.toThrow("the supervisor is idle");
    host.start();
    latest().events.message({ type: "ready" });
    const read = host.dir({ laneKey: "ap-7-1", path: "src" });
    expect(latest().posted).toEqual([{ type: "lane-dir", id: 1, request: { laneKey: "ap-7-1", path: "src" } }]);
    const dir = { entries: [{ name: "lib", dir: true as const }], more: false };
    latest().events.message({ type: "lane-dir", id: 1, reply: { ok: true, dir } });
    expect(await read).toEqual({ ok: true, dir });
    const silent = host.dir({ laneKey: "ap-7-1", path: "" });
    timers.advance(5_000);
    await expect(silent).rejects.toThrow("the supervisor did not answer within 5000 ms");
  });

  test("answers a request for a lane's commands by id with the terminal deadline", async () => {
    const { host, timers, latest } = setup({ terminalTimeoutMs: 5_000 });
    host.start();
    latest().events.message({ type: "ready" });
    const read = host.commands({ laneKey: "ap-7-1" });
    expect(latest().posted).toEqual([{ type: "lane-commands", id: 1, request: { laneKey: "ap-7-1" } }]);
    latest().events.message({ type: "lane-commands", id: 1, reply: { ok: true, commands: [{ name: "goal" }] } });
    expect(await read).toEqual({ ok: true, commands: [{ name: "goal" }] });
    const silent = host.commands({ laneKey: "ap-7-1" });
    timers.advance(5_000);
    await expect(silent).rejects.toThrow("the supervisor did not answer within 5000 ms");
  });

  test("answers the owner's message to a lane by id with the terminal deadline, and rejects while the Worker is down", async () => {
    const { host, timers, latest } = setup({ terminalTimeoutMs: 5_000 });
    await expect(host.send({ laneKey: "ap-7-1", text: "hi" })).rejects.toThrow("the supervisor is idle");
    host.start();
    latest().events.message({ type: "ready" });
    const sent = host.send({ laneKey: "ap-7-1", text: "hi" });
    expect(latest().posted).toEqual([{ type: "lane-send", id: 1, request: { laneKey: "ap-7-1", text: "hi" } }]);
    latest().events.message({ type: "lane-send", id: 1, reply: { ok: true, delivery: "delivered" } });
    expect(await sent).toEqual({ ok: true, delivery: "delivered" });
    const silent = host.send({ laneKey: "ap-7-1", text: "hi" });
    timers.advance(5_000);
    await expect(silent).rejects.toThrow("the supervisor did not answer within 5000 ms");
  });

  test("answers the owner's answer to a lane prompt by id with the terminal deadline, and rejects while the Worker is down", async () => {
    const { host, timers, latest } = setup({ terminalTimeoutMs: 5_000 });
    const request = { laneKey: "ap-7-1", question: "q-1", option: 1 };
    await expect(host.answer(request)).rejects.toThrow("the supervisor is idle");
    host.start();
    latest().events.message({ type: "ready" });
    const answered = host.answer(request);
    expect(latest().posted).toEqual([{ type: "lane-answer", id: 1, request }]);
    latest().events.message({ type: "lane-answer", id: 1, reply: { ok: true } });
    expect(await answered).toEqual({ ok: true });
    const silent = host.answer(request);
    timers.advance(5_000);
    await expect(silent).rejects.toThrow("the supervisor did not answer within 5000 ms");
  });

  test("gives a lane conversation read with after the runner's hold on top of the terminal deadline", async () => {
    const { host, timers, latest } = setup({ terminalTimeoutMs: 5_000 });
    host.start();
    latest().events.message({ type: "ready" });
    let failed = false;
    const held = host.conversation({ laneKey: "ap-7-1", after: 4 });
    held.catch(() => { failed = true; });
    expect(latest().posted).toEqual([{ type: "lane-conversation", id: 1, request: { laneKey: "ap-7-1", after: 4 } }]);
    timers.advance(5_000 + LANE_CONVERSATION_WAIT_MS - 1);
    await Promise.resolve();
    expect(failed).toBe(false);
    timers.advance(1);
    await expect(held).rejects.toThrow(`the supervisor did not answer within ${5_000 + LANE_CONVERSATION_WAIT_MS} ms`);
  });

  test("hands on the terminal output the Worker sends and ends each attached lease as lost when the Worker dies", async () => {
    const { host, timers, latest } = setup();
    const seen: LaneTerminalOutput[] = [];
    const stop = host.onTerminalOutput((output) => { seen.push(output); });
    host.start();
    latest().events.message({ type: "ready" });
    const attach = (lease: string, id: number) => {
      const reply = host.terminal({ op: "attach", lease, laneKey: "wm-7-abc", gen: 1, cols: 80, rows: 24 });
      latest().events.message({ type: "lane-terminal", id, reply: { ok: true } });
      return reply;
    };
    await attach("l1", 1);
    await attach("l2", 2);
    // A refused attach holds no lease.
    const refused = host.terminal({ op: "attach", lease: "l3", laneKey: "wm-7-abc", gen: 1, cols: 80, rows: 24 });
    latest().events.message({ type: "lane-terminal", id: 3, reply: { ok: false, code: "busy", detail: "another lease writes" } });
    await refused;
    // A watch-only viewer the Worker accepted is a lease too.
    const watched = host.terminal({ op: "watch", lease: "w1", laneKey: "ap-7-1", cols: 80, rows: 24 });
    latest().events.message({ type: "lane-terminal", id: 4, reply: { ok: true } });
    await watched;
    const data: LaneTerminalOutput = { type: "data", lease: "l1", offset: 0, bytes: new Uint8Array([104, 105]) };
    latest().events.message({ type: "lane-terminal-output", output: data });
    latest().events.message({ type: "lane-terminal-output", output: { type: "end", lease: "l2", reason: "closed" } });
    latest().events.exit(1);
    expect(seen).toEqual([
      data,
      { type: "end", lease: "l2", reason: "closed" },
      { type: "end", lease: "l1", reason: "lost" },
      { type: "end", lease: "w1", reason: "lost" },
    ]);
    // A replacement Worker owes nothing for leases the old one held.
    timers.advance(1_000);
    latest().events.message({ type: "ready" });
    latest().events.exit(1);
    expect(seen).toHaveLength(4);
    stop();
    latest().events.message({ type: "lane-terminal-output", output: data });
    expect(seen).toHaveLength(4);
  });

  test("treats a Worker with no heartbeat for the timeout as hung and replaces it", () => {
    const { host, timers, workers, events, latest } = setup();
    host.start();
    latest().events.message({ type: "ready" });
    timers.advance(60_000);
    latest().events.message({ type: "heartbeat" });
    timers.advance(60_000);
    expect(workers).toHaveLength(1);
    timers.advance(30_000);
    expect(workers[0]?.terminated).toBe(true);
    expect(events.find((event) => event.kind === "failed")).toMatchObject({ reason: "no heartbeat for 90000 ms", retryInMs: 1_000 });
    timers.advance(1_000);
    expect(workers).toHaveLength(2);
  });

  test("catches a Worker that hangs before its first heartbeat", () => {
    const { host, timers, events } = setup();
    host.start();
    timers.advance(90_000);
    expect(events.find((event) => event.kind === "failed")).toMatchObject({ start: 1, reason: "no heartbeat for 90000 ms" });
  });

  test("opens the breaker after repeated failures and tries one Worker again after the cooldown", () => {
    const { host, timers, workers, events, latest } = setup();
    host.start();
    for (let i = 0; i < 5; i++) {
      latest().events.error("boom");
      timers.advance(retryDelays(events).at(-1) ?? 0);
    }
    expect(events.at(-1)).toEqual({ kind: "breaker-open", failures: 5, retryInMs: 1_800_000 });
    expect(host.snapshot().state).toBe("open");
    expect(workers).toHaveLength(5);
    timers.advance(1_800_000 - 1);
    expect(workers).toHaveLength(5);
    timers.advance(1);
    expect(workers).toHaveLength(6);
    // The half-open Worker fails before it is stable: straight back to open, no backoff restart.
    latest().events.exit(1);
    expect(events.at(-1)).toMatchObject({ kind: "breaker-open", failures: 1 });
    expect(host.snapshot().state).toBe("open");
  });

  test("a Worker that ran stably before failing restarts at the shortest delay", () => {
    const { host, timers, events, latest } = setup();
    host.start();
    latest().events.exit(1);
    timers.advance(1_000);
    latest().events.exit(1);
    timers.advance(2_000);
    latest().events.message({ type: "ready" });
    for (let t = 0; t < 600_000; t += 30_000) {
      timers.advance(30_000);
      latest().events.message({ type: "heartbeat" });
    }
    latest().events.exit(1);
    expect(retryDelays(events)).toEqual([1_000, 2_000, 1_000]);
  });

  test("reload stops the Worker gracefully and starts a new one, resetting the breaker", async () => {
    const { host, timers, workers, events, latest } = setup();
    host.start();
    for (let i = 0; i < 5; i++) {
      latest().events.exit(1);
      timers.advance(retryDelays(events).at(-1) ?? 0);
    }
    expect(host.snapshot().state).toBe("open");
    await host.reload();
    expect(workers).toHaveLength(6);
    expect(host.snapshot().state).toBe("starting");

    latest().events.message({ type: "ready" });
    const reloading = host.reload();
    expect(workers[5]?.posted).toEqual([{ type: "stop" }]);
    workers[5]?.events.message({ type: "stopped" });
    await reloading;
    expect(workers).toHaveLength(7);
    expect(events.filter((event) => event.kind === "stopped")).toEqual([{ kind: "stopped", start: 6, forced: false }]);
  });

  test("stop terminates a Worker that does not stop by the deadline and starts nothing after", async () => {
    const { host, timers, workers, events } = setup();
    host.start();
    const stopping = host.stop();
    timers.advance(20_000);
    await stopping;
    expect(workers[0]?.terminated).toBe(true);
    expect(events.at(-1)).toEqual({ kind: "stopped", start: 1, forced: true });
    workers[0]?.events.exit(0);
    timers.advance(3_600_000);
    expect(workers).toHaveLength(1);
    expect(host.snapshot().state).toBe("stopped");
  });

  test("a Worker that fails while stopping counts as stopped and is not restarted", async () => {
    const { host, timers, workers, events } = setup();
    host.start();
    const stopping = host.stop();
    workers[0]?.events.error("boom");
    await stopping;
    timers.advance(3_600_000);
    expect(workers).toHaveLength(1);
    expect(events.filter((event) => event.kind === "failed")).toEqual([]);
    expect(events.at(-1)).toEqual({ kind: "stopped", start: 1, forced: false });
    expect(host.snapshot().state).toBe("stopped");
  });

  test("ignores the exit of a Worker it already replaced", () => {
    const { host, timers, workers, events } = setup();
    host.start();
    workers[0]?.events.error("boom");
    workers[0]?.events.exit(1);
    timers.advance(1_000);
    workers[0]?.events.exit(1);
    expect(events.filter((event) => event.kind === "failed")).toHaveLength(1);
    expect(host.snapshot().state).toBe("starting");
  });
});
