import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { LaneConversation } from "../../../../../src/lib/lane-conversation.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import { noPrClose } from "../src/done-close.ts";
import {
  CONTINUE_FORK_MAX_TOKENS, CONTINUE_RUNNER_WAIT_MS, conversationDigest, laneLinks, runContinuation, sendToClosedLane, sweepContinuations, withRecordedTexts,
} from "../src/lane-continue.ts";
import { laneOps, LaneOpsError, type LaneOps, type StartInput } from "../src/lane-ops.ts";
import { openLaneMessages, updateLaneMessage } from "../src/lane-messages.ts";
import { queueSteering } from "../src/ci-follow.ts";
import { laneSendId } from "../src/lane-send.ts";
import { launchQueue } from "../src/routing.ts";
import type { Lane } from "../src/registry.ts";
import { cliRunnerCall, serveCliRelay } from "../src/runner/cli-relay.ts";
import { HUB_FILE } from "../src/runner/hub.ts";
import { listenUnix } from "../src/runner/unix-transport.ts";
import { depsFor, fakeClock, fakePull, newWorld, storePath, withState } from "./fakes.ts";
import { enrollRunners } from "./runner-guard-world.ts";

// The owner's text to a closed lane, which one new lane that continues it takes.

const T0 = Date.parse("2026-12-03T09:00:00Z");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const said: LaneConversation = {
  entries: [
    { kind: "user", id: "1".repeat(16), text: "Fix the login form", at: T0 - 9_000 },
    { kind: "tool", id: "2".repeat(16), name: "bash", title: "Run the login tests", output: "a long log", at: T0 - 8_000 },
    { kind: "assistant", id: "3".repeat(16), text: "Fixed and merged.", at: T0 - 7_000 },
  ],
  more: false, state: null,
};

/** A closed lane `ap-7-1` of task 7 on the local runner, with a checkout of acme/app; its runner reads `conversation`. */
const setup = async (closed: Partial<Lane> = {}, conversation: () => LaneConversation = () => ({ ...said, fork: { session: "ses-1", tokens: 90_000 } })) => {
  const state = withState();
  cleanups.push(state.done);
  storePath(state.dir);
  enrollRunners(state.dir, "local");
  const db = new Database(join(state.dir, HUB_FILE));
  db.query("UPDATE runners SET workspaces = ? WHERE label = ?")
    .run(JSON.stringify({ declared: [{ repo: "acme/app", path: "/repos/app" }], detected: [], worktreeRoot: "/wt" }), "local");
  db.close();
  const world = newWorld(), clock = fakeClock(T0);
  world.sessionFork = true;
  const base = depsFor(world, clock, state.dir, { placement: { defaultMachine: "local", fallback: [], maxLanes: { local: 20 } } });
  const ops: LaneOps = {
    ...base.ops, exists: async (_machine, paths) => paths.map(() => false), connected: async () => true, conversation: async () => conversation(),
  };
  const deps: FlowDeps = { ...base, ops };
  const lane: Lane = {
    key: "ap-7-1", title: "Login form", thread: "toodo:thread/9", brief: join(state.dir, "old-brief.md"), done: "pr acme/app autopilot/7",
    openedAt: new Date(T0 - 10_000).toISOString(), closedAt: new Date(T0 - 5_000).toISOString(), status: "closed", task: 7, runner: "local",
    omoSession: "ses-1", reportVia: "cli", ...closed,
  };
  writeFileSync(lane.brief, "The original work.\n");
  await deps.registry.write(lane);
  const starts = () => world.ops.filter((o) => o.op === "start").map((o) => o.args as StartInput);
  const typed = () => world.ops.filter((o) => o.op === "send").map((o) => JSON.stringify(o.args));
  /** Sends a text without starting the lane, as a supervisor that stops right after recording it. */
  const record = (text: string, id: string, to = lane) => sendToClosedLane(deps, to, text, id, () => {});
  const input = (name: string, key = "ap-7-1-c1") => join(state.dir, "briefs", "continue-inputs", key, name);
  return { state, world, clock, deps, lane, starts, typed, record, input };
};

