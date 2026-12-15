import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { LAUNCH_ACTION, ledgerRows } from "../src/autopilot.ts";
import { claimDone, closeLane, finishClosedTask, type FlowDeps, watchTick } from "../src/done-flow.ts";
import { eventClass } from "../src/event-policy.ts";
import type { Lane } from "../src/registry.ts";
import { laneNotAdoptedFile, laneReportFile } from "../src/lane-files.ts";
import { openOperations, plan, settleOperation } from "../src/operations.ts";
import { appendLaneToodo } from "../src/lane-toodo.ts";
import { criterionEvidence, mergeFactLine, taskBlocker, taskFinisher } from "../src/task-finish.ts";
import { ToodoWriter } from "../src/toodo-client.ts";
import { depsFor, fakeClock, newWorld, withSqliteStore, withState, type World } from "./fakes.ts";

type Criterion = { id: number; text: string; kind: string; state: string; evidence: string | null };
type Task = { id: number; status: string; resolution: string | null; refs: string[]; notes: { kind: string; body: string }[]; criteria: Criterion[] };

/**
 * A fake toodo `/mcp` endpoint with toodo's result shape; complete_task is refused on a task already done (as toodo's
 * transition rules do) and while a criterion is not met.
 */
const fakeToodo = (task: Task, refuseFollowUp = false) => {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const ok = (id: unknown, value: unknown) => Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
  const refuse = (id: unknown, code: string) => Response.json({
    jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Rejected: ${code}` }], isError: true, structuredContent: { error: { code } } },
  });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const rpc = await req.json() as { id: unknown; params: { name: string; arguments: Record<string, unknown> } };
      const { name, arguments: a } = rpc.params;
      calls.push({ name, args: a });
      if (req.headers.get("authorization") !== "Bearer mcp-1") return new Response("unknown token", { status: 401 });
      if (name === "get_task") return ok(rpc.id, task);
      if (name === "check_criterion") {
        const c = task.criteria.find((x) => x.id === a.criterion_id);
        if (!c) return refuse(rpc.id, "criterionNotFound");
        c.state = "met"; c.evidence = String(a.evidence);
        return ok(rpc.id, task);
      }
      if (name === "complete_task") {
        if (task.status === "done") return refuse(rpc.id, "invalidTransition");
        if (task.criteria.some((c) => c.state !== "met")) return refuse(rpc.id, "criteriaUnmet");
        task.status = "done"; task.resolution = "completed"; task.refs.push(...(a.refs as string[]));
        return ok(rpc.id, task);
      }
      if (name === "conclude_task") {
        if (task.status === "done") return refuse(rpc.id, "taskDone");
        task.status = "done"; task.resolution = String(a.outcome); task.notes.push({ kind: "conclusion", body: String(a.note) });
        return ok(rpc.id, task);
      }
      if (name === "report_blocker") {
        task.notes.push({ kind: "blocker", body: String(a.note) });
        return ok(rpc.id, task);
      }
      if (name === "pause_task") {
        if (task.status !== "in_progress" && task.status !== "in_review") return refuse(rpc.id, "invalidTransition");
        task.status = "planned";
        return ok(rpc.id, task);
      }
      // The task's chat thread, for a fact line posted there on close.
      if (name === "list_threads") return ok(rpc.id, [{ id: 7, taskId: task.id, status: "open" }]);
      if (name === "reply_in_chat") return refuseFollowUp ? refuse(rpc.id, "chatUnavailable")
        : ok(rpc.id, { id: 88, channelId: 1, threadId: a.thread_id, author: "agent", body: a.body, attachments: [] });
      return refuse(rpc.id, "unknownTool");
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, calls, stop: () => server.stop(true) };
};

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const PR = "https://github.com/acme/app/pull/1";
const SHA = "abc1234567890";
const lane: Lane = { key: "demo-lane", title: "demo", thread: "discord:100/900", pane: "w:p1", brief: "/briefs/demo.md", done: "merged acme/app#1", cwd: "/repo", openedAt: new Date(T0 - 60 * MIN).toISOString(), task: 951 };

let state: ReturnType<typeof withState>;
let world: World;
let stops: (() => void)[];
const at = (ms: number) => depsFor(world, fakeClock(ms), state.dir);
const inProgress = (criteria: Criterion[]): Task => ({ id: 951, status: "in_progress", resolution: null, refs: [], notes: [], criteria });
const manual = (id: number, met = false): Criterion => ({ id, text: `criterion ${id} holds`, kind: "manual", state: met ? "met" : "pending", evidence: met ? "checked by hand" : null });

beforeEach(() => {
  state = withState();
  withSqliteStore(state.dir);
  world = newWorld();
  stops = [];
  writeFileSync(join(state.dir, "mcp-token"), "mcp-1\n");
});
afterEach(() => { for (const stop of stops) stop(); state.done(); });

const followUp = (url: string) => (lane: Lane, text: string) => appendLaneToodo({
  config: at(T0).config,
  tunables: { ...at(T0).tunables, toodoWriter: { url, tokenFile: join(state.dir, "mcp-token") } },
}, lane, text);

const chatReplies = (calls: ReturnType<typeof fakeToodo>["calls"]) => calls.filter(({ name }) => name === "reply_in_chat").map(({ args }) => args);

/**
 * Claims `subject` done with its PR bound at the claim, hands the claim to the lead, and settles it five minutes later
 * with the supervisor's finisher (Toodo `task` and its task thread). Returns the settle pass's lines.
 */
const closeMerged = async (
  subject: Lane, task: Task, options: { readonly run?: (base: FlowDeps["run"]) => FlowDeps["run"]; readonly refuseFollowUp?: boolean } = {},
): Promise<{ lines: string[]; calls: ReturnType<typeof fakeToodo>["calls"] }> => {
  const toodo = fakeToodo(task, options.refuseFollowUp);
  stops.push(toodo.stop);
  await at(T0).registry.write(subject);
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  await claimDone(at(T0), subject, `merged ${PR}`);
  await at(T0).registry.patch(subject.key, (current) => current.claim ? { claim: { ...current.claim, pulls: [{ repo: "acme/app", number: 1, sha: "a".repeat(40) }] } } : undefined);
  await watchTick(at(T0));
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const finishTask = taskFinisher({ writer, append: followUp(toodo.url), language: () => "Korean" });
  const base = at(T0 + 5 * MIN + 1);
  return { lines: await watchTick({ ...base, ...(options.run ? { run: options.run(base.run) } : {}), finishTask, blockTask: taskBlocker(writer) }), calls: toodo.calls };
};

test("a task-linked lane with a legacy Discord thread closing after its merge has its task completed and read back, its report appended, and its seen-claim close sent as digest", async () => {
  const task = inProgress([manual(1), manual(2, true)]);
  const { lines, calls } = await closeMerged(lane, task);

  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=done ${PR}`);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(lines[1]).toBe(`TOODO_TASK_COMPLETED demo-lane #951 ${PR} merge=${SHA}; report appended (toodo:88)`);
  expect(eventClass(lines[1] ?? "")).toBe("lead-digest");
  // The pending manual criterion is checked with the merge as evidence; the one already met keeps its own evidence.
  expect(task.criteria.map((c) => [c.state, c.evidence?.includes(`${PR} merged into its base as ${SHA}`) ?? false])).toEqual([["met", true], ["met", false]]);
  expect(task.status).toBe("done");
  expect(task.refs).toEqual(["pr:https://github.com/acme/app/pull/1"]);
  const complete = calls.find((c) => c.name === "complete_task");
  expect(complete?.args.refs).toEqual(["pr:https://github.com/acme/app/pull/1"]);
  expect(String(complete?.args.note)).toContain(`${PR} merged into its base as ${SHA}`);
  expect(calls.slice(calls.findIndex(({ name }) => name === "complete_task")).map(({ name }) => name))
    .toEqual(["complete_task", "get_task", "list_threads", "reply_in_chat"]);
  expect(chatReplies(calls)).toEqual([{ thread_id: 7, body: "[follow-up]\n머지 acme/app#1 (abc1234) · Toodo #951 완료", handles: [] }]);
});

