import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decisionMain } from "../src/decision-cli.ts";
import { recordOwnerAnswer, routeFormSubmission } from "../src/decision-inbound.ts";
import {
  markClosedInLane, markTimedOutInLane, markWentAhead, type OwnerDecision, readDecisions, updateDecisions,
} from "../src/decision-store.ts";
import {
  answeredLine,
  answerOutcomeLines,
  closeOwnerDecision,
  closeStaleDecisions,
  openedLine,
  openLaneDecision,
  openOwnerDecision,
  ownerDecisionTick,
  requestSpec,
  takeOwnerDecisionLines,
  type DecisionContext,
  type DecisionReceipts,
} from "../src/owner-decisions.ts";
import {
  decisionChoicesProblem,
  inputRequestProblem,
  interviewChoices,
  LANE_QUESTION_TOOL_DOC,
  parseDecisionText,
  parseRequestText,
  retiredSecretRequestName,
  serializeDecisionText,
  serializeQuestionsText,
  serializeRequestText,
  toolQuestionItems,
  type DecisionChoices,
} from "../src/runner/decision-text.ts";
import { encodeFormValue } from "../src/runner/interview-form.ts";
import { interviewForm, parseDecisionDoc } from "../src/runner/decision-doc.ts";
import { ToodoClient, ToodoWriter } from "../src/toodo-client.ts";
import { eventClass } from "../src/event-policy.ts";
import type { ToodoWrite } from "../src/toodo-client.ts";
import { type ToodoChat, type ToodoPlace, toodoChat } from "../src/messenger/toodo-chat.ts";
import { depsFor, fakeClock, newWorld } from "./fakes.ts";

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

const open = (ctx: DecisionContext, extra: Partial<Parameters<typeof openOwnerDecision>[1]> = {}) =>
  openOwnerDecision(ctx, { ...choices, source: "lead", ...extra });

test("a lead interview holds a corrected form submission and closes without a numbered choice", async () => {
  const state = stateDir();
  const fake = fakeChat();
  const notes = fakeNotes();
  const taken: string[] = [];
  const ctx = { ...context(state, fake.chat), taskNotes: notes.writer, receipts: {
    ack: async (_place: string, id: string) => { taken.push(`ack ${id}`); },
    handled: async (_place: string, id: string) => { taken.push(`handled ${id}`); },
  } };
  const form = interviewChoices({ path: "plans/migration.md",
    items: ["D1", "D2", "D3"].map((id) => ({ id, question: `Question ${id}?`, details: [],
      options: ["Keep", "Replace"], recommend: 1, allowText: true })),
  }, choices);
  const { decision } = await open(ctx, { ...form, task: 77 });
  const events = new Map<string, string>();
  const routing = { stateDir: state, store: () => { throw new Error("not a lane"); }, lanes: async () => [],
    now: ctx.now, emit: async (id: string, text: string) => { events.set(id, text); }, log: () => {} };
  for (const [id, text] of [["100", "Original"], ["101", "Corrected"]] as const) {
    const result = await routeFormSubmission(routing, "toodo:thread/42", { id, content: text, attachments: [] }, {
      messageId: decision.toodo?.message ?? 0,
      answers: [{ item: "D1", choice: 1 }, { item: "D2", choice: 2 }, { item: "D3", text }],
    });
    expect(result.side).toBe("lead");
  }
  expect([...events.values()].at(-1)).toContain('직접 입력 "Corrected"');
  const result = await closeOwnerDecision(ctx, decision.id, { text: "Recorded." });
  expect(result.decision.state).toBe("closed");
  expect(result.decision.choice).toBeUndefined();
  expect(taken).toEqual(["ack 101", "ack 100", "handled 101"]);
  expect(notes.notes[0]?.note).toContain('직접 입력 "Corrected"');
});