test("a text to a closed lane starts one lane that forks its session in a new worktree and serves its task", async () => {
  const h = await setup();
  const before = JSON.stringify(await h.deps.registry.read("ap-7-1"));
  expect(await h.record("Why did it fail?", "t1")).toEqual({ ok: true, delivery: "starting", laneKey: "ap-7-1-c1" });
  await runContinuation(h.deps, "ap-7-1");
  const [start, ...more] = h.starts();
  expect(more).toEqual([]);
  expect(start).toMatchObject({ key: "ap-7-1-c1", session: "ses-1", cwd: "/wt/app-ap-7-1-c1", done: "pr acme/app lane/ap-7-1-c1", thread: "toodo:thread/9" });
  expect(h.world.ops.filter((o) => o.op === "git").map((o) => o.args)).toEqual([
    { op: "fetch-branch", root: "/repos/app", remote: "origin", branch: "dev" },
    { op: "worktree-add", root: "/repos/app", path: "/wt/app-ap-7-1-c1", ref: "refs/remotes/origin/dev" },
  ]);
  expect(readFileSync(h.input("owner-messages.md"), "utf8")).toBe("Why did it fail?\n");
  const lane = await h.deps.registry.read("ap-7-1-c1");
  expect(lane).toMatchObject({ continues: "ap-7-1", parentTask: 7 });
  expect(lane?.task).toBeUndefined();
  expect(JSON.stringify(await h.deps.registry.read("ap-7-1"))).toBe(before);
  expect(laneLinks(h.state.dir, h.lane)).toEqual({ continuedIn: { laneKey: "ap-7-1-c1", state: "started" } });
  expect(laneLinks(h.state.dir, lane!)).toEqual({ continues: "ap-7-1" });
});

test("asking a closed lane how its command ended starts no lane", async () => {
  const h = await setup();
  const messages = openLaneMessages(h.deps.config);
  const queued = queueSteering(messages, h.clock.now(), h.lane, { id: laneSendId("ap-7-1", "t1"), subject: "owner", text: "/compact", refuseWhileAsking: true, confirm: false });
  updateLaneMessage(messages, queued, { state: "acked", command: { outcome: "running" } }, h.clock.now());
  messages.close();
  expect(await h.record("/compact", "t1")).toMatchObject({ ok: true, delivery: "delivered", command: { outcome: "ran" } });
  expect(laneLinks(h.state.dir, h.lane)).toBeUndefined();
});

test("texts that come together start one lane, and each reaches it once", async () => {
  const h = await setup();
  const replies = await Promise.all(["a", "b", "c", "a"].map((id) => sendToClosedLane(h.deps, h.lane, `text ${id}`, id, () => {})));
  expect(new Set(replies.map((r) => JSON.stringify(r)))).toEqual(new Set([JSON.stringify({ ok: true, delivery: "starting", laneKey: "ap-7-1-c1" })]));
  // One more comes once the brief is written, while the runner starts the lane.
  const start = h.deps.ops.start;
  const deps = { ...h.deps, ops: { ...h.deps.ops, start: async (input: StartInput) => { await h.record("late", "d"); return start(input); } } };
  await Promise.all([runContinuation(deps, "ap-7-1"), runContinuation(deps, "ap-7-1")]);
  expect(h.starts()).toHaveLength(1);
  const carried = readFileSync(h.input("owner-messages.md"), "utf8");
  for (const id of ["a", "b", "c"]) expect(carried.split(`text ${id}`)).toHaveLength(2);
  expect(h.typed().filter((args) => args.includes("late"))).toHaveLength(1);
  // The same text again is answered, not typed again.
  expect(await h.record("text a", "a")).toEqual({ ok: true, delivery: "delivered", laneKey: "ap-7-1-c1" });
  expect(h.typed()).toHaveLength(1);
});

