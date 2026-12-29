import { afterEach, beforeEach, expect, test } from "bun:test";

import { CiFollowUp, type CiReview, queueSteering } from "../src/ci-follow.ts";
import { queueDecisionAnswer, recordAnswerRevision } from "../src/decision-delivery.ts";
import { decisionTargetOf, type OwnerDecision, updateDecisions } from "../src/decision-store.ts";
import { claimDone, type FlowDeps, finishedReason, watchTick } from "../src/done-flow.ts";
import { eventClass } from "../src/event-policy.ts";
import type { OpenPull } from "../src/github-events.ts";
import type { GitHubPull, GitHubRollupItem } from "../src/github-types.ts";
import { answerLane } from "../src/lane-answer.ts";
import { ackLaneMessage } from "../src/lane-messages.ts";
import { SqliteLaneReports } from "../src/lane-report-store.ts";
import { routeReports } from "../src/lane-reports.ts";
import { endLane } from "../src/lane-end.ts";
import { laneSendId, sendToLane } from "../src/lane-send.ts";
import { OwnerQuestions, ownerQuestionMessageId, questionServer } from "../src/owner-questions.ts";
import { ownerTextSubject, withdrawForOwner } from "../src/owner-withdrawal.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { depsFor, fakeClock, fakeLaneTaskWriter, fakePull, newWorld, sent, storePath, withSqliteStore, withState, type World } from "./fakes.ts";

// The owner's words to a lane that claimed done, through the real claim, queue, watcher, close and CI follow-up.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const SHA = "a".repeat(40);
const RUN = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
const lane: Lane = {
  key: "demo-lane", title: "demo", thread: "toodo:thread/9", pane: "w:p1", task: 12, brief: "/b.md",
  done: "pr acme/app feat/x", cwd: "/repo", openedAt: new Date(T0 - MIN).toISOString(),
};
const green: GitHubRollupItem = {
  __typename: "CheckRun", name: "ci", workflowName: "ci", startedAt: "", completedAt: "", status: "COMPLETED", conclusion: "SUCCESS",
};
const pull: OpenPull = {
  repo: "acme/app", number: 7, sha: SHA, branch: "feat/x", headRepo: "acme/app", url: "https://github.com/acme/app/pull/7",
  conflicting: false, checks: "green",
};
const noReview: CiReview = {
  observeSnapshot: async () => { throw new Error("no review in this test"); },
  approval: async () => { throw new Error("no review in this test"); },
  ensureJob: async () => ({ kind: "refused", why: "no review" }),
  recordBaseRace: async () => ({ raced: false, why: "no review" }),
};

let state: ReturnType<typeof withState>;
let world: World;
let clock: ReturnType<typeof fakeClock>;
let deps: FlowDeps;
let ci: CiFollowUp;
let task: ReturnType<typeof fakeLaneTaskWriter>;
let view: GitHubPull;
let merges: number;
/** Runs once, inside the next GitHub read of the PR: something that lands while the supervisor is checking. */
let duringRead: (() => Promise<unknown>) | undefined;

const emit = (): void => {};
const read = async (): Promise<Lane> => {
  const found = await deps.registry.read(lane.key);
  if (!found) throw new Error("the lane is gone");
  return found;
};
const status = async () => statusOf(await read());
const claim = async (evidence = "PR open") => claimDone(deps, await read(), evidence);
const say = async (text = "one more thing", id = "text-1") => sendToLane(deps, await read(), text, "owner", id);
const agent = (agent_status: "idle" | "working"): void => {
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "omo", agent_status }];
};
const closes = (): number => world.ops.filter((e) => e.op === "close").length;
const notices = (): string[] => sent(world).filter((t) => t.includes("was withdrawn because"));
/** The supervisor's passes: CI follow-up (merges and message delivery), then the watcher. */
const pass = async (): Promise<string[]> => {
  clock.at += 30_000;
  await ci.tick(view.state === "OPEN" ? [pull] : [], emit);
  return watchTick(deps);
};

