import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ran } from "../src/run.ts";
import { RESULT_GUARDS } from "../src/lane-ops.ts";
import { COMMAND_RETENTION_MS, type LaneSighting, type Observation, pruneCommandRecords, resolveInterrupted, settleAttempted } from "../src/runner/durability.ts";
import { RunnerLanes } from "../src/runner/lanes.ts";
import { observeHost } from "../src/runner/observe.ts";
import { DEFAULT_POLICY } from "../src/runner/policy.ts";
import type { CommandStatusState, RunnerEventBodies } from "../src/runner/protocol.ts";
import { yieldTurn } from "../src/runner/client.ts";
import { jobRunEffect } from "../src/runner/jobs.ts";
import { runnerEffects } from "../src/runner/main.ts";
import { commandDispatcher } from "../src/runner/serve.ts";
import { RunnerState, STATE_FILE } from "../src/runner/state.ts";
import { hcAnswer, newHcWorld } from "./runner-hc-world.ts";
import { fakeClock } from "./fakes.ts";

const FILES = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, tree: { directories: [], files: [] }, references: [] };

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const runnerDir = (): string => {
  const root = mkdtempSync(join(tmpdir(), "runner-durability-"));
  dirs.push(root);
  const dir = join(root, "runner");
  mkdirSync(dir, { mode: 0o700 });
  return dir;
};

const unexpected = (): never => { throw new Error("unexpected call"); };
/** For intents that hold no `lane.send`, which alone consults the lane's readiness and waits. */
const noSends = { sendReady: unexpected, waiting: new Set<() => boolean>() };

const START = { cmdId: "lane-start:lane-a:1", key: "lane-a", briefText: "# b\n", done: "x", thread: "none", cwd: "/repo", agentProfile: "default", mode: "ulw", model: "m", sandbox: false, expectedLaneGen: 0, files: FILES };

