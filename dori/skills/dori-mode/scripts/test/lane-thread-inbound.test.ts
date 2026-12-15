import { afterEach, expect, test } from "bun:test";

import { deliverDecisionAnswerNow, deliverLaneMessages } from "../src/ci-follow.ts";
import { routeToodoOwnerMessage } from "../src/decision-toodo-cards.ts";
import { eventClass } from "../src/event-policy.ts";
import type { LaneThreadRouting } from "../src/lane-thread-inbound.ts";
import { type LaneMessage, SqliteLaneMessages } from "../src/lane-messages.ts";
import { RUNNER_LANE_CLI } from "../src/launch-footer.ts";
import { ToodoChat, type ToodoChatMessage } from "../src/messenger/toodo-chat.ts";
import { openOperations } from "../src/operations.ts";
import { openLaneDecision } from "../src/owner-decisions.ts";
import { OwnerQuestions, questionServer } from "../src/owner-questions.ts";
import type { Lane } from "../src/registry.ts";
import { serializeDecisionText } from "../src/runner/decision-text.ts";
import { BUILT_IN } from "../src/tunables.ts";
import { depsFor, fakeClock, newWorld, storePath, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });

const lane: Lane = { key: "demo-lane", title: "Demo", thread: "toodo:thread/19", pane: "hc:t1", task: 56,
  brief: "/brief.md", done: "verified", openedAt: "2026-12-01T00:00:00.000Z" };
const body = "  Can you clarify?\n\n  Keep  the spacing.\n";
const owner: ToodoChatMessage = { id: 50, place: { kind: "thread", id: 19 }, author: "user", body, attachments: [] };

const world = (...lanes: Lane[]) => {
  const state = withState();
  const deps = depsFor(newWorld(), fakeClock(2_000), state.dir, {});
  const store = new SqliteLaneMessages(storePath(state.dir));
  cleanups.push(state.done, () => store.close());
  const replies: Record<string, unknown>[] = [];
  const emitted = new Map<string, string>();
  const attempts: LaneMessage[] = [];
  const logs: string[] = [];
  const chatCalls: string[] = [];
  const fail = { reply: false, attempt: false, list: false, runner: false, ack: false, capability: false };
  const server = questionServer(deps.tunables.toodoWriter.url);
  const questions = new OwnerQuestions(store);
  const chat = new ToodoChat({
    capabilities: async () => ({ effectKey: !fail.capability, takeIds: true, statusLine: true }),
    call: async (name, args = {}) => {
      chatCalls.push(name);
      if (name === "list_threads") {
        if (fail.list) throw new Error("list failed");
        return [{ id: 19, taskId: 56, status: "open", awaitingAt: null }];
      }
      if (name === "update_thread") return {};
      if (name === "ack_chat") {
        expect(questions.get(server, 50)?.state).toBe("assigned");
        expect(store.get("owner-q-50")).toBeDefined();
        if (fail.ack) throw new Error("ack response lost");
        return {};
      }
      if (name === "reply_in_chat") {
        replies.push(args);
        if (fail.reply) throw new Error("reply failed");
        return { id: 100, channelId: 1, threadId: args.thread_id, author: "agent", body: args.body, attachments: [] };
      }
      throw new Error(`unexpected tool ${name}`);
    },
    uploadAttachment: async () => { throw new Error("unexpected upload"); },
    attachment: async () => { throw new Error("unexpected download"); },
  });
  // The journal also dedupes stable ids across routing replays.
  const emit = (id: string, line: string): void => { if (!emitted.has(id)) emitted.set(id, line); };
  const routing: LaneThreadRouting = {
    stateDir: state.dir, store: () => store, lanes: async () => lanes, now: deps.clock.now,
    emit: async (id, line) => { emit(id, line); }, log: (line) => { logs.push(line); },
    attempt: async (message) => { attempts.push(message); if (fail.attempt) throw new Error("attempt failed"); },
    questions: { server, ackMs: () => 2_000, runnerSupported: () => !fail.runner },
  };
  const route = (m = owner) => routeToodoOwnerMessage(routing, () => chat, m);
  return { deps, lanes, store, chat, route, emit, emitted, attempts, replies, logs, chatCalls, fail, questions, server };
};