test("a merged lane with no Toodo task closes as digest after a seen claim and reports why no follow-up was posted", async () => {
  const { task: _none, ...untasked } = lane;
  const { lines, calls } = await closeMerged(untasked, inProgress([manual(1)]));
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=no-task ${PR}`);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(lines[1]).toBe(`MERGE_FACT demo-lane ${PR} merge=${SHA}; report not appended: the lane has no Toodo task`);
  expect(eventClass(lines[1] ?? "")).toBe("lead-digest");
  expect(calls).toEqual([]);
});

test("the merge fact line follows the owner's language, English when it is unset or unknown", () => {
  const merges = [
    { repo: "acme/app", number: 1, url: PR, base: "dev", sha: SHA },
    { repo: "acme/web", number: 22, url: "https://github.com/acme/web/pull/22", base: "dev", sha: "fedcba9876" },
  ];
  expect(mergeFactLine(merges, 951, "Korean")).toBe("머지 acme/app#1 (abc1234), acme/web#22 (fedcba9) · Toodo #951 완료");
  expect(mergeFactLine(merges.slice(0, 1), undefined, "ko-KR")).toBe("머지 acme/app#1 (abc1234)");
  expect(mergeFactLine(merges.slice(0, 1), 951, "Japanese")).toBe("マージ acme/app#1 (abc1234) · Toodo #951 完了");
  expect(mergeFactLine(merges.slice(0, 1), 951, "Simplified Chinese")).toBe("已合并 acme/app#1 (abc1234) · Toodo #951 已完成");
  expect(mergeFactLine(merges.slice(0, 1), 951, undefined)).toBe("Merged acme/app#1 (abc1234) · Toodo #951 done");
  expect(mergeFactLine(merges.slice(0, 1), undefined, "Klingon")).toBe("Merged acme/app#1 (abc1234)");
});

test("a task toodo refuses to complete wakes the lead with the reason, and the merge is still appended without the Toodo part", async () => {
  // A URL criterion toodo has not seen met: complete_task is refused.
  const task = inProgress([{ id: 1, text: "deployed", kind: "url", state: "pending", evidence: null }]);
  const { lines, calls } = await closeMerged(lane, task);
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=failed ${PR}`);
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(lines[1]).toStartWith("TOODO_TASK_NOT_COMPLETED demo-lane #951 toodo: toodo-server refused complete_task: Rejected: criteriaUnmet;");
  expect(eventClass(lines[1] ?? "")).toBe("lead-urgent");
  expect(task.status).toBe("in_progress");
  expect(lines[2]).toBe(`MERGE_FACT demo-lane ${PR} merge=${SHA}; report appended (toodo:88)`);
  expect(eventClass(lines[2] ?? "")).toBe("lead-digest");
  expect(chatReplies(calls)).toEqual([{ thread_id: 7, body: "[follow-up]\n머지 acme/app#1 (abc1234)", handles: [] }]);
});

