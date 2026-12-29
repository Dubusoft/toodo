import { afterEach, expect, test } from "bun:test";

import { deliverDecisionAnswerNow, deliverLaneMessages } from "../src/ci-follow.ts";
import { routeToodoOwnerMessage } from "../src/decision-toodo-cards.ts";
import { eventClass } from "../src/event-policy.ts";
import { handOverLegacyOwnerMessages, type LaneThreadRouting } from "../src/lane-thread-inbound.ts";
import { type LaneMessage, type LaneMessageState, SqliteLaneMessages } from "../src/lane-messages.ts";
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
  const withdrawn: string[] = [];
  const logs: string[] = [];
  const chatCalls: string[] = [];
  const fail = { reply: false, attempt: false, list: false, runner: false, ack: false, capability: false };
  const server = questionServer(deps.tunables.toodoWriter.url);
  const questions = new OwnerQuestions(store);
  const chat = new ToodoChat({
    capabilities: async () => ({
      effectKey: !fail.capability, takeIds: true, statusLine: true, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
    }),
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
    withdrawForFiles: async (key) => { withdrawn.push(key); },
    attempt: async (message) => { attempts.push(message); if (fail.attempt) throw new Error("attempt failed"); },
    questions: { server, ackMs: () => 2_000, runnerSupported: () => !fail.runner },
  };
  const route = (m = owner) => routeToodoOwnerMessage(routing, () => chat, m);
  return { deps, lanes, store, chat, route, emit, emitted, attempts, withdrawn, replies, logs, chatCalls, fail, questions, server };
};

/** A message the retired direct delivery stored for `lane`: the owner's text handed to the lane itself, `n` the owner message id. */
const legacyMessage = (n: number, state: LaneMessageState = "queued", laneKey = lane.key): LaneMessage => ({
  id: `owner-msg-${n}`, subject: `owner-msg:${n}`, lane: laneKey, state, whileWorking: true, refuseWhileAsking: true, at: 1_000, updatedAt: 1_000,
  text: `[dori] Owner wrote in your task thread toodo:thread/19 (message ${n}), delivered to you directly; the lead only gets a copy:\n${body}\n---\n`
    + `Confirm you got this message: dori report ack owner-msg-${n}`,
});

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

test.each(["done-claimed", "verified-done"] as const)("a %s C lane still takes the owner's message itself", async (status) => {
  const w = world({ ...cLane, status });
  expect(await w.route()).toBe("direct");
  expect(w.store.get("owner-q-50")?.state).toBe("queued");
  expect(w.withdrawn).toEqual([]);
});

