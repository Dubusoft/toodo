import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { recordAnswerRevision } from "../src/decision-delivery.ts";
import { routeFormSubmission } from "../src/decision-inbound.ts";
import {
  decisionTargetOf, markClosedInLane, markTimedOutInLane, markWentAhead, type OwnerDecision, readDecisions, updateDecisions,
} from "../src/decision-store.ts";
import {
  closeOwnerDecision,
  closeStaleDecisions,
  openedLine,
  openLaneDecision,
  openOwnerDecision,
  ownerDecisionTick,
  takeOwnerDecisionLines,
  type DecisionContext,
} from "../src/owner-decisions.ts";
import {
  decisionChoicesProblem,
  LANE_QUESTION_TOOL_DOC,
  parseDecisionText,
  serializeDecisionText,
  serializeQuestionsText,
  toolQuestionItems,
  type DecisionChoices,
} from "../src/runner/decision-text.ts";
import { eventClass } from "../src/event-policy.ts";
import type { ToodoWrite } from "../src/toodo-client.ts";
import { type ToodoChat, type ToodoPlace } from "../src/messenger/toodo-chat.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const stateDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "owner-decisions-"));
  dirs.push(dir);
  return dir;
};

const choices: DecisionChoices = {
  question: "Which path should we take?",
  options: ["Use the existing API", "Build a replacement"],
  recommend: 1,
  reason: "It is smaller and already supported.",
  waiting: "The implementation choice",
  blocking: true,
};

/** A Toodo chat that keeps what Dori posts; task 77's thread is thread 42. */
const fakeChat = () => {
  const posts: { place: ToodoPlace; body: string; buttons: string[] }[] = [];
  const chat: Pick<ToodoChat, "reply" | "taskThread" | "ensureOpen" | "awaiting"> = {
    reply: async (place, body, _handles, _attachments, actions = []) => {
      posts.push({ place, body, buttons: actions.map((a) => a.key) });
      return { id: 900 + posts.length, place, author: "agent", body, attachments: [] };
    },
    taskThread: async (task) => ({ kind: "thread", id: task === 77 ? 42 : 1 }),
    ensureOpen: async () => {}, awaiting: async () => {},
  };
  return { chat, posts };
};

const context = (dir: string, chat = fakeChat().chat): DecisionContext => ({
  config: { stateDir: dir, displayTimeZone: "UTC" }, toodo: () => chat, now: () => 1_800_000_000_000, home: "/home/test",
});

/** The owner submits `d`'s form while no lane session takes it, so the lead holds the answer. */
const holdByForm = (ctx: DecisionContext, d: OwnerDecision | undefined, id: string, choice: number) => {
  const routing = {
    stateDir: ctx.config.stateDir, store: () => { throw new Error("not delegated"); }, lanes: async () => [],
    now: ctx.now, emit: async () => {}, log: () => {},
  };
  return routeFormSubmission(routing, d?.toodo?.place ?? "", { id, content: "Submitted", attachments: [] },
    { messageId: d?.toodo?.message ?? 0, answers: [{ item: "D1", choice }] });
};

const open = (ctx: DecisionContext, extra: Partial<Parameters<typeof openOwnerDecision>[1]> = {}) =>
  openOwnerDecision(ctx, { ...choices, source: "lead", ...extra });

test("a lead form holds a corrected submission and closes without a numbered choice", async () => {
  const state = stateDir();
  const fake = fakeChat();
  const notes = fakeNotes();
  const ctx = { ...context(state, fake.chat), taskNotes: notes.writer };
  const asked = (i: number) => ({ question: `Question ${i}?`, options: ["Keep", "Replace"], truncated: false });
  const items = toolQuestionItems([1, 2, 3].map(asked));
  if (!items) throw new Error("expected form items");
  const { decision } = await open(ctx, { options: [], recommend: 0, form: { items }, task: 77 });
  const events = new Map<string, string>();
  const routing = { stateDir: state, store: () => { throw new Error("not a lane"); }, lanes: async () => [],
    now: ctx.now, emit: async (id: string, text: string) => { events.set(id, text); }, log: () => {} };
  for (const [id, text] of [["100", "Original"], ["101", "Corrected"]] as const) {
    const result = await routeFormSubmission(routing, "toodo:thread/42", { id, content: text, attachments: [] }, {
      messageId: decision.toodo?.message ?? 0,
      answers: [{ item: "Q1", choice: 1 }, { item: "Q2", choice: 2 }, { item: "Q3", text }],
    });
    expect(result.side).toBe("lead");
  }
  expect([...events.values()].at(-1)).toStartWith("DECISION_ANSWER_CORRECTED - d1 ");
  expect([...events.values()].at(-1)).toContain('직접 입력 "Corrected"');
  const closed = await closeOwnerDecision(ctx, decision.id, { text: "Recorded." });
  expect(closed.state).toBe("closed");
  expect(closed.choice).toBeUndefined();
  expect(notes.notes[0]?.note).toContain('직접 입력 "Corrected"');
});

