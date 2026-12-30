import { afterEach, expect, test } from "bun:test";
import { REPORTED_QUESTION } from "../src/ask-user.ts";
import { LANE_QUESTION_TOOL_DOC, parseDecisionText, parseQuestionsText } from "../src/runner/decision-text.ts";
import { laneActivityPass, RunnerLanes } from "../src/runner/lanes.ts";
import type { ClosedCall, OmoQuestion } from "../src/runner/omo-watch.ts";
import { STARTUP_GRACE_MS } from "../src/runner/serve.ts";
import { fakeClock, withState } from "./fakes.ts";
import { hcAnswer, newHcWorld, sentTo } from "./runner-hc-world.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });
const key = "lane-a";
const question = { question: "[Region] Where?", options: ["East", "West"], truncated: false };
const widget = "? Question pending (1 unanswered) · 30m\n  Region - Where?\n  [ East ]  [ West ]";

/** A real lane record across runner restarts, with the terminal and its live question map under test control. */
const setup = async () => {
  const state = withState();
  cleanups.push(state.done);
  const clock = fakeClock(1_800_000_000_000);
  const world = newHcWorld();
  world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle", cwd: "/repo" }];
  const calls = new Map<string, readonly OmoQuestion[]>();
  const closed = new Map<string, ClosedCall>();
  const events: [string, unknown][] = [];
  const commands: string[][] = [];
  /** The session id the pass resolves for the lane, and what the pass itself publishes. */
  const resolved = { id: "session" };
  const passEvents: [string, unknown][] = [];
  const make = () => {
    const lanes = new RunnerLanes({
      runnerDir: state.dir, clock, sendRpc: false, realpath: (p) => p,
      policy: { agents: {}, allowedRoots: ["/repo"], sandbox: "optional", jobs: "allow" },
      publish: (type, body) => { events.push([type, body]); },
      run: async (argv) => {
        commands.push([...argv]);
        const result = hcAnswer(world, argv);
        if (!result) throw new Error(`Unexpected command: ${argv[0]}`);
        return result;
      },
    });
    const pass = laneActivityPass({
      lanes: {
        records: () => lanes.records(), activitySessions: async () => new Map([[key, resolved.id]]),
        sampleQuestions: lanes.sampleQuestions.bind(lanes),
      },
      client: { connected: true, activity: undefined }, now: clock.now, signal: new AbortController().signal,
      publish: (type, body) => { passEvents.push([type, body]); },
      watch: {
        activity: () => undefined, questions: () => calls, release: () => {},
        modelStop: () => undefined, takeClosed: () => { const taken = new Map(closed); closed.clear(); return taken; },
      },
    });
    return { lanes, pass };
  };
  const runner = make();
  await runner.lanes.adopt({ cmdId: "a", key, pane: "hc:t1", mode: "ulw", model: "m1" });
  clock.at += STARTUP_GRACE_MS + 1;
  events.length = 0;
  await runner.pass();
  return { ...runner, make, world, events, calls, closed, commands, clock, resolved, passEvents };
};

test("a newly resolved omo session is published once, and again only when it changes", async () => {
  const t = await setup();
  expect(t.passEvents).toEqual([["lane.progress", { key, omoSession: "session" }]]);
  await t.pass();
  t.clock.at += 10_001;
  await t.pass();
  expect(t.passEvents).toHaveLength(1);
  t.resolved.id = "session-2";
  t.clock.at += 10_001;
  await t.pass();
  expect(t.passEvents).toEqual([
    ["lane.progress", { key, omoSession: "session" }], ["lane.progress", { key, omoSession: "session-2" }],
  ]);
});

test("a reported call that closes in omo is published once as closed, and an unreported one is not", async () => {
  const t = await setup();
  t.calls.set("call", [question]);
  await t.pass();
  t.calls.delete("call");
  t.closed.set("call", { questions: [question] });
  t.closed.set("other", { questions: [{ question: "Never reported?", options: ["A", "B"], truncated: false }] });
  t.events.length = 0;
  await t.pass();
  await t.pass();
  expect(t.events).toEqual([["lane.progress", { key, questionClosed: [question.question] }]]);
});