beforeEach(async () => {
  state = withState();
  withSqliteStore(state.dir);
  world = newWorld();
  agent("idle");
  clock = fakeClock(T0);
  task = fakeLaneTaskWriter();
  merges = 0;
  duringRead = undefined;
  view = fakePull({ headRefName: "feat/x", headRefOid: SHA, baseRefName: "dev", statusCheckRollup: [green] });
  const current = async (): Promise<GitHubPull> => {
    const land = duringRead;
    duringRead = undefined;
    await land?.();
    return view;
  };
  const github = fakeGitHubApi({
    pull: async () => ({ ok: true, value: await current() }),
    pullsByHead: async (_repo, _head, which) => ({ ok: true, value: which === "open" && view.state !== "OPEN" ? [] : [await current()] }),
    mergePull: async () => {
      merges++;
      view = { ...view, state: "MERGED", mergeCommit: { oid: "b".repeat(40) } };
      return { ok: true, value: { merged: true, sha: "b".repeat(40), message: "merged" } };
    },
  });
  const base = depsFor(world, clock, state.dir);
  // As the supervisor runs it: a claim that waits is settled again only once its PR reads differently.
  const remembered = { claimChecks: new Map<string, string>(), claimRevision: () => view.state };
  deps = { ...base, ...remembered, github, laneTaskWriter: task.writer, ops: { ...base.ops, answer: async () => ({ outcome: "answered" as const }) } };
  await deps.registry.write(lane);
  ci = new CiFollowUp(deps, noReview, { launch: async () => ({ ok: false, detail: "no launch in this test" }) });
});
afterEach(() => { ci.close(); state.done(); });

/** The owner's message from the task thread, assigned to the lane as lane-thread-inbound.ts does, then delivered. */
const threadMessage = async (): Promise<void> => {
  await deps.registry.patch(lane.key, { fileRun: RUN });
  const at = clock.now();
  new OwnerQuestions(ci.messages).assign({
    id: 50, server: questionServer(deps.tunables.toodoWriter.url), thread: 9, body: "one more thing", lane: lane.key, run: RUN.id, now: at, ackMs: MIN,
  }, () => queueSteering(ci.messages, at, lane, {
    id: ownerQuestionMessageId(50), subject: "owner-q:50", text: "one more thing", refuseWhileAsking: true,
  }));
  await ci.deliver(emit);
};

/** The owner's late answer to a question the lane went ahead without. */
const lateAnswer = async (): Promise<void> => {
  const target = decisionTargetOf(await read());
  const decision = {
    id: "d1", state: "open", lane: lane.key, source: "lane", channel: "toodo:thread/9", openedAt: T0, question: "Which?", options: ["A", "B"],
    recommend: 1, reason: "smaller", waiting: "nothing", blocking: false, target,
  } as OwnerDecision;
  updateDecisions(state.dir, (f) => ({ file: { nextSeq: 2, decisions: [...f.decisions, decision] }, result: undefined }));
  const at = clock.now();
  recordAnswerRevision(state.dir, "d1", { channel: "toodo:thread/9", message: "51", edit: 0, content: "2", choice: 2, target }, at);
  queueDecisionAnswer(state.dir, ci.messages, "d1", at);
  await ci.deliver(emit);
};

test.each([
  ["a lane panel text", async () => { await say(); }, 1],
  ["a task thread message", threadMessage, 1],
  ["a decision answer", lateAnswer, 1],
  ["an answered prompt", async () => { await answerLane(deps, await read(), { option: 0 }, "owner"); }, 0],
] as const)("%s of the owner withdraws the claim at once; the lane gets it and one notice, and the lead hears once", async (_name, speak, texts) => {
  await claim();
  const before = sent(world).length;
  clock.at += MIN;
  await speak();

  expect(await status()).toBe("working");
  expect(task.calls.map((c) => c[0])).toEqual(["review", "backToInProgress"]);
  const typed = sent(world).slice(before);
  expect(typed).toHaveLength(texts + 1);
  expect(typed.at(-1)).toStartWith("[system] the done claim of ");
  expect(typed.at(-1)).toContain("claim done again");

  const lines = [...await pass(), ...await pass()];
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith(`LANE_NOT_DONE ${lane.key} the done claim of `);
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(sent(world).slice(before)).toEqual(typed);
  expect([merges, closes()]).toEqual([0, 0]);
});