for (const point of [
  "before open", "after open", "typed and running", "typed but invisible", "before publish", "startup poll",
  "recover typed and running", "recover typed but invisible",
]) test(`restart keeps one managed agent and confirms the launch: ${point}`, async () => {
  const dir = runnerDir();
  const world = newHcWorld();
  const clock = fakeClock(1_000);
  const policy = {
    agents: { default: ["omo", "{prompt}"] }, allowedRoots: ["/repo"], sandbox: "optional", jobs: "allow",
  } as const;
  const recover = point.startsWith("recover");
  const head = { v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq: 1 };
  const { key, briefText, files } = START;
  const frame = recover
    ? { ...head, type: "lane.recover", body: { cmdId: "recover", key, briefText, files } }
    : { ...head, type: "lane.start", body: START };
  const { cmdId } = frame.body;
  const stopped = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const never = new Promise<never>(() => {});
  const crash = () => { stopped.resolve(); return never; };
  const sentinel = new Error("crash before publishing");
  let armed = false;
  let sends = 0;
  const names = new Map<string, string>();
  const run = async (argv: readonly string[]): Promise<Ran> => {
    const [, , verb, target = ""] = argv;
    if (armed && verb === "run" && point === "before open") return crash();
    const answer = hcAnswer(world, argv);
    if (!answer) return { code: 0, out: "", err: "" };
    if (verb === "run") {
      const { address } = JSON.parse(answer.out);
      world.panes.push({ pane_id: `hc:${address}` });
      names.set(address, argv[argv.indexOf("--name") + 1] ?? "");
    }
    if (verb === "get") {
      return { ...answer, out: JSON.stringify({ ...JSON.parse(answer.out), name: names.get(target) }) };
    }
    if (verb === "rm") {
      world.panes = world.panes.filter((p) => p.pane_id !== `hc:${target}`);
      delete world.proc[target];
    }
    if (verb === "send") {
      sends++;
      if (armed && point.endsWith("invisible")) return crash();
      world.proc[target] = { pid: 201, argv: ["omo", join(dir, "briefs", `${key}.md`)] };
      if (armed && point.endsWith("running")) return crash();
    }
    return answer;
  };
  const events: unknown[] = [];
  const results: RunnerEventBodies["cmd.result"][] = [];
  const publish = (body: RunnerEventBodies["cmd.result"]) => {
    results.push(body);
    events.push("cmd.result");
    stopped.reject(new Error(body.detail));
    finished.resolve();
  };
  const boot = () => {
    const state = new RunnerState(dir, { now: clock.now });
    state.boot();
    const lanes = new RunnerLanes({
      runnerDir: dir, run, clock, policy,
      legacyMcp: async () => armed && point === "after open" ? crash() : false,
      startup: async () => armed && point === "startup poll" ? crash() : { verdict: "ok", detail: "working" },
      publish: (type, body) => {
        if (armed && point === "before publish") throw sentinel;
        events.push([type, body]);
      },
    });
    const dispatch = commandDispatcher({
      state, policy, runnerDir: dir, realpath: (path) => path, log: () => {}, publish,
      effects: {
        "lane.start": ({ body }) => lanes.start(body).catch((error) => {
          if (error === sentinel) return crash();
          throw error;
        }),
        "lane.recover": ({ body }) => lanes.recover(body.key, body.session, body.briefText, body.files),
      },
    });
    return { state, lanes, dispatch };
  };
  const before = boot();
  if (recover) {
    await before.lanes.start(START);
    world.panes = [];
    world.opened.clear();
    world.proc = {};
    sends = 0;
  }
  armed = true;
  before.dispatch(frame);
  await stopped.promise;
  before.state.close();
  armed = false;
  events.length = 0;
  const { state, lanes, dispatch } = boot();
  try {
    await lanes.reconcileLaunches(state.pendingIntents());
    await resolveInterrupted({
      ...noSends, state, publish, recorded: (k) => lanes.records()[k],
      now: clock.now, retry: dispatch.retry, started: (k) => lanes.publishStarted(k),
      observeLane: async (k) => {
        const found = (await observeHost({ run, procs: async () => [] })).find((l) => l.key === k);
        return found ? { seen: "present", pane: found.pane, tab: found.tab } : { seen: "absent" };
      },
    });
    await finished.promise;
    expect(results).toMatchObject([{ cmdId, cmdSeq: 1, state: "verified" }]);
    expect(results).toHaveLength(1);
    expect(state.command(cmdId)?.state).toBe("verified");
    expect(state.command(cmdId)?.frame).toBeUndefined();
    expect(world.opened.size).toBe(1);
    const [address = "missing"] = world.opened.keys();
    const pane = `hc:${address}`;
    expect(Object.keys(world.proc)).toEqual([address]);
    expect(sends).toBe(point.endsWith("invisible") ? 2 : 1);
    expect(lanes.inventory()).toEqual([{ key, pane, tab: "" }]);
    expect(lanes.records()[key]?.launching).toBeUndefined();
    expect(lanes.records()[key]?.gen).toBe(recover ? 2 : 1);
    expect(lanes.tokenFor(key, readFileSync(lanes.tokenPath(key), "utf8"))).toBe(true);
    expect(events).toEqual([["lane.started", { key, pane, tab: "", session: "", fileRun: FILES.run }], "cmd.result"]);
  } finally {
    state.close();
  }
});


test("only RPC sends wait for their session; typed text and an answer whose question closed stay ambiguous", async () => {
  const clock = fakeClock(1_000);
  const state = new RunnerState(runnerDir(), clock);
  try {
    const dispatch = commandDispatcher({
      state, policy: DEFAULT_POLICY, realpath: (p) => p, log: () => {}, publish: unexpected,
      rpcSend: (key) => key !== "typed",
      effects: { "lane.send": () => new Promise<never>(() => {}) },
    });
    const answer = { questions: ["Which?"], answers: [{ id: "q1", selected: ["First"] }] };
    for (const [i, key] of ["rpc", "typed", "question", "expired"].entries()) {
      const body = { cmdId: key, key, text: "First", verify: true, ...(key === "question" ? { answer } : {}) };
      dispatch({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq: i + 1, type: "lane.send", body });
      expect(state.command(key)?.state).toBe("intent");
    }
    const waiting = new Set<() => boolean>();
    const retries: unknown[] = [];
    let ready = false;
    await resolveInterrupted({
      state, now: clock.now, retry: (frame) => retries.push(frame), started: unexpected, recorded: () => undefined,
      observeLane: unexpected, publish: () => {}, waiting,
      sendReady: (key, questions) => key === "typed" ? "unsafe" : !ready || key === "expired" ? "waiting"
        : questions ? "unasked" : "ready",
    });
    expect(state.command("rpc")?.state).toBe("intent");
    expect(state.command("typed")?.state).toBe("ambiguous");
    expect(state.command("question")?.state).toBe("intent");
    const tick = () => { for (const resume of waiting) if (resume()) waiting.delete(resume); };
    tick();
    expect(retries).toEqual([]);
    ready = true;
    tick();
    expect(retries).toEqual([state.command("rpc")?.frame]);
    expect(state.command("question")?.state).toBe("intent");
    clock.at += 30_000;
    tick();
    expect(state.command("question")?.state).toBe("ambiguous");
    clock.at += 600_000;
    tick();
    expect(waiting.size).toBe(0);
    expect(state.command("expired")?.state).toBe("ambiguous");
    expect(retries).toHaveLength(1);
  } finally {
    state.close();
  }
});