test("the lead interview CLI refuses to open a form, records an open one's answers, and posts the summary in the task thread", async () => {
  const dir = stateDir();
  const tokenFile = join(dir, "mcp-token");
  const path = join(dir, "plan.md");
  writeFileSync(tokenFile, "test-mcp");
  writeFileSync(path, ["## Decisions", ...["D1", "D2"].flatMap((id) => [
    `### ${id}. Question ${id}?`, "1. Keep", "2. Replace", "Recommend: 1", "Reason: Less work",
  ])].join("\n"));
  const notes: { kind: string; body: string; at: number }[] = [];
  const task = { id: 77, title: "Cache", description: "", workspaceId: 7, status: "in_progress", refs: [], criteria: [], notes };
  const posts: { body: string; thread: unknown }[] = [];
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (new URL(req.url).pathname === "/api/rpc/get_task") return Response.json(task);
    const { id, params } = await req.json() as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    const args = params.arguments;
    let payload: unknown;
    switch (params.name) {
      case "list_threads": payload = [{ id: 42, status: "open", taskId: 77, awaitingAt: null }]; break;
      case "update_thread": payload = {}; break;
      case "get_task": payload = task; break;
      case "add_progress_note": notes.push({ kind: String(args.kind), body: String(args.note), at: 0 }); payload = task; break;
      case "reply_in_chat": {
        const body = String(args.body);
        posts.push({ body, thread: args.thread_id });
        payload = { id: posts.length, channelId: 1, threadId: args.thread_id, body, author: "agent" };
        break;
      }
      default: return new Response(`Unexpected MCP tool ${params.name}`, { status: 400 });
    }
    return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
  } });
  const toodoWriter = { url: server.url.origin, tokenFile };
  const flow = depsFor(newWorld(), fakeClock(0), dir, { toodoWriter });
  const interview = (extra: string[] = []) => decisionMain(["interview", "--doc", path, "--task", "77", ...extra],
    { flow: { ...flow, tunables: { ...flow.tunables, toodoEvents: { ...flow.tunables.toodoEvents, ...toodoWriter } } },
      die: (message) => { throw new Error(message); } });
  await expect(interview()).rejects.toThrow("--answer dN=@TOKEN");
  expect(readDecisions(dir).decisions).toEqual([]);
  // An interview a lead opened before opening was removed is still open in the store.
  const form = interviewForm(parseDecisionDoc(readFileSync(path, "utf8")), path);
  if (!form || "problem" in form) throw new Error("the plan has no interview form");
  const ctx: DecisionContext = { config: flow.config, now: () => 0, home: dir, toodo: () => toodoChat(toodoWriter),
    taskNotes: new ToodoWriter(toodoWriter), taskInfo: (id) => new ToodoClient({ ...flow.tunables.toodoEvents, ...toodoWriter }).task(id) };
  await openOwnerDecision(ctx, { ...form, source: "lead", task: 77 });
  expect(readDecisions(dir).decisions[0]?.form?.items.map((item) => item.id)).toEqual(["D1", "D2"]);
  const token = encodeFormValue([{ item: "D1", choice: 1 }, { item: "D2", text: "Three days" }]);
  expect(await interview(["--answer", `d1=@${token}`])).toBe(0);
  expect(readFileSync(path, "utf8").match(/^결정: .+$/gm)).toEqual([
    expect.stringMatching(/^결정: 1번 \(d1,/),
    expect.stringMatching(/^결정: 직접 입력 \(d1, \d{4}-\d{2}-\d{2}\): Three days$/),
  ]);
  expect(readDecisions(dir).decisions).toMatchObject([{ id: "d1", state: "closed" }]);
  expect(posts.at(-1)).toMatchObject({ thread: 42, body: expect.stringContaining('- D2 Question D2?: 직접 입력 "Three days" (d1)') });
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

test("request text round-trips with SEND: thread or file, SEND: secret no longer parses, and a long-lived secret is refused", () => {
  const code = { need: "Device code for gh auth login", reason: "To push the branch", waiting: "Push of the PR", blocking: true };
  expect(parseRequestText(serializeRequestText(code))).toEqual(code);
  const file = { ...code, need: "The signed release keystore", file: "~/.config/dori/release.jks" };
  expect(parseRequestText(serializeRequestText(file))).toEqual(file);
  // An older runner's secret request, with a device-code need so only the SEND line decides.
  const olderSecretText = serializeRequestText(code).replace("SEND: thread", "SEND: secret NPM_TOKEN");
  expect(parseRequestText(olderSecretText)).toBeUndefined();
  expect(retiredSecretRequestName(olderSecretText)).toBe("NPM_TOKEN");
  expect(retiredSecretRequestName(serializeRequestText(code))).toBeUndefined();
  expect(retiredSecretRequestName(serializeRequestText(file))).toBeUndefined();
  expect(parseDecisionText(serializeRequestText(code))).toBeUndefined();
  expect(parseRequestText(serializeDecisionText(choices))).toBeUndefined();
  const secretRefused = "a long-lived secret (password, API key, token) is never requested from the owner: use the stored ones (listed by dori secret names) through dori secret exec -- <command>; when the one you need is not stored, report blocked to the lead naming it";
  expect(inputRequestProblem({ ...code, need: "The npm API token" })).toBe(secretRefused);
  expect(inputRequestProblem({ ...code, need: "스토어 계정 비밀번호" })).toBe(secretRefused);
  expect(inputRequestProblem({ ...code, need: "The npm API token", file: "~/.config/dori/npm-token" })).toBe(secretRefused);
  expect(inputRequestProblem({ ...code, file: "relative/path" })).toMatch(/^--file must be an absolute/);
});

test("a failed Toodo card post drops its reservation", async () => {
  const dir = stateDir();
  const chat = { ...fakeChat().chat, reply: async () => { throw new Error("chat unavailable"); } };
  await expect(open(context(dir, chat))).rejects.toMatchObject({ code: "DECISION_NOT_POSTED" });
  expect(readDecisions(dir).decisions).toEqual([]);
});

test("a blocking lead request in a task's thread points at it from the default room, or from its lane's thread unless that is the card's", async () => {
  const fake = fakeChat();
  const ctx = { ...context(stateDir(), fake.chat), taskInfo: async () => ({ title: "Fix the\nlogin page", status: "in_progress" as const }) };
  const request = requestSpec({ need: "the 2FA code", reason: "login", waiting: "deploy", blocking: true });
  await openOwnerDecision(ctx, { ...request, source: "lead", task: 77 });
  await openOwnerDecision(ctx, { ...choices, source: "lead", task: 77, lane: "ap-77-1", origin: "toodo:thread/5" });
  await openOwnerDecision(ctx, { ...choices, source: "lead", task: 77, lane: "ap-77-1", origin: "toodo:thread/42" });
  expect(fake.posts.map((p) => p.place)).toEqual([
    { kind: "thread", id: 42 }, { kind: "channel", id: 1 },
    { kind: "thread", id: 42 }, { kind: "thread", id: 5 },
    { kind: "thread", id: 42 },
  ]);
  expect(fake.posts[1]?.body).toBe("[요청] #77 Fix the login page 레인 대화에 답을 기다리는 요청이 있습니다: the 2FA code");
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
    message: "DECISION_REFUSED task #77 has not started (status planned): a decision cannot be attached to a task before its work starts. "
      + "To ask the owner in the chat you are answering, drop --task and pass --thread <the INBOUND thread ref> (or --no-origin for the default room); "
      + "to decide for this task, start it first (dori launch <key> --task 77) and open the decision again" });
  await expect(open(ctx, { task: 78 })).rejects.toMatchObject({ code: "DECISION_REFUSED",
    message: "DECISION_REFUSED task #78 was not found in Toodo: pass the id of an existing task with --task, or drop --task and pass --thread <ref>" });
  await expect(open(ctx, { task: 79 })).rejects.toMatchObject({ code: "DECISION_REFUSED",
    message: "DECISION_REFUSED could not read task #79 (toodo-server unreachable): retry once Toodo answers, or drop --task and pass --thread <ref>" });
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
  await open(ctx, { task: 78, blocking: false, followUp: true });
  await openOwnerDecision(ctx, { ...choices, source: "lane", task: 79, lane: "ap-79-1", origin: "toodo:thread/5" });
  expect(fake.posts.slice(1).map((p) => p.place)).toEqual([{ kind: "thread", id: 1 }, { kind: "thread", id: 1 }]);
  expect(fake.posts[2]?.body).toContain("#79 레인 대화에 번호나 문장으로");
});