test("a text to a lane that was continued goes to the open lane, and once that closed too a second lane continues it", async () => {
  const h = await setup();
  await h.record("first", "t1");
  await runContinuation(h.deps, "ap-7-1");
  expect(await h.record("second", "t2")).toMatchObject({ ok: true, laneKey: "ap-7-1-c1" });
  expect(h.typed()).toHaveLength(1);
  await h.deps.registry.patch("ap-7-1-c1", { status: "closed", closedAt: new Date(T0).toISOString(), omoSession: "ses-1" });
  expect(await h.record("third", "t3")).toEqual({ ok: true, delivery: "starting", laneKey: "ap-7-1-c2" });
  expect(laneLinks(h.state.dir, h.lane)).toEqual({ continuedIn: { laneKey: "ap-7-1-c2", state: "starting" } });
  await runContinuation(h.deps, "ap-7-1-c1");
  expect(h.starts().map((s) => s.key)).toEqual(["ap-7-1-c1", "ap-7-1-c2"]);
  expect(await h.deps.registry.read("ap-7-1-c2")).toMatchObject({ continues: "ap-7-1-c1", parentTask: 7 });
});

test("a session above the limit, or one omo cannot fork, starts fresh with a digest of the conversation", async () => {
  const forks = [{ session: "ses-1", tokens: CONTINUE_FORK_MAX_TOKENS }, { session: "ses-1", tokens: CONTINUE_FORK_MAX_TOKENS + 1 }, undefined];
  const sessions: (string | undefined)[] = [];
  for (const fork of forks) {
    const h = await setup({}, () => ({ ...said, ...(fork ? { fork } : {}) }));
    h.world.prList = [fakePull({ headRefName: "autopilot/7", title: "Fix the login form", body: "A keeps the session.", state: "MERGED" })];
    const handedIn = join(h.state.dir, "..", "research", "ap-7-1");
    await Bun.write(join(handedIn, "report.md"), "Chose A over B.\n");
    await Bun.write(join(handedIn, "screen.png"), "pixels");
    cleanups.push(() => { rmSync(handedIn, { recursive: true, force: true }); });
    await h.record("Go on", "t1");
    await runContinuation(h.deps, "ap-7-1");
    sessions.push(h.starts()[0]?.session);
    expect(existsSync(h.input("earlier-conversation.md"))).toBe(sessions.at(-1) === undefined);
    if (sessions.at(-1) !== undefined) continue;
    expect(readFileSync(h.input("earlier-conversation.md"), "utf8"))
      .toBe("### Received\n\nFix the login form\n\n- Ran bash: Run the login tests\n\n### The lane\n\nFixed and merged.\n");
    expect(readFileSync(h.input("earlier-instructions.md"), "utf8")).toBe("The original work.\n");
    expect(readFileSync(h.input("earlier-reports.md"), "utf8"))
      .toBe("# Pull request https://github.com/acme/app/pull/7 (MERGED): Fix the login form\n\nA keeps the session.\n\n# report.md\n\nChose A over B.\n");
    // Every file the brief names is shipped to the lane's runner.
    expect(h.starts()[0]?.files?.tree.files.map((f) => f.path.split("/").at(-1)).sort())
      .toEqual(["earlier-conversation.md", "earlier-instructions.md", "earlier-reports.md", "owner-messages.md"]);
    // The whole session is named for what the digest leaves out.
    expect(h.starts()[0]?.briefText).toContain("_ses-1.jsonl");
  }
  expect(sessions).toEqual(["ses-1", undefined, undefined]);
});

test("a digest reads back past the newest window until it is full, and holds no thought", async () => {
  const text = (id: string, words: string) => ({ kind: "assistant" as const, id: id.repeat(16), text: words });
  const thought = { kind: "thinking" as const, id: "a".repeat(16), ms: 5, text: "maybe" };
  const pages: Record<number, LaneConversation> = {
    20: { entries: [text("4", "Second.")], more: true, older: 10, state: null },
    10: { entries: [text("5", "First.")], more: false, state: null },
  };
  const read: number[] = [];
  const older = async (before: number) => { read.push(before); return pages[before]!; };
  const newest: LaneConversation = { entries: [thought, text("6", "Third.")], more: true, older: 20, state: null };
  expect(await conversationDigest(newest, older)).toBe(["First.", "Second.", "Third."].map((t) => `### The lane\n\n${t}\n`).join("\n"));
  expect(read).toEqual([20, 10]);
  const long = { ...newest, entries: Array.from({ length: 7 }, (_, i) => text(String(i), `${i}`.repeat(8_000))) };
  const digest = (await conversationDigest(long, older))!;
  expect(digest.length).toBeLessThanOrEqual(48_000);
  expect(digest).toContain("6".repeat(8_000));
  expect(digest).not.toContain("0".repeat(8_000));
  expect(read).toHaveLength(2);
});