test("a merged lane whose task the lead already completed with other refs says toodo=done, warns no one, and still appends the merge", async () => {
  const task: Task = { ...inProgress([manual(1, true)]), status: "done", resolution: "completed", refs: ["https://github.com/acme/app/pull/2"] };
  const { lines, calls } = await closeMerged(lane, task);
  expect(lines).toEqual([`LANE_CLOSED demo-lane closed seen-claim toodo=done ${PR}`, `MERGE_FACT demo-lane ${PR} merge=${SHA}; report appended (toodo:88)`]);
  expect(calls.map((c) => c.name)).toEqual(["get_task", "list_threads", "reply_in_chat"]);
  expect(task.refs).toEqual(["https://github.com/acme/app/pull/2"]);
  expect(chatReplies(calls)).toEqual([{ thread_id: 7, body: "[follow-up]\n머지 acme/app#1 (abc1234)", handles: [] }]);
});

test("a lane whose PR does not read back merged with a merge SHA wakes the lead and its task is left alone", async () => {
  const run = (base: FlowDeps["run"]): FlowDeps["run"] => async (argv, opts) =>
    argv.includes("state,url,baseRefName,mergeCommit") ? { code: 0, out: JSON.stringify({ state: "MERGED", mergeCommit: null }), err: "" } : base(argv, opts);
  const { lines, calls } = await closeMerged(lane, inProgress([manual(1)]), { run });
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=unmerged ${PR}`);
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(lines[1]).toStartWith("TOODO_TASK_NOT_COMPLETED demo-lane #951 no merge read back: acme/app#1 reads MERGED with no merge commit;");
  // The task is only read: nothing is written to it.
  expect(calls.map((c) => c.name)).toEqual(["get_task"]);
});

/** The finish of `demo-lane` closed with no PR recorded (no claim), against a toodo holding `task`. */
const finishNoPr = async (task: Task, token = "mcp-1") => {
  const toodo = fakeToodo(task);
  stops.push(toodo.stop);
  writeFileSync(join(state.dir, "mcp-token"), `${token}\n`);
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const finishTask = taskFinisher({ writer, append: async () => { throw new Error("appended"); } });
  return { finish: await finishClosedTask({ ...at(T0), finishTask }, lane), calls: toodo.calls };
};

test("a lane closing with no PR whose task the lead already completed says toodo=done and warns no one", async () => {
  const task: Task = { ...inProgress([manual(1, true)]), status: "done", resolution: "completed" };
  const { finish, calls } = await finishNoPr(task);
  expect(finish).toEqual({ tag: "done", lines: [] });
  expect(calls.map((c) => c.name)).toEqual(["get_task"]);
});

test("a lane closing with no PR still warns when its task is open, concluded otherwise, or cannot be read, and never completes it", async () => {
  const why = "TOODO_TASK_NOT_COMPLETED demo-lane #951 no merge read back: no PR of the lane is recorded (no claimed or supervisor-merged PR)";
  const open = inProgress([manual(1, true)]);
  const opened = await finishNoPr(open);
  expect(opened.finish?.tag).toBe("unmerged");
  expect(opened.finish?.lines[0] ?? "").toStartWith(`${why}; finish it yourself`);
  expect(opened.calls.map((c) => c.name)).toEqual(["get_task"]);
  expect(open.status).toBe("in_progress");

  const dropped = await finishNoPr({ ...inProgress([]), status: "done", resolution: "not_adopted" });
  expect(dropped.finish?.tag).toBe("unmerged");
  expect(dropped.finish?.lines[0] ?? "").toStartWith(`${why}; finish it yourself`);

  const unread = await finishNoPr(inProgress([]), "refused");
  expect(unread.finish?.tag).toBe("unmerged");
  expect(unread.finish?.lines[0] ?? "").toStartWith(`${why}; the task could not be read: toodo-server get_task answered HTTP 401`);
});

test("a lane whose task was opened for it at launch, closed with no PR and no report, completes its task only with no manual criterion pending; a cancelled close leaves it to the lead", async () => {
  const created: Lane = { ...lane, key: "p1chk-1-1", pane: undefined, runner: "local", taskCreated: true, review: true };
  const finishCreated = async (task: Task, close: Parameters<typeof closeLane>[3]) => {
    const toodo = fakeToodo(task);
    stops.push(toodo.stop);
    await at(T0).registry.write(created);
    expect((await closeLane(at(T0), created, "checked live, nothing to merge", close)).closed).toBe(true);
    const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
    const finishTask = taskFinisher({ writer, append: async () => ({ appended: false, why: "no report message" }) });
    return finishClosedTask({ ...at(T0), finishTask }, created);
  };

  // The close note cites no criterion: a pending manual one is left to the lead and the task is not completed.
  const pending = inProgress([manual(1), manual(2, true)]);
  const unfinished = await finishCreated(pending, { force: true });
  expect(unfinished).toEqual({ tag: "failed", lines: ["TOODO_TASK_NOT_COMPLETED p1chk-1-1 #951 lane p1chk-1-1 closed with no PR and no report, so no evidence for manual criteria #1 \"criterion 1 holds\"; the lead checks them with check_criterion and evidence, then completes the task"] });
  expect(pending.status).toBe("in_progress");
  expect(pending.criteria.map((c) => [c.state, c.evidence])).toEqual([["pending", null], ["met", "checked by hand"]]);

  const task = inProgress([manual(1, true)]);
  const finish = await finishCreated(task, { force: true });
  expect(finish).toEqual({ tag: "done", lines: ["TOODO_TASK_COMPLETED p1chk-1-1 #951 closed; report not appended: no report message"] });
  expect(task.status).toBe("done");
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([["met", "checked by hand"]]);

  const cancelled = inProgress([manual(1)]);
  const left = await finishCreated(cancelled, { cancelled: { reason: "start failed" } });
  expect(left?.tag).toBe("unmerged");
  expect(cancelled.status).toBe("in_progress");
});

test("the task stays completed when its Toodo follow-up cannot be posted", async () => {
  const task = inProgress([manual(1)]);
  const { lines, calls } = await closeMerged(lane, task, { refuseFollowUp: true });
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=append-failed ${PR}`);
  expect(lines[1]).toStartWith(`TOODO_TASK_COMPLETED demo-lane #951 ${PR} merge=${SHA}; report not appended: the follow-up did not reach Toodo task #951's thread`);
  expect(lines[1]).toEndWith("append it with dori reported demo-lane --append TEXT");
  expect(task.status).toBe("done");
  expect(chatReplies(calls)).toEqual([{ thread_id: 7, body: "[follow-up]\n머지 acme/app#1 (abc1234) · Toodo #951 완료", handles: [] }]);
});