const cLane: Lane = { ...lane, conversation: "c", fileRun: { id: "run-one" } as NonNullable<Lane["fileRun"]> };

test("C union deduplicates a task and explicit match, commits steering before ack, and replays without a notice", async () => {
  const w = world(cLane, { ...lane, key: "old", status: "closed" });
  w.fail.ack = true;
  await expect(w.route()).rejects.toThrow("ack response lost");
  const q = w.questions.get(w.server, 50)!;
  expect(q.token).toMatch(/^[a-f0-9]{16}$/);
  const text = w.store.get("owner-q-50")!.text;
  expect(text).toContain(`report demo-lane reply --to 50 --token ${q.token}`);
  expect(text).toContain(`report demo-lane blocked --to 50 --token ${q.token}`);
  w.fail.ack = false;
  expect(await w.route()).toBe("direct");
  expect(w.store.list()).toHaveLength(1);
  expect(w.chatCalls).toEqual(["list_threads", "ack_chat", "ack_chat"]);
  expect(w.replies).toEqual([]);
  expect(eventClass(w.emitted.get("owner-question-assigned:50")!, BUILT_IN.eventPolicy)).toBe("engine-only");
});

test("C task-only bindings route directly without creating or reopening a thread", async () => {
  const w = world({ ...cLane, thread: "none" });
  expect(await w.route()).toBe("direct");
  expect(w.chatCalls).toEqual(["list_threads", "ack_chat"]);
});

test.each([
  ["mixed explicit C and legacy task binding", [cLane, { ...lane, key: "legacy", thread: "none" }]],
  ["mixed explicit legacy and C task binding", [lane, { ...cLane, key: "c-task", thread: "none" }]],
  ["paused C lane", [{ ...cLane, status: "paused" as const }]],
  ["owner-driven C lane", [{ ...cLane, webManual: true }]],
  ["C lane without a pane", [{ ...cLane, pane: "" }]],
  ["C task binds a different thread", [{ ...cLane, thread: "toodo:thread/20" }]],
  ["C explicit lane binds a different task", [{ ...cLane, task: 57 }]],
] as const)("%s goes to the lead with no notice", async (_name, lanes) => {
  const w = world(...lanes);
  expect(await w.route()).toBe("lead");
  expect(w.store.list()).toEqual([]);
  expect(w.chatCalls).toEqual(["list_threads"]);
});

test.each(["runner", "list", "capability"] as const)("C %s failure goes to the lead with no notice", async (key) => {
  const w = world(cLane);
  w.fail[key] = true;
  expect(await w.route()).toBe("lead");
  expect(w.store.list()).toEqual([]);
  expect(w.replies).toEqual([]);
});

test("immediate and periodic delivery cannot send a stale copy of handed-over steering", async () => {
  const w = world(cLane);
  await w.deps.registry.write(cLane);
  expect(await w.route()).toBe("direct");
  const stale = w.store.get("owner-q-50")!;
  w.questions.handover(w.questions.get(w.server, 50)!, "owner took over", w.deps.clock.now());
  const operations = openOperations(w.deps.config);
  cleanups.push(() => operations.close());
  let sends = 0;
  const flow = { ...w.deps, ops: { ...w.deps.ops, send: async () => { sends++; return "delivered" as const; } } };
  await deliverDecisionAnswerNow(flow, operations, w.store, stale);
  // Simulate a queued row visible to an earlier delivery pass.
  w.store.put(stale);
  await deliverLaneMessages(flow, operations, w.store, w.emit);
  expect(sends).toBe(0);
  expect(w.store.get(stale.id)?.state).toBe("superseded");
});