test("a lane that cannot be continued is refused with why, and nothing is recorded or started", async () => {
  const fail = (code: "RUNNER_CONVERSATION_UNSUPPORTED" | "LANE_OP_FAILED", detail: string) => (): never => { throw new LaneOpsError(code, "local", detail); };
  const refused = async (closed: Partial<Lane>, conversation?: () => LaneConversation, change: (h: Awaited<ReturnType<typeof setup>>) => void = () => {}) => {
    const h = await setup(closed, conversation);
    change(h);
    const reply = await h.record("Go on", "t1");
    expect(laneLinks(h.state.dir, h.lane)).toBeUndefined();
    expect(h.starts()).toEqual([]);
    expect(launchQueue(h.state.dir)).toEqual([]);
    return reply.ok ? "ok" : reply.code;
  };
  expect(await refused({ webManual: true })).toBe("manual");
  expect(await refused({}, fail("LANE_OP_FAILED", "RUNNER_LANE_CONVERSATION ap-7-1 is not a lane this runner holds"))).toBe("no-session");
  expect(await refused({}, () => ({ entries: [], more: false, state: null }))).toBe("no-session");
  expect(await refused({}, fail("RUNNER_CONVERSATION_UNSUPPORTED", "the runner does not announce lane-conversation-v1"))).toBe("runner-outdated");
  expect(await refused({}, undefined, (h) => { (h.deps.ops as { connected: LaneOps["connected"] }).connected = async () => false; })).toBe("runner-away");
  expect(await refused({}, undefined, (h) => { h.world.runnerDown = true; })).toBe("no-slot");
});

test("the first text after a supervisor restart is taken while the runner is connected, and refused while it is not", async () => {
  const h = await setup();
  const unused = async (): Promise<never> => { throw new Error("unused"); };
  const path = join(h.state.dir, "cli");
  const listener = listenUnix(path);
  let live = false;
  cleanups.push(serveCliRelay(listener, { call: unused, query: unused, connected: () => live }, () => {}), () => { listener.close(); });
  /** Sends as the restarted supervisor does: its relay client has not asked for anything yet. */
  const send = () => {
    const { connected } = laneOps(cliRunnerCall(path), { now: h.clock.now });
    return sendToClosedLane({ ...h.deps, ops: { ...h.deps.ops, connected } }, h.lane, "Go on", "t1", () => {});
  };
  expect(await send()).toMatchObject({ ok: false, code: "runner-away" });
  expect(laneLinks(h.state.dir, h.lane)).toBeUndefined();
  live = true;
  expect(await send()).toEqual({ ok: true, delivery: "starting", laneKey: "ap-7-1-c1" });
  await runContinuation(h.deps, "ap-7-1");
  expect(h.starts().map((s) => s.key)).toEqual(["ap-7-1-c1"]);
});

test("a start that failed keeps the texts with its reason, and the next text starts the lane with all of them", async () => {
  const h = await setup();
  await h.record("first", "t1");
  const deps = { ...h.deps, which: () => null };
  await runContinuation(deps, "ap-7-1");
  expect(laneLinks(h.state.dir, h.lane)?.continuedIn).toMatchObject({ laneKey: "ap-7-1-c1", state: "failed", code: "start-failed" });
  expect(h.starts()).toEqual([]);
  expect(await h.record("second", "t2")).toEqual({ ok: true, delivery: "starting", laneKey: "ap-7-1-c1" });
  await runContinuation(h.deps, "ap-7-1");
  expect(readFileSync(h.input("owner-messages.md"), "utf8")).toBe("first\n\n---\n\nsecond\n");
  expect(laneLinks(h.state.dir, h.lane)?.continuedIn).toEqual({ laneKey: "ap-7-1-c1", state: "started" });
});

test("the sweep starts a recorded lane that a restart left unstarted", async () => {
  const h = await setup();
  await h.record("first", "t1");
  const started = Promise.withResolvers<void>();
  const start = h.deps.ops.start;
  await sweepContinuations({ ...h.deps, ops: { ...h.deps.ops, start: async (input) => { started.resolve(); return start(input); } } });
  await started.promise;
  expect(h.starts().map((s) => s.key)).toEqual(["ap-7-1-c1"]);
});