/** Autopilot lane `ap-951-1` of task 951 (launched without --task), its launch attempt reserved and settled launched. */
const { task: _untasked, ...plainLane } = lane;
const apLane: Lane = { ...plainLane, key: "ap-951-1" };
const reserveAutopilot = (): void => {
  const store = openOperations(at(T0).config);
  try {
    const op = plan(store, T0, { lane: "toodo:951", action: LAUNCH_ACTION, target: "1", data: JSON.stringify({ laneKey: "ap-951-1" }) });
    settleOperation(store, T0, op.id, "verified", "launched ap-951-1");
  } finally { store.close(); }
};
const attemptData = (): Record<string, unknown> => {
  const store = openOperations(at(T0).config);
  try { return JSON.parse(ledgerRows(store)[0]?.data ?? "{}") as Record<string, unknown>; } finally { store.close(); }
};

test("an autopilot lane closing after its merge has its task completed with the PR and merge evidence, and its done outcome is digest", async () => {
  reserveAutopilot();
  const task = inProgress([manual(1)]);
  const { lines } = await closeMerged(apLane, task);
  expect(lines[0]).toBe(`LANE_CLOSED ap-951-1 closed seen-claim toodo=done ${PR}`);
  expect(lines[1]).toStartWith(`TOODO_TASK_COMPLETED ap-951-1 #951 ${PR} merge=${SHA};`);
  const done = lines.find((l) => l.startsWith("AUTOPILOT_LANE_DONE "));
  expect(done).toBe("AUTOPILOT_LANE_DONE #951 lane=ap-951-1 attempt=1 toodo=done: toodo task #951 completed and read back by the supervisor");
  expect(eventClass(done ?? "")).toBe("lead-digest");
  expect(task.status).toBe("done");
  expect(task.refs).toEqual(["pr:https://github.com/acme/app/pull/1"]);
  expect(task.criteria[0]?.evidence).toContain(`${PR} merged into its base as ${SHA}`);
  expect(attemptData()).toMatchObject({ outcome: "done", toodo: "done" });
});