const jobFrame = (cmdId: string, cmdSeq: number) => ({
  v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq, type: "job.run",
  body: { cmdId, opKey: cmdId, name: "nightly", command: ["nightly"], cwd: "/repo", timeoutSec: 60, heavy: false },
});
const jobPolicy = { ...DEFAULT_POLICY, allowedRoots: ["/repo"], jobs: "allow" } as const;

test("an interrupted job.run is answered once its process is gone, ambiguous, or failed when it outlives its timeout", async () => {
  const clock = fakeClock(1_000);
  const dir = runnerDir();
  const before = new RunnerState(dir, clock);
  const pids = [41, 42, 43];
  const running = commandDispatcher({
    state: before, policy: jobPolicy, realpath: (p) => p, log: () => {}, publish: unexpected,
    effects: { "job.run": jobRunEffect({
      run: async (_argv, opts) => { opts?.onStart?.(pids.shift()!); return new Promise<never>(() => {}); },
      publish: unexpected, now: clock.now, started: (cmdId, job) => { before.recordJob(cmdId, job); },
    }) },
  });
  for (const [i, cmdId] of ["gone", "ends", "stays"].entries()) running(jobFrame(cmdId, i + 1));
  before.close();

  const state = new RunnerState(dir, clock);
  try {
    const alive = new Set([42, 43]);
    const waiting = new Set<() => boolean>();
    const published: [string, string][] = [];
    await resolveInterrupted({
      ...noSends, waiting, state, now: clock.now, retry: unexpected, started: unexpected, recorded: unexpected, observeLane: unexpected,
      publish: (body) => { published.push([body.cmdId, body.state]); }, alive: (pid) => alive.has(pid),
    });
    const tick = () => { for (const resume of waiting) if (resume()) waiting.delete(resume); };
    expect(published).toEqual([["gone", "ambiguous"]]);
    clock.at += 59_999;
    alive.delete(42);
    tick();
    expect(published).toEqual([["gone", "ambiguous"], ["ends", "ambiguous"]]);
    clock.at += 1;
    tick();
    expect(published).toEqual([["gone", "ambiguous"], ["ends", "ambiguous"], ["stays", "failed"]]);
    expect(waiting.size).toBe(0);
    // Asked again under its cmdId, the runner answers and starts nothing.
    commandDispatcher({
      state, policy: jobPolicy, realpath: (p) => p, log: () => {}, effects: { "job.run": unexpected },
      publish: (body) => { published.push([body.cmdId, body.state]); },
    })(jobFrame("gone", 4));
    expect(published.at(-1)).toEqual(["gone", "ambiguous"]);
    expect(published).toHaveLength(4);
  } finally { state.close(); }
});

test("a job.run that fails while its runner stops stays at intent for the next boot; one that fails otherwise is answered", async () => {
  for (const stopping of [true, false]) {
    const state = new RunnerState(runnerDir(), fakeClock(1_000));
    const settled = Promise.withResolvers<void>();
    const published: string[] = [];
    const effect = jobRunEffect({
      run: async () => ({ code: 143, out: "", err: "" }), publish: (type) => { published.push(type); },
      stopping: () => { settled.resolve(); return stopping; },
    });
    commandDispatcher({
      state, policy: jobPolicy, realpath: (p) => p, log: () => {}, publish: (body) => { published.push(body.state); }, effects: { "job.run": effect },
    })(jobFrame("job", 1));
    await settled.promise;
    await yieldTurn();
    expect(published).toEqual(stopping ? [] : ["job.result", "verified"]);
    expect(state.command("job")?.state).toBe(stopping ? "intent" : "verified");
    state.close();
  }
});