test("an explicitly bound working lane gets the verbatim message, digest, immediate attempt and owner receipt", async () => {
  const w = world(lane);
  expect(await w.route()).toBe("direct");
  const [message] = w.store.list();
  expect(message).toMatchObject({ id: "owner-msg-50", subject: "owner-msg:50", lane: lane.key, state: "queued",
    whileWorking: true, refuseWhileAsking: true,
    text: `[dori] Owner wrote in your task thread toodo:thread/19 (message 50), delivered to you directly; the lead only gets a copy:\n${body}\n---\n`
      + `Answer the owner in the thread with dori report demo-lane progress (or milestone). If it asks for new work outside your brief, `
      + `a money or subscription choice, or an irreversible operation, do not act on it: hand it to the lead with `
      + `dori report demo-lane blocked --text "owner message toodo:thread/19/50 needs the lead: <why>". Confirm you got this message: dori report ack owner-msg-50`,
  });
  const digest = "OWNER_MESSAGE_TO_LANE demo-lane toodo:thread/19 50 owner-msg-50 owner Can you clarify? Keep the spacing.";
  expect([...w.emitted]).toEqual([["owner-msg-lane:50", digest]]);
  expect(eventClass(digest, BUILT_IN.eventPolicy)).toBe("lead-digest");
  expect(w.attempts).toHaveLength(1);
  expect(w.attempts[0]).toEqual(message);
  expect(w.replies).toEqual([{ thread_id: 19, handles: [50], body: expect.stringContaining(lane.key) }]);
  expect(w.chatCalls).toEqual(["reply_in_chat"]);
});

test("without an open thread match, list_threads resolves the task and a remote lane gets its runner CLI", async () => {
  const w = world({ ...lane, thread: "discord:11/22", machine: "mini" }, { ...lane, key: "old-lane", status: "closed" });
  expect(await w.route()).toBe("direct");
  expect(w.chatCalls).toEqual(["list_threads", "reply_in_chat"]);
  const text = w.store.get("owner-msg-50")?.text ?? "";
  expect(text).toContain(`${RUNNER_LANE_CLI} report demo-lane progress`);
  expect(text).toContain(`${RUNNER_LANE_CLI} report demo-lane blocked`);
  expect(text).toEndWith(`${RUNNER_LANE_CLI} report ack owner-msg-50`);
});

const leadCases: { name: string; lanes: Lane[]; patch?: Partial<ToodoChatMessage> }[] = [
  { name: "no lane", lanes: [] },
  { name: "paused lane", lanes: [{ ...lane, status: "paused" }] },
  { name: "done-claimed lane", lanes: [{ ...lane, status: "done-claimed" }] },
  { name: "ineligible explicit match even when a task-bound lane could work", lanes: [{ ...lane, status: "paused" }, { ...lane, key: "task-lane", thread: "discord:11/22" }] },
  { name: "two open matches even when one is paused", lanes: [lane, { ...lane, key: "other-lane", status: "paused" }] },
  { name: "two task matches", lanes: [{ ...lane, thread: "discord:11/22" }, { ...lane, key: "other-lane", thread: "discord:11/23" }] },
  { name: "lane without a pane", lanes: [{ ...lane, pane: "" }] },
  { name: "web-manual lane", lanes: [{ ...lane, webManual: true }] },
  { name: "owner takeover", lanes: [{ ...lane, ownerTakeover: { since: lane.openedAt, lease: "lease" } }] },
  { name: "channel message", lanes: [lane], patch: { place: { kind: "channel", id: 1 } } },
  { name: "attachment", lanes: [lane], patch: { attachments: [{ id: 12, name: "file", contentType: "text/plain", size: 1 }] } },
  { name: "explicit lead marker", lanes: [lane], patch: { body: " \n @LEAD please take this" } },
  { name: "explicit Dori marker", lanes: [lane], patch: { body: "  @DoRi please take this" } },
];
for (const { name, lanes, patch } of leadCases) {
  test(`${name} leaves the message to the lead`, async () => {
    const w = world(...lanes);
    expect(await w.route({ ...owner, ...patch })).toBe("lead");
    expect(w.store.list()).toEqual([]);
    expect([...w.emitted]).toEqual([]);
    expect(w.replies).toEqual([]);
    expect(w.attempts).toEqual([]);
    if (lanes.some((l) => l.thread === lane.thread)) expect(w.chatCalls).toEqual([]);
  });
}