test("a lane decision, a nonblocking or follow-up lead decision, and a lead decision without a task post no pointer", async () => {
  const fake = fakeChat();
  const ctx = context(stateDir(), fake.chat);
  await openOwnerDecision(ctx, { ...choices, source: "lane", task: 77, lane: "ap-77-1" });
  await open(ctx, { task: 77, blocking: false });
  await open(ctx, { task: 77, blocking: false, followUp: true });
  await open(ctx, { origin: "toodo:thread/5" });
  expect(fake.posts.map((p) => p.place)).toEqual([
    { kind: "thread", id: 42 }, { kind: "thread", id: 42 }, { kind: "thread", id: 42 }, { kind: "thread", id: 5 },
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
  recordOwnerAnswer(dir, "toodo:thread/42", "41", 1_800_000_000_100);
  const closed = await closeOwnerDecision(ctx, decision.id, { text: "Proceed with option one.", choice: 1 });
  expect(closed.decision.state).toBe("closed");
  expect(fake.posts.slice(2)).toEqual([{
    place: { kind: "thread", id: 42 }, body: "d1 결정 반영: 1번(Use the existing API). Proceed with option one.", buttons: [],
  }]);
  const [receipt] = readdirSync(join(dir, "resolved"));
  if (!receipt) throw new Error("missing resolution receipt");
  expect(JSON.parse(readFileSync(join(dir, "resolved", receipt), "utf8"))).toMatchObject({ id: "owner-decision-answered:d1" });
  await expect(closeOwnerDecision(ctx, decision.id, { text: "Again" })).rejects.toMatchObject({ code: "DECISION_ALREADY_CLOSED" });
  expect(fake.posts).toHaveLength(3);
});

test("legacy records remain readable and closable without posting a card or sending receipts", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const record = { ...choices, id: "d1", source: "lead", channel: "555", thread: "1000", state: "posting", openedAt: 1, archivePending: true,
    answers: [{ channel: "1000", message: "41", at: 1 }] };
  updateDecisions(dir, () => ({ file: { nextSeq: 2, decisions: [record as OwnerDecision] }, result: undefined }));
  const calls: { method: string; args: unknown[] }[] = [];
  const receipts = fakeReceipts(calls);
  const ctx = { ...context(dir, fake.chat), receipts };
  await ownerDecisionTick({ ...ctx, enqueue: () => { throw new Error("unexpected legacy event"); } });
  expect(readDecisions(dir).decisions[0]).toMatchObject({ state: "posting", channel: "555", thread: "1000" });
  expect((await closeOwnerDecision(ctx, "d1", { text: "Retired", cancel: true })).decision.state).toBe("closed");
  expect(fake.posts).toEqual([]);
  expect(calls).toEqual([]);
});

/** Receipts that log each call into `calls` (beside the transport's), with the unseen counts and failures a case sets. */
const fakeReceipts = (calls: { method: string; args: unknown[] }[], failHandled = new Set<string>()) => {
  const receipts: DecisionReceipts = {
    ack: async (channel, message) => { calls.push({ method: "ack", args: [channel, message] }); },
    handled: async (channel, message, tasks) => {
      if (failHandled.delete(`${channel}/${message}`)) throw new Error("disk full");
      calls.push({ method: "handled", args: [channel, message, tasks] });
    },
  };
  return receipts;
};

test("a handled receipt that fails is reported, and closing the closed decision again records only the missing one", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const calls: { method: string; args: unknown[] }[] = [];
  const ctx: DecisionContext = { ...context(dir, fake.chat), receipts: fakeReceipts(calls, new Set(["toodo:channel/1/41"])) };
  const { decision } = await open(ctx);
  recordOwnerAnswer(dir, "toodo:channel/1", "41", 1_800_000_000_100);
  recordOwnerAnswer(dir, "toodo:channel/1", "42", 1_800_000_000_200);
  const closed = await closeOwnerDecision(ctx, decision.id, { text: "Done.", choice: 1 });
  expect(closed.decision.state).toBe("closed");
  if (!closed.answers) throw new Error("expected answer receipts");
  expect(answerOutcomeLines(closed.answers).find((l) => l.startsWith("DECISION_HANDLED_FAILED")))
    .toBe("DECISION_HANDLED_FAILED toodo:channel/1 41: disk full; run the close again, or dori handled toodo:channel/1 41 --reply");
  const again = await closeOwnerDecision(ctx, decision.id, { text: "Done." }).catch((e: unknown) => e);
  expect(again).toMatchObject({ code: "DECISION_ALREADY_CLOSED", lines: ["DECISION_HANDLED toodo:channel/1 41 coverage=1/1"] });
  expect(calls.filter((call) => call.method === "handled").map((call) => call.args[1])).toEqual(["41"]);
});