test("decision text serializes and parses, rejecting free text and one option", () => {
  expect(parseDecisionText(serializeDecisionText(choices))).toEqual(choices);
  expect(parseDecisionText("Which path should we take?")).toBeUndefined();
  const oneOption = serializeDecisionText({ ...choices, options: ["Only one"] });
  expect(parseDecisionText(oneOption)).toBeUndefined();
  expect(decisionChoicesProblem({ ...choices, recommend: 3 })).toBe("--recommend must be 1-2");
});

test("a question with a doc travels as DECISION v2 and shows its source on the card; one without stays DECISION v1", async () => {
  const withDoc = { ...choices, doc: "plan.md §9 D3" };
  const v2 = serializeDecisionText(withDoc);
  expect(v2.split("\n").slice(0, 3)).toEqual(["DECISION v2", "Q: Which path should we take?", "DOC: plan.md §9 D3"]);
  expect(parseDecisionText(v2)).toEqual(withDoc);
  expect(parseDecisionText(v2.replace("DOC: plan.md §9 D3\n", ""))).toBeUndefined();
  expect(parseDecisionText(serializeDecisionText(choices).replace("Q: ", "DOC: plan.md\nQ: "))).toBeUndefined();
  expect(decisionChoicesProblem({ ...choices, doc: " " })).toBe("needs --doc (the document and item, such as plan.md §9 D3)");
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  await openLaneDecision(ctx, { key: "ap-77-1", thread: "none" }, { id: "row-1", text: v2 });
  await openLaneDecision(ctx, { key: "ap-78-1", thread: "none" }, { id: "row-2", text: serializeDecisionText({ ...choices, question: "Which name?" }) });
  const [sourced, plain] = fake.posts.map((p) => p.body.split("\n\n"));
  expect(sourced?.slice(1, 3)).toEqual(["질문: Which path should we take?", "출처: plan.md §9 D3"]);
  expect(readDecisions(dir).decisions[0]).toMatchObject({ doc: "plan.md §9 D3" });
  expect(plain?.[1]).toBe("질문: Which name?");
  expect(plain?.join("\n")).not.toContain("1. Use the existing API");
  expect(readDecisions(dir).decisions[1]?.form?.items).toMatchObject([{ options: choices.options, recommend: 1 }]);
  expect(readDecisions(dir).decisions[1]?.doc).toBeUndefined();
});

test("a failed Toodo card post drops its reservation", async () => {
  const dir = stateDir();
  const chat = { ...fakeChat().chat, reply: async () => { throw new Error("chat unavailable"); } };
  await expect(open(context(dir, chat))).rejects.toMatchObject({ code: "DECISION_NOT_POSTED" });
  expect(readDecisions(dir).decisions).toEqual([]);
});

test("a blocking lead decision in a task's thread gets a pointer where it was asked", async () => {
  const fake = fakeChat();
  const ctx = { ...context(stateDir(), fake.chat), taskInfo: async () => ({ title: "Fix the\nlogin page", status: "in_progress" as const }) };
  await openOwnerDecision(ctx, { ...choices, source: "lead", task: 77 });
  await openOwnerDecision(ctx, { ...choices, source: "lead", task: 77, lane: "ap-77-1", origin: "toodo:thread/5" });
  await openOwnerDecision(ctx, { ...choices, source: "lead", task: 77, lane: "ap-77-1", origin: "toodo:thread/42" });
  expect(fake.posts.map((p) => p.place)).toEqual([
    { kind: "thread", id: 42 }, { kind: "channel", id: 1 },
    { kind: "thread", id: 42 }, { kind: "thread", id: 5 },
    { kind: "thread", id: 42 },
  ]);
  expect(fake.posts[1]?.body).toBe("[결정] #77 Fix the login page 레인 대화에 답을 기다리는 결정이 있습니다: Which path should we take?");
  expect(fake.posts[3]?.body).toBe("[결정] #77 Fix the login page 레인 대화에 답을 기다리는 결정이 있습니다: Which path should we take?");
});