test("a waiting decision keeps free text with the lead before a lane can take it, including on replay", async () => {
  const w = world(lane);
  await openLaneDecision({ config: w.deps.config, toodo: () => w.chat, now: w.deps.clock.now, home: "/home/test" }, lane, {
    id: "question",
    text: serializeDecisionText({ question: "Which path?", options: ["Keep", "Replace"], recommend: 1, reason: "smaller", waiting: "the choice", blocking: true }),
  });
  w.replies.length = 0;
  expect(await w.route()).toBe("lead");
  expect(await w.route()).toBe("lead");
  expect(w.store.list()).toEqual([]);
  expect([...w.emitted.keys()]).toEqual(["owner-decision-answered:d1"]);
  expect(w.replies).toEqual([]);
});

test("free text naming none of several waiting decisions stays with the lead", async () => {
  const w = world(lane);
  const ctx = { config: w.deps.config, toodo: () => w.chat, now: w.deps.clock.now, home: "/home/test" };
  for (const id of ["first", "second"]) {
    await openLaneDecision(ctx, lane, {
      id,
      text: serializeDecisionText({ question: `Which path for ${id}?`, options: ["Keep", "Replace"], recommend: 1, reason: "smaller", waiting: "the choice", blocking: true }),
    });
  }
  w.replies.length = 0;
  expect(await w.route()).toBe("lead");
  expect(w.store.list()).toEqual([]);
  expect([...w.emitted.keys()].filter((id) => id.startsWith("owner-msg"))).toEqual([]);
  expect(w.replies).toEqual([]);
});

test("replay keeps the direct route after the lane disappears, without another message, attempt or owner reply", async () => {
  const w = world(lane);
  expect(await w.route()).toBe("direct");
  w.lanes.length = 0;
  expect(await w.route()).toBe("direct");
  expect(w.store.list()).toHaveLength(1);
  expect(w.emitted.size).toBe(1);
  expect(w.attempts).toHaveLength(1);
  expect(w.replies).toHaveLength(1);
});

test("a failed immediate attempt and owner reply are logged without undoing the direct route", async () => {
  const w = world(lane);
  w.fail.attempt = w.fail.reply = true;
  expect(await w.route()).toBe("direct");
  expect(w.store.get("owner-msg-50")?.state).toBe("queued");
  expect(w.logs.join("\n")).toContain("immediate delivery of owner-msg-50 failed (attempt failed)");
  expect(w.logs.join("\n")).toContain("cannot reply in toodo:thread/19 for owner-msg-50 (reply failed)");
});

test("a failed thread lookup leaves the message to the lead", async () => {
  const w = world({ ...lane, thread: "discord:11/22" });
  w.fail.list = true;
  expect(await w.route()).toBe("lead");
  expect(w.store.list()).toEqual([]);
  expect(w.logs.join("\n")).toContain("goes to the lead (list failed)");
});

for (const closed of [true, false]) {
  const why = closed ? "lane closed" : "lane record gone";
  test(`CI follow-up escalates an open owner message once when the ${why}`, async () => {
    const w = world(lane);
    expect(await w.route()).toBe("direct");
    if (closed) await w.deps.registry.update(lane.key, () => ({ ...lane, status: "closed" }));
    const ops = openOperations(w.deps.config);
    cleanups.push(() => ops.close());
    const events: [string, string][] = [];
    const emit = (id: string, line: string): void => { events.push([id, line]); };
    await deliverLaneMessages(w.deps, ops, w.store, emit);
    await deliverLaneMessages(w.deps, ops, w.store, emit);
    expect(w.store.get("owner-msg-50")?.state).toBe("superseded");
    expect(events).toEqual([["owner-msg-undelivered:owner-msg-50", expect.stringContaining(
      `OWNER_MESSAGE_UNDELIVERED demo-lane owner-msg-50: ${why}; owner text follows: [dori] Owner wrote in your task thread toodo:thread/19 (message 50), delivered to you directly; the lead only gets a copy: Can you clarify? Keep the spacing. ---`,
    )]]);
    expect(events[0]?.[1]).not.toContain("\n");
    expect(eventClass(events[0]?.[1] ?? "", BUILT_IN.eventPolicy)).toBe("lead-urgent");
  });
}