test("files the owner sent in the thread withdraw the claim, though no lane message carries them", async () => {
  await claim();
  await withdrawForOwner(deps, lane.key, "the user sent files after it");
  expect(await status()).toBe("working");
  expect(notices()).toHaveLength(1);
  expect(notices()[0]).toContain("the user sent files after it");
});

test("a withdrawn claim merges and closes nothing; the next claim merges its PR and closes the lane", async () => {
  await claim();
  clock.at += MIN;
  await say();
  for (let i = 0; i < 20; i++) await pass();
  expect([merges, closes(), await status()]).toEqual([0, 0, "working"]);

  clock.at += MIN;
  // The very same evidence is a new claim once the last one was withdrawn.
  expect(await claim()).toStartWith("LANE_DONE_CLAIMED");
  await pass();
  await pass();
  expect([merges, closes(), await status()]).toEqual([1, 1, "closed"]);
});

test("what the lead or the supervisor writes never withdraws a claim, and the lane closes as before", async () => {
  await claim();
  clock.at += MIN;
  await sendToLane(deps, await read(), "status?");
  await answerLane(deps, await read(), { option: 0 });
  queueSteering(ci.messages, clock.now(), lane, { id: "secrets-demo-lane-1", subject: "demo-lane secrets 1", text: "[system] a secret changed" });
  await ci.deliver(emit);
  expect(await status()).toBe("done-claimed");
  await pass();
  expect([merges, closes(), await status()]).toEqual([1, 1, "closed"]);
  expect(notices()).toEqual([]);
});

test("a message the lane had before it claimed leaves the claim standing, also when the lane confirms it later", async () => {
  await threadMessage();
  clock.at += MIN;
  await deps.registry.patch(lane.key, { fileRun: undefined });
  await claim();
  clock.at += MIN;
  ackLaneMessage(ci.messages, lane.key, ownerQuestionMessageId(50), clock.now());
  await pass();
  expect(await status()).toBe("closed");
});

test("a message that lands between the lane's done report and its routing withdraws the claim the report makes", async () => {
  const reports = new SqliteLaneReports(storePath(state.dir));
  try {
    reports.append({ lane: lane.key, generation: 0, kind: "done", text: "done", evidence: "PR open", at: clock.now() });
    clock.at += 1_000;
    await say();
    clock.at += 1_000;
    await routeReports(deps, reports, () => {});
    expect(await status()).toBe("done-claimed");
    await pass();
    expect([merges, closes(), await status()]).toEqual([0, 0, "working"]);
  } finally { reports.close(); }
});

test("an owner message that lands while the merge is being checked, its claim already read, stops the merge", async () => {
  await claim();
  clock.at += MIN;
  const clean = view;
  view = { ...view, mergeStateStatus: "UNKNOWN" };
  // The claim is read after the first read of the PR; the second one waits for GitHub to compute its mergeability.
  duringRead = async () => { duringRead = async () => { view = clean; await say(); }; };
  await pass();
  expect([merges, await status()]).toEqual([0, "working"]);
});

test("an owner message that lands after the close checks passed stops the close, on a merged PR too", async () => {
  await claim();
  await ci.tick([pull], emit);
  expect(merges).toBe(1);
  clock.at += MIN;
  const update = deps.registry.update.bind(deps.registry);
  let spoke = false;
  deps.registry.update = async (key, mutate) => {
    const stored = await update(key, mutate);
    if (stored?.status === "verified-done" && !spoke) { spoke = true; await say(); }
    return stored;
  };
  await pass();
  await pass();
  expect(spoke).toBe(true);
  expect([closes(), await status()]).toEqual([0, "working"]);
  expect(notices()).toHaveLength(1);
  // Recovery does not take the merged PR for finished work either.
  expect(await finishedReason(deps, await read())).toBeUndefined();

  clock.at += MIN;
  await claim();
  for (let i = 0; i < 11; i++) await pass();
  expect([closes(), await status()]).toEqual([1, "closed"]);
});