test("a lead decision on a task that has not started, does not exist, or cannot be read is refused before anything is reserved or posted", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx: DecisionContext = { ...context(dir, fake.chat), taskInfo: async (task) => {
    if (task === 79) throw new Error("toodo-server unreachable");
    return task === 77 ? { title: "Cache", status: "planned" } : undefined;
  } };
  await expect(open(ctx, { task: 77, origin: "toodo:thread/5" })).rejects.toMatchObject({ code: "DECISION_REFUSED",
    message: "DECISION_REFUSED task #77 has not started (status planned)" });
  await expect(open(ctx, { task: 78 })).rejects.toMatchObject({ code: "DECISION_REFUSED",
    message: "DECISION_REFUSED task #78 was not found in Toodo" });
  await expect(open(ctx, { task: 79 })).rejects.toMatchObject({ code: "DECISION_REFUSED",
    message: "DECISION_REFUSED could not read task #79 (toodo-server unreachable)" });
  expect(fake.posts).toEqual([]);
  expect(readDecisions(dir).decisions).toEqual([]);
  expect((await open(ctx, { origin: "toodo:thread/5" })).decision.id).toBe("d1");
});

test("a lead decision asked from a thread posts there with its started task as metadata; one without an origin, or a lane's, goes to the task's thread", async () => {
  const fake = fakeChat();
  const status = new Map<number, "in_progress" | "done" | "planned">([[77, "in_progress"], [78, "done"], [79, "planned"]]);
  const ctx: DecisionContext = { ...context(stateDir(), fake.chat), taskInfo: async (task) => ({ title: "Cache", status: status.get(task) ?? "planned" }) };
  const asked = (await open(ctx, { task: 77, origin: "toodo:thread/5" })).decision;
  expect(asked).toMatchObject({ task: 77, thread: "toodo:thread/5" });
  expect(fake.posts).toHaveLength(1);
  expect(fake.posts[0]?.body).toContain("이 대화에 번호나 문장으로 답해 주세요");
  expect(fake.posts[0]?.body).not.toContain("레인 대화");
  await open(ctx, { task: 78, blocking: false });
  await openOwnerDecision(ctx, { ...choices, source: "lane", task: 79, lane: "ap-79-1", origin: "toodo:thread/5" });
  expect(fake.posts.slice(1).map((p) => p.place)).toEqual([{ kind: "thread", id: 1 }, { kind: "thread", id: 1 }]);
  expect(fake.posts[2]?.body).toContain("#79 레인 대화에 번호나 문장으로");
});

test("a lane decision, a nonblocking lead decision, and a lead decision without a task post no pointer", async () => {
  const fake = fakeChat();
  const ctx = context(stateDir(), fake.chat);
  await openOwnerDecision(ctx, { ...choices, source: "lane", task: 77, lane: "ap-77-1" });
  await open(ctx, { task: 77, blocking: false });
  await open(ctx, { origin: "toodo:thread/5" });
  expect(fake.posts.map((p) => p.place)).toEqual([
    { kind: "thread", id: 42 }, { kind: "thread", id: 42 }, { kind: "thread", id: 5 },
  ]);
});

test("a failed pointer post leaves the card's decision open and says why", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const chat = { ...fake.chat, reply: async (...args: Parameters<ToodoChat["reply"]>) => {
    if (args[0].kind === "channel") throw new Error("room unavailable");
    return fake.chat.reply(...args);
  } };
  const opened = await open(context(dir, chat), { task: 77 });
  expect(opened.pointerError).toBe("room unavailable");
  expect(opened.decision).toMatchObject({ state: "open", thread: "toodo:thread/42" });
  expect(readDecisions(dir).decisions.map((d) => d.state)).toEqual(["open"]);
  expect(fake.posts).toHaveLength(1);
});

test("the same source report opens just one Toodo card", async () => {
  const fake = fakeChat();
  const ctx = context(stateDir(), fake.chat);
  const report = { source: "lane", sourceRef: "report-1", lane: "ap-42-1" } as const;
  await open(ctx, report);
  expect((await open(ctx, report)).decision.id).toBe("d1");
  expect(fake.posts).toHaveLength(1);
});