const SESSION = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const WHERE = [{ question: "Where?", options: ["East", "West"], truncated: false }];
const CMD = "op:lane-a/lane-message/m1";

/**
 * Lane lane-a, whose omo waits on question call `call-1`, and a runner that stops inside the `lane.send` answering it:
 * before omo takes the answer, once the call closed, or once omo took the text. The restarted runner has sampled the
 * lane's session, but its watch has not read omo's open calls yet; `read` reads them and `tick` is the activity
 * pass's end.
 */
const interruptedAnswer = async (cancelled: boolean, cut: "before omo" | "closed" | "text taken") => {
  const dir = runnerDir();
  const world = newHcWorld();
  const clock = fakeClock(1_000);
  const policy = {
    agents: { default: ["omo", "{prompt}"] }, allowedRoots: ["/repo"], sandbox: "optional", jobs: "allow",
  } as const;
  const omo = {
    open: new Map([["call-1", WHERE]]), answers: [] as unknown[], texts: new Map<string, string>(), sends: 0,
  };
  const stopped = Promise.withResolvers<void>();
  const never = new Promise<never>(() => {});
  const crash = () => { stopped.resolve(); return never; };
  let armed = true;
  const boot = () => {
    const state = new RunnerState(dir, clock);
    const results: RunnerEventBodies["cmd.result"][] = [];
    const verified = Promise.withResolvers<void>();
    const lanes = new RunnerLanes({
      runnerDir: dir, clock, policy, sessionsDir: join(dir, "sessions"), platform: "linux",
      log: () => {}, publish: () => {},
      legacyMcp: async () => false, startup: async () => ({ verdict: "ok", detail: "working" }),
      respond: async (_session, call, answer) => {
        if (armed && cut === "before omo") return crash();
        if (!omo.open.delete(call)) return { ok: false, reason: "unknown_request" };
        omo.answers.push(answer);
        return armed && cut === "closed" ? crash() : { ok: true };
      },
      run: async (argv): Promise<Ran> => {
        if (argv[0] === "ps" && argv[1] === "-A") {
          return { code: 0, out: `  100     1 -zsh\n  200   100 omo --session ${SESSION}`, err: "" };
        }
        if (argv[0] === "omo") {
          const key = argv[argv.indexOf("--idempotency-key") + 1] ?? "";
          const deduplicated = omo.texts.has(key);
          if (!deduplicated) omo.texts.set(key, argv[4] ?? "");
          omo.sends++;
          if (armed) return crash();
          return { code: 0, out: JSON.stringify({ kind: "ok", delivery: { kind: "steer" }, deduplicated }), err: "" };
        }
        return hcAnswer(world, argv) ?? { code: 0, out: "", err: "" };
      },
    });
    const dispatch = commandDispatcher({
      state, policy, runnerDir: dir, realpath: (path) => path, log: () => {},
      rpcSend: (key) => lanes.sendReady(key) !== "unsafe",
      publish: (body) => { results.push(body); if (body.state === "verified") verified.resolve(); },
      effects: runnerEffects({ lanes, guard: { killLanes: async () => [] }, run: unexpected }),
    });
    const sample = (calls: Map<string, typeof WHERE>) => {
      const record = lanes.records()["lane-a"];
      if (!record) throw new Error("missing lane");
      lanes.sampleQuestions("lane-a", { id: SESSION, record, calls });
    };
    return { state, lanes, dispatch, results, verified: verified.promise, sample };
  };
  const send = (attempt: number, epoch: number) => ({
    v: 1, runner: "local", gen: 1, epoch, cmdSeq: attempt, type: "lane.send",
    body: {
      cmdId: `${CMD}:${attempt}`, key: "lane-a", text: "West", verify: true,
      answer: {
        questions: ["Where?"],
        ...(cancelled ? { answers: [], cancelled } : { answers: [{ id: "q1", selected: ["West"] }] }),
      },
    },
  });
  const before = boot();
  await before.lanes.start(START);
  world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle" }];
  world.screen = "❯ \n";
  before.sample(omo.open);
  before.dispatch(send(1, 1));
  await stopped.promise;
  before.state.close();
  armed = false;
  const after = boot();
  const waiting = new Set<() => boolean>();
  await resolveInterrupted({
    state: after.state, now: clock.now, retry: after.dispatch.retry, waiting,
    sendReady: (key, questions) => after.lanes.sendReady(key, questions), started: unexpected, recorded: unexpected,
    observeLane: unexpected, publish: (body) => { after.results.push(body); },
  });
  const tick = () => { for (const resume of waiting) if (resume()) waiting.delete(resume); };
  const calls = new Map<string, typeof WHERE>();
  after.sample(calls);
  tick();
  expect(after.results).toEqual([]);
  const read = () => { for (const [call, asked] of omo.open) calls.set(call, asked); };
  return { ...after, clock, omo, waiting, tick, send, read };
};