test("an autopilot task toodo refuses to complete gets a blocker note, one failure line, and nothing again on a repeated finish", async () => {
  reserveAutopilot();
  const task = inProgress([{ id: 1, text: "deployed", kind: "url", state: "pending", evidence: null }]);
  const { lines, calls } = await closeMerged(apLane, task);
  expect(lines[0]).toBe(`LANE_CLOSED ap-951-1 closed seen-claim toodo=failed ${PR}`);
  const failures = lines.filter((l) => eventClass(l) === "lead-urgent" && !l.startsWith("LANE_CLOSED ") && !l.startsWith("AUTOPILOT_"));
  expect(failures).toHaveLength(1);
  expect(failures[0]).toStartWith("TOODO_TASK_NOT_COMPLETED ap-951-1 #951 toodo: toodo-server refused complete_task: Rejected: criteriaUnmet;");
  expect(failures[0]).toEndWith("; blocker recorded on toodo task #951");
  // The done outcome still asks the lead to complete the task: it is not rewritten toodo=done.
  expect(lines.find((l) => l.startsWith("AUTOPILOT_LANE_DONE "))).toBe("AUTOPILOT_LANE_DONE #951 lane=ap-951-1 attempt=1: complete toodo task #951");
  expect(task.status).toBe("in_progress");
  expect(task.notes).toEqual([{ kind: "blocker", body: "Autopilot lane ap-951-1 ended without finishing this task: toodo: toodo-server refused complete_task: Rejected: criteriaUnmet. Autopilot does not launch it again; the lead decides whether to fix, drop or retry it." }]);
  expect(attemptData()).toMatchObject({ outcome: "done", toodo: "blocked" });
  // A repeated finish of the same close (a resumed pass) writes nothing and tells no one.
  const before = calls.length;
  const again = await finishClosedTask({ ...at(T0 + 6 * MIN), finishTask: async () => { throw new Error("finished again"); } }, apLane);
  expect(again).toEqual({ tag: "failed", lines: [] });
  expect(calls.length).toBe(before);
});

/** A repo-less autopilot lane `ap-951-1` (Done = its report file) closed and finished by the supervisor. */
const finishRepoless = async (task: Task) => {
  reserveAutopilot();
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  const toodo = fakeToodo(task);
  stops.push(toodo.stop);
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const finishTask = taskFinisher({ writer, append: followUp(toodo.url), language: () => "Korean" });
  return { report, calls: toodo.calls, finish: await finishClosedTask({ ...at(T0), finishTask, blockTask: taskBlocker(writer) }, { ...apLane, task: 951, done: `file ${JSON.stringify(report)}` }) };
};

test("a repo-less autopilot lane without its report leaves the task open with a blocker", async () => {
  const task = inProgress([manual(1)]);
  const { report, finish } = await finishRepoless(task);
  expect(finish?.tag).toBe("unmerged");
  expect(finish?.lines[0]).toContain(`no report of the lane at ${report}`);
  expect(task.status).toBe("in_progress");
  expect(task.notes.map((n) => n.kind)).toEqual(["blocker"]);
});

test("a repo-less autopilot lane is completed with its installed report as evidence and its report gets the done line", async () => {
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, "# result\n\n- Criterion 1 holds: checked the lane output, it does.\n- Criterion 2 holds: met before the lane ran.\n");
  const task = inProgress([manual(1), manual(2, true)]);
  const { finish, calls } = await finishRepoless(task);
  expect(finish).toEqual({ tag: "done", lines: [`TOODO_TASK_COMPLETED ap-951-1 #951 report=${report}; report appended (toodo:88)`] });
  expect(task.status).toBe("done");
  // The pending criterion is checked with the report's block citing it; the one already met keeps its own evidence.
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([
    ["met", `report ${report}: - Criterion 1 holds: checked the lane output, it does.`], ["met", "checked by hand"],
  ]);
  expect(task.refs).toEqual([]);
  expect(chatReplies(calls)).toEqual([{ thread_id: 7, body: "[follow-up]\nToodo #951 완료", handles: [] }]);
  expect(attemptData()).toMatchObject({ toodo: "done" });
});

/** Installs `text` as the repo-less lane's report and finishes the lane. */
const finishOnReport = async (task: Task, text: string) => {
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  rmSync(dirname(report), { recursive: true, force: true });
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, text);
  return finishRepoless(task);
};

test("a report citing only some manual criteria checks those, leaves the rest pending and the task in review with a blocker", async () => {
  const task: Task = { ...inProgress([manual(1), manual(2)]), status: "in_review" };
  const { report, finish, calls } = await finishOnReport(task, "# result\n- criterion 1 holds: verified in the output.\n- criterion 3 holds: unrelated.\n");
  expect(finish?.tag).toBe("failed");
  const why = `report ${report} gives no evidence for manual criteria #2 "criterion 2 holds"; the cited ones were checked; the lead checks the rest with check_criterion and evidence, then completes the task`;
  expect(finish?.lines).toEqual([`TOODO_TASK_NOT_COMPLETED ap-951-1 #951 ${why}; blocker recorded on toodo task #951`]);
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([["met", `report ${report}: - criterion 1 holds: verified in the output.`], ["pending", null]]);
  expect(calls.some((c) => c.name === "complete_task")).toBe(false);
  expect(task.status).toBe("in_review");
  expect(task.notes).toEqual([{ kind: "blocker", body: `Autopilot lane ap-951-1 ended without finishing this task: ${why}. Autopilot does not launch it again; the lead decides whether to fix, drop or retry it.` }]);
  expect(attemptData()).toMatchObject({ toodo: "blocked" });
});

test("a report that only restates a criterion, as a list item or a heading with nothing under it, does not check it", async () => {
  const task = inProgress([manual(1)]);
  const { finish, calls } = await finishOnReport(task, "# Criteria\n- criterion 1 holds\n\n## Criterion 1 holds (manual)\n\n## Notes\n");
  expect(finish?.lines[0]).toStartWith("TOODO_TASK_NOT_COMPLETED ap-951-1 #951 report ");
  expect(task.criteria.map((c) => c.state)).toEqual(["pending"]);
  expect(calls.some((c) => c.name === "check_criterion" || c.name === "complete_task")).toBe(false);
});