test("a close in a shared task thread covers the first answer and only acknowledges the rest", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const calls: { method: string; args: unknown[] }[] = [];
  const ctx: DecisionContext = { ...context(dir, fake.chat), receipts: fakeReceipts(calls) };
  await openLaneDecision(ctx, { key: "ap-925-1", task: 925, thread: "toodo:thread/777" }, { id: "row-1", text: serializeDecisionText(choices) });
  recordOwnerAnswer(dir, "toodo:thread/1", "51", 1_800_000_000_100);
  recordOwnerAnswer(dir, "toodo:thread/1", "52", 1_800_000_000_200);
  const closed = await closeOwnerDecision(ctx, "d1", { text: "Option one.", choice: 1 });
  expect(calls.filter((call) => call.method === "ack").map((call) => call.args)).toEqual([["toodo:thread/1", "51"], ["toodo:thread/1", "52"]]);
  expect(calls.filter((call) => call.method === "handled").map((call) => call.args)).toEqual([["toodo:thread/1", "51", 1]]);
  if (!closed.answers) throw new Error("expected answer receipts");
  expect(answerOutcomeLines(closed.answers)).toContain(
    "DECISION_ANSWER_LEFT toodo:thread/1 52: acked, not covered by the close; cover it with dori handled toodo:thread/1 52 --reply|--lane KEY");
});