test("closing an answered card confirms it in the same chat and resolves the answer once", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  const { decision } = await open(ctx, { task: 77 });
  await holdByForm(ctx, decision, "41", 1);
  const closed = await closeOwnerDecision(ctx, decision.id, { text: "Proceed with option one.", choice: 1 });
  expect(closed.state).toBe("closed");
  expect(fake.posts.slice(2)).toEqual([{
    place: { kind: "thread", id: 42 }, body: "d1 결정 반영: 1번(Use the existing API). Proceed with option one.", buttons: [],
  }]);
  const [receipt] = readdirSync(join(dir, "resolved"));
  if (!receipt) throw new Error("missing resolution receipt");
  expect(JSON.parse(readFileSync(join(dir, "resolved", receipt), "utf8"))).toMatchObject({ id: "owner-decision-answered:d1" });
  await expect(closeOwnerDecision(ctx, decision.id, { text: "Again" })).rejects.toMatchObject({ code: "DECISION_ALREADY_CLOSED" });
  expect(fake.posts).toHaveLength(3);
});

test("legacy records remain readable and closable without posting a card", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const record = { ...choices, id: "d1", source: "lead", channel: "555", thread: "1000", state: "posting", openedAt: 1, archivePending: true,
    answers: [{ channel: "1000", message: "41", at: 1 }] };
  updateDecisions(dir, () => ({ file: { nextSeq: 2, decisions: [record as OwnerDecision] }, result: undefined }));
  const ctx = context(dir, fake.chat);
  await ownerDecisionTick({ ...ctx, enqueue: () => { throw new Error("unexpected legacy event"); } });
  expect(readDecisions(dir).decisions[0]).toMatchObject({ state: "posting", channel: "555", thread: "1000" });
  expect((await closeOwnerDecision(ctx, "d1", { text: "Retired", cancel: true })).state).toBe("closed");
  expect(fake.posts).toEqual([]);
});

test("a task decision card tells the owner to answer in the task's lane Conversation tab, a task-less one in this chat", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  await open(ctx, { task: 77 });
  await open(ctx);
  const [bound, , loose] = fake.posts.map((p) => p.body);
  expect(bound).toContain("#77 레인 대화에 번호나 문장으로 답해 주세요");
  expect(bound).not.toContain("이 대화");
  expect(loose).toContain("이 대화에 번호나 문장으로 답해 주세요");
});

test("inbox decision lines show a queued answer's blocked delivery reason", async () => {
  const dir = stateDir();
  const ctx = context(dir);
  await openLaneDecision(ctx, { key: "ap-7-1", thread: "none" }, { id: "row-1", text: serializeDecisionText(choices) });
  updateDecisions(dir, (file) => ({
    file: { ...file, decisions: file.decisions.map((d) => ({
      ...d,
      revisions: [{ rev: 1, text: "Use the existing API", channel: "toodo:channel/1", message: "1", edit: 0,
        hash: "test", target: { lane: "ap-7-1", runner: "test", generation: 1 }, at: 1_800_000_000_000, delivery: {
        id: "decision-d1-r1", state: "queued", updatedAt: 1_800_000_000_000,
        reason: "send failed (pane %1 idle): unsupported",
      } }] as OwnerDecision["revisions"],
    })) },
    result: undefined,
  }));
  expect(takeOwnerDecisionLines(dir, 1_800_000_000_000)).toEqual([
    'decision:d1\tDECISION_WAITING d1 blocking lane=ap-7-1 answer=r1 delivery=queued blocked="send failed (pane %1 idle): unsupported" open 0m: Which path should we take?',
  ]);
});

test("a submission after lane ack says where else to answer: the task's area or this chat", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  await openLaneDecision(ctx, { key: "lane-a", task: 77, thread: "none" }, { id: "row-1", text: serializeDecisionText(choices) });
  await openLaneDecision(ctx, { key: "lane-b", thread: "none" }, { id: "row-2", text: serializeDecisionText(choices) });
  updateDecisions(dir, (f) => ({ file: { ...f, decisions: f.decisions.map((d) => ({ ...d,
    revisions: [{ choice: 1, delivery: { state: "acked" } }] as unknown as OwnerDecision["revisions"] })) }, result: undefined }));
  const routing = { stateDir: dir, store: () => { throw new Error("not a lane"); }, lanes: async () => [],
    now: ctx.now, emit: async () => {}, log: () => {} };
  const [bound, loose] = readDecisions(dir).decisions;
  const submit = (d: OwnerDecision | undefined) =>
    routeFormSubmission(routing, d?.toodo?.place ?? "", { id: "990", content: "Replace", attachments: [] },
      { messageId: d?.toodo?.message ?? 0, answers: [{ item: "D1", choice: 2 }] });
  expect(await submit(bound)).toEqual({ side: "direct", notice: "레인이 이미 d1의 답변을 받았습니다. 다른 답은 #77 레인 대화에 적어 주세요." });
  expect(await submit(loose)).toEqual({ side: "direct", notice: "레인이 이미 d2의 답변을 받았습니다. 다른 답은 이 대화에 적어 주세요." });
});