for (const cancelled of [false, true]) {
  const what = cancelled ? "a dismissal" : "an answer";
  test(`${what} a restart cut short before omo took it settles the open question once`, async () => {
    const t = await interruptedAnswer(cancelled, "before omo");
    try {
      t.read();
      t.tick();
      await t.verified;
      expect(t.results).toMatchObject([
        { cmdId: `${CMD}:1`, cmdSeq: 1, state: "verified", result: { delivery: "delivered" } },
      ]);
      expect(t.omo.open.size).toBe(0);
      expect(t.omo.answers).toEqual([
        cancelled ? { cancelled: true } : { answers: { q1: { selected: ["West"] } }, comment: "West" },
      ]);
      expect([...t.omo.texts.values()]).toEqual(cancelled ? ["West"] : []);
      t.tick();
      expect(t.waiting.size).toBe(0);
    } finally {
      t.state.close();
    }
  });
}

test("an answer a restart cut short after its question closed is ambiguous and never sent twice", async () => {
  const t = await interruptedAnswer(false, "closed");
  try {
    t.read();
    t.clock.at += 29_999;
    t.tick();
    expect(t.results).toEqual([]);
    t.clock.at += 1;
    t.tick();
    expect(t.results).toMatchObject([{ cmdId: `${CMD}:1`, cmdSeq: 1, state: "ambiguous" }]);
    expect(t.state.command(`${CMD}:1`)?.state).toBe("ambiguous");
    expect(t.omo.answers).toHaveLength(1);
    expect(t.omo.sends).toBe(0);
    expect(t.waiting.size).toBe(0);
  } finally {
    t.state.close();
  }
});

for (const cut of ["closed", "text taken"] as const) {
  test(`a dismissal a restart cut short with its question closed (${cut}) steers its text once`, async () => {
    const t = await interruptedAnswer(true, cut);
    try {
      t.read();
      t.clock.at += 30_000;
      t.tick();
      await t.verified;
      expect(t.results).toMatchObject([{ cmdId: `${CMD}:1`, state: "verified", result: { delivery: "delivered" } }]);
      expect(t.omo.answers).toEqual([{ cancelled: true }]);
      expect([...t.omo.texts.values()]).toEqual(["West"]);
      expect(t.omo.sends).toBe(cut === "closed" ? 1 : 2);
    } finally {
      t.state.close();
    }
  });
}

test("an answer's retry a newer supervisor's epoch fences off fails, and its next attempt answers once", async () => {
  const t = await interruptedAnswer(false, "before omo");
  try {
    t.state.observeEpoch(2);
    t.read();
    t.tick();
    expect(t.results).toMatchObject([{ cmdId: `${CMD}:1`, state: "failed", detail: expect.stringContaining("stale-epoch") }]);
    expect(t.omo.answers).toEqual([]);
    t.dispatch(t.send(2, 2));
    await t.verified;
    expect(t.omo.answers).toHaveLength(1);
    expect(t.omo.sends).toBe(0);
  } finally {
    t.state.close();
  }
});

test("an older database keeps its intents and launch retries expire ten minutes from the original intent", async () => {
  const dir = runnerDir();
  const clock = fakeClock(1_000);
  const initial = new RunnerState(dir, clock);
  initial.recordIntent({ cmdId: "old", cmdSeq: 1, type: "lane.recover", epoch: 1, key: START.key });
  initial.close();
  const db = new Database(join(dir, STATE_FILE));
  db.exec("ALTER TABLE commands DROP COLUMN frame_json");
  db.close();
  const state = new RunnerState(dir, clock);
  try {
    for (const [index, type] of (["lane.start", "lane.recover"] as const).entries()) {
      const cmdSeq = index + 2;
      const body = type === "lane.start" ? START : { cmdId: "recover", key: START.key };
      const frame = { v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq, type, body };
      state.recordIntent({ cmdId: body.cmdId, cmdSeq, type, key: START.key, epoch: 1, frame });
      expect(state.command(body.cmdId)?.frame).toEqual(frame);
    }
    clock.at += 600_000;
    const outcomes: string[] = [];
    await resolveInterrupted({
      ...noSends, state, now: clock.now, retry: unexpected, started: unexpected, recorded: () => undefined,
      observeLane: async () => ({ seen: "absent" }), publish: (body) => { outcomes.push(body.state); },
    });
    expect(outcomes).toEqual(["ambiguous", "failed", "ambiguous"]);
    expect(state.cmdAck()).toBe(3);
  } finally {
    state.close();
  }
});