test("a secret request opened before secret requests were removed tells the owner to add it under its name in Toodo Settings, and its answer names the Dori secret", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const spec = requestSpec({ need: "The npm API token", reason: "Publish", waiting: "Publish", blocking: true });
  await openOwnerDecision(context(dir, fake.chat), { ...spec, secret: "NPM_TOKEN", source: "lane", sourceRef: "row-1", lane: "lane-x" });
  const start = fake.posts[0]?.body ?? "";
   expect(start.split("\n\n")).toContain("보내는 곳: Toodo 설정 > Dori > 자세히 > 작업용 비밀 키에서 이름 'NPM_TOKEN'으로 값을 추가해 주세요(같은 이름이 있으면 교체). 값은 여기에 붙여넣지 마시고, 넣은 뒤 이 대화에 \"완료\"라고만 답해 주세요.");
  expect(start).not.toContain("chmod");
  expect(readDecisions(dir).decisions[0]).toMatchObject({ kind: "request", secret: "NPM_TOKEN" });
  const answer = recordOwnerAnswer(dir, "toodo:channel/1", "41", 1_800_000_000_100);
  if (!answer) throw new Error("expected owner answer");
  expect(answeredLine(answer.decision)).toContain("; the owner says the value is stored as Dori secret NPM_TOKEN, used only through dori secret exec (never into a report");
});