test("criterionEvidence finds a criterion's result in a list item, a table row or a heading section, and never in a bare restatement", () => {
  const list = "# Report\n\n- **Output matches** the `existing` format: diffed against main, no change.\n  - detail under it\n- other\n";
  expect(criterionEvidence(list, "1. Output matches the existing format (manual)")).toBe("- **Output matches** the `existing` format: diffed against main, no change. - detail under it");
  const table = "| Criterion | Result |\n|---|---|\n| Docs updated | autopilot.md and sessions.md |\n";
  expect(criterionEvidence(table, "docs updated")).toBe("| Docs updated | autopilot.md and sessions.md |");
  const section = "# Report\n## [x] Tests pass\n`bun test`: 0 fail.\n## Next\nnothing\n";
  expect(criterionEvidence(section, "- [ ] tests pass (url)")).toBe("## [x] Tests pass `bun test`: 0 fail.");
  expect(criterionEvidence("1) [x] Tests pass — 12 of 12\n", "Tests pass")).toBe("1) [x] Tests pass — 12 of 12");
  expect(criterionEvidence("- tests pass\n## Tests pass\n\n## Other\nx\n", "tests pass")).toBeUndefined();
  expect(criterionEvidence("- ok: yes, verified\n", "ok")).toBeUndefined();
  expect(criterionEvidence("- something else: done\n", "tests pass")).toBeUndefined();
});

/** Installs `report.md` plus a sibling `review.md` into a clean lane output dir, finishes the lane, and removes the dir again. */
const finishWithReview = async (task: Task, review: string) => {
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  rmSync(dirname(report), { recursive: true, force: true });
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, "# result\n- criterion 1 holds: the review beside this report passed it.\n");
  writeFileSync(join(dirname(report), "review.md"), review);
  try {
    return await finishRepoless(task);
  } finally {
    rmSync(dirname(report), { recursive: true, force: true });
  }
};

test("a repo-less lane whose installed review file says VERDICT: FAIL leaves the task open with a blocker and its criteria unchecked", async () => {
  const task = inProgress([manual(1), manual(2)]);
  const { report, finish } = await finishWithReview(task, "**VERDICT: FAIL**\n\n1. broken\n");
  expect(finish?.tag).toBe("failed");
  expect(finish?.lines[0]).toStartWith("TOODO_TASK_NOT_COMPLETED ap-951-1 #951");
  expect(finish?.lines[0]).toContain(`${join(dirname(report), "review.md")} says VERDICT: FAIL`);
  expect(task.status).toBe("in_progress");
  expect(task.criteria.map((c) => c.state)).toEqual(["pending", "pending"]);
  expect(task.notes.map((n) => n.kind)).toEqual(["blocker"]);
});

test("a repo-less lane whose installed review file says VERDICT: PASS is completed on its report", async () => {
  const task = inProgress([manual(1)]);
  const { report, finish } = await finishWithReview(task, "VERDICT: PASS\n");
  expect(finish?.tag).toBe("done");
  expect(finish?.lines[0]).toStartWith(`TOODO_TASK_COMPLETED ap-951-1 #951 report=${report}`);
  expect(task.status).toBe("done");
});

/**
 * Autopilot lane `ap-951-1` (Done = a PR from autopilot/951) claims done with no PR, with or without the `not-adopted.md`
 * and `report.md` its claim installs, and the claim settles five minutes later with the supervisor's finisher.
 */
