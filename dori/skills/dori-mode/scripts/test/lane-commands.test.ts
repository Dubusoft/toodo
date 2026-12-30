import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callLane, commandCallId, LANE_CALLS_SUFFIX, readLaneCommandRun, readLaneCommands } from "../src/lane-commands.ts";
import { LANE_DAG_ENV, laneDagFile } from "../src/lane-dag.ts";
import { OMO_DAG_BRIDGE_SOURCE } from "../src/omo-dag-bridge.ts";

const KEY = "lane-a";
const savedEnv = process.env[LANE_DAG_ENV];
let home = "";
let stop = (): void => {};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lane-commands-"));
  jest.useFakeTimers();
});
afterEach(() => {
  stop();
  stop = () => {};
  jest.useRealTimers();
  rmSync(home, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env[LANE_DAG_ENV];
  else process.env[LANE_DAG_ENV] = savedEnv;
});

type Handler = (event: unknown, ctx: unknown) => void;
type Ui = Record<"notify" | "select" | "confirm", (...args: unknown[]) => unknown>;

/** The bridge in a stand-in omo whose `commands` run as omo runs them: from `sendUserMessage`, over the shared `ui`. */
const startLane = async (commands: Record<string, (ui: Ui) => unknown>, omo: { readonly pi?: object; readonly ctx?: object } = {}) => {
  process.env[LANE_DAG_ENV] = laneDagFile(KEY, home);
  const handlers = new Map<string, Handler[]>();
  const on = (name: string, handler: Handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); };
  const emit = (name: string, event: unknown = {}, ctx: unknown = {}) => { for (const handler of handlers.get(name) ?? []) handler(event, ctx); };
  const opened: string[] = [];
  const noted: unknown[] = [];
  const ui: Ui = {
    notify: (text) => { noted.push(text); },
    select: async () => { opened.push("select"); return "chosen"; },
    confirm: async () => { opened.push("confirm"); return true; },
  };
  const sent: { text: string; options: unknown }[] = [];
  const pi = {
    on, events: { on },
    getCommands: () => [
      ...Object.keys(commands).map((name) => ({ name, description: `Runs\n ${name}`, source: "extension" })),
      { name: "skill:review", source: "skill" },
    ],
    sendUserMessage: (text: string, options: unknown) => {
      sent.push({ text, options });
      const command = commands[text.slice(1).split(" ")[0] ?? ""];
      if (command) void command(ui);
      else emit("input", { text });
    },
    ...omo.pi,
  };
  const module = join(home, "bridge.js");
  writeFileSync(module, OMO_DAG_BRIDGE_SOURCE);
  ((await import(module)) as { default: (pi: unknown) => void }).default(pi);
  let idle = true;
  emit("session_start", { reason: "startup" }, {
    ui, isIdle: () => idle, sessionManager: { getSessionId: () => "01a2532f-0000-4000-8000-000000000001", getSessionFile: () => "/s/a.jsonl" },
    ...omo.ctx,
  });
  stop = () => emit("session_shutdown");
  return { sent, opened, noted, ui, work: () => { idle = false; } };
};

/** Time passes for the bridge's timers with each look at the answer, and never runs out for the runner. */
const clock = { now: () => 0, sleep: async (ms: number) => { jest.advanceTimersByTime(ms); await readdir(home); } };
const call = (id: string, run: string) => callLane({ clock, home }, KEY, id, { run });
const ranAs = (outcome: string, output?: string) => ({ kind: "reply", reply: { run: { outcome, ...(output === undefined ? {} : { output }) } } }) as never;

test("lists the commands the lane's omo offers, each description on one line", async () => {
  await startLane({ goal: () => {} });
  expect(await readLaneCommands({ clock, home }, KEY, "c1")).toEqual([{ name: "goal", description: "Runs goal" }, { name: "skill:review" }]);
  expect(readdirSync(`${laneDagFile(KEY, home)}${LANE_CALLS_SUFFIX}`)).toEqual([]);
});

test("a command runs with its arguments and what it says is its output", async () => {
  const lane = await startLane({ goal: (ui) => { ui.notify("\u001b[1mNo goal\u001b[0m"); ui.notify("Set one."); } });
  expect(await call("c1", "/goal show")).toEqual(ranAs("ran", "No goal\nSet one."));
  expect(lane.sent).toEqual([{ text: "/goal show", options: { expandPromptTemplates: true } }]);
  expect(lane.noted).toEqual(["\u001b[1mNo goal\u001b[0m", "Set one."]);
});

test("a command that says nothing is answered as run, and one for the agent as started, steered into a turn under way", async () => {
  const lane = await startLane({ quiet: () => {} });
  expect(await call("c1", "/quiet")).toEqual(ranAs("ran"));
  lane.work();
  expect(await call("c2", "/skill:review now")).toEqual(ranAs("started"));
  expect(lane.sent[1]).toEqual({ text: "/skill:review now", options: { expandPromptTemplates: true, deliverAs: "steer" } });
});