/** A scripted hc; `opened` lists the terminals the runner opened. */
const fakeHc = () => {
  const world = newHcWorld();
  const run = async (argv: readonly string[]): Promise<Ran> => hcAnswer(world, argv) ?? ({ code: 0, out: "", err: "" } as Ran);
  return { opened: () => [...world.opened.keys()], run };
};

test("a runner that crashed after lane.start's effect and before its result settles it as verified on restart, with one terminal and a result the supervisor accepts", async () => {
  const dir = runnerDir();
  const hc = fakeHc();
  const clock = fakeClock(1_000);
  const before = new RunnerState(dir, { now: clock.now });
  before.boot();
  expect(before.recordIntent({ cmdId: START.cmdId, cmdSeq: 1, type: "lane.start", epoch: 1, key: "lane-a" }).fresh).toBe(true);
  const lanes = new RunnerLanes({ runnerDir: dir, run: hc.run, clock, publish: () => {}, policy: { agents: { default: ["omo", "{prompt}"] }, allowedRoots: ["/repo"], sandbox: "optional", jobs: "allow" } });
  const started = await lanes.start(START);
  before.close();

  const after = new RunnerState(dir, { now: clock.now });
  after.boot();
  const published: unknown[] = [];
  const observeLane = async (key: string): Promise<LaneSighting> =>
    (Object.keys(lanes.records()).includes(key) && hc.opened().length ? { seen: "present", pane: started.result.pane, tab: "t1" } : { seen: "absent" });
  const recorded = (key: string) => lanes.records()[key];
  const starts: string[] = [];
  const lines = await resolveInterrupted({
    ...noSends, state: after, observeLane, recorded, publish: (body) => { published.push(body); },
    now: clock.now, retry: unexpected, started: (key) => { starts.push(key); },
  });
  expect(starts).toEqual([START.key]);
  expect(hc.opened()).toEqual(["t1"]);
  expect(after.command(START.cmdId)?.state).toBe("verified");
  expect(after.pendingIntents()).toEqual([]);
  const detail = "interrupted lane.start; observed present";
  const result = { pane: started.result.pane, tab: "t1", startup: { verdict: "unconfirmed", detail } };
  expect(published).toEqual([{ cmdId: START.cmdId, cmdSeq: 1, state: "verified", detail, result }]);
  expect(RESULT_GUARDS["lane.start"](result)).toBe(true);
  expect(lines).toHaveLength(1);
  after.close();
});