test("a reported call that timed out in omo is published once as timed out, and an unreported one is not", async () => {
  const t = await setup();
  const second = { question: "Which?", options: ["A", "B"], truncated: false };
  t.calls.set("call", [question, second]);
  await t.pass();
  t.calls.delete("call");
  t.closed.set("call", { questions: [question, second], timedOut: true });
  t.closed.set("other", {
    questions: [{ question: "Never reported?", options: [], truncated: false }], timedOut: true,
  });
  t.events.length = 0;
  await t.pass();
  await t.pass();
  expect(t.events).toEqual([["lane.progress", { key, questionTimedOut: [question.question, second.question] }]]);
});

test("a hidden call shown after the open one closes is reported as a question form, and no blocked report goes to the lead", async () => {
  const t = await setup();
  t.calls.set("open", [question]);
  await t.pass();
  t.calls.delete("open");
  t.closed.set("open", { questions: [question] });
  t.calls.set("hidden", [{ question: "Ship now?", options: ["Yes", "No"], truncated: false }]);
  t.events.length = 0;
  await t.pass();
  expect(t.events).toContainEqual(["lane.progress", { key, questionClosed: [question.question] }]);
  expect(t.events).toContainEqual(["lane.report", { key, kind: "question", text: expect.any(String) }]);
  expect(t.events.filter(([type]) => type === "lane.report")).toHaveLength(1);
  expect(t.events.some(([, body]) => (body as { kind?: string }).kind === "blocked")).toBe(false);
});

test("without an activity subscriber each item is queued once, including across a restart", async () => {
  const t = await setup();
  const options = Array.from({ length: 9 }, (_, i) => `choice ${i}`);
  t.calls.set("call", [question, { question: "Which?", options, truncated: true },
    { question: "Details?", options: ["One"], truncated: false }]);
  await t.pass();
  await t.pass();
  await t.make().pass();
  expect(t.events).toEqual([
    ["lane.report", { key, kind: "question", text: expect.any(String) }],
    ["lane.report", { key, kind: "question", text: expect.any(String) }],
    ["lane.report", { key, kind: "question", text: expect.stringMatching(/^QUESTIONS v1\n/) }],
    ["lane.asking", { key, text: REPORTED_QUESTION }],
  ]);
  // A question with too few options to choose from is still a form, answered in the owner's own words.
  expect(parseQuestionsText((t.events[2]?.[1] as { text: string }).text)?.items).toEqual([
    expect.objectContaining({ id: "Q1", question: "Details?", options: ["One"], recommend: null, allowText: true }),
  ]);
  const decisions = t.events.flatMap(([, body]) =>
    body && typeof body === "object" && "text" in body && typeof body.text === "string"
      ? parseDecisionText(body.text) ?? [] : []);
  expect(decisions).toMatchObject([
    { question: question.question, options: question.options, doc: LANE_QUESTION_TOOL_DOC, recommend: 1, blocking: true },
    { question: "Which?", options, reason: expect.stringContaining("9") },
  ]);
});

test("a call with several questions is one report holding every question as asked, queued once across a restart", async () => {
  const t = await setup();
  const second = { question: "Which?", options: ["A", "B", "C"], truncated: false };
  t.calls.set("call", [question, second]);
  await t.pass();
  await t.make().pass();
  const reports = t.events.filter(([type]) => type === "lane.report");
  expect(reports).toEqual([["lane.report", { key, kind: "question", text: expect.stringMatching(/^QUESTIONS v1\n/) }]]);
  const body = reports[0]?.[1] as { text: string };
  expect(parseQuestionsText(body.text)).toEqual({ doc: LANE_QUESTION_TOOL_DOC, items: [
    expect.objectContaining({ id: "Q1", question: question.question, options: question.options, recommend: null, allowText: true }),
    expect.objectContaining({ id: "Q2", question: second.question, options: second.options, recommend: null, allowText: true }),
  ] });
});

test("a call with one question without options is one QUESTIONS v1 report of a text-only item, queued once across a restart", async () => {
  const t = await setup();
  const free = { question: "What should the release be called?", options: [], truncated: false };
  t.calls.set("call", [free]);
  await t.pass();
  await t.make().pass();
  const reports = t.events.filter(([type]) => type === "lane.report");
  expect(reports).toEqual([["lane.report", { key, kind: "question", text: expect.stringMatching(/^QUESTIONS v1\n/) }]]);
  expect(parseQuestionsText((reports[0]?.[1] as { text: string }).text)).toEqual({ doc: LANE_QUESTION_TOOL_DOC, items: [
    expect.objectContaining({ id: "Q1", question: free.question, options: [], recommend: null, allowText: true }),
  ] });
});

