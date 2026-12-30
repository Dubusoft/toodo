import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChatActivity } from "../../../../../src/lib/api.ts";
import { COMMANDS } from "../src/commands/index.ts";
import type { AwaitingReply } from "../src/inbox.ts";
import { activityStep, laneLineText, leadActivityPass, toolDoing } from "../src/lead-activity.ts";
import { LANE_CLI_COMMANDS } from "../src/runner/lane-cli.ts";

test("shell activity follows the first Dori subcommand, not a later command or the summary", () => {
  expect(toolDoing("eval", { code: 'tool.bash({ command: "dori inbox take && dori send" })' })).toBe("messages");
  expect(toolDoing("bash", { command: "/bin/dori send text" })).toBe("replying");
  expect(toolDoing("powershell", { command: "dori claim-done" })).toBe("lanes");
  expect(toolDoing("shell", { command: "cd work; dori toodo" })).toBe("tasks");
  expect(toolDoing("eval", { summary: "dori send", code: "print(1)" })).toBe("running");
  expect(toolDoing("bash", { command: "dori help; dori send" })).toBe("running");
});

test("tool families have distinct kinds and a to-do does not cover the running tool", () => {
  for (const [doing, names] of [
    ["reading", ["read", "grep", "glob", "find", "ls", "lsp_references"]],
    ["editing", ["edit", "write", "apply_patch"]],
    ["searching", ["web_search", "webfetch", "omo_browser_bridge"]],
    ["delegating", ["task", "agent", "workflow", "task_send", "task_output"]],
    ["tasks", ["mcp_toodo_get_task", "mcp_toodo_search_tasks", "mcp_toodo_update_task", "tools_toodo_start_task"]],
    ["working", ["other", "get_task", "mcp_other_get_task"]],
  ] as const) {
    for (const name of names) expect(toolDoing(name, null)).toBe(doing);
  }
  expect(toolDoing("todo", {})).toBeUndefined();
});

test("steps fit one line and reject technical text even beyond the cutoff", () => {
  expect(activityStep("  Review \n the\t change ")).toBe("Review the change");
  expect(activityStep("a".repeat(80))).toBe("a".repeat(80));
  expect(activityStep("😀".repeat(81))).toBe(`${"😀".repeat(79)}…`);
  for (const token of ["`", "/", "\\", "$", "<", ">", "{", "}", "--", "do_it", "a:b", "a.b", "name.ts:12", "dori send"]) {
    expect(activityStep(`${"a".repeat(81)} ${token}`)).toBeNull();
  }
  expect(activityStep(" \t ")).toBeNull();
});

test("lane lines keep prose with an aside and drop calls, commands and paths whole", () => {
  expect(laneLineText("Fixed the card layout (phones too) and reran the checks.")).toBe(
    "Fixed the card layout (phones too) and reran the checks.",
  );
  expect(laneLineText(`${"a ".repeat(100)}end`)).toHaveLength(160);
  for (const line of ["Calling render(lane) next", "Run git push now", "Reading src/app.tsx", "Set TOKEN=abc", "Then cd into it"]) {
    expect(laneLineText(line)).toBeUndefined();
  }
});

test("lane lines keep the agent's name and bare file names, and still drop dori commands, paths and secrets", () => {
  for (const line of [
    "Read the Dori settings", "Compare dori with the server", "Check notes.md and app.test.tsx.", "Read git.md again",
    "Restart omo", "Look at git, then at npm",
  ]) {
    expect(laneLineText(line)).toBe(line);
  }
  for (const line of [
    "Read docs/notes.md", "Read ~/notes.md", "Read notes.md/private", "Read .env.json", "Run python notes.py", "Run git -C", "Try omo host",
    "Call notes.ts(lane)", "Open process.env", "Open api.example.com", "Read key.pem", "Send Bearer abcdefghijk notes.md",
  ]) {
    expect(laneLineText(line)).toBeUndefined();
  }
  for (const command of [...Object.keys(COMMANDS), ...LANE_CLI_COMMANDS]) {
    expect(laneLineText(`Try dori ${command} next`)).toBeUndefined();
  }
});

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Advance the observer's deadlines on a manual clock; no terminal or core is running. */
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "activity-"));
  roots.push(root);
  const tokenFile = join(root, "token");
  writeFileSync(tokenFile, "fixture\n");
  const controller = new AbortController();
  const logs: string[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const state = {
    now: 0, id: "lead", available: true, status: 204, version: 0,
    activity: undefined as ChatActivity | undefined, awaiting: [] as AwaitingReply[], typingFails: false,
    background: 0, monitors: 0,
  };
  const typed: [ref: string, on: boolean, at: number][] = [];
  const pass = leadActivityPass({
    endpoint: { url: "http://localhost///", tokenFile }, signal: controller.signal,
    session: async () => state.id || undefined, now: () => state.now, log: (line) => logs.push(line),
    awaiting: () => state.awaiting,
    typing: async (ref, on) => {
      if (state.typingFails) throw new Error("unavailable");
      typed.push([ref, on, state.now]);
    },
    watch: {
      close: () => {},
      wait: async (_id, after, ms) => {
        if (!state.available) return undefined;
        if (after === state.version) state.now += ms ?? 0;
        return { version: state.version, activity: state.activity, failed: new Set<string>(), progress: new Map(),
          live: "not for chat",
          status: { monitors: { count: state.monitors, names: [] }, background: { count: state.background, names: [] } } };
      },
    },
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (!state.status) throw new Error("unavailable");
      return new Response(null, { status: state.status });
    },
  });
  const change = async (activity?: ChatActivity) => {
    state.activity = activity;
    state.version++;
    await pass();
  };
  const bodies = () => requests.map(({ init }) => JSON.parse(String(init.body)));
  return { pass, change, state, requests, bodies, logs, controller, typed };
};