/** The owner's lane panel text as stored before the runner took it. */
const queueText = (): void => {
  const id = laneSendId(lane.key, "text-1");
  queueSteering(ci.messages, clock.now(), lane, { id, subject: ownerTextSubject(id), text: "one more thing", confirm: false });
};

test("an owner message still on its way holds the merge and the close until the lane has it", async () => {
  await claim();
  clock.at += MIN;
  world.sendDelivery = "failed";
  queueText();
  await pass();
  await pass();
  expect([merges, closes(), await status()]).toEqual([0, 0, "done-claimed"]);
  world.sendDelivery = undefined;
  await pass();
  expect([merges, closes(), await status()]).toEqual([0, 0, "working"]);
});

test("a lane back at work is neither merged nor closed until it is idle again", async () => {
  await claim();
  agent("working");
  await pass();
  await pass();
  expect([merges, closes(), await status()]).toEqual([0, 0, "done-claimed"]);
  // Merged by hand meanwhile: past the lead's window, only the lane's work still holds the close.
  view = { ...view, state: "MERGED", mergeCommit: { oid: "b".repeat(40) } };
  for (let i = 0; i < 12; i++) await pass();
  expect([closes(), await status()]).toEqual([0, "done-claimed"]);
  // The wait is seen before the claim is verified, so it leaves no trail of verified claims behind.
  expect((await read()).history?.map((h) => h.status)).toEqual(["done-claimed"]);
  agent("idle");
  await pass();
  expect([closes(), await status()]).toEqual([1, "closed"]);
});

test.each([
  ["the lane goes back to work", () => { agent("working"); }, "closed"],
  ["an owner message is queued for the lane", queueText, "working"],
] as const)("when %s after the close checks passed, the claim is kept and settled again", async (_name, happen, end) => {
  await claim();
  await ci.tick([pull], emit);
  const update = deps.registry.update.bind(deps.registry);
  deps.registry.update = async (key, mutate) => {
    const stored = await update(key, mutate);
    if (stored?.status === "verified-done") happen();
    return stored;
  };
  await pass();
  expect([closes(), await status()]).toEqual([0, "done-claimed"]);
  deps.registry.update = update;
  agent("idle");
  await pass();
  expect(await status()).toBe(end);
  expect(closes()).toBe(end === "closed" ? 1 : 0);
});

test("a withdrawal cut short before its side effects is finished by the watcher, with one notice", async () => {
  await claim();
  clock.at += MIN;
  const reached = Promise.withResolvers<void>();
  const died = { ...deps, laneTaskWriter: { ...task.writer, backToInProgress: () => { reached.resolve(); return new Promise<never>(() => {}); } } };
  void sendToLane(died, await read(), "one more thing", "owner", "text-1");
  await reached.promise;
  expect(await status()).toBe("working");
  expect(notices()).toEqual([]);

  expect(await pass()).toHaveLength(1);
  expect(await pass()).toEqual([]);
  expect(notices()).toHaveLength(1);
  expect(task.calls.map((c) => c[0])).toEqual(["review", "backToInProgress"]);
});

test("a green pull request of a claimed lane merges, but not once the owner ended the lane", async () => {
  await claim();
  expect(await endLane(deps, lane.key, "owner")).toEqual({ outcome: "ended" });
  for (let i = 0; i < 20; i++) await pass();
  expect([merges, view.state, await status()]).toEqual([0, "OPEN", "closed"]);

  await deps.registry.write({ ...lane, key: "next-lane" });
  await claimDone(deps, (await deps.registry.read("next-lane"))!, "PR open");
  for (let i = 0; i < 20 && merges === 0; i++) await pass();
  expect(merges).toBe(1);
});