test("files for a C lane, with or without text, go to the lead and ask for the lane's claim to be withdrawn", async () => {
  const attachments = [{ id: 12, name: "file", contentType: "text/plain", size: 1 }];
  for (const text of ["", body]) {
    const w = world({ ...cLane, status: "done-claimed" });
    expect(await w.route({ ...owner, body: text, attachments })).toBe("lead");
    expect(w.store.list()).toEqual([]);
    expect(w.withdrawn).toEqual([cLane.key]);
  }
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

test("an explicitly bound working lane without the conversation contract is never handed the owner's message: no steering, digest, attempt or reply", async () => {
  const w = world(lane);
  expect(await w.route()).toBe("lead");
  expect(w.store.list()).toEqual([]);
  expect([...w.emitted]).toEqual([]);
  expect(w.attempts).toEqual([]);
  expect(w.replies).toEqual([]);
  expect(w.chatCalls).toEqual([]);
});

test("with only a task binding, list_threads resolves the task and a remote conversation lane gets its runner CLI", async () => {
  const w = world({ ...cLane, thread: "none", machine: "mini" }, { ...lane, key: "old-lane", status: "closed" });
  expect(await w.route()).toBe("direct");
  expect(w.chatCalls).toEqual(["list_threads", "ack_chat"]);
  const text = w.store.get("owner-q-50")?.text ?? "";
  expect(text).toContain(`${RUNNER_LANE_CLI} report demo-lane reply --to 50`);
  expect(text).toContain(`${RUNNER_LANE_CLI} report demo-lane blocked --to 50`);
  expect(text).toEndWith(`${RUNNER_LANE_CLI} report ack owner-q-50`);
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

test("replay of an already stored legacy message keeps the direct route after the lane disappears, without another message, attempt or owner reply", async () => {
  const w = world(lane);
  w.store.put(legacyMessage(50));
  expect(await w.route()).toBe("direct");
  w.lanes.length = 0;
  expect(await w.route()).toBe("direct");
  expect(w.store.list()).toHaveLength(1);
  expect(w.emitted.size).toBe(0);
  expect(w.attempts).toEqual([]);
  expect(w.replies).toEqual([]);
});

test("a failed immediate attempt is logged without undoing the direct route of a conversation question", async () => {
  const w = world(cLane);
  w.fail.attempt = true;
  expect(await w.route()).toBe("direct");
  // The attempt runs after the route returns; one macrotask turn lets its failure reach the log.
  await new Promise((resolve) => setImmediate(resolve));
  expect(w.store.get("owner-q-50")?.state).toBe("queued");
  expect(w.logs.join("\n")).toContain("immediate delivery of owner-q-50 failed (attempt failed)");
  expect(w.replies).toEqual([]);
});

test("a failed thread lookup leaves the message to the lead", async () => {
  const w = world({ ...cLane, thread: "discord:11/22" });
  w.fail.list = true;
  expect(await w.route()).toBe("lead");
  expect(w.store.list()).toEqual([]);
  expect(w.logs.join("\n")).toContain("goes to the lead (list failed)");
});

for (const closed of [true, false]) {
  const why = closed ? "lane closed" : "lane record gone";
  test(`CI follow-up escalates an open owner message once when the ${why}`, async () => {
    const w = world(lane);
    // A message the retired direct delivery stored before this lane's messages moved to the lead.
    w.store.put(legacyMessage(50));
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

test("handOverLegacyOwnerMessages hands each open legacy owner message to the lead once and supersedes it; other messages are untouched", async () => {
  const w = world(lane);
  w.store.put(legacyMessage(50, "queued"));
  w.store.put(legacyMessage(51, "delivered"));
  w.store.put(legacyMessage(52, "acked"));
  w.store.put(legacyMessage(53, "superseded"));
  const other: LaneMessage = { ...legacyMessage(54), id: "owner-q-54", subject: "owner-q:54" };
  const ci: LaneMessage = { ...legacyMessage(55), id: "ci-follow-55", subject: "ci:55" };
  w.store.put(other);
  w.store.put(ci);
  const events: [string, string][] = [];
  const emit = (id: string, line: string): void => { events.push([id, line]); };
  await handOverLegacyOwnerMessages(w.store, emit, 5_000);
  expect(events.map(([id]) => id).sort()).toEqual(["owner-msg-handover:50", "owner-msg-handover:51", "owner-msg-handover:52"]);
  for (const [id, line] of events) {
    const n = id.split(":")[1];
    expect(line).toStartWith(`OWNER_MESSAGE_HANDOVER demo-lane toodo:thread/19 ${n}: `);
    expect(eventClass(line, BUILT_IN.eventPolicy)).toBe("lead-urgent");
  }
  for (const n of [50, 51, 52]) expect(w.store.get(`owner-msg-${n}`)).toMatchObject({ state: "superseded", updatedAt: 5_000 });
  expect(w.store.get("owner-msg-53")).toEqual(legacyMessage(53, "superseded"));
  expect(w.store.get("owner-q-54")).toEqual(other);
  expect(w.store.get("ci-follow-55")).toEqual(ci);
  // Every message was handed over and superseded: a second pass has nothing left to hand over.
  await handOverLegacyOwnerMessages(w.store, emit, 6_000);
  expect(events).toHaveLength(3);
});