/** A task-note writer that keeps what Dori records, or fails every write. */
const fakeNotes = (fail = false) => {
  const notes: { task: number; note: string; kind: string }[] = [];
  return { notes, writer: { addProgressNote: async (task: number, note: string, kind: "progress" | "decision") => {
    if (fail) throw new Error("toodo down");
    notes.push({ task, note, kind });
    return { wrote: true } as ToodoWrite;
  } } };
};

test("closing a decision with a task and a choice records one decision note", async () => {
  const notes = fakeNotes();
  const ctx = { ...context(stateDir()), taskNotes: notes.writer };
  const { decision } = await open(ctx, { task: 77 });
  await closeOwnerDecision(ctx, decision.id, { text: "Proceed with option one.", choice: 2 });
  expect(notes.notes).toEqual([{
    task: 77, kind: "decision",
    note: "Owner decision d1: Which path should we take?\n\nOptions:\n1. Use the existing API\n2. Build a replacement\n\nChosen: 2. Build a replacement\n\nProceed with option one.",
  }]);
});

test("a cancelled close and a decision without a task record no note", async () => {
  const notes = fakeNotes();
  const ctx = { ...context(stateDir()), taskNotes: notes.writer };
  await open(ctx, { task: 77 });
  await closeOwnerDecision(ctx, "d1", { text: "Retired", cancel: true });
  await open(ctx);
  await closeOwnerDecision(ctx, "d2", { text: "Go", choice: 1 });
  expect(notes.notes).toEqual([]);
});

test("a lane question's note names its lane and how the owner answered it: the form or a reply", async () => {
  const dir = stateDir();
  const notes = fakeNotes();
  const ctx = { ...context(dir), taskNotes: notes.writer };
  const lane = { key: "ap-77-1", task: 77, thread: "none" };
  const ask = (row: string) => openLaneDecision(ctx, lane, { id: row, text: serializeDecisionText(choices) });
  const first = await ask("row-1");
  await holdByForm(ctx, first?.decision, "60", 2);
  await closeOwnerDecision(ctx, "d1", { text: "Go", choice: 2 });
  await ask("row-2");
  const reply = { channel: "toodo:thread/42", message: "61", edit: 0, content: "1", choice: 1 };
  recordAnswerRevision(dir, "d2", { ...reply, target: decisionTargetOf(lane) }, ctx.now());
  await closeOwnerDecision(ctx, "d2", { text: "Go", choice: 1 });
  expect(notes.notes.map((n) => [n.task, n.note.split(":", 1)[0]])).toEqual([
    [77, "Lane ap-77-1 question d1 (answered by the owner via form)"],
    [77, "Lane ap-77-1 question d2 (answered by the owner via reply)"],
  ]);
  expect(notes.notes[0]?.note).toBe([
    "Lane ap-77-1 question d1 (answered by the owner via form): Which path should we take?",
    "Options:\n1. Use the existing API\n2. Build a replacement", "Chosen: 2. Build a replacement", "Go",
  ].join("\n\n"));
});

test("a lane question opens as a digest lane-question; a lead decision stays digest", async () => {
  const ctx = context(stateDir());
  const lane = (await openLaneDecision(ctx, { key: "ap-77-1", thread: "none" }, { id: "row-1", text: serializeDecisionText(choices) }))?.decision;
  if (!lane) throw new Error("expected a lane decision");
  const line = openedLine(lane);
  expect(line).toStartWith("OWNER_DECISION_OPENED d1 lane-question ap-77-1 blocking ");
  expect(line).not.toContain("dori decision close");
  expect(line).not.toContain("\n");
  expect(eventClass(line)).toBe("lead-digest");
  const lead = (await open(ctx, { lane: "ap-77-1" })).decision;
  expect(openedLine(lead)).toStartWith("OWNER_DECISION_OPENED d2 lane ap-77-1 ");
  expect(openedLine(lead)).not.toContain("straight to the lane");
  expect(eventClass(openedLine(lead))).toBe("lead-digest");
});