test("a call mixing a question with options and one without is one form", async () => {
  const t = await setup();
  t.calls.set("call", [question, { question: "Anything else?", options: [], truncated: false }]);
  await t.pass();
  const reports = t.events.filter(([type]) => type === "lane.report");
  expect(reports).toHaveLength(1);
  expect(parseQuestionsText((reports[0]?.[1] as { text: string }).text)?.items.map((i) => [i.id, i.options])).toEqual([
    ["Q1", question.options], ["Q2", []],
  ]);
});

test("a lane back at work after an objection still reports its question, and a paused lane does not", async () => {
  const t = await setup();
  await t.lanes.notify({ cmdId: "n1", key, status: "not-done" });
  t.calls.set("call", [question]);
  await t.pass();
  expect(t.events.filter(([type]) => type === "lane.report")).toEqual([
    ["lane.report", { key, kind: "question", text: expect.stringMatching(/^DECISION v2\n/) }],
  ]);
  await t.lanes.notify({ cmdId: "n2", key, status: "paused" });
  t.events.length = 0;
  t.calls.set("other", [{ question: "Which?", options: ["A", "B"], truncated: false }]);
  await t.pass();
  expect(t.events.filter(([type]) => type === "lane.report")).toEqual([]);
});

test("a call with a question already reported on its own is not reported again as a whole", async () => {
  const t = await setup();
  t.calls.set("call", [question]);
  await t.pass();
  t.calls.set("call", [question, { question: "Which?", options: ["A", "B"], truncated: false }]);
  await t.pass();
  expect(t.events.filter(([type]) => type === "lane.report")).toEqual([
    ["lane.report", { key, kind: "question", text: expect.stringMatching(/^DECISION v2\n/) }],
  ]);
});

test("a live question guards steering before sampling and holds recovery even without a readable dialog", async () => {
  const t = await setup();
  t.calls.set("call", [question]);
  const opts = { mode: "guarded", refuseWhileAsking: true } as const;
  expect((await t.lanes.send(key, "hello", false, opts)).result.refusal).toContain("RUNNER_LANE_ASKING");
  t.world.screen = "Operation aborted";
  expect((await t.lanes.observe(key)).result.turn?.hold).toBe("question");
  t.world.screen = widget;
  expect(await t.lanes.askTick()).toEqual([]);
  await t.pass();
  t.world.screen = "❯ \n";
  await t.lanes.askTick();
  expect((await t.lanes.send(key, "East", false, { mode: "guarded" })).result.delivery).toBe("sent");
  t.calls.clear();
  await t.pass();
  await t.lanes.askTick();
  await t.pass();
  expect(t.lanes.records()[key]?.lastAsk).toBeUndefined();
  expect(t.events.filter(([type]) => type !== "lane.state")).toEqual([
    ["lane.asking", { key, text: REPORTED_QUESTION }],
    ["lane.report", { key, kind: "question", text: expect.any(String) }],
    ["lane.progress", { key, askingCleared: true }],
  ]);
  expect((await t.lanes.send(key, "late answer", false, opts)).result.delivery).toBe("sent");
  expect(sentTo(t.commands)).toEqual(["East", "late answer"]);
});

test("a restart without mirror replay keeps the reported prompt quiet but still raises permission lists", async () => {
  const t = await setup();
  t.calls.set("call", [question]);
  await t.pass();
  t.world.screen = widget;
  await t.lanes.askTick();
  t.calls.clear();
  const restarted = t.make();
  expect(await restarted.lanes.askTick()).toEqual([]);
  t.calls.set("another", [question]);
  await restarted.pass();
  t.world.screen = ["─".repeat(40), "Permission required: write", "", "→ Allow once", "  Deny", "",
    "↑↓ navigate  enter select  esc/ctrl+c cancel"].join("\n");
  expect(await restarted.lanes.askTick()).toEqual([key]);
  expect(t.events.at(-1)).toEqual(["lane.asking", { key, text: expect.stringContaining("Permission required: write") }]);
  expect(t.events.filter(([type]) => type === "lane.report")).toHaveLength(2);
});