test("an interrupted lane.start whose lane lanes.json records is ambiguous, never failed, when the host shows it absent", async () => {
  const dir = runnerDir();
  const state = new RunnerState(dir, { now: () => 1_000 });
  state.boot();
  // The runner restarted after saving lane-a's record and publishing lane.started, before recording the result.
  state.recordIntent({ cmdId: "lane-start:lane-a:1", cmdSeq: 1, type: "lane.start", epoch: 1, key: "lane-a" });
  // lane-b's start never got as far as a record.
  state.recordIntent({ cmdId: "lane-start:lane-b:1", cmdSeq: 2, type: "lane.start", epoch: 1, key: "lane-b" });
  const records: Record<string, { pane: string; tab: string }> = { "lane-a": { pane: "hc:t45", tab: "" } };
  const published: RunnerEventBodies["cmd.result"][] = [];
  await resolveInterrupted({
    now: () => 1_000, retry: unexpected, started: unexpected,
    ...noSends, state, observeLane: async () => ({ seen: "absent" }), recorded: (key) => records[key], publish: (body) => { published.push(body); },
  });
  const ambiguous = "interrupted lane.start; observed absent; lanes.json holds pane hc:t45";
  expect(published).toEqual([
    { cmdId: "lane-start:lane-a:1", cmdSeq: 1, state: "ambiguous", detail: ambiguous },
    { cmdId: "lane-start:lane-b:1", cmdSeq: 2, state: "failed", detail: "interrupted lane.start; observed absent" },
  ]);
  expect(state.command("lane-start:lane-a:1")?.state).toBe("ambiguous");
  expect(state.command("lane-start:lane-b:1")?.state).toBe("failed");
  state.close();

  // hc not answering with a record is ambiguous too, naming the record.
  const again = new RunnerState(runnerDir(), { now: () => 1_000 });
  again.boot();
  again.recordIntent({ cmdId: "lane-start:lane-a:2", cmdSeq: 1, type: "lane.start", epoch: 1, key: "lane-a" });
  const unknown: RunnerEventBodies["cmd.result"][] = [];
  await resolveInterrupted({
    now: () => 1_000, retry: unexpected, started: unexpected,
    ...noSends, state: again, observeLane: async () => { throw new Error("hc down"); }, recorded: (key) => records[key], publish: (body) => { unknown.push(body); },
  });
  expect(unknown).toEqual([
    { cmdId: "lane-start:lane-a:2", cmdSeq: 1, state: "ambiguous", detail: "interrupted lane.start; observed unknown; lanes.json holds pane hc:t45" },
  ]);
  again.close();
});

test("a resent final cmdId is answered again with its stored structured result, also after a runner restart, and its effect runs once", async () => {
  const dir = runnerDir();
  const clock = fakeClock(1_000);
  const published: RunnerEventBodies["cmd.result"][] = [];
  const logs: string[] = [];
  let closes = 0;
  let settled: () => void = () => {};
  const dispatcherFor = (state: RunnerState) => commandDispatcher({
    state, policy: DEFAULT_POLICY, realpath: (p) => p, log: (l) => { logs.push(l); },
    publish: (body) => { published.push(body); settled(); },
    effects: { "lane.close": async () => { closes += 1; return { detail: "closed tab t1", result: { closed: "tab", gone: true } }; } },
  });
  const close = (cmdSeq: number) => ({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq, type: "lane.close", body: { cmdId: "op:close-1", key: "lane-a", worktreeChecks: false } });

  const before = new RunnerState(dir, { now: clock.now });
  before.boot();
  const first = new Promise<void>((resolve) => { settled = resolve; });
  dispatcherFor(before)(close(1));
  await first;
  const answer: RunnerEventBodies["cmd.result"] = { cmdId: "op:close-1", cmdSeq: 1, state: "verified", detail: "closed tab t1", result: { closed: "tab", gone: true } };
  expect(published).toEqual([answer]);
  expect(before.command("op:close-1")).toMatchObject({ state: "verified", result: "closed tab t1", resultValue: { closed: "tab", gone: true } });

  // The supervisor resends the operation (its call timed out, or it restarted): the stored answer goes out again.
  dispatcherFor(before)(close(2));
  expect(published).toEqual([answer, answer]);
  before.close();

  // A restarted runner reads the stored result back from state.sqlite.
  const after = new RunnerState(dir, { now: clock.now });
  after.boot();
  dispatcherFor(after)(close(3));
  expect(published).toEqual([answer, answer, answer]);
  expect(closes).toBe(1);
  expect(logs.filter((l) => l.startsWith("RUNNER_CMD_REPLAYED"))).toEqual([
    "RUNNER_CMD_REPLAYED cmdId=op:close-1 type=lane.close state=verified",
    "RUNNER_CMD_REPLAYED cmdId=op:close-1 type=lane.close state=verified",
  ]);
  after.close();
});

test("a resent cmdId still at intent is left alone, and a string effect still answers without a result", async () => {
  const dir = runnerDir();
  const state = new RunnerState(dir, { now: () => 1_000 });
  state.boot();
  const published: RunnerEventBodies["cmd.result"][] = [];
  let release: (detail: string) => void = () => {};
  let settled: () => void = () => {};
  let runs = 0;
  const dispatch = commandDispatcher({
    state, policy: DEFAULT_POLICY, realpath: (p) => p, log: () => {},
    publish: (body) => { published.push(body); settled(); },
    effects: { "lane.observe": () => { runs += 1; return new Promise<string>((resolve) => { release = resolve; }); } },
  });
  const observe = (cmdSeq: number) => ({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq, type: "lane.observe", body: { cmdId: "obs-1", key: "lane-a" } });
  dispatch(observe(1));
  dispatch(observe(2));
  expect(published).toEqual([]);
  expect(runs).toBe(1);
  const done = new Promise<void>((resolve) => { settled = resolve; });
  release("present");
  await done;
  expect(published).toEqual([{ cmdId: "obs-1", cmdSeq: 1, state: "verified", detail: "present" }]);
  expect(state.command("obs-1")?.resultValue).toBeUndefined();
  state.close();
});