test("a failing note writer does not fail the close", async () => {
  const ctx = { ...context(stateDir()), taskNotes: fakeNotes(true).writer };
  const { decision } = await open(ctx, { task: 77 });
  expect((await closeOwnerDecision(ctx, decision.id, { text: "Go", choice: 1 })).state).toBe("closed");
});

test("a closed lane's waiting decisions close: a nonblocking one on its recommendation, a blocking one cancelled; open lanes and answered ones stay", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  await open(ctx, { source: "lane", lane: "ap-5-1", blocking: false });
  await open(ctx, { source: "lane", lane: "ap-5-1", question: "Which name?" });
  await open(ctx, { source: "lane", lane: "ap-6-1", blocking: false });
  await open(ctx, { source: "lane", lane: "ap-5-1", task: 77, question: "Which port?" });
  await holdByForm(ctx, readDecisions(dir).decisions[3], "41", 1);
  const logs: string[] = [];
  await closeStaleDecisions({
    ...ctx, log: (line) => { logs.push(line); },
    lanes: async () => [{ key: "ap-5-1", closedAt: "2026-12-01T00:00:00.000Z" }, { key: "ap-6-1" }],
    tasks: async () => { throw new Error("unexpected task read"); },
  });
  const [d1, d2, d3, d4] = readDecisions(dir).decisions;
  expect(d1).toMatchObject({ state: "closed", choice: 1, closeText: "레인 ap-5-1이 끝나 닫습니다." });
  expect(d1?.cancelled).toBeUndefined();
  expect(d1?.relay).toMatchObject({ state: "skipped", lane: "ap-5-1", reason: "lane ap-5-1 is closed" });
  expect(d2).toMatchObject({ state: "closed", cancelled: true, relay: { state: "skipped" } });
  expect(d3?.state).toBe("open");
  expect(d4?.state).toBe("answered");
  expect(fake.posts.slice(4).map((p) => p.body)).toEqual([
    "d1 추천안으로 진행됨: 1번(Use the existing API). 레인 ap-5-1이 끝나 닫습니다.",
    "d2 취소. 레인 ap-5-1이 끝나 닫습니다.",
  ]);
  expect(logs).toEqual(["DECISION_AUTO_CLOSED d1 lane ap-5-1 closed proceeded", "DECISION_AUTO_CLOSED d2 lane ap-5-1 closed cancelled"]);
});

test("a lane question asked by an earlier session of a relaunched open lane is cancelled with its relay skipped; the current session's and a lead-opened decision stay open", async () => {
  const dir = stateDir();
  const ctx = context(dir);
  await open(ctx, { source: "lane", lane: "ap-5-1" });
  await open(ctx, { source: "lane", lane: "ap-6-1", question: "Which name?" });
  await open(ctx, { lane: "ap-5-1", question: "Which port?" });
  const logs: string[] = [];
  await closeStaleDecisions({
    ...ctx, log: (line) => { logs.push(line); },
    lanes: async () => [{ key: "ap-5-1", lastRecoveryAt: 1_800_000_000_500 }, { key: "ap-6-1", lastRecoveryAt: 1_799_999_999_000 }],
    tasks: async () => { throw new Error("unexpected task read"); },
  });
  const [relaunched, current, lead] = readDecisions(dir).decisions;
  expect(relaunched).toMatchObject({
    state: "closed", cancelled: true, closeText: "레인 ap-5-1이 다시 시작되어 이 질문은 닫습니다.",
    relay: { state: "skipped", lane: "ap-5-1", reason: "lane ap-5-1 was relaunched" },
  });
  expect(current?.state).toBe("open");
  expect(lead?.state).toBe("open");
  expect(logs).toEqual(["DECISION_AUTO_CLOSED d1 lane ap-5-1 relaunched cancelled"]);
});