const settleNoPr = async (task: Task, conclusion?: string, report?: string, manual?: Lane) => {
  if (!manual) reserveAutopilot();
  const subject: Lane = manual ?? { ...apLane, task: 951, done: "pr acme/app autopilot/951" };
  // The research dir beside the state dir is shared by this file's tests: start from no installed files.
  const file = laneNotAdoptedFile(at(T0).config.stateDir, subject.key);
  rmSync(dirname(file), { recursive: true, force: true });
  for (const [path, text] of [[file, conclusion], [laneReportFile(at(T0).config.stateDir, subject.key), report]] as const) {
    if (text === undefined) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  world.prList = [];
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  const toodo = fakeToodo(task);
  stops.push(toodo.stop);
  await at(T0).registry.write(subject);
  await claimDone(at(T0), subject, "investigated: nothing to change");
  const announced = await watchTick(at(T0));
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const finishTask = taskFinisher({ writer, append: followUp(toodo.url), language: () => "Korean" });
  const lines = await watchTick({ ...at(T0 + 5 * MIN + 1), finishTask, blockTask: taskBlocker(writer) });
  return { announced, lines, calls: toodo.calls, lane: await at(T0).registry.read(subject.key) };
};

test("an autopilot lane that concludes not adopted with no PR closes without an objection and its task is concluded not_adopted", async () => {
  const task = inProgress([manual(1)]);
  const { announced, lines, calls, lane: closed } = await settleNoPr(task, "# Not adopted\nHigh findings: 0.\n");
  expect(announced[0]).toEndWith("| verified: pr=none sig=not-adopted");
  expect(lines.filter((l) => l.startsWith("LANE_NOT_DONE ") || l.startsWith("AUTOPILOT_LANE_FAILED ") || l.startsWith("TOODO_TASK_NOT_COMPLETED "))).toEqual([]);
  const conclusion = laneNotAdoptedFile(at(T0).config.stateDir, "ap-951-1");
  expect(lines).toEqual([
    "LANE_CLOSED ap-951-1 closed seen-claim toodo=not-adopted",
    `TOODO_TASK_NOT_ADOPTED ap-951-1 #951 conclusion=${conclusion}; report appended (toodo:88)`,
    "AUTOPILOT_LANE_DONE #951 lane=ap-951-1 attempt=1 toodo=not-adopted: toodo task #951 concluded not adopted and read back by the supervisor",
  ]);
  for (const line of lines) expect(eventClass(line)).toBe("lead-digest");
  expect(task.status).toBe("done");
  expect(task.resolution).toBe("not_adopted");
  // No blocker: the conclusion is the task's note.
  expect(task.notes.map((n) => n.kind)).toEqual(["conclusion"]);
  expect(task.notes[0]?.body).toStartWith("# Not adopted\nHigh findings: 0.\n\nConclusion: ");
  expect(closed?.closedAt).toBeDefined();
  expect(closed?.receipt).toMatchObject({ notAdopted: { conclusion } });
  expect(chatReplies(calls)).toEqual([{ thread_id: 7, body: "[follow-up]\nToodo #951 not adopted로 마무리", handles: [] }]);
  expect(attemptData()).toMatchObject({ outcome: "done", toodo: "not-adopted" });
});

test("an autopilot lane that finished its work with no PR closes on its report and its task is completed, not concluded not_adopted", async () => {
  const task = inProgress([manual(1), manual(2)]);
  const { announced, lines, calls, lane: closed } = await settleNoPr(task, undefined, "# Report\n1. criterion 1 holds: done, see the notes.\n2. **Criterion 2 holds**: done.\n");
  expect(announced[0]).toEndWith("| verified: pr=none sig=reported");
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  expect(lines).toEqual([
    "LANE_CLOSED ap-951-1 closed seen-claim toodo=done",
    `TOODO_TASK_COMPLETED ap-951-1 #951 report=${report}; report appended (toodo:88)`,
    "AUTOPILOT_LANE_DONE #951 lane=ap-951-1 attempt=1 toodo=done: toodo task #951 completed and read back by the supervisor",
  ]);
  for (const line of lines) expect(eventClass(line)).toBe("lead-digest");
  expect(task.status).toBe("done");
  expect(task.resolution).toBe("completed");
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([
    ["met", `report ${report}: 1. criterion 1 holds: done, see the notes.`], ["met", `report ${report}: 2. **Criterion 2 holds**: done.`],
  ]);
  expect(task.notes.map((n) => n.kind)).toEqual([]);
  expect(closed?.receipt).toMatchObject({ reported: { report } });
  expect(chatReplies(calls)).toEqual([{ thread_id: 7, body: "[follow-up]\nToodo #951 완료", handles: [] }]);
  expect(attemptData()).toMatchObject({ outcome: "done", toodo: "done" });
});

test("a lane that installed both not-adopted.md and report.md is concluded not_adopted", async () => {
  const task = inProgress([manual(1)]);
  const { lines } = await settleNoPr(task, "nothing to change", "# Report\n");
  expect(lines[0]).toBe("LANE_CLOSED ap-951-1 closed seen-claim toodo=not-adopted");
  expect(task.resolution).toBe("not_adopted");
});

test("a not-adopted lane whose task the lead already finished closes with toodo=done and writes nothing", async () => {
  const task: Task = { ...inProgress([manual(1, true)]), status: "done", resolution: "completed" };
  const { lines, calls } = await settleNoPr(task, "nothing to change");
  expect(lines[0]).toBe("LANE_CLOSED ap-951-1 closed seen-claim toodo=done");
  expect(lines.some((l) => l.startsWith("AUTOPILOT_LANE_FAILED ") || l.startsWith("LANE_NOT_DONE "))).toBe(false);
  expect(calls.map((c) => c.name)).toEqual(["get_task"]);
  expect(task.notes).toEqual([]);
});

test("an autopilot lane that claims with no PR and no not-adopted conclusion is still objected to", async () => {
  const task = inProgress([manual(1)]);
  const { lines, calls, lane: open } = await settleNoPr(task);
  expect(lines).toEqual(["LANE_NOT_DONE ap-951-1 pr acme/app autopilot/951 -> no PR from autopilot/951"]);
  expect(open?.closedAt).toBeUndefined();
  expect(calls).toEqual([]);
  expect(task.status).toBe("in_progress");
});

/** A manual task lane: launched with --task 951, no autopilot launch attempt, a repo Done whose PR was never opened. */
const taskLane: Lane = { ...lane, key: "man-951-1", done: "pr acme/app task/951" };

test("a manual task lane that finished with no PR and a report.md is accepted and its task is completed on that report", async () => {
  const task = inProgress([manual(1)]);
  const { announced, lines, lane: closed } = await settleNoPr(task, undefined, "# Report\n1. criterion 1 holds: done.\n", taskLane);
  expect(announced[0]).toEndWith("| verified: pr=none sig=reported");
  expect(lines.some((l) => l.startsWith("LANE_NOT_DONE "))).toBe(false);
  expect(lines[0]).toBe("LANE_CLOSED man-951-1 closed seen-claim toodo=done");
  expect(task.status).toBe("done");
  expect(task.resolution).toBe("completed");
  expect(closed?.receipt).toMatchObject({ reported: { report: laneReportFile(at(T0).config.stateDir, "man-951-1") } });
});

test("a manual task lane that concludes with not-adopted.md is accepted and its task is concluded not_adopted", async () => {
  const task = inProgress([manual(1)]);
  const { lines } = await settleNoPr(task, "# Not adopted\nnothing to change\n", undefined, taskLane);
  expect(lines[0]).toBe("LANE_CLOSED man-951-1 closed seen-claim toodo=not-adopted");
  expect(task.status).toBe("done");
  expect(task.resolution).toBe("not_adopted");
});

test("a manual task lane with no PR and neither file is still objected to and its task is left alone", async () => {
  const task = inProgress([manual(1)]);
  const { lines, calls } = await settleNoPr(task, undefined, undefined, taskLane);
  expect(lines).toEqual(["LANE_NOT_DONE man-951-1 pr acme/app task/951 -> no PR from task/951"]);
  expect(calls).toEqual([]);
  expect(task.status).toBe("in_progress");
});

test("a manual task lane closed with no PR and no report does not complete its task", async () => {
  const task = inProgress([manual(1, true)]);
  const toodo2 = fakeToodo(task);
  stops.push(toodo2.stop);
  const subject: Lane = { ...taskLane, pane: undefined, runner: "local" };
  await at(T0).registry.write(subject);
  expect((await closeLane(at(T0), subject, "gave up", { cancelled: { reason: "gave up" } })).closed).toBe(true);
  const writer = new ToodoWriter({ url: toodo2.url, tokenFile: join(state.dir, "mcp-token") });
  const finish = await finishClosedTask({ ...at(T0), finishTask: taskFinisher({ writer, append: async () => ({ appended: false, why: "no report message" }) }) }, subject);
  expect(finish?.tag).not.toBe("done");
  expect(task.status).toBe("in_progress");
  expect(toodo2.calls.map((c) => c.name)).not.toContain("complete_task");
});

test("a merge lane that only records its parent task closes with no Toodo task write", async () => {
  const toodo = fakeToodo(inProgress([manual(1)]));
  stops.push(toodo.stop);
  const { task: _own, ...bare } = taskLane;
  const merge: Lane = { ...bare, key: "merge-951-1", pane: undefined, runner: "local", parentTask: 951 };
  await at(T0).registry.write(merge);
  expect((await closeLane(at(T0), merge, "merged elsewhere", { cancelled: { reason: "merged elsewhere" } })).closed).toBe(true);
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const finish = await finishClosedTask({ ...at(T0), finishTask: taskFinisher({ writer, append: async () => ({ appended: false, why: "no report message" }) }), blockTask: taskBlocker(writer) }, merge);
  expect(finish).toMatchObject({ tag: "no-task" });
  expect(toodo.calls).toEqual([]);
});

test("a cancelled autopilot lane gets its blocker recorded and its task paused once, and its failure line says so", async () => {
  reserveAutopilot();
  const task = inProgress([manual(1)]);
  const toodo = fakeToodo(task);
  stops.push(toodo.stop);
  const blockTask = taskBlocker(new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") }));
  await at(T0).registry.write({ ...apLane, pane: undefined, runner: "local" });
  const r = await closeLane({ ...at(T0), blockTask }, { ...apLane, pane: undefined, runner: "local" }, "cancelled", { cancelled: { reason: "start failed" } });
  const failed = r.lines.filter((l) => l.startsWith("AUTOPILOT_"));
  expect(failed).toEqual(["AUTOPILOT_LANE_FAILED #951 lane=ap-951-1 attempt=1 cancelled: start failed toodo=blocked: blocker recorded on toodo task #951; task paused; tell the owner; autopilot retries it once the task's description, refs or criteria change (up to 3 attempts since the last re-arm)"]);
  expect(eventClass(failed[0] ?? "")).toBe("lead-urgent");
  expect(task.notes).toEqual([{ kind: "blocker", body: "Autopilot lane ap-951-1 ended without finishing this task: #951 lane=ap-951-1 attempt=1 cancelled: start failed. Autopilot retries it by itself once this task's description, refs or criteria change (up to 3 attempts since the last re-arm); otherwise the owner decides whether to fix, drop or retry it." }]);
  expect(task.status).toBe("planned");
  expect(toodo.calls.filter((c) => c.name === "pause_task").map((c) => c.args)).toEqual([{ id: 951, reason: "autopilot lane ap-951-1 was cancelled" }]);
  expect(attemptData()).toMatchObject({ outcome: "failed", toodo: "blocked" });
  const calls = toodo.calls.length;
  expect((await closeLane({ ...at(T0 + MIN), blockTask }, apLane, "again")).lines).toEqual(["CLOSED ap-951-1 already closed"]);
  expect(toodo.calls.length).toBe(calls);
});