test("a thread request card sends long-lived secrets to Toodo Settings, and a file request card no longer suggests secrets", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  await openLaneDecision(ctx, { key: "lane-x", thread: "none" }, { id: "row-1", text: serializeRequestText({ need: "The 2FA code", reason: "Sign in", waiting: "Sign-in", blocking: true }) });
  await openLaneDecision(ctx, { key: "lane-y", thread: "none" }, { id: "row-2", text: serializeRequestText({ need: "The signed keystore", reason: "Release", file: "~/.config/dori/release.jks", waiting: "Release", blocking: true }) });
  const [thread, file] = fake.posts.map((p) => p.body.split("\n\n")[3]);
   expect(thread).toContain("Toodo 설정 > Dori > 자세히 > 작업용 비밀 키에 넣어 주세요");
  expect(file).toBe("보내는 곳: 파일 '~/.config/dori/release.jks'에 넣어 주세요. 넣은 뒤 이 대화에 \"완료\"라고만 답해 주세요.");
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

test("a task request card names the lane Conversation tab for a plain, file, and secret request", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  const base = { reason: "Needed", waiting: "Sign-in", blocking: true };
  for (const [i, extra] of [{}, { file: "~/.config/dori/release.jks" }, { secret: "NPM_TOKEN" }].entries()) {
    await openLaneDecision(ctx, { key: `lane-${i}`, task: 77, thread: "none" },
      { id: `row-${i}`, text: serializeRequestText({ need: "The value", ...base, ...extra }) });
  }
  expect(fake.posts).toHaveLength(3);
  for (const post of fake.posts) {
    expect(post.body).toContain("#77 레인 대화에");
    expect(post.body).not.toContain("이 대화");
  }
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

test("a lead decision opened with relayTo keeps it: its answer tells the lead the close types --text into the lane, and the owner sees no lane text", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  const { decision } = await open(ctx, { lane: "ap-7-1", relayTo: "ap-7-1" });
  expect(readDecisions(dir).decisions[0]).toMatchObject({ source: "lead", lane: "ap-7-1", relayTo: "ap-7-1" });
  const answer = recordOwnerAnswer(dir, "toodo:channel/1", "41", 1_800_000_000_100);
  if (!answer) throw new Error("expected owner answer");
  expect(answeredLine(answer.decision)).toContain("types --text into lane ap-7-1");
  await closeOwnerDecision(ctx, decision.id, { text: "Lane: use the existing API", choice: 1 });
  const reply = fake.posts.at(-1)?.body;
  expect(reply).toContain("레인 ap-7-1에 전달합니다");
  expect(reply).not.toContain("Lane: use the existing API");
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

test("an interview item's note names its document and step, and its rest option as the recommendation it took", async () => {
  const notes = fakeNotes();
  const ctx = { ...context(stateDir()), taskNotes: notes.writer };
  const item = { ...choices, options: [...choices.options, "나머지는 추천대로 (이 항목 포함 남은 2개)"], doc: "plan.md D2", interview: { step: 2, total: 3, rest: 3 } };
  const { decision } = await open(ctx, { ...item, task: 77 });
  await closeOwnerDecision(ctx, decision.id, { text: "Go on.", choice: 3 });
  expect(notes.notes[0]?.note).toBe([
    "Owner decision d1: Which path should we take?", "Source: plan.md D2 (interview 2/3)",
    "Options:\n1. Use the existing API\n2. Build a replacement\n3. 나머지는 추천대로 (이 항목 포함 남은 2개)",
    "Chosen: 1. Use the existing API (the owner took the recommendation for this and every remaining item)", "Go on.",
  ].join("\n\n"));
});

test("a cancelled close, a request close, and a decision without a task record no note", async () => {
  const notes = fakeNotes();
  const ctx = { ...context(stateDir()), taskNotes: notes.writer };
  await open(ctx, { task: 77 });
  await closeOwnerDecision(ctx, "d1", { text: "Retired", cancel: true });
  await open(ctx, { task: 77, ...requestSpec({ need: "A token", reason: "r", waiting: "w", blocking: true }) });
  await closeOwnerDecision(ctx, "d2", { text: "secret-value" });
  await open(ctx);
  await closeOwnerDecision(ctx, "d3", { text: "Go", choice: 1 });
  expect(notes.notes).toEqual([]);
});

test("a lane question's note names its lane and who answered it: the lead, the owner's form, or the owner's reply", async () => {
  const dir = stateDir();
  const notes = fakeNotes();
  const ctx = { ...context(dir), taskNotes: notes.writer };
  const ask = (row: string) => openLaneDecision(ctx, { key: "ap-77-1", task: 77, thread: "none" }, { id: row, text: serializeDecisionText(choices) });
  await ask("row-1");
  await closeOwnerDecision(ctx, "d1", { text: "The existing code already uses it.", choice: 1 });
  const second = await ask("row-2");
  await routeFormSubmission({ stateDir: dir, store: () => { throw new Error("not delegated"); }, lanes: async () => [],
    now: ctx.now, emit: async () => {}, log: () => {} }, "toodo:thread/42", { id: "60", content: "Replace", attachments: [] },
    { messageId: second?.decision.toodo?.message ?? 0, answers: [{ item: "D1", choice: 2 }] });
  await closeOwnerDecision(ctx, "d2", { text: "Go", choice: 2 });
  await ask("row-3");
  recordOwnerAnswer(dir, "toodo:thread/42", "61", 1_800_000_000_100);
  await closeOwnerDecision(ctx, "d3", { text: "Go", choice: 1 });
  expect(notes.notes.map((n) => [n.task, n.note.split(":", 1)[0]])).toEqual([
    [77, "Lane ap-77-1 question d1 (answered by the lead)"],
    [77, "Lane ap-77-1 question d2 (answered by the owner via form)"],
    [77, "Lane ap-77-1 question d3 (answered by the owner via reply)"],
  ]);
  expect(notes.notes[0]?.note).toBe("Lane ap-77-1 question d1 (answered by the lead): Which path should we take?\n\nOptions:\n1. Use the existing API\n2. Build a replacement\n\nChosen: 1. Use the existing API\n\nThe existing code already uses it.");
});

test("a lane question opens as a digest lane-question that leaves the answer to the lane thread; a lead decision and a lane request stay digest", async () => {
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
  const request = serializeRequestText({ need: "The login code", reason: "r", waiting: "w", blocking: true });
  const asked = (await openLaneDecision(ctx, { key: "ap-78-1", thread: "none" }, { id: "row-2", text: request }))?.decision;
  if (!asked) throw new Error("expected a lane request");
  expect(openedLine(asked)).toStartWith("OWNER_DECISION_OPENED d3 lane ap-78-1 blocking ");
  expect(openedLine(asked)).toContain("a written answer goes straight to the lane");
  expect(eventClass(openedLine(asked))).toBe("lead-digest");
});

test("a failing note writer does not fail the close", async () => {
  const ctx = { ...context(stateDir()), taskNotes: fakeNotes(true).writer };
  const { decision } = await open(ctx, { task: 77 });
  expect((await closeOwnerDecision(ctx, decision.id, { text: "Go", choice: 1 })).decision.state).toBe("closed");
});

test("a closed lane's waiting decisions close: a nonblocking one on its recommendation, a blocking one cancelled; open lanes and answered ones stay", async () => {
  const dir = stateDir();
  const fake = fakeChat();
  const ctx = context(dir, fake.chat);
  await open(ctx, { source: "lane", lane: "ap-5-1", blocking: false });
  await open(ctx, { source: "lane", lane: "ap-5-1", question: "Which name?" });
  await open(ctx, { source: "lane", lane: "ap-6-1", blocking: false });
  await open(ctx, { source: "lane", lane: "ap-5-1", task: 77, question: "Which port?" });
  recordOwnerAnswer(dir, "toodo:thread/42", "41", 1_800_000_000_100);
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

test("a lane question whose text says nonblocking is opened blocking, a lane request keeps its own mode", async () => {
  const dir = stateDir();
  const ctx = context(dir);
  const lane = { key: "lane-x", thread: "none" };
  await openLaneDecision(ctx, lane, { id: "row-1", text: serializeDecisionText({ ...choices, blocking: false }) });
  await openLaneDecision(ctx, lane, { id: "row-2", text: serializeRequestText({ need: "The 2FA code", reason: "Sign in", waiting: "Sign-in", blocking: false }) });
  expect(readDecisions(dir).decisions.map((d) => [d.kind === "request", d.blocking])).toEqual([[false, true], [true, false]]);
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

test("a follow-up decision is never closed as stale, by a done task or a closed lane, but the lead can still close it", async () => {
  const dir = stateDir();
  const ctx = context(dir);
  await open(ctx, { task: 77, blocking: false, followUp: true });
  await open(ctx, { task: 77, blocking: false, question: "Which name?" });
  await open(ctx, { lane: "ap-5-1", task: 77, blocking: false, followUp: true, question: "Which port?" });
  await closeStaleDecisions({
    ...ctx, log: () => {}, lanes: async () => [{ key: "ap-5-1", closedAt: "2026-12-01T00:00:00.000Z" }],
    tasks: async () => [{ id: 77, status: "done" }],
  });
  const [followUp, ordinary, laned] = readDecisions(dir).decisions;
  expect(followUp).toMatchObject({ state: "open", followUp: true });
  expect(followUp?.choice).toBeUndefined();
  expect(ordinary?.state).toBe("closed");
  expect(laned).toMatchObject({ state: "open", followUp: true });
  expect(laned?.choice).toBeUndefined();
  await closeOwnerDecision(ctx, "d1", { text: "Not now.", choice: 2 });
  expect(readDecisions(dir).decisions[0]).toMatchObject({ state: "closed", choice: 2 });
});