test("a lane question tool form whose call closed in omo is marked once and closes cancelled unrelayed; another question's stays open", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  const lane = { key: "ap-5-1", thread: "none" };
  const tool = { ...choices, doc: LANE_QUESTION_TOOL_DOC };
  await openLaneDecision(ctx, lane, { id: "row-1", text: serializeDecisionText(tool) });
  await openLaneDecision(ctx, lane, { id: "row-2", text: serializeDecisionText({ ...tool, question: "Which name?" }) });
  expect(markClosedInLane(dir, { ...lane, key: "ap-6-1" }, [choices.question], LANE_QUESTION_TOOL_DOC, 5)).toEqual([]);
  expect(markClosedInLane(dir, lane, [choices.question], LANE_QUESTION_TOOL_DOC, 5)).toEqual(["d1"]);
  expect(markClosedInLane(dir, lane, [choices.question], LANE_QUESTION_TOOL_DOC, 6)).toEqual([]);
  const logs: string[] = [];
  await closeStaleDecisions({
    ...ctx, log: (line) => { logs.push(line); }, lanes: async () => [lane], tasks: async () => { throw new Error("unexpected task read"); },
  });
  const [closed, other] = readDecisions(dir).decisions;
  expect(closed).toMatchObject({
    state: "closed", cancelled: true, closedInLane: 5, closeText: "레인에서 질문이 닫혀 이 폼도 닫습니다.",
    relay: { state: "skipped", lane: "ap-5-1", reason: "the lane's question closed in omo" },
  });
  expect(other?.state).toBe("open");
  expect(fake.posts.at(-1)?.body).toBe("d1 취소. 레인에서 질문이 닫혀 이 폼도 닫습니다.");
  expect(logs).toEqual(["DECISION_AUTO_CLOSED d1 question closed in lane ap-5-1 cancelled"]);
});

test("a timed-out question's form stays open until its lane closes, is relaunched, or closes it", async () => {
  const text = serializeDecisionText({ ...choices, doc: LANE_QUESTION_TOOL_DOC });
  const lane = { key: "ap-5-1", thread: "none" };
  const relaunched = { ...lane, lastRecoveryAt: 1_800_000_000_500 };
  for (const [end, why] of [
    [{ ...lane, closedAt: "2026-12-01T00:00:00.000Z" }, "lane ap-5-1 closed"], [relaunched, "lane ap-5-1 relaunched"],
    [undefined, "question closed in lane ap-5-1"],
  ] as const) {
    const dir = stateDir();
    const ctx = context(dir);
    await openLaneDecision(ctx, lane, { id: "row-1", text });
    expect(markTimedOutInLane(dir, lane, [choices.question], LANE_QUESTION_TOOL_DOC, 5)).toEqual(["d1"]);
    expect(markTimedOutInLane(dir, lane, [choices.question], LANE_QUESTION_TOOL_DOC, 6)).toEqual([]);
    const logs: string[] = [];
    const round = (now: typeof lane & { closedAt?: string; lastRecoveryAt?: number }) => closeStaleDecisions({
      ...ctx, log: (line) => { logs.push(line); }, lanes: async () => [now], tasks: async () => [],
    });
    await round(lane);
    expect(readDecisions(dir).decisions[0]).toMatchObject({ state: "open", timedOutInLane: 5 });
    if (!end) markClosedInLane(dir, lane, [choices.question], LANE_QUESTION_TOOL_DOC, 7);
    await round(end ?? lane);
    const [closed] = readDecisions(dir).decisions;
    expect(closed).toMatchObject({ state: "closed", cancelled: true, relay: { state: "skipped" } });
    expect(logs).toEqual([`DECISION_AUTO_CLOSED d1 ${why} cancelled`]);
  }
});

test("a timed-out call asked again with the same options takes its open form back, also on a replay", async () => {
  const toolItems = toolQuestionItems([1, 2].map((i) => ({
    question: `Question ${i}?`, options: ["Keep", "Replace"], truncated: false,
  })));
  if (!toolItems) throw new Error("expected form items");
  const calls = [
    [serializeDecisionText({ ...choices, doc: LANE_QUESTION_TOOL_DOC }), [choices.question]],
    [serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items: toolItems }), ["Question 1?", "Question 2?"]],
  ] as const;
  for (const [text, questions] of calls) {
    const dir = stateDir();
    const fake = fakeChat();
    const ctx = context(dir, fake.chat);
    const lane = { key: "ap-5-1", thread: "none" };
    await openLaneDecision(ctx, lane, { id: "row-1", text });
    markTimedOutInLane(dir, lane, questions, LANE_QUESTION_TOOL_DOC, 5);
    await markWentAhead(dir, async () => new Map([[lane.key, { at: 60 * 60_000 }]]));
    expect(readDecisions(dir).decisions[0]?.wentAheadAt).toBe(60 * 60_000);
    const again = await openLaneDecision(ctx, lane, { id: "row-2", text });
    expect(again?.duplicateOf).toBe("d1");
    await openLaneDecision(ctx, lane, { id: "row-2", text });
    const [d, ...rest] = readDecisions(dir).decisions;
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ id: "d1", state: "open", sourceRef: "row-2" });
    expect(d).not.toHaveProperty("timedOutInLane");
    expect(d).not.toHaveProperty("wentAheadAt");
    expect(fake.posts).toHaveLength(1);
    // It can time out again.
    expect(markTimedOutInLane(dir, lane, questions, LANE_QUESTION_TOOL_DOC, 9)).toEqual(["d1"]);
  }
});