const busy: ChatActivity = { doing: "working", step: null };
const owed = (id: number, ref: string, session = "lead"): AwaitingReply => ({ id: `toodo-chat:${id}`, ref, at: 0, session });

test("the typing dots are renewed where the working lead owes an answer, and stop there once it does not", async () => {
  const { change, pass, state, typed } = fixture();
  const [room, thread] = ["toodo:channel/1", "toodo:thread/3"];
  state.awaiting = [owed(10, room), owed(11, room), owed(12, thread)];
  await change(busy);
  expect(typed.splice(0)).toEqual([[room, true, 0], [thread, true, 0]]);
  // Past the server's 30 seconds, each pass holding until the next pane check.
  while (state.now < 60_000) await pass();
  const renewed = typed.splice(0).filter(([ref]) => ref === room).map(([, , at]) => at);
  expect(renewed.at(-1)).toBeGreaterThanOrEqual(50_000);
  expect(Math.max(...renewed.map((at, i) => at - (renewed[i - 1] ?? 0)))).toBeLessThan(30_000);
  // The thread's answer is out; the room still waits.
  state.awaiting = [owed(10, room)];
  await pass();
  expect(typed.filter(([ref]) => ref === thread).map(([, on]) => on)).toEqual([false]);
  expect(typed.filter(([ref, on]) => ref === room && !on)).toEqual([]);
});

test("a lead that waits between turns on work it started keeps the typing dots, one that only has a monitor does not", async () => {
  const { change, pass, state, typed } = fixture();
  state.awaiting = [owed(10, "toodo:channel/1")];
  state.background = 1;
  await change();
  while (state.now < 40_000) await pass();
  expect(typed.length).toBeGreaterThanOrEqual(3);
  expect(typed.every(([, on]) => on)).toBe(true);
  const renewed = typed.length;
  [state.background, state.monitors] = [0, 1];
  while (state.now < 80_000) await pass();
  expect(typed).toHaveLength(renewed);
});

test("an idle, lost or replaced lead renews no typing dots", async () => {
  const { change, pass, state, typed } = fixture();
  const room = "toodo:channel/1";
  state.awaiting = [owed(10, room)];
  await change(busy);
  expect(typed.splice(0)).toEqual([[room, true, 0]]);
  await change();
  while (state.now < 60_000) await pass();
  state.available = false;
  await pass();
  expect(typed).toEqual([]);
  // A new session works on something else: the message the last one acked is not its own.
  state.available = true;
  state.id = "replacement";
  state.now += 10_000;
  await change(busy);
  expect(typed.map(([ref, on]) => [ref, on])).toEqual([[room, false]]);
});

test("typing dots that could not be set are tried again, logged once, and hold back no activity", async () => {
  const { change, pass, state, typed, bodies, logs } = fixture();
  state.awaiting = [owed(10, "toodo:channel/1")];
  state.typingFails = true;
  await change(busy);
  await pass();
  expect(bodies()).toEqual([{ activity: busy }]);
  expect(logs).toEqual(["LEAD_TYPING_FAILED unavailable"]);
  state.typingFails = false;
  await pass();
  expect(typed.map(([ref, on]) => [ref, on])).toEqual([["toodo:channel/1", true]]);
});

test("only changed activity crosses loopback, with a refresh during silence and one clear on idle", async () => {
  const { change, pass, state, requests, bodies } = fixture();
  const reading: ChatActivity = { doing: "reading", step: null };
  await change(reading);
  await change({ ...reading });
  expect(requests[0]).toMatchObject({
    url: "http://localhost/mcp/lead-activity",
    init: { method: "PUT", headers: { authorization: "Bearer fixture", "content-type": "application/json" } },
  });
  await pass();
  expect(state.now).toBeGreaterThan(0);
  expect(bodies()).toEqual([{ activity: reading }]);
  state.now = 60_000;
  await change(reading);
  const step = { ...reading, step: "Check results" };
  await change(step);
  await change();
  state.now += 90_000;
  await change();
  expect(bodies()).toEqual([reading, reading, step, null].map((activity) => ({ activity })));
});

test("a changed text alone is pushed, and the same text is not pushed again", async () => {
  const { change, bodies } = fixture();
  const review: ChatActivity = { doing: "running", step: null, text: "Review the results" };
  await change(review);
  await change({ ...review });
  const layout = { ...review, text: "Check the layout" };
  await change(layout);
  const plain = { doing: "running" as const, step: null };
  await change(plain);
  expect(bodies()).toEqual([review, layout, plain].map((activity) => ({ activity })));
});

test("loss of the observer or lead clears activity, and shutdown stops pushes", async () => {
  const { change, pass, state, bodies, controller } = fixture();
  await change(busy);
  state.available = false;
  await pass();
  await pass();
  state.available = true;
  await change(busy);
  state.id = "";
  state.now += 10_000;
  await pass();
  controller.abort();
  state.id = "replacement";
  state.now += 10_000;
  await change(busy);
  expect(bodies()).toEqual([busy, null, busy, null].map((activity) => ({ activity })));
});

test("failed pushes retry even unchanged and log once until a successful push", async () => {
  const { change, state, logs, bodies } = fixture();
  state.status = 503;
  await change();
  state.status = 0;
  await change();
  expect(logs).toHaveLength(1);
  state.status = 204;
  await change();
  expect(bodies()).toEqual([{ activity: null }, { activity: null }, { activity: null }]);
  state.status = 500;
  await change({ doing: "writing", step: null });
  expect(logs).toHaveLength(2);
});