test("a menu a command would open in the terminal is cancelled, while others' menus open as ever", async () => {
  const chosen: unknown[] = [];
  const lane = await startLane({ pick: async (ui) => { chosen.push(await ui.select("Pick"), await ui.confirm("Sure?")); } });
  expect(await call("c1", "/pick")).toEqual(ranAs("terminal"));
  expect(chosen).toEqual([undefined, false]);
  expect(lane.opened).toEqual([]);
  expect(await lane.ui.select("Typed in the terminal")).toBe("chosen");
});

test("/compact runs only while the lane rests, and how a long one ended is asked for later", async () => {
  type Compaction = { customInstructions?: string; onComplete: (result: object) => void; onError: (error: Error) => void };
  const asked: Compaction[] = [];
  const lane = await startLane({}, { ctx: { compact: (options: Compaction) => { asked.push(options); } } });
  const ended = (messageId: string) => readLaneCommandRun({ clock, home }, KEY, `ask-${messageId}`, messageId);
  expect(await call(commandCallId("m1"), "/compact keep the plan")).toEqual(ranAs("running"));
  expect(asked[0]?.customInstructions).toBe("keep the plan");
  expect(await ended("m1")).toEqual({ outcome: "running" });
  asked[0]?.onComplete({ tokensBefore: 120_000 });
  await Promise.resolve();
  expect(await ended("m1")).toEqual({ outcome: "ran", output: "Compacted the conversation. It held 120,000 tokens before." });
  expect(await ended("m0")).toMatchObject({ outcome: "ran", output: expect.stringContaining("not known") });

  const failing = call(commandCallId("m2"), "/compact");
  while (asked.length < 2) await readdir(home);
  asked[1]?.onError(new Error("Already compacted"));
  expect(await failing).toEqual(ranAs("ran", "Not compacted: Already compacted"));
  lane.work();
  expect(await call(commandCallId("m3"), "/compact")).toEqual(ranAs("busy"));
  expect(asked).toHaveLength(2);
  expect(lane.sent).toEqual([]);
});

test("/model lists the models the lane can use and changes the session's, also while the lane works", async () => {
  const models = [
    { provider: "acme", id: "small", name: "Small" }, { provider: "acme", id: "large", name: "Large" },
    { provider: "other", id: "large", name: "Other Large" }, { provider: "away", id: "far", name: "Far" },
  ];
  const ctx = { model: models[1], scopedModels: [], modelRegistry: { getAvailable: () => models } };
  const lane = await startLane({ goal: () => {} }, { ctx, pi: {
    setSessionModel: async (model: (typeof models)[number]) => {
      if (model.provider === "away") return false;
      // The bridge reads the model from the session's context, a copy of this one.
      ctx.model = model;
      return true;
    },
  } });
  expect(await readLaneCommands({ clock, home }, KEY, "c1")).toEqual([
    { name: "model", description: expect.any(String) }, { name: "goal", description: "Runs goal" }, { name: "skill:review" },
    { name: "model acme/large", description: "Large (current)" }, { name: "model acme/small", description: "Small" },
    { name: "model other/large", description: "Other Large" }, { name: "model away/far", description: "Far" },
  ]);
  lane.work();
  expect(await call("c2", "/model small")).toMatchObject({ reply: { run: { outcome: "ran", output: expect.stringContaining("acme/small") } } });
  expect(ctx.model).toBe(models[0]);
  for (const [id, text, said] of [
    ["c3", "/model large", "name one of acme/large, other/large"], ["c4", "/model nothing", "no usable model"], ["c5", "/model away/far", "not signed in"],
  ] as const) expect(await call(id, text)).toMatchObject({ reply: { run: { outcome: "ran", output: expect.stringContaining(said) } } });
  expect(ctx.model).toBe(models[0]);
});

test("a repeated call gets the first one's answer and runs nothing", async () => {
  const lane = await startLane({ goal: (ui) => { ui.notify("ok"); } });
  expect(await call("c1", "/goal")).toEqual(ranAs("ran", "ok"));
  expect(await call("c1", "/goal")).toEqual(ranAs("ran", "ok"));
  expect(lane.sent).toHaveLength(1);
});

test("a text that names no command is left to go as a message", async () => {
  const lane = await startLane({ goal: () => {} });
  expect(await call("c1", "/nothing here")).toEqual({ kind: "reply", reply: { text: true } });
  expect(lane.sent).toEqual([]);
});

test("a lane without the bridge is told apart, and a call nobody takes is withdrawn", async () => {
  await expect(readLaneCommands({ clock, home }, KEY, "c1")).rejects.toThrow("RUNNER_LANE_NO_BRIDGE lane-a");
  await startLane({ goal: () => {} });
  stop();
  let now = 0;
  const passing = { now: () => now, sleep: async (ms: number) => { now += ms; } };
  expect(await callLane({ clock: passing, home }, KEY, "c2", { run: "/goal" })).toEqual({ kind: "unanswered" });
  expect(readdirSync(`${laneDagFile(KEY, home)}${LANE_CALLS_SUFFIX}`)).toEqual([]);
});