test("a timed-out question asked again with other options, or by another lane session, opens a new form", async () => {
  const dir = stateDir();
  const ctx = context(dir);
  const lane = { key: "ap-5-1", thread: "none" };
  const tool = { ...choices, doc: LANE_QUESTION_TOOL_DOC };
  await openLaneDecision(ctx, lane, { id: "row-1", text: serializeDecisionText(tool) });
  markTimedOutInLane(dir, lane, [choices.question], LANE_QUESTION_TOOL_DOC, 5);
  const changed = serializeDecisionText({ ...tool, options: ["Use the existing API", "Wait"] });
  expect((await openLaneDecision(ctx, lane, { id: "row-2", text: changed }))?.decision.id).toBe("d2");
  // One that did not time out keeps the rule by question text alone.
  const third = await openLaneDecision(ctx, lane, {
    id: "row-3", text: serializeDecisionText({ ...tool, options: ["A", "B"] }),
  });
  expect(third?.duplicateOf).toBe("d2");
  const other = { key: "ap-6-1", thread: "none" };
  await openLaneDecision(ctx, other, { id: "row-4", text: serializeDecisionText(tool) });
  markTimedOutInLane(dir, other, [choices.question], LANE_QUESTION_TOOL_DOC, 5);
  const session = { ...other, lastRecoveryAt: 7 };
  const relaunched = await openLaneDecision(ctx, session, { id: "row-5", text: serializeDecisionText(tool) });
  expect(relaunched?.decision.id).toBe("d4");
  expect(readDecisions(dir).decisions.map((d) => [d.id, d.timedOutInLane]))
    .toEqual([["d1", 5], ["d2", undefined], ["d3", 5], ["d4", undefined]]);
});

test("a lane question whose text says nonblocking is opened blocking", async () => {
  const dir = stateDir();
  const ctx = context(dir);
  const lane = { key: "lane-x", thread: "none" };
  await openLaneDecision(ctx, lane, { id: "row-1", text: serializeDecisionText({ ...choices, blocking: false }) });
  expect(readDecisions(dir).decisions.map((d) => d.blocking)).toEqual([true]);
});

test("a laneless decision closes once its task is done, stays open while it is in progress, and a failed task read only logs", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  await open(ctx, { task: 77, blocking: false });
  await open(ctx, { task: 88, question: "Which name?" });
  const logs: string[] = [];
  const deps = { ...ctx, log: (line: string) => { logs.push(line); }, lanes: async () => [] };
  await closeStaleDecisions({ ...deps, tasks: async () => { throw new Error("toodo down"); } });
  expect(readDecisions(dir).decisions.map((d) => d.state)).toEqual(["open", "open"]);
  expect(logs).toEqual(["DECISION_AUTO_CLOSE_FAILED cannot read the tasks: toodo down; retried next round"]);
  const asked: number[][] = [];
  await closeStaleDecisions({
    ...deps, tasks: async (ids) => { asked.push([...ids]); return [{ id: 77, status: "done" }, { id: 88, status: "in_progress" }]; },
  });
  expect(asked).toEqual([[77, 88]]);
  expect(readDecisions(dir).decisions.map((d) => d.state)).toEqual(["closed", "open"]);
  expect(readDecisions(dir).decisions[0]?.relay).toBeUndefined();
  expect(fake.posts.at(-1)).toMatchObject({ place: { kind: "thread", id: 42 }, body: "d1 추천안으로 진행됨: 1번(Use the existing API). Toodo #77가 완료되어 닫습니다." });
  expect(logs.at(-1)).toBe("DECISION_AUTO_CLOSED d1 task #77 done proceeded");
});