test("a start cut off before its texts were marked sends only those its brief does not carry, however alike they are", async () => {
  const h = await setup();
  await h.record("Why is that?", "t1");
  await h.record("Go on", "t2");
  await h.record("Go on", "t3");
  // What the process leaves when it ends once the lane is registered: the record as it was while the runner started it.
  const path = join(h.state.dir, "continuations", "ap-7-1.json");
  let left = "";
  const start = h.deps.ops.start;
  const cut = { ...h.deps, ops: { ...h.deps.ops, start: async (input: StartInput) => { left = readFileSync(path, "utf8"); return start(input); } } };
  await runContinuation(cut, "ap-7-1");
  writeFileSync(path, left);
  // Each of these is part of a text the brief carries.
  await h.record("is that?", "t4");
  await h.record("Go on", "t5");
  await runContinuation(h.deps, "ap-7-1");
  await runContinuation(h.deps, "ap-7-1");
  expect(h.starts()).toHaveLength(1);
  expect(readFileSync(h.input("owner-messages.md"), "utf8")).toBe("Why is that?\n\n---\n\nGo on\n\n---\n\nGo on\n");
  expect(h.typed()).toHaveLength(2);
  expect(h.typed()[0]).toContain("is that?");
  expect(h.typed()[1]).toContain("Go on");
});

test("a recorded start waits for a runner that is away after a restart, then says that it is", async () => {
  const h = await setup();
  await h.record("first", "t1");
  const away = { ...h.deps, ops: { ...h.deps.ops, connected: async () => false } };
  h.clock.at = T0 + CONTINUE_RUNNER_WAIT_MS - 1;
  await runContinuation(away, "ap-7-1");
  expect(laneLinks(h.state.dir, h.lane)?.continuedIn?.state).toBe("starting");
  h.clock.at = T0 + CONTINUE_RUNNER_WAIT_MS;
  await runContinuation(away, "ap-7-1");
  expect(laneLinks(h.state.dir, h.lane)?.continuedIn).toMatchObject({ state: "failed", code: "runner-away" });
  await h.record("second", "t2");
  await runContinuation(h.deps, "ap-7-1");
  expect(h.starts()).toHaveLength(1);
  expect(readFileSync(h.input("owner-messages.md"), "utf8")).toContain("first\n\n---\n\nsecond");
});

test("the new lane's conversation shows the texts its brief carried where they were sent", async () => {
  const h = await setup();
  await h.record("Why?", "t1");
  await runContinuation(h.deps, "ap-7-1");
  const lane = (await h.deps.registry.read("ap-7-1-c1"))!;
  const after = { kind: "assistant" as const, id: "4".repeat(16), text: "Because.", at: T0 + 1_000 };
  const shown = (conversation: LaneConversation, page = false) =>
    withRecordedTexts(h.state.dir, lane, conversation, page).entries.map((e) => ("text" in e ? e.text : e.kind));
  expect(shown({ ...said, entries: [...said.entries, after] })).toEqual(["Fix the login form", "tool", "Fixed and merged.", "Why?", "Because."]);
  expect(shown({ ...said, entries: [after], more: true })).toEqual(["Because."]);
  expect(shown(said, true)).toEqual(["Fix the login form", "tool", "Fixed and merged."]);
});

test("a continuing lane with no pull request closes on its report", async () => {
  const h = await setup();
  const checks = [{ signal: "pr acme/app lane/ap-7-1-c1", ok: false, detail: "no PR from lane/ap-7-1-c1" }];
  const report = join(h.state.dir, "..", "research", "ap-7-1-c1", "report.md");
  const lane: Lane = { ...h.lane, key: "ap-7-1-c1", task: undefined, parentTask: 7, continues: "ap-7-1", done: checks[0]!.signal };
  expect(await noPrClose(h.deps, lane, checks)).toBeUndefined();
  await Bun.write(report, "The answer.\n");
  cleanups.push(() => { rmSync(dirname(report), { recursive: true, force: true }); });
  expect(await noPrClose(h.deps, lane, checks)).toEqual({ reported: { report } });
  expect(await noPrClose(h.deps, { ...lane, continues: undefined }, checks)).toBeUndefined();
});