test("a result that cannot be published is logged, recorded final and answered again on resend", async () => {
  const dir = runnerDir();
  const state = new RunnerState(dir, { now: () => 1_000 });
  state.boot();
  const published: RunnerEventBodies["cmd.result"][] = [];
  let outboxDown = true;
  let logged: (line: string) => void = () => {};
  const failedLine = new Promise<string>((resolve) => { logged = (line) => { if (line.startsWith("RUNNER_CMD_FINISH_FAILED")) resolve(line); }; });
  const dispatch = commandDispatcher({
    state, policy: DEFAULT_POLICY, realpath: (p) => p, log: (line) => { logged(line); },
    publish: (body) => { if (outboxDown) throw new Error("outbox write failed"); published.push(body); },
    effects: { "lane.observe": async () => "present" },
  });
  const observe = (cmdSeq: number) => ({ v: 1, runner: "local", gen: 1, epoch: 1, cmdSeq, type: "lane.observe", body: { cmdId: "obs-1", key: "lane-a" } });
  dispatch(observe(1));
  expect(await failedLine).toBe("RUNNER_CMD_FINISH_FAILED cmdId=obs-1 type=lane.observe outbox write failed");
  expect(state.command("obs-1")?.state).toBe("verified");
  outboxDown = false;
  dispatch(observe(2));
  expect(published).toEqual([{ cmdId: "obs-1", cmdSeq: 1, state: "verified", detail: "present" }]);
  state.close();
});

test("final command records past the 30-day retention are pruned; intent rows and the command cursor stay", () => {
  const dir = runnerDir();
  const clock = fakeClock(1_000);
  const state = new RunnerState(dir, { now: clock.now });
  state.boot();
  state.recordIntent({ cmdId: "old-final", cmdSeq: 1, type: "lane.stop", epoch: 1, key: "lane-a" });
  state.recordResult("old-final", "verified", "stopped");
  state.recordIntent({ cmdId: "old-intent", cmdSeq: 2, type: "lane.start", epoch: 1, key: "lane-b" });
  clock.at += COMMAND_RETENTION_MS;
  state.recordIntent({ cmdId: "recent", cmdSeq: 3, type: "lane.send", epoch: 1, key: "lane-c" });
  state.recordResult("recent", "verified", "sent");
  clock.at += 1;
  expect(pruneCommandRecords(state, clock.now())).toBe(1);
  expect(state.command("old-final")).toBeUndefined();
  expect(state.command("old-intent")?.state).toBe("intent");
  expect(state.command("recent")?.state).toBe("verified");
  expect(state.cmdAck()).toBe(1);
  state.close();
});

test("with the runner's command records gone, the supervisor observes instead of resending: present is verified, hc silent is one OPERATION_AMBIGUOUS", async () => {
  const dir = runnerDir();
  const state = new RunnerState(dir, { now: () => 1_000 });
  state.boot();
  const status = async (cmdId: string): Promise<CommandStatusState> => state.command(cmdId)?.state ?? "unknown";
  let resent = 0;
  const emitted: string[] = [];
  const settle = (observe: () => Promise<Observation>) =>
    settleAttempted({ status, observe, resend: () => { resent += 1; }, emit: (line) => { emitted.push(line); } }, { cmdId: START.cmdId, key: "lane-a", type: "lane.start" });

  expect(await settle(async () => "present")).toBe("verified");
  expect(resent).toBe(0);
  expect(await settle(async () => { throw new Error("hc: connection refused"); })).toBe("ambiguous");
  expect(resent).toBe(0);
  expect(emitted.filter((l) => l.startsWith("OPERATION_AMBIGUOUS"))).toHaveLength(1);
  expect(await settle(async () => "absent")).toBe("retry");
  expect(resent).toBe(1);
  state.close();
});
